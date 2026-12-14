#!/usr/bin/env tsx
/**
 * Flujo de desbloqueo de exportación con QR.
 *
 *   npm run smoke:export-unlock
 *
 * Crea un usuario, un documento firmado, una sesión web y un teléfono de
 * firma temporales. Comprueba que la exportación se bloquea sin escanear,
 * que el QR se canjea desde la app y que el desbloqueo se consume con una
 * sola descarga. Limpia todo al final.
 */
import { randomUUID } from 'node:crypto';

import { eq } from 'drizzle-orm';

import { buildApp } from '../src/app.js';
import { db, sql } from '../src/db/index.js';
import {
  documentMessages,
  documentSignatures,
  documents,
  mobileDevices,
  refreshTokens,
  users,
} from '../src/db/schema.js';
import { closePdfBrowser } from '../src/export/pdf.js';
import { generateRefreshToken, refreshTokenExpiry, signAccessToken } from '../src/lib/jwt.js';
import { createScriptMobileSession } from './_session-helpers.js';

interface ApiResponse<T = unknown> {
  status: number;
  body: T;
}

async function call<T = unknown>(
  app: Awaited<ReturnType<typeof buildApp>>,
  path: string,
  token: string,
  method: 'GET' | 'POST' | 'DELETE' = 'GET',
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<ApiResponse<T>> {
  const response = await app.inject({
    method,
    url: path,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers,
    },
    ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
  });
  let parsed: unknown = response.body;
  try {
    parsed = JSON.parse(response.body);
  } catch {
    /* HTML u otro contenido */
  }
  return { status: response.statusCode, body: parsed as T };
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`✖ ${message}`);
  console.log(`✔ ${message}`);
}

async function main(): Promise<void> {
  const [user] = await db
    .insert(users)
    .values({
      email: `smoke-export-${Date.now()}@example.test`,
      name: 'Exportador de prueba',
      role: 'admin',
      isActive: true,
    })
    .returning();
  if (!user) throw new Error('No se pudo crear el usuario temporal');

  const sessionId = randomUUID();
  const refresh = generateRefreshToken();
  await db.insert(refreshTokens).values({
    userId: user.id,
    tokenHash: refresh.hash,
    expiresAt: refreshTokenExpiry(1),
    sessionId,
    clientKind: 'web',
  });

  const deviceId = `smoke-export-device-${Date.now()}`;
  const [device] = await db
    .insert(mobileDevices)
    .values({
      userId: user.id,
      deviceId,
      // La clave no se usa en este flujo: el QR lo canjea la sesión móvil.
      publicKey: 'smoke-key',
      status: 'active',
      platform: 'test',
    })
    .returning();
  if (!device) throw new Error('No se pudo crear el teléfono temporal');

  const webToken = await signAccessToken({
    sub: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    sid: sessionId,
  });
  const mobileToken = (
    await createScriptMobileSession(user, { kind: 'firma', deviceId })
  ).token;

  const app = await buildApp();

  try {
    const [document] = await db
      .insert(documents)
      .values({
        ownerId: user.id,
        title: `Documento de exportación ${Date.now()}`,
        description: 'Documento temporal del smoke de exportación',
        docType: 'blank',
        status: 'sent',
        docNumber: `SMOKE-${Date.now()}`,
        lockedAt: new Date(),
        lockedBy: user.id,
        content: {
          type: 'doc',
          content: [
            {
              type: 'paragraph',
              content: [{ type: 'text', text: 'Contenido de prueba para el desbloqueo de exportación.' }],
            },
          ],
        },
        data: {},
        version: 1,
      })
      .returning();
    if (!document) throw new Error('No se pudo crear el documento');

    await db.insert(documentMessages).values({
      documentId: document.id,
      senderId: user.id,
      subject: 'Envío de prueba',
      body: 'Documento para probar la exportación.',
      status: 'sent',
      documentVersion: 1,
      approvedById: user.id,
      approvedAt: new Date(),
    });

    await db.insert(documentSignatures).values({
      documentId: document.id,
      userId: user.id,
      signaturePng: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/l7yqAAAAAElFTkSuQmCC',
      contentSha256: '0'.repeat(64),
      signatureSha256: '1'.repeat(64),
      status: 'sealed',
    });

    const accessBefore = await call<{
      signed: boolean;
      allowed: boolean;
      unlockable: boolean;
      unlocked: boolean;
      hasSigningDevice: boolean;
    }>(app, `/api/documents/${document.id}/export-access`, webToken);
    assert(accessBefore.status === 200, 'La sesión web consulta el estado de exportación');
    assert(accessBefore.body.signed, 'El documento aparece como firmado');
    assert(accessBefore.body.allowed, 'El administrador tiene permiso de exportación');
    assert(accessBefore.body.unlockable, 'El administrador puede desbloquear con QR');
    assert(!accessBefore.body.unlocked, 'La sesión todavía no está desbloqueada');
    assert(accessBefore.body.hasSigningDevice, 'El usuario tiene un teléfono activo');

    const blocked = await call<{ error?: string }>(
      app,
      `/api/documents/${document.id}/export/html`,
      webToken,
    );
    assert(blocked.status === 403, 'Sin QR, la exportación responde 403');
    assert(
      blocked.body.error === 'EXPORT_UNLOCK_REQUIRED',
      'El error pide desbloquear la exportación',
    );

    const request = await call<{ qrPayload: string; expiresAt: string }>(
      app,
      `/api/documents/${document.id}/export-unlock`,
      webToken,
      'POST',
    );
    assert(request.status === 200, 'La web genera el QR de desbloqueo');
    assert(
      request.body.qrPayload.startsWith('sirpef://export-unlock?t='),
      'El QR contiene el esquema que entiende la app Firma',
    );

    const token = new URL(request.body.qrPayload).searchParams.get('t');
    assert(Boolean(token), 'El QR incluye el token de un solo uso');

    const preview = await call<{ title: string }>(
      app,
      '/api/mobile/export-unlock/preview',
      mobileToken,
      'POST',
      { token },
    );
    assert(preview.status === 200, 'La app Firma previsualiza el documento');
    assert(preview.body.title === document.title, 'La vista previa muestra el documento correcto');

    const unlocked = await call<{ ok: boolean }>(
      app,
      '/api/mobile/export-unlock',
      mobileToken,
      'POST',
      { token },
    );
    assert(unlocked.status === 200, 'La app Firma canjea el QR');

    const accessAfter = await call<{ unlocked: boolean; unlockedUntil: string | null }>(
      app,
      `/api/documents/${document.id}/export-access`,
      webToken,
    );
    assert(accessAfter.status === 200, 'La web vuelve a consultar el estado');
    assert(accessAfter.body.unlocked, 'La sesión web queda desbloqueada');
    assert(Boolean(accessAfter.body.unlockedUntil), 'El desbloqueo tiene caducidad');

    const exported = await call<string>(
      app,
      `/api/documents/${document.id}/export/html`,
      webToken,
    );
    assert(exported.status === 200, 'La primera descarga se entrega');
    assert(
      typeof exported.body === 'string' && exported.body.includes('desbloqueo de exportación'),
      'El HTML contiene el documento',
    );

    const consumed = await call<{ unlocked: boolean }>(
      app,
      `/api/documents/${document.id}/export-access`,
      webToken,
    );
    assert(!consumed.body.unlocked, 'El desbloqueo queda consumido tras la descarga');

    const second = await call<{ error?: string }>(
      app,
      `/api/documents/${document.id}/export/html`,
      webToken,
    );
    assert(second.status === 403, 'La segunda descarga exige escanear otro QR');
    assert(second.body.error === 'EXPORT_UNLOCK_REQUIRED', 'El segundo intento pide un QR nuevo');

    const [unsigned] = await db
      .insert(documents)
      .values({
        ownerId: user.id,
        title: 'Borrador sin firma',
        docType: 'blank',
        status: 'draft',
        content: { type: 'doc', content: [{ type: 'paragraph' }] },
        data: {},
        version: 1,
      })
      .returning();
    if (!unsigned) throw new Error('No se pudo crear el borrador');

    const unsignedExport = await call<{ error?: string }>(
      app,
      `/api/documents/${unsigned.id}/export/html`,
      webToken,
    );
    assert(unsignedExport.status === 403, 'Un borrador sin firmar no se puede exportar');
    assert(
      unsignedExport.body.error === 'EXPORT_NOT_SIGNED',
      'El error indica que falta la firma',
    );
  } finally {
    await db.delete(users).where(eq(users.id, user.id));
    await closePdfBrowser();
    await sql.end();
  }
}

main().catch(async (error) => {
  console.error(error);
  await closePdfBrowser().catch(() => {});
  await sql.end().catch(() => {});
  process.exitCode = 1;
});

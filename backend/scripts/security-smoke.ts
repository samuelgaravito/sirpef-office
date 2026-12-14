#!/usr/bin/env tsx
/**
 * Smoke de aislamiento de sesiones web / app Firma / app Token.
 *
 *   npm run smoke:security
 *
 * Comprueba que una sesión web no puede llamar a endpoints exclusivos de las
 * apps móviles (ni obtener el secreto TOTP), que la app Firma no puede usar
 * los endpoints de Token ni al revés, y que no se puede sobrescribir la clave
 * de un dispositivo activo por la ruta heredada.
 */
import { randomUUID } from 'node:crypto';

import { eq } from 'drizzle-orm';

import { buildApp } from '../src/app.js';
import { db, sql } from '../src/db/index.js';
import { refreshTokens, users } from '../src/db/schema.js';
import { hashPassword } from '../src/lib/password.js';
import {
  createScriptMobileSession,
  createScriptWebSession,
  sampleEcPublicKeyPem,
} from './_session-helpers.js';

interface ApiResponse<T = unknown> {
  status: number;
  body: T;
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`✖ ${message}`);
  console.log(`✔ ${message}`);
}

async function call<T = unknown>(
  app: Awaited<ReturnType<typeof buildApp>>,
  path: string,
  token: string,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE' = 'GET',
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
    /* respuesta no JSON */
  }
  return { status: response.statusCode, body: parsed as T };
}

async function main(): Promise<void> {
  const suffix = Date.now();
  const [admin] = await db
    .insert(users)
    .values({
      email: `smoke-security-${suffix}@example.test`,
      name: 'Administrador de seguridad',
      role: 'admin',
      isActive: true,
    })
    .returning();
  if (!admin) throw new Error('No se pudo crear el administrador temporal');

  const webSession = await createScriptWebSession(admin);
  const webToken = webSession.token;
  const firmaDeviceId = `smoke-security-firma-${suffix}`;
  const firmaPublicKey = sampleEcPublicKeyPem();
  const firmaSession = await createScriptMobileSession(admin, {
    kind: 'firma',
    deviceId: firmaDeviceId,
    publicKey: firmaPublicKey,
  });
  const phoneDeviceId = `smoke-security-token-${suffix}`;
  const tokenSession = await createScriptMobileSession(admin, {
    kind: 'token',
    deviceId: phoneDeviceId,
  });

  const fakeId = randomUUID();
  const app = await buildApp();

  try {
    /* 1. Una sesión web no entra a las apps móviles. */
    const webMobileReads: Array<[string, string, string, unknown?]> = [
      ['GET', `/api/mobile/bootstrap`, 'el bootstrap móvil'],
      ['GET', `/api/mobile/documents?scope=pending`, 'la bandeja móvil'],
      ['GET', `/api/mobile/token/status`, 'el estado del Token'],
      ['POST', `/api/mobile/devices`, 'el registro heredado de dispositivo'],
      ['POST', `/api/mobile/token/pair`, 'el canje de Token'],
      ['POST', `/api/mobile/token/reset`, 'el reset del secreto TOTP'],
      ['POST', `/api/mobile/token/unpair`, 'la desvinculación de Token'],
      ['POST', `/api/documents/${fakeId}/sign-challenge`, 'el desafío de firma'],
      ['POST', `/api/documents/${fakeId}/sign-authorization`, 'la autorización TOTP'],
      ['POST', `/api/inbox/${fakeId}/approve-and-sign`, 'la aprobación y sello'],
      ['POST', `/api/mobile/inbox/${fakeId}/reject`, 'el rechazo móvil'],
      ['POST', `/api/mobile/inbox/${fakeId}/annul`, 'la anulación móvil'],
      ['POST', `/api/documents/${fakeId}/emergency-edit`, 'la edición de emergencia'],
      ['POST', `/api/mobile/export-unlock/preview`, 'la vista previa de desbloqueo'],
      ['POST', `/api/mobile/export-unlock`, 'el desbloqueo de exportación'],
    ];
    for (const [method, path, label, body] of webMobileReads) {
      const response = await call(
        app,
        path,
        webToken,
        method as 'GET' | 'POST',
        body ?? (method === 'POST' ? {} : undefined),
      );
      assert(
        response.status === 401 &&
          (response.body as { error?: string }).error === 'MOBILE_SESSION_REQUIRED',
        `Una sesión web no puede usar ${label}`,
      );
      assert(
        !JSON.stringify(response.body).includes('secret'),
        `${label} no filtra el secreto TOTP`,
      );
    }

    /* 2. La app Firma no usa los endpoints de Token y viceversa. */
    const firmaReset = await call(
      app,
      '/api/mobile/token/reset',
      firmaSession.token,
      'POST',
      { deviceId: firmaDeviceId },
    );
    assert(
      firmaReset.status === 401 &&
        (firmaReset.body as { error?: string }).error === 'MOBILE_SESSION_REQUIRED',
      'La app Firma no puede resetear el secreto TOTP',
    );

    const tokenBootstrap = await call(app, '/api/mobile/bootstrap', tokenSession.token);
    assert(
      tokenBootstrap.status === 401 &&
        (tokenBootstrap.body as { error?: string }).error === 'MOBILE_SESSION_REQUIRED',
      'La app Token no puede usar la bandeja de la app Firma',
    );

    const tokenChallenge = await call(
      app,
      `/api/documents/${fakeId}/sign-challenge`,
      tokenSession.token,
      'POST',
      { messageId: fakeId },
    );
    assert(
      tokenChallenge.status === 401,
      'La app Token no puede crear desafíos de firma de la app Firma',
    );

    /* 3. La app Token solo actúa sobre su propio dispositivo. */
    const tokenWrongDevice = await call(
      app,
      '/api/mobile/token/reset',
      tokenSession.token,
      'POST',
      { deviceId: firmaDeviceId },
    );
    assert(
      tokenWrongDevice.status === 403,
      'La sesión Token no puede resetear el secreto de otro dispositivo',
    );

    const tokenUnpairWrong = await call(
      app,
      '/api/mobile/token/unpair',
      tokenSession.token,
      'POST',
      { deviceId: firmaDeviceId },
    );
    assert(
      tokenUnpairWrong.status === 403,
      'La sesión Token no puede desvincular otro dispositivo',
    );

    /* 4. La ruta heredada de dispositivos no sobrescribe una clave activa. */
    const mismatchDevice = await call(
      app,
      '/api/mobile/devices',
      firmaSession.token,
      'POST',
      {
        deviceId: `otro-${firmaDeviceId}`,
        publicKey: sampleEcPublicKeyPem(),
      },
    );
    assert(
      mismatchDevice.status === 400,
      'La app Firma no registra un dispositivo distinto al de su sesión',
    );

    const overwritten = await call<{ error?: string }>(
      app,
      '/api/mobile/devices',
      firmaSession.token,
      'POST',
      {
        deviceId: firmaDeviceId,
        publicKey: sampleEcPublicKeyPem(),
      },
    );
    assert(
      overwritten.status === 409 && overwritten.body.error === 'DEVICE_KEY_IMMUTABLE',
      'No se puede sobrescribir la clave pública de un dispositivo activo',
    );

    /* 4b. El contenido no admite imágenes con URL externa (SSRF). */
    const badImage = await call(
      app,
      '/api/documents',
      webToken,
      'POST',
      {
        title: `Smoke imagen externa ${suffix}`,
        content: {
          type: 'doc',
          content: [
            {
              type: 'image',
              attrs: { src: 'http://127.0.0.1:3101/api/health' },
            },
          ],
        },
      },
    );
    assert(
      badImage.status === 400,
      'No se guarda contenido con imágenes de URL externa',
    );

    /* 4c. El login local bloquea la cuenta tras varios fallos seguidos. */
    const [localUser] = await db
      .insert(users)
      .values({
        email: `smoke-security-login-${suffix}@example.test`,
        name: 'Usuario de bloqueo',
        role: 'member',
        isActive: true,
        passwordHash: await hashPassword('ClaveSegura1'),
      })
      .returning();
    if (!localUser) throw new Error('No se pudo crear el usuario local');
    let lockedStatus = 0;
    for (let i = 0; i < 5; i += 1) {
      const failed = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({
          email: localUser.email,
          password: 'Incorrecta1',
        }),
      });
      lockedStatus = failed.statusCode;
    }
    assert(lockedStatus === 429, 'El login local bloquea la cuenta tras 5 fallos');
    const stillLocked = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({
        email: localUser.email,
        password: 'ClaveSegura1',
      }),
    });
    assert(
      stillLocked.statusCode === 429,
      'La cuenta bloqueada no permite entrar ni con la contraseña correcta',
    );

    /* 5. Las sesiones legítimas siguen funcionando y las revocadas mueren. */
    const bootstrap = await call<{ user?: { email?: string } }>(
      app,
      '/api/mobile/bootstrap',
      firmaSession.token,
    );
    assert(
      bootstrap.status === 200 && bootstrap.body.user?.email === admin.email,
      'La sesión Firma legítima sigue abriendo el bootstrap',
    );

    const status = await call<{ paired: boolean }>(
      app,
      '/api/mobile/token/status',
      tokenSession.token,
    );
    assert(status.status === 200, 'La sesión Token legítima consulta su estado');

    await db
      .update(refreshTokens)
      .set({ revokedAt: new Date() })
      .where(eq(refreshTokens.sessionId, firmaSession.sessionId));
    const revoked = await call(app, '/api/mobile/bootstrap', firmaSession.token);
    assert(revoked.status === 401, 'Una sesión Firma revocada deja de valer al instante');

    console.log('\n✔ Smoke de seguridad de sesiones completo');
  } finally {
    await db.delete(users).where(eq(users.id, admin.id));
    await app.close();
    await sql.end({ timeout: 5 });
  }
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});

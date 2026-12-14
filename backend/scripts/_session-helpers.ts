import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';

import { and, eq } from 'drizzle-orm';

import { db } from '../src/db/index.js';
import {
  documentExportUnlocks,
  documentSignatures,
  mobileDevices,
  refreshTokens,
  users,
} from '../src/db/schema.js';
import { signAccessToken } from '../src/lib/jwt.js';
import type { ClientKind } from '../src/lib/session.js';

export type ScriptUser = Pick<typeof users.$inferSelect, 'id' | 'email' | 'name' | 'role'>;

export interface ScriptSession {
  token: string;
  sessionId: string;
}

export interface ScriptMobileSession extends ScriptSession {
  deviceId: string;
}

function tokenHash(): string {
  return createHash('sha256').update(randomBytes(32)).digest('hex');
}

async function insertSession(input: {
  user: ScriptUser;
  kind: ClientKind;
  deviceId: string | null;
  sessionId?: string;
  authAt?: Date;
  expiresAt?: Date;
}): Promise<ScriptSession> {
  const sessionId = input.sessionId ?? randomUUID();
  const now = new Date();
  await db.insert(refreshTokens).values({
    userId: input.user.id,
    tokenHash: tokenHash(),
    expiresAt:
      input.expiresAt ?? new Date(now.getTime() + 12 * 60 * 60 * 1000),
    sessionId,
    clientKind: input.kind,
    deviceId: input.deviceId,
    lastActivityAt: now,
    authAt: input.authAt ?? now,
  });

  const token = await signAccessToken({
    sub: input.user.id,
    email: input.user.email,
    name: input.user.name,
    role: input.user.role,
    sid: sessionId,
    ...(input.deviceId ? { deviceId: input.deviceId } : {}),
  });
  return { token, sessionId };
}

/** Sesión web real (con fila de sesión) para scripts con cookies/Bearer. */
export async function createScriptWebSession(user: ScriptUser): Promise<ScriptSession> {
  return insertSession({ user, kind: 'web', deviceId: null });
}

/** Genera una clave pública EC P-256 válida en PEM (solo para autenticación de pruebas). */
export function sampleEcPublicKeyPem(): string {
  const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return publicKey.export({ type: 'spki', format: 'pem' }).toString();
}

/**
 * Crea una sesión móvil atada a un `deviceId`.
 *
 * - `firma`: registra el dispositivo en `mobile_devices` (salvo que ya exista
 *   con la clave indicada) para que pase la comprobación de dispositivo activo.
 * - `token`: no usa `mobile_devices`; el vínculo es la sesión + `deviceId`.
 */
export async function createScriptMobileSession(
  user: ScriptUser,
  options: { kind: 'firma' | 'token'; deviceId?: string; publicKey?: string },
): Promise<ScriptMobileSession> {
  const deviceId =
    options.deviceId ??
    `script-${options.kind}-${user.id.slice(0, 8)}-${Date.now()}-${randomBytes(3).toString('hex')}`;

  if (options.kind === 'firma') {
    const [existing] = await db
      .select({ id: mobileDevices.id })
      .from(mobileDevices)
      .where(
        and(
          eq(mobileDevices.userId, user.id),
          eq(mobileDevices.deviceId, deviceId),
        ),
      )
      .limit(1);
    if (!existing) {
      await db.insert(mobileDevices).values({
        userId: user.id,
        deviceId,
        publicKey: options.publicKey ?? sampleEcPublicKeyPem(),
        algorithm: 'ES256',
        platform: 'test',
        model: 'Node script',
        appVersion: 'test',
        status: 'active',
      });
    }
  }

  const session = await insertSession({ user, kind: options.kind, deviceId });
  return { ...session, deviceId };
}

export async function cleanupScriptSession(sessionId: string | null | undefined): Promise<void> {
  if (!sessionId) return;
  await db.delete(refreshTokens).where(eq(refreshTokens.sessionId, sessionId));
}

/**
 * Concede un desbloqueo de exportación ya escaneado para una sesión web de
 * prueba. Se consume con la siguiente descarga.
 */
/**
 * Marca un documento temporal como firmado/sellado para smokes que no prueban
 * el flujo criptográfico de firma pero sí la exportación protegida.
 */
export async function createScriptSealedSignature(input: {
  documentId: string;
  userId: string;
  messageId?: string | null;
}): Promise<void> {
  await db.insert(documentSignatures).values({
    documentId: input.documentId,
    messageId: input.messageId ?? null,
    userId: input.userId,
    method: 'drawn',
    signaturePng: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/l7yqAAAAAElFTkSuQmCC',
    strokes: [],
    contentSha256: '1'.repeat(64),
    signatureSha256: '2'.repeat(64),
    status: 'sealed',
  });
}

export async function createScriptExportGrant(input: {
  userId: string;
  documentId: string;
  sessionId: string;
}): Promise<void> {
  const now = new Date();
  await db.insert(documentExportUnlocks).values({
    tokenHash: tokenHash(),
    documentId: input.documentId,
    userId: input.userId,
    sessionId: input.sessionId,
    requestedAt: now,
    expiresAt: new Date(now.getTime() + 60_000),
    unlockedAt: now,
    grantExpiresAt: new Date(now.getTime() + 60_000),
  });
}

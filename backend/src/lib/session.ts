import { randomUUID } from 'node:crypto';

import { and, eq, isNull, ne } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';

import { db } from '../db/index.js';
import { refreshTokens } from '../db/schema.js';
import { env } from '../env.js';
import {
  closeClientsForSession,
} from '../modules/realtime/hub.js';
import { AppError } from './errors.js';

type RefreshTokenRow = typeof refreshTokens.$inferSelect;

/** Cliente que abrió la sesión. Cada uno tiene su propia política. */
export type ClientKind = 'web' | 'firma' | 'token';

export type SessionEndCode =
  | 'SESSION_REQUIRED'
  | 'SESSION_IDLE'
  | 'SESSION_REVOKED'
  | 'SESSION_EXPIRED';

export function newSessionId(): string {
  return randomUUID();
}

export function normalizeClientKind(value: unknown): ClientKind {
  return value === 'firma' || value === 'token' ? value : 'web';
}

/**
 * La web no manda cabecera X-Client; las apps envían
 * `sirpefoffice-android` (Firma) o `sirpefoffice-token` (Token).
 */
export function clientKindFrom(request: FastifyRequest): ClientKind {
  const raw = String(request.headers['x-client'] ?? '').toLowerCase();
  if (raw.includes('token')) return 'token';
  if (raw.includes('android') || raw.includes('firma')) return 'firma';
  return 'web';
}

export function idleMinutesForKind(kind: ClientKind): number {
  if (kind === 'token') return env.TOKEN_IDLE_MINUTES;
  if (kind === 'firma') return env.MOBILE_IDLE_MINUTES ?? env.SESSION_IDLE_MINUTES;
  return env.WEB_IDLE_MINUTES ?? env.SESSION_IDLE_MINUTES;
}

export function idleMsForKind(kind: ClientKind): number {
  const minutes = idleMinutesForKind(kind);
  return minutes <= 0 ? 0 : minutes * 60_000;
}

export function maxSessionMs(): number {
  return env.SESSION_MAX_HOURS > 0 ? env.SESSION_MAX_HOURS * 3_600_000 : 0;
}

export function sessionEnded(code: SessionEndCode, message?: string): AppError {
  const defaults: Record<SessionEndCode, string> = {
    SESSION_REQUIRED:
      'La sesión no tiene identificador. Vuelve a iniciar sesión.',
    SESSION_IDLE:
      'Tu sesión se cerró por inactividad. Vuelve a iniciar sesión.',
    SESSION_REVOKED:
      'Tu sesión se cerró en otro dispositivo o desde otro navegador. Vuelve a iniciar sesión.',
    SESSION_EXPIRED:
      'Tu sesión alcanzó el tiempo máximo permitido. Vuelve a iniciar sesión.',
  };
  return new AppError(401, code, message ?? defaults[code]);
}

/** Busca la fila de refresh token activa de una sesión. */
export async function findActiveSession(
  sessionId: string,
): Promise<RefreshTokenRow | null> {
  const [row] = await db
    .select()
    .from(refreshTokens)
    .where(
      and(
        eq(refreshTokens.sessionId, sessionId),
        isNull(refreshTokens.revokedAt),
      ),
    )
    .limit(1);
  return row ?? null;
}

/** Comprueba inactividad y tope absoluto antes de aceptar una petición. */
export function assertSessionUsable(row: RefreshTokenRow): void {
  const kind = normalizeClientKind(row.clientKind);
  // La sesión de Token no vence por tiempo: solo al desvincular, revocar o
  // desactivar la cuenta. El secreto TOTP vive cifrado en el teléfono y el
  // código debe seguir funcionando aunque la app pase días sin abrirse.
  if (kind === 'token') return;

  const now = Date.now();
  if (row.expiresAt.getTime() <= now) {
    throw sessionEnded('SESSION_EXPIRED');
  }
  const idleMs = idleMsForKind(kind);
  if (idleMs > 0 && now - row.lastActivityAt.getTime() > idleMs) {
    throw sessionEnded('SESSION_IDLE');
  }

  const maxMs = maxSessionMs();
  if (maxMs > 0 && now - row.authAt.getTime() > maxMs) {
    throw sessionEnded('SESSION_EXPIRED');
  }
}

/**
 * En la web la actividad se marca con /api/auth/activity, porque el sondeo de
 * la bandeja no debe mantener la sesión viva. En las apps móviles cada petición
 * autenticada es una señal razonable de uso, con un límite de escritura.
 */
export async function touchSession(row: RefreshTokenRow): Promise<void> {
  const kind = normalizeClientKind(row.clientKind);
  if (kind === 'web') return;
  if (Date.now() - row.lastActivityAt.getTime() < 60_000) return;
  await db
    .update(refreshTokens)
    .set({ lastActivityAt: new Date() })
    .where(eq(refreshTokens.id, row.id));
}

export async function touchSessionBySessionId(sessionId: string): Promise<void> {
  await db
    .update(refreshTokens)
    .set({ lastActivityAt: new Date() })
    .where(
      and(
        eq(refreshTokens.sessionId, sessionId),
        isNull(refreshTokens.revokedAt),
      ),
    );
}

/** Cierra todos los tokens de una sesión. El access token deja de valer. */
export async function revokeSession(sessionId: string): Promise<void> {
  await db
    .update(refreshTokens)
    .set({ revokedAt: new Date() })
    .where(
      and(
        eq(refreshTokens.sessionId, sessionId),
        isNull(refreshTokens.revokedAt),
      ),
    );
  closeClientsForSession(sessionId);
}

/**
 * Aplica la sesión única según SINGLE_SESSION_SCOPE. Se llama al crear una
 * sesión nueva, nunca al refrescar una que ya existe.
 */
export async function revokeOtherSessions(input: {
  userId: string;
  kind: ClientKind;
  keepSessionId?: string;
}): Promise<void> {
  const scope = env.SINGLE_SESSION_SCOPE;
  if (scope === 'off') return;
  if (scope === 'web' && input.kind !== 'web') return;

  const filters = [
    eq(refreshTokens.userId, input.userId),
    isNull(refreshTokens.revokedAt),
  ];

  if (scope === 'web' || scope === 'client') {
    filters.push(eq(refreshTokens.clientKind, input.kind));
  }

  if (input.keepSessionId) {
    filters.push(ne(refreshTokens.sessionId, input.keepSessionId));
  }

  const affected = await db
    .select({ sessionId: refreshTokens.sessionId })
    .from(refreshTokens)
    .where(and(...filters));

  await db
    .update(refreshTokens)
    .set({ revokedAt: new Date() })
    .where(and(...filters));

  for (const row of affected) {
    if (row.sessionId) closeClientsForSession(row.sessionId);
  }
}

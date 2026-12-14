import { createPublicKey } from 'node:crypto';

import { and, eq, gt, inArray, isNull, sql } from 'drizzle-orm';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';

import type { AuthResponse } from '@sirpefoffice/shared';

import { db } from '../../db/index.js';
import {
  mobileDevices,
  mobilePairingCodes,
  offices,
  refreshTokens,
  totpCredentials,
  totpPairingCodes,
  totpRecoveryCodes,
  users,
  type UserRow,
} from '../../db/schema.js';
import { env } from '../../env.js';
import { getUserCapabilities } from '../../lib/approvers.js';
import {
  ACCESS_COOKIE,
  REFRESH_COOKIE,
  authenticate,
  clearAuthCookies,
  requireAdmin,
  setAuthCookies,
} from '../../lib/auth-guard.js';
import { AppError, badRequest, conflict, forbidden, internal, notFound, unauthorized } from '../../lib/errors.js';
import { closeOfficeSignerDesignations } from '../../lib/office-signers.js';
import {
  assertSessionUsable,
  clientKindFrom,
  idleMinutesForKind,
  newSessionId,
  normalizeClientKind,
  revokeOtherSessions,
  revokeSession,
  sessionEnded,
  touchSessionBySessionId,
  type ClientKind,
} from '../../lib/session.js';
import {
  generateRefreshToken,
  hashToken,
  refreshTokenExpiry,
  signAccessToken,
  signLoginChallenge,
  signPairingToken,
  verifyLoginChallenge,
  verifyPairingToken,
} from '../../lib/jwt.js';
import { toPublicUser } from '../../lib/mappers.js';
import { hashPassword, verifyPassword } from '../../lib/password.js';
import {
  assertLoginAllowed,
  clearLoginFailures,
  recordLoginFailure,
} from '../../lib/login-throttle.js';
import { recoveryCodeHashes } from '../../lib/recovery-words.js';
import { verifyDeviceAssertion } from '../../lib/signature.js';
import { pairToken, verifyUserTotp } from '../token/service.js';
import {
  SvaAccessError,
  SvaUnavailableError,
  verifySvaSession,
} from '../../lib/sva.js';
import { syncSvaUsers, upsertSvaUser } from '../../lib/sva-sync.js';
import {
  hashHumanCode,
  newDeviceNonce,
  newPairingCode,
  normalizeHumanCode,
} from '../../lib/totp.js';

const localPasswordSchema = z
  .string()
  .min(10, 'La contraseña debe tener al menos 10 caracteres')
  .max(200)
  .regex(/[A-Za-z]/, 'La contraseña debe incluir al menos una letra')
  .regex(/\d/, 'La contraseña debe incluir al menos un número');

const registerSchema = z.object({
  email: z.email({ message: 'Correo inválido' }).max(200).transform((v) => v.trim().toLowerCase()),
  name: z.string().trim().min(2, 'El nombre es muy corto').max(120),
  password: localPasswordSchema,
});

const loginSchema = z.object({
  email: z.email({ message: 'Correo inválido' }).transform((v) => v.trim().toLowerCase()),
  password: z.string().min(1),
});

const mobileSvaSchema = z.object({
  token: z.string().min(1).optional(),
});

const mobileRefreshSchema = z.object({
  refreshToken: z.string().min(20, 'El token de sesión no es válido'),
});

const mobileLocalSchema = z.object({
  email: z.email({ message: 'Correo inválido' }).max(200).transform((v) => v.trim().toLowerCase()),
  password: z.string().min(1),
});

const mobilePairPreviewSchema = z.object({
  code: z.string().trim().min(4).max(40),
  deviceId: z.string().trim().min(8).max(200),
});

const mobilePairConfirmSchema = z.object({
  pairToken: z.string().min(20).max(4_000),
  deviceId: z.string().trim().min(8).max(200),
  publicKey: z.string().min(100).max(10_000),
  deviceAssertion: z.string().min(20).max(10_000),
  model: z.string().trim().max(120).default(''),
  appVersion: z.string().trim().max(40).default(''),
});

const mobileLoginChallengeSchema = z.object({
  identifier: z.string().trim().min(3).max(200),
  deviceId: z.string().trim().min(8).max(200),
});

const mobileLoginSchema = z.object({
  challengeToken: z.string().min(20).max(4_000),
  deviceId: z.string().trim().min(8).max(200),
  identifier: z.string().trim().min(3).max(200),
  deviceAssertion: z.string().min(20).max(10_000),
  code: z.string().trim().max(20).optional(),
  recoveryCode: z.string().trim().max(40).optional(),
});

const tokenPairSchema = z.object({
  // Acepta también códigos de recuperación de 6 palabras + 2 dígitos.
  code: z.string().trim().min(4).max(120),
  deviceId: z.string().trim().min(8).max(200),
  deviceLabel: z.string().trim().max(120).optional(),
  replace: z.boolean().optional(),
});

/** Payload que firma la app para demostrar que posee la clave del teléfono. */
function pairingPayload(pairToken: string, deviceId: string): string {
  return `SIRPEF-PAIR|${pairToken}|${deviceId}`;
}

/** Normaliza correo o cédula para que app y servidor firmen lo mismo. */
function normalizeIdentifier(value: string): string {
  const trimmed = value.trim();
  if (trimmed.includes('@')) return trimmed.toLowerCase();
  return trimmed.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/** Payload del login diario; debe coincidir con buildLoginPayload de la app. */
function loginPayload(nonce: string, deviceId: string, identifier: string): string {
  return `SIRPEF-LOGIN|${nonce}|${deviceId}|${identifier}`;
}

const updateMeSchema = z
  .object({
    name: z.string().trim().min(2).max(120).optional(),
    avatarUrl: z.string().max(2_000_000).nullable().optional(),
    currentPassword: z.string().optional(),
    newPassword: localPasswordSchema.optional(),
  })
  .refine((v) => !v.newPassword || !!v.currentPassword, {
    message: 'Debes indicar la contraseña actual',
    path: ['currentPassword'],
  });

/** Nombres de cookie que puede usar SVA, según su versión/despliegue. */
const SVA_COOKIE_NAMES = ['SVA-TOKEN', 'sva-token', 'svatoken'] as const;

function svaTokenFrom(request: FastifyRequest): string | undefined {
  for (const name of SVA_COOKIE_NAMES) {
    const value = request.cookies?.[name];
    if (value) return value;
  }
  const header = request.headers['svatoken'];
  if (typeof header === 'string' && header) return header;
  return undefined;
}

function deviceIdFrom(request: FastifyRequest): string | undefined {
  const value = request.headers['x-device-id'];
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

/** Firma y Token comparten /mobile/sva; el header X-Client los distingue. */
function mobileClientKind(request: FastifyRequest): ClientKind {
  return clientKindFrom(request) === 'token' ? 'token' : 'firma';
}

/** Busca la fila del refresh token presentado, esté revocada o no. */
async function findRefreshByValue(token: string) {
  const [stored] = await db
    .select()
    .from(refreshTokens)
    .where(eq(refreshTokens.tokenHash, hashToken(token)))
    .limit(1);
  return stored ?? null;
}

interface WebSessionIssueOptions {
  refreshDays?: number;
  sessionId?: string;
  authAt?: Date;
  lastActivityAt?: Date;
}

/** Emite la sesión local (access + refresh) para cualquier forma de login. */
async function issueSession(
  request: FastifyRequest,
  reply: Parameters<typeof setAuthCookies>[0],
  user: UserRow,
  options: WebSessionIssueOptions = {},
): Promise<AuthResponse> {
  const sessionId = options.sessionId ?? newSessionId();
  const authAt = options.authAt ?? new Date();
  const accessToken = await signAccessToken({
    sub: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    sid: sessionId,
  });
  const refresh = generateRefreshToken();
  const expiresAt = refreshTokenExpiry(
    options.refreshDays ?? env.REFRESH_TOKEN_TTL_DAYS,
  );

  await db.insert(refreshTokens).values({
    userId: user.id,
    tokenHash: refresh.hash,
    expiresAt,
    userAgent: request.headers['user-agent'] ?? null,
    ip: request.ip,
    deviceId: null,
    sessionId,
    clientKind: 'web',
    lastActivityAt: options.lastActivityAt ?? authAt,
    authAt,
  });

  setAuthCookies(reply, accessToken, refresh.token, expiresAt.getTime() - Date.now());
  return { user: toPublicUser(user), accessToken };
}

/** Reutiliza una sesión web existente sin crear otra fila de refresh. */
async function issueWebAccessOnly(
  reply: Parameters<typeof setAuthCookies>[0],
  user: UserRow,
  stored: typeof refreshTokens.$inferSelect,
  refreshToken: string,
): Promise<AuthResponse> {
  if (!stored.sessionId) throw sessionEnded('SESSION_REQUIRED');
  const accessToken = await signAccessToken({
    sub: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    sid: stored.sessionId,
  });
  setAuthCookies(
    reply,
    accessToken,
    refreshToken,
    stored.expiresAt.getTime() - Date.now(),
  );
  return { user: toPublicUser(user), accessToken };
}

async function startWebSession(
  request: FastifyRequest,
  reply: Parameters<typeof setAuthCookies>[0],
  user: UserRow,
  refreshDays = env.REFRESH_TOKEN_TTL_DAYS,
): Promise<AuthResponse> {
  await revokeOtherSessions({ userId: user.id, kind: 'web' });
  return issueSession(request, reply, user, { refreshDays });
}

interface MobileSessionIssueOptions {
  refreshDays?: number;
  deviceId?: string;
  authAt?: Date;
  sessionId?: string;
  clientKind?: ClientKind;
  lastActivityAt?: Date;
  bindAccessToken?: boolean;
}

/**
 * Emite una sesión para clientes nativos. A diferencia de la web, no usa
 * cookies: devuelve el refresh token en el cuerpo para que la app lo guarde
 * cifrado en el Keystore.
 */
async function issueMobileSession(
  request: FastifyRequest,
  user: UserRow,
  options: MobileSessionIssueOptions = {},
): Promise<{
  user: ReturnType<typeof toPublicUser>;
  accessToken: string;
  refreshToken: string;
  refreshExpiresAt: string;
}> {
  const sessionId = options.sessionId ?? newSessionId();
  const clientKind = options.clientKind ?? 'firma';
  const authAt = options.authAt ?? new Date();
  const deviceId = options.deviceId;
  const accessToken = await signAccessToken({
    sub: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    sid: sessionId,
    ...(deviceId && options.bindAccessToken !== false ? { deviceId } : {}),
  });
  const refresh = generateRefreshToken();
  const expiresAt = refreshTokenExpiry(
    options.refreshDays ?? env.REFRESH_TOKEN_TTL_DAYS,
  );

  await db.insert(refreshTokens).values({
    userId: user.id,
    tokenHash: refresh.hash,
    expiresAt,
    userAgent: request.headers['user-agent'] ?? null,
    ip: request.ip,
    deviceId: deviceId ?? null,
    sessionId,
    clientKind,
    lastActivityAt: options.lastActivityAt ?? authAt,
    authAt,
  });

  return {
    user: toPublicUser(user),
    accessToken,
    refreshToken: refresh.token,
    refreshExpiresAt: expiresAt.toISOString(),
  };
}

function svaError(error: unknown): AppError {
  if (error instanceof SvaUnavailableError) {
    return new AppError(503, 'SVA_UNAVAILABLE', error.message);
  }
  if (error instanceof SvaAccessError) {
    return new AppError(error.statusCode, 'SVA_ACCESS_DENIED', error.message);
  }
  // Cualquier otro fallo de SVA es una incidencia del servicio: no se filtra
  // el detalle técnico al usuario, solo se registra en el log.
  return new AppError(
    502,
    'SVA_ERROR',
    'SVA respondió con un error inesperado. Inténtalo de nuevo en unos minutos.',
  );
}

export async function authRoutes(app: FastifyInstance): Promise<void> {
  /** Configuración pública de autenticación para que el frontend sepa qué mostrar. */
  app.get('/config', async () => ({
    authMode: env.AUTH_MODE,
    sessionIdleMinutes: idleMinutesForKind('web'),
    singleSessionScope: env.SINGLE_SESSION_SCOPE,
  }));

  /** Registro local. Deshabilitado en cuanto SVA administra los usuarios. */
  app.post('/register', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (request, reply) => {
    if (env.AUTH_MODE !== 'local') {
      throw forbidden('Los usuarios se crean y administran en SVA');
    }

    const body = registerSchema.parse(request.body);

    const [existing] = await db
      .select({ id: users.id })
      .from(users)
      .where(sql`lower(${users.email}) = ${body.email}`)
      .limit(1);

    if (existing) throw conflict('Ya existe una cuenta con ese correo');

    const countRows = await db.select({ count: sql<number>`count(*)::int` }).from(users);
    const isFirstUser = (countRows[0]?.count ?? 0) === 0;

    const passwordHash = await hashPassword(body.password);

    const [created] = await db
      .insert(users)
      .values({
        email: body.email,
        name: body.name,
        passwordHash,
        role: isFirstUser ? 'admin' : 'member',
      })
      .returning();

    if (!created) throw internal('USER_CREATE_FAILED', 'No se pudo crear el usuario');

    const response = await startWebSession(request, reply, created);
    return reply.status(201).send(response);
  });

  /** Inicio de sesión local (break-glass). */
  app.post('/login', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (request, reply) => {
    if (env.AUTH_MODE === 'sva') {
      throw forbidden('El acceso local está deshabilitado: inicia sesión en SVA');
    }

    const body = loginSchema.parse(request.body);
    const throttleKey = `web:${body.email}`;
    assertLoginAllowed(throttleKey);

    const [user] = await db
      .select()
      .from(users)
      .where(sql`lower(${users.email}) = ${body.email}`)
      .limit(1);

    // Mismo error para correo inexistente y contraseña incorrecta (evita enumeración)
    if (!user) {
      recordLoginFailure(throttleKey);
      throw unauthorized('Correo o contraseña incorrectos');
    }
    if (!user.isActive) throw unauthorized('Cuenta deshabilitada');

    // En modo híbrido solo sobrevive el acceso local de emergencia.
    if (env.AUTH_MODE === 'hybrid' && user.authProvider !== 'local') {
      throw unauthorized('Tu cuenta se administra en SVA; entra desde el portal SVA');
    }

    if (!user.passwordHash) throw unauthorized('Correo o contraseña incorrectos');

    const valid = await verifyPassword(body.password, user.passwordHash);
    if (!valid) {
      recordLoginFailure(throttleKey);
      throw unauthorized('Correo o contraseña incorrectos');
    }

    clearLoginFailures(throttleKey);
    const response = await startWebSession(request, reply, user);
    return response;
  });

  /**
   * Canjea la cookie de SVA por una sesión local.
   * No crea usuarios a mano: materializa la identidad que ya existe en SVA.
   */
  app.post('/sva', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (request, reply) => {
    if (env.AUTH_MODE === 'local') {
      throw notFound('La autenticación con SVA no está habilitada');
    }

    const token = svaTokenFrom(request);
    if (!token) throw unauthorized('No hay sesión de SVA. Inicia sesión en el portal SVA.');

    try {
      const identity = await verifySvaSession(token);
      const user = await upsertSvaUser(identity);

      // Si este navegador ya tiene una sesión web válida, se reutiliza. Así
      // varias pestañas no se van cerrando entre sí y el refresco silencioso
      // no crea una sesión nueva cada vez.
      const presented = request.cookies?.[REFRESH_COOKIE];
      if (presented) {
        const stored = await findRefreshByValue(presented);
        if (!stored) {
          clearAuthCookies(reply);
          throw sessionEnded('SESSION_REVOKED');
        }
        if (stored.revokedAt) {
          clearAuthCookies(reply);
          throw sessionEnded('SESSION_REVOKED');
        }
        if (stored.userId === user.id) {
          assertSessionUsable(stored);
          if (
            stored.sessionId &&
            normalizeClientKind(stored.clientKind) === 'web'
          ) {
            return await issueWebAccessOnly(reply, user, stored, presented);
          }
        }
        // Sesión heredada, de otro usuario o de otro cliente: se descarta y
        // se crea una sesión web nueva.
        if (stored.sessionId) await revokeSession(stored.sessionId);
        else {
          await db
            .update(refreshTokens)
            .set({ revokedAt: new Date() })
            .where(eq(refreshTokens.id, stored.id));
        }
        clearAuthCookies(reply);
      }

      return await startWebSession(
        request,
        reply,
        user,
        env.SVA_REFRESH_TOKEN_TTL_DAYS,
      );
    } catch (error) {
      if (error instanceof SvaAccessError || error instanceof SvaUnavailableError) {
        throw svaError(error);
      }
      // El conflicto de correo ya viene tipado desde `upsertSvaUser`.
      throw error;
    }
  });

  /**
   * Login nativo local, solo para desarrollo y para el admin de emergencia.
   * En `AUTH_MODE=sva` queda deshabilitado, igual que el login web local.
   */
  app.post(
    '/mobile/local',
    { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } },
    async (request) => {
      if (env.AUTH_MODE === 'sva') {
        throw forbidden('El acceso local está deshabilitado: inicia sesión en SVA');
      }

      const body = mobileLocalSchema.parse(request.body);
      const throttleKey = `mobile-local:${body.email}`;
      assertLoginAllowed(throttleKey);
      const [user] = await db
        .select()
        .from(users)
        .where(sql`lower(${users.email}) = ${body.email}`)
        .limit(1);

      if (!user) {
        recordLoginFailure(throttleKey);
        throw unauthorized('Correo o contraseña incorrectos');
      }
      if (!user.isActive) throw unauthorized('Cuenta deshabilitada');
      if (env.AUTH_MODE === 'hybrid' && user.authProvider !== 'local') {
        throw unauthorized('Tu cuenta se administra en SVA; entra desde el portal SVA');
      }
      if (!user.passwordHash) throw unauthorized('Correo o contraseña incorrectos');

      const valid = await verifyPassword(body.password, user.passwordHash);
      if (!valid) {
        recordLoginFailure(throttleKey);
        throw unauthorized('Correo o contraseña incorrectos');
      }

      clearLoginFailures(throttleKey);
      const kind = mobileClientKind(request);
      await revokeOtherSessions({ userId: user.id, kind });
      return await issueMobileSession(request, user, {
        refreshDays: env.REFRESH_TOKEN_TTL_DAYS,
        deviceId: deviceIdFrom(request),
        clientKind: kind,
        bindAccessToken: false,
      });
    },
  );

  /**
   * Login nativo: canjea un token de SVA por una sesión local sin cookies.
   * La app envía `{ token }` o la cabecera `svatoken`.
   */
  app.post(
    '/mobile/sva',
    { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } },
    async (request) => {
      if (env.AUTH_MODE === 'local') {
        throw notFound('La autenticación con SVA no está habilitada');
      }

      const body = mobileSvaSchema.parse(request.body ?? {});
      const token = body.token ?? svaTokenFrom(request);
      if (!token) throw unauthorized('No hay sesión de SVA. Inicia sesión en el portal SVA.');

      try {
        const identity = await verifySvaSession(token);
        const user = await upsertSvaUser(identity);
        const kind = mobileClientKind(request);
        await revokeOtherSessions({ userId: user.id, kind });
        return await issueMobileSession(request, user, {
          refreshDays: env.SVA_REFRESH_TOKEN_TTL_DAYS,
          deviceId: deviceIdFrom(request),
          clientKind: kind,
          bindAccessToken: false,
        });
      } catch (error) {
        if (error instanceof SvaAccessError || error instanceof SvaUnavailableError) {
          throw svaError(error);
        }
        throw error;
      }
    },
  );

  /**
   * La web genera el código de alta del teléfono. Solo un administrador con
   * nombre, correo y cédula completos puede vincular un dispositivo.
   */
  app.post(
    '/mobile/pairing',
    { config: { rateLimit: { max: 5, timeWindow: '1 minute' } } },
    async (request) => {
      const auth = await requireAdmin(request);
      const [user] = await db.select().from(users).where(eq(users.id, auth.sub)).limit(1);
      if (!user) throw unauthorized('Usuario no encontrado');
      if (!user.cedula?.trim()) {
        throw badRequest('Completa tu cédula en SVA antes de vincular un teléfono');
      }

      await db
        .update(mobilePairingCodes)
        .set({ usedAt: new Date() })
        .where(
          and(
            eq(mobilePairingCodes.userId, user.id),
            isNull(mobilePairingCodes.usedAt),
          ),
        );

      const code = newPairingCode();
      const expiresAt = new Date(
        Date.now() + env.MOBILE_PAIRING_TTL_SECONDS * 1000,
      );
      await db.insert(mobilePairingCodes).values({
        userId: user.id,
        codeHash: hashHumanCode(code, 'mobile-pairing', user.id),
        createdByUserId: auth.sub,
        expiresAt,
      });

      return {
        code,
        expiresAt: expiresAt.toISOString(),
        user: {
          name: user.name,
          email: user.email,
          cedula: user.cedula,
        },
      };
    },
  );

  /**
   * Primer paso del alta: la app canjea el código por los datos del usuario y
   * un token intermedio. El código no se consume hasta confirmar la identidad
   * y demostrar la posesión de la clave del teléfono.
   */
  app.post(
    '/mobile/pair',
    { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } },
    async (request) => {
      const body = mobilePairPreviewSchema.parse(request.body ?? {});
      const normalized = normalizeHumanCode(body.code);
      if (!normalized) throw unauthorized('El código de vinculación no es válido');

      const rows = await db
        .select()
        .from(mobilePairingCodes)
        .where(
          and(
            isNull(mobilePairingCodes.usedAt),
            gt(mobilePairingCodes.expiresAt, new Date()),
          ),
        )
        .limit(100);

      let match: (typeof rows)[number] | undefined;
      for (const row of rows) {
        if (row.attempts >= env.TOTP_MAX_ATTEMPTS) continue;
        if (hashHumanCode(normalized, 'mobile-pairing', row.userId) === row.codeHash) {
          match = row;
          break;
        }
      }
      if (!match) {
        throw unauthorized('El código de vinculación no es válido o expiró');
      }

      const [user] = await db.select().from(users).where(eq(users.id, match.userId)).limit(1);
      if (!user?.isActive) throw unauthorized('La cuenta no está activa');

      const pairToken = await signPairingToken({
        userId: user.id,
        codeId: match.id,
        deviceId: body.deviceId,
      });

      return {
        user: toPublicUser(user),
        pairToken,
        expiresAt: match.expiresAt.toISOString(),
      };
    },
  );

  /**
   * Segundo paso: confirma el alta con la clave pública del teléfono y la
   * firma biométrica del payload. Solo entonces se consume el código, se
   * revoca el teléfono anterior y se emite la sesión nativa.
   */
  app.post(
    '/mobile/pair/confirm',
    { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } },
    async (request) => {
      const body = mobilePairConfirmSchema.parse(request.body ?? {});
      const token = await verifyPairingToken(body.pairToken);
      if (!token || token.deviceId !== body.deviceId) {
        throw unauthorized('La vinculación expiró. Genera un código nuevo.');
      }

      let key: ReturnType<typeof createPublicKey>;
      try {
        key = createPublicKey(body.publicKey);
      } catch {
        throw badRequest('La clave pública del dispositivo no es válida');
      }
      if (key.asymmetricKeyType !== 'ec') {
        throw badRequest('La clave del dispositivo debe ser EC P-256');
      }
      const curve = key.asymmetricKeyDetails?.namedCurve;
      if (curve && !['prime256v1', 'secp256r1'].includes(curve)) {
        throw badRequest('La clave del dispositivo debe usar la curva P-256');
      }
      if (
        !verifyDeviceAssertion({
          publicKeyPem: body.publicKey,
          payload: pairingPayload(body.pairToken, body.deviceId),
          signatureBase64: body.deviceAssertion,
        })
      ) {
        throw forbidden('No se pudo verificar la firma del dispositivo');
      }

      const [claimed] = await db
        .update(mobilePairingCodes)
        .set({ usedAt: new Date() })
        .where(
          and(
            eq(mobilePairingCodes.id, token.codeId),
            isNull(mobilePairingCodes.usedAt),
            gt(mobilePairingCodes.expiresAt, new Date()),
          ),
        )
        .returning({ id: mobilePairingCodes.id });
      if (!claimed) {
        throw unauthorized('El código de vinculación ya se usó o expiró');
      }

      const [user] = await db.select().from(users).where(eq(users.id, token.userId)).limit(1);
      if (!user?.isActive) throw unauthorized('La cuenta no está activa');

      await db
        .update(mobileDevices)
        .set({ status: 'revoked', revokedAt: new Date() })
        .where(
          and(eq(mobileDevices.userId, user.id), eq(mobileDevices.status, 'active')),
        );

      const [device] = await db
        .insert(mobileDevices)
        .values({
          userId: user.id,
          deviceId: body.deviceId,
          publicKey: body.publicKey,
          algorithm: 'ES256',
          platform: 'android',
          model: body.model,
          appVersion: body.appVersion,
          status: 'active',
          lastSeenAt: new Date(),
        })
        .onConflictDoUpdate({
          target: [mobileDevices.userId, mobileDevices.deviceId],
          set: {
            publicKey: body.publicKey,
            algorithm: 'ES256',
            platform: 'android',
            model: body.model,
            appVersion: body.appVersion,
            status: 'active',
            revokedAt: null,
            lastSeenAt: new Date(),
          },
        })
        .returning();
      if (!device) {
        throw internal('DEVICE_CREATE_FAILED', 'No se pudo registrar el dispositivo');
      }

      await revokeOtherSessions({ userId: user.id, kind: 'firma' });
      return await issueMobileSession(request, user, {
        refreshDays: env.REFRESH_TOKEN_TTL_DAYS,
        deviceId: body.deviceId,
        clientKind: 'firma',
      });
    },
  );

  /**
   * Vinculación de la app Token sin SVA: el código que generó la app Firma
   * identifica al usuario y entrega el secreto una sola vez.
   */
  app.post(
    '/token/pair',
    { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } },
    async (request) => {
      const body = tokenPairSchema.parse(request.body ?? {});
      const normalized = normalizeHumanCode(body.code);
      if (!normalized) {
        throw unauthorized('El código de vinculación de Token no es válido');
      }

      const rows = await db
        .select()
        .from(totpPairingCodes)
        .where(
          and(
            isNull(totpPairingCodes.usedAt),
            gt(totpPairingCodes.expiresAt, new Date()),
          ),
        )
        .limit(100);

      let match: (typeof rows)[number] | undefined;
      for (const row of rows) {
        if (hashHumanCode(normalized, 'pairing', row.userId) === row.codeHash) {
          match = row;
          break;
        }
      }
      if (!match) {
        throw unauthorized('El código de vinculación de Token no es válido o expiró');
      }

      const [user] = await db.select().from(users).where(eq(users.id, match.userId)).limit(1);
      if (!user?.isActive) throw unauthorized('La cuenta no está activa');

      const result = await pairToken({
        user: {
          sub: user.id,
          email: user.email,
          name: user.name,
          role: user.role,
          menus: user.menuKeys,
          clientKind: 'token',
          sessionDeviceId: body.deviceId,
        },
        mode: 'pairing',
        code: body.code,
        deviceId: body.deviceId,
        deviceLabel: body.deviceLabel,
        replace: body.replace,
      });

      await revokeOtherSessions({ userId: user.id, kind: 'token' });
      const session = await issueMobileSession(request, user, {
        refreshDays: env.REFRESH_TOKEN_TTL_DAYS,
        deviceId: body.deviceId,
        clientKind: 'token',
        bindAccessToken: false,
      });

      return { ...result, ...session };
    },
  );

  /**
   * Inicio de sesión diario, paso 1: identifica el teléfono y devuelve un
   * desafío firmado. La app lo firma con la clave EC y lo presenta junto al
   * código TOTP.
   */
  app.post(
    '/mobile/login-challenge',
    { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } },
    async (request) => {
      const body = mobileLoginChallengeSchema.parse(request.body ?? {});
      const identifier = normalizeIdentifier(body.identifier);
      if (!identifier) throw unauthorized('Escribe tu cédula o correo');

      const rows = identifier.includes('@')
        ? await db
            .select()
            .from(users)
            .where(sql`lower(${users.email}) = ${identifier}`)
            .limit(1)
        : await db
            .select()
            .from(users)
            .where(
              sql`regexp_replace(upper(${users.cedula}), '[^A-Z0-9]', '', 'g') = ${identifier}`,
            )
            .limit(1);
      const user = rows[0];
      if (!user?.isActive) {
        throw unauthorized('No se pudo iniciar sesión con este teléfono');
      }

      const [device] = await db
        .select()
        .from(mobileDevices)
        .where(
          and(
            eq(mobileDevices.userId, user.id),
            eq(mobileDevices.deviceId, body.deviceId),
          ),
        )
        .limit(1);
      if (!device) {
        throw unauthorized('No se pudo iniciar sesión con este teléfono');
      }
      if (device.status !== 'active') {
        throw new AppError(
          401,
          'DEVICE_REVOKED',
          'Este teléfono fue desvinculado. Pide un nuevo código en la web.',
        );
      }

      const [credential] = await db
        .select({ id: totpCredentials.id })
        .from(totpCredentials)
        .where(eq(totpCredentials.userId, user.id))
        .limit(1);

      const nonce = newDeviceNonce();
      const challengeToken = await signLoginChallenge({
        userId: user.id,
        deviceId: body.deviceId,
        identifier,
        nonce,
      });

      return {
        challengeToken,
        nonce,
        expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
        requiresTotp: Boolean(credential),
        hasToken: Boolean(credential),
        identifier,
        user: toPublicUser(user),
      };
    },
  );

  /** Inicio de sesión diario, paso 2: firma del teléfono + TOTP/recuperación. */
  app.post(
    '/mobile/login',
    { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } },
    async (request) => {
      const body = mobileLoginSchema.parse(request.body ?? {});
      const challenge = await verifyLoginChallenge(body.challengeToken);
      if (!challenge || challenge.deviceId !== body.deviceId) {
        throw unauthorized('El inicio de sesión expiró. Vuelve a intentarlo');
      }
      const identifier = normalizeIdentifier(body.identifier);
      if (identifier !== challenge.identifier) {
        throw unauthorized('Los datos no coinciden con este teléfono');
      }

      const [user] = await db
        .select()
        .from(users)
        .where(eq(users.id, challenge.userId))
        .limit(1);
      if (!user?.isActive) throw unauthorized('La cuenta no está activa');

      const [device] = await db
        .select()
        .from(mobileDevices)
        .where(
          and(
            eq(mobileDevices.userId, user.id),
            eq(mobileDevices.deviceId, body.deviceId),
          ),
        )
        .limit(1);
      if (!device) throw forbidden('Este teléfono ya no está autorizado');
      if (device.status !== 'active') {
        throw new AppError(
          401,
          'DEVICE_REVOKED',
          'Este teléfono fue desvinculado. Pide un nuevo código en la web.',
        );
      }

      if (
        !verifyDeviceAssertion({
          publicKeyPem: device.publicKey,
          payload: loginPayload(
            challenge.nonce,
            body.deviceId,
            challenge.identifier,
          ),
          signatureBase64: body.deviceAssertion,
        })
      ) {
        throw forbidden('No se pudo verificar la firma del dispositivo');
      }

      const [credential] = await db
        .select({ id: totpCredentials.id })
        .from(totpCredentials)
        .where(eq(totpCredentials.userId, user.id))
        .limit(1);

      if (body.code) {
        await verifyUserTotp({
          userId: user.id,
          code: body.code,
          purpose: 'login',
        });
      } else if (body.recoveryCode) {
        const hashes = recoveryCodeHashes(body.recoveryCode, user.id);
        const [recovery] = await db
          .select()
          .from(totpRecoveryCodes)
          .where(
            and(
              eq(totpRecoveryCodes.userId, user.id),
              inArray(totpRecoveryCodes.codeHash, hashes),
              isNull(totpRecoveryCodes.usedAt),
            ),
          )
          .limit(1);
        if (!recovery) {
          throw unauthorized('El código de recuperación no es válido o ya se usó');
        }
        const [claimed] = await db
          .update(totpRecoveryCodes)
          .set({ usedAt: new Date() })
          .where(
            and(
              eq(totpRecoveryCodes.id, recovery.id),
              isNull(totpRecoveryCodes.usedAt),
            ),
          )
          .returning({ id: totpRecoveryCodes.id });
        if (!claimed) {
          throw unauthorized('El código de recuperación ya se usó');
        }
      } else if (credential) {
        throw badRequest('Escribe el código de SirpefOffice Token');
      }

      await db
        .update(mobileDevices)
        .set({ lastSeenAt: new Date() })
        .where(eq(mobileDevices.id, device.id));

      await revokeOtherSessions({ userId: user.id, kind: 'firma' });
      return await issueMobileSession(request, user, {
        refreshDays: env.REFRESH_TOKEN_TTL_DAYS,
        deviceId: body.deviceId,
        clientKind: 'firma',
      });
    },
  );

  /** Renueva la sesión nativa rotando el refresh token. */
  app.post('/mobile/refresh', async (request) => {
    const body = mobileRefreshSchema.parse(request.body ?? {});
    const stored = await findRefreshByValue(body.refreshToken);

    if (!stored) throw unauthorized('Sesión expirada, vuelve a iniciar sesión');
    if (stored.revokedAt) throw sessionEnded('SESSION_REVOKED');
    assertSessionUsable(stored);

    if (stored.deviceId) {
      const requestDevice = deviceIdFrom(request);
      if (!requestDevice || requestDevice !== stored.deviceId) {
        throw unauthorized('La sesión no pertenece a este dispositivo');
      }
      // El teléfono Token no tiene login diario: su sesión solo consulta el
      // estado y permite desvincular. El secreto TOTP vive cifrado en el
      // teléfono, así que no se le exige reautenticación periódica. Si no,
      // la app Token cerraría sesión cada día y el usuario se quedaría sin el
      // código que la app Firma necesita para entrar.
      const kind = normalizeClientKind(stored.clientKind);
      const maxAgeMs = env.MOBILE_REAUTH_HOURS * 60 * 60 * 1000;
      if (
        kind !== 'token' &&
        (env.MOBILE_REAUTH_HOURS === 0 ||
          Date.now() - stored.authAt.getTime() > maxAgeMs)
      ) {
        throw new AppError(
          401,
          'REAUTH_REQUIRED',
          'Vuelve a iniciar sesión con tu cédula o correo, huella y Token',
        );
      }
    }

    const [user] = await db.select().from(users).where(eq(users.id, stored.userId)).limit(1);
    if (!user) throw unauthorized('Usuario no encontrado');
    if (!user.isActive) throw unauthorized('Cuenta deshabilitada');

    await db
      .update(refreshTokens)
      .set({ revokedAt: new Date() })
      .where(eq(refreshTokens.id, stored.id));

    const days =
      user.authProvider === 'sva'
        ? env.SVA_REFRESH_TOKEN_TTL_DAYS
        : env.REFRESH_TOKEN_TTL_DAYS;
    return await issueMobileSession(request, user, {
      refreshDays: days,
      deviceId: stored.deviceId ?? undefined,
      sessionId: stored.sessionId ?? newSessionId(),
      clientKind: stored.sessionId
        ? normalizeClientKind(stored.clientKind)
        : mobileClientKind(request),
      authAt: stored.authAt,
      lastActivityAt: new Date(),
      bindAccessToken: Boolean(stored.deviceId),
    });
  });

  /** Revoca la sesión nativa sin depender de cookies. */
  app.post('/mobile/logout', async (request) => {
    const body = mobileRefreshSchema.partial().parse(request.body ?? {});
    if (body.refreshToken) {
      const stored = await findRefreshByValue(body.refreshToken);
      if (stored?.sessionId) await revokeSession(stored.sessionId);
      else if (stored) {
        await db
          .update(refreshTokens)
          .set({ revokedAt: new Date() })
          .where(eq(refreshTokens.id, stored.id));
      }
    }
    return { ok: true };
  });

  /** Fuerza una sincronización manual con SVA (solo administradores). */
  app.post('/sva/sync', async (request) => {
    if (env.AUTH_MODE === 'local') {
      throw notFound('La sincronización con SVA no está habilitada');
    }

    const auth = await authenticate(request);
    if (auth.role !== 'admin') throw forbidden('Solo los administradores pueden sincronizar');

    try {
      return await syncSvaUsers();
    } catch (error) {
      if (error instanceof SvaUnavailableError) throw svaError(error);
      throw error;
    }
  });

  /** Renueva el access token rotando el refresh token. */
  app.post('/refresh', async (request, reply) => {
    const presented = request.cookies?.[REFRESH_COOKIE];
    if (!presented) throw unauthorized('No hay sesión que renovar');

    const stored = await findRefreshByValue(presented);
    if (!stored) {
      clearAuthCookies(reply);
      throw sessionEnded('SESSION_REVOKED');
    }
    if (stored.revokedAt) {
      clearAuthCookies(reply);
      throw sessionEnded('SESSION_REVOKED');
    }
    try {
      assertSessionUsable(stored);
    } catch (error) {
      clearAuthCookies(reply);
      throw error;
    }

    const [user] = await db.select().from(users).where(eq(users.id, stored.userId)).limit(1);
    if (!user) {
      clearAuthCookies(reply);
      throw unauthorized('Usuario no encontrado');
    }
    if (!user.isActive) {
      clearAuthCookies(reply);
      throw unauthorized('Cuenta deshabilitada');
    }

    // Rotación: se revoca el token presentado y se emite uno nuevo dentro de
    // la misma sesión, conservando la última actividad.
    await db
      .update(refreshTokens)
      .set({ revokedAt: new Date() })
      .where(eq(refreshTokens.id, stored.id));

    const days =
      user.authProvider === 'sva'
        ? env.SVA_REFRESH_TOKEN_TTL_DAYS
        : env.REFRESH_TOKEN_TTL_DAYS;
    return await issueSession(request, reply, user, {
      refreshDays: days,
      sessionId: stored.sessionId ?? newSessionId(),
      authAt: stored.authAt,
      lastActivityAt: stored.lastActivityAt,
    });
  });

  /** Cierre de sesión: revoca la sesión completa y limpia cookies. */
  app.post('/logout', async (request, reply) => {
    const presented = request.cookies?.[REFRESH_COOKIE];
    if (presented) {
      const stored = await findRefreshByValue(presented);
      if (stored?.sessionId) await revokeSession(stored.sessionId);
      else if (stored) {
        await db
          .update(refreshTokens)
          .set({ revokedAt: new Date() })
          .where(eq(refreshTokens.id, stored.id));
      }
    }
    clearAuthCookies(reply);
    return { ok: true };
  });

  /**
   * Marca actividad real del usuario en la web. El sondeo de la bandeja y el
   * WebSocket no llaman aquí, así que no mantienen viva una sesión inactiva.
   */
  app.post(
    '/activity',
    { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } },
    async (request) => {
      const auth = await authenticate(request);
      if (auth.sid) await touchSessionBySessionId(auth.sid);
      return {
        ok: true,
        idleMinutes: idleMinutesForKind('web'),
      };
    },
  );

  /** Datos del usuario autenticado. */
  app.get('/me', async (request, reply) => {
    const auth = await authenticate(request);
    const [user] = await db.select().from(users).where(eq(users.id, auth.sub)).limit(1);
    if (!user) {
      clearAuthCookies(reply);
      throw unauthorized('Usuario no encontrado');
    }
    return { user: toPublicUser(user) };
  });

  /** Capacidades del usuario para el flujo de oficinas y firma. */
  app.get('/capabilities', async (request) => {
    const auth = await authenticate(request);
    return getUserCapabilities(auth.sub);
  });

  /** Actualiza el perfil (nombre, avatar y contraseña). */
  app.patch('/me', async (request) => {
    const auth = await authenticate(request);
    const body = updateMeSchema.parse(request.body);

    const [user] = await db.select().from(users).where(eq(users.id, auth.sub)).limit(1);
    if (!user) throw unauthorized('Usuario no encontrado');

    if (user.authProvider === 'sva') {
      throw forbidden('Tu perfil se administra en SVA: allí se cambian nombre, correo y contraseña');
    }

    const patch: Partial<typeof users.$inferInsert> = { updatedAt: new Date() };

    if (body.name !== undefined) patch.name = body.name;
    if (body.avatarUrl !== undefined) patch.avatarUrl = body.avatarUrl;

    if (body.newPassword) {
      if (!user.passwordHash) throw badRequest('Esta cuenta no tiene contraseña local');
      const ok = await verifyPassword(body.currentPassword ?? '', user.passwordHash);
      if (!ok) throw badRequest('La contraseña actual no es correcta');
      patch.passwordHash = await hashPassword(body.newPassword);
    }

    const [updated] = await db.update(users).set(patch).where(eq(users.id, user.id)).returning();
    if (!updated) throw internal('PROFILE_UPDATE_FAILED', 'No se pudo actualizar el perfil');

    return { user: toPublicUser(updated) };
  });

  /** Asigna o retira la oficina de una persona (solo administradores). */
  app.put('/users/:id/office', async (request) => {
    const admin = await requireAdmin(request);
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    const body = z
      .object({ officeId: z.uuid().nullable() })
      .parse(request.body);

    const [target] = await db
      .select({ id: users.id, officeId: users.officeId })
      .from(users)
      .where(eq(users.id, id))
      .limit(1);

    if (!target) throw notFound('Usuario no encontrado');

    let officeName: string | null = null;
    if (body.officeId) {
      const [office] = await db
        .select({ id: offices.id, name: offices.name, isActive: offices.isActive })
        .from(offices)
        .where(eq(offices.id, body.officeId))
        .limit(1);

      if (!office) {
        throw notFound('La oficina indicada no existe');
      }
      if (!office.isActive) {
        throw conflict('La oficina indicada está inactiva', { field: 'officeId' });
      }
      officeName = office.name;
    }

    if (target.officeId !== body.officeId) {
      await closeOfficeSignerDesignations(
        target.id,
        { exceptOfficeId: body.officeId, reason: 'Cambio de oficina' },
      );

      await db
        .update(users)
        .set({ officeId: body.officeId, updatedAt: new Date() })
        .where(eq(users.id, target.id));
    }

    return {
      ok: true,
      userId: target.id,
      officeId: body.officeId,
      officeName,
      actorId: admin.sub,
    };
  });

  /** Lista de usuarios activos, para compartir documentos (solo lectura). */
  app.get('/users', async (request) => {
    const auth = await authenticate(request);
    if (auth.role !== 'admin') {
      // Un miembro puede buscar usuarios para compartir, pero no ve emails completos
      const rows = await db
        .select({ id: users.id, name: users.name, role: users.role, avatarUrl: users.avatarUrl })
        .from(users)
        .where(eq(users.isActive, true))
        .limit(200);
      return { items: rows };
    }
    const rows = await db
      .select()
      .from(users)
      .where(eq(users.isActive, true))
      .limit(500);
    return { items: rows.map(toPublicUser) };
  });
}

export { ACCESS_COOKIE, REFRESH_COOKIE };

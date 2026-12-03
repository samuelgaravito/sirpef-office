import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

import { config as loadEnvFile } from 'dotenv';
import { z } from 'zod';

/**
 * Carga backend/.env. También acepta ../.env como respaldo si se arranca
 * desde otra carpeta.
 */
function loadDotEnv(): void {
  const candidates = [
    resolve(process.cwd(), '.env'),
    resolve(process.cwd(), '../.env'),
  ];
  for (const path of candidates) {
    if (existsSync(path)) loadEnvFile({ path, override: false });
  }
}
loadDotEnv();

const bool = z
  .string()
  .optional()
  .transform((v) => v === 'true' || v === '1');

/** Booleano opcional de tres estados: `undefined` deja el valor por defecto. */
const optionalBool = z
  .string()
  .optional()
  .transform((v) => {
    if (v === undefined || v.trim() === '') return undefined;
    return v === 'true' || v === '1';
  });

/** Booleano que arranca en `true` cuando la variable no está definida. */
const boolTrueByDefault = z
  .string()
  .optional()
  .transform((v) => (v === undefined || v.trim() === '' ? true : v === 'true' || v === '1'));

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3101),
  HOST: z.string().default('0.0.0.0'),
  CORS_ORIGIN: z.string().default('http://localhost:5173'),

  /**
   * Fuerza el flag Secure de las cookies de sesión.
   * Sin definir: true en production, false en el resto.
   * Ponlo en false para probar sobre HTTP sin cambiar NODE_ENV.
   */
  COOKIE_SECURE: optionalBool,

  DATABASE_URL: z.string().min(1, 'DATABASE_URL es obligatorio'),

  JWT_ACCESS_SECRET: z.string().min(16, 'JWT_ACCESS_SECRET debe tener al menos 16 caracteres'),
  JWT_REFRESH_SECRET: z.string().min(16, 'JWT_REFRESH_SECRET debe tener al menos 16 caracteres'),
  /**
   * Vida del access token. El frontend renueva solo con la cookie de refresco,
   * así que este valor define cada cuánto se hace ese canje silencioso.
   */
  ACCESS_TOKEN_TTL: z.string().default('8h'),
  /** Vida del refresh token local: define cuánto sobrevive la sesión sin login. */
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().positive().default(90),

  /* ── Política de sesión ────────────────────────────────────────────── */
  /** Minutos sin actividad antes de cerrar una sesión. 0 desactiva el corte. */
  SESSION_IDLE_MINUTES: z.coerce.number().int().min(0).default(30),
  /** Tope absoluto de la sesión, en horas. 0 = sin tope. */
  SESSION_MAX_HOURS: z.coerce.number().int().min(0).default(0),
  /** Override opcional para la web; si falta usa SESSION_IDLE_MINUTES. */
  WEB_IDLE_MINUTES: z.coerce.number().int().min(0).optional(),
  /** Override opcional para la app Firma; si falta usa SESSION_IDLE_MINUTES. */
  MOBILE_IDLE_MINUTES: z.coerce.number().int().min(0).optional(),
  /**
   * La app Token no depende de la sesión para generar códigos (el secreto
   * vive cifrado en el teléfono), así que por defecto no se corta por
   * inactividad. 0 desactiva el corte.
   */
  TOKEN_IDLE_MINUTES: z.coerce.number().int().min(0).default(0),
  /**
   * Alcance de la sesión única:
   * off    → varias sesiones simultáneas.
   * web    → solo se cierra la sesión web anterior.
   * client → una sesión por tipo de cliente (web, firma, token).
   * global → una única sesión para todo el usuario (no recomendado con Token).
   */
  SINGLE_SESSION_SCOPE: z.enum(['off', 'web', 'client', 'global']).default('client'),

  SEED_ADMIN_EMAIL: z.string().default('admin@sirpefoffice.local'),
  SEED_ADMIN_PASSWORD: z.string().default('admin'),
  SEED_ADMIN_NAME: z.string().default('Administrador'),

  /* ── SVA (registro único de identidad) ─────────────────────────────── */
  /**
   * local: solo cuentas locales (comportamiento histórico).
   * hybrid: SVA manda; se conserva el admin local de emergencia.
   * sva: solo SVA; el login local queda deshabilitado.
   */
  AUTH_MODE: z.enum(['local', 'hybrid', 'sva']).default('local'),
  SVA_SERVER_URL: z.string().default(''),
  SVA_API_KEY: z.string().default(''),
  SVA_TIMEOUT_MS: z.coerce.number().int().positive().default(8_000),
  SVA_SYNC_INTERVAL_MS: z.coerce.number().int().positive().default(10 * 60 * 1_000),
  /** Los usuarios de SVA renuevan su sesión local durante 30 días. */
  SVA_REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().positive().default(30),

  AI_PROVIDER: z.enum(['openai', 'anthropic', 'gemini', 'ollama', 'none']).default('none'),
  AI_BASE_URL: z.string().default('https://api.openai.com/v1'),
  AI_API_KEY: z.string().default(''),
  AI_MODEL: z.string().default('gpt-4o-mini'),
  ANTHROPIC_API_KEY: z.string().default(''),
  ANTHROPIC_MODEL: z.string().default('claude-sonnet-4-5'),
  GEMINI_API_KEY: z.string().default(''),
  GEMINI_MODEL: z.string().default('gemini-2.0-flash'),
  OLLAMA_BASE_URL: z.string().default('http://localhost:11434'),
  OLLAMA_MODEL: z.string().default('llama3.1'),
  /**
   * Ventana de contexto que se le pide al proveedor local en cada llamada.
   *
   * Ollama usa 4 096 tokens por defecto y, cuando el prompt no cabe, **recorta
   * por el principio**: el modelo pierde el prompt de sistema y el cuerpo de la
   * plantilla (justo lo que define la redacción) y responde a ciegas. El
   * redactor manda reglas + plantilla + documento + conversación, así que se
   * pide 8 192 explícitamente.
   */
  AI_NUM_CTX: z.coerce.number().int().positive().default(8_192),
  /**
   * Espera máxima de las APIs alojadas (OpenAI, Anthropic, Gemini): responden
   * en segundos.
   */
  AI_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),
  /**
   * Espera máxima de los proveedores locales (Ollama). Sin GPU, un modelo de
   * 7B redacta a unos pocos tokens por segundo: un documento entero puede
   * tardar varios minutos y no debe cortarse antes de tiempo.
   */
  AI_LOCAL_TIMEOUT_MS: z.coerce.number().int().positive().default(600_000),
  /**
   * Si un usuario tiene un equipo conectado por el túnel, la IA se atiende en
   * esa máquina en lugar del proveedor del servidor. Con `false` el túnel
   * queda inerte y todo sigue yendo al proveedor configurado.
   */
  AI_NODE_ENABLED: boolTrueByDefault,

  CHROME_PATH: z.string().default('/usr/bin/google-chrome'),
  EXPORT_DIR: z.string().default('./data/exports'),

  /* ── Firma electrónica móvil ───────────────────────────────────────── */
  /** Base pública para los enlaces de verificación del certificado. */
  PUBLIC_APP_URL: z.string().default('http://localhost:5173'),
  /** Vida de un desafío de firma: debe dar tiempo a dibujar y autenticarse. */
  SIGNATURE_CHALLENGE_TTL_SECONDS: z.coerce.number().int().positive().default(300),
  /** Tamaño máximo del PNG de la rúbrica. */
  SIGNATURE_MAX_PNG_BYTES: z.coerce.number().int().positive().default(524_288),
  /** Carpeta de PDFs sellados y certificados. */
  SIGNATURE_DIR: z.string().default('./data/signatures'),
  /** Prefijo legible de la serie del certificado. */
  SIGNATURE_CERT_SERIAL_PREFIX: z.string().default('SF'),

  /* ── Desbloqueo de exportación con QR ──────────────────────────────── */
  /**
   * Si es true, exportar exige escanear un QR con el teléfono de firma.
   * Se puede desactivar temporalmente sin tocar código.
   */
  EXPORT_UNLOCK_ENABLED: boolTrueByDefault,
  /** Vida del QR mientras el teléfono no lo escanea. */
  EXPORT_UNLOCK_REQUEST_TTL_SECONDS: z.coerce.number().int().positive().default(120),
  /** Ventana para elegir el formato después de escanear (una sola descarga). */
  EXPORT_UNLOCK_GRANT_TTL_SECONDS: z.coerce.number().int().positive().default(120),

  /* ── Bandeja ───────────────────────────────────────────────────────── */
  /**
   * Tope de destinatarios de un envío. Se resuelve después de expandir las
   * oficinas, excluir al remitente y descartar inactivos.
   */
  INBOX_MAX_RECIPIENTS: z.coerce.number().int().positive().default(1_000),

  /* ── Token TOTP de autorización de firma ──────────────────────────── */
  /** Emisor que aparece en la URI otpauth://. */
  TOTP_ISSUER: z.string().default('SirpefOffice'),
  TOTP_PERIOD: z.coerce.number().int().positive().default(30),
  TOTP_DIGITS: z.coerce.number().int().min(6).max(8).default(6),
  /** Pasos de tolerancia hacia atrás y adelante. */
  TOTP_WINDOW: z.coerce.number().int().min(0).max(2).default(1),
  TOTP_MAX_ATTEMPTS: z.coerce.number().int().positive().default(5),
  TOTP_PAIRING_TTL_SECONDS: z.coerce.number().int().positive().default(300),
  /** Vigencia del código de alta del teléfono de firma. */
  MOBILE_PAIRING_TTL_SECONDS: z.coerce.number().int().positive().default(900),
  /**
   * Horas que dura una sesión móvil antes de exigir de nuevo
   * cédula/correo + huella + TOTP. 0 obliga a reautenticar en cada refresh.
   */
  MOBILE_REAUTH_HOURS: z.coerce.number().int().min(0).default(24),
  TOTP_RECOVERY_CODE_COUNT: z.coerce.number().int().min(1).max(20).default(3),
  /**
   * Si es true, aprobar y sellar exige un desafío autorizado con TOTP.
   * Se puede dejar en false durante el despliegue escalonado.
   */
  TOTP_REQUIRED_FOR_SIGNING: boolTrueByDefault,
  /**
   * Llavero de claves de cifrado: JSON `{"1":"base64-de-32-bytes"}`.
   * En desarrollo, si está vacío, se deriva una clave temporal de JWT_ACCESS_SECRET.
   */
  TOTP_ENCRYPTION_KEYS: z.string().default(''),
  TOTP_ACTIVE_KEY_ID: z.string().default('1'),

  GOOGLE_CLIENT_ID: z.string().default(''),
  GOOGLE_CLIENT_SECRET: z.string().default(''),
  GOOGLE_REDIRECT_URI: z.string().default('http://localhost:3101/auth/google/callback'),
  GOOGLE_DOCUMENT_ID: z.string().default(''),

  /* ── Notificaciones push ──────────────────────────────────────────── */
  /** Claves VAPID para Web Push (generar con `npx web-push generate-vapid-keys`). */
  VAPID_PUBLIC_KEY: z.string().default(''),
  VAPID_PRIVATE_KEY: z.string().default(''),
  VAPID_SUBJECT: z.string().default('mailto:soporte@sirpefoffice.local'),
  /** JSON de la cuenta de servicio de Firebase, en base64 o ruta a un archivo. */
  FCM_SERVICE_ACCOUNT_JSON: z.string().default(''),

  // Reservado para futuros usos
  ENABLE_TRACKED_CHANGES: bool,
});

const parsed = envSchema
  .superRefine((value, ctx) => {
    if (value.AUTH_MODE === 'local') return;
    if (!value.SVA_SERVER_URL) {
      ctx.addIssue({
        code: 'custom',
        path: ['SVA_SERVER_URL'],
        message: 'SVA_SERVER_URL es obligatorio cuando AUTH_MODE es hybrid o sva',
      });
    }
    if (!value.SVA_API_KEY) {
      ctx.addIssue({
        code: 'custom',
        path: ['SVA_API_KEY'],
        message: 'SVA_API_KEY es obligatorio cuando AUTH_MODE es hybrid o sva',
      });
    }
  })
  .safeParse(process.env);

if (!parsed.success) {
  const issues = parsed.error.issues.map((i) => `  · ${i.path.join('.')}: ${i.message}`).join('\n');
  console.error('\n✖ Configuración inválida:\n' + issues);
  console.error('\nRevisa el archivo .env (plantilla en .env.example).\n');
  process.exit(1);
}

export const env = parsed.data;

export const isProduction = env.NODE_ENV === 'production';

export const corsOrigins = env.CORS_ORIGIN.split(',')
  .map((s) => s.trim())
  .filter(Boolean);

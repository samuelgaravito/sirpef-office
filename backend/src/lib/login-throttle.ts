import { AppError } from './errors.js';

/**
 * Límite de intentos de acceso por cuenta (además del límite global por IP).
 *
 * Es un contador en memoria del proceso: suficiente para una instancia de la
 * API y para frenar fuerza bruta distribuida contra una cuenta concreta. Si
 * se escala horizontalmente, conviene moverlo a PostgreSQL o Redis.
 */
const WINDOW_MS = 15 * 60_000;
const MAX_FAILURES = 5;
const LOCK_MS = 15 * 60_000;
const MAX_TRACKED_KEYS = 20_000;

interface ThrottleEntry {
  failures: number[];
  lockedUntil: number;
}

const entries = new Map<string, ThrottleEntry>();

function prune(entry: ThrottleEntry, now: number): void {
  const cutoff = now - WINDOW_MS;
  entry.failures = entry.failures.filter((at) => at > cutoff);
  if (entry.lockedUntil <= now) entry.lockedUntil = 0;
}

function entryFor(key: string, now: number): ThrottleEntry {
  const existing = entries.get(key);
  if (existing) {
    prune(existing, now);
    return existing;
  }
  if (entries.size >= MAX_TRACKED_KEYS) {
    for (const [oldKey, value] of entries) {
      prune(value, now);
      if (value.failures.length === 0 && value.lockedUntil === 0) entries.delete(oldKey);
      if (entries.size < MAX_TRACKED_KEYS) break;
    }
  }
  const created: ThrottleEntry = { failures: [], lockedUntil: 0 };
  entries.set(key, created);
  return created;
}

export function assertLoginAllowed(key: string): void {
  const now = Date.now();
  const entry = entryFor(key, now);
  if (entry.lockedUntil > now) {
    const seconds = Math.ceil((entry.lockedUntil - now) / 1000);
    throw new AppError(
      429,
      'LOGIN_LOCKED',
      `Demasiados intentos fallidos. Inténtalo de nuevo en ${seconds} segundos.`,
    );
  }
}

export function recordLoginFailure(key: string): void {
  const now = Date.now();
  const entry = entryFor(key, now);
  entry.failures.push(now);
  prune(entry, now);
  if (entry.failures.length >= MAX_FAILURES) {
    entry.lockedUntil = now + LOCK_MS;
    entry.failures = [];
    throw new AppError(
      429,
      'LOGIN_LOCKED',
      'Demasiados intentos fallidos. La cuenta queda bloqueada temporalmente durante 15 minutos.',
    );
  }
}

export function clearLoginFailures(key: string): void {
  entries.delete(key);
}

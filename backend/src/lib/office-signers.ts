import { and, eq, isNull, ne } from 'drizzle-orm';

import { db } from '../db/index.js';
import { officeSigners } from '../db/schema.js';
import type { DbExecutor } from './numbering.js';

/**
 * Cierra las designaciones de firmante de oficina de una persona.
 *
 * Se usa al moverla de oficina o al retirarla de una oficina: las
 * designaciones son históricas (`valid_to`), no se borran. Las designaciones
 * de respaldo globales (`kind = 'backup'`) no se tocan.
 */
export async function closeOfficeSignerDesignations(
  userId: string,
  options: {
    /** Cierra solo la designación de esta oficina. */
    onlyOfficeId?: string | null;
    /** Cierra todas las designaciones salvo la de esta oficina. */
    exceptOfficeId?: string | null;
    reason: string;
  },
  executor: DbExecutor = db,
): Promise<void> {
  const now = new Date();
  const conditions = [
    eq(officeSigners.userId, userId),
    eq(officeSigners.kind, 'office'),
    isNull(officeSigners.validTo),
  ];

  if (options.onlyOfficeId) {
    conditions.push(eq(officeSigners.officeId, options.onlyOfficeId));
  } else if (options.exceptOfficeId) {
    conditions.push(ne(officeSigners.officeId, options.exceptOfficeId));
  }

  await executor
    .update(officeSigners)
    .set({ validTo: now, endedReason: options.reason })
    .where(and(...conditions));
}

/** ¿La persona tiene una designación vigente de firmante de esa oficina? */
export async function isActiveOfficeSigner(
  userId: string,
  officeId: string | null,
  executor: DbExecutor = db,
): Promise<boolean> {
  if (!officeId) return false;
  const [row] = await executor
    .select({ id: officeSigners.id })
    .from(officeSigners)
    .where(
      and(
        eq(officeSigners.userId, userId),
        eq(officeSigners.kind, 'office'),
        eq(officeSigners.officeId, officeId),
        isNull(officeSigners.validTo),
      ),
    )
    .limit(1);
  return Boolean(row);
}

/** ¿La persona es firmante de respaldo global? */
export async function isActiveBackupSigner(
  userId: string,
  executor: DbExecutor = db,
): Promise<boolean> {
  const [row] = await executor
    .select({ id: officeSigners.id })
    .from(officeSigners)
    .where(
      and(
        eq(officeSigners.userId, userId),
        eq(officeSigners.kind, 'backup'),
        isNull(officeSigners.validTo),
      ),
    )
    .limit(1);
  return Boolean(row);
}

import { and, eq, inArray } from 'drizzle-orm';

import { db } from '../../db/index.js';
import { offices, users } from '../../db/schema.js';
import { badRequest } from '../../lib/errors.js';

export interface RecipientResolution {
  recipientIds: string[];
  offices: Array<{ id: string; name: string; count: number }>;
  excluded: {
    sender: boolean;
    inactive: number;
    duplicates: number;
  };
  overLimit: boolean;
  limit: number;
}

/**
 * Resuelve la lista final de destinatarios de un envío.
 *
 * Es la **misma función** que usan la vista previa y el envío real: une
 * selección individual y oficinas, deduplica, excluye al remitente y descarta
 * a los usuarios inactivos. Guardar y previsualizar nunca pueden discrepar.
 */
export async function resolveRecipients(input: {
  senderId: string;
  recipientIds?: string[];
  officeIds?: string[];
  limit: number;
}): Promise<RecipientResolution> {
  const requestedRecipientIds = [...new Set(input.recipientIds ?? [])];
  const requestedOfficeIds = [...new Set(input.officeIds ?? [])];

  const officeRows = requestedOfficeIds.length
    ? await db
        .select({ id: offices.id, name: offices.name })
        .from(offices)
        .where(
          and(
            inArray(offices.id, requestedOfficeIds),
            eq(offices.isActive, true),
          ),
        )
    : [];

  if (officeRows.length !== requestedOfficeIds.length) {
    throw badRequest(
      'Una o más oficinas no existen o están inactivas. Actualiza la lista e inténtalo de nuevo.',
      { field: 'officeIds' },
    );
  }

  const officeMemberRows = requestedOfficeIds.length
    ? await db
        .select({ userId: users.id })
        .from(users)
        .where(
          and(
            inArray(users.officeId, requestedOfficeIds),
            eq(users.isActive, true),
          ),
        )
    : [];

  const rawIds = [
    ...requestedRecipientIds,
    ...officeMemberRows.map((row) => row.userId),
  ];
  const uniqueIds = [...new Set(rawIds)];

  const activeRows = uniqueIds.length
    ? await db
        .select({ id: users.id, officeId: users.officeId })
        .from(users)
        .where(and(inArray(users.id, uniqueIds), eq(users.isActive, true)))
    : [];

  const activeById = new Map(activeRows.map((row) => [row.id, row]));
  const senderExcluded = uniqueIds.includes(input.senderId);

  let inactive = 0;
  for (const id of uniqueIds) {
    if (id === input.senderId) continue;
    if (!activeById.has(id)) inactive += 1;
  }

  const recipientIds = uniqueIds.filter(
    (id) => id !== input.senderId && activeById.has(id),
  );

  const selectedOfficeIds = new Set(requestedOfficeIds);
  const officeCounts = new Map<string, number>();
  for (const id of recipientIds) {
    const officeId = activeById.get(id)?.officeId;
    if (officeId && selectedOfficeIds.has(officeId)) {
      officeCounts.set(officeId, (officeCounts.get(officeId) ?? 0) + 1);
    }
  }

  return {
    recipientIds,
    offices: officeRows.map((office) => ({
      id: office.id,
      name: office.name,
      count: officeCounts.get(office.id) ?? 0,
    })),
    excluded: {
      sender: senderExcluded,
      inactive,
      duplicates: rawIds.length - uniqueIds.length,
    },
    overLimit: recipientIds.length > input.limit,
    limit: input.limit,
  };
}

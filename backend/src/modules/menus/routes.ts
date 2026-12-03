import { asc, eq, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { MENU_CATALOG, MENU_KEYS, normalizeMenuKeys } from '@sirpefoffice/shared';
import type { UserMenuAssignment } from '@sirpefoffice/shared';

import { db } from '../../db/index.js';
import { officeSigners, offices, users } from '../../db/schema.js';
import { authenticate, requireAdmin } from '../../lib/auth-guard.js';
import { notFound } from '../../lib/errors.js';
import { toPublicUser } from '../../lib/mappers.js';

const updateMenusSchema = z.object({
  menus: z.array(z.enum(MENU_KEYS)),
});

export async function menuRoutes(app: FastifyInstance): Promise<void> {
  /** Catálogo de secciones disponibles para la pantalla de asignación. */
  app.get('/catalog', async (request) => {
    await authenticate(request);
    return { menus: MENU_CATALOG };
  });

  /** Usuarios locales con los menús que tienen asignados (solo administradores). */
  app.get('/users', async (request) => {
    await requireAdmin(request);

    const rows = await db
      .select({
        user: users,
        officeName: offices.name,
        isOfficeSigner: sql<boolean>`exists (
          select 1 from ${officeSigners}
          where ${officeSigners.userId} = ${users.id}
            and ${officeSigners.kind} = 'office'
            and ${officeSigners.officeId} = ${users.officeId}
            and ${officeSigners.validTo} is null
        )`,
      })
      .from(users)
      .leftJoin(offices, eq(offices.id, users.officeId))
      .orderBy(asc(users.name));

    const items: UserMenuAssignment[] = rows.map((row) => ({
      ...toPublicUser(row.user),
      officeId: row.user.officeId,
      officeName: row.officeName,
      isOfficeSigner: Boolean(row.isOfficeSigner),
    }));

    return { items };
  });

  /** Reemplaza la selección de menús de un usuario. */
  app.put('/users/:id', async (request) => {
    await requireAdmin(request);

    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    const body = updateMenusSchema.parse(request.body);

    const [updated] = await db
      .update(users)
      .set({
        menuKeys: normalizeMenuKeys(body.menus),
        updatedAt: new Date(),
      })
      .where(eq(users.id, id))
      .returning();

    if (!updated) throw notFound('Usuario no encontrado');

    return { user: toPublicUser(updated) };
  });
}

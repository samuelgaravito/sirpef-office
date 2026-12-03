import { and, asc, count, eq, ilike, isNull, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import type {
  ApproverOption,
  OfficeDetail,
  OfficeMember,
  OfficeSummary,
} from '@sirpefoffice/shared';

import { db } from '../../db/index.js';
import {
  documentMessages,
  officeSigners,
  offices,
  users,
} from '../../db/schema.js';
import { authenticate, requireAdmin } from '../../lib/auth-guard.js';
import { conflict, notFound } from '../../lib/errors.js';
import { closeOfficeSignerDesignations } from '../../lib/office-signers.js';

const idParams = z.object({ id: z.uuid() });

const officeBody = z.object({
  name: z.string().trim().min(1, 'El nombre de la oficina es obligatorio').max(160),
  description: z.string().trim().max(1000).default(''),
  isActive: z.boolean().default(true),
});

const officePatchBody = z
  .object({
    name: z.string().trim().min(1, 'El nombre de la oficina es obligatorio').max(160).optional(),
    description: z.string().trim().max(1000).optional(),
    isActive: z.boolean().optional(),
  })
  .refine(
    (value) =>
      value.name !== undefined ||
      value.description !== undefined ||
      value.isActive !== undefined,
    { message: 'Indica al menos un campo de la oficina para actualizar' },
  );

const memberBody = z
  .object({
    userId: z.uuid().optional(),
    userIds: z.array(z.uuid()).max(500).optional(),
  })
  .refine(
    (value) => Boolean(value.userId) || Boolean(value.userIds?.length),
    { message: 'Indica al menos un usuario' },
  );

function requestedUserIds(body: z.infer<typeof memberBody>): string[] {
  return [...new Set([...(body.userIds ?? []), ...(body.userId ? [body.userId] : [])])];
}

const listQuery = z.object({
  includeInactive: z
    .union([z.literal('true'), z.literal('false'), z.literal('1'), z.literal('0')])
    .optional()
    .transform((value) => value === 'true' || value === '1'),
});

const membersQuery = z.object({
  q: z.string().trim().max(200).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
});

const memberCountSql = sql<number>`(
  select count(*)::int from "users"
  where "users"."office_id" = ${offices.id} and "users"."is_active" = true
)`;

const signerCountSql = sql<number>`(
  select count(*)::int from "office_signers"
  where "office_signers"."office_id" = ${offices.id}
    and "office_signers"."kind" = 'office'
    and "office_signers"."valid_to" is null
)`;

function serializeOffice(row: {
  id: string;
  name: string;
  description: string;
  isActive: boolean;
  memberCount: number | null;
  signerCount: number | null;
}): OfficeSummary {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    isActive: row.isActive,
    memberCount: Number(row.memberCount ?? 0),
    signerCount: Number(row.signerCount ?? 0),
  };
}

async function loadOfficeSummary(id: string): Promise<OfficeSummary | null> {
  const [row] = await db
    .select({
      id: offices.id,
      name: offices.name,
      description: offices.description,
      isActive: offices.isActive,
    })
    .from(offices)
    .where(eq(offices.id, id))
    .limit(1);
  if (!row) return null;

  const [members] = await db
    .select({ total: count() })
    .from(users)
    .where(and(eq(users.officeId, id), eq(users.isActive, true)));
  const [signers] = await db
    .select({ total: count() })
    .from(officeSigners)
    .where(
      and(
        eq(officeSigners.officeId, id),
        eq(officeSigners.kind, 'office'),
        isNull(officeSigners.validTo),
      ),
    );

  return serializeOffice({
    ...row,
    memberCount: Number(members?.total ?? 0),
    signerCount: Number(signers?.total ?? 0),
  });
}

async function assertOffice(id: string): Promise<OfficeSummary> {
  const office = await loadOfficeSummary(id);
  if (!office) throw notFound('Oficina no encontrada');
  return office;
}

async function assertActiveAdmin(userId: string): Promise<{
  id: string;
  name: string;
}> {
  const [row] = await db
    .select({ id: users.id, name: users.name, role: users.role, isActive: users.isActive })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);

  if (!row) throw notFound('Usuario no encontrado');
  if (!row.isActive) {
    throw conflict('El usuario está inactivo y no puede ser designado firmante', {
      field: 'userId',
    });
  }
  if (row.role !== 'admin') {
    throw conflict('Solo un administrador activo puede ser designado firmante', {
      field: 'userId',
    });
  }
  return { id: row.id, name: row.name };
}

async function officeNameTaken(name: string, exceptId?: string): Promise<boolean> {
  const [row] = await db
    .select({ id: offices.id })
    .from(offices)
    .where(
      and(
        sql`lower(${offices.name}) = lower(${name})`,
        exceptId ? sql`${offices.id} <> ${exceptId}` : undefined,
      ),
    )
    .limit(1);
  return Boolean(row);
}

interface MemberRow {
  id: string;
  name: string;
  avatarUrl: string | null;
  role: string;
  isActive: boolean;
  signerSince: Date | null;
  signerAssignedBy: string | null;
  isBackupSigner: boolean | null;
}

function toOfficeMember(row: MemberRow, officeActive: boolean): OfficeMember {
  const isSigner = row.signerSince !== null;
  const isBackupSigner = Boolean(row.isBackupSigner);
  const canSign =
    row.isActive &&
    row.role === 'admin' &&
    (isBackupSigner || (isSigner && officeActive));

  let signBlockedReason: string | null = null;
  if (!canSign) {
    if (row.role !== 'admin') signBlockedReason = 'Solo los administradores pueden firmar';
    else if (!isSigner && !isBackupSigner) {
      signBlockedReason = 'No está designado como firmante de esta oficina ni de respaldo';
    } else if (isSigner && !officeActive) {
      signBlockedReason = 'La oficina está inactiva';
    } else {
      signBlockedReason = 'No puede firmar en este momento';
    }
  }

  return {
    id: row.id,
    name: row.name,
    avatarUrl: row.avatarUrl,
    isSigner,
    isBackupSigner,
    canSign,
    signBlockedReason,
    signerSince: row.signerSince?.toISOString() ?? null,
    signerAssignedBy: row.signerAssignedBy,
  };
}

const signerAlias = alias(officeSigners, 'member_signer');
const signerCreator = alias(users, 'member_signer_creator');

const backupExistsSql = sql<boolean>`exists (
  select 1 from ${officeSigners}
  where ${officeSigners.userId} = ${users.id}
    and ${officeSigners.kind} = 'backup'
    and ${officeSigners.validTo} is null
)`;

async function loadOfficeMembers(
  officeId: string,
  officeActive: boolean,
  options: { q?: string; limit?: number; offset?: number } = {},
): Promise<{ rows: OfficeMember[]; total: number }> {
  const condition = and(
    eq(users.officeId, officeId),
    eq(users.isActive, true),
    options.q ? ilike(users.name, `%${options.q}%`) : undefined,
  );

  const query = db
    .select({
      id: users.id,
      name: users.name,
      avatarUrl: users.avatarUrl,
      role: users.role,
      isActive: users.isActive,
      signerSince: signerAlias.validFrom,
      signerAssignedBy: signerCreator.name,
      isBackupSigner: backupExistsSql,
    })
    .from(users)
    .leftJoin(
      signerAlias,
      and(
        eq(signerAlias.userId, users.id),
        eq(signerAlias.officeId, officeId),
        eq(signerAlias.kind, 'office'),
        isNull(signerAlias.validTo),
      ),
    )
    .leftJoin(signerCreator, eq(signerCreator.id, signerAlias.createdBy))
    .where(condition)
    .orderBy(asc(users.name));

  const rows =
    options.limit === undefined
      ? await query
      : await query.limit(options.limit).offset(options.offset ?? 0);

  const [countRow] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(users)
    .where(condition);

  return {
    rows: rows.map((row) => toOfficeMember(row, officeActive)),
    total: Number(countRow?.count ?? 0),
  };
}

async function loadOfficeSigners(
  officeId: string,
  officeActive: boolean,
): Promise<OfficeMember[]> {
  const rows = await db
    .select({
      id: users.id,
      name: users.name,
      avatarUrl: users.avatarUrl,
      role: users.role,
      isActive: users.isActive,
      signerSince: officeSigners.validFrom,
      signerAssignedBy: signerCreator.name,
      isBackupSigner: backupExistsSql,
    })
    .from(officeSigners)
    .innerJoin(users, eq(users.id, officeSigners.userId))
    .leftJoin(signerCreator, eq(signerCreator.id, officeSigners.createdBy))
    .where(
      and(
        eq(officeSigners.officeId, officeId),
        eq(officeSigners.kind, 'office'),
        isNull(officeSigners.validTo),
        eq(users.isActive, true),
      ),
    )
    .orderBy(asc(users.name));

  return rows.map((row) => toOfficeMember(row, officeActive));
}

async function loadBackupSigners(): Promise<OfficeMember[]> {
  const rows = await db
    .select({
      id: users.id,
      name: users.name,
      avatarUrl: users.avatarUrl,
      role: users.role,
      isActive: users.isActive,
      signerSince: officeSigners.validFrom,
    })
    .from(officeSigners)
    .innerJoin(users, eq(users.id, officeSigners.userId))
    .where(
      and(
        eq(officeSigners.kind, 'backup'),
        isNull(officeSigners.validTo),
        eq(users.isActive, true),
      ),
    )
    .orderBy(asc(users.name));

  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    avatarUrl: row.avatarUrl,
    isSigner: false,
    isBackupSigner: true,
    canSign: row.role === 'admin' && row.isActive,
    signBlockedReason:
      row.role === 'admin' && row.isActive ? null : 'Solo los administradores pueden firmar',
    signerSince: row.signerSince.toISOString(),
    signerAssignedBy: null,
  }));
}

export async function officeRoutes(app: FastifyInstance): Promise<void> {
  /** Oficinas activas (los administradores pueden incluir las inactivas). */
  app.get('/', async (request) => {
    const user = await authenticate(request);
    const query = listQuery.parse(request.query);

    if (query.includeInactive && user.role !== 'admin') {
      throw notFound('Oficina no encontrada');
    }

    const rows = await db
      .select({
        id: offices.id,
        name: offices.name,
        description: offices.description,
        isActive: offices.isActive,
      })
      .from(offices)
      .where(query.includeInactive ? undefined : eq(offices.isActive, true))
      .orderBy(asc(offices.name));

    const memberRows = await db
      .select({ officeId: users.officeId, total: count() })
      .from(users)
      .where(eq(users.isActive, true))
      .groupBy(users.officeId);
    const signerRows = await db
      .select({ officeId: officeSigners.officeId, total: count() })
      .from(officeSigners)
      .where(and(eq(officeSigners.kind, 'office'), isNull(officeSigners.validTo)))
      .groupBy(officeSigners.officeId);
    const memberCounts = new Map(
      memberRows.map((row) => [row.officeId, Number(row.total)]),
    );
    const signerCounts = new Map(
      signerRows.map((row) => [row.officeId, Number(row.total)]),
    );

    return {
      items: rows.map((row) =>
        serializeOffice({
          ...row,
          memberCount: memberCounts.get(row.id) ?? 0,
          signerCount: signerCounts.get(row.id) ?? 0,
        }),
      ),
    };
  });

  /** Oficina del usuario actual. */
  app.get('/mine', async (request) => {
    const user = await authenticate(request);
    const [row] = await db
      .select({ officeId: users.officeId })
      .from(users)
      .where(eq(users.id, user.sub))
      .limit(1);

    if (!row?.officeId) return { office: null };
    return { office: await loadOfficeSummary(row.officeId) };
  });

  /**
   * Firmantes utilizables para un envío: responsables de la oficina del
   * usuario y respaldos globales. Se excluye al remitente.
   */
  app.get('/approvers', async (request) => {
    const user = await authenticate(request);

    const [sender] = await db
      .select({ officeId: users.officeId })
      .from(users)
      .where(eq(users.id, user.sub))
      .limit(1);

    const ownOffice = alias(offices, 'approver_own_office');
    const designationOffice = alias(offices, 'approver_designation_office');

    const condition = sender?.officeId
      ? or(
          and(
            eq(officeSigners.kind, 'office'),
            eq(officeSigners.officeId, sender.officeId),
            eq(designationOffice.isActive, true),
          ),
          eq(officeSigners.kind, 'backup'),
        )
      : eq(officeSigners.kind, 'backup');

    const rows = await db
      .select({
        id: users.id,
        name: users.name,
        avatarUrl: users.avatarUrl,
        kind: officeSigners.kind,
        designationOfficeName: designationOffice.name,
        ownOfficeName: ownOffice.name,
      })
      .from(officeSigners)
      .innerJoin(users, eq(users.id, officeSigners.userId))
      .leftJoin(
        designationOffice,
        eq(designationOffice.id, officeSigners.officeId),
      )
      .leftJoin(ownOffice, eq(ownOffice.id, users.officeId))
      .where(
        and(
          isNull(officeSigners.validTo),
          eq(users.isActive, true),
          eq(users.role, 'admin'),
          condition,
        ),
      )
      .orderBy(
        sql`case when ${officeSigners.kind} = 'office' then 0 else 1 end`,
        asc(users.name),
      );

    const options: ApproverOption[] = rows.map((row) => ({
      id: row.id,
      name: row.name,
      avatarUrl: row.avatarUrl,
      officeName:
        row.kind === 'office' ? row.designationOfficeName : row.ownOfficeName,
      kind: row.kind === 'backup' ? 'backup' : 'office',
      canSign: true,
      reason: null,
    }));

    return {
      office: sender?.officeId ? await loadOfficeSummary(sender.officeId) : null,
      signers: options.filter((option) => option.kind === 'office'),
      backups: options.filter((option) => option.kind === 'backup'),
    };
  });

  /** Miembros activos de una oficina, sin correo. */
  app.get('/:id/members', async (request) => {
    await authenticate(request);
    const { id } = idParams.parse(request.params);
    const query = membersQuery.parse(request.query);
    const office = await assertOffice(id);

    const { rows, total } = await loadOfficeMembers(id, office.isActive, {
      q: query.q,
      limit: query.pageSize,
      offset: (query.page - 1) * query.pageSize,
    });

    return { items: rows, total, page: query.page, pageSize: query.pageSize };
  });

  /** Detalle de administración de una oficina. */
  app.get('/:id', async (request) => {
    await authenticate(request);
    const { id } = idParams.parse(request.params);
    const office = await assertOffice(id);

    const { rows: members } = await loadOfficeMembers(id, office.isActive);
    const signers = await loadOfficeSigners(id, office.isActive);
    const backupSigners = await loadBackupSigners();

    const detail: OfficeDetail = {
      ...office,
      members,
      signers,
      backupSigners,
    };
    return detail;
  });

  /** Crea una oficina (solo administradores). */
  app.post('/', async (request, reply) => {
    const user = await requireAdmin(request);
    const body = officeBody.parse(request.body);

    if (await officeNameTaken(body.name)) {
      throw conflict('Ya existe una oficina con ese nombre', { field: 'name' });
    }

    const [office] = await db
      .insert(offices)
      .values({
        name: body.name,
        description: body.description,
        isActive: body.isActive,
        updatedAt: new Date(),
      })
      .returning();

    if (!office) throw conflict('No se pudo crear la oficina');

    return reply.status(201).send({
      office: serializeOffice({ ...office, memberCount: 0, signerCount: 0 }),
    });
  });

  /** Actualiza nombre, descripción o estado de una oficina (solo administradores). */
  app.patch('/:id', async (request) => {
    const user = await requireAdmin(request);
    const { id } = idParams.parse(request.params);
    const body = officePatchBody.parse(request.body);
    const current = await assertOffice(id);

    if (body.name !== undefined && (await officeNameTaken(body.name, id))) {
      throw conflict('Ya existe una oficina con ese nombre', { field: 'name' });
    }

    if (body.isActive === false && current.isActive) {
      const [memberRow] = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(users)
        .where(eq(users.officeId, id));

      if (Number(memberRow?.count ?? 0) > 0) {
        throw conflict(
          'No puedes desactivar una oficina que todavía tiene miembros. Muévelos a otra oficina primero.',
          { field: 'isActive' },
        );
      }

      const [pendingRow] = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(documentMessages)
        .where(
          and(
            eq(documentMessages.status, 'pending_approval'),
            eq(documentMessages.senderOfficeId, id),
          ),
        );

      if (Number(pendingRow?.count ?? 0) > 0) {
        throw conflict(
          'No puedes desactivar una oficina con envíos pendientes de aprobación. Cancélalos o reasígnalos primero.',
          { field: 'isActive' },
        );
      }
    }

    const patch: Partial<typeof offices.$inferInsert> = { updatedAt: new Date() };
    if (body.name !== undefined) patch.name = body.name;
    if (body.description !== undefined) patch.description = body.description;
    if (body.isActive !== undefined) patch.isActive = body.isActive;

    const [updated] = await db
      .update(offices)
      .set(patch)
      .where(eq(offices.id, id))
      .returning();

    if (!updated) throw notFound('Oficina no encontrada');

    const summary = await loadOfficeSummary(id);
    return {
      office:
        summary ?? {
          id: updated.id,
          name: updated.name,
          description: updated.description,
          isActive: updated.isActive,
          memberCount: 0,
          signerCount: 0,
        },
    };
  });

  /** Asigna una o varias personas a la oficina (solo administradores). */
  app.post('/:id/members', async (request) => {
    const admin = await requireAdmin(request);
    const { id } = idParams.parse(request.params);
    const body = memberBody.parse(request.body);
    const userIds = requestedUserIds(body);
    const office = await assertOffice(id);

    if (!office.isActive) {
      throw conflict('La oficina está inactiva; actívala antes de asignar miembros', {
        field: 'officeId',
      });
    }

    for (const userId of userIds) {
      const [target] = await db
        .select({ id: users.id, officeId: users.officeId, isActive: users.isActive })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);

      if (!target) throw notFound('Usuario no encontrado');
      if (!target.isActive) {
        throw conflict('No puedes asignar una oficina a un usuario inactivo', {
          field: 'userId',
        });
      }

      if (target.officeId === id) continue;

      await closeOfficeSignerDesignations(
        target.id,
        { exceptOfficeId: id, reason: 'Cambio de oficina' },
      );

      await db
        .update(users)
        .set({ officeId: id, updatedAt: new Date() })
        .where(eq(users.id, target.id));
    }

    return { ok: true, userIds, officeId: id, actorId: admin.sub };
  });

  /** Retira a una persona de la oficina (solo administradores). */
  app.delete('/:id/members/:userId', async (request) => {
    await requireAdmin(request);
    const { id, userId } = z
      .object({ id: z.uuid(), userId: z.uuid() })
      .parse(request.params);
    await assertOffice(id);

    const [target] = await db
      .select({ id: users.id, officeId: users.officeId })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);

    if (!target) throw notFound('Usuario no encontrado');
    if (target.officeId !== id) {
      throw notFound('El usuario no pertenece a esta oficina');
    }

    await closeOfficeSignerDesignations(
      target.id,
      { onlyOfficeId: id, reason: 'Retirado de la oficina' },
    );

    await db
      .update(users)
      .set({ officeId: null, updatedAt: new Date() })
      .where(eq(users.id, target.id));

    return { ok: true, userId: target.id };
  });

  /** Compatibilidad: retira por cuerpo JSON. */
  app.delete('/:id/members', async (request) => {
    await requireAdmin(request);
    const { id } = idParams.parse(request.params);
    const body = memberBody.parse(request.body);
    await assertOffice(id);

    for (const userId of requestedUserIds(body)) {
      const [target] = await db
        .select({ id: users.id, officeId: users.officeId })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);

      if (!target) throw notFound('Usuario no encontrado');
      if (target.officeId !== id) {
        throw notFound('El usuario no pertenece a esta oficina');
      }

      await closeOfficeSignerDesignations(
        target.id,
        { onlyOfficeId: id, reason: 'Retirado de la oficina' },
      );

      await db
        .update(users)
        .set({ officeId: null, updatedAt: new Date() })
        .where(eq(users.id, target.id));
    }

    return { ok: true };
  });

  /** Designa uno o varios administradores activos como firmantes. */
  app.post('/:id/signers', async (request, reply) => {
    const admin = await requireAdmin(request);
    const { id } = idParams.parse(request.params);
    const body = memberBody.parse(request.body);
    const userIds = requestedUserIds(body);
    const office = await assertOffice(id);

    if (!office.isActive) {
      throw conflict('No puedes designar firmantes para una oficina inactiva', {
        field: 'officeId',
      });
    }

    const signerIds: string[] = [];
    for (const userId of userIds) {
      await assertActiveAdmin(userId);

      const [existing] = await db
        .select({ id: officeSigners.id })
        .from(officeSigners)
        .where(
          and(
            eq(officeSigners.officeId, id),
            eq(officeSigners.userId, userId),
            eq(officeSigners.kind, 'office'),
            isNull(officeSigners.validTo),
          ),
        )
        .limit(1);

      if (existing) continue;

      const [created] = await db
        .insert(officeSigners)
        .values({
          officeId: id,
          userId,
          kind: 'office',
          createdBy: admin.sub,
        })
        .returning({ id: officeSigners.id });

      if (created) signerIds.push(created.id);
    }

    return reply.status(201).send({ ok: true, signerIds });
  });

  /** Revoca la designación de firmante de la oficina. */
  app.delete('/:id/signers/:userId', async (request) => {
    await requireAdmin(request);
    const { id, userId } = z
      .object({ id: z.uuid(), userId: z.uuid() })
      .parse(request.params);
    await assertOffice(id);

    const [closed] = await db
      .update(officeSigners)
      .set({ validTo: new Date(), endedReason: 'Revocado por administrador' })
      .where(
        and(
          eq(officeSigners.officeId, id),
          eq(officeSigners.userId, userId),
          eq(officeSigners.kind, 'office'),
          isNull(officeSigners.validTo),
        ),
      )
      .returning({ id: officeSigners.id });

    if (!closed) throw notFound('La designación no existe o ya está cerrada');

    return { ok: true, signerId: closed.id };
  });

  /** Compatibilidad: revoca por cuerpo JSON. */
  app.delete('/:id/signers', async (request) => {
    await requireAdmin(request);
    const { id } = idParams.parse(request.params);
    const body = memberBody.parse(request.body);
    await assertOffice(id);

    for (const userId of requestedUserIds(body)) {
      await db
        .update(officeSigners)
        .set({ validTo: new Date(), endedReason: 'Revocado por administrador' })
        .where(
          and(
            eq(officeSigners.officeId, id),
            eq(officeSigners.userId, userId),
            eq(officeSigners.kind, 'office'),
            isNull(officeSigners.validTo),
          ),
        );
    }

    return { ok: true };
  });

  /** Designa uno o varios administradores activos como respaldos globales. */
  app.post('/backups', async (request, reply) => {
    const admin = await requireAdmin(request);
    const body = memberBody.parse(request.body);
    const userIds = requestedUserIds(body);

    const signerIds: string[] = [];
    for (const userId of userIds) {
      await assertActiveAdmin(userId);

      const [existing] = await db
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

      if (existing) continue;

      const [created] = await db
        .insert(officeSigners)
        .values({
          officeId: null,
          userId,
          kind: 'backup',
          createdBy: admin.sub,
        })
        .returning({ id: officeSigners.id });

      if (created) signerIds.push(created.id);
    }

    return reply.status(201).send({ ok: true, signerIds });
  });

  /** Revoca la designación de respaldo global. */
  app.delete('/backups/:userId', async (request) => {
    await requireAdmin(request);
    const { userId } = z.object({ userId: z.uuid() }).parse(request.params);

    const [closed] = await db
      .update(officeSigners)
      .set({ validTo: new Date(), endedReason: 'Revocado por administrador' })
      .where(
        and(
          eq(officeSigners.userId, userId),
          eq(officeSigners.kind, 'backup'),
          isNull(officeSigners.validTo),
        ),
      )
      .returning({ id: officeSigners.id });

    if (!closed) throw notFound('La designación de respaldo no existe o ya está cerrada');

    return { ok: true, signerId: closed.id };
  });

  /** Compatibilidad: revoca el respaldo por cuerpo JSON. */
  app.delete('/backups', async (request) => {
    await requireAdmin(request);
    const body = memberBody.parse(request.body);

    for (const userId of requestedUserIds(body)) {
      await db
        .update(officeSigners)
        .set({ validTo: new Date(), endedReason: 'Revocado por administrador' })
        .where(
          and(
            eq(officeSigners.userId, userId),
            eq(officeSigners.kind, 'backup'),
            isNull(officeSigners.validTo),
          ),
        );
    }

    return { ok: true };
  });
}

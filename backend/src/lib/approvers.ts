import { and, count, eq, isNull, ne, or, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';

import type { ApproverOption, OfficeSummary, UserCapabilities } from '@sirpefoffice/shared';

import { db } from '../db/index.js';
import {
  documentMessages,
  officeSigners,
  offices,
  users,
  type DocumentMessageRow,
} from '../db/schema.js';
import { AppError, notFound } from './errors.js';
import { isActiveBackupSigner, isActiveOfficeSigner } from './office-signers.js';
import type { DbExecutor } from './numbering.js';

/** Usuario autenticado mínimo que necesitan las comprobaciones de firma. */
export interface ApproverUser {
  sub: string;
  role: string;
}

/**
 * ¿El usuario es el responsable exacto de este pendiente?
 *
 * Es deliberadamente estricto: `approver_id = NULL` (pendientes anteriores a
 * la asignación) **no** convierte a ningún administrador en aprobador. El
 * estado del mensaje se comprueba aparte para no confundir un envío ya
 * resuelto con uno pendiente.
 */
export function isPendingApprover(
  user: Pick<ApproverUser, 'sub'>,
  message: Pick<DocumentMessageRow, 'approverId'>,
): boolean {
  return message.approverId !== null && message.approverId === user.sub;
}

interface SignerDesignation {
  kind: string;
  officeId: string | null;
  officeName: string | null;
  officeActive: boolean | null;
}

async function findSignerDesignation(
  userId: string,
  senderOfficeId: string | null,
  executor: DbExecutor = db,
): Promise<SignerDesignation | null> {
  const officeCondition = senderOfficeId
    ? or(
        eq(officeSigners.kind, 'backup'),
        and(
          eq(officeSigners.kind, 'office'),
          eq(officeSigners.officeId, senderOfficeId),
        ),
      )
    : eq(officeSigners.kind, 'backup');

  const [row] = await executor
    .select({
      kind: officeSigners.kind,
      officeId: officeSigners.officeId,
      officeName: offices.name,
      officeActive: offices.isActive,
    })
    .from(officeSigners)
    .leftJoin(offices, eq(offices.id, officeSigners.officeId))
    .where(
      and(
        eq(officeSigners.userId, userId),
        isNull(officeSigners.validTo),
        officeCondition,
      ),
    )
    .orderBy(
      sql`case
        when ${officeSigners.kind} = 'office' and ${offices.isActive} = true then 0
        when ${officeSigners.kind} = 'backup' then 1
        else 2
      end`,
    )
    .limit(1);

  if (!row) return null;
  return {
    kind: row.kind,
    officeId: row.officeId,
    officeName: row.officeName,
    officeActive: row.officeActive,
  };
}

/**
 * Comprueba que quien firma o rechaza es el aprobador asignado **y que su
 * designación sigue vigente** (activo, administrador, firmante de la oficina
 * del remitente o de respaldo, y oficina activa).
 *
 * No basta con el `approver_id` del mensaje: una baja o un cambio de oficina
 * debe cerrar el paso aunque la fila antigua siga apuntando a esa persona.
 */
export async function assertPendingApprover(
  user: ApproverUser,
  message: Pick<DocumentMessageRow, 'approverId' | 'senderOfficeId'>,
  executor: DbExecutor = db,
): Promise<void> {
  if (message.approverId === null) {
    throw new AppError(
      409,
      'PENDING_APPROVER_MISSING',
      'Este pendiente no tiene un aprobador asignado. Un administrador debe reasignarlo antes de firmarlo.',
    );
  }

  if (message.approverId !== user.sub) {
    throw new AppError(
      403,
      'APPROVER_MISMATCH',
      'Este pendiente está asignado a otro responsable de firma.',
    );
  }

  const [approver] = await executor
    .select({ isActive: users.isActive, role: users.role })
    .from(users)
    .where(eq(users.id, message.approverId))
    .limit(1);

  if (!approver?.isActive || approver.role !== 'admin') {
    throw new AppError(
      403,
      'APPROVER_MISMATCH',
      'El responsable asignado ya no es un administrador activo. Pide que reasignen el pendiente.',
    );
  }

  const designation = await findSignerDesignation(
    message.approverId,
    message.senderOfficeId,
    executor,
  );

  const validOfficeSigner =
    designation?.kind === 'office' && designation.officeActive === true;
  const validBackupSigner = designation?.kind === 'backup';

  if (!validOfficeSigner && !validBackupSigner) {
    throw new AppError(
      403,
      'APPROVER_MISMATCH',
      'Ya no estás designado como firmante de esta oficina. Pide a un administrador que reasigne el pendiente.',
    );
  }
}

/**
 * Condición SQL para listar los pendientes que el usuario puede gestionar.
 *
 * Los administradores incluyen además los pendientes antiguos con
 * `approver_id = NULL`, que solo sirven para reasignarlos: no son aprobables.
 * El resto de usuarios únicamente ve los asignados a su id.
 */
export function pendingApproverCondition(user: Pick<ApproverUser, 'sub' | 'role'>): SQL {
  if (user.role === 'admin') {
    return (
      or(
        eq(documentMessages.approverId, user.sub),
        approverUnavailableCondition(),
      ) ?? eq(documentMessages.approverId, user.sub)
    );
  }
  return eq(documentMessages.approverId, user.sub);
}

/**
 * Condición SQL cierta cuando el pendiente no tiene un responsable capaz de
 * firmarlo hoy: sin aprobador (heredado), aprobador inactivo, degradado a
 * miembro o que perdió su designación como firmante de la oficina del
 * remitente/oficina activa/respaldo. Esos pendientes quedan visibles solo
 * para administradores, únicamente para reasignarlos.
 */
function approverUnavailableCondition(): SQL {
  return sql`not exists (
    select 1 from ${users} approver_user
    where approver_user.id = ${documentMessages.approverId}
      and approver_user.is_active = true
      and approver_user.role = 'admin'
      and (
        exists (
          select 1 from ${officeSigners} backup_signer
          where backup_signer.user_id = approver_user.id
            and backup_signer.kind = 'backup'
            and backup_signer.valid_to is null
        )
        or exists (
          select 1 from ${officeSigners} office_signer
          join ${offices} signer_office on signer_office.id = office_signer.office_id
          where office_signer.user_id = approver_user.id
            and office_signer.kind = 'office'
            and office_signer.valid_to is null
            and office_signer.office_id = ${documentMessages.senderOfficeId}
            and signer_office.is_active = true
        )
      )
  )`;
}

/** Versión en JS de `approverUnavailableCondition` para el detalle del mensaje. */
export async function isPendingApproverUnavailable(
  message: Pick<DocumentMessageRow, 'approverId' | 'senderOfficeId'>,
): Promise<boolean> {
  if (message.approverId === null) return true;

  const [approver] = await db
    .select({ isActive: users.isActive, role: users.role })
    .from(users)
    .where(eq(users.id, message.approverId))
    .limit(1);

  if (!approver?.isActive || approver.role !== 'admin') return true;

  const designation = await findSignerDesignation(
    message.approverId,
    message.senderOfficeId,
  );
  if (!designation) return true;
  if (designation.kind === 'office' && designation.officeActive !== true) return true;
  return designation.kind !== 'office' && designation.kind !== 'backup';
}

/**
 * Firmantes utilizables como responsable de un envío del remitente dado:
 * los de su oficina activa y los respaldos globales, excluyendo al remitente.
 * Se usa tanto en el envío web como al reasignar un pendiente.
 */
export async function listApproverOptionsForSender(
  senderId: string,
): Promise<{ office: OfficeSummary | null; signers: ApproverOption[]; backups: ApproverOption[] }> {
  const [sender] = await db
    .select({ officeId: users.officeId })
    .from(users)
    .where(eq(users.id, senderId))
    .limit(1);

  let office: OfficeSummary | null = null;
  if (sender?.officeId) {
    const [row] = await db
      .select({
        id: offices.id,
        name: offices.name,
        description: offices.description,
        isActive: offices.isActive,
      })
      .from(offices)
      .where(eq(offices.id, sender.officeId))
      .limit(1);

    if (row) {
      const [members] = await db
        .select({ total: count() })
        .from(users)
        .where(and(eq(users.officeId, row.id), eq(users.isActive, true)));
      const [signersCount] = await db
        .select({ total: count() })
        .from(officeSigners)
        .where(
          and(
            eq(officeSigners.officeId, row.id),
            eq(officeSigners.kind, 'office'),
            isNull(officeSigners.validTo),
          ),
        );

      office = {
        ...row,
        memberCount: Number(members?.total ?? 0),
        signerCount: Number(signersCount?.total ?? 0),
      };
    }
  }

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
    .leftJoin(designationOffice, eq(designationOffice.id, officeSigners.officeId))
    .leftJoin(ownOffice, eq(ownOffice.id, users.officeId))
    .where(
      and(
        isNull(officeSigners.validTo),
        eq(users.isActive, true),
        eq(users.role, 'admin'),
        ne(users.id, senderId),
        condition,
      ),
    )
    .orderBy(
      sql`case when ${officeSigners.kind} = 'office' then 0 else 1 end`,
      users.name,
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
    office,
    signers: options.filter((option) => option.kind === 'office'),
    backups: options.filter((option) => option.kind === 'backup'),
  };
}

/**
 * Resuelve un aprobador válido para un envío.
 *
 * Debe ser un administrador activo, distinto del remitente y firmante vigente
 * de la oficina del remitente (oficina activa) o firmante de respaldo global.
 */
export async function resolveApprover(
  sender: Pick<ApproverUser, 'sub'>,
  approverId: string,
): Promise<ApproverOption> {
  if (approverId === sender.sub) {
    throw new AppError(
      409,
      'NO_APPROVER_AVAILABLE',
      'No puedes asignarte el documento a ti mismo: elige otro responsable de firma.',
    );
  }

  const [senderRow] = await db
    .select({ id: users.id, officeId: users.officeId })
    .from(users)
    .where(eq(users.id, sender.sub))
    .limit(1);

  if (!senderRow) throw notFound('No se encontró el remitente del documento');

  const [approver] = await db
    .select({
      id: users.id,
      name: users.name,
      avatarUrl: users.avatarUrl,
      role: users.role,
      isActive: users.isActive,
      officeId: users.officeId,
      ownOfficeName: offices.name,
    })
    .from(users)
    .leftJoin(offices, eq(offices.id, users.officeId))
    .where(eq(users.id, approverId))
    .limit(1);

  if (!approver?.isActive || approver.role !== 'admin') {
    throw new AppError(
      409,
      'NO_APPROVER_AVAILABLE',
      'El responsable elegido no existe, está inactivo o no es administrador.',
    );
  }

  const designation = await findSignerDesignation(approver.id, senderRow.officeId);
  if (!designation) {
    throw new AppError(
      409,
      'NO_APPROVER_AVAILABLE',
      'El responsable elegido no es firmante de la oficina del remitente ni firmante de respaldo.',
    );
  }

  if (designation.kind === 'office' && designation.officeActive !== true) {
    throw new AppError(
      409,
      'NO_APPROVER_AVAILABLE',
      'La oficina del remitente está inactiva y no puede tener un responsable de firma.',
    );
  }

  return {
    id: approver.id,
    name: approver.name,
    avatarUrl: approver.avatarUrl,
    officeName:
      designation.kind === 'office' ? designation.officeName : approver.ownOfficeName,
    kind: designation.kind === 'backup' ? 'backup' : 'office',
    canSign: true,
    reason: null,
  };
}

/**
 * Primer responsable utilizable para la oficina del remitente, con los
 * respaldos como alternativa. Se usa solo para la vista previa del envío: el
 * envío real exige siempre un `approverId` explícito.
 */
export async function defaultApproverForSender(
  sender: Pick<ApproverUser, 'sub'>,
): Promise<ApproverOption | null> {
  const [senderRow] = await db
    .select({ officeId: users.officeId })
    .from(users)
    .where(eq(users.id, sender.sub))
    .limit(1);

  if (!senderRow) return null;

  const officeCondition = senderRow.officeId
    ? or(
        and(
          eq(officeSigners.kind, 'office'),
          eq(officeSigners.officeId, senderRow.officeId),
          eq(offices.isActive, true),
        ),
        eq(officeSigners.kind, 'backup'),
      )
    : eq(officeSigners.kind, 'backup');

  const [row] = await db
    .select({
      id: users.id,
      name: users.name,
      avatarUrl: users.avatarUrl,
      officeId: officeSigners.officeId,
      officeName: offices.name,
      kind: officeSigners.kind,
    })
    .from(officeSigners)
    .innerJoin(users, eq(users.id, officeSigners.userId))
    .leftJoin(offices, eq(offices.id, officeSigners.officeId))
    .where(
      and(
        isNull(officeSigners.validTo),
        eq(users.isActive, true),
        eq(users.role, 'admin'),
        ne(users.id, sender.sub),
        officeCondition,
      ),
    )
    .orderBy(sql`case when ${officeSigners.kind} = 'office' then 0 else 1 end`, users.name)
    .limit(1);

  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    avatarUrl: row.avatarUrl,
    officeName: row.officeName,
    kind: row.kind === 'backup' ? 'backup' : 'office',
    canSign: true,
    reason: null,
  };
}

/** Oficina, designaciones y capacidad de firma del usuario actual. */
export async function getUserCapabilities(userId: string): Promise<UserCapabilities> {
  const [row] = await db
    .select({
      id: users.id,
      role: users.role,
      isActive: users.isActive,
      officeId: users.officeId,
      officeName: offices.name,
      officeActive: offices.isActive,
    })
    .from(users)
    .leftJoin(offices, eq(offices.id, users.officeId))
    .where(eq(users.id, userId))
    .limit(1);

  if (!row) throw notFound('Usuario no encontrado');

  const isOfficeSigner = await isActiveOfficeSigner(row.id, row.officeId);
  const isBackupSigner = await isActiveBackupSigner(row.id);
  const officeActive = row.officeActive === true;

  return {
    office:
      row.officeId && row.officeName
        ? { id: row.officeId, name: row.officeName, isActive: officeActive }
        : null,
    isOfficeSigner,
    isBackupSigner,
    canSign:
      row.isActive &&
      row.role === 'admin' &&
      ((isOfficeSigner && officeActive) || isBackupSigner),
    canApprovePending:
      row.isActive &&
      row.role === 'admin' &&
      ((isOfficeSigner && officeActive) || isBackupSigner),
  };
}

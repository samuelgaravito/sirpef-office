import { and, desc, eq, gt, isNotNull, isNull } from 'drizzle-orm';

import type { ExportAccess } from '@sirpefoffice/shared';

import { db } from '../db/index.js';
import {
  documentExportUnlocks,
  documentMessageRecipients,
  documentMessages,
  documentShares,
  documentSignatures,
  documents,
  mobileDevices,
  templateShares,
  templates,
  type DocumentRow,
  type TemplateRow,
} from '../db/schema.js';
import { env } from '../env.js';
import { AppError, forbidden, locked, notFound } from './errors.js';

export type Permission = 'owner' | 'editor' | 'viewer';
export type UserRole = 'admin' | 'member';

const RANK: Record<Permission, number> = { viewer: 1, editor: 2, owner: 3 };

/** Un documento enviado, anulado (o sellado explícitamente) es de solo lectura. */
export function isDocumentLocked(
  doc: Pick<DocumentRow, 'lockedAt' | 'status'> & { emergencyEditOpen?: boolean },
): boolean {
  return (
    doc.lockedAt !== null ||
    doc.status === 'sent' ||
    doc.status === 'cancelled' ||
    Boolean(doc.emergencyEditOpen)
  );
}

/** Impide cualquier escritura sobre un documento ya aprobado y enviado. */
export function assertDocumentMutable(doc: DocumentRow): void {
  if (isDocumentLocked(doc)) {
    throw locked();
  }
}

/**
 * Determina si el usuario puede exportar el documento.
 *
 * - El **administrador** puede exportar los documentos a los que tenga acceso:
 *   los sellados si es el que aprobó/rechazó el envío o si es destinatario.
 * - El **asistente** nunca completa una exportación: desde el desbloqueo por
 *   QR solo un administrador puede canjearlo. `allow_sender_export` se
 *   conserva por compatibilidad histórica, pero no basta para descargar.
 * - Un **borrador** nunca está autorizado: primero hay que firmarlo y sellarlo.
 */
export async function canExportDocument(
  userId: string,
  role: UserRole,
  doc: Pick<DocumentRow, 'id' | 'lockedAt' | 'status'> & { emergencyEditOpen?: boolean },
): Promise<boolean> {
  if (role === 'admin') {
    if (!isDocumentLocked(doc)) return true;

    const [approver] = await db
      .select({ id: documentMessages.id })
      .from(documentMessages)
      .where(
        and(
          eq(documentMessages.documentId, doc.id),
          eq(documentMessages.approvedById, userId),
        ),
      )
      .limit(1);
    if (approver) return true;

    const [recipient] = await db
      .select({ messageId: documentMessageRecipients.messageId })
      .from(documentMessageRecipients)
      .innerJoin(documentMessages, eq(documentMessages.id, documentMessageRecipients.messageId))
      .where(
        and(
          eq(documentMessages.documentId, doc.id),
          eq(documentMessages.status, 'sent'),
          eq(documentMessageRecipients.userId, userId),
        ),
      )
      .limit(1);
    if (recipient) return true;
  }

  // Autorización explícita del administrador sobre el envío del documento.
  const [authorized] = await db
    .select({ id: documentMessages.id })
    .from(documentMessages)
    .where(
      and(
        eq(documentMessages.documentId, doc.id),
        eq(documentMessages.status, 'sent'),
        eq(documentMessages.senderId, userId),
        eq(documentMessages.allowSenderExport, true),
      ),
    )
    .limit(1);

  return Boolean(authorized);
}

/** ¿El documento tiene una firma sellada vigente (no reemplazada)? */
export async function documentHasSealedSignature(documentId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: documentSignatures.id })
    .from(documentSignatures)
    .where(
      and(
        eq(documentSignatures.documentId, documentId),
        eq(documentSignatures.status, 'sealed'),
        isNull(documentSignatures.supersededAt),
      ),
    )
    .limit(1);
  return Boolean(row);
}

/** ¿El usuario tiene al menos un teléfono de firma activo? */
export async function userHasActiveSigningDevice(userId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: mobileDevices.id })
    .from(mobileDevices)
    .where(and(eq(mobileDevices.userId, userId), eq(mobileDevices.status, 'active')))
    .limit(1);
  return Boolean(row);
}

/** Desbloqueo vigente para exportar este documento desde esta sesión web. */
export async function findActiveExportGrant(input: {
  userId: string;
  documentId: string;
  sessionId: string;
}): Promise<{ id: string; grantExpiresAt: Date } | null> {
  const now = new Date();
  const [row] = await db
    .select({
      id: documentExportUnlocks.id,
      grantExpiresAt: documentExportUnlocks.grantExpiresAt,
    })
    .from(documentExportUnlocks)
    .where(
      and(
        eq(documentExportUnlocks.userId, input.userId),
        eq(documentExportUnlocks.documentId, input.documentId),
        eq(documentExportUnlocks.sessionId, input.sessionId),
        isNull(documentExportUnlocks.consumedAt),
        isNotNull(documentExportUnlocks.unlockedAt),
        isNotNull(documentExportUnlocks.grantExpiresAt),
        gt(documentExportUnlocks.grantExpiresAt, now),
      ),
    )
    .orderBy(desc(documentExportUnlocks.grantExpiresAt))
    .limit(1);

  if (!row?.grantExpiresAt) return null;
  return { id: row.id, grantExpiresAt: row.grantExpiresAt };
}

/**
 * Estado completo de exportación para la sesión web actual.
 *
 * `allowed` mantiene la regla de permisos de siempre. La exportación real
 * exige además que `signed` sea true y, cuando `EXPORT_UNLOCK_ENABLED` está
 * activo, que `unlocked` sea true.
 */
export async function getExportAccess(input: {
  userId: string;
  role: UserRole;
  document: Pick<DocumentRow, 'id' | 'lockedAt' | 'status'> & {
    emergencyEditOpen?: boolean;
  };
  sessionId?: string | null;
}): Promise<ExportAccess> {
  const signed = await documentHasSealedSignature(input.document.id);
  const allowed = await canExportDocument(input.userId, input.role, input.document);
  const unlockable =
    env.EXPORT_UNLOCK_ENABLED && signed && allowed && input.role === 'admin';

  let unlocked = false;
  let unlockedUntil: string | null = null;

  if (env.EXPORT_UNLOCK_ENABLED) {
    if (unlockable && input.sessionId) {
      const grant = await findActiveExportGrant({
        userId: input.userId,
        documentId: input.document.id,
        sessionId: input.sessionId,
      });
      if (grant) {
        unlocked = true;
        unlockedUntil = grant.grantExpiresAt.toISOString();
      }
    }
  } else {
    // Desbloqueo desactivado: basta con firma + permiso.
    unlocked = signed && allowed;
  }

  const hasSigningDevice =
    input.role === 'admin' ? await userHasActiveSigningDevice(input.userId) : false;

  return { signed, allowed, unlockable, unlocked, unlockedUntil, hasSigningDevice };
}

/**
 * Guard único de las rutas de exportación.
 *
 * No confía en la interfaz: comprueba firma sellada, permiso y desbloqueo de
 * la sesión. Devuelve el desbloqueo que la ruta debe consumir tras generar el
 * archivo (una sola descarga por escaneo).
 */
export async function assertExportAccess(input: {
  userId: string;
  role: UserRole;
  document: DocumentRow;
  sessionId?: string | null;
}): Promise<{ grantId: string | null }> {
  if (!(await documentHasSealedSignature(input.document.id))) {
    throw new AppError(
      403,
      'EXPORT_NOT_SIGNED',
      'El documento debe estar firmado y sellado para poder exportarse.',
    );
  }

  if (!(await canExportDocument(input.userId, input.role, input.document))) {
    throw new AppError(
      403,
      'EXPORT_FORBIDDEN',
      'No tienes permiso para exportar este documento.',
    );
  }

  if (!env.EXPORT_UNLOCK_ENABLED) return { grantId: null };

  if (input.role !== 'admin') {
    throw new AppError(
      403,
      'EXPORT_UNLOCK_ADMIN_ONLY',
      'Solo un administrador puede desbloquear y exportar este documento.',
    );
  }

  if (!input.sessionId) {
    throw new AppError(
      403,
      'EXPORT_UNLOCK_SESSION',
      'Vuelve a iniciar sesión para desbloquear la exportación.',
    );
  }

  const grant = await findActiveExportGrant({
    userId: input.userId,
    documentId: input.document.id,
    sessionId: input.sessionId,
  });

  if (!grant) {
    throw new AppError(
      403,
      'EXPORT_UNLOCK_REQUIRED',
      'Desbloquea la exportación escaneando el código QR con la app Firma.',
    );
  }

  return { grantId: grant.id };
}

/**
 * Consume el desbloqueo. Se llama después de generar el archivo y antes de
 * enviarlo: si la generación falla, el usuario no pierde el escaneo.
 */
export async function consumeExportGrant(grantId: string): Promise<void> {
  const [claimed] = await db
    .update(documentExportUnlocks)
    .set({ consumedAt: new Date() })
    .where(
      and(
        eq(documentExportUnlocks.id, grantId),
        isNull(documentExportUnlocks.consumedAt),
        gt(documentExportUnlocks.grantExpiresAt, new Date()),
      ),
    )
    .returning({ id: documentExportUnlocks.id });

  if (!claimed) {
    throw new AppError(
      409,
      'EXPORT_UNLOCK_USED',
      'Ese desbloqueo ya se usó o caducó. Escanea un código nuevo.',
    );
  }
}

/**
 * Devuelve el documento y el permiso efectivo del usuario.
 * Si no tiene acceso se responde 404 para no filtrar la existencia de documentos.
 */
export async function getDocumentAccess(
  userId: string,
  documentId: string,
): Promise<{ document: DocumentRow; permission: Permission }> {
  const [doc] = await db.select().from(documents).where(eq(documents.id, documentId)).limit(1);

  if (!doc || doc.deletedAt) throw notFound('Documento no encontrado');

  if (doc.ownerId === userId) return { document: doc, permission: 'owner' };

  // El responsable asignado de un envío pendiente puede editar mientras lo
  // revisa, aunque no tenga una compartición explícita. Tiene prioridad sobre
  // cualquier share previo para que una compartición de solo lectura no le
  // impida corregir el borrador antes de aprobar.
  const [pendingApprover] = await db
    .select({ id: documentMessages.id })
    .from(documentMessages)
    .where(
      and(
        eq(documentMessages.documentId, documentId),
        eq(documentMessages.status, 'pending_approval'),
        eq(documentMessages.approverId, userId),
      ),
    )
    .limit(1);
  if (pendingApprover) return { document: doc, permission: 'editor' };

  const [share] = await db
    .select()
    .from(documentShares)
    .where(and(eq(documentShares.documentId, documentId), eq(documentShares.userId, userId)))
    .limit(1);

  if (share) return { document: doc, permission: share.permission };

  // El aprobador conserva acceso al documento que aprobó, aunque no sea el
  // propietario ni tenga una compartición explícita. Es necesario para poder
  // revisarlo, exportarlo o abrir una edición de emergencia.
  const [approver] = await db
    .select({ id: documentMessages.id })
    .from(documentMessages)
    .where(
      and(
        eq(documentMessages.documentId, documentId),
        eq(documentMessages.approvedById, userId),
      ),
    )
    .limit(1);
  if (approver) return { document: doc, permission: 'editor' };

  throw notFound('Documento no encontrado');
}

/** Exige un permiso mínimo ('viewer' < 'editor' < 'owner'). */
export async function assertDocument(
  userId: string,
  documentId: string,
  minimum: Permission,
): Promise<{ document: DocumentRow; permission: Permission }> {
  const access = await getDocumentAccess(userId, documentId);
  if (RANK[access.permission] < RANK[minimum]) {
    throw forbidden(
      minimum === 'owner'
        ? 'Solo el propietario puede realizar esta acción'
        : 'Necesitas permiso de edición sobre este documento',
    );
  }
  return access;
}

/**
 * Devuelve la plantilla y el permiso efectivo del usuario.
 *
 * El permiso sale de la compartición explícita (`template_shares`): un
 * **editor** puede mejorar la plantilla directamente y un **lector** solo
 * usarla. Una plantilla marcada como compartida (`isShared`) es visible para
 * todo el mundo, pero eso no concede edición: solo el propietario (o un
 * administrador) puede cambiarla.
 *
 * Si no tiene acceso se responde 404 para no filtrar la existencia de
 * plantillas ajenas.
 *
 * El administrador conserva el poder que ya tenía sobre las plantillas
 * compartidas (verlas aunque estén inactivas y editarlas), también cuando la
 * compartición es explícita.
 */
export async function getTemplateAccess(
  userId: string,
  templateId: string,
  role: UserRole = 'member',
): Promise<{ template: TemplateRow; permission: Permission }> {
  const [template] = await db
    .select()
    .from(templates)
    .where(eq(templates.id, templateId))
    .limit(1);

  if (!template || template.deletedAt) throw notFound('Plantilla no encontrada');

  if (template.ownerId === userId) return { template, permission: 'owner' };

  const [share] = await db
    .select()
    .from(templateShares)
    .where(and(eq(templateShares.templateId, templateId), eq(templateShares.userId, userId)))
    .limit(1);

  // La compartición explícita manda: un lector invitado ve la plantilla aunque
  // el propietario la tenga inactiva, y un editor puede mejorarla.
  if (share) {
    return { template, permission: role === 'admin' ? 'editor' : share.permission };
  }

  if (template.isShared && (template.isActive || role === 'admin')) {
    // Compartida para todo el mundo: se puede usar, pero no editarla.
    return { template, permission: role === 'admin' ? 'editor' : 'viewer' };
  }

  throw notFound('Plantilla no encontrada');
}

import { and, desc, eq, ilike, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import type { InboxMessageSummary, VariableDef } from '@sirpefoffice/shared';

import { db } from '../../db/index.js';
import {
  designs,
  documentMessageRecipients,
  documentMessages,
  documentSignatures,
  documentVersions,
  documents,
  messageApproverEvents,
  offices,
  signatureCertificates,
  templates,
  users,
} from '../../db/schema.js';
import {
  assertDocument,
  assertDocumentMutable,
  getDocumentAccess,
  getExportAccess,
} from '../../lib/access.js';
import { logActivity } from '../../lib/activity.js';
import {
  defaultApproverForSender,
  isPendingApproverUnavailable,
  listApproverOptionsForSender,
  pendingApproverCondition,
  resolveApprover,
} from '../../lib/approvers.js';
import { assertDocumentDataComplete } from '../../lib/document-data.js';
import { authenticate, requireAdmin } from '../../lib/auth-guard.js';
import { previewDocumentNumber } from '../../lib/counter.js';
import { env } from '../../env.js';
import { AppError, badRequest, conflict, forbidden, internal, notFound } from '../../lib/errors.js';
import { saveVersion } from '../../lib/versions.js';
import { activeEmergencyEdit, currentApproverId } from '../documents/emergency.js';
import { toSummary } from '../documents/routes.js';
import { publishDocumentEvent, publishInboxEvent } from '../realtime/events.js';
import { resolveRecipients } from './recipients.js';

/* ───────────────────────────── Esquemas ───────────────────────────── */

const listQuery = z.object({
  scope: z.enum(['received', 'sent', 'approved', 'rejected']).default('received'),
  /** Filtro interno de Recibidos (compatibilidad). */
  filter: z.enum(['all', 'pending', 'sent']).default('all'),
  /** Filtro por estado dentro de Enviados. */
  status: z
    .enum(['all', 'pending_approval', 'sent', 'rejected', 'cancelled'])
    .default('all'),
  q: z.string().max(200).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});

const createSchema = z
  .object({
    documentId: z.uuid(),
    /** Selección individual y por oficina; el servidor las une y deduplica. */
    recipientIds: z.array(z.uuid()).max(1_000).default([]),
    officeIds: z.array(z.uuid()).max(1_000).default([]),
    subject: z.string().trim().min(1).max(240),
    body: z.string().max(5000).default(''),
    expectedVersion: z.number().int().positive(),
    /** Responsable de firma asignado (obligatorio, nunca el remitente). */
    approverId: z.uuid(),
  })
  .refine(
    (value) => value.recipientIds.length > 0 || value.officeIds.length > 0,
    { message: 'Selecciona al menos un destinatario o una oficina', path: ['recipientIds'] },
  );

const previewSchema = z.object({
  documentId: z.uuid(),
  recipientIds: z.array(z.uuid()).max(1_000).default([]),
  officeIds: z.array(z.uuid()).max(1_000).default([]),
  /** Opcional: si falta, se propone el primer firmante disponible. */
  approverId: z.uuid().optional(),
});

const cancelSchema = z.object({
  reason: z.string().trim().max(500).optional(),
});

const reassignSchema = z.object({
  approverId: z.uuid(),
  reason: z.string().trim().max(500).optional(),
});

const patchSchema = z
  .object({
    read: z.boolean().optional(),
    /** El remitente marca como visto el resultado (aprobado/rechazado). */
    resultRead: z.boolean().optional(),
  })
  .refine((value) => (value.read === undefined) !== (value.resultRead === undefined), {
    message: 'Indica si quieres marcar el mensaje o el resultado como leído',
  });

/* ─────────────────────────── Consultas base ────────────────────────── */

const recipientCount = sql<number>`(
  select count(*)::int from ${documentMessageRecipients}
  where ${documentMessageRecipients.messageId} = ${documentMessages.id}
)`;

const messageColumns = () => ({
  message: documentMessages,
  documentTitle: documents.title,
  documentDocNumber: documents.docNumber,
  documentStatus: documents.status,
  senderName: users.name,
  senderAvatarUrl: users.avatarUrl,
  recipientCount,
  readAt: documentMessageRecipients.readAt,
  archivedAt: documentMessageRecipients.archivedAt,
  recipientMessageId: documentMessageRecipients.messageId,
  pendingApproverName: sql<string | null>`(
    select u.name from users u where u.id = ${documentMessages.approverId}
  )`,
});

const recipientJoin = (userId: string) =>
  and(
    eq(documentMessageRecipients.messageId, documentMessages.id),
    eq(documentMessageRecipients.userId, userId),
  );

type MessageListRow = {
  message: typeof documentMessages.$inferSelect;
  documentTitle: string;
  documentDocNumber: string | null;
  documentStatus: typeof documents.$inferSelect.status;
  senderName: string;
  senderAvatarUrl: string | null;
  recipientCount: number | null;
  readAt: Date | null;
  archivedAt: Date | null;
  recipientMessageId: string | null;
  pendingApproverName: string | null;
};

function serializeMessage(row: MessageListRow, unread: boolean): InboxMessageSummary {
  return {
    id: row.message.id,
    documentId: row.message.documentId,
    documentTitle: row.documentTitle,
    documentDocNumber: row.documentDocNumber,
    documentStatus: row.documentStatus,
    documentVersion: row.message.documentVersion,
    senderId: row.message.senderId,
    senderName: row.senderName,
    senderAvatarUrl: row.senderAvatarUrl,
    subject: row.message.subject,
    body: row.message.body,
    status: row.message.status,
    recipientCount: Number(row.recipientCount ?? 0),
    unread,
    createdAt: row.message.createdAt.toISOString(),
    sentAt: row.message.sentAt?.toISOString() ?? null,
    approvedAt: row.message.approvedAt?.toISOString() ?? null,
    pendingApproverName: row.message.status === 'pending_approval' ? row.pendingApproverName : null,
  };
}

/* ─────────────────────────────── Rutas ─────────────────────────────── */

export async function inboxRoutes(app: FastifyInstance): Promise<void> {
  /** Contador de mensajes sin leer, pendientes de aprobación y resultados sin ver. */
  app.get('/unread-count', async (request) => {
    const user = await authenticate(request);

    const [row] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(documentMessageRecipients)
      .innerJoin(
        documentMessages,
        eq(documentMessages.id, documentMessageRecipients.messageId),
      )
      .where(
        and(
          eq(documentMessageRecipients.userId, user.sub),
          isNull(documentMessageRecipients.readAt),
          eq(documentMessages.status, 'sent'),
        ),
      );

    const [pendingRow] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(documentMessages)
      .where(
        and(
          eq(documentMessages.status, 'pending_approval'),
          pendingApproverCondition(user),
        ),
      );
    const pending = Number(pendingRow?.count ?? 0);

    // Resultados (aprobado/rechazado) que el remitente aún no ha visto. Se
    // excluyen los envíos directos que el propio remitente aprobó.
    const resultConditions = and(
      eq(documentMessages.senderId, user.sub),
      inArray(documentMessages.status, ['sent', 'rejected']),
      isNull(documentMessages.senderReadAt),
      ne(documentMessages.approvedById, user.sub),
    );

    const [resultRow] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(documentMessages)
      .where(resultConditions);

    const resultGroups = await db
      .select({
        status: documentMessages.status,
        count: sql<number>`count(*)::int`,
      })
      .from(documentMessages)
      .where(resultConditions)
      .groupBy(documentMessages.status);

    const approvedCount = Number(
      resultGroups.find((group) => group.status === 'sent')?.count ?? 0,
    );
    const rejectedCount = Number(
      resultGroups.find((group) => group.status === 'rejected')?.count ?? 0,
    );
    const receivedCount = Number(row?.count ?? 0) + pending;

    const [latest] = await db
      .select({
        status: documentMessages.status,
        subject: documentMessages.subject,
        approverName: users.name,
      })
      .from(documentMessages)
      .innerJoin(users, eq(users.id, documentMessages.approvedById))
      .where(resultConditions)
      .orderBy(desc(documentMessages.approvedAt))
      .limit(1);

    return {
      count: Number(row?.count ?? 0),
      pending,
      results: Number(resultRow?.count ?? 0),
      latestResult: latest ?? null,
      sections: {
        received: receivedCount,
        sent: approvedCount + rejectedCount,
        approved: approvedCount,
        rejected: rejectedCount,
      },
    };
  });

  /** Listado de la bandeja según el ámbito solicitado. */
  app.get('/', async (request) => {
    const user = await authenticate(request);
    const query = listQuery.parse(request.query);

    const isRecipient = sql`exists (
      select 1 from ${documentMessageRecipients}
      where ${documentMessageRecipients.messageId} = ${documentMessages.id}
        and ${documentMessageRecipients.userId} = ${user.sub}
    )`;

    let where;
    if (query.scope === 'received') {
      if (query.filter === 'sent') {
        where = and(eq(documentMessages.status, 'sent'), isRecipient);
      } else if (query.filter === 'pending') {
        where = and(
          eq(documentMessages.status, 'pending_approval'),
          pendingApproverCondition(user),
        );
      } else {
        where = or(
          and(eq(documentMessages.status, 'sent'), isRecipient),
          and(
            eq(documentMessages.status, 'pending_approval'),
            pendingApproverCondition(user),
          ),
        );
      }
    } else if (query.scope === 'sent') {
      // "Enviados" reúne lo que envié y los memos que aprobé o rechacé,
      // para que el jefe conserve el seguimiento de sus decisiones. Los memos
      // que él mismo anuló siguen aquí para poder consultarlos.
      const sentOrDecided = or(
        eq(documentMessages.senderId, user.sub),
        and(
          eq(documentMessages.approvedById, user.sub),
          inArray(documentMessages.status, ['sent', 'rejected', 'cancelled']),
        ),
      );
      where =
        query.status === 'all'
          ? sentOrDecided
          : and(sentOrDecided, eq(documentMessages.status, query.status));
    } else if (query.scope === 'approved') {
      where = and(
        eq(documentMessages.status, 'sent'),
        or(
          eq(documentMessages.senderId, user.sub),
          eq(documentMessages.approvedById, user.sub),
        ),
      );
    } else {
      where = and(
        eq(documentMessages.status, 'rejected'),
        or(
          eq(documentMessages.senderId, user.sub),
          eq(documentMessages.approvedById, user.sub),
        ),
      );
    }

    if (query.q) {
      const pattern = `%${query.q}%`;
      where = and(
        where,
        or(
          ilike(documentMessages.subject, pattern),
          ilike(documentMessages.body, pattern),
          ilike(documents.title, pattern),
          ilike(documents.docNumber, pattern),
        ),
      );
    }

    const rows = await db
      .select(messageColumns())
      .from(documentMessages)
      .innerJoin(documents, eq(documents.id, documentMessages.documentId))
      .innerJoin(users, eq(users.id, documentMessages.senderId))
      .leftJoin(documentMessageRecipients, recipientJoin(user.sub))
      .where(where)
      .orderBy(
        sql`case when ${documentMessages.status} = 'pending_approval' then 0 else 1 end`,
        desc(documentMessages.createdAt),
      )
      .limit(query.pageSize)
      .offset((query.page - 1) * query.pageSize);

    const [countRow] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(documentMessages)
      .innerJoin(documents, eq(documents.id, documentMessages.documentId))
      .innerJoin(users, eq(users.id, documentMessages.senderId))
      .where(where);

    const items = rows.map((row) => {
      const message = row.message;
      const isResultUnread =
        message.senderId === user.sub &&
        (message.status === 'sent' || message.status === 'rejected') &&
        message.approvedById !== user.sub &&
        message.senderReadAt === null;

      const unread =
        query.scope === 'received'
          ? Boolean(row.readAt === null && row.recipientMessageId)
          : isResultUnread;

      return serializeMessage(row as MessageListRow, unread);
    });

    return {
      items,
      total: Number(countRow?.count ?? 0),
      page: query.page,
      pageSize: query.pageSize,
    };
  });

  /** Detalle del mensaje, sus destinatarios y el documento adjunto. */
  app.get('/:id', async (request) => {
    const user = await authenticate(request);
    const { id } = z.object({ id: z.uuid() }).parse(request.params);

    const [row] = await db
      .select(messageColumns())
      .from(documentMessages)
      .innerJoin(documents, eq(documents.id, documentMessages.documentId))
      .innerJoin(users, eq(users.id, documentMessages.senderId))
      .leftJoin(documentMessageRecipients, recipientJoin(user.sub))
      .where(eq(documentMessages.id, id))
      .limit(1);

    if (!row) throw notFound('Mensaje no encontrado');

    const message = row.message;
    const isSender = message.senderId === user.sub;
    const isRecipient = Boolean(row.recipientMessageId);
    const isPending = message.status === 'pending_approval';
    const canApprove = isPending && message.approverId === user.sub;
    const canReassign =
      isPending && (user.role === 'admin' || message.approverId === user.sub);
    // Un pendiente heredado (sin aprobador) o cuyo responsable ya no puede
    // firmar (inactivo, sin designación vigente) solo se muestra a
    // administradores y únicamente para reasignarlo: nunca para aprobarlo.
    const reassignablePendingVisible =
      isPending &&
      user.role === 'admin' &&
      (await isPendingApproverUnavailable(message));
    const isApprover = message.approvedById !== null && message.approvedById === user.sub;
    const isAnnulled = message.status === 'cancelled' && message.annulledAt !== null;
    const canAnnul = isApprover && message.status === 'sent' && message.annulledAt === null;

    if (
      !isSender &&
      !isRecipient &&
      !canApprove &&
      !reassignablePendingVisible &&
      !isApprover
    ) {
      throw notFound('Mensaje no encontrado');
    }

    // Un documento todavía pendiente solo lo ve el remitente y su aprobador;
    // los destinatarios lo recibirán cuando se apruebe y envíe.
    if (
      isPending &&
      isRecipient &&
      !isSender &&
      !canApprove &&
      !reassignablePendingVisible
    ) {
      throw notFound('Mensaje no encontrado');
    }

    // Un memo anulado se retira de la bandeja de los destinatarios: solo el
    // remitente y el aprobador conservan el registro.
    if (isAnnulled && isRecipient && !isSender && !isApprover) {
      throw notFound('Mensaje no encontrado');
    }

    const recipients = await db
      .select({
        userId: documentMessageRecipients.userId,
        name: users.name,
        email: users.email,
        readAt: documentMessageRecipients.readAt,
        archivedAt: documentMessageRecipients.archivedAt,
      })
      .from(documentMessageRecipients)
      .innerJoin(users, eq(users.id, documentMessageRecipients.userId))
      .where(eq(documentMessageRecipients.messageId, id))
      .orderBy(users.name);

    const [docRow] = await db
      .select({
        doc: documents,
        ownerName: users.name,
        designTokens: designs.tokens,
        designUpdatedAt: designs.updatedAt,
        templateSchema: templates.schema,
        templateNumberingEnabled: templates.numberingEnabled,
        templateId: templates.id,
      })
      .from(documents)
      .innerJoin(users, eq(users.id, documents.ownerId))
      .leftJoin(designs, and(eq(designs.id, documents.designId), isNull(designs.deletedAt)))
      .leftJoin(
        templates,
        and(eq(templates.id, documents.templateId), isNull(templates.deletedAt)),
      )
      .where(eq(documents.id, message.documentId))
      .limit(1);

    if (!docRow) throw notFound('Documento no encontrado');

    // El acceso del aprobador es dinámico (`getDocumentAccess`): no se crea
    // ningún `document_share` al abrir la solicitud. Un administrador que
    // solo está viendo un pendiente sin responsable disponible recibe
    // permiso de lectura local para poder llegar al botón de reasignar.
    let permission: 'owner' | 'editor' | 'viewer';
    try {
      permission = (await getDocumentAccess(user.sub, message.documentId)).permission;
    } catch (error) {
      if (!reassignablePendingVisible) throw error;
      permission = 'viewer';
    }

    let approvedByName: string | null = null;
    if (message.approvedById) {
      const [approver] = await db
        .select({ name: users.name })
        .from(users)
        .where(eq(users.id, message.approvedById))
        .limit(1);
      approvedByName = approver?.name ?? null;
    }

    const annulledByName = isAnnulled ? approvedByName : null;

    const [pending] = await db
      .select({
        id: documentMessages.id,
        status: documentMessages.status,
        subject: documentMessages.subject,
        senderName: users.name,
        approverName: sql<string | null>`(
          select u.name from users u where u.id = ${documentMessages.approverId}
        )`,
      })
      .from(documentMessages)
      .innerJoin(users, eq(users.id, documentMessages.senderId))
      .where(
        and(
          eq(documentMessages.documentId, message.documentId),
          eq(documentMessages.status, 'pending_approval'),
          pendingApproverCondition(user),
        ),
      )
      .limit(1);

    const pendingApprover = isPending && message.approverId
      ? (
          await db
            .select({ id: users.id, name: users.name })
            .from(users)
            .where(eq(users.id, message.approverId))
            .limit(1)
        )[0] ?? null
      : null;

    const isResultUnread =
      isSender &&
      (message.status === 'sent' || message.status === 'rejected') &&
      message.approvedById !== user.sub &&
      message.senderReadAt === null;

    // Número previsto para el revisor: no reserva el correlativo.
    const numberingPreview = docRow.doc.docNumber
      ? null
      : await previewDocumentNumber({
          docType: docRow.doc.docType,
          template:
            docRow.doc.templateId && docRow.templateNumberingEnabled !== null
              ? {
                  templateId: docRow.templateId,
                  numberingEnabled: docRow.templateNumberingEnabled,
                }
              : null,
        });

    // Autor del último snapshot: la bandeja lo usa para distinguir «corregido
    // por ti» de «cambios de otra persona».
    const [lastVersion] = await db
      .select({
        createdBy: documentVersions.createdBy,
        createdAt: documentVersions.createdAt,
        createdByName: users.name,
      })
      .from(documentVersions)
      .leftJoin(users, eq(users.id, documentVersions.createdBy))
      .where(eq(documentVersions.documentId, message.documentId))
      .orderBy(desc(documentVersions.version))
      .limit(1);

    const [signatureRow] = await db
      .select({
        signedAt: documentSignatures.signedAt,
        serial: signatureCertificates.serial,
        signerName: users.name,
      })
      .from(documentSignatures)
      .innerJoin(
        signatureCertificates,
        eq(signatureCertificates.signatureId, documentSignatures.id),
      )
      .innerJoin(users, eq(users.id, documentSignatures.userId))
      .where(
        and(
          eq(documentSignatures.messageId, id),
          eq(documentSignatures.status, 'sealed'),
        ),
      )
      .orderBy(desc(documentSignatures.signedAt))
      .limit(1);

    const exportAccess = await getExportAccess({
      userId: user.sub,
      role: user.role,
      document: docRow.doc,
      sessionId: user.sid,
    });

    /**
     * La edición de emergencia se autoriza en la app Firma. La bandeja debe
     * reflejarla para ofrecer el botón que abre el editor. Una ventana
     * caducada se devuelve igualmente para mostrar «vencida» y permitir
     * reautorizar, pero no habilita la edición. Un memo anulado no admite
     * ninguna edición.
     */
    const emergencyAvailable = docRow.doc.status !== 'cancelled';
    const openEmergencyEdit =
      user.role === 'admin' && emergencyAvailable
        ? await activeEmergencyEdit(user.sub, message.documentId)
        : null;
    const emergencyActive = Boolean(
      openEmergencyEdit && openEmergencyEdit.expiresAt.getTime() > Date.now(),
    );
    const approverId =
      user.role === 'admin' ? await currentApproverId(message.documentId) : null;
    const canEmergencyEdit =
      emergencyAvailable &&
      user.role === 'admin' &&
      approverId === user.sub &&
      Boolean(docRow.doc.lockedAt || docRow.doc.status === 'sent') &&
      !emergencyActive;

    return {
      ...serializeMessage(
        row as MessageListRow,
        Boolean((isRecipient && row.readAt === null) || isResultUnread),
      ),
      signature: signatureRow
        ? {
            signedAt: signatureRow.signedAt.toISOString(),
            serial: signatureRow.serial,
            signerName: signatureRow.signerName,
          }
        : null,
      recipients: recipients.map((recipient) => ({
        ...recipient,
        readAt: recipient.readAt?.toISOString() ?? null,
        archivedAt: recipient.archivedAt?.toISOString() ?? null,
      })),
      approvedByName,
      rejectedReason: message.rejectedReason,
      allowSenderEdit: message.allowSenderEdit,
      allowSenderExport: message.allowSenderExport,
      canExport: exportAccess.allowed,
      exportAccess,
      canApprove,
      canReassign,
      canCancel: isSender && isPending,
      pendingApprover,
      canAnnul,
      canEmergencyEdit,
      emergencyEdit: openEmergencyEdit
        ? {
            id: openEmergencyEdit.id,
            reason: openEmergencyEdit.reason,
            expiresAt: openEmergencyEdit.expiresAt.toISOString(),
          }
        : null,
      isRecipient,
      isSender,
      readAt: row.readAt?.toISOString() ?? null,
      senderReadAt: message.senderReadAt?.toISOString() ?? null,
      archivedAt: row.archivedAt?.toISOString() ?? null,
      annulledAt: message.annulledAt?.toISOString() ?? null,
      annulledByName,
      annulledReason: message.annulledReason,
      document: toSummary(
        docRow.doc,
        docRow.ownerName,
        permission,
        docRow.designTokens ?? null,
        docRow.designUpdatedAt ?? null,
        (docRow.templateSchema ?? []) as VariableDef[],
        numberingPreview,
      ),
      pendingMessage: pending ?? null,
      lastEditedById: lastVersion?.createdBy ?? null,
      lastEditedByName: lastVersion?.createdByName ?? null,
      lastEditedAt: lastVersion?.createdAt.toISOString() ?? null,
    };
  });

  /**
   * Calcula los destinatarios finales y el aprobador propuesto sin crear el
   * envío. Usa exactamente la misma resolución que `POST /inbox`.
   */
  app.post('/preview', async (request) => {
    const user = await authenticate(request);
    const body = previewSchema.parse(request.body);

    await assertDocument(user.sub, body.documentId, 'editor');

    const resolution = await resolveRecipients({
      senderId: user.sub,
      recipientIds: body.recipientIds,
      officeIds: body.officeIds,
      limit: env.INBOX_MAX_RECIPIENTS,
    });

    const approver = body.approverId
      ? await resolveApprover(user, body.approverId)
      : await defaultApproverForSender(user);

    return {
      recipientCount: resolution.recipientIds.length,
      offices: resolution.offices,
      excluded: resolution.excluded,
      approver,
      overLimit: resolution.overLimit,
    };
  });

  /**
   * Crea un envío pendiente de aprobación. El responsable de firma es
   * obligatorio y se guarda como foto del mensaje.
   */
  app.post('/', async (request, reply) => {
    const user = await authenticate(request);
    const body = createSchema.parse(request.body);

    const { document } = await assertDocument(user.sub, body.documentId, 'editor');
    assertDocumentMutable(document);
    await assertDocumentDataComplete(document);

    if (document.version !== body.expectedVersion) {
      throw conflict('El documento cambió desde que abriste el envío', {
        currentVersion: document.version,
      });
    }

    const resolution = await resolveRecipients({
      senderId: user.sub,
      recipientIds: body.recipientIds,
      officeIds: body.officeIds,
      limit: env.INBOX_MAX_RECIPIENTS,
    });

    if (resolution.recipientIds.length === 0) {
      throw badRequest(
        'No hay destinatarios válidos: todos están inactivos o te incluyen a ti mismo',
        { field: 'recipientIds' },
      );
    }
    if (resolution.overLimit) {
      throw badRequest(
        `El envío tiene ${resolution.recipientIds.length} destinatarios y el máximo es ${env.INBOX_MAX_RECIPIENTS}. Quita personas u oficinas del envío.`,
        { field: 'recipientIds' },
      );
    }

    const approver = await resolveApprover(user, body.approverId);

    const [senderRow] = await db
      .select({ officeId: users.officeId, officeName: offices.name })
      .from(users)
      .leftJoin(offices, eq(offices.id, users.officeId))
      .where(eq(users.id, user.sub))
      .limit(1);

    const senderOfficeId = senderRow?.officeId ?? null;
    const senderOfficeName = senderRow?.officeName ?? null;
    const assignmentSource = approver.kind === 'backup' ? 'fallback' : 'sender';

    const [pending] = await db
      .select({ id: documentMessages.id })
      .from(documentMessages)
      .where(
        and(
          eq(documentMessages.documentId, document.id),
          eq(documentMessages.status, 'pending_approval'),
        ),
      )
      .limit(1);

    if (pending) {
      throw conflict('Ya existe una solicitud de aprobación pendiente para este documento');
    }

    const now = new Date();
    let messageId = '';
    let recipientIds = resolution.recipientIds;

    await db.transaction(async (tx) => {
      const [message] = await tx
        .insert(documentMessages)
        .values({
          documentId: document.id,
          senderId: user.sub,
          subject: body.subject,
          body: body.body,
          status: 'pending_approval',
          documentVersion: document.version,
          approvedById: null,
          approvedAt: null,
          sentAt: null,
          approverId: approver.id,
          senderOfficeId,
          senderOfficeName,
          assignedAt: now,
          assignmentSource,
        })
        .returning();

      if (!message) throw internal('MESSAGE_CREATE_FAILED', 'No se pudo crear el mensaje');

      messageId = message.id;
      recipientIds = resolution.recipientIds;

      await tx
        .insert(documentMessageRecipients)
        .values(recipientIds.map((userId) => ({ messageId: message.id, userId })));

      await tx.insert(messageApproverEvents).values({
        messageId: message.id,
        fromUserId: null,
        toUserId: approver.id,
        actorId: user.sub,
        action: 'assigned',
        reason: null,
      });

      await tx
        .update(documents)
        .set({ status: 'in_review', updatedAt: now })
        .where(eq(documents.id, document.id));
    });

    await logActivity(user.sub, 'document', document.id, 'submitted', {
      messageId,
      recipientIds,
      approverId: approver.id,
      senderOfficeId,
    });
    // Guarda la versión exacta que se envió a revisión para poder compararla
    // con los cambios posteriores desde el editor.
    await saveVersion(document.id, user.sub, 'manual', 'Enviado a aprobación');
    // Solo el responsable asignado recibe el aviso: ningún otro administrador
    // ve el pendiente ni puede firmarlo.
    await publishInboxEvent({
      type: 'inbox.message.pending',
      userIds: [approver.id],
      messageId,
      documentId: document.id,
      documentTitle: document.title,
      subject: body.subject,
      actorId: user.sub,
      actorName: user.name,
      status: 'pending_approval',
    });

    await publishDocumentEvent({
      type: 'document.updated',
      documentId: document.id,
      documentTitle: document.title,
      actorId: user.sub,
      actorName: user.name,
      version: document.version,
      updatedAt: now.toISOString(),
      change: 'status',
      status: 'in_review',
    });

    return reply.status(201).send({
      id: messageId,
      status: 'pending_approval',
      docNumber: null,
      approverId: approver.id,
      recipientCount: recipientIds.length,
    });
  });

  /** El remitente cancela su envío pendiente y el documento vuelve a borrador. */
  app.post('/:id/cancel', async (request) => {
    const user = await authenticate(request);
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    const body = cancelSchema.parse(request.body ?? {});

    const result = await db.transaction(async (tx) => {
      const [message] = await tx
        .select()
        .from(documentMessages)
        .where(eq(documentMessages.id, id))
        .for('update')
        .limit(1);

      if (!message) throw notFound('Mensaje no encontrado');
      if (message.senderId !== user.sub) {
        throw forbidden('Solo el remitente puede cancelar este envío');
      }
      if (message.status !== 'pending_approval') {
        throw conflict('Solo se puede cancelar un envío pendiente de aprobación');
      }

      const [document] = await tx
        .select()
        .from(documents)
        .where(eq(documents.id, message.documentId))
        .for('update')
        .limit(1);

      if (!document || document.deletedAt) throw notFound('Documento no encontrado');

      const now = new Date();
      await tx
        .update(documentMessages)
        .set({
          status: 'cancelled',
          cancelledBy: user.sub,
          cancelledAt: now,
          cancelReason: body.reason ?? null,
          updatedAt: now,
        })
        .where(eq(documentMessages.id, message.id));

      await tx
        .update(documents)
        .set({
          status: 'draft',
          docNumber: null,
          numberingPrefix: null,
          numberingYear: null,
          numberingValue: null,
          numberingSeriesId: null,
          lockedAt: null,
          lockedBy: null,
          emergencyEditOpen: false,
          updatedAt: now,
        })
        .where(eq(documents.id, document.id));

      await tx.insert(messageApproverEvents).values({
        messageId: message.id,
        fromUserId: message.approverId,
        toUserId: null,
        actorId: user.sub,
        action: 'cancelled',
        reason: body.reason ?? null,
      });

      return {
        message,
        document,
        approverId: message.approverId,
        now,
      };
    });

    await logActivity(user.sub, 'document', result.document.id, 'cancelled', {
      messageId: result.message.id,
      reason: body.reason ?? null,
      approverId: result.approverId,
    });

    await publishInboxEvent({
      type: 'inbox.message.cancelled',
      userIds: result.approverId ? [result.approverId] : [],
      messageId: result.message.id,
      documentId: result.document.id,
      documentTitle: result.document.title,
      subject: result.message.subject,
      actorId: user.sub,
      actorName: user.name,
      status: 'cancelled',
    });

    await publishDocumentEvent({
      type: 'document.updated',
      documentId: result.document.id,
      documentTitle: result.document.title,
      actorId: user.sub,
      actorName: user.name,
      version: result.document.version,
      updatedAt: result.now.toISOString(),
      change: 'status',
      status: 'draft',
    });

    return {
      ok: true,
      id: result.message.id,
      status: 'cancelled',
      documentStatus: 'draft',
      docNumber: result.document.docNumber,
    };
  });

  /**
   * Firmantes que pueden recibir este pendiente: los de la oficina del
   * remitente y los respaldos globales, sin incluir al remitente. Solo para
   * administradores (son quienes pueden reasignar).
   */
  app.get('/:id/approvers', async (request) => {
    const user = await authenticate(request);
    const { id } = z.object({ id: z.uuid() }).parse(request.params);

    const [message] = await db
      .select({
        status: documentMessages.status,
        senderId: documentMessages.senderId,
      })
      .from(documentMessages)
      .where(eq(documentMessages.id, id))
      .limit(1);

    if (!message || user.role !== 'admin') throw notFound('Mensaje no encontrado');
    if (message.status !== 'pending_approval') {
      throw conflict('Solo se puede reasignar un envío pendiente de aprobación');
    }

    return listApproverOptionsForSender(message.senderId);
  });

  /** Un admin o el aprobador actual reasigna el pendiente a otro firmante. */
  app.post('/:id/reassign', async (request) => {
    const user = await authenticate(request);
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    const body = reassignSchema.parse(request.body);

    const result = await db.transaction(async (tx) => {
      const [message] = await tx
        .select()
        .from(documentMessages)
        .where(eq(documentMessages.id, id))
        .for('update')
        .limit(1);

      if (!message) throw notFound('Mensaje no encontrado');
      if (message.status !== 'pending_approval') {
        throw conflict('Solo se puede reasignar un envío pendiente de aprobación');
      }
      if (user.role !== 'admin' && message.approverId !== user.sub) {
        throw forbidden('Solo un administrador o el aprobador actual puede reasignar el pendiente');
      }
      if (body.approverId === message.approverId) {
        throw conflict('El pendiente ya está asignado a ese responsable');
      }

      const approver = await resolveApprover({ sub: message.senderId }, body.approverId);

      const [sender] = await tx
        .select({ officeId: users.officeId, officeName: offices.name })
        .from(users)
        .leftJoin(offices, eq(offices.id, users.officeId))
        .where(eq(users.id, message.senderId))
        .limit(1);

      const now = new Date();
      const senderOfficeId = message.senderOfficeId ?? sender?.officeId ?? null;
      const senderOfficeName =
        message.senderOfficeName ?? sender?.officeName ?? null;

      await tx
        .update(documentMessages)
        .set({
          approverId: approver.id,
          assignedAt: now,
          assignmentSource: 'reassign',
          senderOfficeId,
          senderOfficeName,
          updatedAt: now,
        })
        .where(eq(documentMessages.id, message.id));

      await tx.insert(messageApproverEvents).values({
        messageId: message.id,
        fromUserId: message.approverId,
        toUserId: approver.id,
        actorId: user.sub,
        action: 'reassigned',
        reason: body.reason ?? null,
      });

      return {
        message,
        documentId: message.documentId,
        previousApproverId: message.approverId,
        approver,
        now,
      };
    });

    const [document] = await db
      .select({ title: documents.title })
      .from(documents)
      .where(eq(documents.id, result.documentId))
      .limit(1);

    await logActivity(user.sub, 'document', result.documentId, 'reassigned', {
      messageId: result.message.id,
      fromUserId: result.previousApproverId,
      toUserId: result.approver.id,
      reason: body.reason ?? null,
    });

    await publishInboxEvent({
      type: 'inbox.message.pending',
      userIds: [result.approver.id],
      messageId: result.message.id,
      documentId: result.documentId,
      documentTitle: document?.title ?? result.message.subject,
      subject: result.message.subject,
      actorId: user.sub,
      actorName: user.name,
      status: 'pending_approval',
    });
    if (result.previousApproverId) {
      await publishInboxEvent({
        type: 'inbox.message.reviewed',
        userIds: [result.previousApproverId],
        messageId: result.message.id,
        documentId: result.documentId,
        documentTitle: document?.title ?? result.message.subject,
        subject: result.message.subject,
        actorId: user.sub,
        actorName: user.name,
        status: 'pending_approval',
      });
    }

    return {
      ok: true,
      id: result.message.id,
      approverId: result.approver.id,
      previousApproverId: result.previousApproverId,
    };
  });

  /** Decisión deshabilitada en la web: solo la app móvil puede aprobar. */
  app.post('/:id/approve', async (request) => {
    await requireAdmin(request);
    throw new AppError(
      409,
      'WEB_APPROVAL_DISABLED',
      'La aprobación se realiza desde la app móvil de firma.',
    );
  });

  /** Decisión deshabilitada en la web: solo la app móvil puede rechazar. */
  app.post('/:id/reject', async (request) => {
    await requireAdmin(request);
    throw new AppError(
      409,
      'WEB_REJECT_DISABLED',
      'El rechazo se realiza desde la app móvil de firma.',
    );
  });

  /** Decisión deshabilitada en la web: solo la app móvil puede anular. */
  app.post('/:id/annul', async (request) => {
    await requireAdmin(request);
    throw new AppError(
      409,
      'WEB_ANNUL_DISABLED',
      'La anulación se realiza desde la app móvil de firma con el código de SirpefOffice Token.',
    );
  });

  /** Marca como leído el mensaje (destinatario) o su resultado (remitente). */
  app.patch('/:id', async (request) => {
    const user = await authenticate(request);
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    const body = patchSchema.parse(request.body);

    const [message] = await db
      .select({
        id: documentMessages.id,
        status: documentMessages.status,
        senderId: documentMessages.senderId,
      })
      .from(documentMessages)
      .where(eq(documentMessages.id, id))
      .limit(1);

    if (!message) throw notFound('Mensaje no encontrado');

    // El remitente marca como visto el resultado de su solicitud.
    if (body.resultRead !== undefined) {
      if (message.senderId !== user.sub) {
        throw forbidden('Solo el remitente puede marcar el resultado como visto');
      }
      if (message.status !== 'sent' && message.status !== 'rejected') {
        throw badRequest('El resultado aún no está disponible');
      }

      await db
        .update(documentMessages)
        .set({ senderReadAt: body.resultRead ? new Date() : null })
        .where(eq(documentMessages.id, id));

      return { ok: true };
    }

    if (message.status !== 'sent') {
      throw badRequest('Solo los mensajes enviados se pueden marcar como leídos');
    }

    const [recipient] = await db
      .select({ userId: documentMessageRecipients.userId })
      .from(documentMessageRecipients)
      .where(
        and(
          eq(documentMessageRecipients.messageId, id),
          eq(documentMessageRecipients.userId, user.sub),
        ),
      )
      .limit(1);

    if (!recipient) throw forbidden('Solo los destinatarios pueden modificar este mensaje');

    await db
      .update(documentMessageRecipients)
      .set({ readAt: body.read ? new Date() : null })
      .where(
        and(
          eq(documentMessageRecipients.messageId, id),
          eq(documentMessageRecipients.userId, user.sub),
        ),
      );

    return { ok: true };
  });
}

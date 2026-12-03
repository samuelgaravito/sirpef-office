#!/usr/bin/env tsx
/**
 * Smoke del flujo de oficinas y aprobador asignado.
 *
 *   npm run smoke:offices
 *
 * Comprueba oficinas, miembros, firmantes, preview, envío, visibilidad,
 * reasignación, cancelación y el gate de aprobación.
 */
import { and, eq, inArray } from 'drizzle-orm';

import { buildApp } from '../src/app.js';
import { db, sql } from '../src/db/index.js';
import {
  documentMessages,
  documents,
  officeSigners,
  offices,
  users,
} from '../src/db/schema.js';
import { signAccessToken } from '../src/lib/jwt.js';
import { approveMessage } from '../src/modules/inbox/approve.js';

interface ApiResponse<T = unknown> {
  status: number;
  body: T;
}

async function call<T = unknown>(
  app: Awaited<ReturnType<typeof buildApp>>,
  path: string,
  token: string,
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' = 'GET',
  body?: unknown,
): Promise<ApiResponse<T>> {
  const response = await app.inject({
    method,
    url: path,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
  });
  const text = response.body;
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    /* respuesta de texto */
  }
  return { status: response.statusCode, body: parsed as T };
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`✖ ${message}`);
  console.log(`✔ ${message}`);
}

async function main(): Promise<void> {
  const suffix = Date.now();
  const [sender] = await db
    .insert(users)
    .values({
      email: `smoke-office-sender-${suffix}@example.test`,
      name: 'Asistente de oficina',
      role: 'member',
      isActive: true,
    })
    .returning();
  const [recipient] = await db
    .insert(users)
    .values({
      email: `smoke-office-recipient-${suffix}@example.test`,
      name: 'Destinatario de oficina',
      role: 'member',
      isActive: true,
    })
    .returning();
  const [approver] = await db
    .insert(users)
    .values({
      email: `smoke-office-approver-${suffix}@example.test`,
      name: 'Responsable de firma',
      role: 'admin',
      isActive: true,
    })
    .returning();
  const [otherAdmin] = await db
    .insert(users)
    .values({
      email: `smoke-office-other-${suffix}@example.test`,
      name: 'Otro administrador',
      role: 'admin',
      isActive: true,
    })
    .returning();
  if (!sender || !recipient || !approver || !otherAdmin) {
    throw new Error('No se pudieron crear los usuarios');
  }

  const [office] = await db
    .insert(offices)
    .values({ name: `Oficina smoke ${suffix}`, description: 'Oficina temporal' })
    .returning();
  if (!office) throw new Error('No se pudo crear la oficina');

  await db
    .update(users)
    .set({ officeId: office.id })
    .where(inArray(users.id, [sender.id, recipient.id, approver.id]));

  await db.insert(officeSigners).values({
    officeId: office.id,
    userId: approver.id,
    kind: 'office',
    createdBy: approver.id,
  });
  await db.insert(officeSigners).values({
    userId: otherAdmin.id,
    kind: 'backup',
    createdBy: approver.id,
  });

  const senderToken = await signAccessToken({
    sub: sender.id,
    email: sender.email,
    name: sender.name,
    role: sender.role,
  });
  const approverToken = await signAccessToken({
    sub: approver.id,
    email: approver.email,
    name: approver.name,
    role: approver.role,
  });
  const otherToken = await signAccessToken({
    sub: otherAdmin.id,
    email: otherAdmin.email,
    name: otherAdmin.name,
    role: otherAdmin.role,
  });
  const recipientToken = await signAccessToken({
    sub: recipient.id,
    email: recipient.email,
    name: recipient.name,
    role: recipient.role,
  });

  const app = await buildApp();
  const createdIds: string[] = [];
  try {
    const created = await call<{ document: { id: string; version: number } }>(
      app,
      '/api/documents',
      senderToken,
      'POST',
      {},
    );
    assert(created.status === 201, 'El asistente crea un documento');
    const documentId = created.body.document.id;
    createdIds.push(documentId);

    const officesList = await call<{ items: Array<{ id: string }> }>(
      app,
      '/api/offices',
      senderToken,
    );
    assert(
      officesList.status === 200 && officesList.body.items.some((item) => item.id === office.id),
      'La oficina activa aparece en el listado',
    );

    const mine = await call<{ office: { id: string } | null }>(
      app,
      '/api/offices/mine',
      senderToken,
    );
    assert(mine.body.office?.id === office.id, 'El asistente ve su oficina');

    const members = await call<{ items: Array<{ id: string }>; total: number }>(
      app,
      `/api/offices/${office.id}/members`,
      senderToken,
    );
    assert(
      members.status === 200 &&
        members.body.total === 3 &&
        members.body.items.some((item) => item.id === approver.id),
      'El roster de la oficina devuelve sus miembros activos',
    );

    const capabilities = await call<{ office: { id: string } | null }>(
      app,
      '/api/auth/capabilities',
      senderToken,
    );
    assert(capabilities.body.office?.id === office.id, 'Las capacidades incluyen la oficina');

    const approvers = await call<{
      signers: Array<{ id: string }>;
      backups: Array<{ id: string }>;
    }>(app, '/api/offices/approvers', senderToken);
    assert(
      approvers.status === 200 && approvers.body.signers.some((item) => item.id === approver.id),
      'El selector ve al firmante de la oficina',
    );

    const preview = await call<{
      recipientCount: number;
      excluded: { sender: boolean };
      overLimit: boolean;
    }>(app, '/api/inbox/preview', senderToken, 'POST', {
      documentId,
      officeIds: [office.id],
      approverId: approver.id,
    });
    assert(
      preview.status === 200 &&
        preview.body.recipientCount === 2 &&
        preview.body.excluded.sender === true &&
        preview.body.overLimit === false,
      'El preview expande la oficina y excluye al remitente',
    );

    const submitted = await call<{ id: string; approverId: string }>(
      app,
      '/api/inbox',
      senderToken,
      'POST',
      {
        documentId,
        officeIds: [office.id],
        approverId: approver.id,
        subject: 'Prueba de oficina',
        body: '',
        expectedVersion: created.body.document.version,
      },
    );
    assert(
      submitted.status === 201 && submitted.body.approverId === approver.id,
      'El envío queda asignado al responsable',
    );
    const messageId = submitted.body.id;

    const pendingForApprover = await call<{ items: Array<{ id: string }> }>(
      app,
      '/api/inbox?scope=received&filter=pending',
      approverToken,
    );
    assert(
      pendingForApprover.body.items.some((item) => item.id === messageId),
      'El responsable ve el pendiente',
    );

    const pendingForOther = await call<{ items: Array<{ id: string }> }>(
      app,
      '/api/inbox?scope=received&filter=pending',
      otherToken,
    );
    assert(
      !pendingForOther.body.items.some((item) => item.id === messageId),
      'Otro administrador no ve el pendiente',
    );

    const otherDetail = await call(app, `/api/inbox/${messageId}`, otherToken);
    assert(otherDetail.status === 404, 'Otro administrador recibe 404 en el detalle');

    const approverDetail = await call<{
      canApprove: boolean;
      pendingApprover: { id: string } | null;
    }>(app, `/api/inbox/${messageId}`, approverToken);
    assert(
      approverDetail.status === 200 &&
        approverDetail.body.canApprove === true &&
        approverDetail.body.pendingApprover?.id === approver.id,
      'El responsable ve canApprove y su asignación',
    );

    let otherApproveBlocked = false;
    try {
      await approveMessage({
        user: {
          sub: otherAdmin.id,
          email: otherAdmin.email,
          name: otherAdmin.name,
          role: otherAdmin.role,
          menus: [],
        },
        messageId,
        expectedVersion: created.body.document.version,
        allowSenderExport: false,
      });
    } catch (error) {
      const code = (error as { code?: string }).code;
      otherApproveBlocked = code === 'APPROVER_MISMATCH' || code === 'PENDING_APPROVER_MISSING';
    }
    assert(otherApproveBlocked, 'Otro admin no puede aprobar el pendiente asignado');

    const otherChallenge = await call(
      app,
      `/api/documents/${documentId}/sign-challenge`,
      otherToken,
      'POST',
      { messageId },
    );
    assert(
      otherChallenge.status === 403 || otherChallenge.status === 404,
      'Otro admin no puede crear el desafío de firma',
    );

    const blockedEdit = await call(app, `/api/documents/${documentId}/content`, otherToken, 'PUT', {
      content: { type: 'doc', content: [{ type: 'paragraph' }] },
      expectedVersion: created.body.document.version,
    });
    assert(
      blockedEdit.status === 404 || blockedEdit.status === 409 || blockedEdit.status === 403,
      'Otro admin no edita el pendiente',
    );

    const reassigned = await call<{ approverId: string }>(
      app,
      `/api/inbox/${messageId}/reassign`,
      approverToken,
      'POST',
      { approverId: otherAdmin.id, reason: 'Vacaciones del responsable' },
    );
    assert(
      reassigned.status === 200 && reassigned.body.approverId === otherAdmin.id,
      'El aprobador actual reasigna al respaldo',
    );

    const oldApproverDetail = await call(app, `/api/inbox/${messageId}`, approverToken);
    assert(oldApproverDetail.status === 404, 'El aprobador anterior pierde el acceso');

    const approved = await approveMessage({
      user: {
        sub: otherAdmin.id,
        email: otherAdmin.email,
        name: otherAdmin.name,
        role: otherAdmin.role,
        menus: [],
      },
      messageId,
      expectedVersion: created.body.document.version,
      allowSenderExport: false,
    });
    assert(approved.message.status === 'sent', 'El nuevo responsable aprueba el envío');

    const recipientDetail = await call(app, `/api/inbox/${messageId}`, recipientToken);
    assert(recipientDetail.status === 200, 'El destinatario recibe el documento aprobado');

    // Cancelación por el remitente.
    const createdCancel = await call<{ document: { id: string; version: number } }>(
      app,
      '/api/documents',
      senderToken,
      'POST',
      {},
    );
    const cancelDocumentId = createdCancel.body.document.id;
    createdIds.push(cancelDocumentId);
    const submittedCancel = await call<{ id: string }>(
      app,
      '/api/inbox',
      senderToken,
      'POST',
      {
        documentId: cancelDocumentId,
        officeIds: [office.id],
        approverId: approver.id,
        subject: 'Prueba de cancelación',
        body: '',
        expectedVersion: createdCancel.body.document.version,
      },
    );
    assert(submittedCancel.status === 201, 'Se crea un envío para cancelar');

    const cancelled = await call<{ documentStatus: string; docNumber: string | null }>(
      app,
      `/api/inbox/${submittedCancel.body.id}/cancel`,
      senderToken,
      'POST',
      { reason: 'Prueba de cancelación' },
    );
    assert(
      cancelled.status === 200 &&
        cancelled.body.documentStatus === 'draft' &&
        cancelled.body.docNumber === null,
      'El remitente cancela y el documento vuelve a borrador sin número',
    );

    const cancelledMessage = await db
      .select({ status: documentMessages.status })
      .from(documentMessages)
      .where(eq(documentMessages.id, submittedCancel.body.id))
      .limit(1);
    assert(cancelledMessage[0]?.status === 'cancelled', 'El mensaje queda cancelado');

    console.log('\n✔ Smoke de oficinas completo');
  } finally {
    if (createdIds.length > 0) {
      await db.delete(documents).where(inArray(documents.id, createdIds));
    }
    await db.delete(offices).where(eq(offices.id, office.id));
    await db.delete(users).where(
      inArray(users.id, [sender.id, recipient.id, approver.id, otherAdmin.id]),
    );
    await app.close();
    await sql.end({ timeout: 5 });
  }
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});

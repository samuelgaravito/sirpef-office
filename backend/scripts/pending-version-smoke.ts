#!/usr/bin/env tsx
/**
 * Regresión de la versión de la solicitud pendiente.
 *
 *   npm run smoke:pending-version
 *
 * Comprueba que, cuando el aprobador corrige un documento pendiente, la app
 * recibe la versión actual del documento (para que no falle con 409), que la
 * versión enviada del mensaje queda inmutable y que el remitente sigue
 * bloqueado. No necesita Chrome.
 */
import { and, eq } from 'drizzle-orm';

import { buildApp } from '../src/app.js';
import { db, sql } from '../src/db/index.js';
import {
  documentMessages,
  documentShares,
  documentVersions,
  documents,
  users,
} from '../src/db/schema.js';
import { signAccessToken } from '../src/lib/jwt.js';
import { createScriptMobileSession } from './_session-helpers.js';

interface ApiResponse<T = unknown> {
  status: number;
  body: T;
}

async function call<T = unknown>(
  app: Awaited<ReturnType<typeof buildApp>>,
  path: string,
  token: string,
  method: 'GET' | 'POST' | 'PUT',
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

function content(text: string) {
  return {
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
  };
}

async function main(): Promise<void> {
  const stamp = Date.now();
  const [approver] = await db
    .insert(users)
    .values({
      email: `smoke-pending-approver-${stamp}@example.test`,
      name: 'Aprobador de versión',
      role: 'admin',
      isActive: true,
    })
    .returning();
  const [owner] = await db
    .insert(users)
    .values({
      email: `smoke-pending-owner-${stamp}@example.test`,
      name: 'Remitente de versión',
      role: 'member',
      isActive: true,
    })
    .returning();
  if (!approver || !owner) throw new Error('No se pudieron crear los usuarios');

  const approverToken = (
    await createScriptMobileSession(approver, { kind: 'firma' })
  ).token;
  const ownerToken = await signAccessToken({
    sub: owner.id,
    email: owner.email,
    name: owner.name,
    role: owner.role,
  });

  const [document] = await db
    .insert(documents)
    .values({
      ownerId: owner.id,
      title: `Solicitud con versión ${stamp}`,
      description: 'Documento temporal del smoke de versión pendiente',
      docType: 'blank',
      status: 'in_review',
      content: content('Versión original'),
      data: {},
      version: 1,
    })
    .returning();
  if (!document) throw new Error('No se pudo crear el documento');

  const [message] = await db
    .insert(documentMessages)
    .values({
      documentId: document.id,
      senderId: owner.id,
      approverId: approver.id,
      subject: 'Solicitud de prueba',
      status: 'pending_approval',
      documentVersion: 1,
    })
    .returning();
  if (!message) throw new Error('No se pudo crear el mensaje');

  await db
    .insert(documentShares)
    .values({ documentId: document.id, userId: approver.id, permission: 'editor' })
    .onConflictDoNothing();
  await db.insert(documentVersions).values({
    documentId: document.id,
    version: 1,
    content: content('Versión original'),
    data: {},
    title: document.title,
    kind: 'manual',
    note: 'Enviado a aprobación',
    createdBy: owner.id,
  });

  const app = await buildApp();
  try {
    const edited = await call<{ version: number }>(
      app,
      `/api/documents/${document.id}/content`,
      approverToken,
      'PUT',
      {
        content: content('Versión corregida por el aprobador'),
        title: document.title,
        description: document.description,
        data: {},
        expectedVersion: 1,
      },
    );
    assert(edited.status === 200 && edited.body.version === 2, 'El aprobador guarda la corrección');

    const [afterEdit] = await db
      .select({
        sentVersion: documentMessages.documentVersion,
        currentVersion: documents.version,
      })
      .from(documentMessages)
      .innerJoin(documents, eq(documents.id, documentMessages.documentId))
      .where(eq(documentMessages.id, message.id))
      .limit(1);
    assert(
      afterEdit?.sentVersion === 1,
      'La versión enviada del mensaje queda inmutable (v1)',
    );
    assert(
      afterEdit?.currentVersion === 2,
      'El documento avanza a la versión corregida (v2)',
    );

    const pendingList = await call<{ items: Array<{ id: string; version: number }> }>(
      app,
      '/api/mobile/documents?scope=pending&pageSize=50',
      approverToken,
      'GET',
    );
    const pendingItem = pendingList.body.items.find((item) => item.id === message.id);
    assert(
      pendingItem?.version === 2,
      'La app recibe la versión actual (v2), no la versión enviada',
    );

    const inbox = await call<{
      lastEditedById: string | null;
      lastEditedByName: string | null;
      lastEditedAt: string | null;
    }>(app, `/api/inbox/${message.id}`, approverToken, 'GET');
    assert(
      inbox.status === 200 &&
        inbox.body.lastEditedById === approver.id &&
        inbox.body.lastEditedByName === approver.name &&
        typeof inbox.body.lastEditedAt === 'string',
      'La bandeja identifica al aprobador como autor del último cambio',
    );

    const blocked = await call<{ error?: string }>(
      app,
      `/api/documents/${document.id}/content`,
      ownerToken,
      'PUT',
      {
        content: content('El remitente no debería poder editar'),
        expectedVersion: 2,
      },
    );
    assert(
      blocked.status === 409 && blocked.body.error === 'DOCUMENT_LOCKED',
      'El remitente sigue bloqueado mientras la solicitud está pendiente',
    );

    const restored = await call<{ version: number }>(
      app,
      `/api/documents/${document.id}/restore/1`,
      approverToken,
      'POST',
      {},
    );
    assert(
      restored.status === 200 && restored.body.version === 3,
      'El aprobador restaura la versión enviada',
    );

    const [afterRestore] = await db
      .select({
        sentVersion: documentMessages.documentVersion,
        currentVersion: documents.version,
        content: documents.content,
      })
      .from(documentMessages)
      .innerJoin(documents, eq(documents.id, documentMessages.documentId))
      .where(and(eq(documentMessages.id, message.id), eq(documents.id, document.id)))
      .limit(1);
    assert(afterRestore?.sentVersion === 1, 'Restaurar no toca la versión enviada original');
    assert(afterRestore?.currentVersion === 3, 'Restaurar avanza la versión actual (v3)');
    assert(
      JSON.stringify(afterRestore?.content).includes('Versión original'),
      'El contenido restaurado es el de la versión enviada',
    );

    const restoredList = await call<{ items: Array<{ id: string; version: number }> }>(
      app,
      '/api/mobile/documents?scope=pending&pageSize=50',
      approverToken,
      'GET',
    );
    const restoredItem = restoredList.body.items.find((item) => item.id === message.id);
    assert(restoredItem?.version === 3, 'La app recibe la versión restaurada (v3)');

    console.log('\n✔ Smoke de versión pendiente completo');
  } finally {
    await db.delete(documents).where(eq(documents.id, document.id));
    await db.delete(users).where(eq(users.id, approver.id));
    await db.delete(users).where(eq(users.id, owner.id));
    await app.close();
    await sql.end({ timeout: 5 });
  }
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});

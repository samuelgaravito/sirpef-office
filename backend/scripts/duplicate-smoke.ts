#!/usr/bin/env tsx
/**
 * Smoke de duplicación de documentos.
 *
 *   npm run smoke:duplicate
 *
 * Comprueba que un documento accesible se copia como borrador propio, que no
 * arrastra número, firmas, mensajes ni comparticiones, que un documento
 * bloqueado también se puede duplicar y que sin acceso se responde 404.
 */
import { and, eq, inArray } from 'drizzle-orm';

import { buildApp } from '../src/app.js';
import { db, sql } from '../src/db/index.js';
import {
  activities,
  documentMessages,
  documentShares,
  documentVersions,
  documents,
  templates,
  users,
} from '../src/db/schema.js';
import { signAccessToken } from '../src/lib/jwt.js';

interface ApiResponse<T = unknown> {
  status: number;
  body: T;
}

async function call<T = unknown>(
  app: Awaited<ReturnType<typeof buildApp>>,
  path: string,
  token: string,
  method: 'GET' | 'POST' = 'GET',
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
  const [owner] = await db
    .insert(users)
    .values({
      email: `smoke-duplicate-owner-${suffix}@example.test`,
      name: 'Propietario de prueba',
      role: 'member',
      isActive: true,
    })
    .returning();
  const [copier] = await db
    .insert(users)
    .values({
      email: `smoke-duplicate-copier-${suffix}@example.test`,
      name: 'Copiador de prueba',
      role: 'member',
      isActive: true,
    })
    .returning();
  const [outsider] = await db
    .insert(users)
    .values({
      email: `smoke-duplicate-outsider-${suffix}@example.test`,
      name: 'Sin acceso',
      role: 'member',
      isActive: true,
    })
    .returning();
  if (!owner || !copier || !outsider) throw new Error('No se pudieron crear los usuarios');

  const [template] = await db
    .insert(templates)
    .values({
      ownerId: owner.id,
      name: 'Plantilla duplicable',
      docType: 'blank',
      body: {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Plantilla.' }] }],
      },
      schema: [],
      numberingEnabled: false,
      isShared: true,
      isActive: true,
    })
    .returning();
  if (!template) throw new Error('No se pudo crear la plantilla');

  const ownerToken = await signAccessToken({
    sub: owner.id,
    email: owner.email,
    name: owner.name,
    role: owner.role,
  });
  const copierToken = await signAccessToken({
    sub: copier.id,
    email: copier.email,
    name: copier.name,
    role: copier.role,
  });
  const outsiderToken = await signAccessToken({
    sub: outsider.id,
    email: outsider.email,
    name: outsider.name,
    role: outsider.role,
  });

  const [document] = await db
    .insert(documents)
    .values({
      ownerId: owner.id,
      templateId: template.id,
      title: 'Documento a duplicar',
      description: 'Contenido de prueba para duplicar',
      docType: 'blank',
      status: 'draft',
      content: {
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [{ type: 'text', text: 'Contenido original del documento.' }],
          },
        ],
      },
      data: {
        campo: 'valor original',
        numero: 'MEM-0007-2026',
        numero_documento: 'OTRO-0007-2026',
      },
      header: {
        enabled: true,
        content: {
          type: 'doc',
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Cabecera propia' }] }],
        },
        heightMm: 20,
      },
      footer: {
        enabled: true,
        content: {
          type: 'doc',
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Pie propio' }] }],
        },
        heightMm: 20,
      },
      version: 1,
    })
    .returning();
  if (!document) throw new Error('No se pudo crear el documento');
  const createdDocuments = [document.id];

  await db.insert(documentShares).values({
    documentId: document.id,
    userId: copier.id,
    permission: 'viewer',
  });

  const app = await buildApp();
  try {
    const first = await call<{
      document: {
        id: string;
        title: string;
        ownerId: string;
        ownerName: string;
        status: string;
        docNumber: string | null;
        version: number;
        permission: string;
        templateId: string | null;
      };
      templateDropped: boolean;
    }>(app, `/api/documents/${document.id}/duplicate`, copierToken, 'POST', {});
    assert(first.status === 201, 'El lector puede duplicar un documento compartido');
    const copy = first.body.document;
    assert(copy.id !== document.id, 'La copia es un documento nuevo');
    assert(copy.ownerId === copier.id, 'La copia pertenece a quien duplica');
    assert(copy.status === 'draft', 'La copia nace como borrador');
    assert(copy.docNumber === null, 'La copia no arrastra el número');
    assert(copy.version === 1, 'La copia empieza en la versión 1');
    assert(copy.title === 'Documento a duplicar (copia)', 'El título indica que es una copia');
    assert(copy.permission === 'owner', 'Quien duplica es propietario de la copia');
    assert(first.body.templateDropped === false, 'Una plantilla compartida y activa se conserva');
    createdDocuments.push(copy.id);

    const copyDetail = await call<{
      document: {
        content: { content?: Array<{ content?: Array<{ text?: string }> }> };
        data: Record<string, unknown>;
        templateId: string | null;
        lockedAt: string | null;
        header: { enabled?: boolean } | null;
        footer: { enabled?: boolean } | null;
      };
    }>(app, `/api/documents/${copy.id}`, copierToken);
    assert(
      copyDetail.body.document.content.content?.[0]?.content?.[0]?.text ===
        'Contenido original del documento.',
      'La copia conserva el contenido',
    );
    assert(
      copyDetail.body.document.data.campo === 'valor original',
      'La copia conserva los datos de las variables',
    );
    assert(
      copyDetail.body.document.data.numero === undefined &&
        copyDetail.body.document.data.numero_documento === undefined,
      'La copia no hereda el número anterior dentro de las variables',
    );
    assert(
      copyDetail.body.document.templateId === template.id,
      'La copia conserva la plantilla cuando el usuario puede usarla',
    );
    assert(
      copyDetail.body.document.header?.enabled === true &&
        copyDetail.body.document.footer?.enabled === true,
      'La copia conserva la cabecera y el pie propios',
    );
    assert(copyDetail.body.document.lockedAt === null, 'La copia no nace bloqueada');

    const copyVersion = await db
      .select({ note: documentVersions.note, header: documentVersions.header, footer: documentVersions.footer })
      .from(documentVersions)
      .where(eq(documentVersions.documentId, copy.id))
      .limit(1);
    assert(
      copyVersion[0]?.note === 'Duplicado de «Documento a duplicar»' &&
        copyVersion[0]?.header !== null &&
        copyVersion[0]?.footer !== null,
      'La versión inicial guarda la nota y las bandas copiadas',
    );

    const second = await call<{ document: { id: string; title: string } }>(
      app,
      `/api/documents/${document.id}/duplicate`,
      copierToken,
      'POST',
      {},
    );
    assert(
      second.status === 201 && second.body.document.title === 'Documento a duplicar (copia 2)',
      'La segunda copia incrementa el sufijo',
    );
    createdDocuments.push(second.body.document.id);

    const outsiderAttempt = await call(
      app,
      `/api/documents/${document.id}/duplicate`,
      outsiderToken,
      'POST',
      {},
    );
    assert(outsiderAttempt.status === 404, 'Sin acceso al original no se puede duplicar');

    // Un documento ya enviado y bloqueado también se copia como borrador.
    await db.insert(documentMessages).values({
      documentId: document.id,
      senderId: owner.id,
      subject: 'Envío original',
      status: 'sent',
      documentVersion: 1,
      approvedById: owner.id,
      approvedAt: new Date(),
      sentAt: new Date(),
    });
    await db
      .update(documents)
      .set({
        status: 'sent',
        lockedAt: new Date(),
        lockedBy: owner.id,
        docNumber: 'DUP-1',
      })
      .where(eq(documents.id, document.id));
    // La plantilla deja de estar disponible para el lector: la copia se crea sin ella.
    await db.update(templates).set({ isActive: false }).where(eq(templates.id, template.id));

    const lockedCopy = await call<{
      document: {
        id: string;
        status: string;
        lockedAt: string | null;
        docNumber: string | null;
        templateId: string | null;
      };
      templateDropped: boolean;
    }>(app, `/api/documents/${document.id}/duplicate`, copierToken, 'POST', {});
    assert(lockedCopy.status === 201, 'Un documento enviado también se puede duplicar');
    assert(
      lockedCopy.body.document.status === 'draft' &&
        lockedCopy.body.document.lockedAt === null &&
        lockedCopy.body.document.docNumber === null,
      'La copia de un enviado queda como borrador sin número ni sello',
    );
    assert(
      lockedCopy.body.templateDropped === true && lockedCopy.body.document.templateId === null,
      'Una plantilla inactiva se descarta y se avisa al cliente',
    );
    createdDocuments.push(lockedCopy.body.document.id);

    const copyShares = await db
      .select({ userId: documentShares.userId })
      .from(documentShares)
      .where(eq(documentShares.documentId, lockedCopy.body.document.id));
    assert(copyShares.length === 0, 'La copia no hereda comparticiones');
    const copyMessages = await db
      .select({ id: documentMessages.id })
      .from(documentMessages)
      .where(eq(documentMessages.documentId, lockedCopy.body.document.id));
    assert(copyMessages.length === 0, 'La copia no hereda mensajes de la bandeja');
    const copyVersions = await db
      .select({ note: documentVersions.note })
      .from(documentVersions)
      .where(eq(documentVersions.documentId, lockedCopy.body.document.id));
    assert(
      copyVersions.length === 1 &&
        copyVersions[0]?.note === 'Duplicado de «Documento a duplicar»',
      'La copia registra una versión inicial con la nota de duplicado',
    );

    const [originalAfter] = await db
      .select()
      .from(documents)
      .where(eq(documents.id, document.id))
      .limit(1);
    assert(
      originalAfter?.status === 'sent' &&
        originalAfter.docNumber === 'DUP-1' &&
        originalAfter.title === 'Documento a duplicar',
      'El documento original no se modifica al duplicarlo',
    );

    console.log('\n✔ Smoke de duplicación completo');
  } finally {
    await db.delete(documents).where(inArray(documents.id, createdDocuments));
    await db
      .delete(activities)
      .where(
        and(
          eq(activities.entityType, 'document'),
          inArray(activities.entityId, createdDocuments),
        ),
      );
    await db.delete(templates).where(eq(templates.id, template.id));
    await db.delete(users).where(eq(users.id, owner.id));
    await db.delete(users).where(eq(users.id, copier.id));
    await db.delete(users).where(eq(users.id, outsider.id));
    await app.close();
    await sql.end({ timeout: 5 });
  }
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});

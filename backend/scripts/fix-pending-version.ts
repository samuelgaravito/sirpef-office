#!/usr/bin/env tsx
/**
 * Repara un documento cuya solicitud pendiente quedó apuntando a una versión
 * anterior porque el aprobador lo corrigió desde la web.
 *
 *   npm run fix:pending-version -- --document <uuid>
 *   npm run fix:pending-version -- --document <uuid> --restore 5 --apply
 *
 * Sin `--apply` solo muestra el estado y lo que haría. Con `--apply`:
 *   - si se indica `--restore <versión>`, restaura ese snapshot como versión
 *     nueva del documento (conserva estado y número).
 *
 * No modifica `document_messages.document_version`: esa columna es la foto
 * inmutable que se envió y la bandeja la usa para «Restaurar versión enviada».
 * La app firma la versión actual del documento, que valida el desafío. El
 * script sirve para recuperar el contenido bueno antes de volver a firmar.
 */
import { and, desc, eq } from 'drizzle-orm';

import { db, sql } from '../src/db/index.js';
import {
  documentMessages,
  documentVersions,
  documents,
} from '../src/db/schema.js';
import { logActivity } from '../src/lib/activity.js';
import { saveVersion } from '../src/lib/versions.js';

interface Args {
  documentId: string;
  restoreVersion: number | null;
  apply: boolean;
  allowBlank: boolean;
}

function readArgs(): Args {
  const raw = process.argv.slice(2);
  const valueOf = (name: string): string | undefined => {
    const index = raw.indexOf(name);
    return index >= 0 ? raw[index + 1] : undefined;
  };

  const documentId = valueOf('--document');
  if (!documentId) {
    throw new Error('Falta --document <uuid>');
  }

  const restoreRaw = valueOf('--restore');
  const restoreVersion = restoreRaw ? Number(restoreRaw) : null;
  if (restoreVersion !== null && (!Number.isInteger(restoreVersion) || restoreVersion < 1)) {
    throw new Error('--restore debe ser un número entero positivo');
  }

  return {
    documentId,
    restoreVersion,
    apply: raw.includes('--apply'),
    allowBlank: raw.includes('--allow-blank'),
  };
}

/** Misma idea que `isBlankContent` del frontend: texto, imágenes, tablas… */
function hasContent(content: unknown): boolean {
  if (!content || typeof content !== 'object') return false;
  const node = content as { type?: string; text?: string; content?: unknown[] };
  if (node.type === 'text') return (node.text ?? '').trim().length > 0;
  if (node.type === 'image' || node.type === 'table' || node.type === 'horizontalRule') {
    return true;
  }
  return (node.content ?? []).some((child) => hasContent(child));
}

function preview(value: unknown): string {
  const text = JSON.stringify(value ?? null);
  return text.length > 100 ? `${text.slice(0, 97)}…` : text;
}

async function main(): Promise<void> {
  const args = readArgs();
  const [document] = await db
    .select()
    .from(documents)
    .where(eq(documents.id, args.documentId))
    .limit(1);

  if (!document) throw new Error(`No existe el documento ${args.documentId}`);

  const [pending] = await db
    .select()
    .from(documentMessages)
    .where(
      and(
        eq(documentMessages.documentId, document.id),
        eq(documentMessages.status, 'pending_approval'),
      ),
    )
    .limit(1);

  const versions = await db
    .select({
      version: documentVersions.version,
      kind: documentVersions.kind,
      note: documentVersions.note,
      createdAt: documentVersions.createdAt,
      content: documentVersions.content,
      header: documentVersions.header,
      footer: documentVersions.footer,
      data: documentVersions.data,
      title: documentVersions.title,
    })
    .from(documentVersions)
    .where(eq(documentVersions.documentId, document.id))
    .orderBy(desc(documentVersions.version))
    .limit(30);

  console.log('\nDocumento');
  console.log({
    id: document.id,
    title: document.title,
    status: document.status,
    version: document.version,
    lockedAt: document.lockedAt,
    emergencyEditOpen: document.emergencyEditOpen,
    deletedAt: document.deletedAt,
  });

  console.log('\nSolicitud pendiente');
  console.log(
    pending
      ? {
          id: pending.id,
          status: pending.status,
          documentVersion: pending.documentVersion,
          approverId: pending.approverId,
          senderId: pending.senderId,
        }
      : 'No hay ninguna solicitud pendiente de aprobación.',
  );

  console.log('\nVersiones disponibles (más reciente primero)');
  for (const item of versions) {
    console.log({
      version: item.version,
      kind: item.kind,
      note: item.note,
      createdAt: item.createdAt.toISOString(),
      conContenido: hasContent(item.content),
      preview: preview(item.content).slice(0, 80),
    });
  }

  if (document.emergencyEditOpen) {
    console.log(
      '\n⚠ El documento tiene una edición de emergencia abierta. Termínala o cancélala antes de tocar la solicitud.',
    );
  }

  if (
    args.restoreVersion !== null &&
    args.apply &&
    (document.lockedAt || document.status === 'sent' || document.status === 'cancelled')
  ) {
    throw new Error(
      'El documento está sellado, enviado o anulado. Este script solo restaura documentos en revisión/borrador.',
    );
  }

  let currentVersion = document.version;

  if (args.restoreVersion !== null) {
    const snapshot = versions.find((item) => item.version === args.restoreVersion);
    if (!snapshot) {
      throw new Error(`No existe la versión ${args.restoreVersion}`);
    }
    if (!hasContent(snapshot.content) && !args.allowBlank) {
      throw new Error(
        `La versión ${args.restoreVersion} está vacía. Usa otra versión o --allow-blank si es intencional.`,
      );
    }

    console.log(
      `\n→ Restaurar la versión ${args.restoreVersion} («${snapshot.note || snapshot.kind}»)` +
        (args.apply ? '' : ' [simulación]'),
    );

    if (args.apply) {
      const [updated] = await db
        .update(documents)
        .set({
          content: snapshot.content,
          header: snapshot.header ?? null,
          footer: snapshot.footer ?? null,
          data: snapshot.data,
          title: snapshot.title || document.title,
          version: document.version + 1,
          updatedAt: new Date(),
        })
        .where(eq(documents.id, document.id))
        .returning();

      if (!updated) throw new Error('No se pudo restaurar la versión');

      await saveVersion(
        document.id,
        document.ownerId,
        'restore',
        `Restauración manual de la versión ${args.restoreVersion} (script)`,
      );
      await logActivity(document.ownerId, 'document', document.id, 'restored', {
        version: args.restoreVersion,
        script: 'fix-pending-version',
      });

      currentVersion = updated.version;
      console.log({ restoredVersion: args.restoreVersion, newVersion: currentVersion });
    }
  }

  console.log('\nVersiones');
  console.log({
    mensajeVersionEnviada: pending?.documentVersion ?? null,
    documentoVersionActual: currentVersion,
    nota:
      'La versión enviada del mensaje es una foto inmutable. La app firma la versión ' +
      'actual (la que valida el desafío); no cambies document_version a mano.',
  });

  if (!args.apply) {
    console.log('\nSimulación. Repite con --apply para guardar los cambios.');
  }
}

void main()
  .catch((error) => {
    console.error(`\n✖ ${(error as Error).message}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await sql.end({ timeout: 5 });
  });

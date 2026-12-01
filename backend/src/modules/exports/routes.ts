import { randomBytes } from 'node:crypto';

import { and, desc, eq, isNull, lt } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import QRCode from 'qrcode';
import { z } from 'zod';

import type { ChromeConfig, DesignTokens, ResolvedChrome } from '@sirpefoffice/shared';
import {
  DEFAULT_DESIGN_TOKENS,
  documentWatermark,
  resolveChrome,
  withDocumentNumber,
} from '@sirpefoffice/shared';

import { db } from '../../db/index.js';
import {
  designs,
  documentExportUnlocks,
  documentMessages,
  documentSignatures,
  documentVersions,
  documents,
  signatureCertificates,
  templates,
  users,
} from '../../db/schema.js';
import {
  assertDocument,
  assertExportAccess,
  canExportDocument,
  consumeExportGrant,
  documentHasSealedSignature,
  getExportAccess,
  userHasActiveSigningDevice,
} from '../../lib/access.js';
import { logActivity } from '../../lib/activity.js';
import { authenticate } from '../../lib/auth-guard.js';
import { pendingNumberForDocument } from '../../lib/counter.js';
import { env } from '../../env.js';
import { AppError, notFound } from '../../lib/errors.js';
import { renderDocumentHtml } from '../../lib/document-html.js';
import { buildDocumentHtml, interpolateDoc, type SignatureLine } from '../../lib/render.js';
import { sha256Hex } from '../../lib/stable-json.js';
import { renderDocx } from '../../export/docx.js';
import { renderPdf } from '../../export/pdf.js';

/** Payload que viaja dentro del QR. La app Firma lo valida antes de canjearlo. */
const EXPORT_QR_SCHEME = 'sirpef://export-unlock';

const formatSchema = z.object({ format: z.enum(['pdf', 'docx', 'html']) });

function safeFilename(title: string, docNumber: string | null, extension: string): string {
  const base = (docNumber ? `${docNumber} - ${title}` : title)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9\-_ ]/g, '')
    .replace(/\s+/g, '_')
    .slice(0, 120);
  return `${base || 'documento'}.${extension}`;
}

async function resolveDesign(designId: string | null): Promise<DesignTokens> {
  if (!designId) return DEFAULT_DESIGN_TOKENS;
  const [design] = await db
    .select()
    .from(designs)
    .where(and(eq(designs.id, designId), isNull(designs.deletedAt)))
    .limit(1);
  return design?.tokens ?? DEFAULT_DESIGN_TOKENS;
}

/**
 * Firma sellada de una versión concreta del documento. La línea del pie solo
 * se pinta si esa versión tiene un certificado válido.
 */
async function loadSignatureLine(
  documentId: string,
  version: number,
): Promise<SignatureLine | null> {
  const [row] = await db
    .select({
      signerName: users.name,
      serial: signatureCertificates.serial,
      signedAt: documentSignatures.signedAt,
    })
    .from(documentSignatures)
    .innerJoin(
      signatureCertificates,
      eq(signatureCertificates.signatureId, documentSignatures.id),
    )
    .innerJoin(users, eq(users.id, documentSignatures.userId))
    .innerJoin(
      documentMessages,
      eq(documentMessages.id, documentSignatures.messageId),
    )
    .where(
      and(
        eq(documentSignatures.documentId, documentId),
        eq(documentSignatures.status, 'sealed'),
        eq(documentMessages.documentVersion, version),
      ),
    )
    .orderBy(desc(documentSignatures.signedAt))
    .limit(1);

  if (!row) return null;
  return {
    signerName: row.signerName,
    serial: row.serial,
    signedAt: row.signedAt,
  };
}

interface ChromeSourceRow {
  designId: string | null;
  templateId: string | null;
  header: ChromeConfig | null;
  footer: ChromeConfig | null;
}

/** Carga diseño y plantilla y resuelve las bandas efectivas. */
async function resolveDocumentChrome(document: ChromeSourceRow): Promise<{
  design: DesignTokens;
  chrome: ResolvedChrome;
}> {
  const design = await resolveDesign(document.designId);

  let template: { header: ChromeConfig | null; footer: ChromeConfig | null } | undefined;
  if (document.templateId) {
    [template] = await db
      .select({ header: templates.header, footer: templates.footer })
      .from(templates)
      .where(and(eq(templates.id, document.templateId), isNull(templates.deletedAt)))
      .limit(1);
  }

  return {
    design,
    chrome: resolveChrome({ document, template, design }),
  };
}

export async function exportRoutes(app: FastifyInstance): Promise<void> {
  /** Exporta el documento a PDF, DOCX o HTML. */
  app.get('/:id/export/:format', async (request, reply) => {
    const user = await authenticate(request);
    const params = z.object({ id: z.uuid() }).parse(request.params);
    const { format } = formatSchema.parse(request.params);

    const { document } = await assertDocument(user.sub, params.id, 'viewer');

    // Firma sellada + permiso + desbloqueo de esta sesión. Sin los tres no
    // se genera ningún archivo, aunque la interfaz los ofrezca por error.
    const { grantId } = await assertExportAccess({
      userId: user.sub,
      role: user.role,
      document,
      sessionId: user.sid,
    });

    const { design, chrome } = await resolveDocumentChrome(document);

    // Un borrador aún no tiene número: se muestra el previsto con la marca
    // `(previsto)` para que el PDF no quede con el hueco vacío.
    const pendingNumber = await pendingNumberForDocument(document);
    const signatureLine = await loadSignatureLine(document.id, document.version);

    const base = {
      content: document.content,
      design,
      chrome,
      values: withDocumentNumber(document.data, document.docNumber, pendingNumber),
      title: document.title,
      // Los memos anulados y los rechazos definitivos llevan su marca de agua.
      watermark: documentWatermark(document.status),
      // Si esta versión está firmada, la línea aparece en el pie.
      signatureLine,
    };

    switch (format) {
      case 'html': {
        const html = await renderDocumentHtml({ ...base, includeLetterhead: true });
        if (grantId) await consumeExportGrant(grantId);
        await logActivity(user.sub, 'document', params.id, 'export', {
          format,
          version: document.version,
        });
        return reply
          .header('Content-Type', 'text/html; charset=utf-8')
          .header(
            'Content-Disposition',
            `attachment; filename="${safeFilename(document.title, document.docNumber, 'html')}"`,
          )
          .send(html);
      }
      case 'pdf': {
        const buffer = await renderPdf({ ...base, includeLetterhead: true });
        if (grantId) await consumeExportGrant(grantId);
        await logActivity(user.sub, 'document', params.id, 'export', {
          format,
          version: document.version,
        });
        return reply
          .header('Content-Type', 'application/pdf')
          .header(
            'Content-Disposition',
            `attachment; filename="${safeFilename(document.title, document.docNumber, 'pdf')}"`,
          )
          .send(buffer);
      }
      case 'docx': {
        const buffer = await renderDocx({
          ...base,
          interpolated: interpolateDoc(document.content, document.data),
        });
        if (grantId) await consumeExportGrant(grantId);
        await logActivity(user.sub, 'document', params.id, 'export', {
          format,
          version: document.version,
        });
        return reply
          .header('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')
          .header(
            'Content-Disposition',
            `attachment; filename="${safeFilename(document.title, document.docNumber, 'docx')}"`,
          )
          .send(buffer);
      }
      default:
        throw notFound('Formato no soportado');
    }
  });

  /**
   * Estado de exportación para la sesión web actual.
   *
   * No crea nada: la interfaz lo consulta al abrir el documento, al volver a
   * la pestaña y mientras espera a que el teléfono escanee el QR.
   */
  app.get('/:id/export-access', async (request) => {
    const user = await authenticate(request);
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    const { document } = await assertDocument(user.sub, id, 'viewer');

    return getExportAccess({
      userId: user.sub,
      role: user.role,
      document,
      sessionId: user.sid,
    });
  });

  /**
   * Crea el QR de desbloqueo. El token es de un solo uso y solo lo puede
   * canjear el teléfono del mismo usuario.
   */
  app.post(
    '/:id/export-unlock',
    { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } },
    async (request) => {
      const user = await authenticate(request);
      const { id } = z.object({ id: z.uuid() }).parse(request.params);
      const { document } = await assertDocument(user.sub, id, 'viewer');

      if (!env.EXPORT_UNLOCK_ENABLED) {
        throw new AppError(
          409,
          'EXPORT_UNLOCK_DISABLED',
          'El desbloqueo por QR está desactivado en este servidor.',
        );
      }
      if (user.role !== 'admin') {
        throw new AppError(
          403,
          'EXPORT_UNLOCK_ADMIN_ONLY',
          'Solo un administrador puede desbloquear y exportar este documento.',
        );
      }
      if (!user.sid) {
        throw new AppError(
          403,
          'EXPORT_UNLOCK_SESSION',
          'Vuelve a iniciar sesión para desbloquear la exportación.',
        );
      }
      if (!(await documentHasSealedSignature(document.id))) {
        throw new AppError(
          403,
          'EXPORT_NOT_SIGNED',
          'El documento debe estar firmado y sellado para poder exportarse.',
        );
      }
      if (!(await canExportDocument(user.sub, user.role, document))) {
        throw new AppError(
          403,
          'EXPORT_FORBIDDEN',
          'No tienes permiso para exportar este documento.',
        );
      }
      if (!(await userHasActiveSigningDevice(user.sub))) {
        throw new AppError(
          400,
          'EXPORT_UNLOCK_DEVICE',
          'Vincula un teléfono de firma antes de desbloquear la exportación.',
        );
      }

      // Limpieza oportunista: los códigos de más de un día ya no sirven.
      const now = new Date();
      await db
        .delete(documentExportUnlocks)
        .where(
          lt(documentExportUnlocks.expiresAt, new Date(now.getTime() - 86_400_000)),
        );

      const token = randomBytes(32).toString('base64url');
      const expiresAt = new Date(
        now.getTime() + env.EXPORT_UNLOCK_REQUEST_TTL_SECONDS * 1000,
      );

      const [row] = await db
        .insert(documentExportUnlocks)
        .values({
          tokenHash: sha256Hex(token),
          documentId: document.id,
          userId: user.sub,
          sessionId: user.sid,
          expiresAt,
          ip: request.ip,
          userAgent: request.headers['user-agent'] ?? null,
        })
        .returning({ id: documentExportUnlocks.id });

      if (!row) {
        throw new AppError(
          500,
          'EXPORT_UNLOCK_FAILED',
          'No se pudo generar el código de desbloqueo. Inténtalo de nuevo.',
        );
      }

      const qrPayload = `${EXPORT_QR_SCHEME}?t=${encodeURIComponent(token)}`;
      const qrDataUrl = await QRCode.toDataURL(qrPayload, {
        errorCorrectionLevel: 'M',
        margin: 2,
        width: 320,
        color: { dark: '#0b1220', light: '#ffffff' },
      });

      return {
        requestId: row.id,
        qrDataUrl,
        // La app también puede leer el token si el QR se abre desde el mismo
        // equipo; la web solo usa la imagen.
        qrPayload,
        expiresAt: expiresAt.toISOString(),
      };
    },
  );

  /** Cancela el QR pendiente al cerrar la tarjeta o cambiar de documento. */
  app.delete('/:id/export-unlock/:requestId', async (request) => {
    const user = await authenticate(request);
    const params = z
      .object({ id: z.uuid(), requestId: z.uuid() })
      .parse(request.params);

    await db
      .update(documentExportUnlocks)
      .set({ expiresAt: new Date() })
      .where(
        and(
          eq(documentExportUnlocks.id, params.requestId),
          eq(documentExportUnlocks.documentId, params.id),
          eq(documentExportUnlocks.userId, user.sub),
          isNull(documentExportUnlocks.unlockedAt),
        ),
      );

    return { ok: true };
  });

  /**
   * HTML en línea.
   *
   * Tres modos:
   * - `?embed=1`: miniatura de las tarjetas (primera hoja), para cualquier lector.
   * - `?preview=1`: vista previa dentro de la app, para cualquier lector.
   * - sin parámetros: el documento completo, listo para descargar o imprimir:
   *   exige permiso de exportación.
   */
  app.get('/:id/html', async (request, reply) => {
    const user = await authenticate(request);
    const { id } = z.object({ id: z.uuid() }).parse(request.params);
    const { embed, preview } = z
      .object({
        embed: z.enum(['0', '1']).optional(),
        preview: z.enum(['0', '1']).optional(),
      })
      .parse(request.query);

    const { document } = await assertDocument(user.sub, id, 'viewer');
    const { design, chrome } = await resolveDocumentChrome(document);
    const pendingNumber = await pendingNumberForDocument(document);

    const isThumbnail = embed === '1';
    const isPreview = preview === '1';

    // El documento completo es una exportación: firma + permiso + desbloqueo.
    let grantId: string | null = null;
    if (!isThumbnail && !isPreview) {
      grantId = (
        await assertExportAccess({
          userId: user.sub,
          role: user.role,
          document,
          sessionId: user.sid,
        })
      ).grantId;
    }

    const renderOptions = {
      content: document.content,
      design,
      chrome,
      values: withDocumentNumber(document.data, document.docNumber, pendingNumber),
      title: document.title,
      includeLetterhead: true,
      watermark: documentWatermark(document.status),
      signatureLine: await loadSignatureLine(document.id, document.version),
    };

    let html: string;
    if (isThumbnail) {
      // Las miniaturas solo muestran la primera hoja: no necesitan paginar
      // todo el documento ni lanzar Chrome para medirlo.
      html = buildDocumentHtml({ ...renderOptions, embed: true });
    } else {
      try {
        html = await renderDocumentHtml(renderOptions);
      } catch (error) {
        // Si el navegador de paginación no está disponible, se entrega el
        // documento completo en una sola hoja: la revisión no queda bloqueada.
        request.log.warn(
          { err: error },
          'Paginación no disponible; se sirve la vista continua',
        );
        html = buildDocumentHtml(renderOptions);
      }
    }

    if (grantId) await consumeExportGrant(grantId);

    return reply.header('Content-Type', 'text/html; charset=utf-8').send(html);
  });

  /**
   * HTML de una versión concreta, para previsualizar el historial.
   * Con `?preview=1` es una vista previa dentro de la app; sin parámetros es
   * el documento completo y exige permiso de exportación.
   */
  app.get('/:id/versions/:version/html', async (request, reply) => {
    const user = await authenticate(request);
    const params = z
      .object({ id: z.uuid(), version: z.coerce.number().int().positive() })
      .parse(request.params);
    const { embed, preview } = z
      .object({
        embed: z.enum(['0', '1']).optional(),
        preview: z.enum(['0', '1']).optional(),
      })
      .parse(request.query);

    const { document } = await assertDocument(user.sub, params.id, 'viewer');

    let grantId: string | null = null;
    if (embed !== '1' && preview !== '1') {
      grantId = (
        await assertExportAccess({
          userId: user.sub,
          role: user.role,
          document,
          sessionId: user.sid,
        })
      ).grantId;
    }

    const [snapshot] = await db
      .select()
      .from(documentVersions)
      .where(
        and(
          eq(documentVersions.documentId, params.id),
          eq(documentVersions.version, params.version),
        ),
      )
      .limit(1);

    if (!snapshot) throw notFound('Versión no encontrada');

    const { design, chrome } = await resolveDocumentChrome({
      designId: document.designId,
      templateId: document.templateId,
      // La instantánea manda: reproduce la cabecera/pie de esa versión.
      header: snapshot.header,
      footer: snapshot.footer,
    });

    const pendingNumber = await pendingNumberForDocument(document);
    // El historial de un memo anulado o rechazado conserva la marca de agua.
    const watermark = documentWatermark(document.status);
    const signatureLine = await loadSignatureLine(params.id, params.version);

    const html =
      embed === '1'
        ? buildDocumentHtml({
            content: snapshot.content,
            design,
            chrome,
            values: withDocumentNumber(snapshot.data, document.docNumber, pendingNumber),
            title: snapshot.title || document.title,
            includeLetterhead: true,
            embed: true,
            watermark,
            signatureLine,
          })
        : await renderDocumentHtml({
            content: snapshot.content,
            design,
            chrome,
            values: withDocumentNumber(snapshot.data, document.docNumber, pendingNumber),
            title: snapshot.title || document.title,
            includeLetterhead: true,
            watermark,
            signatureLine,
          });

    if (grantId) await consumeExportGrant(grantId);

    return reply.header('Content-Type', 'text/html; charset=utf-8').send(html);
  });
}

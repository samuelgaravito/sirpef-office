import { and, eq, isNull } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import {
  DEFAULT_DESIGN_TOKENS,
  resolveChrome,
  type ResolvedChrome,
} from '@sirpefoffice/shared';

import { db } from '../../db/index.js';
import { designs, templates } from '../../db/schema.js';
import { assertDocument } from '../../lib/access.js';
import { authenticate } from '../../lib/auth-guard.js';
import { paginateDocument } from '../../lib/paginate.js';
import { prepareContent } from '../../lib/render.js';
import { sha256Hex, stableStringify } from '../../lib/stable-json.js';
import { chromeConfigSchema, jsonContentSchema } from '../../lib/validators.js';

/* ───────────────────────────── Esquemas ───────────────────────────── */

/**
 * Cabecera y pie que el editor ya tiene resueltos (documento → plantilla →
 * diseño). Se aceptan tal cual para que el servidor mida con las mismas bandas
 * que el cliente está viendo, aunque la base todavía no tenga esos cambios.
 */
const resolvedChromeSchema: z.ZodType<ResolvedChrome> = z.object({
  header: chromeConfigSchema,
  footer: chromeConfigSchema,
  headerSource: z.enum(['document', 'template', 'design']),
  footerSource: z.enum(['document', 'template', 'design']),
});

const layoutSchema = z.object({
  content: jsonContentSchema,
  data: z.record(z.string(), z.unknown()).optional(),
  title: z.string().trim().min(1).max(240).optional(),
  chrome: resolvedChromeSchema.optional(),
});

/**
 * Nodos de nivel superior que no son saltos de página.
 *
 * `prepareContent` conserva los `pageBreak`, pero el paginador los usa como
 * marcas y no los entrega en `paginated.content`. Para comparar manzanas con
 * manzanas hay que descartarlos también del origen.
 */
function contentBlocksWithoutBreaks(content: { content?: unknown[] }): number {
  return (content.content ?? []).filter(
    (node) => (node as { type?: string }).type !== 'pageBreak',
  ).length;
}

export async function layoutRoutes(app: FastifyInstance): Promise<void> {
  /**
   * Layout de paginación medido en Chrome para el contenido actual del editor.
   *
   * Es una lectura: no guarda nada en la base. El editor lo usa para cortar
   * exactamente igual que la vista previa y el PDF. Si el paginador partió una
   * tabla, el layout deja de ser fiel al contenido original y se responde
   * `supported: false` para que el cliente use su motor local.
   */
  app.post(
    '/documents/:id/layout',
    // El editor reacciona con un debounce de 400 ms: 240/min deja margen a
    // una sesión de escritura intensa sin bloquear el layout.
    { config: { rateLimit: { max: 240, timeWindow: '1 minute' } } },
    async (request) => {
      const user = await authenticate(request);
      const { id } = z.object({ id: z.uuid() }).parse(request.params);
      const body = layoutSchema.parse(request.body);

      // El editor solo necesita lectura; el control de acceso responde 404 a
      // quien no puede ver el documento.
      const { document } = await assertDocument(user.sub, id, 'viewer');

      const design = document.designId
        ? (
            await db
              .select()
              .from(designs)
              .where(and(eq(designs.id, document.designId), isNull(designs.deletedAt)))
              .limit(1)
          )[0]
        : undefined;

      const template = document.templateId
        ? (
            await db
              .select({ header: templates.header, footer: templates.footer })
              .from(templates)
              .where(and(eq(templates.id, document.templateId), isNull(templates.deletedAt)))
              .limit(1)
          )[0]
        : undefined;

      // Mismos tokens y misma herencia que el detalle del documento.
      const designTokens = design?.tokens ?? DEFAULT_DESIGN_TOKENS;
      const chrome =
        body.chrome ??
        resolveChrome({ document, template, design: designTokens });

      const values = body.data ?? document.data ?? {};
      const title = body.title ?? document.title;

      const paginated = await paginateDocument({
        content: body.content,
        design: designTokens,
        chrome,
        values,
        title,
      });

      const sourceBlocks = contentBlocksWithoutBreaks(
        prepareContent(body.content, values),
      );
      const paginatedBlocks = (paginated.content.content ?? []).length;

      // Solo cambia el número de nodos si una tabla se partió por filas: en ese
      // caso el layout ya no describe el contenido que el editor tiene delante.
      const supported = sourceBlocks === paginatedBlocks;

      return {
        supported,
        layout: paginated.layout,
        contentHash: sha256Hex(
          stableStringify({
            content: body.content,
            values,
            design: designTokens,
            chrome,
            title,
          }),
        ),
      };
    },
  );
}

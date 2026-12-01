import { createHash } from 'node:crypto';

import type {
  DesignTokens,
  DocumentPageLayout,
  JSONContent,
  PackBlock,
  ResolvedChrome,
  VariableValues,
} from '@sirpefoffice/shared';
import { packBlocks } from '@sirpefoffice/shared';
import type { Page } from 'puppeteer-core';

import { getBrowser, withTimeout } from './browser.js';
import { internal } from './errors.js';
import { buildDocumentHtml, prepareContent } from './render.js';

export const PAGE_GAP_PX = 24;

/**
 * Chrome redondea al alza las filas de la rejilla al imprimir. Si el contenido
 * queda exactamente al límite, el pie se desplaza a una página extra en blanco.
 * Se reservan unos píxeles para que la hoja impresa nunca desborde.
 */
const PRINT_SAFETY_PX = 2;

export interface PaginateOptions {
  content: JSONContent;
  design: DesignTokens;
  chrome?: ResolvedChrome | null;
  values?: VariableValues;
  title?: string;
  includeLetterhead?: boolean;
}

export interface PaginatedDocument {
  /** Contenido interpolado y con las tablas ya partidas como se midieron. */
  content: JSONContent;
  layout: DocumentPageLayout;
}

interface MeasuredChild {
  index: number;
  top: number;
  height: number;
  marginTop: number;
  marginBottom: number;
  isPageBreak: boolean;
  isTable: boolean;
  /** Altura de cada `<tr>` cuando el bloque es una tabla. */
  rowHeights: number[];
}

interface Measurement {
  pageHeightPx: number;
  topInsetPx: number;
  bottomInsetPx: number;
  /** Alto real disponible para el cuerpo dentro de la hoja física. */
  bodyHeightPx: number;
  children: MeasuredChild[];
}

interface CachedPagination {
  content: JSONContent;
  layout: DocumentPageLayout;
}

const cache = new Map<string, CachedPagination>();
const CACHE_LIMIT = 64;

/**
 * Mide el documento dentro de Chrome.
 *
 * La medición se hace en el navegador, así que el error de `page.evaluate`
 * llega como un fallo genérico de Puppeteer. Aquí se convierte en un error
 * con mensaje útil: si el HTML no tiene la estructura esperada, el problema
 * está en el documento, no en el servidor.
 */
async function measurePage(page: Page): Promise<Measurement> {
  try {
    return await page.evaluate((): Measurement => {
      const pageEl = document.querySelector<HTMLElement>('.doc-page');
      const top = document.querySelector<HTMLElement>('.doc-page-top');
      const bottom = document.querySelector<HTMLElement>('.doc-page-bottom');
      const body = document.querySelector<HTMLElement>('.doc-body');
      if (!top || !bottom || !body) {
        throw new Error('No se encontró la estructura de página para medir');
      }

      const rootStyle = getComputedStyle(document.documentElement);
      const heightCm = Number.parseFloat(rootStyle.getPropertyValue('--page-h')) || 29.7;
      const pageHeightPx = (heightCm * 96) / 2.54;

      const rootTop = body.getBoundingClientRect().top;
      const children: MeasuredChild[] = Array.from(body.children).map((child, index) => {
        const element = child as HTMLElement;
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        const isTable = element.tagName === 'TABLE';
        return {
          index,
          top: rect.top - rootTop,
          height: rect.height,
          marginTop: Number.parseFloat(style.marginTop) || 0,
          marginBottom: Number.parseFloat(style.marginBottom) || 0,
          isPageBreak:
            element.classList.contains('page-break') ||
            element.hasAttribute('data-page-break'),
          isTable,
          rowHeights: isTable
            ? Array.from((element as HTMLTableElement).rows).map(
                (row) => row.getBoundingClientRect().height,
              )
            : [],
        };
      });

      // Alto real del cuerpo: se fija la hoja al alto físico para que la fila
      // `1fr` de la rejilla descuente cabecera, pie y padding (la franja de
      // firma de 5 mm). Sin esto el contenido desborda el pie en el PDF.
      let bodyHeightPx = 0;
      if (pageEl) {
        const previousHeight = pageEl.style.height;
        const previousMinHeight = pageEl.style.minHeight;
        pageEl.style.height = `${pageHeightPx}px`;
        pageEl.style.minHeight = '';
        bodyHeightPx = body.getBoundingClientRect().height;
        pageEl.style.height = previousHeight;
        pageEl.style.minHeight = previousMinHeight;
      }

      return {
        pageHeightPx,
        topInsetPx: top.getBoundingClientRect().height,
        bottomInsetPx: bottom.getBoundingClientRect().height,
        bodyHeightPx,
        children,
      };
    });
  } catch (error) {
    throw internal(
      'PAGINATION_MEASURE_FAILED',
      'No se pudo medir el documento para paginarlo. Revisa su contenido e inténtalo de nuevo.',
      { reason: (error as Error).message },
    );
  }
}

function cacheKey(
  content: JSONContent,
  design: DesignTokens,
  chrome: ResolvedChrome | null | undefined,
  values: VariableValues,
  includeLetterhead: boolean,
): string {
  return createHash('sha1')
    .update(
      JSON.stringify({
        content,
        design,
        chrome: chrome ?? null,
        values,
        includeLetterhead,
      }),
    )
    .digest('hex');
}

function remember(key: string, value: CachedPagination): void {
  if (cache.size >= CACHE_LIMIT) {
    const first = cache.keys().next().value;
    if (first !== undefined) cache.delete(first);
  }
  cache.set(key, value);
}

export function clearPaginationCache(): void {
  cache.clear();
}

/** La primera fila actúa de cabecera si alguna celda es `tableHeader`. */
function isHeaderRow(row: JSONContent | undefined): boolean {
  return (row?.content ?? []).some((cell) => cell.type === 'tableHeader');
}

/** Una cabecera con `rowspan` no se puede repetir sin romper la rejilla. */
function headerCanRepeat(row: JSONContent | undefined): boolean {
  return (row?.content ?? []).every(
    (cell) => Math.max(1, Number(cell.attrs?.rowspan) || 1) === 1,
  );
}

/** ¿Algún `rowspan` de las filas incluidas termina después del corte? */
function rowspanCrosses(rows: readonly JSONContent[], boundary: number): boolean {
  for (let rowIndex = 0; rowIndex <= boundary; rowIndex += 1) {
    const row = rows[rowIndex];
    if (!row?.content) continue;
    for (const cell of row.content) {
      const rowspan = Math.max(1, Number(cell.attrs?.rowspan) || 1);
      if (rowIndex + rowspan - 1 > boundary) return true;
    }
  }
  return false;
}

/** Última fila que ocupa la fila indicada por sus celdas con `rowspan`. */
function rowspanEnd(rows: readonly JSONContent[], index: number): number {
  const row = rows[index];
  if (!row?.content) return index;
  let end = index;
  for (const cell of row.content) {
    const rowspan = Math.max(1, Number(cell.attrs?.rowspan) || 1);
    end = Math.max(end, index + rowspan - 1);
  }
  return Math.min(end, rows.length - 1);
}

/** Bloque completo que hay que mantener junto por los `rowspan` encadenados. */
function rowspanBlockEnd(rows: readonly JSONContent[], index: number): number {
  let end = index;
  for (let cursor = index; cursor <= end && cursor < rows.length; cursor += 1) {
    end = Math.max(end, rowspanEnd(rows, cursor));
  }
  return end;
}

interface TableSplit {
  nodes: JSONContent[];
  /** Alto estimado de cada trozo (sin márgenes). */
  heights: number[];
}

/**
 * Parte una tabla más alta que la hoja en trozos que caben en el cuerpo.
 *
 * Repite la cabecera en cada trozo y evita cortar dentro de un `rowspan`. Si
 * la tabla no se puede partir (una sola fila gigante, cabecera combinada) se
 * devuelve `null` y la página crecerá como hasta ahora.
 */
function splitTableForPagination(
  node: JSONContent,
  child: MeasuredChild,
  capacityPx: number,
  firstGapPx: number,
  remainingPx: number,
): TableSplit | null {
  const rows = node.content ?? [];
  if (rows.length < 2 || rows.length !== child.rowHeights.length) return null;

  const firstRow = rows[0];
  if (!firstRow) return null;
  const repeatHeader = isHeaderRow(firstRow);
  if (repeatHeader && !headerCanRepeat(firstRow)) return null;

  const headerHeight = repeatHeader ? (child.rowHeights[0] ?? 0) : 0;
  const rowTotal = child.rowHeights.reduce((sum, height) => sum + height, 0);
  const overhead = Math.max(0, child.height - rowTotal);
  const marginBottom = Math.max(0, child.marginBottom);
  const marginTop = Math.max(0, child.marginTop);
  const baseBudget = capacityPx - overhead - marginBottom - 4;
  const startRow = repeatHeader ? 1 : 0;
  const remainingBudget = remainingPx - overhead - marginBottom - 4;
  const fitsRemaining =
    remainingBudget >
    headerHeight + (child.rowHeights[startRow] ?? 0) * 0.5;
  const firstBudget = fitsRemaining
    ? Math.min(baseBudget, remainingBudget)
    : baseBudget - Math.max(marginTop, firstGapPx);
  const nextBudget = baseBudget - marginTop;

  if (firstBudget <= headerHeight || nextBudget <= headerHeight) return null;

  const chunks: { rows: JSONContent[]; height: number }[] = [];
  let currentRows: JSONContent[] = repeatHeader ? [firstRow] : [];
  let currentHeight = headerHeight;
  let budget = firstBudget;

  for (let index = startRow; index < rows.length; index += 1) {
    const row = rows[index];
    if (!row) continue;
    const height = child.rowHeights[index] ?? 0;
    let hasDataRows = currentRows.length > (repeatHeader ? 1 : 0);

    // Si esta fila inicia un bloque de filas combinadas que no cabe en lo que
    // queda de hoja, se cierra el trozo ANTES de empezarlo. Así el rowspan no
    // obliga a crecer la hoja ni a solaparse con el trozo siguiente.
    const spanEnd = rowspanBlockEnd(rows, index);
    if (spanEnd > index && hasDataRows) {
      let spanHeight = 0;
      for (let cursor = index; cursor <= spanEnd; cursor += 1) {
        spanHeight += child.rowHeights[cursor] ?? 0;
      }
      if (currentHeight + spanHeight > budget) {
        chunks.push({ rows: currentRows, height: currentHeight + overhead });
        currentRows = repeatHeader ? [structuredClone(firstRow as JSONContent)] : [];
        currentHeight = headerHeight;
        budget = nextBudget;
        hasDataRows = false;
      }
    }

    if (hasDataRows && currentHeight + height > budget) {
      // No cerrar el trozo si un rowspan seguiría en el siguiente.
      if (!rowspanCrosses(rows, index - 1)) {
        chunks.push({ rows: currentRows, height: currentHeight + overhead });
        currentRows = repeatHeader ? [structuredClone(firstRow as JSONContent)] : [];
        currentHeight = headerHeight;
        budget = nextBudget;
      }
    }

    currentRows.push(row);
    currentHeight += height;
  }

  const hasDataRows = currentRows.length > (repeatHeader ? 1 : 0);
  if (hasDataRows) chunks.push({ rows: currentRows, height: currentHeight + overhead });
  if (chunks.length <= 1) return null;

  return {
    nodes: chunks.map((chunk) => ({ ...node, content: chunk.rows })),
    heights: chunks.map((chunk) => chunk.height),
  };
}

/**
 * Mide el documento con Chrome y devuelve el reparto por bloques que usan el
 * editor y los exportadores. Las tablas más altas que el cuerpo se parten por
 * filas (repitiendo la cabecera); párrafos e imágenes siguen siendo indivisibles.
 */
export async function paginateDocument(options: PaginateOptions): Promise<PaginatedDocument> {
  const values = options.values ?? {};
  const content = prepareContent(options.content, values);
  const chrome = options.chrome ?? null;
  const includeLetterhead = options.includeLetterhead !== false;
  const key = cacheKey(content, options.design, chrome, values, includeLetterhead);
  const cached = cache.get(key);

  if (cached) return cached;

  const browser = await getBrowser();
  const page = await browser.newPage();

  try {
    await page.setViewport({ width: 1400, height: 1000, deviceScaleFactor: 1 });
    const html = buildDocumentHtml({
      content,
      design: options.design,
      chrome,
      values,
      title: options.title,
      includeLetterhead,
      mode: 'screen',
    });

    await withTimeout(
      page.setContent(html, { waitUntil: 'load' }),
      30_000,
      'Chrome tardó demasiado en medir el documento',
    );
    await withTimeout(
      page.evaluate('document.fonts.ready.then(() => true)'),
      15_000,
      'Chrome tardó demasiado en cargar las fuentes al medir el documento',
    );
    await withTimeout(
      page.evaluate(async () => {
        await Promise.all(
          Array.from(document.images).map((image) =>
            image.decode ? image.decode().catch(() => undefined) : Promise.resolve(),
          ),
        );
        await new Promise((resolve) => requestAnimationFrame(() => resolve(true)));
      }),
      15_000,
      'Chrome tardó demasiado en cargar las imágenes al medir el documento',
    );

    const measured = await measurePage(page);

    const bodyHeightPx =
      measured.bodyHeightPx > 0
        ? measured.bodyHeightPx
        : measured.pageHeightPx - measured.topInsetPx - measured.bottomInsetPx;
    const capacityPx = Math.max(48, bodyHeightPx - PRINT_SAFETY_PX);

    /** Nodos que se entregarán al renderizador, con tablas ya partidas. */
    const nodes: JSONContent[] = [];
    const contentNodes = content.content ?? [];
    const blocks: PackBlock[] = [];
    let pendingForceBreak = false;
    let previousContent: MeasuredChild | null = null;
    let isFirstContent = true;

    for (const child of measured.children) {
      if (child.isPageBreak) {
        pendingForceBreak = true;
        previousContent = null;
        continue;
      }

      const gapBefore = previousContent
        ? Math.max(0, child.top - (previousContent.top + previousContent.height))
        : isFirstContent
          ? Math.max(0, child.top)
          : child.marginTop;
      const source = contentNodes[child.index];

      const needsSplit =
        source !== undefined &&
        child.isTable &&
        child.height + Math.max(gapBefore, child.marginTop) + child.marginBottom >
          capacityPx;

      if (source !== undefined && needsSplit) {
        const remainingPx =
          !pendingForceBreak && child.top > 0 && child.top < capacityPx
            ? capacityPx - child.top
            : capacityPx;
        const split = splitTableForPagination(
          source,
          child,
          capacityPx,
          gapBefore,
          remainingPx,
        );
        if (split) {
          split.nodes.forEach((chunk, index) => {
            nodes.push(chunk);
            blocks.push({
              pos: nodes.length - 1,
              advancePx:
                (index === 0 ? gapBefore : child.marginTop) + (split.heights[index] ?? 0),
              forceBreakBefore: index === 0 ? pendingForceBreak : true,
            });
          });

          pendingForceBreak = false;
          previousContent = child;
          isFirstContent = false;
          continue;
        }
      }

      if (source !== undefined) {
        nodes.push(source);
        blocks.push({
          pos: nodes.length - 1,
          advancePx: gapBefore + child.height,
          forceBreakBefore: pendingForceBreak,
        });
      }

      pendingForceBreak = false;
      previousContent = child;
      isFirstContent = false;
    }

    const packed = packBlocks(blocks, capacityPx, 1, pendingForceBreak);

    const pageUseds = [...packed.pageUseds];
    if (packed.trailingBlankPage) pageUseds.push(0);

    // La hoja física ya descuenta cabecera, pie y padding al medir el cuerpo;
    // solo crece cuando un bloque indivisible (fila/imagen) no cabe.
    const pageHeightsPx = pageUseds.map(
      (used) => measured.pageHeightPx + Math.max(0, used - capacityPx),
    );
    const pageTopsPx: number[] = [];
    let cursor = 0;
    for (const height of pageHeightsPx) {
      pageTopsPx.push(cursor);
      cursor += height + PAGE_GAP_PX;
    }

    const pageBlocks: number[][] = [];
    let rangeStart = 0;
    for (const pageBreak of packed.breaks) {
      const end = Math.max(rangeStart, Math.min(pageBreak.pos, nodes.length));
      pageBlocks.push(Array.from({ length: end - rangeStart }, (_, offset) => rangeStart + offset));
      rangeStart = end;
    }
    pageBlocks.push(
      Array.from({ length: nodes.length - rangeStart }, (_, offset) => rangeStart + offset),
    );
    if (packed.trailingBlankPage) pageBlocks.push([]);

    const lastPage = pageBlocks.length - 1;
    const layout: DocumentPageLayout = {
      pageHeightPx: measured.pageHeightPx,
      topInsetPx: measured.topInsetPx,
      bottomInsetPx: measured.bottomInsetPx,
      gapPx: PAGE_GAP_PX,
      pageHeightsPx,
      pageTopsPx,
      pageBlocks,
      totalHeightPx:
        lastPage >= 0
          ? (pageTopsPx[lastPage] ?? 0) + (pageHeightsPx[lastPage] ?? measured.pageHeightPx)
          : measured.pageHeightPx,
    };

    const paginatedContent: JSONContent = { ...content, content: nodes };
    remember(key, { content: paginatedContent, layout });
    return { content: paginatedContent, layout };
  } finally {
    await page.close().catch(() => undefined);
  }
}

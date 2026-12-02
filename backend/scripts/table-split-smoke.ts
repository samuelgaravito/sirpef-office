/**
 * Regresión de tablas más altas que una hoja.
 *
 *   npm run smoke:table-split
 *
 * Antes, el paginador metía la tabla completa en una sola hoja lógica y la
 * dejaba crecer; Chrome repartía esa sección entre varias hojas físicas,
 * aparecían páginas en blanco, se perdían filas y el pie/numeración quedaban
 * solo al final. Ahora debe partirse por filas, repetir la cabecera y mantener
 * cada hoja en su alto físico.
 *
 * Necesita Chrome, pero no API ni base de datos.
 */
import { PDFDocument } from 'pdf-lib';
import { DEFAULT_DESIGN_TOKENS } from '@sirpefoffice/shared';
import type { JSONContent } from '@sirpefoffice/shared';

import { closePdfBrowser, renderPdf } from '../src/export/pdf.js';
import { paginateDocument } from '../src/lib/paginate.js';
import { buildPaginatedDocumentHtml } from '../src/lib/render.js';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const ROWS = 40;

function cell(text: string): JSONContent {
  return { type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] };
}

function header(text: string): JSONContent {
  return { type: 'tableHeader', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] };
}

const rows: JSONContent[] = [
  { type: 'tableRow', content: ['N', 'Nombre', 'Cargo'].map(header) },
];
for (let index = 1; index <= ROWS; index += 1) {
  rows.push({
    type: 'tableRow',
    content: ['1', `Empleado ${index}`, `Cargo ${index}`].map(cell),
  });
}

const source: JSONContent = {
  type: 'doc',
  content: [
    { type: 'paragraph', content: [{ type: 'text', text: 'Antes de la tabla' }] },
    { type: 'table', attrs: {}, content: rows },
    { type: 'paragraph', content: [{ type: 'text', text: 'FINAL DEL DOCUMENTO' }] },
  ],
};

const design = structuredClone(DEFAULT_DESIGN_TOKENS);

try {
  const { content, layout } = await paginateDocument({
    content: source,
    design,
    includeLetterhead: true,
  });

  assert(layout.pageBlocks.length >= 2, 'La tabla larga no generó más de una hoja');
  assert(
    layout.pageHeightsPx.every((height) => height <= layout.pageHeightPx + 1),
    `Alguna hoja creció más que el alto físico: ${layout.pageHeightsPx.join(', ')}`,
  );

  const tables = (content.content ?? []).filter((node) => node.type === 'table');
  assert(tables.length >= 2, 'La tabla no se partió en trozos');

  let headerRows = 0;
  let dataRows = 0;
  for (const table of tables) {
    const tableRows = table.content ?? [];
    const firstRowIsHeader = (tableRows[0]?.content ?? []).some(
      (cellNode) => cellNode.type === 'tableHeader',
    );
    if (firstRowIsHeader) headerRows += 1;
    dataRows += tableRows.length - (firstRowIsHeader ? 1 : 0);
  }

  assert(headerRows === tables.length, 'No todos los trozos repiten la cabecera');
  assert(dataRows === ROWS, `Se perdieron filas: ${dataRows} de ${ROWS}`);

  const html = buildPaginatedDocumentHtml({
    content: source,
    preparedContent: content,
    pageLayout: layout,
    design,
    includeLetterhead: true,
  });
  const pageSections = html.match(/class="doc-page"/g) ?? [];
  assert(
    pageSections.length === layout.pageBlocks.length,
    `El HTML tiene ${pageSections.length} hojas y el layout ${layout.pageBlocks.length}`,
  );
  for (let index = 1; index <= ROWS; index += 1) {
    assert(html.includes(`Empleado ${index}`), `Falta la fila Empleado ${index} en el HTML`);
  }

  const pdf = await renderPdf({ content: source, design, includeLetterhead: true });
  const document = await PDFDocument.load(pdf);
  assert(
    document.getPageCount() === layout.pageBlocks.length,
    `El PDF tiene ${document.getPageCount()} hojas y el layout ${layout.pageBlocks.length}`,
  );

  // Segunda regresión: una celda combinada (rowspan) que cruzaría el corte.
  const rowspanRows: JSONContent[] = [
    { type: 'tableRow', content: ['N', 'Nombre', 'Cargo'].map(header) },
  ];
  for (let index = 1; index <= ROWS; index += 1) {
    if (index === 10) {
      rowspanRows.push({
        type: 'tableRow',
        content: [
          {
            type: 'tableCell',
            attrs: { rowspan: 21 },
            content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Bloque A' }] }],
          },
          cell(`Empleado ${index}`),
          cell(`Cargo ${index}`),
        ],
      });
    } else if (index > 10 && index <= 30) {
      rowspanRows.push({
        type: 'tableRow',
        content: [cell(`Empleado ${index}`), cell(`Cargo ${index}`)],
      });
    } else {
      rowspanRows.push({
        type: 'tableRow',
        content: [cell('1'), cell(`Empleado ${index}`), cell(`Cargo ${index}`)],
      });
    }
  }

  const rowspanSource: JSONContent = {
    type: 'doc',
    content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'Tabla con rowspan' }] },
      { type: 'table', attrs: {}, content: rowspanRows },
      { type: 'paragraph', content: [{ type: 'text', text: 'FIN' }] },
    ],
  };

  const rowspanPaginated = await paginateDocument({
    content: rowspanSource,
    design,
    includeLetterhead: true,
  });
  assert(
    rowspanPaginated.layout.pageHeightsPx.every(
      (height) => height <= rowspanPaginated.layout.pageHeightPx + 1,
    ),
    `El rowspan hizo crecer una hoja: ${rowspanPaginated.layout.pageHeightsPx.join(', ')}`,
  );

  let rowspanDataRows = 0;
  for (const table of (rowspanPaginated.content.content ?? []).filter(
    (node) => node.type === 'table',
  )) {
    const tableRows = table.content ?? [];
    const firstRowIsHeader = (tableRows[0]?.content ?? []).some(
      (cellNode) => cellNode.type === 'tableHeader',
    );
    rowspanDataRows += tableRows.length - (firstRowIsHeader ? 1 : 0);
  }
  assert(rowspanDataRows === ROWS, `El rowspan perdió filas: ${rowspanDataRows} de ${ROWS}`);

  const rowspanHtml = buildPaginatedDocumentHtml({
    content: rowspanSource,
    preparedContent: rowspanPaginated.content,
    pageLayout: rowspanPaginated.layout,
    design,
    includeLetterhead: true,
  });
  for (let index = 1; index <= ROWS; index += 1) {
    assert(
      rowspanHtml.includes(`Empleado ${index}`),
      `Falta la fila Empleado ${index} con rowspan`,
    );
  }

  console.log(
    `✔ Tabla de ${ROWS} filas: ${tables.length} trozos con cabecera repetida en ${document.getPageCount()} hojas · rowspan sin perder filas`,
  );
} finally {
  await closePdfBrowser();
}

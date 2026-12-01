/**
 * Regresión del ancho de las tablas.
 *
 *   npm run smoke:table-width
 *
 * TipTap guarda los anchos de columna en píxeles (`colwidth`). Si la suma
 * superaba el ancho del cuerpo, `table-layout: fixed` ensanchaba la tabla y se
 * salía de la hoja en el editor, la vista previa, el PDF y el HTML. El
 * renderizador debe repartir las columnas en porcentajes, acotar la tabla al
 * 100 % y conservar estrechas las tablas que ya lo eran.
 *
 * No necesita API, base de datos ni Chrome.
 */
import { renderContentHtml } from '../src/lib/render.js';
import type { JSONContent } from '@sirpefoffice/shared';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

interface CellOptions {
  colwidth?: number[] | null;
}

function table(cells: CellOptions[], attrs: Record<string, unknown> = {}): JSONContent {
  const cell = (options: CellOptions, header: boolean): JSONContent => ({
    type: header ? 'tableHeader' : 'tableCell',
    attrs: { colwidth: options.colwidth ?? null },
    content: [{ type: 'paragraph', content: [{ type: 'text', text: 'celda' }] }],
  });

  return {
    type: 'table',
    attrs,
    content: [
      { type: 'tableRow', content: cells.map((options) => cell(options, true)) },
      { type: 'tableRow', content: cells.map((options) => cell(options, false)) },
    ],
  };
}

function render(content: JSONContent): string {
  return renderContentHtml({ content, design: {} as never });
}

function tableTag(html: string): string {
  const tag = html.match(/<table[^>]*>/)?.[0];
  assert(tag, 'No se renderizó la tabla');
  return tag;
}

function colWidths(html: string): string[] {
  return [...html.matchAll(/<col[^>]*?style="([^"]*)"/g)].map((match) => match[1] ?? '');
}

function percentTotal(html: string): number {
  const widths = colWidths(html);
  assert(widths.length > 0, 'La tabla no tiene columnas con ancho');
  return widths.reduce((sum, style) => {
    const match = style.match(/width:\s*([\d.]+)%/);
    assert(match, `La columna no está en porcentajes: ${style}`);
    return sum + Number(match[1]);
  }, 0);
}

// Tabla ancha: antes se salía de la hoja porque 1300 px superaban el cuerpo.
const wide = render(table([{ colwidth: [900] }, { colwidth: [100] }, { colwidth: [100] }, { colwidth: [100] }, { colwidth: [100] }]));
assert(
  tableTag(wide).includes('width:min(100%, 1300px)'),
  `La tabla ancha no se acota al cuerpo: ${tableTag(wide)}`,
);
assert(tableTag(wide).includes('table-layout:fixed'), 'La tabla ancha debería usar layout fijo');
assert(Math.abs(percentTotal(wide) - 100) < 0.01, `Los porcentajes no suman 100: ${percentTotal(wide)}`);

// «Ancho 100 %» debe imponerse a los píxeles de las columnas.
const full = render(
  table([{ colwidth: [900] }, { colwidth: [100] }], { tableWidth: 'full' }),
);
assert(tableTag(full).includes('width:100%'), `«Ancho 100 %» no se aplicó: ${tableTag(full)}`);
assert(colWidths(full).join(' ') === 'width:90% width:10%', `Proporciones incorrectas: ${colWidths(full).join(' ')}`);

// Una tabla estrecha conserva su ancho en vez de estirarse.
const narrow = render(table([{ colwidth: [100] }, { colwidth: [100] }, { colwidth: [100] }]));
assert(
  tableTag(narrow).includes('width:min(100%, 300px)'),
  `La tabla estrecha se estiró: ${tableTag(narrow)}`,
);

// Anchos parciales (tras arrastrar un solo borde): layout automático y acotado.
const partial = render(table([{ colwidth: [900] }, {}, {}]));
assert(tableTag(partial).includes('table-layout:auto'), 'Los anchos parciales deben usar layout automático');
assert(tableTag(partial).includes('max-width:100%'), 'Los anchos parciales no se acotan al cuerpo');

// Sin anchos: reparto igual en porcentajes, como hasta ahora.
const bare = render(table([{}, {}, {}]));
assert(Math.abs(percentTotal(bare) - 100) < 0.01, `El reparto igual no suma 100: ${percentTotal(bare)}`);

// Modo «Automático»: sin ancho impuesto, pero siempre acotado.
const automatic = render(
  table([{ colwidth: [900] }, { colwidth: [100] }], { tableWidth: 'auto' }),
);
assert(tableTag(automatic).includes('width:auto'), 'El modo automático perdió su ancho natural');
assert(tableTag(automatic).includes('table-layout:auto'), 'El modo automático debería usar layout automático');

console.log('✔ Tablas: anchos relativos, acotados al cuerpo y proporciones conservadas');

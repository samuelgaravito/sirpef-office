import type { Extensions } from '@tiptap/core';
import { Extension, mergeAttributes } from '@tiptap/core';

import { HardBreak } from '@tiptap/extension-hard-break';
import Highlight from '@tiptap/extension-highlight';
import { Image as BaseImage } from '@tiptap/extension-image';
import Subscript from '@tiptap/extension-subscript';
import Superscript from '@tiptap/extension-superscript';
import { Table, TableCell, TableHeader, TableRow, TableView } from '@tiptap/extension-table';
import type { Node as PMNode } from '@tiptap/pm/model';
import { columnResizing, columnResizingPluginKey } from '@tiptap/pm/tables';
import type { EditorView } from '@tiptap/pm/view';
import TaskItem from '@tiptap/extension-task-item';
import TaskList from '@tiptap/extension-task-list';
import TextAlign from '@tiptap/extension-text-align';
import { TextStyleKit } from '@tiptap/extension-text-style';
import Typography from '@tiptap/extension-typography';
import { UniqueID } from '@tiptap/extension-unique-id';
import { CharacterCount, Placeholder } from '@tiptap/extensions';
import StarterKit from '@tiptap/starter-kit';

import { createImageNodeView, imageStyle } from './image-node-view.js';
import type { ImageFloat } from './image-node-view.js';
import { PageBreak } from './page-break.js';
import { createTableResizeGuard } from './table-resize.js';

/**
 * HardBreak de StarterKit con `Shift-Enter` únicamente.
 *
 * `Ctrl/Cmd+Enter` queda libre para el salto de página manual, que es el
 * atajo habitual en procesadores de texto.
 */
const HardBreakWithoutModEnter = HardBreak.extend({
  addKeyboardShortcuts() {
    return {
      'Shift-Enter': () => this.editor.commands.setHardBreak(),
    };
  },
});

/**
 * «Mantener junto»: párrafos de firma y bloques que no deben partirse entre
 * páginas. Se guarda como atributo y lo comparten editor, HTML, PDF y DOCX.
 */
export const KeepTogether = Extension.create({
  name: 'keepTogether',

  addGlobalAttributes() {
    return [
      {
        types: ['paragraph', 'heading'],
        attributes: {
          keepTogether: {
            default: false,
            parseHTML: (element) => element.getAttribute('data-keep-together') === 'true',
            renderHTML: (attributes) =>
              attributes.keepTogether ? { 'data-keep-together': 'true' } : {},
          },
        },
      },
    ];
  },
});

/**
 * Imagen extendida: además de src/alt/title/width/height soporta
 * posicionamiento flotante (float, align, offsetX, offsetY) y un
 * redimensionado por esquinas con arrastre libre en los modos flotantes.
 * El `style` inline generado es la única fuente de verdad y se usa igual en
 * el editor, la vista previa y el PDF/HTML exportados.
 */
export const ExtendedImage = BaseImage.extend({
  name: 'image',

  addAttributes() {
    return {
      src: { default: null },
      alt: { default: null },
      title: { default: null },
      width: { default: null },
      height: { default: null },
      float: { default: 'none' },
      align: { default: 'center' },
      offsetX: { default: 0 },
      offsetY: { default: 0 },
    };
  },

  parseHTML() {
    return [
      {
        tag: 'img[src]',
        getAttrs: (el) => {
          const element = el as HTMLElement;
          const style = element.style;
          const width = element.getAttribute('width');
          const height = element.getAttribute('height');
          const cssWidth = style?.width ? parseFloat(style.width) : null;
          const cssHeight = style?.height ? parseFloat(style.height) : null;
          const float = (style?.float as ImageFloat) || 'none';
          const marginLeft = style?.marginLeft ? parseFloat(style.marginLeft) : 0;
          const marginRight = style?.marginRight ? parseFloat(style.marginRight) : 0;
          const marginTop = style?.marginTop ? parseFloat(style.marginTop) : 0;
          return {
            src: element.getAttribute('src'),
            alt: element.getAttribute('alt'),
            title: element.getAttribute('title'),
            width: width ? Number(width) : cssWidth,
            height: height ? Number(height) : cssHeight,
            float,
            align: float === 'right' ? 'right' : 'left',
            offsetX: float === 'right' ? marginRight : marginLeft,
            offsetY: marginTop,
          };
        },
      },
    ];
  },

  renderHTML({ HTMLAttributes }) {
    const merged = { ...HTMLAttributes };
    const attrs = {
      src: merged.src,
      alt: merged.alt,
      title: merged.title,
      width: merged.width,
      height: merged.height,
      float: merged.float,
      align: merged.align,
      offsetX: merged.offsetX,
      offsetY: merged.offsetY,
    };
    return [
      'img',
      mergeAttributes(HTMLAttributes, {
        style: imageStyle(attrs),
        'data-float': attrs.float,
      }),
    ];
  },

  addNodeView() {
    if (typeof document === 'undefined') return null;
    return (props) => createImageNodeView(props as never);
  },
}).configure({ inline: false, allowBase64: true });

/**
 * Extensiones de tabla.
 *
 * TipTap ya soporta `colspan`, `rowspan`, `colwidth` y `align` (texto) en las
 * celdas. Añadimos los atributos que faltan para que el editor y los
 * exportadores compartan la misma información: color de fondo, alineación
 * vertical, padding y propiedades de la tabla.
 */

function parseCssColor(element: HTMLElement): string | null {
  const value = element.getAttribute('data-bg') ?? element.style.backgroundColor;
  return value && value !== 'transparent' ? value : null;
}

function parseVerticalAlign(element: HTMLElement): string | null {
  const value = element.getAttribute('data-valign') ?? element.style.verticalAlign;
  return value === 'top' || value === 'middle' || value === 'bottom' ? value : null;
}

function parsePadding(element: HTMLElement): number | null {
  const raw = element.getAttribute('data-padding') ?? element.style.padding;
  if (!raw) return null;
  const value = Number.parseFloat(raw);
  return Number.isFinite(value) ? value : null;
}

function numberAttr(element: HTMLElement, name: string): number | null {
  const raw = element.getAttribute(name);
  if (raw === null || raw === '') return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

const cellAttributes = {
  backgroundColor: {
    default: null,
    parseHTML: (element: HTMLElement) => parseCssColor(element),
    renderHTML: (attributes: Record<string, unknown>) =>
      attributes.backgroundColor ? { 'data-bg': attributes.backgroundColor } : {},
  },
  verticalAlign: {
    default: null,
    parseHTML: (element: HTMLElement) => parseVerticalAlign(element),
    renderHTML: (attributes: Record<string, unknown>) =>
      attributes.verticalAlign ? { 'data-valign': attributes.verticalAlign } : {},
  },
  padding: {
    default: null,
    parseHTML: (element: HTMLElement) => parsePadding(element),
    renderHTML: (attributes: Record<string, unknown>) =>
      attributes.padding !== null && attributes.padding !== undefined
        ? { 'data-padding': attributes.padding }
        : {},
  },
};

function cellStyle(node: { attrs?: Record<string, unknown> }, HTMLAttributes: Record<string, any>): string {
  const attrs = node.attrs ?? {};
  return [
    HTMLAttributes.style,
    attrs.backgroundColor ? `background-color:${String(attrs.backgroundColor)}` : '',
    attrs.verticalAlign ? `vertical-align:${String(attrs.verticalAlign)}` : '',
    attrs.padding !== null && attrs.padding !== undefined
      ? `padding:${Number(attrs.padding)}px`
      : '',
  ]
    .filter(Boolean)
    .join(';');
}

export const ExtendedTableCell = TableCell.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      ...cellAttributes,
    };
  },

  renderHTML({ node, HTMLAttributes }) {
    const next = { ...HTMLAttributes };
    const style = cellStyle(node, HTMLAttributes);
    if (style) next.style = style;
    return (this.parent as ((props: any) => any) | undefined)?.({ node, HTMLAttributes: next }) ?? ['td', next, 0];
  },
});

export const ExtendedTableHeader = TableHeader.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      ...cellAttributes,
    };
  },

  renderHTML({ node, HTMLAttributes }) {
    const next = { ...HTMLAttributes };
    const style = cellStyle(node, HTMLAttributes);
    if (style) next.style = style;
    return (this.parent as ((props: any) => any) | undefined)?.({ node, HTMLAttributes: next }) ?? ['th', next, 0];
  },
});

const tableAttributes = {
  tableWidth: {
    default: null,
    parseHTML: (element: HTMLElement) => element.getAttribute('data-table-width'),
    renderHTML: (attributes: Record<string, unknown>) =>
      attributes.tableWidth ? { 'data-table-width': attributes.tableWidth } : {},
  },
  tableAlign: {
    default: null,
    parseHTML: (element: HTMLElement) => element.getAttribute('data-table-align'),
    renderHTML: (attributes: Record<string, unknown>) =>
      attributes.tableAlign ? { 'data-table-align': attributes.tableAlign } : {},
  },
  borderColor: {
    default: null,
    parseHTML: (element: HTMLElement) => element.getAttribute('data-border-color'),
    renderHTML: (attributes: Record<string, unknown>) =>
      attributes.borderColor ? { 'data-border-color': attributes.borderColor } : {},
  },
  borderWidth: {
    default: null,
    parseHTML: (element: HTMLElement) => numberAttr(element, 'data-border-width'),
    renderHTML: (attributes: Record<string, unknown>) =>
      attributes.borderWidth !== null && attributes.borderWidth !== undefined
        ? { 'data-border-width': attributes.borderWidth }
        : {},
  },
  borderStyle: {
    default: null,
    parseHTML: (element: HTMLElement) => element.getAttribute('data-border-style'),
    renderHTML: (attributes: Record<string, unknown>) =>
      attributes.borderStyle ? { 'data-border-style': attributes.borderStyle } : {},
  },
  cellPadding: {
    default: null,
    parseHTML: (element: HTMLElement) => numberAttr(element, 'data-cell-padding'),
    renderHTML: (attributes: Record<string, unknown>) =>
      attributes.cellPadding !== null && attributes.cellPadding !== undefined
        ? { 'data-cell-padding': attributes.cellPadding }
        : {},
  },
  tableBackground: {
    default: null,
    parseHTML: (element: HTMLElement) => element.getAttribute('data-table-bg'),
    renderHTML: (attributes: Record<string, unknown>) =>
      attributes.tableBackground ? { 'data-table-bg': attributes.tableBackground } : {},
  },
};

/** Mismo mínimo de columna que usa TipTap (`cellMinWidth`). */
const TABLE_CELL_MIN_WIDTH = 25;

interface TableLayoutPlan {
  /** `fixed` mantiene el reparto exacto; `auto` deja que el navegador ajuste. */
  layout: 'fixed' | 'auto';
  /** Valor CSS del ancho de la tabla, siempre acotado al 100 % del cuerpo. */
  width: string;
  /**
   * Porcentajes por columna cuando el reparto se puede fijar. `null` significa
   * conservar los anchos en píxeles que ya calculó TipTap.
   */
  columns: number[] | null;
}

/**
 * Anchos de columna de la primera fila, desglosados por columna de la rejilla.
 * `null` = columna sin ancho explícito (TipTap solo lo escribe al redimensionar).
 */
function gridColumnWidths(node: PMNode): (number | null)[] {
  const row = node.firstChild;
  if (!row) return [];

  const widths: (number | null)[] = [];
  row.forEach((cell) => {
    const attrs = cell.attrs as { colspan?: unknown; colwidth?: unknown };
    const colspan = Math.max(1, Math.round(Number(attrs.colspan) || 1));
    const colwidth = Array.isArray(attrs.colwidth) ? attrs.colwidth : [];
    for (let index = 0; index < colspan; index += 1) {
      const width = Number(colwidth[index]);
      widths.push(Number.isFinite(width) && width > 0 ? width : null);
    }
  });
  return widths;
}

function roundPercent(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/** Convierte pesos en porcentajes que suman exactamente 100 %. */
function percentColumns(weights: readonly number[]): number[] {
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  if (!(total > 0)) {
    return weights.map(() => roundPercent(100 / Math.max(1, weights.length)));
  }

  const percents = weights.map((weight) => roundPercent((weight / total) * 100));
  const head = percents
    .slice(0, -1)
    .reduce((sum, value) => sum + value, 0);
  percents[percents.length - 1] = roundPercent(100 - head);
  return percents;
}

/**
 * Decide cómo pintar la tabla para que **nunca** supere el ancho del cuerpo.
 *
 * El problema original: TipTap escribe los anchos de columna en píxeles y, con
 * `table-layout: fixed`, el navegador ensancha la tabla hasta la suma de las
 * columnas aunque se haya pedido el 100 %. Aquí se reparte en porcentajes y el
 * ancho de la tabla queda acotado con `min(100%, Npx)`, de modo que una tabla
 * estrecha sigue estrecha y una demasiado ancha se ajusta a la hoja.
 */
function planTableLayout(node: PMNode, cellMinWidth = TABLE_CELL_MIN_WIDTH): TableLayoutPlan {
  const attrs = node.attrs as Record<string, unknown>;

  if (attrs.tableWidth === 'auto') {
    return { layout: 'auto', width: 'auto', columns: null };
  }

  const explicit = Number(attrs.tableWidth);
  const fullWidth = attrs.tableWidth === 'full' || attrs.tableWidth === '100%';
  const explicitPx =
    !fullWidth && Number.isFinite(explicit) && explicit > 0 ? explicit : 0;

  const widths = gridColumnWidths(node);
  const known = widths.filter((width): width is number => width !== null);
  const hasAny = known.length > 0;
  const allKnown = widths.length > 0 && known.length === widths.length;

  if (allKnown) {
    const total = known.reduce((sum, width) => sum + width, 0);
    const widthPx = explicitPx > 0 ? explicitPx : total;
    return {
      layout: 'fixed',
      width: fullWidth ? '100%' : `min(100%, ${Math.max(1, Math.round(widthPx))}px)`,
      columns: percentColumns(known),
    };
  }

  // Solo una parte de las columnas tiene ancho (caso habitual tras arrastrar
  // un borde una sola vez): el layout automático reparte el resto y
  // `max-width: 100 %` impide que la suma de píxeles ensanche la hoja.
  if (hasAny) {
    return { layout: 'auto', width: '100%', columns: null };
  }

  // Sin anchos guardados: reparto igual, como hasta ahora, pero en porcentajes
  // para que muchas columnas no fuercen la hoja con sus `min-width` en píxeles.
  return {
    layout: 'fixed',
    width: explicitPx > 0 ? `min(100%, ${Math.max(1, Math.round(explicitPx))}px)` : '100%',
    columns: widths.length > 0 ? percentColumns(widths.map(() => cellMinWidth)) : null,
  };
}

function tableStyle(node: PMNode, HTMLAttributes: Record<string, any>): string {
  const attrs = node.attrs as Record<string, unknown>;
  const plan = planTableLayout(node);
  const align = String(attrs.tableAlign ?? '');
  const margin =
    align === 'center'
      ? 'margin-left:auto;margin-right:auto'
      : align === 'right'
        ? 'margin-left:auto;margin-right:0'
        : align === 'left'
          ? 'margin-left:0;margin-right:auto'
          : '';
  const borderWidth = Number(attrs.borderWidth);
  const borderColor = String(attrs.borderColor ?? '');
  const borderStyle = String(attrs.borderStyle ?? 'solid');
  const border =
    Number.isFinite(borderWidth) && borderWidth > 0 && borderColor
      ? `--sd-table-border:${borderWidth}px ${borderStyle} ${borderColor}`
      : '';
  const padding =
    attrs.cellPadding !== null && attrs.cellPadding !== undefined
      ? `--sd-table-padding:${Number(attrs.cellPadding)}px`
      : '';
  const background = attrs.tableBackground
    ? `--sd-table-bg:${String(attrs.tableBackground)}`
    : '';

  return [
    HTMLAttributes.style,
    `width:${plan.width}`,
    'max-width:100%',
    `table-layout:${plan.layout}`,
    margin,
    border,
    padding,
    background,
  ]
    .filter(Boolean)
    .join(';');
}

/**
 * Columnas del `<colgroup>`.
 *
 * Con porcentajes la tabla jamás puede exceder su contenedor. Cuando el
 * reparto no se puede fijar (tabla automática o anchos parciales) se conservan
 * los píxeles como pista y el layout automático hace el resto.
 */
function tableColElements(node: PMNode, plan: TableLayoutPlan): Array<[string, Record<string, any>]> {
  if (plan.columns) {
    return plan.columns.map((percent) => ['col', { style: `width:${percent}%` }]);
  }

  return gridColumnWidths(node).map((width) => {
    const col: [string, Record<string, any>] = ['col', {}];
    if (width !== null) col[1] = { style: `width:${Math.max(1, Math.round(width))}px` };
    return col;
  });
}

/**
 * Vista de tabla del editor que aplica el mismo reparto que la exportación.
 *
 * Así la hoja paginada, la vista previa y el PDF muestran exactamente el mismo
 * ancho, y arrastrar un borde no puede sacar la tabla de la página.
 */
export class FitTableView extends TableView {
  constructor(
    node: PMNode,
    cellMinWidth: number,
    view?: EditorView,
    HTMLAttributes: Record<string, any> = {},
  ) {
    super(node, cellMinWidth, view, HTMLAttributes);
    this.applyTableLayout();
  }

  override update(node: PMNode): boolean {
    if (!super.update(node)) return false;
    this.applyTableLayout();
    return true;
  }

  private applyTableLayout(): void {
    const plan = planTableLayout(this.node, this.cellMinWidth);
    const table = this.table;
    table.style.tableLayout = plan.layout;
    table.style.width = plan.width;
    table.style.maxWidth = '100%';
    table.style.minWidth = '';

    if (!plan.columns) return;
    const cols = this.colgroup.children;
    if (cols.length !== plan.columns.length) return;

    for (let index = 0; index < cols.length; index += 1) {
      const col = cols[index] as HTMLElement;
      col.style.width = `${plan.columns[index] ?? 0}%`;
      col.style.minWidth = '0';
    }
  }
}

export const ExtendedTable = Table.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      ...tableAttributes,
    };
  },

  /**
   * TipTap solo registra el plugin de columnas si el editor es editable en el
   * momento de crearse. En el editor de documentos nace bloqueado y se activa
   * después, así que lo añadimos aquí si falta. El propio plugin respeta
   * `view.editable` en cada interacción.
   */
  addProseMirrorPlugins() {
    const plugins = this.parent?.() ?? [];
    if (!this.options.resizable) return plugins;

    // El arrastre propio debe recibir el mousedown antes que el nativo.
    const guard = createTableResizeGuard({
      cellMinWidth: this.options.cellMinWidth,
      lastColumnResizable: this.options.lastColumnResizable,
    });

    if (plugins.some((plugin) => plugin.spec.key === columnResizingPluginKey)) {
      return [guard, ...plugins];
    }

    return [
      guard,
      columnResizing({
        handleWidth: this.options.handleWidth,
        cellMinWidth: this.options.cellMinWidth,
        defaultCellMinWidth: this.options.cellMinWidth,
        View: this.options.View,
        lastColumnResizable: this.options.lastColumnResizable,
      }),
      ...plugins,
    ];
  },

  renderHTML({ node, HTMLAttributes }) {
    const plan = planTableLayout(node, this.options.cellMinWidth);
    const style = tableStyle(node, HTMLAttributes);
    const attributes = mergeAttributes(
      this.options.HTMLAttributes ?? {},
      HTMLAttributes,
      style ? { style } : {},
    );
    const columns = tableColElements(node, plan);

    return [
      'table',
      attributes,
      ...(columns.length > 0 ? [['colgroup', {}, ...columns]] : []),
      ['tbody', 0],
    ];
  },
});

/**
 * Conjunto único de extensiones usado por el editor (Vue) y por el
 * renderizador del servidor. Mantener una sola fuente evita que el HTML
 * exportado difiera de lo que el usuario ve.
 */
export function createEditorExtensions(options?: {
  placeholder?: string;
  /** Las bandas de cabecera/pie no necesitan saltos de página. */
  pageBreak?: boolean;
}): Extensions {
  return [
    StarterKit.configure({
      heading: { levels: [1, 2, 3, 4] },
      // El historial se gestiona con undo/redo nativo de ProseMirror
      undoRedo: { depth: 200 },
      // Reemplazado abajo para liberar `Mod-Enter`.
      hardBreak: false,
      // Indicador claro al arrastrar contenido entre bloques.
      dropcursor: { color: '#3c6fb0', width: 2 },
      link: {
        openOnClick: false,
        autolink: true,
        linkOnPaste: true,
        HTMLAttributes: { rel: 'noopener noreferrer nofollow', target: '_blank' },
      },
    }),
    HardBreakWithoutModEnter,
    KeepTogether,
    ...(options?.pageBreak === false ? [] : [PageBreak]),
    ExtendedTable.configure({
      resizable: true,
      // El mismo reparto de anchos que la exportación, también al editar.
      View: FitTableView,
      // Un clic cerca del borde seleccionaba la tabla entera y el siguiente
      // carácter la reemplazaba. Las acciones de tabla tienen su propio menú.
      allowTableNodeSelection: false,
    }),
    TableRow,
    ExtendedTableHeader,
    ExtendedTableCell,
    TextStyleKit,
    TextAlign.configure({ types: ['heading', 'paragraph'] }),
    Highlight.configure({ multicolor: true }),
    Typography,
    ExtendedImage,
    TaskList,
    TaskItem.configure({ nested: true }),
    Subscript,
    Superscript,
    UniqueID.configure({ types: ['heading', 'paragraph', 'tableRow'] }),
    CharacterCount,
    Placeholder.configure({
      placeholder: options?.placeholder ?? 'Escribe aquí o pulsa “/” para insertar contenido…',
      includeChildren: false,
    }),
  ];
}

/** Extensiones sin opciones, para renderizar en el servidor. */
export const editorExtensions: Extensions = createEditorExtensions();

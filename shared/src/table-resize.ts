import type { Node as PMNode } from '@tiptap/pm/model';
import { Plugin } from '@tiptap/pm/state';
import { columnResizingPluginKey, TableMap } from '@tiptap/pm/tables';
import type { EditorView } from '@tiptap/pm/view';

/**
 * Arrastre de columnas estilo procesador de textos.
 *
 * El resize nativo de `prosemirror-tables` cambia solo la columna arrastrada,
 * así que la tabla crece hasta salirse de la hoja. Esta guardia intercepta el
 * `mousedown` del borde y toma el control del gesto:
 *
 * - borde interior: el par «columna arrastrada + vecina» mantiene su ancho
 *   total; una cede y la otra gana, y el borde se detiene en el margen;
 * - borde derecho de la última columna: la tabla puede crecer o encoger, pero
 *   nunca más allá del ancho útil del cuerpo.
 *
 * Al soltar, la misma medida que se ve se guarda como `colwidth` en todas las
 * celdas (respetando `colspan`/`rowspan`), de modo que el siguiente arrastre y
 * la exportación parten del mismo estado.
 */
export interface TableResizeGuardOptions {
  /** Ancho mínimo al que se puede reducir una columna. */
  cellMinWidth?: number;
  /** Permite redimensionar el borde derecho de la última columna. */
  lastColumnResizable?: boolean;
}

const DEFAULT_CELL_MIN_WIDTH = 25;

interface DragState {
  table: HTMLTableElement;
  columns: HTMLElement[];
  /** Anchos visibles actuales (px), ya acotados al cuerpo. */
  grid: number[];
  /** Anchos al empezar el gesto (px). */
  startGrid: number[];
  /** Estilos originales para restaurarlos si el gesto no cambia nada. */
  startColumnStyles: string[];
  startTableStyle: string;
  column: number;
  startX: number;
  available: number;
  tablePos: number;
  move: (event: MouseEvent) => void;
  finish: () => void;
}

function findTableElement(view: EditorView, tablePos: number): HTMLTableElement | null {
  const dom = view.nodeDOM(tablePos);
  if (!(dom instanceof HTMLElement)) return null;
  if (dom.tagName === 'TABLE') return dom as HTMLTableElement;
  return dom.querySelector('table');
}

function findColumns(table: HTMLTableElement): HTMLElement[] {
  const colgroup = Array.from(table.children).find((child) => child.tagName === 'COLGROUP');
  if (!colgroup) return [];
  return Array.from(colgroup.children).filter(
    (child): child is HTMLElement => child instanceof HTMLElement,
  );
}

/** Ancho útil del bloque que contiene la tabla (no el de la tabla en sí). */
function availableWidth(table: HTMLTableElement): number {
  const wrapper = table.parentElement;
  return wrapper ? wrapper.getBoundingClientRect().width : table.getBoundingClientRect().width;
}

function totalWidth(grid: readonly number[]): number {
  return grid.reduce((sum, width) => sum + width, 0);
}

/** Pinta los anchos en el DOM sin tocar el documento (no hay autoguardado). */
function applyGrid(state: DragState, grid: readonly number[]): void {
  state.columns.forEach((column, index) => {
    column.style.width = `${grid[index] ?? 0}px`;
    column.style.minWidth = '0';
  });
  state.table.style.width = `${totalWidth(grid)}px`;
  state.table.style.minWidth = '';
  state.table.style.maxWidth = '100%';
  state.table.style.tableLayout = 'fixed';
}

/** Quita el exceso de ancho del borde arrastrado y, si hace falta, del resto. */
function shrinkToFit(state: DragState, grid: number[], excess: number): void {
  let remaining = excess;
  const order = [
    state.column,
    ...Array.from({ length: grid.length }, (_, index) => index)
      .filter((index) => index !== state.column)
      .sort((a, b) => (grid[b] ?? 0) - (grid[a] ?? 0)),
  ];

  for (const index of order) {
    if (remaining <= 0.5) break;
    const shrinkable = Math.max(0, (grid[index] ?? 0) - 1);
    const take = Math.min(shrinkable, remaining);
    grid[index] = (grid[index] ?? 0) - take;
    remaining -= take;
  }
}

/**
 * Aplica el reparto al DOM y corrige el ancho real.
 *
 * Los bordes colapsados de la tabla suman unos píxeles que no están en los
 * `<col>`; por eso se mide el ancho renderizado y se recorta el exceso. Así la
 * tabla nunca asoma ni un píxel fuera del cuerpo mientras se arrastra.
 */
function paint(state: DragState, grid: readonly number[]): void {
  let current = [...grid];
  const sum = totalWidth(current);
  if (sum > state.available + 0.5 && sum > 0) {
    const scale = state.available / sum;
    current = current.map((width) => width * scale);
  }

  for (let pass = 0; pass < 2; pass += 1) {
    applyGrid(state, current);
    const excess = state.table.getBoundingClientRect().width - state.available;
    if (excess <= 0.5) break;
    shrinkToFit(state, current, excess);
  }

  state.grid = current;
}

/** Redondea los anchos a píxeles sin perder el total por acumulación. */
function roundGrid(grid: readonly number[]): number[] {
  const rounded: number[] = [];
  let carry = 0;
  for (const width of grid) {
    const exact = width + carry;
    const value = Math.max(1, Math.round(exact));
    carry = exact - value;
    rounded.push(value);
  }
  return rounded;
}

/** Guarda la medida visible como `colwidth` en todas las celdas de la tabla. */
function commitWidths(view: EditorView, state: DragState): void {
  if (!view.dom.isConnected) return;
  const table = view.state.doc.nodeAt(state.tablePos);
  if (!table || table.type.name !== 'table') return;

  const tr = view.state.tr;
  const map = TableMap.get(table);
  const contentStart = state.tablePos + 1;
  const seen = new Set<number>();
  const grid = roundGrid(state.grid);

  for (let row = 0; row < map.height; row += 1) {
    for (let column = 0; column < map.width; column += 1) {
      const offset = map.map[row * map.width + column];
      if (offset === undefined || seen.has(offset)) continue;
      seen.add(offset);

      const cell = table.nodeAt(offset);
      if (!cell) continue;

      const startColumn = map.colCount(offset);
      const colspan = Math.max(1, Number(cell.attrs.colspan) || 1);
      const colwidth = grid.slice(startColumn, startColumn + colspan);

      tr.setNodeMarkup(contentStart + offset, undefined, { ...cell.attrs, colwidth });
    }
  }

  if (tr.docChanged) view.dispatch(tr.scrollIntoView());
}

/**
 * Plugin que sustituye el arrastre nativo de columnas por uno acotado al
 * cuerpo. Debe registrarse **antes** que `columnResizing` para recibir el
 * `mousedown` primero.
 */
export function createTableResizeGuard(options: TableResizeGuardOptions = {}): Plugin {
  const cellMinWidth = Math.max(1, Math.round(options.cellMinWidth ?? DEFAULT_CELL_MIN_WIDTH));
  const lastColumnResizable = options.lastColumnResizable !== false;
  let active: DragState | null = null;

  function stop(state: DragState): void {
    window.removeEventListener('mousemove', state.move);
    window.removeEventListener('mouseup', state.finish);
    if (active === state) active = null;
  }

  return new Plugin({
    props: {
      handleDOMEvents: {
        mousedown(view, event) {
          if (active || !view.editable || event.button !== 0) return false;
          if (event.ctrlKey || event.metaKey || event.altKey) return false;

          const resize = columnResizingPluginKey.getState(view.state);
          if (!resize || resize.activeHandle < 0 || resize.dragging) return false;

          const cellPos = resize.activeHandle;
          const $cell = view.state.doc.resolve(cellPos);
          const tableNode = $cell.node(-1);
          const cellNode = view.state.doc.nodeAt(cellPos);
          if (!tableNode || tableNode.type.name !== 'table' || !cellNode) return false;

          // Solo tomamos el gesto si el puntero está sobre el borde real de la
          // celda activa; un clic normal dentro de la celda no debe arrastrar.
          const cellDom = view.nodeDOM(cellPos);
          if (cellDom instanceof HTMLElement) {
            const cellRect = cellDom.getBoundingClientRect();
            if (Math.abs(event.clientX - cellRect.right) > 8) return false;
          }

          const tablePos = $cell.before(-1);
          const table = findTableElement(view, tablePos);
          if (!table) return false;

          const columns = findColumns(table);
          const map = TableMap.get(tableNode);
          if (columns.length === 0 || columns.length !== map.width) return false;

          const grid = columns.map((column) => column.getBoundingClientRect().width);
          if (grid.some((width) => width <= 0)) return false;

          const column =
            map.colCount(cellPos - (tablePos + 1)) +
            Math.max(1, Number(cellNode.attrs.colspan) || 1) -
            1;
          if (column < 0 || column >= grid.length) return false;
          if (column === grid.length - 1 && !lastColumnResizable) return false;

          const available = availableWidth(table);
          if (!(available > 0)) return false;

          const state: DragState = {
            table,
            columns,
            grid: [...grid],
            startGrid: [...grid],
            startColumnStyles: columns.map((column) => column.getAttribute('style') ?? ''),
            startTableStyle: table.getAttribute('style') ?? '',
            column,
            startX: event.clientX,
            available,
            tablePos,
            move: () => undefined,
            finish: () => undefined,
          };

          state.move = (moveEvent: MouseEvent) => {
            // Si se perdió el mouseup (cambio de ventana), cierra al soltar.
            if (moveEvent.buttons === 0) {
              state.finish();
              return;
            }

            const delta = moveEvent.clientX - state.startX;
            const next = [...state.startGrid];
            const start = state.startGrid[state.column] ?? 0;

            if (state.column < next.length - 1) {
              const neighbour = state.startGrid[state.column + 1] ?? 0;
              const pair = start + neighbour;
              const minimum = Math.max(1, Math.min(cellMinWidth, pair / 2));
              const value = Math.min(Math.max(start + delta, minimum), pair - minimum);
              next[state.column] = value;
              next[state.column + 1] = pair - value;
            } else {
              const maximum = Math.max(
                cellMinWidth,
                start + (state.available - totalWidth(state.startGrid)),
              );
              next[state.column] = Math.min(Math.max(start + delta, cellMinWidth), maximum);
            }

            paint(state, next);
            moveEvent.preventDefault();
          };

          state.finish = () => {
            stop(state);
            const changed = state.grid.some(
              (width, index) => Math.abs(width - (state.startGrid[index] ?? width)) > 0.5,
            );
            if (changed) {
              commitWidths(view, state);
              return;
            }
            // Un clic sin cambio no debe dejar el DOM en píxeles.
            state.columns.forEach((column, index) => {
              const style = state.startColumnStyles[index] ?? '';
              if (style) column.setAttribute('style', style);
              else column.removeAttribute('style');
            });
            if (state.startTableStyle) state.table.setAttribute('style', state.startTableStyle);
            else state.table.removeAttribute('style');
          };

          active = state;
          window.addEventListener('mousemove', state.move);
          window.addEventListener('mouseup', state.finish);
          event.preventDefault();
          return true;
        },

        mousemove() {
          // Durante nuestro arrastre, silencia el hover/resize nativo.
          return active !== null;
        },
      },
    },

    view() {
      return {
        destroy() {
          if (active) {
            stop(active);
            active = null;
          }
        },
      };
    },
  });
}

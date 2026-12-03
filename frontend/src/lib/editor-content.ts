import type { Editor } from '@tiptap/vue-3';
import type { JSONContent } from '@sirpefoffice/shared';

/**
 * Lectura del contenido del editor y detección de cuerpos vacíos.
 *
 * El envoltorio de Vue 3 de TipTap difiere la invalidación reactiva del
 * estado del editor dos `requestAnimationFrame` (`useDebouncedRef`). Por eso un
 * `computed` sobre `editor.getJSON()` puede devolver el documento anterior al
 * último `setContent`. Para serializar (guardar, exportar, persistir el
 * borrador) hay que leer el estado real del editor directamente.
 */

/** Documento vacío usado cuando el editor todavía no existe. */
export const EMPTY_EDITOR_DOC: JSONContent = { type: 'doc', content: [] };

/**
 * Devuelve el contenido **actual** del editor.
 *
 * `getJSON()` lee el estado real de ProseMirror, así que siempre refleja la
 * última transacción aplicada, sin depender del debounce reactivo.
 */
export function readEditorContent(editor: Editor | null | undefined): JSONContent {
  if (!editor || editor.isDestroyed) return EMPTY_EDITOR_DOC;
  return editor.getJSON() as JSONContent;
}

export interface SetEditorContentOptions {
  /**
   * Emite la actualización del editor (y por tanto `onUpdate`) al reemplazar
   * el documento. Por defecto se silencia para que una carga no marque el
   * documento como modificado ni dispare el autoguardado.
   */
  emitUpdate?: boolean;
}

/**
 * Reemplaza el documento del editor **sin añadir la transacción al historial**.
 *
 * `editor.commands.setContent` entra en la pila de undo: al cargar un documento
 * (o hidratar un borrador) el usuario podía deshacer hasta el documento vacío
 * inicial y el autoguardado lo persistía en blanco. Esta transacción marca
 * `addToHistory: false` y, salvo que se pida `emitUpdate`, `preventUpdate`.
 *
 * Si el contenido no se puede convertir al esquema (o la transacción falla),
 * cae al `setContent` de TipTap para no dejar el editor sin cargar.
 */
export function setEditorContentWithoutHistory(
  editor: Editor | null | undefined,
  content: JSONContent | null | undefined,
  options: SetEditorContentOptions = {},
): void {
  if (!editor || editor.isDestroyed) return;

  const emitUpdate = options.emitUpdate ?? false;
  const safeContent = content ?? EMPTY_EDITOR_DOC;

  try {
    const doc = editor.schema.nodeFromJSON(safeContent);
    const { state } = editor;
    const transaction = state.tr.replaceWith(0, state.doc.content.size, doc.content);
    transaction.setMeta('addToHistory', false);
    if (!emitUpdate) transaction.setMeta('preventUpdate', true);
    editor.view.dispatch(transaction);
  } catch {
    // Contenido inválido o editor en un estado transitorio: que TipTap lo
    // intente con su propia validación y mensajes.
    editor.commands.setContent(safeContent, { emitUpdate });
  }
}

/**
 * Indica si un documento no tiene contenido aprovechable.
 *
 * Se considera en blanco cuando no hay texto con contenido ni nodos que
 * aportan información por sí mismos (imágenes, tablas, separadores). Un
 * párrafo vacío o un texto solo con espacios no cuentan.
 */
export function isBlankContent(content: JSONContent | null | undefined): boolean {
  if (!content) return true;

  /** Busca en profundidad un nodo que aporte contenido. */
  function hasContent(node: JSONContent): boolean {
    if (node.type === 'text') return (node.text ?? '').trim().length > 0;
    // Nodos que aportan contenido aunque no tengan texto.
    if (node.type === 'image' || node.type === 'table' || node.type === 'horizontalRule') {
      return true;
    }
    return (node.content ?? []).some((child) => hasContent(child));
  }

  return !(content.content ?? []).some((child) => hasContent(child));
}

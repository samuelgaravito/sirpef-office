/**
 * Geometría física de una hoja.
 *
 * El alto de página se calcula a partir de los tokens del diseño (cm) y los
 * márgenes internos se miden en el DOM: la cabecera y el pie pueden crecer
 * al cambiar su alto, el membrete o el logotipo.
 */
export interface PageGeometry {
  pageHeightPx: number;
  topInsetPx: number;
  bottomInsetPx: number;
  /** Alto disponible para el cuerpo del documento. */
  capacityPx: number;
}

/** 1 cm CSS son 96/2.54 píxeles, independientemente del zoom del navegador. */
export function cmToPx(cm: number): number {
  return (cm * 96) / 2.54;
}

/** Franja que el PDF reserva al pie para la línea de firma (5 mm). */
const SIGNATURE_STRIP_PX = (5 * 96) / 2.54;

/**
 * Mide las zonas de cabecera y pie de una hoja ya renderizada.
 *
 * `sheet` puede ser la hoja continua o la primera tarjeta de página; en ambos
 * casos debe contener `.doc-page-top` y `.doc-page-bottom`.
 */
export function measurePageGeometry(
  sheet: HTMLElement | null,
  pageHeightPx: number,
): PageGeometry {
  const top = sheet?.querySelector<HTMLElement>('.doc-page-top') ?? null;
  const bottom = sheet?.querySelector<HTMLElement>('.doc-page-bottom') ?? null;
  const body = sheet?.querySelector<HTMLElement>('.doc-page-body') ?? null;

  const topInsetPx = top ? top.getBoundingClientRect().height : 0;
  const bottomInsetPx = bottom ? bottom.getBoundingClientRect().height : 0;
  const safePageHeight = Math.max(1, pageHeightPx);

  // Fórmula de respaldo: útil en la hoja continua o si la plantilla cambia y
  // todavía no existe la fila `1fr`.
  const formulaCapacity = Math.max(
    48,
    safePageHeight - topInsetPx - bottomInsetPx - SIGNATURE_STRIP_PX,
  );

  // Igual que `measurePage` en el servidor: se fija la hoja al alto físico
  // para que la fila `1fr` descuente de verdad cabecera, pie, márgenes y la
  // franja de firma. Sin esto la capacidad era una estimación y el editor
  // cortaba unas líneas antes o después que el PDF.
  let capacityPx = formulaCapacity;
  if (sheet && body) {
    const previousHeight = sheet.style.height;
    const previousMinHeight = sheet.style.minHeight;
    sheet.style.height = `${safePageHeight}px`;
    sheet.style.minHeight = '';
    const measured = body.getBoundingClientRect().height;
    sheet.style.height = previousHeight;
    sheet.style.minHeight = previousMinHeight;
    if (measured > 0) capacityPx = Math.max(48, measured);
  }

  return {
    pageHeightPx: safePageHeight,
    topInsetPx,
    bottomInsetPx,
    capacityPx,
  };
}

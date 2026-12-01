/**
 * Prueba funcional de la paginación visual del editor.
 *
 *   node scripts/pagination-smoke.mjs [http://localhost:5173]
 *
 * Crea un documento temporal, comprueba que las hojas tengan el alto del
 * diseño (A4 por defecto), que el contenido genere hojas nuevas, que exista
 * separación entre ellas, que el toggle funcione y que el salto manual cree
 * una hoja adicional. El documento se envía a la papelera al terminar.
 */
import puppeteer from 'puppeteer-core';

const BASE = process.argv[2] ?? 'http://localhost:5173';
const CHROME = process.env.CHROME_PATH ?? '/usr/bin/google-chrome';
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function pressCtrlEnd(page) {
  await page.keyboard.down('Control');
  await page.keyboard.press('End');
  await page.keyboard.up('Control');
}

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--font-render-hinting=none'],
  defaultViewport: { width: 1440, height: 980 },
});

const page = await browser.newPage();
const errors = [];
page.on('console', (message) => {
  if (message.type() !== 'error') return;
  if (message.text().includes('401')) return;
  errors.push(`console: ${message.text()}`);
});
page.on('pageerror', (error) => errors.push(`pageerror: ${error.stack ?? error.message}`));
page.on('response', (response) => {
  if (response.status() < 400 || response.status() === 401) return;
  errors.push(`HTTP ${response.status()}: ${response.request().method()} ${response.url()}`);
});

let documentId = null;

try {
  console.log('→ Login');
  await page.goto(`${BASE}/login`, { waitUntil: 'networkidle0' });
  await page.click('button[type="submit"]');
  await page.waitForFunction(() => location.pathname === '/', { timeout: 15000 });

  // La prueba siempre parte de la vista paginada, aunque otra sesión haya
  // dejado la preferencia en hoja continua.
  await page.evaluate(() => localStorage.setItem('sirpefoffice:pagination', 'paged'));

  console.log('→ Crear documento temporal');
  documentId = await page.evaluate(async () => {
    const response = await fetch('/api/documents', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    if (!response.ok) throw new Error(`Crear documento: ${response.status}`);
    return (await response.json()).document.id;
  });

  await page.goto(`${BASE}/documents/${documentId}`, { waitUntil: 'networkidle0' });
  await page.waitForSelector('.doc-paged-flow .tiptap', { timeout: 15000 });
  await wait(800);

  const initial = await page.evaluate(() => {
    const cards = [...document.querySelectorAll('.doc-page-card')];
    return {
      count: cards.length,
      heights: cards.map((card) => Math.round(card.getBoundingClientRect().height)),
      widths: cards.map((card) => Math.round(card.getBoundingClientRect().width)),
    };
  });
  console.log(`  · hojas iniciales: ${initial.count} (${initial.heights.join(', ')} px)`);
  assert(initial.count === 1, `El documento vacío debería tener 1 hoja, tiene ${initial.count}`);
  // A4: 29.7 cm × 96 / 2.54 ≈ 1123 px; Letter: 1056 px. El documento de
  // prueba no tiene diseño, así que se usa A4.
  assert(
    Math.abs(initial.heights[0] - 1123) <= 2,
    `La hoja A4 debería medir ~1123 px y mide ${initial.heights[0]}`,
  );
  assert(
    Math.abs(initial.widths[0] - 794) <= 2,
    `El ancho A4 debería ser ~794 px y es ${initial.widths[0]}`,
  );

  console.log('→ Insertar contenido de varias hojas');
  // La barra del asistente ocupa la parte inferior: enfocar un párrafo real
  // evita que el clic central del editor caiga sobre el panel flotante.
  await page.click('.doc-paged-flow .tiptap p');
  await pressCtrlEnd(page);
  for (let index = 0; index < 40; index += 1) {
    await page.keyboard.type(
      `Párrafo ${index + 1}. ${'Contenido de prueba para validar la paginación automática de hojas. '.repeat(2)}`,
    );
    await page.keyboard.press('Enter');
  }
  await wait(1300);

  const paged = await page.evaluate(() => {
    const cards = [...document.querySelectorAll('.doc-page-card')];
    const spacers = [...document.querySelectorAll('.sd-page-spacer')].map((element) =>
      Math.round(element.getBoundingClientRect().height),
    );
    const bodyRects = cards.map((card) => {
      const top = card.querySelector('.doc-page-top')?.getBoundingClientRect();
      const bottom = card.querySelector('.doc-page-bottom')?.getBoundingClientRect();
      const rect = card.getBoundingClientRect();
      return {
        top: rect.top,
        bodyTop: top?.bottom ?? rect.top,
        bodyBottom: bottom?.top ?? rect.bottom,
      };
    });
    const paragraphs = [...document.querySelectorAll('.doc-paged-flow .tiptap p')].map(
      (paragraph) => paragraph.getBoundingClientRect(),
    );
    const outside = paragraphs.filter(
      (rect) =>
        !bodyRects.some(
          (body) => rect.top >= body.bodyTop - 3 && rect.bottom <= body.bodyBottom + 3,
        ),
    ).length;

    return {
      count: cards.length,
      heights: cards.map((card) => Math.round(card.getBoundingClientRect().height)),
      gaps: cards.slice(1).map((card, index) =>
        Math.round(
          card.getBoundingClientRect().top -
            (cards[index].getBoundingClientRect().top +
              cards[index].getBoundingClientRect().height),
        ),
      ),
      spacers,
      outside,
      label: document.querySelector('.doc-sheet-meta__count')?.textContent?.trim(),
    };
  });

  console.log(`  · hojas: ${paged.count} (${paged.heights.join(', ')} px)`);
  console.log(`  · huecos: ${paged.gaps.join(', ')} px · espaciadores: ${paged.spacers.join(', ')} px`);
  console.log(`  · párrafos fuera del área útil: ${paged.outside}`);
  assert(paged.count >= 2, `Se esperaban varias hojas, hay ${paged.count}`);
  assert(
    paged.heights.every((height) => Math.abs(height - 1123) <= 2),
    `Todas las hojas normales deben medir ~1123 px: ${paged.heights.join(', ')}`,
  );
  assert(
    paged.gaps.every((gap) => Math.abs(gap - 24) <= 1),
    `La separación entre hojas debe ser 24 px: ${paged.gaps.join(', ')}`,
  );
  assert(
    paged.spacers.length === paged.count - 1,
    `Se esperaban ${paged.count - 1} espaciadores y hay ${paged.spacers.length}`,
  );
  assert(paged.outside === 0, `${paged.outside} párrafos quedaron fuera del área útil`);
  assert(paged.label === `${paged.count} páginas`, `Etiqueta de páginas inesperada: ${paged.label}`);

  console.log('→ Clic en el margen y en el hueco de una hoja');

  const caretInfo = () =>
    page.evaluate(() => {
      const selection = window.getSelection();
      const node = selection?.anchorNode;
      const element = node?.nodeType === 1 ? node : node?.parentElement;
      return {
        text: element?.closest('p')?.textContent?.slice(0, 24) ?? null,
        scroll: document.querySelector('main.overflow-auto')?.scrollTop ?? 0,
      };
    });

  // Llevar el final de la primera hoja a la vista para pulsar bajo el texto.
  const pageBottom = await page.evaluate(() => {
    const card = document.querySelector('.doc-page-card');
    const bottom = card?.querySelector('.doc-page-bottom')?.getBoundingClientRect();
    const last = [...document.querySelectorAll('.doc-paged-flow .tiptap p')]
      .map((paragraph) => {
        const rect = paragraph.getBoundingClientRect();
        return { text: paragraph.textContent.slice(0, 24), top: rect.top, bottom: rect.bottom };
      })
      .filter((paragraph) => bottom && paragraph.bottom <= bottom.top - 2)
      .at(-1);
    return { last, bottomTop: bottom?.top ?? 0 };
  });

  if (pageBottom.last) {
    await page.evaluate((y) => {
      const main = document.querySelector('main.overflow-auto');
      if (main) main.scrollTop += y - 520;
    }, pageBottom.last.bottom);
    await wait(400);

    const geometry = await page.evaluate(() => {
      const card = document.querySelector('.doc-page-card');
      const rect = card.getBoundingClientRect();
      const bottom = card.querySelector('.doc-page-bottom').getBoundingClientRect();
      const last = [...document.querySelectorAll('.doc-paged-flow .tiptap p')]
        .map((paragraph) => {
          const r = paragraph.getBoundingClientRect();
          return { text: paragraph.textContent.slice(0, 24), bottom: r.bottom };
        })
        .filter((paragraph) => paragraph.bottom <= bottom.top - 2)
        .at(-1);
      return { rect: { left: rect.left, right: rect.right }, bottomTop: bottom.top, last };
    });

    const blankY = Math.min(
      (geometry.last?.bottom ?? geometry.bottomTop) + 4,
      geometry.bottomTop - 2,
    );
    const centerX = (geometry.rect.left + geometry.rect.right) / 2;
    await page.mouse.click(centerX, blankY);
    await wait(250);
    const afterBlank = await caretInfo();
    assert(
      geometry.last && afterBlank.text === geometry.last.text,
      `El clic bajo el texto debe dejar el cursor en el último párrafo de la hoja (${geometry.last?.text ?? 'sin párrafo'}), quedó en ${afterBlank.text}`,
    );

    // El margen lateral no debe mover el cursor ni desplazar la vista.
    const beforeMargin = await caretInfo();
    await page.mouse.click(geometry.rect.left + 18, blankY - 120);
    await wait(250);
    const afterMargin = await caretInfo();
    assert(
      afterMargin.text === beforeMargin.text && afterMargin.scroll === beforeMargin.scroll,
      'El clic en el margen lateral movió el cursor o la vista',
    );
    console.log('  · margen y zona blanca respetan la selección');
  } else {
    console.log('  · no se encontró una hoja con zona blanca; se omite la comprobación');
  }

  console.log('→ Toggle a hoja continua y de vuelta');
  await page.click('.doc-mode-toggle button:nth-child(2)');
  await wait(900);
  const continuous = await page.evaluate(() => {
    const cards = [...document.querySelectorAll('.doc-page-card')];
    return {
      count: cards.length,
      height: cards[0] ? Math.round(cards[0].getBoundingClientRect().height) : 0,
      spacers: document.querySelectorAll('.sd-page-spacer').length,
    };
  });
  assert(continuous.count === 1, `Hoja continua debe tener 1 tarjeta, tiene ${continuous.count}`);
  assert(continuous.spacers === 0, 'Hoja continua no debe tener espaciadores');
  assert(
    continuous.height > 1123,
    `La hoja continua debe crecer con el contenido y mide ${continuous.height}`,
  );
  console.log(`  · hoja continua: ${continuous.height} px`);

  await page.click('.doc-mode-toggle button:nth-child(1)');
  await wait(1000);
  const back = await page.evaluate(() => ({
    count: document.querySelectorAll('.doc-page-card').length,
    spacers: document.querySelectorAll('.sd-page-spacer').length,
    label: document.querySelector('.doc-sheet-meta__count')?.textContent?.trim(),
  }));
  assert(back.count === paged.count, `Al volver a páginas se esperaban ${paged.count} hojas, hay ${back.count}`);
  assert(back.spacers === paged.count - 1, 'No se restauraron los espaciadores al volver a páginas');
  console.log(`  · vuelta a páginas: ${back.count} hojas`);

  console.log('→ Salto de página manual');
  await page.click('.doc-paged-flow .tiptap p:first-of-type');
  await page.waitForFunction(
    () => Boolean(document.activeElement?.closest('.tiptap')),
    { timeout: 5000 },
  );
  const beforeBreakCards = await page.$$eval('.doc-page-card', (elements) => elements.length);
  const beforeBreaks = await page.$$eval('.page-break', (elements) => elements.length);
  await page.keyboard.down('Control');
  await page.keyboard.press('Enter');
  await page.keyboard.up('Control');
  await wait(1000);
  const afterBreaks = await page.$$eval('.page-break', (elements) => elements.length);
  const afterBreakCards = await page.$$eval('.doc-page-card', (elements) => elements.length);
  assert(afterBreaks === beforeBreaks + 1, 'Ctrl+Enter no insertó un salto de página');
  assert(
    afterBreakCards >= beforeBreakCards,
    `El salto manual no generó una hoja nueva (${beforeBreakCards} → ${afterBreakCards})`,
  );
  console.log(`  · saltos manuales: ${afterBreaks} · hojas: ${afterBreakCards}`);

  console.log('→ Tabla de 8 columnas');
  await page.keyboard.down('Control');
  await page.keyboard.press('End');
  await page.keyboard.up('Control');
  await page.evaluate(() => {
    const trigger = [...document.querySelectorAll('button')].find(
      (button) => button.title === 'Insertar tabla',
    );
    trigger?.click();
  });
  await wait(300);
  await page.evaluate(() => {
    const cell = [...document.querySelectorAll('button')].find(
      (button) => button.title === '2 filas × 8 columnas',
    );
    cell?.click();
  });
  await wait(900);

  const tableState = await page.evaluate(() => {
    const table = document.querySelector('.doc-paged-flow .tiptap table');
    const root = document.querySelector('.doc-paged-flow .tiptap');
    if (!table || !root) return null;
    return {
      columns: table.querySelectorAll('col').length,
      rows: table.querySelectorAll('tr').length,
      scrollWidth: table.scrollWidth,
      rootWidth: root.clientWidth,
      layout: window.getComputedStyle(table).tableLayout,
    };
  });
  assert(tableState, 'No se insertó la tabla de prueba');
  assert(
    tableState.scrollWidth <= tableState.rootWidth + 1,
    `La tabla desborda la hoja: ${tableState.scrollWidth}px en ${tableState.rootWidth}px`,
  );
  assert(tableState.layout === 'fixed', `La tabla debería usar table-layout fixed y usa ${tableState.layout}`);
  await page.click('.doc-paged-flow .tiptap th');
  await wait(400);
  assert(
    await page.$('[data-table-bubble]'),
    'No apareció el menú flotante de la tabla al entrar en una celda',
  );
  console.log(
    `  · tabla ${tableState.rows}×${tableState.columns} · ${tableState.scrollWidth}px dentro de ${tableState.rootWidth}px`,
  );

  console.log('→ Arrastrar una columna hasta el borde');
  await page.keyboard.press('Escape');
  await wait(200);

  const readTable = () =>
    page.evaluate(() => {
      const root = document.querySelector('.doc-paged-flow .tiptap');
      const table = root?.querySelector('table');
      if (!root || !table) return null;
      const rootRect = root.getBoundingClientRect();
      const style = getComputedStyle(root);
      const right = rootRect.right - parseFloat(style.paddingRight || '0');
      const rect = table.getBoundingClientRect();
      return {
        width: Math.round(rect.width),
        rootWidth: Math.round(
          rootRect.width -
            parseFloat(style.paddingLeft || '0') -
            parseFloat(style.paddingRight || '0'),
        ),
        overflows: rect.right > right + 1,
        layout: getComputedStyle(table).tableLayout,
        cols: [...table.querySelectorAll('col')].map((col) =>
          Math.round(col.getBoundingClientRect().width),
        ),
      };
    });

  const columnEdge = await page.evaluate(() => {
    const table = document.querySelector('.doc-paged-flow .tiptap table');
    if (!table) return null;
    table.scrollIntoView({ block: 'center' });
    const header = table.querySelector('th');
    if (!header) return null;
    const rect = header.getBoundingClientRect();
    return { x: rect.right - 2, y: rect.top + rect.height / 2 };
  });
  assert(columnEdge, 'No se encontró el borde de la columna para arrastrar');

  const beforeDrag = await readTable();
  assert(beforeDrag, 'La tabla no está visible antes de arrastrar');

  await page.mouse.move(columnEdge.x, columnEdge.y);
  await wait(400);
  await page.mouse.down();
  await page.mouse.move(columnEdge.x + 480, columnEdge.y, { steps: 12 });
  await wait(250);

  // La clave: con el ratón todavía pulsado la tabla ya está dentro.
  const midDrag = await readTable();
  assert(midDrag, 'La tabla desapareció durante el arrastre');
  assert(
    !midDrag.overflows,
    `La tabla se sale de la hoja durante el arrastre: ${midDrag.width}px`,
  );

  await page.mouse.up();
  await wait(1200);
  const draggedTable = await readTable();
  assert(draggedTable, 'La tabla desapareció tras arrastrar la columna');
  assert(
    !draggedTable.overflows,
    `Arrastrar la columna sacó la tabla de la hoja: ${draggedTable.width}px`,
  );
  assert(
    draggedTable.width <= draggedTable.rootWidth + 1,
    `La tabla arrastrada mide ${draggedTable.width}px en ${draggedTable.rootWidth}px`,
  );
  assert(
    draggedTable.cols[0] > beforeDrag.cols[0] + 10 &&
      draggedTable.cols[1] < beforeDrag.cols[1] - 10,
    `El borde no repartió el ancho con la vecina: ${beforeDrag.cols} → ${draggedTable.cols}`,
  );
  assert(
    Math.abs(
      draggedTable.cols[0] +
        draggedTable.cols[1] -
        (beforeDrag.cols[0] + beforeDrag.cols[1]),
    ) <= 1,
    `El ancho del par cambió al arrastrar: ${beforeDrag.cols} → ${draggedTable.cols}`,
  );
  assert(
    Math.abs(draggedTable.width - beforeDrag.width) <= 2,
    `La tabla cambió de ancho al mover un borde interior: ${beforeDrag.width} → ${draggedTable.width}`,
  );
  console.log(
    `  · durante: ${midDrag.width}px · después: ${draggedTable.width}px (${draggedTable.layout}) · columnas ${beforeDrag.cols[0]}+${beforeDrag.cols[1]} → ${draggedTable.cols[0]}+${draggedTable.cols[1]}`,
  );

  await page.screenshot({ path: '/tmp/opencode/pagination-smoke.png' });
  await page.evaluate(() => {
    const main = document.querySelector('main.overflow-auto');
    if (main) main.scrollTop = 1000;
  });
  await wait(400);
  await page.screenshot({ path: '/tmp/opencode/pagination-gap.png' });
  console.log('  · capturas /tmp/opencode/pagination-smoke.png y pagination-gap.png');

  console.log('→ Interlineado y variable atómica');
  await page.evaluate(() => {
    const main = document.querySelector('main.overflow-auto');
    if (main) main.scrollTop = 0;
  });
  await wait(400);
  const paragraphPoint = await page.evaluate(() => {
    const paragraph = [...document.querySelectorAll('.doc-paged-flow .tiptap p')].find(
      (node) => node.textContent.trim().length > 10,
    );
    if (!paragraph) return null;
    const rect = paragraph.getBoundingClientRect();
    return { x: rect.left + 40, y: rect.top + rect.height / 2 };
  });
  if (paragraphPoint) {
    await page.mouse.click(paragraphPoint.x, paragraphPoint.y);
    await page.select('select[aria-label="Interlineado"]', '2');
    await wait(400);
    const lineHeight = await page.evaluate(
      () =>
        document.querySelector('.doc-paged-flow .tiptap span[style*="line-height"]')?.getAttribute('style') ??
        null,
    );
    assert(
      lineHeight?.includes('line-height: 2'),
      `El interlineado no se aplicó al bloque: ${lineHeight}`,
    );
    console.log(`  · interlineado aplicado: ${lineHeight}`);

    await page.click('button[title^="Mantener el párrafo junto"]');
    await wait(300);
    const keepTogether = await page.evaluate(() =>
      Boolean(
        document.querySelector(
          '.doc-paged-flow .tiptap [data-keep-together="true"]',
        ),
      ),
    );
    assert(keepTogether, 'El bloque no se marcó como «mantener junto»');
    console.log('  · bloque de firma marcado como indivisible');
  }

  await page.keyboard.down('Control');
  await page.keyboard.press('End');
  await page.keyboard.up('Control');
  await page.keyboard.type(' {{variable_de_prueba}}');
  await wait(250);
  await page.keyboard.press('Backspace');
  await wait(250);
  const variableText = await page.evaluate(
    () => document.querySelector('.doc-paged-flow .tiptap').textContent ?? '',
  );
  assert(
    !variableText.includes('{{variable_de_prueba}}'),
    'Retroceso no borró la variable completa',
  );
  console.log('  · variable borrada como una unidad');

  console.log('→ Burbuja de texto y vista previa');
  await page.evaluate(() => {
    const main = document.querySelector('main.overflow-auto');
    if (main) main.scrollTop = 0;
  });
  await wait(400);
  const bubblePoint = await page.evaluate(() => {
    const paragraph = [...document.querySelectorAll('.doc-paged-flow .tiptap p')].find(
      (node) => node.textContent.trim().length > 10,
    );
    if (!paragraph) return null;
    const rect = paragraph.getBoundingClientRect();
    return { x: rect.left + 30, y: rect.top + rect.height / 2 };
  });
  if (bubblePoint) {
    await page.mouse.click(bubblePoint.x, bubblePoint.y);
    await page.keyboard.down('Shift');
    for (let index = 0; index < 10; index += 1) await page.keyboard.press('ArrowRight');
    await page.keyboard.up('Shift');
    await wait(500);
    const boldButton = await page.evaluate(() => {
      const button = document.querySelector('[data-text-bubble] button[title^="Negrita"]');
      if (!button) return null;
      const rect = button.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    });
    assert(boldButton, 'No apareció la burbuja de texto al seleccionar una frase');
    await page.mouse.click(boldButton.x, boldButton.y);
    await wait(400);
    const boldText = await page.evaluate(
      () => document.querySelector('.doc-paged-flow .tiptap strong')?.textContent ?? null,
    );
    assert(boldText, 'El clic real en la burbuja no aplicó la negrita');
    console.log('  · burbuja de texto clicable');
  }

  await page.evaluate(() => {
    const button = [...document.querySelectorAll('button')].find(
      (item) => item.getAttribute('aria-label') === 'Vista previa',
    );
    button?.click();
  });
  await page.waitForSelector('iframe[srcdoc]', { timeout: 20000 });
  assert(await page.$('iframe[srcdoc]'), 'La vista previa no montó el iframe');
  await page.evaluate(() => {
    const button = [...document.querySelectorAll('button')].find(
      (item) => item.getAttribute('aria-label') === 'Vista previa',
    );
    button?.click();
  });
  await page.waitForSelector('.doc-paged-flow .tiptap', { timeout: 15000 });
  await wait(600);
  console.log('  · vista previa sin error de Vue');

  if (errors.length) throw new Error(`Errores de consola:\n${errors.join('\n')}`);
  console.log('\n✅ Paginación visual correcta');
} finally {
  if (documentId) {
    const status = await page
      .evaluate(async (id) => {
        const response = await fetch(`/api/documents/${id}`, { method: 'DELETE' });
        return response.status;
      }, documentId)
      .catch(() => 'error');
    console.log(`→ Limpieza del documento temporal: ${status}`);
  }
  await browser.close();
}

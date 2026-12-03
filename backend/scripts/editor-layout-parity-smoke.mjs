/**
 * Paridad real editor ↔ vista previa.
 *
 *   node scripts/editor-layout-parity-smoke.mjs [http://localhost:5173]
 *
 * Necesita la web de desarrollo levantada, la API y Chrome. Crea un diseño con
 * un pie alto (52 mm), un documento y contenido de varias hojas; comprueba que
 * el editor aplica el layout del servidor (mismas hojas, top, alto y mismo
 * primer bloque por hoja) y que coincide con el HTML de la vista previa.
 */
import puppeteer from 'puppeteer-core';

const BASE = process.argv[2] ?? 'http://localhost:5173';
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function assert(condition, message) {
  if (!condition) throw new Error(`✖ ${message}`);
  console.log(`✔ ${message}`);
}

const browser = await puppeteer.launch({
  executablePath: process.env.CHROME_PATH ?? '/usr/bin/google-chrome',
  headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
  defaultViewport: { width: 1440, height: 980 },
});

const page = await browser.newPage();
let documentId = null;
let designId = null;

try {
  console.log('→ Login y preparación');
  await page.goto(`${BASE}/login`, { waitUntil: 'networkidle0' });
  await page.click('button[type="submit"]');
  await page.waitForFunction(() => location.pathname === '/', { timeout: 15000 });

  const setup = await page.evaluate(async () => {
    const designs = await (await fetch('/api/designs')).json();
    const base = designs.items?.[0];
    if (!base) throw new Error('No hay diseños para el fixture');

    const tokens = structuredClone(base.tokens);
    tokens.pageFormat = 'A4';
    tokens.orientation = 'portrait';
    tokens.fontFamily = 'Arial, Helvetica, sans-serif';
    tokens.fontSize = 11;
    tokens.lineHeight = 1.5;
    tokens.margins = {
      top: 2.5,
      right: 2.5,
      bottom: 2.5,
      left: 2.5,
      header: 1.25,
      footer: 1.25,
    };
    tokens.header = {
      ...tokens.header,
      enabled: true,
      widthPercent: 100,
      heightMm: 18,
      images: [],
      content: {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Cabecera de paridad' }] }],
      },
    };
    tokens.footer = {
      ...tokens.footer,
      enabled: true,
      widthPercent: 100,
      heightMm: 52,
      images: [],
      content: 'Página {page} de {total}',
      showPageNumber: true,
      showTotal: true,
    };

    const designResponse = await fetch('/api/designs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: `Paridad real ${Date.now()}`, description: '', tokens }),
    });
    const design = (await designResponse.json()).design;
    const documentResponse = await fetch('/api/documents', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ designId: design.id }),
    });
    const document = (await documentResponse.json()).document;
    return { documentId: document.id, designId: design.id };
  });

  documentId = setup.documentId;
  designId = setup.designId;

  let layout = null;
  page.on('response', async (response) => {
    if (!response.url().includes('/layout') || !response.ok()) return;
    try {
      const json = await response.json();
      if (json?.supported) layout = json;
    } catch {
      /* respuesta no JSON */
    }
  });

  console.log('→ Editor: escribir varias hojas');
  await page.goto(`${BASE}/documents/${documentId}`, { waitUntil: 'networkidle0' });
  await page.waitForSelector('.doc-paged-flow .tiptap', { timeout: 15000 });
  await wait(800);
  await page.click('.doc-paged-flow .tiptap p');
  for (let index = 0; index < 55; index += 1) {
    await page.keyboard.type(
      `Párrafo ${index + 1}. ${'Contenido de prueba para comparar el editor con la vista previa. '.repeat(2)}`,
    );
    await page.keyboard.press('Enter');
  }
  await wait(3500);

  const editor = await page.evaluate(() => {
    const cards = [...document.querySelectorAll('.doc-page-card')].map((card) => {
      const rect = card.getBoundingClientRect();
      const topInset = card.querySelector('.doc-page-top')?.getBoundingClientRect().height ?? 0;
      const bottomInset = card.querySelector('.doc-page-bottom')?.getBoundingClientRect().height ?? 0;
      return {
        top: Number.parseFloat(card.style.top || '0'),
        topViewport: rect.top,
        height: Number.parseFloat(card.style.height || '0'),
        topInset,
        bottomInset,
      };
    });
    const nodes = [...document.querySelectorAll('.doc-paged-flow .tiptap > *')].map((node) => {
      const rect = node.getBoundingClientRect();
      return { top: rect.top, text: (node.textContent ?? '').trim() };
    });
    return { cards, nodes };
  });

  const preview = await page.evaluate(async (id) => {
    const response = await fetch(`/api/documents/${id}/html?preview=1`);
    if (!response.ok) throw new Error(`Vista previa: ${response.status}`);
    const html = await response.text();
    const doc = new DOMParser().parseFromString(html, 'text/html');
    return [...doc.querySelectorAll('.doc-page')].map((section) => ({
      text: (section.querySelector('.doc-body')?.firstElementChild?.textContent ?? '').trim(),
    }));
  }, documentId);

  assert(layout, 'El editor recibió el layout del servidor');
  assert(
    layout.layout.pageBlocks.length === editor.cards.length,
    'El número de hojas del editor coincide con el servidor',
  );
  assert(
    layout.layout.pageBlocks.length === preview.length,
    'El número de hojas del editor coincide con la vista previa',
  );

  for (let index = 0; index < editor.cards.length; index += 1) {
    const card = editor.cards[index];
    const expectedTop = layout.layout.pageTopsPx[index] ?? 0;
    const expectedHeight = layout.layout.pageHeightsPx[index] ?? 0;
    assert(Math.abs(card.top - expectedTop) < 0.6, `La hoja ${index + 1} usa el top del servidor`);
    assert(
      Math.abs(card.height - expectedHeight) < 0.6,
      `La hoja ${index + 1} usa el alto del servidor`,
    );
    if (index === 0) {
      assert(
        Math.abs(card.topInset - (layout.layout.topInsetPx ?? 0)) < 1.5,
        'La cabecera del editor mide lo mismo que la del servidor',
      );
      assert(
        Math.abs(card.bottomInset - (layout.layout.bottomInsetPx ?? 0)) < 1.5,
        'El pie del editor mide lo mismo que el del servidor',
      );
    }
  }

  const editorPageStarts = editor.cards.map((card, index) => {
    const next = editor.cards[index + 1];
    const start = card.topViewport + card.topInset - 2;
    const end = next ? next.topViewport + next.topInset - 2 : Number.POSITIVE_INFINITY;
    const node = editor.nodes.find((item) => item.top >= start && item.top < end);
    return (node?.text ?? '').replace(/\s+/g, ' ');
  });

  for (let index = 0; index < Math.min(editorPageStarts.length, preview.length); index += 1) {
    const editorText = editorPageStarts[index].slice(0, 80);
    const previewText = preview[index].text.replace(/\s+/g, ' ').slice(0, 80);
    assert(
      editorText === previewText ||
        (editorText && previewText && (editorText.startsWith(previewText) || previewText.startsWith(editorText))),
      `La hoja ${index + 1} empieza con el mismo bloque que la vista previa`,
    );
  }

  console.log(`\n✔ Paridad editor/vista previa completa (${editor.cards.length} hojas)`);
} finally {
  if (documentId) {
    await page.evaluate(async (id) => {
      await fetch(`/api/documents/${id}`, { method: 'DELETE' }).catch(() => undefined);
    }, documentId);
  }
  if (designId) {
    await page.evaluate(async (id) => {
      await fetch(`/api/designs/${id}`, { method: 'DELETE' }).catch(() => undefined);
    }, designId);
  }
  await browser.close();
}

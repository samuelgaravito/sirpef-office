#!/usr/bin/env tsx
/**
 * Smoke del layout de paginación del servidor.
 *
 *   npm run smoke:layout
 *
 * Comprueba que `POST /api/documents/:id/layout` devuelve el reparto de hojas
 * medido en Chrome para el contenido del editor, con el mismo contrato que usa
 * el cliente (`supported`, `layout`, `contentHash`). Necesita PostgreSQL y
 * Chrome, pero no la API levantada: usa `buildApp` + `app.inject`.
 */
import { eq } from 'drizzle-orm';

import {
  DEFAULT_DESIGN_TOKENS,
  type DocumentPageLayout,
  type JSONContent,
} from '@sirpefoffice/shared';

import { buildApp } from '../src/app.js';
import { db, sql } from '../src/db/index.js';
import { designs, documents, templates, users } from '../src/db/schema.js';
import { closeBrowser } from '../src/lib/browser.js';
import { signAccessToken } from '../src/lib/jwt.js';

interface LayoutResponse {
  supported: boolean;
  layout: DocumentPageLayout;
  contentHash: string;
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`✖ ${message}`);
  console.log(`✔ ${message}`);
}

/** Cuerpo de varias hojas: párrafos suficientes para forzar varios cortes. */
function multiPageContent(): JSONContent {
  const content: JSONContent[] = [
    {
      type: 'heading',
      attrs: { level: 1 },
      content: [{ type: 'text', text: 'Documento de prueba de layout' }],
    },
  ];
  for (let index = 1; index <= 90; index += 1) {
    content.push({
      type: 'paragraph',
      content: [
        {
          type: 'text',
          text: `Párrafo ${index}: contenido de relleno para que el documento ocupe varias hojas y el paginador tenga que cortarlo.`,
        },
      ],
    });
  }
  return { type: 'doc', content };
}

/** Tabla más alta que una hoja: el paginador la parte por filas. */
function longTableContent(): JSONContent {
  const cell = (text: string, type = 'tableCell'): JSONContent => ({
    type,
    content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
  });
  const rows: JSONContent[] = [
    {
      type: 'tableRow',
      content: ['N', 'Nombre', 'Cargo'].map((text) => cell(text, 'tableHeader')),
    },
  ];
  for (let index = 1; index <= 45; index += 1) {
    rows.push({
      type: 'tableRow',
      content: [cell(String(index)), cell(`Empleado ${index}`), cell(`Cargo ${index}`)],
    });
  }
  return {
    type: 'doc',
    content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'Antes de la tabla' }] },
      { type: 'table', attrs: {}, content: rows },
    ],
  };
}

async function main(): Promise<void> {
  const stamp = Date.now();
  const [admin] = await db
    .insert(users)
    .values({
      email: `smoke-layout-${stamp}@example.test`,
      name: 'Admin de layout',
      role: 'admin',
      isActive: true,
    })
    .returning();
  if (!admin) throw new Error('No se pudo crear el usuario de prueba');

  const [design] = await db
    .insert(designs)
    .values({
      ownerId: admin.id,
      name: `Diseño layout ${stamp}`,
      description: 'Diseño temporal del smoke de layout',
      tokens: structuredClone(DEFAULT_DESIGN_TOKENS),
      isActive: true,
    })
    .returning();
  if (!design) throw new Error('No se pudo crear el diseño de prueba');

  const [template] = await db
    .insert(templates)
    .values({
      ownerId: admin.id,
      designId: design.id,
      name: `Plantilla layout ${stamp}`,
      description: 'Plantilla temporal del smoke de layout',
      docType: 'blank',
      schema: [],
      body: {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Plantilla' }] }],
      },
      isActive: true,
    })
    .returning();
  if (!template) throw new Error('No se pudo crear la plantilla de prueba');

  const [document] = await db
    .insert(documents)
    .values({
      ownerId: admin.id,
      templateId: template.id,
      designId: design.id,
      title: `Documento layout ${stamp}`,
      description: 'Documento temporal del smoke de layout',
      docType: 'blank',
      content: { type: 'doc', content: [{ type: 'paragraph' }] },
      data: {},
      version: 1,
    })
    .returning();
  if (!document) throw new Error('No se pudo crear el documento de prueba');

  const token = await signAccessToken({
    sub: admin.id,
    email: admin.email,
    name: admin.name,
    role: admin.role,
  });

  const app = await buildApp();
  try {
    const response = await app.inject({
      method: 'POST',
      url: `/api/documents/${document.id}/layout`,
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      payload: JSON.stringify({ content: multiPageContent() }),
    });

    assert(
      response.statusCode === 200,
      `El endpoint responde 200 (recibido ${response.statusCode}: ${response.body})`,
    );

    const body = response.json<LayoutResponse>();
    assert(body.supported === true, 'El layout es compatible (sin tablas partidas)');
    assert(
      body.layout.pageBlocks.length >= 2,
      `El contenido ocupa varias hojas (${body.layout.pageBlocks.length})`,
    );
    assert(
      body.layout.pageHeightsPx.length === body.layout.pageBlocks.length,
      'Hay una altura por página',
    );
    assert(
      body.layout.pageTopsPx.length === body.layout.pageBlocks.length,
      'Hay una posición por página',
    );

    const secondPage = body.layout.pageBlocks[1];
    assert(
      Array.isArray(secondPage) && secondPage.length > 0 && (secondPage[0] ?? 0) > 0,
      'La página 2 empieza con un bloque posterior al primero',
    );

    assert(
      /^[0-9a-f]{64}$/.test(body.contentHash),
      'El contentHash es un sha256 hexadecimal',
    );

    // Una tabla más alta que la hoja se parte por filas: el layout deja de
    // describir el contenido original y el cliente debe usar su motor local.
    const splitResponse = await app.inject({
      method: 'POST',
      url: `/api/documents/${document.id}/layout`,
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      payload: JSON.stringify({ content: longTableContent() }),
    });
    assert(
      splitResponse.statusCode === 200,
      `El endpoint responde 200 con una tabla larga (recibido ${splitResponse.statusCode}: ${splitResponse.body})`,
    );
    const splitBody = splitResponse.json<LayoutResponse>();
    assert(
      splitBody.supported === false,
      'Una tabla partida por filas marca el layout como no compatible',
    );
    assert(
      splitBody.layout.pageBlocks.length >= 2,
      'Aun sin soporte se devuelve el layout completo',
    );
  } finally {
    await app.close();
    await db.delete(documents).where(eq(documents.id, document.id));
    await db.delete(templates).where(eq(templates.id, template.id));
    await db.delete(designs).where(eq(designs.id, design.id));
    await db.delete(users).where(eq(users.id, admin.id));
    await closeBrowser();
    await sql.end({ timeout: 5 });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

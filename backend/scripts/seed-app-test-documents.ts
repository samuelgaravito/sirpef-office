/**
 * Documentos de prueba para la app Firma 0.3.2.
 *
 * Crea solicitudes pendientes de aprobación dirigidas al administrador para
 * probar en la bandeja móvil:
 *   1. Memorándum corto (una hoja).
 *   2. Oficio largo (varias hojas).
 *   3. Acta con tabla larga (la tabla se parte entre hojas).
 *   4. Documento corregido por el propio admin («Corregido por ti»).
 *   5. Documento corregido por el remitente («Cambios de otra persona»).
 *
 * Los dos últimos se corrigen después del envío para que la app tenga que
 * actualizar la vista y firmar la versión actual.
 *
 * Es idempotente: borra los documentos cuyo título empieza por «PRUEBA APP ·»
 * y que aún no estén sellados. No toca el resto de la bandeja.
 *
 * Uso: npx tsx scripts/seed-app-test-documents.ts  (con la API levantada)
 */
import { and, eq, inArray, isNull, like } from 'drizzle-orm';

import { db } from '../src/db/index.js';
import {
  activities,
  documentMessageRecipients,
  documentMessages,
  documentShares,
  documentVersions,
  documents,
  templates,
  users,
} from '../src/db/schema.js';
import { signAccessToken } from '../src/lib/jwt.js';
import { saveVersion } from '../src/lib/versions.js';
import { publishDocumentEvent } from '../src/modules/realtime/events.js';

const API = process.env.SD_API ?? 'http://localhost:3101/api';
const TITLE_PREFIX = 'PRUEBA APP ·';
const ADMIN_EMAIL = 'admin@sirpefoffice.local';
const MEMBER_EMAIL = 'demo.miembro@sirpefoffice.local';

type JsonNode = Record<string, unknown>;
type TemplateRow = typeof templates.$inferSelect;

interface ApiResult<T = unknown> {
  status: number;
  body: T;
}

async function call<T = unknown>(
  path: string,
  token: string,
  method = 'GET',
  body?: unknown,
): Promise<ApiResult<T>> {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    /* respuesta de texto */
  }
  return { status: response.status, body: parsed as T };
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`✖ ${message}`);
  console.log(`✔ ${message}`);
}

function tokenFor(user: typeof users.$inferSelect): Promise<string> {
  return signAccessToken({
    sub: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
  });
}

/* ───────────────────────── Contenido TipTap ───────────────────────── */

function text(value: string): JsonNode {
  return { type: 'text', text: value };
}

function paragraph(value = ''): JsonNode {
  return { type: 'paragraph', content: value ? [text(value)] : [] };
}

function heading(value: string, level = 1): JsonNode {
  return { type: 'heading', attrs: { level }, content: [text(value)] };
}

function cell(value: string, header: boolean): JsonNode {
  return {
    type: header ? 'tableHeader' : 'tableCell',
    attrs: { colwidth: null },
    content: [paragraph(value)],
  };
}

function table(headers: string[], rows: string[][]): JsonNode {
  return {
    type: 'table',
    attrs: {},
    content: [
      { type: 'tableRow', content: headers.map((value) => cell(value, true)) },
      ...rows.map((row) => ({
        type: 'tableRow',
        content: row.map((value) => cell(value, false)),
      })),
    ],
  };
}

function documentContent(nodes: JsonNode[]): JsonNode {
  return { type: 'doc', content: nodes };
}

/* ─────────────────────────── Datos ─────────────────────────── */

function firstOption(variable: Record<string, unknown>): string {
  const options = variable.options;
  if (!Array.isArray(options) || options.length === 0) return '';
  const first = options[0];
  return typeof first === 'string' ? first : String((first as { value?: unknown }).value ?? '');
}

function buildData(
  schema: unknown,
  overrides: Record<string, unknown>,
  fallback: { author: string; date: string },
): Record<string, unknown> {
  const data: Record<string, unknown> = {};
  const variables = Array.isArray(schema) ? (schema as Record<string, unknown>[]) : [];

  for (const variable of variables) {
    const key = String(variable.key ?? '');
    if (!key) continue;
    if (overrides[key] !== undefined) {
      data[key] = overrides[key];
      continue;
    }
    if (variable.defaultValue !== undefined) {
      data[key] = variable.defaultValue;
      continue;
    }
    switch (variable.type) {
      case 'date':
        data[key] = fallback.date;
        break;
      case 'number':
        data[key] = 1;
        break;
      case 'checkbox':
        data[key] = false;
        break;
      case 'select':
        data[key] = firstOption(variable);
        break;
      case 'table':
      case 'multiselect':
        data[key] = [];
        break;
      default:
        data[key] = fallback.author;
    }
  }

  for (const [key, value] of Object.entries(overrides)) {
    data[key] = value;
  }
  return data;
}

/* ─────────────────────────── Limpieza ─────────────────────────── */

async function cleanPrevious(): Promise<void> {
  const old = await db
    .select({ id: documents.id })
    .from(documents)
    .where(and(like(documents.title, `${TITLE_PREFIX}%`), isNull(documents.lockedAt)));

  if (old.length === 0) return;
  const ids = old.map((row) => row.id);

  const messages = await db
    .select({ id: documentMessages.id })
    .from(documentMessages)
    .where(inArray(documentMessages.documentId, ids));

  if (messages.length > 0) {
    await db
      .delete(documentMessageRecipients)
      .where(inArray(documentMessageRecipients.messageId, messages.map((row) => row.id)));
    await db.delete(documentMessages).where(inArray(documentMessages.documentId, ids));
  }

  await db
    .delete(activities)
    .where(and(eq(activities.entityType, 'document'), inArray(activities.entityId, ids)));
  await db.delete(documentVersions).where(inArray(documentVersions.documentId, ids));
  await db.delete(documentShares).where(inArray(documentShares.documentId, ids));
  await db.delete(documents).where(inArray(documents.id, ids));

  console.log(`• Limpiados ${ids.length} documentos de prueba anteriores`);
}

/* ─────────────────────────── Escenarios ─────────────────────────── */

interface Scenario {
  key: string;
  title: string;
  templateName: string;
  content: JsonNode;
  data: Record<string, unknown>;
  subject: string;
  body: string;
  correction?: 'self' | 'sender';
}

function scenarios(today: string, adminName: string, memberName: string): Scenario[] {
  const longParagraphs = Array.from({ length: 22 }, (_, index) => {
    const number = index + 1;
    return paragraph(
      `${number}. En el marco del plan de modernización administrativa, se deja constancia de la ` +
        'revisión realizada a los expedientes del período, del cotejo de los soportes documentales ' +
        'y de las observaciones levantadas por el equipo de trabajo. Cada punto se verificó con la ' +
        'unidad responsable y se incorporó al informe de seguimiento correspondiente.',
    );
  });

  const attendees = Array.from({ length: 16 }, (_, index) => {
    const number = index + 1;
    return [
      String(number).padStart(2, '0'),
      `Participante ${number}`,
      index % 2 === 0 ? 'Analista' : 'Coordinador',
      index % 5 === 0 ? 'Justificada' : 'Presente',
    ];
  });

  return [
    {
      key: 'corto',
      title: 'Memorándum corto',
      templateName: 'Memorándum',
      content: documentContent([
        heading('MEMORÁNDUM'),
        paragraph(`Para: ${adminName}`),
        paragraph(`De: ${memberName}`),
        paragraph('Asunto: Prueba de firma con la app 0.3.2'),
        paragraph('Fecha: 3 de diciembre de 2026'),
        paragraph(
          'Este memorándum es un documento de prueba para verificar que la app muestra la ' +
            'versión actual antes de firmar. El contenido cabe en una sola hoja.',
        ),
        paragraph(
          'Si la web modifica este documento mientras está abierto en el teléfono, la app debe ' +
            'mostrar «Actualizando la vista…» y deshabilitar la firma hasta que la vista coincida ' +
            'con la versión que se va a firmar.',
        ),
        paragraph('Queda a su consideración para la prueba correspondiente.'),
      ]),
      data: {
        numero: 'MEM-PRUEBA-001',
        destinatario: adminName,
        cargo_destinatario: 'Administrador',
        remitente: memberName,
        cargo_remitente: 'Asistente administrativo',
        asunto: 'Prueba de firma con la app 0.3.2',
        fecha: today,
        referencia: 'PRUEBA-APP-001',
        cuerpo:
          'Memorándum de prueba para validar la vista previa y la firma desde la aplicación móvil.',
        firma: memberName,
      },
      subject: 'Prueba app · Memorándum corto',
      body: 'Solicitud de prueba con un memorándum de una sola hoja.',
    },
    {
      key: 'largo',
      title: 'Oficio de varias hojas',
      templateName: 'Carta / Oficio',
      content: documentContent([
        heading('OFICIO'),
        paragraph('Caracas, 3 de diciembre de 2026'),
        paragraph(`Ciudadano ${adminName}`),
        paragraph('Administrador de SirpefOffice'),
        paragraph('Presente.-'),
        paragraph(
          'Tengo el agrado de dirigirme a usted en la oportunidad de remitir el informe contentivo ' +
            'de las actuaciones realizadas durante el período, para su revisión y aprobación.',
        ),
        ...longParagraphs,
        paragraph(
          'Sin otro particular al cual hacer referencia, hago propicia la oportunidad para reiterarle ' +
            'mi consideración y estima.',
        ),
        paragraph('Atentamente,'),
        paragraph(memberName),
      ]),
      data: {
        numero: 'OFI-PRUEBA-002',
        destinatario: adminName,
        asunto: 'Remisión de informe para revisión y aprobación',
        fecha: today,
        cuerpo:
          'Oficio de prueba con varias hojas para comprobar la paginación y la vista previa.',
      },
      subject: 'Prueba app · Oficio de varias hojas',
      body: 'Solicitud de prueba con un oficio que ocupa varias hojas.',
    },
    {
      key: 'tabla',
      title: 'Acta con tabla larga',
      templateName: 'Acta de reunión',
      content: documentContent([
        heading('ACTA DE REUNIÓN'),
        paragraph('Número: ACTA-PRUEBA-003'),
        paragraph('Fecha: 3 de diciembre de 2026'),
        paragraph('Lugar: Sala de reuniones de la Coordinación General'),
        paragraph(
          'Se reunieron las personas que se indican a continuación para revisar el estado de los ' +
            'proyectos y dejar constancia de los acuerdos adoptados.',
        ),
        table(['N°', 'Nombre', 'Cargo', 'Asistencia'], attendees),
        paragraph('Acuerdos:'),
        paragraph(
          '1. Aprobar el cronograma presentado y remitirlo a las unidades responsables. ' +
            '2. Solicitar los soportes faltantes antes del cierre del trimestre. ' +
            '3. Dejar constancia de la próxima reunión de seguimiento.',
        ),
        paragraph('No habiendo otro punto que tratar, se cierra la reunión.'),
      ]),
      data: {
        numero: 'ACTA-PRUEBA-003',
        fecha: today,
        hora: '09:00',
        lugar: 'Sala de reuniones de la Coordinación General',
        asistentes: `${attendees.length} participantes`,
        agenda: 'Revisión de proyectos y acuerdos del período',
        acuerdos:
          'Aprobar el cronograma, solicitar los soportes faltantes y fijar la próxima reunión.',
      },
      subject: 'Prueba app · Acta con tabla larga',
      body: 'Solicitud de prueba con una tabla que debe partirse entre hojas.',
    },
    {
      key: 'corregido-yo',
      title: 'Corregido por ti',
      templateName: 'Memorándum',
      content: documentContent([
        heading('MEMORÁNDUM'),
        paragraph(`Para: ${adminName}`),
        paragraph(`De: ${memberName}`),
        paragraph('Asunto: Documento corregido por el aprobador'),
        paragraph('Fecha: 3 de diciembre de 2026'),
        paragraph(
          'Este documento se envió con un texto inicial y luego fue corregido por el administrador ' +
            'desde la web. La app debe detectar el cambio y recargar la vista antes de firmar.',
        ),
      ]),
      data: {
        numero: 'MEM-PRUEBA-004',
        destinatario: adminName,
        remitente: memberName,
        asunto: 'Documento corregido por el aprobador',
        fecha: today,
        cuerpo: 'Contenido inicial antes de la corrección del aprobador.',
      },
      subject: 'Prueba app · Corregido por ti',
      body: 'La versión enviada queda intacta; la web guarda una corrección posterior.',
      correction: 'self',
    },
    {
      key: 'corregido-otro',
      title: 'Cambios de otra persona',
      templateName: 'Memorándum',
      content: documentContent([
        heading('MEMORÁNDUM'),
        paragraph(`Para: ${adminName}`),
        paragraph(`De: ${memberName}`),
        paragraph('Asunto: Documento corregido por el remitente'),
        paragraph('Fecha: 3 de diciembre de 2026'),
        paragraph(
          'Este documento fue corregido después del envío por una persona distinta del aprobador. ' +
            'La web debe mostrarlo como cambios de otra persona y la app debe actualizar la vista.',
        ),
      ]),
      data: {
        numero: 'MEM-PRUEBA-005',
        destinatario: adminName,
        remitente: memberName,
        asunto: 'Documento corregido por el remitente',
        fecha: today,
        cuerpo: 'Contenido inicial antes de la corrección del remitente.',
      },
      subject: 'Prueba app · Cambios de otra persona',
      body: 'La corrección posterior la hizo el remitente, no el aprobador.',
      correction: 'sender',
    },
  ];
}

/* ─────────────────────────── Corrección ─────────────────────────── */

async function applyCorrection(input: {
  documentId: string;
  editor: typeof users.$inferSelect;
  note: string;
  extraParagraph: string;
}): Promise<void> {
  const [document] = await db
    .select()
    .from(documents)
    .where(eq(documents.id, input.documentId))
    .limit(1);
  if (!document) throw new Error('No se encontró el documento a corregir');

  const version = document.version + 1;
  const now = new Date();
  const content = structuredClone(document.content) as { type: string; content?: JsonNode[] };
  content.content = [paragraph(input.extraParagraph), ...(content.content ?? [])];

  await db
    .update(documents)
    .set({ content, version, updatedAt: now })
    .where(eq(documents.id, input.documentId));

  await saveVersion(input.documentId, input.editor.id, 'manual', input.note);

  await publishDocumentEvent({
    type: 'document.updated',
    documentId: input.documentId,
    documentTitle: document.title,
    actorId: input.editor.id,
    actorName: input.editor.name,
    version,
    updatedAt: now.toISOString(),
    change: 'content',
    status: 'in_review',
  });

  console.log(`✔ Corrección guardada: ${document.title} (versión ${version})`);
}

/* ─────────────────────────── Principal ─────────────────────────── */

async function main(): Promise<void> {
  const [admin] = await db
    .select()
    .from(users)
    .where(and(eq(users.email, ADMIN_EMAIL), eq(users.isActive, true)))
    .limit(1);
  if (!admin) throw new Error(`No existe el administrador ${ADMIN_EMAIL}`);

  const [member] = await db
    .select()
    .from(users)
    .where(and(eq(users.email, MEMBER_EMAIL), eq(users.isActive, true)))
    .limit(1);
  if (!member) {
    throw new Error(
      `No existe ${MEMBER_EMAIL}. Ejecuta primero: npm run demo:review`,
    );
  }

  const memberToken = await tokenFor(member);
  const templatesByName = new Map<string, TemplateRow>();
  const activeTemplates = await db
    .select()
    .from(templates)
    .where(and(eq(templates.isActive, true), isNull(templates.deletedAt)));
  for (const template of activeTemplates) {
    if (!templatesByName.has(template.name)) templatesByName.set(template.name, template);
  }

  await cleanPrevious();

  const today = new Date().toISOString().slice(0, 10);
  const created: Array<{ title: string; documentId: string; messageId: string }> = [];

  for (const scenario of scenarios(today, admin.name, member.name)) {
    const template =
      templatesByName.get(scenario.templateName) ??
      activeTemplates.find((row) => row.isShared) ??
      activeTemplates[0];
    if (!template) throw new Error('No hay plantillas activas para crear los documentos');

    const data = buildData(template.schema, scenario.data, {
      author: member.name,
      date: today,
    });

    const response = await call<{ document: { id: string; version: number } }>(
      '/documents',
      memberToken,
      'POST',
      {
        templateId: template.id,
        title: `${TITLE_PREFIX} ${scenario.title}`,
        description: 'Documento de prueba para la app Firma 0.3.2.',
        content: scenario.content,
        data,
      },
    );
    assert(response.status === 201, `Documento creado: ${scenario.title}`);

    const sent = await call<{ id: string; status: string }>('/inbox', memberToken, 'POST', {
      documentId: response.body.document.id,
      recipientIds: [admin.id],
      approverId: admin.id,
      subject: scenario.subject,
      body: scenario.body,
      expectedVersion: response.body.document.version,
    });
    assert(
      sent.status === 201 && sent.body.status === 'pending_approval',
      `Pendiente en la bandeja: ${scenario.title}`,
    );

    if (scenario.correction) {
      const editor = scenario.correction === 'self' ? admin : member;
      await applyCorrection({
        documentId: response.body.document.id,
        editor,
        note:
          scenario.correction === 'self'
            ? 'Corrección de prueba hecha por el aprobador'
            : 'Corrección de prueba hecha por el remitente',
        extraParagraph:
          scenario.correction === 'self'
            ? 'CORRECCIÓN DE PRUEBA: el aprobador ajustó este párrafo después del envío.'
            : 'CORRECCIÓN DE PRUEBA: el remitente ajustó este párrafo después del envío.',
      });
    }

    created.push({
      title: scenario.title,
      documentId: response.body.document.id,
      messageId: sent.body.id,
    });
  }

  console.log('');
  console.log('──────────────────────────────────────────────');
  console.log('Documentos de prueba listos en la bandeja');
  console.log('──────────────────────────────────────────────');
  console.log(`Admin de la app: ${admin.email}`);
  console.log(`Remitente:       ${member.email}`);
  console.log('');
  for (const item of created) {
    console.log(`• ${item.title}`);
    console.log(`  documento: /documents/${item.documentId}`);
    console.log(`  mensaje:   /inbox/${item.messageId}`);
  }
  console.log('');
  console.log('Abre la app de desarrollo como el admin y entra en «Por aprobar».');
  console.log('Los dos últimos ya tienen una corrección posterior al envío.');
  console.log('──────────────────────────────────────────────');
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});

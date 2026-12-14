# Arquitectura de SirpefOffice

Documento técnico del sistema: decisiones, modelo de datos, flujos, API, renderizado,
seguridad y deuda técnica. Para instalación y uso, consulta el [`README`](../README.md).

---

## 1. Visión general

SirpefOffice es una aplicación **cliente-servidor** con tres procesos en desarrollo:

```text
┌────────────────────────┐        HTTP/JSON (/api)        ┌──────────────────────────┐
│  Web (Vue 3 + TipTap)  │ ─────────────────────────────► │  API (Node + Fastify 5)  │
│  Vite · Pinia · Router │ ◄───────────────────────────── │  Drizzle · jose · Zod    │
└────────────────────────┘   cookies httpOnly + JWT       └────────────┬─────────────┘
                                                                        │ SQL
                                                           ┌────────────▼─────────────┐
                                                           │ PostgreSQL 16            │
                                                           │ Docker 5433 / local 5432 │
                                                           └──────────────────────────┘

API ──► Chrome headless (puppeteer-core) ──► PDF
API ──► docx / static-renderer ───────────► DOCX / HTML
API ──► proveedor de IA (opcional) ───────► JSON de variables
```

Principios:

1. **El documento es un árbol ProseMirror (JSONB)**. No hay HTML como fuente de verdad:
   el HTML se deriva al renderizar/exportar. Así se evita el *markup* inválido y se
   conserva la fidelidad entre editor, vista previa y PDF.
2. **Las plantillas separan forma y datos**: el cuerpo contiene `{{variables}}`, y los
   valores viven en `documents.data` (JSONB). Cambiar un dato no reescribe el cuerpo.
3. **El servidor es la autoridad de renderizado**: la vista previa y las exportaciones
   usan el mismo motor (`backend/src/lib/render.ts`), por lo que lo que se ve es lo que se
   descarga.
4. **Versionado optimista**: cada guardado envía la versión esperada; si otro cliente
   guardó antes, la API responde `409` con la versión actual.
5. **La IA tiene dos modos separados**: rellena variables del esquema
   (`/ai/generate`) o propone el documento completo (`/ai/draft`) con validación TipTap.
   En ambos casos respeta cabecera, pie, diseño y numeración.

---

## 2. Decisiones de arquitectura

| # | Decisión | Alternativas descartadas | Motivo |
| --- | --- | --- | --- |
| 1 | TipTap 3 como motor de edición | Slate, Lexical, ProseMirror puro, CKEditor | Modelo JSON estable, ecosistema Vue, extensiones MIT, mismo esquema en cliente y servidor. |
| 2 | PostgreSQL + Drizzle | SQLite, MongoDB, Prisma | JSONB para documentos, transacciones, SQL versionado legible, tipado sin *codegen* pesado. |
| 3 | JWT corto + refresh opaco rotativo | Sesiones en memoria, JWT largo | Revocación real, rotación ante robo, sin estado compartido entre réplicas. |
| 4 | Autoguardado + versión esperada | CRDT / WebSocket colaborativo | Mucho menor complejidad; suficiente para el caso de uso (documentos administrativos). |
| 5 | Render en servidor con Chrome | PDF en cliente (jsPDF), LibreOffice | Fidelidad tipográfica y de paginación; sin dependencias nativas de Office. |
| 6 | `docx` para Word | LibreOffice headless, pandoc | Generación programática determinista y multiplataforma. |
| 7 | Configuración de IA en BD | Solo `.env` | El admin puede cambiarla sin reiniciar y sin exponer claves; `.env` como respaldo. |
| 8 | Sin importación de `.docx` | Conversión con mammoth | Decisión de producto: solo documentos nuevos desde plantillas. |
| 9 | `shared/src` como fuente única + copia automática en cada app | Workspaces npm, paquete local con `node_modules`, duplicar tipos a mano | Una sola definición de `DesignTokens`, `VariableDef` y extensiones TipTap, con `node_modules` independientes y una única copia de TipTap por app. |
| 10 | Vite 6 + `overrides` | Vite 8 (rolldown) | Vite 8 requiere Node ≥ 20.19; el entorno usa 20.12. Se fija una única copia de Vite. |
| 11 | Cabecera/pie como `ChromeConfig` nullable con resolución pura | Guardar una copia plana en cada documento | `null` = heredar; una función compartida (`resolveChrome`) garantiza que editor, PDF, DOCX y HTML coincidan y permite restablecer sin perder el nivel superior. |

---

## 3. Estructura del repositorio

Frontend y backend son aplicaciones independientes, cada una con su propio
`package.json`, `package-lock.json` y `node_modules`. No hay workspaces ni
`node_modules` en la raíz. `shared/src` es la fuente única; `scripts/sync-shared.mjs`
la copia a `frontend/src/shared` y `backend/src/shared` para que cada app resuelva
el alias `@sirpefoffice/shared` contra su propio `node_modules`.

```text
shared/src/
  types.ts               # JSONContent, DesignTokens, VariableDef, ChromeConfig, contratos de API
  defaults.ts            # DEFAULT_DESIGN_TOKENS, PAGE_SIZES_CM, DOC_TYPES, EXPORT_FORMATS
  chrome.ts              # Resolución documento → plantilla → diseño y conversión de tokens
  editor-extensions.ts   # createEditorExtensions(): fuente única cliente/servidor
  realtime.ts            # Contrato de los eventos en tiempo real (WebSocket)

backend/src/
  index.ts               # Arranque del proceso
  app.ts                 # Fastify, CORS, cookies, errores, registro de módulos
  env.ts                 # Lectura y validación de variables de entorno
  db/
    schema.ts            # 35 tablas Drizzle
    index.ts             # Pool pg + drizzle
    template-seeds.ts    # 4 diseños + 8 plantillas
    seed.ts              # Admin, diseños y plantillas
  modules/
    auth/                # register, login, refresh, logout, me, users
    documents/           # CRUD, contenido, versiones, shares, actividad, html
    inbox/               # bandeja, envíos, aprobación y bloqueo
    templates/           # CRUD, clonado, versiones de plantilla
    designs/             # CRUD, clonado
    numbering/           # Series por plantilla y contador
    realtime/            # Canal de eventos en tiempo real (hub, handshake y publicación)
    ai/                  # providers, service, routes, ask (plan), analytics, conversations
    exports/             # /export/:format
  lib/
    auth-guard.ts        # authenticate(request) → { sub, role }
    jwt.ts               # JWT (jose) + refresh tokens (SHA-256, rotación)
    password.ts          # scrypt
    access.ts            # assertDocument(userId, id, 'viewer'|'editor')
    counter.ts           # Resuelve el número de un documento nuevo
    numbering.ts         # Series por plantilla, contadores y validación del número inicial
    active-design.ts       # Diseño en uso: resuelve el que dibujan las plantillas y el interruptor
    render.ts            # Interpolación + datos de muestra + CSS + HTML + bandas
    errors.ts            # AppError + helpers (notFound, conflict, forbidden…)
    validators.ts        # Esquemas Zod compartidos
  export/
    pdf.ts               # Chrome headless + plantillas de cabecera/pie
    docx.ts              # Header/Footer, imágenes y campos PAGE/NUMPAGES

frontend/src/
  main.ts / router/      # Rutas y guardas de sesión
  api/client.ts          # fetch con refresh automático y descarga de blobs
  stores/auth.ts         # Pinia: usuario, token, login/logout
  composables/           # useToast, useInboxBadge, useRealtime, useNotifications, …
  views/                 # Login, Home, Consulta, Stats, Documents, DocumentEditor,
                         # Templates, TemplateEditor, Designs, DesignEditor, Settings,
                         # NotFound, Inbox, InboxMessage
  components/
    layout/AppShell.vue | NotificationBell.vue
    consult/AskAnswer.vue | ConversationList.vue | TypingDots.vue
    charts/ChartRenderer.vue
    stats/StatsBreakdownBars.vue | StatsMonthTrend.vue | StatsDetailDialog.vue
    documents/DocumentCard.vue | DocumentThumbnail.vue
    inbox/SendDocumentDialog.vue
    templates/TemplatePreview.vue | NewTemplateDialog.vue
    editor/EditorToolbar.vue | PageChromeBand.vue | VariablePanel.vue
            VersionHistoryPanel.vue | FindReplacePanel.vue | ShareDialog.vue
    designs/DesignPreview.vue
    ui/                   # BaseModal, BaseDropdown, BaseSpinner, EmptyState, Toasts
  lib/
    labels.ts             # Etiquetas y estilos de estado/tipo
    variable-highlight.ts # Decoraciones {{variable}} en el editor
    diff.ts               # Diff por palabras para el historial
```

---

## 4. Modelo de datos

35 tablas en PostgreSQL (`backend/src/db/schema.ts`):

```text
users ─┬─< refresh_tokens
       ├─< designs ──────────────┐
       ├─< templates ─< template_versions
       │        │                │
       ├─< documents >────────────┘   (design_id, template_id)
       │      ├─< document_versions
       │      ├─< document_shares >── users
       │      ├─< document_messages ─< document_message_recipients >── users
       │      ├─< comments
       │      └─< activities
       └─< app_settings (key/value JSONB, IA)
numbering_series (id, template_id, template_name) → la enumeración y su configuración (la dueña es una plantilla)
document_counters (series_id, year) → secuencia emitida al oficializar
```

| Tabla | Campos relevantes | Notas |
| --- | --- | --- |
| `users` | `email` único, `password_hash`, `name`, `role`, `avatar_url`, `office_id` | `role` ∈ `admin`/`member`. `office_id` es la oficina de la persona (una por persona; ver `docs/OFICINAS.md`). |
| `offices` | `name` único, `description`, `is_active`, `sva_ministerio_id`, `parent_id` | Agrupación de personas y destinatarios. Se desactiva, no se borra. `sva_ministerio_id` y `parent_id` quedan reservados para SVA y jerarquía. |
| `office_signers` | `office_id`, `user_id`, `kind`, `valid_from`, `valid_to`, `created_by`, `ended_reason` | Firmantes por oficina (`office`) y respaldos globales (`backup`) con historial: al cesar se cierra `valid_to`, no se borra. Solo admins activos; el remitente no puede firmar su propio envío. |
| `refresh_tokens` | `token_hash`, `user_id`, `expires_at`, `revoked_at`, `user_agent`, `ip` | Rotación: al refrescar se revoca el anterior y se inserta uno nuevo. |
| `designs` | `tokens` JSONB, `is_shared`, `owner_id`, `is_current` | Los tokens siguen `DesignTokens`. El diseño conserva su formato histórico de encabezado/pie; se adapta a `ChromeConfig` al resolver. `is_current` marca el **diseño en uso** de la cuenta: es el que dibujan todas sus plantillas. Índice único parcial `(owner_id) WHERE is_current`: solo uno por cuenta. Los documentos guardan el diseño concreto y quedan congelados. |
| `templates` | `body` JSONB, `schema` JSONB, `doc_type`, `design_id`, `header`, `footer`, `ai_instructions`, `ai_style`, `is_shared`, `numbering_enabled` | `schema: VariableDef[]`. `header`/`footer` son `ChromeConfig` o `null` (heredar del diseño). La numeración se activa por plantilla y su serie la declara la propia serie (`numbering_series.template_id`). De la numeración solo queda aquí el interruptor: el prefijo, el número inicial, los dígitos y el reinicio anual viven en la serie. |
| `template_versions` | `body`, `schema`, `header`, `footer`, `ai_instructions`, `ai_style`, `version`, `note` | Historial de plantillas; la instantánea incluye las bandas y las instrucciones/perfil de IA. |
| `documents` | `content` JSONB, `data` JSONB, `doc_number`, `numbering_series_id`, `numbering_prefix/year/value`, `version`, `status`, `design_id`, `template_id`, `header`, `footer`, `locked_at`, `locked_by` | `version` se incrementa en cada guardado real (un guardado idéntico no escribe). `doc_number` queda `NULL` mientras el documento es borrador y se asigna al oficializarlo. `numbering_*` guarda la identidad de la serie emisora. `header`/`footer` son sobrescrituras o `null` (heredar). `locked_at` sella el memo aprobado y enviado. |
| `document_versions` | `version`, `content`, `data`, `header`, `footer`, `kind`, `created_by`, `note` | `kind` ∈ `auto/manual/ai/export/restore`; la instantánea permite restaurar las bandas. |
| `document_shares` | `document_id`, `user_id`, `permission` | Único por par documento/usuario. |
| `document_messages` | `document_id`, `sender_id`, `subject`, `body`, `status`, `document_version`, `approved_by_id`, `approver_id`, `sender_office_id`, `sender_office_name`, `assigned_at`, `assignment_source`, `cancelled_by`, `cancelled_at`, `cancel_reason`, `sent_at`, `sender_read_at`, `allow_sender_edit`, `allow_sender_export` | Envío o solicitud de aprobación de la bandeja. `status` ∈ `pending_approval/sent/rejected/cancelled`. `sender_read_at` marca cuándo el remitente vio el resultado; `allow_sender_edit` indica si puede corregir tras un rechazo; `allow_sender_export` se conserva como histórico: la exportación de memos sellados exige administrador y desbloqueo por QR. Índice único parcial: un solo pendiente por documento. `document_version` es la **foto inmutable de lo enviado**; si el aprobador corrige el pendiente, la app recibe `documents.version` (la actual) y firma la versión que valida el desafío, no la que traía el listado. `approver_id` es el responsable asignado: solo él ve y firma el pendiente; los pendientes legacy sin `approver_id` solo los ven los admins para reasignarlos. |
| `message_approver_events` | `message_id`, `from_user_id`, `to_user_id`, `actor_id`, `action`, `reason`, `created_at` | Rastro append-only de asignaciones y reasignaciones del responsable de firma. |
| `document_message_recipients` | `message_id`, `user_id`, `read_at`, `archived_at` | Destinatarios y estado de lectura. `archived_at` se conserva por compatibilidad y ya no se usa en la bandeja. |
| `document_export_unlocks` | `token_hash` único, `document_id`, `user_id`, `session_id`, `expires_at`, `unlocked_at`, `grant_expires_at`, `consumed_at`, `device_id` | QR de desbloqueo de exportación. El token original no se guarda; se liga a la sesión web que lo pidió y a una sola descarga. `expires_at` limita el QR sin escanear; `grant_expires_at`, la ventana para elegir formato; `consumed_at` marca la descarga ya usada. |
| `comments` | `document_id`, `author_id`, `body`, `anchor`, `resolved_at` | Reservada para la UI de comentarios. |
| `activities` | `actor_id`, `entity_type`, `entity_id`, `action`, `metadata` | Auditoría funcional. |
| `numbering_series` | `id` PK, `template_id` (FK, único), `template_name`, `prefix`, `start_value`, `padding`, `include_year` | **Única fuente de verdad de la enumeración.** Declara a su plantilla con `template_id` (índice único `numbering_series_template_id_unique_idx` → una enumeración por plantilla) y guarda su nombre en `template_name` como etiqueta legible, que se actualiza al renombrar la plantilla. Su contador y su suelo son exclusivos. El prefijo es la etiqueta visible del número, **puede repetirse** entre series y puede estar vacío (serie sin prefijo). Las plantillas sin numeración no ocupan serie. |
| `document_counters` | `series_id` (FK), `year`, `counter` | Último número emitido por serie y año; se incrementa solo al oficializar el documento y se puede recalcular desde `documents.numbering_*`. |
| `app_settings` | `key` único, `value` JSONB, `updated_by` | Configuración de IA (`key = 'ai'`). |
| `ai_conversations` | `user_id`, `title`, `deleted_at` | Historial del chat de consulta. Propiedad por usuario; el borrado es suave y en cascada elimina sus mensajes. |
| `ai_conversation_messages` | `conversation_id`, `role`, `content`, `plan` JSONB | Pregunta o respuesta. En las respuestas se guarda el **plan** ejecutable, no las cifras: al abrir se reconstruye con los permisos actuales. |
| `saved_charts` | `user_id`, `title`, `plan` JSONB, `position`, `deleted_at` | Informes guardados del panel. También guardan el plan, no los datos. |

`templates` guarda además `ai_instructions` (cómo rellenar) y `ai_style` (perfil de estilo del asistente). Las variables con `bodySlot` marcan el bloque que el asistente sustituye por contenido rico.

Índices destacados: búsqueda por título (`ILIKE`), filtros por `owner_id`, `status`,
`doc_type`, y `document_versions(document_id, version)` para el historial.

### Flujo de envío, aprobación y numeración

1. El asistente (`member`) crea y edita el memo en estado `draft`. El documento
   **no existe en la base de datos** hasta que se guarda o se envía: el editor
   arranca en modo virtual y el autoguardado vive en `localStorage`.
2. Al pulsar **Enviar**, elige destinatarios, asunto y mensaje. Se crea un
   `document_messages` en `pending_approval`, el memo pasa a `in_review` y se
   comparte como `editor` con los administradores. El asistente lo ve en
   **Enviados** con el chip ámbar «Pendiente de aprobación». Mientras espera,
   el **remitente queda en solo lectura**: no puede editar contenido, metadatos
   ni restaurar versiones; sí puede cancelar el envío. El memo aún **no tiene
   número**: se muestra el número previsto, que no reserva el contador.
3. El jefe (`admin`) lo ve en **Bandeja → Recibidos**, dentro del bloque destacado
   «Requiere tu aprobación». Desde la web puede abrirlo, revisarlo y corregirlo,
   pero **no aprobar, rechazar, anular ni iniciar una emergencia**: todas las
   decisiones se toman en la **app móvil de firma** con el código de Token.
   La web solo muestra una tarjeta informativa con el enlace a la solicitud.
   El envío directo del administrador tampoco se autoaprueba: siempre crea un
   `pending_approval`.
4. La aprobación es atómica: el mensaje pasa a `sent`, el memo a `sent`, se
   rellena `locked_at`/`locked_by`, se sella la firma y los destinatarios
   reciben acceso `viewer`. La exportación posterior exige además el
   desbloqueo por QR de la sesión web. **En la misma transacción se asigna el correlativo**:
   se bloquea la fila del documento (`SELECT … FOR UPDATE`), se resuelve su serie
   y se hace el `INSERT … ON CONFLICT DO UPDATE` sobre `document_counters`. El memo
   aparece en **Enviados** para el remitente y el aprobador (filtro «Aprobados»),
   y en **Recibidos** para los destinatarios. El asistente recibe un aviso: el
   badge del menú sube, la fila se marca como **Nuevo** y ve un toast con el nombre
   del aprobador. Al abrir el mensaje se guarda `sender_read_at` y el aviso se apaga.
5. Un memo con `locked_at` es inmutable: se bloquean edición, borrado,
   restauración de versiones y cambios de compartición. Solo se puede leer o
   consultar en pantalla. La **exportación (PDF/DOCX/HTML)** queda reservada al
   administrador que aprobó/rechazó el envío, a los administradores destinatarios
   y, si se autorizó al aprobar, al asistente remitente. Las vistas previas (la
   miniatura de las tarjetas y la vista previa dentro del editor) siguen
   disponibles para quien tenga acceso: no son una exportación.
6. Si el jefe rechaza, el mensaje queda `rejected` con un motivo. El rechazo
   permite elegir si el asistente puede corregir:
   - **con edición** (por defecto): el memo vuelve a `draft` y puede corregirse y
     reenviarse. Como nunca se emitió, **no consume número**;
   - **sin edición**: el memo queda `rejected` con `locked_at`, cerrado y sin
     posibilidad de edición. Al no tener firma sellada, tampoco se exporta. Sus
     vistas llevan la marca de agua **«RECHAZADO»**.
   Aparece en **Enviados** con el filtro «Rechazados» y el remitente recibe el
   aviso (badge, fila **Nuevo** y toast de rechazo).
7. **Anulación.** Solo el administrador que aprobó un memo puede dejarlo sin
   efecto (`POST /api/inbox/:id/annul`). El mensaje pasa a `cancelled` con
   `annulled_at`/`annulled_reason` y el documento a `cancelled`, **conservando su
   número correlativo** y el sellado (`locked_at`/`locked_by`): sigue en solo
   lectura. Se guarda una versión «Anulado» y actividad `annulled`; el memo deja
   de aparecer en la bandeja de los destinatarios y solo el aprobador y el
   remitente conservan el registro, con el filtro «Anulados». El HTML, el PDF y
   el DOCX de un memo anulado llevan la marca de agua **«ANULADO»**.

### Numeración

- **Cada plantilla lleva su propia enumeración.** Lo declara la propia serie:
  `numbering_series.template_id` (FK a `templates.id`, índice único → una
  enumeración por plantilla) y `numbering_series.template_name`, la copia
  legible del nombre de esa plantilla, para leer la tabla sin unir nada. Su
  contador y su suelo son exclusivos: dos plantillas nunca intercalan sus
  números. El vínculo antiguo (`templates.numbering_series_id`) ya no existe:
  queda un solo sitio donde vive, así que no puede desincronizarse.
- **La serie es la única fuente de verdad.** El prefijo, el número inicial,
  los dígitos y el reinicio anual viven en `numbering_series`; en `templates`
  solo queda el interruptor `numbering_enabled`. Por eso el panel de ajustes
  muestra siempre los valores reales de la serie de esa plantilla.
- El prefijo es **opcional** y **puede repetirse** entre plantillas: es solo la
  etiqueta visible del número. El panel de numeración avisa de que otra
  plantilla lo usa y explica que las enumeraciones son independientes. Hay
  dos estados: **prefijo propio** (el usuario escribe la etiqueta, `MEM`) y
  **sin prefijo** (el campo en blanco → la serie numera solo con el
  correlativo, `0008-2026`).
- El formato del número es `PREFIX-CORRELATIVO-AÑO` (`MEM-0008-2026`); sin
  prefijo, `0008-2026`; sin año de reinicio, `MEM-0008`. El prefijo admite de
  1 a 20 letras o números.
- El número se asigna la primera vez que el documento alcanza un estado oficial
  (`sent`, `approved`, `final`, `archived`), nunca al crear el borrador.
- `documents.numbering_series_id` y `documents.numbering_prefix/year/value`
  guardan la identidad de la serie con la que se emitió el documento, de modo
  que `document_counters` se puede recalcular sin parsear `doc_number`.
- El número emitido es único **dentro de su serie**
  (`documents_doc_number_series_idx`, único parcial por
  `(numbering_series_id, doc_number)`): dos series que compartan prefijo
  pueden mostrar el mismo texto, pero sus contadores siguen siendo
  independientes.
- El número previsto se calcula en lectura (`nextNumberValue` + el último emitido)
  y se expone como `numberingPreview` (`{ number, prefix, seriesLabel, seriesId,
  nextValue, includeYear, year }`); no modifica `document_counters`. Se calcula en lote para el
  listado (`numberingPreviewsFor`) y también lo devuelve `GET /api/templates/:id`
  para el modo «documento nuevo».
- La interfaz lo explica en el editor (`MEM-0008-2026 · se asigna al aprobar`), en
  la tarjeta del listado (`· previsto`), en el panel de variables, en el diálogo de
  envío y en la bandeja. Dentro del documento, `{{numero_documento}}` se sustituye
  visualmente por el número (decoración de ProseMirror, sin tocar el contenido); en
  la vista previa y el PDF de un borrador aparece como `MEM-0008-2026 (previsto)`.
- Al aprobar, `POST /api/inbox/:id/approve-and-sign` devuelve `docNumber` y el
  certificado para que la app confirme el número real en la misma operación.
- Herramientas de mantenimiento: `npm run db:migrate:numbering` (migración de datos
  idempotente), `npm run db:reconcile-counters` (recalcula y corrige) y
  `npm run db:purge-empty-drafts` (elimina borradores vacíos; simulación por
  defecto).

### Versionado

`PUT /api/documents/:id/content`:

```text
UPDATE documents
   SET content = $1, data = $2, title = $3, version = version + 1
 WHERE id = $4 AND version = $expectedVersion
RETURNING *
```

- Si no actualiza filas → `409 CONFLICT` con `{ currentVersion, updatedAt }`.
- Si el contenido, los datos, el título y las bandas son **idénticos** a lo guardado, no
  se escribe nada: se devuelve la versión actual sin incrementarla. Así, abrir un
  documento no ensucia `updated_at` ni el historial.
- Si actualiza → inserta en `document_versions` (`auto` o `manual` si `checkpoint: true`).
- El cliente, ante `409`, muestra un aviso con opción de recargar la versión del servidor.

Las versiones se crean también al exportar (`export`), al restaurar (`restore`) y cuando
la IA modifica datos (`ai`).

### 4.1 Cabecera y pie

La cabecera y el pie se modelan con `ChromeConfig` (`shared/src/types.ts`):

```ts
interface BandImage {
  id: string;
  src: string;       // data URL o URL accesible
  xMm: number;       // posición relativa a la esquina superior izquierda
  yMm: number;
  widthMm: number;
  heightMm: number;
  opacity?: number;
  zIndex?: number;
}

interface ChromeConfig {
  enabled: boolean;
  content: JSONContent; // documento TipTap completo
  heightMm: number;     // alto reservado en la página (5–80 mm)
  widthPercent?: number; // % del ancho de página (20–100)
  images?: BandImage[];
}
```

En `documents` y `templates` las columnas `header`/`footer` son **nullable**. Un valor
`null` no significa “vacío”, sino **heredar**; una banda vacía y desactivada se representa
con `enabled: false` y un documento TipTap vacío.

La resolución es pura y compartida (`shared/src/chrome.ts`), de modo que el
servidor exporta exactamente lo mismo que muestra el editor:

```text
documento.header/footer  (si no es null)
        ↓
plantilla.header/footer  (si no es null; se resuelve en vivo por template_id)
        ↓
diseño                   (chromeFromDesign(tokens))
        ↓
valores por defecto      (DEFAULT_DESIGN_TOKENS)
```

`resolveChrome()` devuelve `ResolvedChrome`: las dos bandas efectivas más
`headerSource`/`footerSource` (`document`, `template` o `design`). El editor usa ese
origen para mostrar **Personalizado** o **Heredado** y para decidir si ofrece
**Usar el heredado**.

El diseño mantiene su formato anterior (`header` JSON con alineación y `footer` de texto
con flags `showPageNumber`/`showTotal`) para no romper datos existentes; además acepta
`heightMm`, `widthPercent` e `images` en ambas bandas. `chromeFromDesign()` lo convierte a
bandas, normaliza las imágenes (`normalizeBandImages`) y aplica los tokens
`{page}`/`{total}`. Los documentos creados desde una plantilla no copian las bandas, por
lo que siguen heredando los cambios del diseño y de la plantilla.

`widthPercent` es el ancho de la banda respecto al ancho de **la página** (20–100). El
valor `100` ocupa la hoja completa y `20` deja la banda centrada con un ancho mínimo. Los
márgenes del cuerpo ya no limitan la cabecera ni el pie: la banda se centra sobre la
página y los márgenes solo se aplican al cuerpo.

La hoja del editor y del HTML se compone en tres zonas de página con
`grid-template-rows: auto 1fr auto`: `.doc-page-top` (membrete + cabecera) se ancla al
borde superior, `.doc-body`/`.doc-body-editor` ocupa el espacio restante con los márgenes
laterales, y `.doc-page-bottom` (pie) se ancla al borde inferior. La cabecera y el pie no
se desplazan con los márgenes; el cuerpo es el único que los usa. En los editores,
`EditorContent` se envuelve en `.doc-body-editor` para que el wrapper y el editor de TipTap
se repartan el espacio restante. El pie queda pegado al borde inferior de la hoja y su
contenido se alinea al fondo de la franja, de modo que aumentar `heightMm` hace crecer la
banda hacia arriba sin separarla del pie. En documentos y plantillas, las bandas
habilitadas se ven también en modo lectura (sin barra de controles); la barra y los
editores TipTap solo se activan al abrir el modo de cabecera/pie.

Las coordenadas de `BandImage` son milímetros relativos a la banda. El editor de diseño
(`DesignEditorView.vue` / `DesignPreview.vue`) usa el mismo sistema que `render.ts` y
`docx.ts`; así la imagen mantiene su posición relativa dentro de la franja en editor, HTML,
PDF y DOCX. Las
imágenes se guardan embebidas como *data URL* (límite de 2 MB en cliente y 3 000 000 de
caracteres en el validador Zod, máximo 20 por banda). Los listados usan
`designTokensForList()` para enviar los tokens sin esas imágenes y evitar JSON
desproporcionados; el detalle del diseño sí las conserva para editarlas.

---

## 5. Autenticación y autorización

### Flujo

```text
POST /api/auth/login
  ├─ verifica scrypt(password, hash)
  ├─ crea access JWT (15 min)  → body { user, accessToken }
  └─ crea refresh opaco (32 B) → cookie httpOnly `sd_refresh` (30 días, hash en BD)

Cliente: guarda accessToken y lo envía como Authorization: Bearer …
Al recibir 401:
  POST /api/auth/refresh (cookie)
    ├─ busca SHA-256 del token, valida expiración/revocación
    ├─ revoca el usado y emite uno nuevo (rotación)
    └─ devuelve nuevo accessToken
  reintenta la petición original una vez

POST /api/auth/logout → revoca refresh + borra cookies
```

Detalles de implementación:

- `jose` firma HS256 con `JWT_ACCESS_SECRET`; el payload incluye `sub`, `role`, `email`.
- El refresh token se guarda **hasheado** (SHA-256) y se compara por índice único.
- `authenticate()` en `lib/auth-guard.ts` valida el header y consulta `users.is_active` y
  `users.role` en cada petición, de modo que una baja o cambio de rol en SVA surte efecto
  sin esperar a que expire el access token.
- Cookies `sd_access` y `sd_refresh`: `httpOnly`, `sameSite=lax`, `secure` si
  `NODE_ENV=production`, `path=/`. El cliente envía además el Bearer en cada petición.
- **Sesión**: `refresh_tokens.session_id` es estable durante las rotaciones del refresh
  token y viaja como `sid` en el access token. `authenticate` consulta la sesión en cada
  petición, por lo que un logout, una baja o un login único la cortan al instante. La
  inactividad se mide con `last_activity_at`: la web la actualiza con
  `POST /api/auth/activity` (latido de actividad real, no el sondeo de la bandeja); las
  apps la actualizan con sus peticiones autenticadas. `SESSION_IDLE_MINUTES`,
  `SESSION_MAX_HOURS` y `SINGLE_SESSION_SCOPE` definen la política. La app Token mantiene
  su propia sesión para que entrar a la web o a Firma no invalide el segundo factor.
- Contraseñas: `scrypt` con sal de 16 bytes y clave derivada de 64 bytes; formato
  `scrypt$<sal base64>$<hash base64>`, comparación con `timingSafeEqual`.

### Integración con SVA (registro único de usuarios)

SVA es la única fuente de identidad. SirpefOffice **no crea ni edita usuarios** cuando
`AUTH_MODE` es `hybrid` o `sva`: mantiene una proyección automática en `users` porque
`documents.owner_id`, `document_shares.user_id` y el resto de FKs apuntan a ella.

```text
SVA: admin crea usuario + asigna sistema SirpefOffice + rol
        │
        ├─ POST /auth/sync (key_backend) → sync al arrancar y cada 10 min
        │     └─ upsert por sva_uuid, desactiva los que ya no están
        │
        └─ POST /auth/system/session (SVA-TOKEN + api_key) → POST /api/auth/sva
              └─ upsert + sesión local (sd_access + sd_refresh)
```

- `users.sva_uuid` enlaza la identidad; el correo solo se usa para enlazar filas
  heredadas. Una fila local nunca se borra: se desactiva (`is_active=false`).
- `POST /auth/system/session` es el contrato servidor-a-servidor: recibe
  `{ api_key, token }`, valida el sistema por `key_backend`, la sesión del usuario y
  su asignación en `configUsers`, y devuelve `{ system, user }` con el rol del sistema.
  SirpefOffice lo consume desde `POST /api/auth/sva`.
- El rol global sale de `configUsers.is_admin` (`true → admin`, `false → member`),
  no de `users.isAdmin` de SVA.
- `AUTH_MODE`: `local` (solo cuentas locales), `hybrid` (SVA manda y se conserva el
  admin local de emergencia) y `sva` (login local deshabilitado).
- El sync no desactiva a nadie si SVA no responde. Un usuario reasignado conserva
  sus documentos y comparticiones al reactivarse por `sva_uuid`.
- `POST /api/auth/sva/sync` (admin) y `npm run sva:sync` fuerzan la sincronización.

### Permisos

| Nivel | Quién | Puede |
| --- | --- | --- |
| `owner` | `documents.owner_id` | Editar, compartir, borrar, restaurar. |
| `editor` | fila en `document_shares` | Editar contenido y datos. |
| `viewer` | fila en `document_shares` | Leer y ver el historial. |
| `admin` | `users.role` | Gestionar usuarios y configuración de IA; no accede a documentos ajenos por rol. |

`assertDocument(userId, id, minimum)` resuelve el permiso y lanza `404`/`403`. Los listados
filtran por `scope=all|mine|shared`. La exportación exige tres comprobaciones en el
servidor (`assertExportAccess`):

1. El documento tiene una **firma sellada vigente** (`document_signatures.status =
   'sealed'`). Sin firma no exporta nadie, ni el administrador ni un borrador.
2. El usuario tiene permiso (`canExportDocument`). En un memo sellado solo puede
   exportar un **administrador aprobador o destinatario**. El asistente ya no exporta:
   la antigua opción `allow_sender_export` queda como histórico.
3. La **sesión web actual** tiene un desbloqueo vivo, obtenido al escanear un QR con el
   teléfono de firma. El desbloqueo está ligado a `document_export_unlocks.session_id` y
   se consume con una única descarga.

La misma regla protege el HTML completo (`GET /api/documents/:id/html` sin `preview=1`),
las versiones del historial y la vista de impresión. El visor PDF de la app móvil es
solo lectura y no pasa por el guard de exportación.

La **vista previa dentro de la app** no es una exportación y queda disponible para
cualquier lector: `?embed=1` (miniaturas de las tarjetas) y `?preview=1` (vista previa
del editor, del visor y del historial de versiones).

#### Desbloqueo de exportación

La web crea una fila en `document_export_unlocks` con un token de un solo uso (solo se
guarda su SHA-256) y lo dibuja como QR `sirpef://export-unlock?t=...`. La app Firma lo
escanea, valida que pertenece al mismo usuario y lo canjea con su sesión nativa. El
servidor marca `unlocked_at` y `grant_expires_at`, publica `export.unlock.granted` y la
web muestra los formatos. La descarga consume `consumed_at`; para otra copia hay que
escanear un QR nuevo. El QR caduca a los dos minutos.

### Estado del documento

El estado solo lo cambia a mano un **administrador** (`PATCH /api/documents/:id` con
`status`). El servidor responde `403` a cualquier otro rol y la interfaz muestra el
estado como una etiqueta con candado, sin aspecto de control. Los estados que dependen
del flujo de bandeja (`Enviado`, `Aprobado`, `Rechazado`, `Anulado`) los asigna el propio
flujo, no una edición manual.

---

## 6. Motor de renderizado

`backend/src/lib/render.ts` es el corazón de la fidelidad documental.

### 6.1 Interpolación

```ts
interpolateDoc(content, values)
  ├─ recorre el árbol ProseMirror
  ├─ en cada nodo de texto reemplaza {{clave}} por formatValue(valor, tipo)
  ├─ soporta rutas anidadas: {{cliente.nombre}}, {{items.0.descripcion}}
  └─ tablas repetidoras: si una fila contiene {{items.0.campo}},
     se clona por cada elemento de `items` y se reemplaza el índice
```

`formatValue` aplica formato local (`es-PE`): fechas `dd/mm/aaaa`, números con separador
de miles, importes con símbolo, booleanos como “Sí/No”, y `—` para valores vacíos.

Además de las variables de la plantilla, el render inyecta la variable de sistema
`{{numero_documento}}` con el `doc_number` del documento. Está disponible en el cuerpo,
la cabecera y el pie, y se rellena automáticamente al crear el documento; su clave está
reservada en `variableDefSchema`. Para compatibilidad, si la plantilla define `numero`,
el alta del documento precarga ese campo con el correlativo.

Para las vistas previas de plantillas, `sampleValues(schema)` genera valores de muestra
sin persistir nada: usa el valor por defecto si existe o un texto entre comillas angulares
(`«Etiqueta»`), con fechas, importes, opciones y filas de tabla de ejemplo. Así se ve la
plantilla con contenido representativo sin pedir datos al usuario.

### 6.2 HTML de documento (`buildDocumentHtml`)

Genera un documento completo y autocontenido:

- Variables CSS derivadas de `DesignTokens` (`--doc-font`, `--doc-leading`, `--doc-primary`,
  `--page-w`…). `lineHeight` es global por diseño y los títulos conservan `line-height: 1.25`.
- `@font-face` de **Georama** con los WOFF2 de `@fontsource/georama` incrustados en base64;
  el HTML es autocontenido y no consulta Google Fonts.
- Reglas `@page` para impresión y `.doc-page` para pantalla (fondo gris + sombra).
- Membrete (`letterhead`), logotipo (`logo.dataUrl`) y bandas de cabecera/pie ya
  resueltas con `renderChromeHtml()`.
- Variables `{{clave}}` interpoladas en las bandas y en el cuerpo; `{page}`/`{total}` se
  convierten en spans `pageNumber`/`totalPages` (en PDF se delega en las plantillas de
  `headerTemplate`/`footerTemplate` de Puppeteer).
- En modo `screen` la hoja es continua y las bandas se muestran una vez; `{page}`/`{total}`
  se sustituyen por `1`/`1`. La página es una columna flexible con el cuerpo en
  `flex: 1`; el pie queda anclado al borde inferior. El pie de la hoja (`doc-footer-band`)
  alinea su contenido al fondo para que el alto crezca hacia arriba.
- Modos `screen` (vista previa) y `print`/`forPdf` (sin márgenes duplicados ni sombra).
- `embed: true` elimina fondo, padding, margen y sombra de la hoja y fija `.doc-page` al
  alto real de la página; `.doc-body` se recorta con `overflow: hidden` para que la
  cabecera y el pie permanezcan visibles aunque el contenido supere una página. Es un
  recorte exclusivo de miniaturas: el HTML completo, el editor, el PDF y el DOCX conservan
  todo el contenido.
- `watermark` pinta la capa `.doc-watermark` en cada hoja física (texto en
  diagonal). Se activa según el estado del documento: **«ANULADO»** para
  `cancelled` y **«RECHAZADO»** para un rechazo definitivo (`rejected`). Aparece
  igual en la vista previa, las miniaturas, el HTML descargado y el PDF. En DOCX
  se traduce a una `TextWatermark` nativa de Word en la cabecera.

La paginación (`backend/src/lib/paginate.ts`) mide con Chrome el alto **real** de
`.doc-body`: fija la hoja al alto físico y lee la fila `1fr`, así descuenta cabecera,
pie y la franja de 5 mm reservada para la firma. Una tabla más alta que el cuerpo se
parte por filas (`tableRow`) en trozos que caben en la hoja, repitiendo la fila de
cabecera y sin cortar dentro de un `rowspan`; el editor sigue mostrando la tabla
completa (con aviso), pero la vista previa, el HTML, el PDF y el DOCX reciben los
trozos ya paginados. Los párrafos y las imágenes siguen siendo indivisibles.

**El editor consume ese mismo layout.** `POST /api/documents/:id/layout` recibe el
contenido actual (aún sin guardar), los datos, el título y las bandas resueltas, y
devuelve el `DocumentPageLayout` medido en Chrome: alturas, tops y `pageBlocks`. El
editor aplica esos saltos mediante decoraciones y usa el motor local solo como
respaldo si el endpoint no responde o si una tabla se partió (`supported:false`). La
capacidad del editor se mide de la fila `.doc-page-body` con la hoja fijada al alto
físico, igual que el servidor; así la hoja del editor corta donde corta el PDF.

### 6.3 PDF

`backend/src/export/pdf.ts`:

1. Renderiza el HTML con `forPdf: true`.
2. Lanza Chrome (`CHROME_PATH`) con `puppeteer-core` en modo headless.
3. Espera a `document.fonts.ready` para que las fuentes embebidas (Georama) estén
   disponibles antes de paginar.
4. Calcula los márgenes: si hay bandas, reserva su `heightMm` (más el membrete y el
   logotipo) y activa `displayHeaderFooter`.
5. `page.pdf({ format, printBackground: true, margin, displayHeaderFooter })`.
6. Inyecta `buildPdfHeaderTemplate` / `buildPdfFooterTemplate` con la cabecera/pie
   resueltos y los spans de numeración real. `chromeBandStyle()` aplica `widthPercent`
   sobre el ancho de página. Como Chrome inserta un pequeño margen interno en sus
   plantillas, `pdfChromeOffsetStyle()` desplaza directamente `.doc-chrome` para que la
   cabecera y el pie toquen los bordes reales de la hoja.
7. Devuelve un `Buffer` y registra la versión de exportación.

Concurrencia: se reutiliza una única instancia de navegador y se crea una pestaña por
exportación; si Chrome no está disponible, la API responde con un error explicativo.

### 6.4 DOCX

`backend/src/export/docx.ts` traduce el árbol TipTap a `docx`:

| Nodo/marca TipTap | DOCX |
| --- | --- |
| `heading` 1–4 | `HeadingLevel.HEADING_1…4` |
| `paragraph` | `Paragraph` con estilos del diseño |
| `bulletList` / `orderedList` | `bullet` / `numbering` |
| `table` / `tableRow` / `tableCell` | `Table` con bordes y cabecera coloreada |
| `image` | `ImageRun` desde data URL; si flota, `floating` con `wp:anchor`, `wrapSquare` o `behindDoc` y posición en EMU |
| `bold/italic/underline/strike/code/highlight/color` | `TextRun` con propiedades |
| `blockquote` | Párrafo con sangría y borde |
| `horizontalRule` | Párrafo con borde inferior |

Los márgenes, el tamaño de página, la tipografía y el interlineado provienen de
`DesignTokens`. El estilo `Normal` usa `fontFamily` (nombre corto, p. ej. `Georama`) y
`spacing.line = lineHeight × 240`; DOCX no incrusta el archivo de fuente, por lo que Word
o LibreOffice necesitan tenerla instalada. La cabecera y el pie se generan con
`chromeBlocks()`/`inlineRuns()`: el contenido va en
`Header`/`Footer` y `{page}`/`{total}` se traducen a los campos `PAGE`/`NUMPAGES` de Word.
Cuando la banda no ocupa el 100 % del ancho de página, `chromeBlocksWithWidth()` la
envuelve en una tabla de una celda, sin bordes ni márgenes, del ancho efectivo y centrada;
así la banda puede llegar hasta los bordes de la hoja. Las imágenes globales de banda se añaden con
`bandImageParagraphs()` como dibujos flotantes (`wp:anchor`) con posición absoluta en la
página, desplazadas por `(contentWidthMm - bandWidthMm)/2`, de modo que siguen el mismo
centro que la banda y Word las repite con el encabezado/pie. Para evitar solapamientos,
el exportador reserva el alto de banda y el membrete en los márgenes superior/inferior,
de forma equivalente al PDF; con imágenes de pie añade además un pequeño margen de
seguridad para que el texto no invada el cuerpo.

### 6.5 HTML de exportación

Se genera con `renderToHTMLString` de `@tiptap/static-renderer` dentro de
`buildDocumentHtml`, aplicando el mismo CSS del diseño, sin dependencias externas y con
Georama incrustada en base64: útil para archivar, enviar por correo o publicar sin
Google Fonts.

### 6.6 Resolución de cabecera/pie en exportación

`backend/src/modules/exports/routes.ts` carga el documento, su plantilla y su diseño y
llama a `resolveDocumentChrome()`:

```text
document.header/footer
   └─ si null → template.header/footer
        └─ si null → chromeFromDesign(design.tokens)
             └─ DEFAULT_DESIGN_TOKENS
```

El resultado se pasa a los tres exportadores. En el HTML de una versión histórica se usa
la instantánea de las **sobrescrituras del documento** guardada en `document_versions`.
Si esa versión heredaba la banda, se resuelve con la plantilla y el diseño actuales; para
una fidelidad histórica total habría que guardar también el `ResolvedChrome` en la
instantánea (deuda pendiente).

---

## 7. Frontend

### 7.1 Rutas

| Ruta | Vista | Guarda |
| --- | --- | --- |
| `/login` | `LoginView` | Solo invitados. |
| `/` | `HomeView` | Autenticado. |
| `/documents` | `DocumentsView` | Autenticado. |
| `/documents/:id` | `DocumentEditorView` | Autenticado + permiso. |
| `/templates` | `TemplatesView` | Autenticado. |
| `/templates/:id` | `TemplateEditorView` | Autenticado (edición si owner/admin). |
| `/designs` | `DesignsView` | Autenticado. |
| `/designs/:id` | `DesignEditorView` | Autenticado (edición si owner/admin). |
| `/settings` | `SettingsView` | Autenticado (IA solo admin). |

`AppShell` aporta la navegación lateral, el buscador global y el menú de usuario.

### 7.2 Estado

- **Pinia** solo para sesión (`stores/auth.ts`); los avisos son composables
  (`useToast`, `useNotifications`).
- El estado del editor es local a la vista: `document`, `data`, `schema`, `dirty`,
  `saving`, `version`, `conflict`.
- La vista del editor se **remonta** al cambiar de documento (`App.vue` usa la ruta como
  clave y es una ruta de primer nivel). Por eso, al crear un documento nuevo desde el
  botón **Enviar**, la intención de abrir el diálogo se anota antes en
  `lib/editor-intent.ts` y la recoge la instancia nueva al cargar; si no, el primer clic
  solo crearía el documento y haría falta un segundo clic.
- El editor de Diseño añade estado local para `panelOpen`, `zoom`, `lockAspect` y el
  viewport de la hoja (`canvasViewport`); los tokens siguen siendo la única fuente de
  verdad y se sincronizan con `DesignPreview` mediante `v-model`/eventos.
- Cabecera/pie añade `chromeOpen`, `activeChrome` (`body`/`header`/`footer`),
  `headerConfig`/`footerConfig`, `inheritedChrome` y el flag `syncingChrome`. Los dos
  editores TipTap de banda son independientes del cuerpo y la toolbar trabaja sobre el
  editor activo.
- No hay caché global de documentos: cada vista carga lo que necesita (`api.get`).

### 7.3 Editor TipTap

`createEditorExtensions()` (en `shared`) define el esquema **compartido**:

```ts
StarterKit (heading 1–4, listas, blockquote, codeBlock, horizontalRule, link)
+ ExtendedTable, TableRow, ExtendedTableHeader, ExtendedTableCell
+ ExtendedImage, TextAlign, TextStyleKit, Highlight, Subscript, Superscript
+ Typography, UniqueID, CharacterCount, Placeholder
```

#### Imágenes A+B

`ExtendedImage` extiende el nodo `image` con atributos de presentación:
`width`/`height`, `float` (`none` | `left` | `right` | `behind`), `align`
(`left` | `center` | `right`), `offsetX` y `offsetY`. `imageStyle()` genera un
`style` inline que es la **única fuente de verdad**, de modo que editor, vista
previa, PDF y HTML coinciden sin CSS duplicado.

- **A (maquetación):** tiradores de esquina (`ResizableNodeView` de TipTap),
  tamaños predefinidos y alineación de bloque (izquierda/centro/derecha).
- **B (flotante):** `float:left`/`float:right` con ajuste de texto cuadrado y
  arrastre libre que actualiza `offsetX`/`offsetY`. `behind` se saca del flujo
  (`position:absolute` + `z-index:-1`) para que el texto pase por encima; al
  activarlo se conserva la posición actual de la imagen.
- En DOCX, los modos flotantes se traducen a un ancla (`wp:anchor`) con
  `wrapSquare` (izquierda/derecha) o `behindDoc` (detrás), con posiciones
  convertidas de px a EMU (1 px ≈ 9525 EMU).

La vista de nodo vive en `shared/src/image-node-view.ts` y solo se
instancia en el navegador (`typeof document !== 'undefined'`), por lo que el
renderizador del servidor reutiliza el mismo esquema sin depender del DOM.

#### Tablas

`createEditorExtensions()` sustituye `TableKit` por `ExtendedTable`, `TableRow`,
`ExtendedTableHeader` y `ExtendedTableCell`. Los atributos nuevos son opcionales para no
romper documentos existentes y se comparten entre editor y exportadores:

| Nivel | Atributos |
| --- | --- |
| Tabla | `tableWidth`, `tableAlign`, `borderColor`, `borderWidth`, `borderStyle`, `cellPadding`, `tableBackground` |
| Celda / cabecera | `backgroundColor`, `verticalAlign`, `padding` (además de `colspan`, `rowspan` y `colwidth` de TipTap) |

`ExtendedTable` guarda los atributos como `data-*` y genera variables CSS
(`--sd-table-border`, `--sd-table-padding`, `--sd-table-bg`); el fondo y la alineación de
cada celda se escriben inline. `render.ts` aplica ese mismo HTML al PDF/HTML, por lo que
bordes, padding, fondos y celdas combinadas se ven igual que en el editor.

El ancho de las tablas también se comparte. TipTap guarda `colwidth` en píxeles y, con
`table-layout: fixed`, el navegador ensanchaba la tabla hasta la suma de las columnas
aunque se hubiera pedido el 100 %. `planTableLayout()` decide el reparto en un único sitio:

- columnas con ancho completo → porcentajes y `width: min(100%, Npx)`, de modo que una
  tabla estrecha sigue estrecha y una ancha se ajusta al cuerpo;
- sin anchos guardados → reparto igual en porcentajes;
- anchos parciales (habitual tras arrastrar un solo borde) → `table-layout: auto` con
  `max-width: 100 %`;
- «Automático» → ancho natural, siempre acotado.

`FitTableView` aplica ese mismo reparto al DOM del editor (incluido al arrastrar bordes),
así que la hoja paginada, la vista previa, el HTML y el PDF muestran el mismo ancho. DOCX
normaliza los anchos por su cuenta al ancho real del contenido.

El arrastre en vivo lo controla `TableResizeGuard` (`shared/src/table-resize.ts`), registrado
**antes** del `columnResizing` nativo:

- borde interior: el par «columna arrastrada + vecina» conserva su ancho total, de modo que
  una cede y la otra gana y la tabla no crece;
- borde derecho de la última columna: la tabla puede crecer o encoger, pero nunca más allá
  del ancho útil del cuerpo;
- el gesto no crea transacciones (no dispara autoguardado) y pinta las `<col>` en cada
  `mousemove`, corrigiendo el ancho renderizado por los bordes colapsados;
- al soltar, una sola transacción guarda `colwidth` en todas las celdas con `TableMap`
  (respetando `colspan`/`rowspan`), así que undo y exportaciones parten del mismo estado que
  se ve en pantalla.

La barra contextual (`TableToolbar.vue`) es una segunda fila de la toolbar que aparece
cuando la selección está dentro de una tabla. Usa los comandos de TipTap
(`addRowBefore`/`addRowAfter`, `deleteRow`, `addColumnBefore`/`addColumnAfter`,
`deleteColumn`, `toggleHeaderRow`/`toggleHeaderColumn`, `mergeCells`, `splitCell`,
`setCellAttribute`, `updateAttributes('table')`) y añade la distribución uniforme de
columnas. `TableInsertMenu.vue` ofrece una cuadrícula de 1×1 a 8×8 y la opción de cabecera.

En DOCX, `tableFrom()` traduce `colspan`/`rowspan` a `gridSpan`/`vMerge`, conserva anchos,
alineación, bordes, padding y fondos por celda, y marca las filas de cabecera con
`tblHeader` para que se repitan al cruzar páginas. El fondo de tabla se aplica a cada celda
porque `ITableOptions` de `docx` no expone `shading`.

#### Imágenes globales de cabecera/pie

`DesignEditorView.vue` divide el editor en un panel de ajustes de **400 px** y una **hoja de
trabajo** ampliable. La hoja admite zoom del **35 al 250 %**, “Ajustar ancho”, “100 %”,
desplazamiento con scroll y ocultación del panel. `DesignPreview.vue` se monta en modo
`interactive`, dibuja las franjas de cabecera/pie con guías, ancla el pie al pie real de la
hoja y añade ocho tiradores por imagen. Las esquinas conservan la proporción cuando el
candado está activo; los tiradores laterales estiran libremente. El movimiento y el
redimensionado quedan limitados a la franja.

El panel (`DesignBandImages.vue`) activa la banda, ajusta su alto y ancho, sube hasta **20
imágenes** y muestra miniaturas; al seleccionar una miniatura aparecen los campos
X/Y/ancho/alto para ajustes finos. La franja se dibuja con la relación de aspecto real
(ancho efectivo × `heightMm`) y cada imagen se posiciona con `bandImageStyleMm()` en
milímetros, de modo que la hoja y la vista previa coinciden. El ancho efectivo es
`anchoDePágina × widthPercent / 100`, así que con `100 %` las imágenes pueden ocupar toda
la hoja. Al guardar se persisten esos milímetros
(`BandImage.xMm/yMm/widthMm/heightMm`) y `PageChromeBand` los reutiliza. El servidor replica
el mismo cálculo en `render.ts` (HTML/PDF) y `docx.ts` (anclas flotantes). Las bandas
globales se heredan mediante `resolveChrome()`.

Extensiones propias del cliente:

- `VariableHighlight` (`lib/variable-highlight.ts`): plugin de ProseMirror que decora
  `{{clave}}` con la clase `.doc-var`. Son **decoraciones**, no texto: no se guardan ni se
  exportan.
- Barra de herramientas (`EditorToolbar.vue`): como TipTap 3 no re-renderiza en cada
  transacción, un contador `tick` se incrementa con `transaction`/`selectionUpdate` y los
  `computed` lo referencian para refrescar estados activos (negrita, tabla, alineación…).
- `FindReplacePanel.vue`: recorre los nodos de texto, calcula posiciones absolutas y usa
  `setTextSelection` / `insertContentAt`. El foco **no** se mueve al editor mientras se
  escribe (evita que la búsqueda acabe dentro del documento); “Reemplazar todo” itera de
  atrás hacia delante para no invalidar posiciones.
- `VersionHistoryPanel.vue`: lista versiones, compara contra la actual con diff por
  palabras (`lib/diff.ts`), previsualiza el HTML de una versión y restaura.
- `VariablePanel.vue`: formulario generado por tipo, validación de obligatorios, ayudas
  de IA y botón **Rellenar con IA**.

#### Cabecera y pie

`PageChromeBand.vue` es la banda reutilizable (cabecera/pie) que se monta sobre la hoja
siempre que la banda esté habilitada, también en modo lectura. Recibe el editor TipTap de
esa banda, la configuración efectiva y su origen, y emite `toggle` (mostrar/ocultar),
`height` (alto en mm), `width` (ancho respecto a la página) y `reset` (volver a heredar).
La prop `showBar` oculta la barra de controles cuando no se está editando; en ese caso la
banda queda como vista previa, sin foco ni edición. La prop `own` distingue
“Personalizado” de “Heredado” según el nivel que se está editando, porque en una plantilla
una banda propia también proviene de `template`.

- **Documento**: `headerConfig`/`footerConfig` son la configuración propia o, si no
  existe, la heredada. Al escribir se crea una sobrescritura y se activa la banda
  automáticamente. “Usar el heredado” vuelve a `null` y recarga la banda desde
  `inheritedChrome`.
- **Plantilla**: las bandas se resuelven contra el diseño seleccionado. Al cambiar de
  diseño, `syncInheritedChrome()` actualiza las bandas que no tienen sobrescritura sin
  pisar las personalizadas.
- **Modo lectura**: `showHeaderBand`/`showFooterBand` incluyen las bandas habilitadas
  aunque `chromeOpen` esté cerrado. La hoja recibe `has-chrome-bands`, que activa el
  layout flexible y ancla el pie; los editores de banda se marcan como no editables.
  `onChromeUpdate` ignora las actualizaciones que no provienen de la banda activa para
  que cambiar `editable` no cree una sobrescritura ni marque el documento como sucio.
- La toolbar inserta variables `{{clave}}` y, fuera del cuerpo, los tokens
  `{page}`/`{total}`. El editor activo decide el destino; el foco de la banda actualiza
  `activeChrome`.
- Los títulos y ayudas son explícitos: la cabecera/pie de la plantilla se guarda en la
  plantilla; la del documento se guarda en el documento. El diseño sigue aportando sus
  bandas históricas como último nivel de herencia.

### 7.4 Autoguardado

```text
Cambio en título / datos / editor
        │ markDirty()
        ▼
  debounce 1400 ms ──► save()  (PUT /content con expectedVersion)
        │                        ├─ 200 → version = nueva; dirty = false
        │                        └─ 409 → conflict = true (aviso al usuario)
        ▼
  indicador: "Guardando…" → "Guardado ahora mismo"
```

`beforeunload` avisa si hay cambios pendientes. Al salir de la ruta se fuerza un guardado.
El botón **Guardar punto de control** envía `checkpoint: true` y crea una versión `manual`.
El editor de plantillas usa guardado manual (botón **Guardar**), pero incluye las bandas
de cabecera/pie en el mismo `PATCH` y versiona la instantánea completa.

### 7.5 Vista previa

**Documentos.** El botón del ojo guarda si hay cambios y pide
`GET /api/documents/:id/html?preview=1` (vista previa dentro de la app, sin exigir
permiso de exportación); el HTML se muestra en un `<iframe sandbox srcdoc>`. Si el
usuario edita datos con la vista previa abierta, un *debounce* de 900 ms vuelve a guardar
y refrescar el iframe. Esto da una previsualización casi en vivo sin duplicar el motor de
render en el cliente.

Las tarjetas de **Documentos** usan
`DocumentPreview.vue`: piden `GET /api/documents/:id/html?embed=1` con carga diferida
(`IntersectionObserver`), cachean el HTML por `id`/versión/`updatedAt` del documento y
`designUpdatedAt` (para invalidar la caché si cambian las imágenes globales), y muestran
`DocumentThumbnail` como *fallback* si la petición falla. Así el listado enseña el
documento real, no una miniatura genérica, y el número de iframes se limita a las tarjetas
visibles.

**Plantillas.** `TemplatePreview.vue` pide `GET /api/templates/:id/preview` con
`embed=1` y muestra el HTML a escala dentro de la tarjeta de la lista. El endpoint acepta
`designId=<uuid>` para previsualizar un diseño alternativo y `designId=none` para
**Sin diseño**. Los resultados se cachean en memoria por plantilla/diseño/versión y fecha
de actualización del diseño. En el editor de plantilla, el botón del ojo envía el
borrador actual a `POST /api/templates/preview` (sin guardar ni versionar) y muestra el
HTML a pantalla completa.

Al crear una plantilla, `NewTemplateDialog.vue` carga los diseños con `GET /api/designs`
y muestra `DesignPreview` para cada uno. Al confirmar navega a `/templates/new?designId=…`
y `TemplateEditorView` aplica ese diseño antes de mostrar el lienzo. El flujo de creación
de documentos es directo: el selector de modelo del inicio (**Crear documento**), la
píldora de IA y el botón **Usar** llaman a
`POST /api/documents` con `templateId` y abren el editor.

La vista previa usa una hoja continua: la cabecera y el pie aparecen **una vez** en su
posición natural, el pie queda **anclado al borde inferior** y `{page}`/`{total}` se
muestran como `1`/`1`. La repetición en cada página y la numeración real solo se producen
al exportar PDF/DOCX.

### 7.6 Canal de eventos en tiempo real

La bandeja, el listado de documentos y el editor abierto se actualizan sin recargar.
Cuando un envío se crea, se aprueba, se rechaza o se cancela, el navegador recibe un
aviso y refresca solo lo que corresponde. En Android, el mismo canal mantiene la lista de
pendientes y recibidos al día mientras la app está abierta.

**Servidor** (`backend/src/modules/realtime/`):

- `routes.ts` expone `GET /api/ws`. El handshake se autentica con la cookie httpOnly
  `sd_access`, con `Authorization: Bearer` (app Android) o, como alternativa, con
  `?token=`. El origen se comprueba a mano (CORS no aplica al handshake) y el estado de
  la cuenta, en la base local. Sin sesión se cierra con **4401**; con un origen no
  permitido, con **4403**.
- `hub.ts` mantiene las conexiones agrupadas por usuario, reparte cada evento solo a sus
  destinatarios, manda un *ping* cada 30 s para detectar conexiones muertas y comprueba
  cada 5 min que las cuentas de los conectados sigan activas.
- `events.ts` publica con `pg_notify` en el canal `sirpefoffice_realtime` y lanza el push
  en segundo plano. Se usa PostgreSQL y no un emisor en memoria porque los scripts de la
  aplicación (demo, humo, siembra) escriben directamente en la base: con un emisor en
  memoria sus cambios no llegarían al navegador. La escucha usa una conexión propia,
  aparte del pool de consultas, y se reintenta sola si la base no está lista.
- `documentAudience()` calcula propietario + filas de `document_shares`. Los
  destinatarios de un envío y los administradores que deben aprobarlo reciben su fila en
  la transacción, así que entran en la audiencia sin consultas extra.

**Cliente web** (`frontend/src/composables/useRealtime.ts`): una única conexión por
sesión, abierta en el componente raíz cuando hay sesión y cerrada al cerrarla (no en
`AppShell`, que se remonta en cada ruta). Se reconecta sola con espera creciente y al
volver a la pestaña. Los suscriptores reciben el evento y piden los datos con la API de
siempre: el evento solo dice *qué* ha cambiado, así que no hay dos versiones de la forma
de un mensaje.

- Bandeja: `connection.ready`, `inbox.message.created`, `inbox.message.pending`,
  `inbox.message.approved`, `inbox.result.approved`, `inbox.result.rejected`,
  `inbox.message.cancelled`, `inbox.message.reviewed`, `inbox.message.signed` e
  `inbox.message.annulled`.
- Documento: `document.created`, `document.updated`, `document.deleted`,
  `document.restored`, `document.shared`, `document.unshared` y `document.locked`.

El payload **nunca** incluye el JSON de TipTap: PostgreSQL limita `NOTIFY` a unos 8 KB.

**Proxy.** El canal viaja por `/api/`, así que el proxy de producción tiene que reenviar
el *upgrade*: Nginx necesita `proxy_set_header Upgrade` y `proxy_set_header Connection`
(ya está en `deploy/nginx/`), Caddy lo hace solo y el proxy de Vite necesita `ws: true`.

Verificación: `npm run smoke:realtime` (handshake, aislamiento, evento de documento,
envío, aprobación y firma) y `npm run smoke:realtime:proxy`.

### 7.7 Notificaciones dentro y fuera de la app

**Dentro**:

- `NotificationBell.vue` muestra el aviso flotante y agrupa los seguidos.
- `NotificationCenter.vue` añade el historial local por usuario (50 avisos), insignia de
  no leídos, marcar leído y limpiar.
- `useNotifications.ts` ignora las acciones del propio usuario y decide si abre la
  bandeja o el documento.
- Si la pestaña no está visible, se lanza un aviso del sistema. Si el navegador tiene
  Web Push activo, lo gestiona el service worker para no duplicar.

**Fuera**:

- Web Push: `frontend/public/sw.js` + `manifest.webmanifest`; VAPID en el servidor;
  tabla `push_subscriptions`; endpoints `/api/notifications/*`.
- Android: FCM con `SirpefMessagingService`; sin `google-services.json` el código queda
  inactivo pero la app compila. El WebSocket sigue funcionando con la app abierta.

Detalle operativo y límites en [`NOTIFICACIONES.md`](./NOTIFICACIONES.md) y
[`FIREBASE.md`](./FIREBASE.md).

Verificación: `npm run smoke:push` (alta/baja de suscripciones) y `npm run smoke:bell`
(campana real en Chrome).

---

## 8. Asistente de IA

### 8.1 Configuración

- Tabla `app_settings` (`key = 'ai'`): `{ provider, baseUrl, model, temperature, maxTokens, apiKey }`.
- Prioridad: **BD > variables de entorno**. `GET /api/ai/status` devuelve
  `{ configured, provider, model }`; `GET/PUT /api/ai/settings` nunca serializa `apiKey`
  (solo `hasApiKey`).
- `POST /api/ai/test` hace una llamada mínima al proveedor y mide latencia.

Límites de la llamada, en variables de entorno:

| Variable | Valor | Por qué |
| --- | --- | --- |
| `AI_TIMEOUT_MS` | `120000` | Las APIs alojadas responden en segundos; un tope corto evita esperas eternas. |
| `AI_LOCAL_TIMEOUT_MS` | `600000` | Un modelo local (Ollama) redacta un documento entero en minutos, sobre todo sin GPU. |
| `AI_NUM_CTX` | `8192` | **Ollama usa 4 096 por defecto y recorta el prompt por delante**: el modelo pierde el prompt de sistema y el cuerpo de la plantilla. Se envía como `options.num_ctx`. |

El `fetch` de Node corta a los 5 minutos por su cuenta, así que las llamadas a IA usan un
`Agent` de undici con `headersTimeout`/`bodyTimeout` de 15 minutos; el límite real de cada
llamada lo marca su `AbortSignal`.

### 8.2 Rellenado de variables

```text
POST /api/documents/:id/ai/generate  { overwrite?: boolean }
  ├─ carga documento + esquema de variables + valores actuales
  ├─ construye un prompt con: tipo de documento, título, variables (key, label, type,
  │  required, description, aiHint) y valores ya presentes
  ├─ exige JSON estricto { "clave": "valor", … }
  ├─ normaliza/coacciona tipos (fechas ISO, números, importes, booleanos, tablas)
  ├─ mezcla solo las claves del esquema (nunca inventa campos)
  ├─ guarda data + nueva versión (`kind = 'ai'`) y devuelve { data, filled, version }
  └─ el cliente actualiza `version` para no provocar un 409
```

El cuerpo y el formato del documento **no se modifican** en esta ruta: la IA solo rellena
el formulario.

### 8.3 Asistente de redacción

El asistente es **sin estado en el servidor**: el cliente envía el historial y el estado
actual en cada turno, y el servidor devuelve una propuesta completa sin guardarla.

```text
POST /api/templates/:templateId/ai/draft
POST /api/documents/:id/ai/draft
POST /api/templates/:templateId/ai/draft/stream   (NDJSON)
POST /api/documents/:id/ai/draft/stream           (NDJSON)

  { messages: [{ role: 'user'|'assistant', content }], current?: { title, description, content, data },
    useExamples?: boolean, expectedVersion?: number }
  → { reply, document: { title, description, content, data }, questions, warnings, model }
```

- `templates` exige acceso de uso y plantilla activa; `documents` exige permiso de edición,
  documento mutable y, si llega `expectedVersion`, coincidencia (409 si no).
- **El modelo no devuelve TipTap**: responde
  `{ reply, title, description, body, data, questions, warnings }`, donde `body` es la prosa
  del cuerpo en texto plano. Antes devolvía el documento completo, así que cambiar una frase
  costaba regenerar ~2 000 tokens JSON (más de un minuto con un modelo local). Ahora cuesta
  ~300 y el mismo cambio baja a ~10 s.
- El servidor compone la hoja: parte del contenido actual, localiza el cuerpo (por el
  marcador `{{clave}}` o por el texto que se escribió la vez anterior) y sustituye solo esa
  región por párrafos. El resto de la plantilla (tablas, firmas, cabecera) no se toca.
  Se descartan las líneas del cuerpo que repiten literalmente una línea fija de la hoja.
- `data` se mezcla **solo** con variables del esquema y se elimina la clave reservada del
  número correlativo. Un valor con forma de hueco (`[Nombre del entregador]`) se descarta.
- El prompt incluye la **fecha de hoy** (para «hoy»/«el lunes»), el tipo de documento, el
  esquema de variables, un **esqueleto** de la hoja, el texto actual del cuerpo y, si los
  hay, extractos de documentos aprobados como muestra de estilo.
- **Salidas estructuradas**: con Ollama se envía el esquema JSON de la respuesta como
  `format`, con todas las variables descritas y marcadas como obligatorias. Es lo que evita
  que un modelo pequeño devuelva `data` vacío o invente campos.
- Si el modelo devolviera `content` (documento TipTap completo, camino heredado), se sanea
  con `sanitizeAiContent` (`shared/src/ai.ts`): solo nodos permitidos, sin imágenes, HTML ni
  atributos arbitrarios, y los bloques mal anidados se reubican (`normalizeStructure`) para
  que `setContent` no los rechace.
- Las variables del correlativo (`numero_documento` y la `numero` propia de muchas
  plantillas) **no cuentan como campos vacíos**: las asigna la serie al aprobar y el
  redactor tiene instrucción de no escribirlas, así que avisar de ellas sería un falso
  positivo en todos los memorándums.
- Las rutas `/stream` responden `application/x-ndjson` con
  `{type:'progress',chars}` mientras el modelo escribe y `{type:'result',result}` o
  `{type:'error',error}` al final. Usan `reply.hijack()`; la sesión, los permisos y el
  versionado se validan **antes** de abrir el flujo, así que sus errores salen como JSON
  normal.
- `POST /api/templates/:id/ai/style` analiza hasta 3 documentos aprobados del usuario y devuelve un perfil de estilo editable; el editor lo guarda con el PATCH normal de la plantilla.
- El cliente aplica la propuesta al editor y el guardado sigue el flujo normal (incluido el
  versionado optimista). No se consume número: el correlativo se asigna al aprobar.

Si el proveedor no está configurado, las rutas responden `400 AI_NOT_CONFIGURED` y la UI
oculta el asistente (`aiConfigured === false`).

### 8.4 Elección de plantilla desde el panel de trabajo

La barra del panel de trabajo (`AiPromptBar`) permite escribir el encargo en lenguaje
natural: la IA elige la plantilla y el editor abre el asistente con ese primer mensaje.

```text
POST /api/ai/choose-template  { prompt }
  → { templateId, templateName, docType, reason, source: 'unica' | 'ia' | 'heuristica' }
```

- Solo entran plantillas **activas** y visibles para el usuario (propias, compartidas con
  él o compartidas con todo el mundo), con la misma regla que el listado de plantillas.
- Con una sola candidata no se consulta al modelo (`source = 'unica'`). Con varias, el
  modelo recibe id, nombre, tipo, descripción e instrucciones y responde un JSON con
  `templateId`; la elección se valida contra la lista.
- Si el JSON es inválido o el id no existe, se resuelve por palabras clave (sinónimos por
  `docType`, nombre y descripción). Sin proveedor configurado siempre se usa esa heurística.
- El encargo se guarda en `sessionStorage` bajo el identificador de la conversación y el
  editor lo envía una sola vez al montarse: no viaja en la URL ni sobrevive a una recarga.

### 8.5 Proveedores

| Proveedor | Endpoint | Notas |
| --- | --- | --- |
| `openai` | `POST {baseUrl}/chat/completions` | Compatible con Azure, OpenRouter, LM Studio, vLLM… |
| `anthropic` | `POST https://api.anthropic.com/v1/messages` | Cabecera `anthropic-version`. |
| `gemini` | `POST …/v1beta/models/{model}:generateContent` | `responseMimeType: application/json`. |
| `ollama` | `POST {baseUrl}/api/chat` | `format: <esquema JSON>` (salidas estructuradas) o `'json'`; sin clave. |

Todas las llamadas tienen *timeout* y errores normalizados (`AI_TIMEOUT`, `AI_PROVIDER_ERROR`,
`AI_UNREACHABLE`, `AI_EMPTY`, `AI_BAD_RESPONSE`).

#### Nodos de IA locales (túnel)

Un usuario puede poner la GPU de su equipo en lugar de la del servidor. El registro está en
`ai_nodes` (`user_id`, `name`, `token_hash`, capacidades y `revoked_at`); el token se muestra
una sola vez y se guarda hasheado.

```text
Chrome → API → (WebSocket saliente) → agente en la PC → Ollama en Docker
```

- El agente se conecta a `GET /api/ai/node` con `Authorization: Bearer <token>` y solo deja
  pasar `/api/chat` y las consultas de estado (`/api/version`, `/api/tags`, `/api/ps`).
  El handshake tiene su **propio cupo de rate limit** (600/min): un reinicio del servidor
  hace reconectar a varios agentes a la vez y no deben chocar con el límite de la API.
- El servidor le envía el **mismo cuerpo** que enviaría a Ollama y recibe el NDJSON: el parseo,
  el saneado, las conversaciones y la auditoría no cambian.
- `loadConfig(actor)` adjunta el nodo conectado del usuario y normaliza el proveedor a
  `ollama`; si el modelo configurado no está instalado en ese equipo, elige el más capaz
  (`14b` antes que `7b`).
- El registro de conexiones vive en memoria del proceso (`modules/ai/nodes/registry.ts`) y
  admite **un trabajo por equipo**. `AI_NODE_ENABLED=false` lo desactiva.
- Si el equipo se apaga, la llamada falla con `AI_NODE_OFFLINE` y, si hay proveedor del
  servidor, se **reintenta una vez** allí (`AiConfig.fallback`); si no, la interfaz ofrece el
  modo manual.
- El administrador ve el inventario completo en `GET /api/ai/nodes/all` y el dueño puede
  **rotar el token** (`POST /api/ai/nodes/:id/token`, cierra la conexión actual).
- Cada uso del equipo queda en `activities` como `ai_node_used` con `nodeId`, `nodeName`,
  `model` y `task`. No se guardan prompts ni respuestas.
- Las capacidades (`gpu`, `vram_gb`, `tokens_per_second`) son un **auto-reporte**: sirven para
  elegir equipo y mostrar estado, no como permiso.

Con más de una instancia de API haría falta sticky routing o un registro compartido: el
socket solo existe en la instancia que lo aceptó.

### 8.6 Modo consulta

Preguntas en lenguaje natural sobre los documentos: «¿cuáles son mis últimos 5 documentos?»,
«¿cuántos certificados hice este mes?», «evolución mensual por tipo», «tiempo medio de
aprobación por plantilla», «compara este mes con el anterior».

El modelo **no escribe SQL ni ve la base**. Devuelve un **plan** validado y el servidor lo
ejecuta con Drizzle:

```text
POST /api/ai/ask  { question?, history?, plan?, filters?, conversationId? }
  → { answer, filters, applied, plan, view, total, groups,
      results: [{ id, title, docType, status, docNumber, updatedAt }],
      dashboard, chart: { kind, title, unit, categories, keys, series } | null,
      insights: string[], clarification, suggestions, conversationId }
```

```ts
interface AiAskPlan {
  mode: 'count' | 'list' | 'search' | 'aggregate' | 'compare' | 'clarify';
  filters: AiAskFilters;              // scope, tipo, estado, fechas, texto, destinatario…
  metrics: ('count' | 'approval_hours' | 'approval_rate')[];
  dimensions: ('docType' | 'status' | 'template' | 'recipient' | 'month' | 'week' | 'owner')[];
  bucket: 'day' | 'week' | 'month' | null;
  compare: 'previous_period' | 'previous_month' | 'previous_year' | null;
  chart: 'kpi' | 'bar' | 'line' | 'donut' | 'comparison' | 'table';
  sort: { by: 'value' | 'label'; dir: 'asc' | 'desc' };
  limit: number;
  clarification: { question: string; options: string[] } | null;
}
```

1. **Valida** el plan de forma tolerante: un `limit` fuera de rango se recorta, un estado
   inventado se descarta y cada campo inválido cae a su valor por defecto. Las expresiones de
   calendario («este mes», «el mes pasado»…), los posesivos y las dimensiones explícitas
   («por tipo») se corrigen con reglas deterministas, sin depender del modelo.
2. **Ejecuta** con la visibilidad del usuario (propias o compartidas) y el `dateField` elegido:
   `created` («hice», «creé») o `updated` («toqué», «modifiqué»). «Dirigidos a X» busca en las
   claves de persona de las plantillas sin distinguir tildes.
3. **Construye** el gráfico (`chart`) y los **insights** (peso del top, deltas del periodo
   anterior) desde las filas reales: las cifras nunca salen del texto del modelo.

`backend/src/modules/ai/analytics.ts` es el motor: agrupa por dimensión, calcula métricas de
aprobación y series temporales, y elige el gráfico. Un plan sin dimensión devuelve un KPI; uno
con dimensión devuelve barras, línea, dona o tabla. Si el modelo pide un gráfico sin sentido, el
servidor lo corrige. Si falta información, `mode = "clarify"` devuelve una pregunta y opciones.

**Camino determinista.** `POST /api/ai/ask` acepta también `plan` o `filters` ya resueltos (chips,
barras, informes guardados): el servidor los ejecuta **sin llamar al modelo**, incluso sin
proveedor configurado. `POST /api/ai/run` ejecuta un plan aislado sin crear conversación.

**Historial.** Cada turno se guarda en `ai_conversations` + `ai_conversation_messages`, con el
plan de la respuesta. `GET /api/ai/conversations/:id` reconstruye las respuestas ejecutando de
nuevo el plan, así que **respeta los permisos actuales**. La interfaz es `/consulta/:id`
(recargable) con panel lateral para buscar, renombrar y borrar. Las conversaciones son privadas:
una ajena responde 404.

**Informes.** `POST /api/stats/charts` guarda un plan con título; se ejecuta de nuevo al abrirlo
(`/ai/run`), nunca guarda cifras. La vista de Estadísticas los lista en «Informes guardados».

Si el modelo no devuelve un JSON utilizable, se cae a una búsqueda por texto. En la interfaz,
**Redactar / Consultar** en la barra del inicio abre el chat; los documentos son tarjetas que
abren el editor y las barras del gráfico refinan la consulta.

---

## 9. API

Base: `/api`. Autenticación: `Authorization: Bearer <accessToken>` salvo en login/refresh.

| Método | Ruta | Descripción |
| --- | --- | --- |
| `GET` | `/health` | Estado del servicio. |
| `GET` | `/ws` | Canal de eventos en tiempo real (WebSocket). Autentica con cookie, `Authorization: Bearer` o `?token=`; ver 7.6. |
| `GET` | `/notifications/public-key` | Clave pública VAPID para Web Push. |
| `POST` | `/notifications/subscribe` | Alta/actualización de una suscripción web o token FCM. |
| `POST` | `/notifications/unsubscribe` | Baja de la suscripción del dispositivo. |
| `POST` | `/notifications/test` | Aviso de prueba al usuario actual. |
| `POST` | `/auth/register` | Registro; el primer usuario del sistema es `admin`, el resto `member`. |
| `POST` | `/auth/login` | Login; devuelve usuario + access token y cookie refresh. |
| `POST` | `/auth/refresh` | Rota el refresh token y emite un access nuevo. |
| `POST` | `/auth/logout` | Revoca la sesión. |
| `GET/PATCH` | `/auth/me` | Perfil; permite cambiar nombre, avatar y contraseña. |
| `GET` | `/auth/users` | Lista de usuarios (para compartir). |
| `GET/POST` | `/documents` | Listado con filtros y creación desde plantilla (`designId` omitido = heredar; `null` = sin diseño). |
| `GET/PATCH/DELETE` | `/documents/:id` | Detalle (incluye `header`/`footer`, `chrome` e `inheritedChrome`), metadatos/estado, borrado. |
| `PUT` | `/documents/:id/content` | Guardado con versión esperada; acepta `header`/`footer` (`null` = heredar). |
| `GET` | `/documents/:id/versions` | Historial. |
| `GET` | `/documents/:id/versions/:version` | Contenido de una versión. |
| `GET` | `/documents/:id/versions/:version/html?embed=1` | HTML de una versión; `embed=1` lo prepara para miniaturas. |
| `POST` | `/documents/:id/restore/:version` | Restaura (crea versión `restore`). |
| `POST` | `/documents/:id/duplicate` | Duplica el documento accesible como borrador propio (sin número, firmas, mensajes ni comparticiones). |
| `POST/DELETE` | `/documents/:id/shares[/:userId]` | Compartir / revocar. |
| `GET` | `/documents/:id/activity` | Actividad. |
| `GET` | `/documents/:id/html?embed=1` | Documento renderizado con datos; `embed=1` lo prepara para miniaturas (cualquier lector). |
| `GET` | `/documents/:id/html?preview=1` | Vista previa dentro de la app (cualquier lector). |
| `GET` | `/documents/:id/html` | Documento completo: exige firma sellada, permiso y desbloqueo por QR. |
| `GET` | `/documents/:id/export-access` | Estado de exportación de la sesión: firmado, permitido, desbloqueable, desbloqueado y teléfono activo. |
| `POST` | `/documents/:id/export-unlock` | Crea el QR de un solo uso y devuelve su imagen y caducidad. |
| `DELETE` | `/documents/:id/export-unlock/:requestId` | Cancela un QR pendiente. |
| `GET` | `/documents/:id/export/:format` | `pdf`, `docx`, `html`. Exige firma sellada, permiso y desbloqueo por QR de la sesión web. |
| `GET` | `/inbox?scope=received\|sent\|approved\|rejected&filter=all\|pending\|sent&status=all\|pending_approval\|sent\|rejected\|cancelled` | Bandeja paginada. `sent` incluye los envíos propios, los memos aprobados/rechazados por el usuario y los que él mismo anuló. `filter` solo aplica a `received`; `status` solo a `sent`. `pending` requiere administrador. |
| `GET` | `/inbox/unread-count` | Contadores de no leídos, pendientes de aprobación y resultados propios sin ver, con desglose `sections` (Recibidos, Enviados, Aprobados, Rechazados) y el último resultado. |
| `GET` | `/inbox/:id` | Detalle del mensaje, destinatarios y memo adjunto. |
| `POST` | `/inbox` | Crea el envío en `pending_approval` para todos los roles, incluido `admin`. |
| `POST` | `/inbox/:id/approve` | Deshabilitado en la web: responde `409 WEB_APPROVAL_DISABLED`. |
| `POST` | `/inbox/:id/reject` | Deshabilitado en la web: responde `409 WEB_REJECT_DISABLED`. |
| `POST` | `/mobile/inbox/:id/reject` | Rechaza con motivo desde la app. Acepta `allowEdit`. |
| `POST` | `/inbox/:id/cancel` | El remitente cancela un envío pendiente. |
| `POST` | `/inbox/:id/annul` | Deshabilitado en la web: responde `409 WEB_ANNUL_DISABLED`. |
| `POST` | `/mobile/inbox/:id/annul` | El aprobador anula con `expectedVersion`, `reason` opcional y código TOTP. Conserva número y bloqueo. |
| `PATCH` | `/inbox/:id` | `read` para el destinatario o `resultRead` para el remitente (aprobado/rechazado visto). |
| `GET` | `/stats/overview?dateFrom=<ISO>&dateTo=<ISO>` | Resumen del espacio (propios + compartidos, mismo criterio que `/documents?scope=all`): totales, plantillas más usadas, actividad mensual y resultados de aprobación. El filtro limita por fecha de creación de documentos, plantillas y diseños; sin fechas abarca todo el histórico. |
| `GET` | `/stats/panel?dateFrom=<ISO>&dateTo=<ISO>&docType=&status=&scope=&templateId=&q=&dateField=` | Panel de un conjunto de documentos: totales, desglose por tipo y estado, actividad mensual y plantillas más usadas. Es el mismo motor que alimenta el dashboard del chat de consulta. |
| `GET` | `/stats/detail?kind=template\|documents\|drafts\|official\|trashed\|stale\|approved\|rejected\|pending&templateId=<uuid\|none>&docType=&status=&dateFrom=<ISO>&dateTo=<ISO>&page=1&pageSize=10` | Documentos detrás de un valor del panel: los de una plantilla o estado, borradores, oficiales, papelera, abandonados, envíos aprobados/rechazados del usuario o cola de pendientes. Cada `kind` replica el criterio de su contador para que el total coincida. |
| `GET/POST` | `/stats/charts` | Informes guardados del usuario (título + plan); el POST crea uno nuevo. |
| `PATCH/DELETE` | `/stats/charts/:id` | Renombrar, reordenar, actualizar el plan o borrar un informe. Ajena ⇒ 404. |
| `GET/POST` | `/templates` | Listado y creación (acepta `header`/`footer` y `numbering`). |
| `GET/PATCH/DELETE` | `/templates/:id` | Detalle con `chrome`/`inheritedChrome` y edición de bandas y numeración. |
| `GET` | `/numbering` | Series de numeración con su último emitido y próximo número (la serie se identifica por su `id`). |
| `PUT` | `/numbering/:seriesId` | Ajusta el número inicial, los dígitos o el reinicio anual; no permite bajar del último emitido. |
| `GET` | `/templates/:id/preview?designId=<uuid\|none>&embed=1` | Vista previa HTML con datos de muestra y diseño opcional. |
| `POST` | `/templates/preview` | Vista previa HTML de un borrador del editor, sin guardar. |
| `POST` | `/templates/:id/clone` | Duplicar. |
| `GET` | `/templates/:id/versions` | Versiones de plantilla. |
| `GET/POST` | `/designs` | Listado y creación. |
| `GET/PATCH/DELETE` | `/designs/:id` | Detalle y edición. |
| `POST` | `/designs/:id/clone` | Duplicar. |
| `GET` | `/ai/status` | ¿Hay IA configurada? |
| `GET/PUT` | `/ai/settings` | Configuración (admin). |
| `DELETE` | `/ai/key` | Borra la clave. |
| `POST` | `/ai/ask` | Modo consulta: interpreta la pregunta como plan y responde con frase, documentos, gráfico e insights. Acepta `plan`/`filters` ya resueltos (sin modelo), `history` y `conversationId`; guarda el turno en el historial. |
| `POST` | `/ai/run` | Ejecuta un plan ya resuelto sin modelo y sin crear conversación (informes guardados). |
| `GET/POST` | `/ai/conversations` | Historial del usuario: lista paginada con búsqueda por título, o conversación vacía nueva. |
| `GET` | `/ai/conversations/:id?before=<ISO>` | Mensajes con las respuestas **reconstruidas** con los permisos actuales; paginación hacia atrás. |
| `PATCH/DELETE` | `/ai/conversations/:id` | Renombrar o borrar (suave) una conversación. Ajena ⇒ 404. |
| `POST` | `/ai/test` | Prueba de conexión. |
| `POST` | `/ai/choose-template` | Elige la plantilla que mejor encaja con un encargo escrito (no crea nada). |
| `POST` | `/documents/:id/ai/generate` | Rellena variables con IA. |
| `POST` | `/templates/:templateId/ai/draft` | Asistente: propone un documento completo desde una plantilla (no guarda). |
| `POST` | `/templates/:id/ai/style` | Deduce un perfil de estilo de documentos aprobados; devuelve el texto sin guardarlo. |
| `POST` | `/documents/:id/ai/draft` | Asistente sobre un documento existente (no guarda; exige `expectedVersion` si se envía). |

Errores uniformes:

```json
{ "error": "CONFLICT", "message": "El documento se modificó en otra sesión",
  "details": { "currentVersion": 7, "updatedAt": "2026-10-22T15:02:11.000Z" } }
```

El handler global (`backend/src/lib/errors.ts`) traduce cada origen de fallo a
un mensaje que el usuario pueda entender. Nunca se devuelve un «error interno
del servidor» genérico: si el fallo no se puede explicar, se devuelve un 500
con una **referencia corta** (`reference`) que permite rastrearlo en el log
del servidor sin filtrar detalles técnicos.

| Origen | HTTP | Código | Mensaje para el usuario |
| --- | --- | --- | --- |
| Validación (Zod) | 400 | `VALIDATION_ERROR` | Nombra los campos: «Datos inválidos: correo (Correo inválido).» |
| Datos repetidos | 409 | `EMAIL_TAKEN`, `DOC_NUMBER_CONFLICT`, `SEND_ALREADY_PENDING`… | «Ya existe una cuenta con ese correo.» |
| Referencia borrada | 409 | `REFERENCED_RECORD_MISSING` | «La operación apunta a un registro que ya no existe.» |
| Body > 25 MB | 413 | `PAYLOAD_TOO_LARGE` | «El contenido enviado supera el límite de 25 MB.» |
| Content-Type inválido | 415 | `UNSUPPORTED_MEDIA_TYPE` | «La petición debe enviarse con contenido JSON.» |
| Demasiadas peticiones | 429 | `RATE_LIMITED` | «Has hecho demasiadas peticiones seguidas. Espera 60 segundos.» |
| Base de datos caída | 503 | `DATABASE_UNAVAILABLE` | «No se pudo conectar con la base de datos.» |
| Servicio externo caído | 503 | `SERVICE_UNREACHABLE`, `AI_UNREACHABLE`, `CHROME_MISSING` | Explica qué servicio falla y qué hacer. |
| Error inesperado | 500 | `INTERNAL_ERROR` | «Ocurrió un fallo al procesar la solicitud… (ref. `a1b2c3d4`).» |

Los mensajes de validación de Zod se traducen al español mediante un mapa
global (`backend/src/lib/validation.ts`); los que cada esquema define
explícitamente tienen prioridad sobre ese mapa.

---

## 9.1 Firma electrónica móvil

La app Android (`mobile/`) permite al administrador aprobar y firmar un memo
desde el teléfono. La firma se sella **en el servidor**; la app solo aporta la
rúbrica y una aserción ECDSA de una clave EC P-256 del Android Keystore.

```text
SVA /auth/login/mobile → /api/auth/mobile/sva
  → POST /api/mobile/devices (clave pública)
  → POST /api/documents/:id/sign-challenge
  → BiometricPrompt + SHA256withECDSA
  → código TOTP de SirpefOffice Token
  → POST /api/documents/:id/sign-authorization
  → POST /api/inbox/:id/approve-and-sign
```

- `signature_challenges` liga usuario, dispositivo, documento, versión y hash
  canónico del contenido. Es de un solo uso y caduca en 180 s (se recomiendan
  300 s con el flujo TOTP).
- `totp_credentials` guarda el secreto TOTP cifrado con AES-256-GCM y el teléfono
  Token activo. Solo hay uno por usuario.
- `totp_pairing_codes`, `totp_recovery_codes` y `totp_device_challenges` cubren
  vinculación, recuperación y nonces firmados por la clave EC.
- `sign-authorization` exige código TOTP + aserción del dispositivo + desafío
  vigente; marca el desafío como autorizado y consume el paso TOTP.
- `document_signatures` guarda la rúbrica PNG, los trazos, los hashes y la
  aserción verificada.
- `signature_certificates` guarda la serie, el token del QR (solo su SHA-256),
  el PDF sellado y el certificado PDF.
- La aprobación con firma es **atómica**: en una sola transacción se asigna el
  número, se actualiza el estado, se firma y se emite el certificado. Si
  cualquier paso falla, se revierte todo y el envío sigue pendiente; nunca
  queda un `sent` sin certificado.
- El PDF se renderiza de nuevo con el número ya asignado, se le añade una
  **hoja de firmas** y se calcula su SHA-256. El PDF original no se altera.
- Si un envío quedó aprobado sin firma (datos antiguos o un fallo previo), la
  app muestra «pendiente de tu firma» y completa el sellado sin renumerar.
- La verificación pública (`GET /api/verify/:token`) devuelve solo datos del
  certificado, sin contenido del memo ni IP del firmante.
- El detalle operativo, las variables y la compilación están en
  [`docs/MOVIL.md`](MOVIL.md) y [`docs/TOKEN.md`](TOKEN.md).

### 9.2 Edición de emergencia

Solo el administrador que aprobó la versión vigente puede reabrir un documento
bloqueado. La autorización se solicita desde la **app móvil de firma** con el
código de SirpefOffice Token y un motivo; la web detecta la autorización y
muestra el botón **«Editar de emergencia»** en la bandeja y el editor habilitado
durante 30 minutos. Al primer cambio:

- `documents.status` pasa a `in_review` y se limpia el sello;
- `document_signatures` y `signature_certificates` anteriores quedan
  `superseded`;
- el mensaje `sent` anterior pasa a `superseded`;
- se guarda una versión `emergency` y una fila en `document_emergency_edits`;
- al terminar se crea un nuevo mensaje `pending_approval`.

El certificado anterior deja de validar; el QR responde `valid:false` y
`superseded:true`. El documento conserva su número y debe reaprobarse y
refirmarse.

---

## 10. Seguridad

| Riesgo | Mitigación |
| --- | --- |
| Robo de refresh token | Hash en BD, rotación en cada uso, revocación en logout, cookie httpOnly. |
| Fuerza bruta | *Rate limit* en login/registro + contraseñas scrypt. |
| XSS en vista previa | Iframe con `sandbox` y HTML generado en servidor (el contenido del editor se serializa como nodos, no como HTML crudo). |
| Inyección SQL | Drizzle con consultas parametrizadas; Zod valida entrada. |
| Escalada de privilegios | `assertDocument` + comprobación de rol en rutas de administración. |
| Fuga de claves de IA | La clave solo se lee en el servidor; nunca se devuelve al cliente. |
| Fuerza bruta de correlativos | `INSERT … ON CONFLICT DO UPDATE` transaccional. |
| Reutilización de código TOTP | Paso consumido atómicamente + desafío de un solo uso + aserción del dispositivo. |
| Robo de secreto TOTP | AES-256-GCM con llavero, AAD por usuario, Keystore con biometría en el teléfono. |
| CSRF | Cookies `sameSite=lax` + token Bearer en cabecera para escrituras. |

Recomendaciones de producción: HTTPS detrás de proxy, secretos de 32 bytes, backups
diarios de PostgreSQL, rotación de claves, límite de tamaño de subida a nivel de proxy y
`CHROME_PATH` apuntando a un binario controlado.

---

## 11. Pruebas y verificación

| Nivel | Herramienta | Cobertura |
| --- | --- | --- |
| Tipos | `cd backend && npm run typecheck` + `cd frontend && npm run typecheck` | Backend (`tsc`) y frontend (`vue-tsc`). |
| Build | `cd backend && npm run build` + `cd frontend && npm run build` | `tsc` del backend y bundle de Vite del frontend. |
| Humo UI | `cd backend && node scripts/ui-smoke.mjs` | Login, inicio, previews reales de documentos, documentos, plantillas, editor de plantilla, diseños, hoja de Diseño con bandas editables, inserción de tabla y unión de celdas, ajustes, creación de documento, autoguardado, historial, datos, vista previa y buscar/reemplazar. Falla si hay errores de consola. |
| Humo de errores | `cd backend && npm run smoke:errors` + `npm run smoke:errors:db` | Que cada origen de fallo (validación, duplicados, clave foránea, uuid inválido, error desconocido) devuelva el estado y el mensaje correctos, en español y sin filtrar detalles internos. |
| Imágenes A+B | `cd backend && node scripts/image-smoke.mjs` | Inserción, arrastre, redimensionado, flotado, alineación, persistencia y exportación PDF/DOCX con imagen. |
| Cabecera/pie | `cd backend && node scripts/chrome-smoke.mjs` | Pie visible y anclado en modo lectura, herencia documento → plantilla → diseño, edición con imagen y tokens, alto y ancho, persistencia, restablecimiento, cambio de diseño de una plantilla y exportación. |
| Exportación | `pdftotext` / `pdfimages` / `unzip` | Verifica datos interpolados, bandas, numeración real, imágenes embebidas y campos `PAGE`/`NUMPAGES` en DOCX. |
| Tiempo real y push | `cd backend && npm run smoke:realtime` + `smoke:realtime:proxy` + `smoke:push` + `smoke:mobile-received` | El handshake acepta cookie o Bearer, un evento solo llega a su destinatario, los documentos y la bandeja se actualizan, las suscripciones push se dan de alta/baja y el envío directo aparece en `received` de la API móvil. |
| Campana de avisos | `cd backend && npm run smoke:bell` | En Chrome real: la campana aparece con el asunto, agrupa con contador, se va sola a los 6 s y Ajustes permite activar o silenciar los avisos del sistema. |
| Envío en un clic | `cd backend && npm run smoke:send-once` | En un documento nuevo, el primer clic en «Enviar» abre el diálogo: la intención sobrevive al remontaje de la vista al pasar de `/documents/new` a `/documents/:id`. |

Las capturas de las pruebas se guardan en `/tmp/sirpefoffice-shots`, `/tmp/sirpefoffice-shots-images` y
`/tmp/sirpefoffice-shots-chrome` (y una selección en `docs/capturas`).

La prueba de cabecera/pie añade contenido para forzar varias páginas, comprueba que la
numeración del PDF (`Página 1 de N`, `Página 2 de N`…) coincide con el total real y
confirma que el DOCX incluye `header1.xml`/`footer1.xml`, la imagen de cabecera y los
campos de página. Los datos temporales se eliminan al finalizar.

---

## 12. Deuda técnica y hoja de ruta

Prioridad alta:

1. **Comentarios**: la tabla `comments` ya existe; falta la UI de anclaje por marca de
   texto y el panel lateral.
2. **Control de cambios**: marcas `insert`/`delete` con autor y fecha, aceptar/rechazar y
   diff contra la versión base.
3. **Fragmentación fina de párrafos**: editor, HTML, impresión, PDF y DOCX ya comparten
   el modelo de hojas por bloques y las tablas más altas que una hoja se parten por filas
   con la cabecera repetida. Falta partir párrafos e imágenes que superan una hoja para
   que el conteo coincida exactamente en esos casos extremos.
4. **Pruebas automatizadas de API**: hoy la verificación es manual + humo de UI.

Prioridad media:

5. Colaboración en tiempo real (Yjs + WebSocket) manteniendo el versionado como respaldo.
6. Historial de cambios por campo (quién cambió qué variable y cuándo).
7. Programación de exportaciones y envío por correo.
8. Firma electrónica (sello de tiempo / PDF firmado).
9. Internacionalización de la UI (hoy en español).
10. Importación `.docx` (fuera de alcance por decisión de producto).
11. **Primera página distinta**: Chrome no permite un encabezado distinto por página en el
    PDF; la alternativa inmediata es DOCX o un PDF post-procesado.
12. **Editor enriquecido de bandas del diseño**: el diseño ya admite alto de banda e
    imágenes globales, pero conserva su formato histórico (cabecera JSON + pie de
    texto/flags). Falta unificar el contenido rico del diseño con `ChromeConfig` para
    editar texto/formatos de banda en el mismo lugar que las imágenes.

---

## 13. Operación

- **Logs**: Fastify con `pino`; en desarrollo `tsx watch` reinicia al guardar.
- **Migraciones**: desde `backend/`, `npm run db:generate` (Drizzle Kit) y
  `npm run db:migrate`; el SQL vive en `backend/drizzle/`. La migración de datos de
  cabecera/pie al ancho de página se ejecuta con `npm run db:migrate:fullwidth`
  (idempotente, guarda una copia en `backend/data/backups/`).
- **Seed**: desde `backend/`, `npm run db:seed` crea admin si no existe, 4 diseños y
  8 plantillas. `npm run admin:reset` alinea las credenciales del administrador con el
  seed después de migrar una base antigua.
- **Backups**: `pg_dump` del contenedor `sirpefoffice-postgres`; los archivos exportados son
  temporales y no necesitan respaldo.
- **Escalado**: la API es *stateless* (JWT + BD), por lo que puede replicarse detrás de un
  balanceador; el límite está en Chrome para PDF (una instancia por réplica o un servicio
  de render aparte).

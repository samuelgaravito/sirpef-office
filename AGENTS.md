# AGENTS.md · SirpefOffice

Editor de documentos (memorándums, actas, certificados…) con plantillas, diseños de
página, numeración correlativa, edición de escritorio (autoguardado + historial),
exportación a PDF/DOCX/HTML y flujo de aprobación por bandeja.

Stack: **Fastify 5 + Drizzle + PostgreSQL 16** (backend) · **Vue 3 + Vite 6 + TipTap 3**
(frontend) · **Kotlin 2 + Jetpack Compose** (app Android `mobile/`). Todo el código, los
mensajes de UI y la documentación están **en español**: los mensajes de usuario que añadas
también.

## Forma del repo (lo que más confunde)

- **No es un workspace npm.** No hay `package.json` en la raíz. Hay **tres apps
  independientes**: `backend/` y `frontend/` (cada una con su `package.json`,
  `package-lock.json` y `node_modules`) y **`mobile/`** (Gradle/Kotlin, sin npm).
  Además está **`sirpefoffice-token/`**, la segunda app Android (token TOTP de
  autorización), también Gradle/Kotlin y sin npm. **`agent/`** es el agente de IA
  local, un proyecto mínimo aparte (solo depende de `ws`) que se despliega como
  contenedor por equipo. Ejecuta `npm` siempre desde una de las carpetas Node; las
  apps Android se compilan con Gradle.
- **`shared/src/` es la fuente única** de tipos, contratos y extensiones TipTap.
  `scripts/sync-shared.mjs` la **copia** a `backend/src/shared/` y `frontend/src/shared/`.
  Esas copias **están en `.gitignore` y se regeneran**: **nunca las edites**, edita
  `shared/src/` y ejecuta `node scripts/sync-shared.mjs`. El sync se dispara solo en
  `postinstall`, `predev`, `prebuild` y `pretypecheck` → cualquier cambio tuyo en una
  copia se pierde en el siguiente arranque.
- Alias de importación: `@sirpefoffice/shared` → `src/shared/index.ts` (en ambas apps);
  `@/` → `src/` **solo en el frontend**. En el backend los imports relativos **llevan
  extensión `.js`** (`../db/index.js`) aunque `tsc` use `moduleResolution: Bundler`.
- `shared/src/editor-extensions.ts` y `image-node-view.ts` los usa **el editor y el
  renderizador del servidor**: un cambio ahí altera a la vez la edición y el PDF/DOCX.

## Comandos

```bash
# Una sola vez, desde backend/
cp .env.example .env      # ajusta DATABASE_URL y secretos
npm install && npm run setup   # db:up + db:migrate + db:seed (idempotente)

# Desarrollo (dos terminales)
cd backend  && npm run dev     # API en :3101  (tsx watch)
cd frontend && npm run dev     # Vite en :5173 (proxy /api → :3101)

# Verificación
cd backend  && npm run typecheck   # tsc --noEmit
cd frontend && npm run typecheck   # vue-tsc --noEmit
cd frontend && npm run build       # vue-tsc + bundle de Vite

# App Android (requiere JDK 17 con jlink y Android SDK 35)
cd mobile && ./gradlew :app:testDebugUnitTest
cd mobile && ./gradlew :app:lintDebug
cd mobile && ./gradlew :app:assembleDebug
cd sirpefoffice-token && ./gradlew :app:testDebugUnitTest
cd sirpefoffice-token && ./gradlew :app:lintDebug
cd sirpefoffice-token && ./gradlew :app:assembleDebug

# APK de desarrollo para teléfono físico en la misma Wi-Fi
JAVA_HOME=/ruta/al/jdk17 ./scripts/build-dev-wifi.sh
```

- **La API no se compila**: corre TypeScript directo con `tsx` (también en producción:
  `npm start`). `npm run build` en el backend **solo hace typecheck**.
- **Postgres de desarrollo en el puerto `5433`** (`backend/docker-compose.yml`), para no
  chocar con un Postgres del sistema en 5432. `DATABASE_URL` vive en `backend/.env`.
- Node local **20.12** → Vite está fijado a 6 con `overrides` (Vite 8 exige Node ≥ 20.19).
  No subas Vite sin revisar ese `override`.
- La API lee `.env` desde `process.cwd()` y, como respaldo, `../.env`; si arrancas desde
  otra carpeta puede cargar el entorno equivocado.
- La app Android usa **JDK 17** (el `jlink` del JRE no basta) y Android SDK 35. El
  build `debug` se instala como `...firma.dev` / `...token.dev` (convive con producción)
  y apunta por defecto al emulador (`10.0.2.2`). El build `release` usa por defecto las
  URLs de producción, exige HTTPS y firma con `keystore.properties` de la raíz. Las URLs
  se pasan con `-PsvaBaseUrl` y `-PsirpefBaseUrl`. Ver `docs/MOVIL.md`.

## Migraciones y datos

- `npm run db:generate` (drizzle-kit) genera el SQL en `backend/drizzle/`; `npm run
  db:migrate` lo aplica. **Cambiar el schema = `src/db/schema.ts` → generate → migrate.**
- Scripts de datos (idempotentes, con copia en `backend/data/backups/`):
  `db:migrate:fullwidth`, `db:migrate:numbering`, `db:migrate:stats-menu`,
  `db:reconcile-counters` (`--apply`),
  `db:purge-empty-drafts` (`--apply`),
  `db:backfill-approvers` (`--to <correo>`, `--apply`; asigna responsable a los
  pendientes heredados sin `approver_id`).
- `npm run db:seed` crea el admin, **4 diseños y 8 plantillas**; no duplica si ya existen.
- `npm run admin:reset` realinea email y contraseña del admin con `SEED_ADMIN_*`.

## Verificación (no hay runner de tests)

No hay vitest/jest. La verificación es **typecheck + scripts de humo**. Antes de dar algo
por terminado: `backend: npm run typecheck` y `frontend: npm run typecheck`.

- `npm run smoke:errors` usa `app.inject()` → **no necesita API ni base de datos**.
  `smoke:errors:db` sí necesita PostgreSQL real.
- `npm run smoke:ai-draft` prueba el asistente de redacción con un `fetch` simulado →
  **no necesita proveedor ni base de datos**.
- `npm run smoke:table-width` prueba que las tablas reparten sus columnas en porcentajes y
  nunca desbordan el cuerpo: una tabla ancha se acota, una estrecha conserva su ancho y los
  anchos parciales usan layout automático. **No necesita API, base de datos ni Chrome.**
- `npm run smoke:table-split` prueba que una tabla más alta que una hoja se parte por filas
  con la cabecera repetida, sin perder filas y sin páginas en blanco; comprueba el layout y
  el PDF real. **Necesita Chrome, no API ni base de datos.**
- `npm run smoke:ai-template` prueba la elección de plantilla con un `fetch` simulado →
  **no necesita proveedor ni base de datos**.
- `npm run smoke:ai-ask` prueba la interpretación del modo consulta con un `fetch` simulado →
  **no necesita proveedor ni base de datos**. Cubre el recorte de filtros, los posesivos y el
  campo de fecha.
- `npm run smoke:ai-conversations` prueba el historial y los informes guardados contra la API y
  la base reales: crear, listar, reconstruir, renombrar, borrar, guardar/ejecutar/borrar un
  informe y comprobar el 404 de otro usuario.
- `npm run smoke:push` prueba el alta y la baja de suscripciones push (web y Android)
  contra PostgreSQL, sin enviar un push real.
- `npm run smoke:mobile-received` comprueba que un envío aprobado por su responsable
  aparece en la bandeja `received` de la API móvil y que el contador se actualiza.
- `npm run smoke:mobile-auth` levanta un SVA simulado en un puerto efímero y prueba el
  canje de sesión nativa y `/api/mobile/bootstrap`. **No necesita el SVA real.**
- `npm run smoke:annul` prueba la anulación de un memo aprobado contra la API y la base
  reales: solo el aprobador puede anular, se conserva el número y el sellado, el
  destinatario deja de verlo y HTML/PDF/DOCX llevan la marca de agua «ANULADO».
- `npm run smoke:mobile-sign` prueba la firma móvil completa contra **PostgreSQL y Chrome
  reales**: refresh/logout nativo, registro de clave EC, vinculación de Token, challenge,
  autorización TOTP, aprobación + firma, PDF sellado, certificado y verificación pública.
  Limpia sus datos y archivos al final.
- `npm run smoke:export-unlock` prueba la exportación protegida contra **PostgreSQL y
  Chrome**: sin firma sellada no se exporta, sin desbloqueo responde 403, el teléfono
  canjea el QR, la primera descarga se entrega y el desbloqueo se consume.
- `npm run smoke:token` prueba el token TOTP y la autorización de firma contra PostgreSQL:
  vectores RFC 6238, vinculación, códigos de recuperación, replay, reset y limpieza.
- `npm run smoke:emergency-edit` prueba la edición de emergencia con TOTP: solo el
  aprobador, la bandeja muestra la autorización, mensaje y certificado anteriores
  supersedidos y revisión pendiente.
- `npm run smoke:pending-version` prueba la versión de la solicitud contra PostgreSQL:
  si el aprobador corrige un pendiente, la app recibe la versión **actual** del
  documento (`documents.version`), la versión enviada del mensaje queda inmutable y
  el remitente sigue bloqueado. **No necesita Chrome.**
- `npm run smoke:layout` prueba `POST /api/documents/:id/layout`: el editor recibe el
  `DocumentPageLayout` medido en Chrome, con `pageBlocks` y `supported:false` cuando
  una tabla larga se parte. **Necesita PostgreSQL y Chrome**, no la API levantada.
- `npm run smoke:editor-layout` comprueba en un navegador real que el editor aplica
  ese layout con un pie de 52 mm: mismas hojas, mismos top/altos y mismo primer bloque
  por hoja que la vista previa. Necesita la web de desarrollo, la API, PostgreSQL y
  Chrome.
- `npm run fix:pending-version -- --document <uuid> [--restore <versión>] [--apply]`
  recupera el contenido bueno de una solicitud pendiente (simulación por defecto).
  No toca `document_messages.document_version` ni `documents.version` a mano: la app
  firma la versión actual, que valida el desafío.
- `npm run smoke:duplicate` prueba la duplicación de documentos contra PostgreSQL: la
  copia es un borrador propio, no arrastra número/firmas/mensajes/comparticiones, conserva
  la plantilla si es usable (y la descarta con aviso si no), un enviado también se duplica
  y sin acceso responde 404.
- `npm run smoke:offices` prueba oficinas y aprobador asignado: CRUD, preview de
  destinatarios, envío con responsable, visibilidad exclusiva, gate de firma, reasignación
  (incluidos pendientes heredados y responsables inactivos) y cancelación.
- `npm run smoke:security` prueba el aislamiento de sesiones web / app Firma / app Token:
  una sesión web no llama a endpoints móviles ni obtiene el secreto TOTP, cada app solo
  usa sus endpoints, el reset/unpair exige el dispositivo de la sesión y no se puede
  sobrescribir la clave pública de un dispositivo activo. También rechaza imágenes con URL
  externa en documentos.
- `npm run smoke:*` restantes (inbox, annul, numbering, campaign, template-share) necesitan **la API
  levantada** en `SD_API` (por defecto `http://localhost:3101/api`) y **la misma base de
  datos**: importan `src/db/index.js` y firman tokens con `signAccessToken`. Crean
  usuarios/documentos temporales y los limpian al final.
- Los `.mjs` de UI (`ui-smoke`, `image-smoke`, `chrome-smoke`, `pagination-smoke`,
  `pagination-parity-smoke`, `page-break-export-smoke`, `template-share-flow-ui`) necesitan
  además el **dev server**; la URL va como `argv[2]` (por defecto `http://localhost:5173`).
  `npm run smoke:errors:ui` espera el 5199. `npm run smoke:draft` usa `SMOKE_WEB`.
- Los scripts de UI **hacen login sin escribir nada**: el formulario viene precargado con
  `admin@sirpefoffice.local` / `sirpefoffice`. Si el admin sembrado tiene otra contraseña
  (`SEED_ADMIN_PASSWORD`), fallan → `npm run admin:reset`.
- `CHROME_PATH` (por defecto `/usr/bin/google-chrome`) debe existir; el `.env` de la raíz
  apunta a `/usr/bin/chromium`. `npm run dev:token -- <correo>` emite un access token para
  miembros sin contraseña local (usuarios que vienen de SVA).
- Capturas en `/tmp/sirpefoffice-shots*`.

## Convenciones del backend

- TypeScript ESM con `tsx`. `verbatimModuleSyntax` → usa `import type` para los tipos;
  `noUncheckedIndexedAccess` → el acceso a array devuelve `T | undefined`.
- **Errores**: no lances `new Error` en rutas. Usa los helpers de `src/lib/errors.ts`
  (`badRequest`, `notFound`, `forbidden`, `conflict`, `locked`, `internal`, `unavailable`)
  con un **código estable**; el handler global traduce además las violaciones de unicidad
  de Postgres a 409 con código propio. Los mensajes deben ser **en español y nombrar los
  campos que fallan** (lo verifica `smoke:errors`).
- Validación con **Zod v4** en cada ruta; `applySpanishZodMessages()` da los mensajes en
  español.
- **Autorización por recurso**: `assertDocument(userId, id, 'viewer'|'editor'|'owner')` y
  `getTemplateAccess(...)`. Si el usuario **no tiene acceso se responde 404, no 403**, para
  no revelar la existencia del recurso.
- **Versionado optimista**: las escrituras reciben `expectedVersion`; si no coincide →
  **409 CONFLICT**. Mantén ese patrón en cualquier endpoint de escritura nuevo.
- Un documento aprobado y enviado queda **sellado**: `isDocumentLocked` → 409
  `DOCUMENT_LOCKED`. Quién puede exportarlo lo decide `canExportDocument`.

## Convenciones del frontend

- Vue 3 con `<script setup>` y Composition API. Pinia **solo para auth**
  (`stores/auth.ts`); todo el HTTP pasa por `api/client.ts`, que renueva la sesión una
  sola vez tras un 401 y ya traduce los errores de red (no muestres «Failed to fetch»).
- Las **vistas** viven en `views/`, los componentes en `components/<dominio>/`
  (`editor/`, `designs/`, `documents/`, `templates/`, `inbox/`, `layout/`, `ui/`).
- Los módulos (bandeja, documentos, plantillas, diseños, estadísticas, ajustes) se abren como **paneles
  modales sobre el panel de trabajo**, pero las **URLs siguen siendo normales y
  recargables** (`meta.overlay` en el router). `lib/panel.ts` expone `PANEL_MODE` /
  `PANEL_CLOSE` para que `AppShell` omita su cabecera al montarse dentro del panel.

## Invariantes del dominio (no se deducen leyendo el código)

- **Cabecera y pie** (`ChromeConfig`): `null` significa *heredar*. La herencia es
  **documento → plantilla → diseño** y se resuelve con `resolveChrome`
  (`shared/src/chrome.ts`) para que editor, HTML, impresión, PDF y DOCX coincidan.
  Poner `null` es la forma de **restablecer a lo heredado**.
- **Numeración diferida**: un borrador **no consume** número; el correlativo se asigna al
  aprobar/enviar (y el previsto se muestra como «(previsto)»). Cada plantilla tiene
  **su propia enumeración**: lo declara la propia serie (`numbering_series.template_id`,
  único, y `template_name` como etiqueta legible del nombre de la plantilla). Su contador
  y su suelo son exclusivos, así que dos plantillas nunca intercalan sus números. El
  prefijo es **opcional** (la serie puede numerar solo con el correlativo, `0001-2026`) y
  **puede repetirse**. La serie es la **única fuente de verdad**: el prefijo, el número
  inicial, los dígitos y el reinicio anual viven en `numbering_series`; en `templates`
  solo queda `numbering_enabled`. Formato y textos en `shared/src/numbering.ts`; contador en
  `backend/src/lib/numbering.ts` + `counter.ts`. Los documentos **en la papelera liberan
  su número**: el suelo del contador lo fijan solo los documentos vivos.
- **Diseño en uso**: una sola plantilla activa por cuenta (índice único
  `designs_current_unique_idx`). Los documentos **conservan** el diseño con el que nacieron.
- El contenido de un documento es **el JSON de TipTap guardado tal cual** en una columna
  JSONB. No lo «normalices» al guardar.
- Una plantilla compartida con todo el mundo (`isShared`) es **usable pero no editable**
  por cualquiera; solo el propietario o un admin la cambian.

## Despliegue

```bash
docker compose --env-file .env.production -f docker-compose.prod.yml build
docker compose --env-file .env.production -f docker-compose.prod.yml --profile tools run --rm migrate
docker compose --env-file .env.production -f docker-compose.prod.yml up -d
```

- Perfiles de Compose: `tools` (migrar — **hay que lanzarlo a mano**, no ocurre en `up`),
  `local-db` (Postgres de pruebas; en producción la BD es **externa** vía `DATABASE_URL`),
  `tls` (Caddy).
- `node scripts/build-release.mjs` genera el paquete de producción en `release/`
  (ignorado por git) para el despliegue sin Docker.
- `sva/` es un sistema independiente: **no debe entrar en este repo**. `video/` es un
  proyecto HyperFrames local no versionado (trae su propio `AGENTS.md`).

## Git y configuración de OpenCode

- Ramas: **`develop`** es la rama de trabajo y `main` la de publicación. Los cambios entran
  por PR de rama de feature a `develop`; luego `develop` → `main`.
- Commits en formato conventional-commit **en español**: `feat(frontend):`, `fix(frontend):`,
  `chore(env):`.
- `.opencode.json` (raíz) define los subagentes: `explore`, `security-auditor`,
  `vue-tiptap-expert`, `backend-architect` (ficheros en `.opencode/agents/`). `bash` pide
  permiso y `webfetch` está **denegado**.

## Referencias y discrepancias conocidas

- `README.md` = uso y operación. `docs/ARQUITECTURA.md` = arquitectura, modelo de datos,
  flujos, API y render (léelo antes de tocar render o numeración). `docs/SVA.md` = integración
  con SVA y sus modos de autenticación (`local` / `hybrid` / `sva`).
  `docs/NOTIFICACIONES.md` = push dentro/fuera y contrato de eventos;
  `docs/FIREBASE.md` = pasos para activar FCM en Android; `docs/TOKEN.md` = segunda app
  Android, TOTP, vinculación, recuperación, retorno a Firma y edición de emergencia.
- La tabla de variables del README y `docs/ARQUITECTURA.md` están **al día** con el código
  (`ACCESS_TOKEN_TTL=8h`, `REFRESH_TOKEN_TTL_DAYS=90`, **4 diseños** y **35 tablas**), pero
  compruébalo: si vuelve a haber discrepancia, **manda el código ejecutable**.
- Si el README y el código discrepan, **manda el código ejecutable**.

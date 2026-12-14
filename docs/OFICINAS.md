# Agrupación de personas por oficina

> Documento de análisis y planificación. **No describe una implementación ya hecha.**
> Fecha: 2026-12-02 · Rama: `docs/analisis-oficinas`

## 1. Objetivo

Analizar cómo agrupar personas por **oficina** en SirpefOffice y qué implica llevarlo a
cabo sin romper el modelo actual de identidad, envíos, aprobación, permisos ni
estadísticas.

La agrupación puede perseguir cuatro objetivos distintos, que conviene no mezclar:

1. **Enviar a una oficina**: elegir una oficina y que se seleccionen sus miembros.
2. **Administrar por oficina**: ver usuarios agrupados y asignar menús o permisos en bloque.
3. **Estadísticas por oficina**: medir documentos creados, aprobados o recibidos por oficina.
4. **Aprobación por oficina**: que el jefe de la oficina sea quien apruebe sus envíos.

## 2. Resumen ejecutivo

- Hoy **no existe** ningún concepto de oficina, departamento, grupo ni equipo de personas.
- SVA **sí tiene** la oficina: `personas.ministerio_id` y la jerarquía `ministerios`.
  También tiene `cargo`.
- El contrato de SVA que consume SirpefOffice **descarta** esos campos: solo entrega
  nombre, correo, cédula, avatar y rol.
- El envío es una **lista plana de hasta 50 usuarios**; los destinatarios quedan fijados
  al enviar y la aprobación móvil no los cambia.
- La aprobación la puede hacer **cualquier administrador**, no un jefe de oficina.
- Las estadísticas y la IA agrupan por tipo, estado, plantilla, responsable, mes o
  destinatario-de-plantilla, pero **no por oficina**.
- La recomendación es empezar por un modelo de oficinas y agrupar **destinatarios y
  administración**, dejando estadísticas, aprobación por oficina y compartición para
  fases posteriores.

## 3. Estado actual

### 3.1. Usuarios

Tabla `users` (`backend/src/db/schema.ts`):

| Campo | Origen | Nota |
|---|---|---|
| `id`, `created_at`, `updated_at` | Local | UUID y fechas |
| `email`, `name`, `cedula`, `avatar_url`, `role` | SVA | El sync reescribe el rol |
| `password_hash` | Local | `null` en usuarios SVA |
| `sva_uuid`, `auth_provider`, `last_sva_sync_at` | SVA / sync | Identidad |
| `is_active` | SVA (sync) | Solo el sync desactiva usuarios SVA |
| `menu_keys` | **Local** | El sync no la toca; sobrevive a los cambios de perfil |

No hay `office`, `department`, `position` ni ninguna relación organizativa.

### 3.2. SVA

En la copia de referencia de SVA (`/home/toor/sva-reference`):

- `personas` tiene `cargo`, `direccion`, `piso`, `extension` y la relación
  `ministerio_id`.
- `ministerios` es jerárquico mediante `ministerioPadreId`.
- El login por tickets ya usa `ministerio.nombre` como **oficina**.

Pero los endpoints que consume SirpefOffice solo proyectan un subconjunto:

- `/auth/sync` (`getSystemUsers.service.js`) selecciona de la persona solo
  `nombre_completo`, `correo_electronico` y `cedula`.
- `/auth/system/session` (`getSystemSession.service.js` y `findUser`) hace lo mismo.
- `roleName` sí llega a `SvaUser`, pero SirpefOffice **no lo persiste** y no debe
  confundirse con la oficina ni con el cargo.

**Conclusión:** la oficina existe en SVA, pero se pierde en el borde del contrato. No es
un problema de SirpefOffice, sino de los campos que SVA decide enviar.

### 3.3. Envíos y destinatarios

- `POST /api/inbox` acepta **un documento** y una lista `recipientIds` de **1 a 50**
  usuarios (`backend/src/modules/inbox/routes.ts`).
- `validateRecipients()` deduplica, rechaza al remitente y exige que todos estén activos.
- Los destinatarios se guardan en `document_message_recipients` **al enviar a
  aprobación**; el mensaje es una foto del momento.
- La aprobación móvil **no permite cambiarlos**; `approveInTx` sí sabría reemplazarlos,
  pero el contrato móvil no los envía.
- La web no aprueba: la aprobación real ocurre en la app móvil.
- **No hay envío por grupo, ni envío masivo de documentos.**
- No hay “leído por oficina”: la lectura y los contadores son por usuario.

### 3.4. Aprobación

- `canApprove` es `user.role === 'admin' && message.status === 'pending_approval'`.
- Cualquier administrador puede aprobar o rechazar.
- El aprobador vigente queda como `approvedById` del último mensaje `sent`.
- La edición de emergencia y la anulación también exigen administrador.

### 3.5. Estadísticas e IA

- El panel agrupa por tipo, estado, mes y plantillas; no por oficina.
- La IA admite dimensiones `docType`, `status`, `template`, `recipient`, `month`, `week`
  y `owner`.
- La dimensión `recipient` **no lee la bandeja**: agrupa por un campo de la plantilla
  (`documents.data->>'destinatario'`, `receptor`, etc.).
- No hay filtro por oficina ni por destinatario real en el panel.

### 3.6. Grupos existentes

No hay grupos de personas. Los “equipos de la oficina” de Ajustes son **máquinas con
Ollama** (`ai_nodes`), no personas. `templates.isShared` comparte una plantilla con todo
el mundo, pero no es un grupo organizativo.

## 4. Opciones

### Opción A — La oficina viene de SVA (recomendada si se puede tocar SVA)

Ampliar el contrato de SVA para devolver, por usuario:

- `ministerio_id`, `ministerio` (nombre) y `ministerio_padre_id`;
- `cargo` (y, opcionalmente, `piso`, `extension`).

SirpefOffice sincroniza las oficinas y asigna cada usuario. Una sola fuente de verdad.

**Ventajas:** coherente con SVA, sin asignación manual, con jerarquía y con el cargo ya
disponible para las plantillas.

**Requisito:** coordinar un cambio en SVA, que es un sistema aparte y no forma parte de
este repositorio. El cliente local debe tolerar que los campos no lleguen (SVA antiguos).

### Opción B — Oficinas locales (si no se puede tocar SVA)

La misma tabla local, administrada en SirpefOffice:

- pantalla de Oficinas para administradores: crear, renombrar, desactivar y asignar;
- el sync de SVA **no toca** `office_id`, igual que hoy no toca `menu_keys`;
- los usuarios locales (admin de emergencia) también se asignan a mano.

**Ventajas:** funciona ya, sin depender de SVA.
**Coste:** asignación manual y posible duplicidad con SVA si algún día lo expone.

### Recomendación

Usar el **mismo modelo local** en ambos casos, para poder empezar por B y migrar a A sin
rehacer la interfaz. Si SVA puede cambiar, hacer A.

## 5. Modelo propuesto

### 5.1. Tablas

```text
offices
  id              uuid PK
  sva_ministerio_id integer, único, nullable   -- solo si viene de SVA
  name            text
  parent_id       uuid -> offices.id, nullable -- jerarquía
  is_active       boolean
  created_at, updated_at

users
  office_id       uuid -> offices.id, nullable
  position        text, nullable                -- cargo
```

- **Una oficina por persona** en la primera fase. SVA modela una (`personas.ministerio_id`).
- Si más adelante se necesitan varias, se añade `user_offices (userId, officeId)` y se
  mantiene `users.office_id` como oficina principal.
- `parent_id` permite reflejar Dirección → Oficina. La interfaz puede empezar plana y
  mostrar la jerarquía en una fase posterior.
- Las oficinas se **desactivan**, no se borran: conservan el histórico.
- Nombre único (sin distinguir mayúsculas) y, si viene de SVA, `sva_ministerio_id` único.
- Los usuarios sin oficina van al grupo **«Sin oficina»**.

### 5.2. Política de sincronización

Si la oficina viene de SVA:

- actualizar `offices` por `sva_ministerio_id` (nombre y padre);
- asignar `users.office_id` y `users.position`;
- si SVA deja de enviar el dato, **conservar** el último valor (`identity.office ?? existing`)
  para que un fallo temporal no borre la asignación;
- no tocar nunca la oficina de usuarios locales sin SVA.

Si la oficina es local:

- no incluir `office_id` en el objeto `base` de `upsertSvaUser`;
- el sync sigue actualizando nombre, correo, cédula, rol y avatar, pero no la oficina.

En ambos casos, la desactivación de usuarios sigue dependiendo de `sva_uuid` y no de la
oficina.

## 6. Fase 1 — Agrupar usuarios y destinatarios

### 6.1. Backend

- Migración: `offices`, `users.office_id`, `users.position`.
- Sincronización desde SVA (A) o CRUD admin (B).
- API de oficinas:
  - `GET /api/offices` con `memberCount`;
  - `GET /api/offices/:id/members` (solo activos);
  - `POST/PATCH/DELETE /api/offices/:id` solo administradores;
  - desactivación lógica, no borrado.
- Tipos compartidos: `OfficeSummary`, `office` y `position` en `PublicUser`,
  `UserMenuAssignment` y `UserListItem`.
- `/api/auth/users`:
  - administradores: incluir oficina y cargo;
  - miembros: incluir al menos el nombre de la oficina (sin correo, como hoy).

### 6.2. Administración

- Pantalla **Oficinas** (admin): crear, renombrar, desactivar y asignar usuarios.
- En «Usuarios y menús»: columna/filtro de oficina y agrupación visual.
- Opcional: aplicar menús a toda una oficina.
- Si la oficina viene de SVA, mostrarla en solo lectura y corregirla en SVA.

### 6.3. Envío

- En `SendDocumentDialog`: lista agrupada por oficina, búsqueda y
  **«Seleccionar toda la oficina»**.
- **Expansión en el servidor** (recomendada):
  - aceptar `officeIds` además de `recipientIds`;
  - unir, deduplicar, **excluir al remitente** y **filtrar inactivos**;
  - aplicar el límite final.
- Guardar el **snapshot expandido** en `document_message_recipients`. No se guarda una
  “oficina destinataria” que cambie después: el mensaje refleja quién lo recibió.
- Los chips de seleccionados siguen siendo personas individuales.
- Los usuarios sin oficina van a «Sin oficina».

### 6.4. Reglas y avisos

- El remitente nunca se incluye a sí mismo (hoy el envío falla si aparece).
- Los inactivos se filtran y se avisa; no deben romper el envío completo.
- Si la oficina supera el máximo, mostrar un error claro:
  «La oficina tiene N miembros; el máximo por envío es 50».
- No reexpandir la oficina al aprobar: el aprobador revisa una lista concreta.
- Si en el futuro se permite ajustar en la aprobación, mostrar el cambio explícitamente.

## 7. Riesgos del envío por oficina

1. **Duplicados**: una persona puede estar en varias oficinas (si se permite) o repetirse
   entre selección individual y de oficina. Deduplicar siempre antes de insertar.
2. **Remitente dentro del grupo**: excluirlo, no lanzar un error.
3. **Miembros inactivos**: filtrar y avisar; una baja en SVA no debe bloquear a toda la
   oficina.
4. **Límite de 50**: es un tope real. Subirlo afecta a notificaciones:
   - el evento de tiempo real publica todos los IDs en un `NOTIFY` (~8 KB);
   - FCM limita a 500 tokens por llamada;
   - el push web se envía en paralelo y habría que lotear.
5. **Contadores**: cada destinatario genera su propio “no leído”; no hay lectura por
   oficina. Es correcto, pero hay que explicarlo.
6. **Privacidad**: enviar a una oficina concede acceso `viewer` a todos sus miembros al
   aprobar. Es una difusión real, no una lista de contactos.
7. **Numeración**: el correlativo se asigna una vez por documento; el tamaño del grupo no
   consume más números.
8. **Rate limit**: 600 peticiones/minuto en producción; un envío masivo de muchos
   documentos puede provocar 429. La Fase 1 no incluye envío masivo de documentos.

## 8. Fase 2 — Estadísticas y aprobación por oficina

### 8.1. Estadísticas

Hay que distinguir dos semánticas:

- **Oficina del propietario/autora**: se añade `users.office_id` y una dimensión `office`.
  Es barata y no duplica documentos.
- **Oficina destinataria**: requiere unir `document_messages` +
  `document_message_recipients` + `users.office_id` y contar con
  `count(distinct documents.id)`. Un documento enviado a tres oficinas no debe contar
  tres veces.

La dimensión `recipient` actual de la IA lee campos de la plantilla, no la bandeja. No
conviene mezclarla con la oficina sin definir antes la semántica.

### 8.2. Aprobación por oficina

Es la parte más pesada:

- hoy cualquier administrador aprueba;
- la edición de emergencia y la anulación exigen administrador;
- si el jefe de oficina no es admin, hay que rediseñar bandeja, permisos, anulación y
  emergencia;
- haría falta un aprobador por oficina y un snapshot del aprobador en el mensaje.

No se recomienda incluirla en la Fase 1.

## 9. Fase 3 — Compartir con oficinas

Compartir documentos o plantillas con una oficina completa requiere:

- tablas de compartición por oficina;
- expandir permisos al consultar;
- decidir qué pasa cuando alguien entra o sale de la oficina;
- revocación y auditoría.

Es útil, pero multiplica la complejidad de permisos. Dejarlo para el final.

## 10. Decisiones pendientes

1. **¿Se puede modificar SVA** para enviar `ministerio` y `cargo`? Es la decisión clave.
2. **¿La oficina es el `ministerio` de SVA** o una agrupación distinta?
3. **¿Una persona en una sola oficina o en varias?** SVA modela una.
4. **¿Cada oficina tiene jefe/aprobador?** Si sí, Fase 2.
5. **¿Cuántas personas tiene una oficina?** Para decidir si se mantiene el límite de 50
   o se preparan notificaciones por lotes.
6. **¿Las oficinas se administran en SirpefOffice o en SVA?** Recomendación: SVA si se
   puede; local como respaldo.

## 11. Verificación propuesta para la Fase 1

- `backend: npm run typecheck`, `frontend: npm run typecheck` y `npm run build`.
- Smoke nuevo de oficinas:
  - crear/renombrar/desactivar;
  - asignar usuarios y conservar la asignación tras un sync simulado;
  - agrupar destinatarios y expandir una oficina;
  - excluir al remitente, filtrar inactivos y deduplicar;
  - rechazar si se supera el límite con un mensaje claro;
  - comprobar que el mensaje guarda usuarios individuales y no una referencia viva.
- Prueba de interfaz: agrupar en «Usuarios y menús», seleccionar una oficina en el envío,
  revisar los chips y confirmar el envío.
- Prueba de regresión: envío individual, aprobación móvil, bandeja, contadores y
  notificaciones siguen funcionando.

## 12. Recomendación final

Empezar por la **Fase 1** con:

- una oficina por persona;
- SVA como fuente si se puede tocar; oficinas locales como respaldo;
- agrupación en la administración y en el selector de destinatarios;
- expansión en el servidor con deduplicación, exclusión del remitente y filtrado de
  inactivos;
- snapshot de destinatarios y límite de 50 con aviso claro.

Dejar para después las estadísticas por oficina, la aprobación por jefe de oficina y la
compartición con oficinas completas.

## 13. Estado de implementación (rama `feature/oficinas`)

Esta sección actualiza el análisis con las decisiones que se llevaron a código.

### Hecho

- Esquema y migración `0035`:
  - `offices` (nombre único, activa, `sva_ministerio_id` y `parent_id` reservados);
  - `office_signers` con historial (`kind='office'|'backup'`, `valid_from/valid_to`);
  - `users.office_id`;
  - `document_messages.approver_id`, `sender_office_id`, `sender_office_name`,
    `assigned_at`, `assignment_source` y campos de cancelación;
  - `message_approver_events` append-only;
  - `signature_challenges.approver_id`.
- Backend:
  - CRUD de oficinas, miembros, firmantes y respaldos;
  - `/auth/capabilities`, `/offices/mine`, `/offices/approvers`;
  - `POST /inbox/preview`, envío con `officeIds`/`approverId`, expansión y deduplicación;
  - visibilidad de pendientes por aprobador en web, móvil, stats y contadores;
  - gate `assertPendingApprover` en aprobar, rechazar, desafío y sellado;
  - acceso dinámico del aprobador, sin shares masivos ni auto-share;
  - `POST /inbox/:id/cancel` y `POST /inbox/:id/reassign`;
  - `GET /inbox/:id/approvers` y la UI de reasignación en la bandeja (pendientes
    heredados o con responsable inactivo/sin designación vigente);
  - `npm run db:backfill-approvers` para asignar responsable a pendientes heredados
    (simulación por defecto; `--to` y `--apply` con copia de seguridad y eventos);
  - emergencia asignada al admin que la autoriza;
  - notificaciones por lotes.
- Pruebas:
  - `npm run smoke:offices` cubre oficinas, preview, envío, visibilidad, gate,
    reasignación (incluidos heredados y responsable inactivo), `GET /inbox/:id/approvers`
    y cancelación;
  - `smoke:inbox`, `smoke:annul`, `smoke:realtime`, `smoke:emergency-edit`,
    `smoke:mobile-sign`, `smoke:mobile-received` y demos (`demo:review`, `demo:inbox`)
    adaptados al aprobador.

### Decisiones finales

- Una oficina por persona.
- Varios firmantes por oficina; el asistente elige uno por documento.
- Solo admins activos pueden ser firmantes en el MVP.
- Respaldo = firmantes globales `kind='backup'`, no cualquier admin.
- Autofirma prohibida.
- Pendientes legacy sin `approver_id`: visibles a admins para reasignar, **no
  aprobables** hasta que se les asigne un responsable.
- Tope configurable `INBOX_MAX_RECIPIENTS=1000`, con lotes de notificación.
- `PublicUser` no expone firmantes; se usan endpoints dedicados.

### Pendiente

- Revisar el smoke de numeración, que ya tenía un fallo ajeno a oficinas.
- Sustitución del aprobador inactivo en anulación/emergencia con TOTP y motivo.
- Limpieza auditada de `document_shares` masivos heredados.
- Segunda release: ejecutar `db:backfill-approvers` en producción (simular antes)
  y `CHECK` de aprobador no nulo.

### Verificación realizada

- `backend: npm run typecheck`, `smoke:offices`, `smoke:errors`,
  `smoke:realtime`, `smoke:emergency-edit`, `smoke:mobile-sign` y
  `smoke:inbox` (el flujo nuevo pasa; el fallo de exportación es previo).
- `frontend: npm run typecheck` y `npm run build`.
- Prueba manual con Chrome: oficina, miembros, selector de responsable,
  selección de toda la oficina, preview, envío y mensaje pendiente con
  `approver_id` correcto.

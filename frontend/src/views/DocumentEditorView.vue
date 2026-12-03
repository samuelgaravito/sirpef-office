<script setup lang="ts">
import { useEditor } from '@tiptap/vue-3';
import {
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Cloud,
  CloudOff,
  Eye,
  FileCode2,
  FileText,
  GitCompareArrows,
  History,
  Info,
  Loader2,
  Lock,
  MoreHorizontal,
  PanelLeft,
  PanelLeftClose,
  PanelTop,
  Pencil,
  Printer,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Send,
  Share2,
  ShieldCheck,
  Sparkles,
  TriangleAlert,
  XCircle,
} from 'lucide-vue-next';
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import { onBeforeRouteLeave, useRoute, useRouter } from 'vue-router';

import { api, downloadFile } from '@/api/client';
import AssistantPanel from '@/components/ai/AssistantPanel.vue';
import DocumentAiBar from '@/components/ai/DocumentAiBar.vue';
import ExportAccessPanel from '@/components/documents/ExportAccessPanel.vue';
import DocumentOutline from '@/components/editor/DocumentOutline.vue';
import DocumentSheet from '@/components/editor/DocumentSheet.vue';
import EditorToolbar from '@/components/editor/EditorToolbar.vue';
import FindReplacePanel from '@/components/editor/FindReplacePanel.vue';
import ImageBubbleMenu from '@/components/editor/ImageBubbleMenu.vue';
import ShareDialog from '@/components/editor/ShareDialog.vue';
import TableBubbleMenu from '@/components/editor/TableBubbleMenu.vue';
import TextBubbleMenu from '@/components/editor/TextBubbleMenu.vue';
import VariablePanel from '@/components/editor/VariablePanel.vue';
import VersionHistoryPanel from '@/components/editor/VersionHistoryPanel.vue';
import NumberingBadge from '@/components/editor/NumberingBadge.vue';
import RejectDocumentDialog from '@/components/inbox/RejectDocumentDialog.vue';
import SendDocumentDialog from '@/components/inbox/SendDocumentDialog.vue';
import BaseDropdown from '@/components/ui/BaseDropdown.vue';
import BaseModal from '@/components/ui/BaseModal.vue';
import BaseSpinner from '@/components/ui/BaseSpinner.vue';
import { useInboxBadge } from '@/composables/useInboxBadge';
import { onRealtimeEvent } from '@/composables/useRealtime';
import { useInlineAi } from '@/composables/useInlineAi';
import { useToast } from '@/composables/useToast';
import { useUiMode } from '@/composables/useUiMode';
import {
  isDocumentMessage,
  type ExportAccess,
  type RealtimeMessage,
} from '@sirpefoffice/shared';
import { takeAiPrompt } from '@/lib/ai-prompt';
import { errorMessage as explainError } from '@/lib/error-message';
import { PaginationExtension } from '@/lib/pagination/extension';
import type { ServerLayoutState } from '@/lib/pagination/layout';
import {
  buildAutoDescription,
  clampChromeWidth,
  contentHasVariable,
  createEditorExtensions,
  DOCUMENT_NUMBER_VARIABLE,
  documentWatermark,
  emptyChrome,
  NUMBERING_MESSAGES,
  resolveBodyVariable,
  formatVariableValue,
} from '@sirpefoffice/shared';
import type {
  AiDraftMessage,
  AiDraftResult,
  ChromeConfig,
  ChromeKind,
  ChromeSource,
  DesignTokens,
  DocType,
  DocumentStatus,
  JSONContent,
  NumberingPreview,
  ResolvedChrome,
  VariableDef,
  VariableValues,
} from '@sirpefoffice/shared';
import {
  docTypeLabel,
  EXPORT_FORBIDDEN_MESSAGE,
  formatDateTime,
  STATUS_ADMIN_ONLY_MESSAGE,
  STATUS_LABELS,
  STATUS_STYLES,
  relativeTime,
} from '@/lib/labels';
import { normalizeRouteId } from '@/lib/routes';
import {
  isBlankContent,
  readEditorContent,
  setEditorContentWithoutHistory,
} from '@/lib/editor-content';
import { setPendingSend, takePendingSend } from '@/lib/editor-intent';
import { VARIABLE_HIGHLIGHT_REFRESH, VariableHighlight } from '@/lib/variable-highlight';
import { useAuthStore } from '@/stores/auth';
import type {
  DocumentDetailResponse,
  DocumentRejection,
  DocumentSummary,
  InboxMessageDetail,
  PendingMessageSummary,
  ShareRecord,
  TemplateDetailResponse,
} from '@/types';

const route = useRoute();
const router = useRouter();
const toast = useToast();
const auth = useAuthStore();
const { essential } = useUiMode();
const { refresh: refreshInbox } = useInboxBadge();

const documentId = computed(() => normalizeRouteId(route.params.id));
/**
 * Modo "documento nuevo": la fila todavía no existe en la base de datos. El
 * contenido se guarda en `localStorage` y solo se materializa (POST) cuando el
 * usuario pulsa Guardar, Enviar o Exportar.
 */
const isNew = computed(() => route.name === 'document-new');
const templateId = computed(() => {
  const value = route.query.template;
  return typeof value === 'string' && value.trim() ? value.trim() : null;
});
const originMessageId = computed(() => normalizeRouteId(route.query.message));
/** Identificador efímero de la conversación del asistente en un documento nuevo. */
const chatSessionId = computed(() =>
  typeof route.query.chat === 'string' && route.query.chat.trim() ? route.query.chat.trim() : null,
);
const fromInbox = computed(
  () => route.query.from === 'inbox' && Boolean(originMessageId.value),
);
/** Vuelve al mensaje que abrió el documento, no siempre a la lista. */
const backTarget = computed(() =>
  fromInbox.value
    ? { name: 'inbox-message', params: { id: originMessageId.value! } }
    : { name: 'documents' },
);
const backLabel = computed(() =>
  fromInbox.value ? 'Volver al mensaje' : 'Volver a documentos',
);

const BLANK_CONTENT: JSONContent = {
  type: 'doc',
  content: [
    {
      type: 'heading',
      attrs: { level: 1 },
      content: [{ type: 'text', text: 'Documento sin título' }],
    },
    { type: 'paragraph' },
  ],
};

/** Valores iniciales de las variables, igual que en el backend. */
function defaultData(schemaDef: VariableDef[]): VariableValues {
  const values: VariableValues = {};
  for (const variable of schemaDef) {
    if (variable.defaultValue !== undefined) values[variable.key] = variable.defaultValue;
    else if (variable.type === 'table') values[variable.key] = [];
    else if (variable.type === 'multiselect') values[variable.key] = [];
    else if (variable.type === 'checkbox') values[variable.key] = false;
  }
  return values;
}

/* ─────────────────── Borrador local del documento nuevo ─────────────────── */

interface LocalDraft {
  /**
   * Versión del formato del borrador. Los borradores anteriores a la v2 se
   * guardaban con el cuerpo vacío (el contenido se volcaba antes de que
   * llegara al editor) y sirven para detectar los que hay que reparar.
   */
  version?: number;
  title: string;
  description: string;
  docType: string;
  data: VariableValues;
  content: JSONContent;
  header: ChromeConfig | null;
  footer: ChromeConfig | null;
  savedAt: string;
}

/** Versión actual del borrador local. */
const DRAFT_VERSION = 2;

/** Retardo para agrupar las escrituras del borrador local. */
const DRAFT_SAVE_DELAY = 400;

let draftTimer: number | undefined;
/** Clave con la que se agendó el volcado pendiente del borrador. */
let pendingDraftKey: string | undefined;

function draftStorageKey(): string {
  return `sirpef:doc-draft:${templateId.value ?? 'blank'}`;
}

function readLocalDraft(key = draftStorageKey()): LocalDraft | null {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return null;
    return JSON.parse(raw) as LocalDraft;
  } catch {
    return null;
  }
}

/**
 * Contenido del editor solo si la instancia está viva.
 *
 * `readEditorContent(null)` devuelve un documento vacío. Usarlo durante una
 * navegación o un desmontaje guardó documentos en blanco; es mejor no guardar
 * y avisar que pisar el contenido existente.
 */
function readContentForSave(): JSONContent | null {
  const instance = editor.value;
  if (!instance || instance.isDestroyed) return null;
  return readEditorContent(instance);
}

/**
 * Escribe el borrador local.
 *
 * Recibe la clave con la que se agendó el volcado: al salir de la vista la
 * ruta puede haber cambiado ya y la clave calculada sería otra.
 */
function persistLocalDraft(key = draftStorageKey()): void {
  const content = readContentForSave();
  if (!content) return;
  // No pisar un borrador con contenido con un volcado vacío accidental.
  if (isBlankContent(content)) {
    const existing = readLocalDraft(key);
    if (existing && !isBlankContent(existing.content)) return;
  }
  try {
    const draft: LocalDraft = {
      version: DRAFT_VERSION,
      title: title.value,
      description: description.value,
      docType: docType.value,
      data: data.value,
      // Se lee el estado real del editor: un `computed` podría devolver el
      // documento anterior al último `setContent` y guardar un borrador vacío.
      content,
      header: chromePayload('header'),
      footer: chromePayload('footer'),
      savedAt: new Date().toISOString(),
    };
    window.localStorage.setItem(key, JSON.stringify(draft));
  } catch {
    // Almacenamiento lleno o deshabilitado: el usuario puede guardar a mano.
  }
}

function clearLocalDraft(): void {
  // Un volcado pendiente podría volver a escribir el borrador ya guardado
  // en la base de datos.
  window.clearTimeout(draftTimer);
  draftTimer = undefined;
  pendingDraftKey = undefined;
  try {
    window.localStorage.removeItem(draftStorageKey());
  } catch {
    // Sin almacenamiento disponible: nada que limpiar.
  }
}

/**
 * Guarda el borrador local.
 *
 * Escribir el documento entero en `localStorage` en cada pulsación es
 * costoso, así que se agrupan las escrituras en un pequeño retardo. El
 * volcado se fuerza al salir de la vista para no perder lo último escrito.
 */
function scheduleLocalDraftPersist(): void {
  if (!isNew.value) return;
  pendingDraftKey = draftStorageKey();
  window.clearTimeout(draftTimer);
  draftTimer = window.setTimeout(() => {
    const key = pendingDraftKey;
    draftTimer = undefined;
    pendingDraftKey = undefined;
    if (key) persistLocalDraft(key);
  }, DRAFT_SAVE_DELAY);
}

/** Escribe el borrador pendiente, si lo hay. */
function flushLocalDraft(): void {
  if (draftTimer === undefined) return;
  window.clearTimeout(draftTimer);
  draftTimer = undefined;
  const key = pendingDraftKey;
  pendingDraftKey = undefined;
  if (key) persistLocalDraft(key);
}

// Al navegar entre documentos reutilizando esta vista, hay que recargar el
// detalle para no conservar el esquema ni los datos del documento anterior.
watch([documentId, templateId], ([id]) => {
  if (isNew.value) {
    void hydrateNewDocument();
    return;
  }
  if (!id) {
    void router.replace({ name: 'documents' });
    return;
  }
  void load();
});

const loading = ref(true);
const loadError = ref('');
const title = ref('');
const description = ref('');
const docNumber = ref<string | null>(null);
/** Previsto del borrador (orientativo; no reserva el correlativo). */
const numberingPreview = ref<NumberingPreview | null>(null);
const docType = ref<DocType>('blank');
const status = ref<DocumentStatus>('draft');
const permission = ref<'owner' | 'editor' | 'viewer'>('viewer');
const version = ref(1);
const locked = ref(false);
const canExport = ref(true);
const exportAccess = ref<ExportAccess | null>(null);
const exportUnlockOpen = ref(false);
const exportPanel = ref<InstanceType<typeof ExportAccessPanel> | null>(null);
const pendingMessage = ref<PendingMessageSummary | null>(null);
const lastRejection = ref<DocumentRejection | null>(null);
const reviewMessage = ref<InboxMessageDetail | null>(null);
const reviewLoading = ref(false);
const reviewError = ref(false);
const reviewExpanded = ref(false);
const reviewInitialVersion = ref<number | null>(null);
const rejectOpen = ref(false);
const rejectionPanelOpen = ref(true);
const sendOpen = ref(false);
const sendMode = ref<'send' | 'approve'>('send');
const approveMessageId = ref<string | null>(null);
const sendPrefill = ref<{ subject: string; body: string; recipientIds: string[] }>({
  subject: '',
  body: '',
  recipientIds: [],
});
const data = ref<VariableValues>({});
const schema = ref<DocumentDetailResponse['templateSchema']>([]);
/** Nombre del modelo con el que nació el documento (para la barra de pasos). */
const modelName = ref<string | null>(null);

/** Campos obligatorios que faltan; bloquean el envío hasta completarse. */
const missingRequired = computed(() =>
  effectiveSchema.value.filter((variable) => {
    if (!variable.required) return false;
    const value = data.value[variable.key];
    if (variable.type === 'table') return !Array.isArray(value) || value.length === 0;
    if (variable.type === 'checkbox') return false;
    if (typeof value === 'string') return value.trim() === '';
    return value === undefined || value === null;
  }),
);

/** Lleva el foco al primer campo obligatorio que falta. */
function focusMissingVariable(): void {
  const first = missingRequired.value[0];
  if (!first) return;
  if (window.innerWidth < 1024) mobileDataOpen.value = true;
  window.setTimeout(() => {
    const input = document.getElementById(`var-${first.key}`);
    input?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    (input as HTMLElement | null)?.focus();
  }, 120);
}

/**
 * Aviso previo al envío: evita llegar a la API con huecos y tener que
 * corregir después de un error poco comprensible.
 */
function warnMissingRequired(): boolean {
  if (missingRequired.value.length === 0) return false;
  const labels = missingRequired.value.map((variable) => variable.label);
  toast.warning(
    `Completa ${labels.length === 1 ? 'este dato obligatorio' : `estos ${labels.length} datos obligatorios`}: ${labels.slice(0, 4).join(', ')}${labels.length > 4 ? '…' : ''}`,
  );
  focusMissingVariable();
  return true;
}
const design = ref<DesignTokens | null>(null);
const shares = ref<ShareRecord[]>([]);
const ownerName = ref('');

const saving = ref(false);
const dirty = ref(false);
const lastSavedAt = ref<Date | null>(null);
const conflict = ref(false);
/**
 * Última versión confirmada en el servidor. Sirve para detectar un vaciado
 * accidental del editor (por ejemplo, deshacer hasta el documento inicial) y
 * ofrecer restaurarlo antes de guardar en blanco.
 */
const lastPersistedContent = shallowRef<JSONContent | null>(null);
/** Aviso visible: el editor está vacío pero la versión guardada no. */
const blankSaveWarning = ref(false);
/** Permite el guardado en blanco que el usuario ha confirmado explícitamente. */
let allowBlankSaveOnce = false;
/** Aviso de cambio remoto que no se aplicó por tener trabajo local o un modal abierto. */
const liveNotice = ref<{ actorName: string; version: number; locked: boolean } | null>(null);
const remoteDeleted = ref(false);
const remoteRevoked = ref(false);
let pendingLiveEvent: RealtimeMessage | null = null;
let liveTimer: number | undefined;
let unsubscribeRealtime: (() => void) | undefined;
const aiConfigured = ref(false);
const generating = ref(false);
/** El contenido actual viene de una propuesta del asistente. */
const aiApplied = ref(false);

/* ─────────────────── Asistente de redacción conversacional ─────────────────── */
const assistantOpen = ref(false);
const assistantMessages = ref<AiDraftMessage[]>([]);
const assistantBusy = ref(false);
const assistantProgress = ref(0);
const assistantError = ref('');
const assistantWarnings = ref<string[]>([]);
const assistantQuestions = ref<string[]>([]);
const assistantModel = ref<string | null>(null);
/** Texto que la barra rápida pasa al compositor del chat. */
const assistantPrefill = ref('');
/** Pestaña del panel derecho cuando el chat está abierto. */
const rightTab = ref<'manual' | 'ai'>('manual');

const historyOpen = ref(false);
const shareOpen = ref(false);
const mobileDataOpen = ref(false);
const previewMode = ref(false);
const previewHtml = ref('');
const loadingPreview = ref(false);
const findOpen = ref(false);

/* ── Edición de emergencia ─────────────────────────────────────────── */
interface EmergencyEditState {
  id: string;
  reason: string;
  expiresAt: string;
}
const canEmergencyEdit = ref(false);
const emergencyEdit = ref<EmergencyEditState | null>(null);
const emergencyClosing = ref(false);
const emergencyChecking = ref(false);
const emergencyDiscardOpen = ref(false);
/** Reloj local para que el bloqueo ocurra en cuanto vence la ventana. */
const emergencyNow = ref(Date.now());
let emergencyPoll: number | undefined;
let emergencyExpiryTimer: number | undefined;
let emergencyPollBusy = false;

/** Una ventana caducada no habilita la edición aunque siga abierta. */
function emergencyIsActive(edit: EmergencyEditState | null): boolean {
  return Boolean(edit && new Date(edit.expiresAt).getTime() > Date.now());
}

const emergencyActive = computed(() =>
  Boolean(
    emergencyEdit.value &&
      new Date(emergencyEdit.value.expiresAt).getTime() > emergencyNow.value,
  ),
);

/**
 * Programa el bloqueo exacto al vencer la ventana. El sondeo de 15 s sirve
 * para detectar renovaciones, pero no debe ser lo que desbloquee el editor.
 */
function syncEmergencyExpiryTimer(): void {
  if (emergencyExpiryTimer !== undefined) {
    window.clearTimeout(emergencyExpiryTimer);
    emergencyExpiryTimer = undefined;
  }
  const edit = emergencyEdit.value;
  if (!edit) return;
  const remaining = new Date(edit.expiresAt).getTime() - Date.now();
  if (remaining <= 0) return;
  emergencyExpiryTimer = window.setTimeout(() => {
    emergencyExpiryTimer = undefined;
    emergencyNow.value = Date.now();
    if (emergencyActive.value) return;
    locked.value = true;
    editor.value?.setEditable(false, false);
    headerEditor.value?.setEditable(false, false);
    footerEditor.value?.setEditable(false, false);
    toast.warning(
      'La ventana de edición de emergencia venció. Autoriza otra desde la app Firma o termina con la última versión guardada.',
    );
    syncEmergencyPolling();
  }, remaining + 500);
}

/** Aplica el estado de emergencia del detalle y devuelve si la ventana está activa. */
function applyEmergencyState(response: DocumentDetailResponse): boolean {
  emergencyEdit.value = response.emergencyEdit ?? null;
  canEmergencyEdit.value = response.canEmergencyEdit;
  emergencyNow.value = Date.now();
  syncEmergencyExpiryTimer();
  return emergencyIsActive(emergencyEdit.value);
}

/**
 * La edición de emergencia se autoriza en la app Firma. Se consulta el detalle
 * mientras el documento siga bloqueado (para habilitar el editor en cuanto
 * llegue la autorización) y mientras la ventana siga abierta (para detectar
 * que caducó y volver a bloquear).
 */
async function refreshEmergencyAuthorization(manual = false): Promise<void> {
  const id = documentId.value;
  if (!id || remoteDeleted.value) return;
  if (emergencyPollBusy) {
    if (manual) emergencyChecking.value = true;
    return;
  }
  emergencyPollBusy = true;
  emergencyChecking.value = manual;
  try {
    const response = await api.get<DocumentDetailResponse>(`/documents/${id}`);
    const hadEmergency = Boolean(emergencyEdit.value);
    const wasActive = emergencyActive.value;
    const active = applyEmergencyState(response);
    status.value = response.document.status;
    locked.value =
      (Boolean(response.document.lockedAt) ||
        response.document.status === 'sent' ||
        response.document.status === 'cancelled' ||
        Boolean(response.document.emergencyEditOpen)) &&
      !active;
    editor.value?.setEditable(canEdit.value, false);
    headerEditor.value?.setEditable(canEdit.value && chromeOpen.value, false);
    footerEditor.value?.setEditable(canEdit.value && chromeOpen.value, false);
    if (active && !wasActive) {
      toast.success('Edición autorizada desde la app. Ya puedes editar.');
    } else if (!active && wasActive && hadEmergency) {
      toast.warning(
        'La ventana de edición de emergencia terminó. Autoriza otra desde la app Firma si necesitas seguir corrigiendo.',
      );
    }
  } catch {
    /* se reintenta en el siguiente ciclo */
  } finally {
    emergencyPollBusy = false;
    emergencyChecking.value = false;
  }
}

function syncEmergencyPolling(): void {
  const should =
    !remoteDeleted.value &&
    ((locked.value && canEmergencyEdit.value && status.value === 'sent') ||
      emergencyActive.value);
  if (should && emergencyPoll === undefined) {
    // El evento en tiempo real suele bastar; este sondeo es solo un respaldo.
    emergencyPoll = window.setInterval(() => void refreshEmergencyAuthorization(), 15000);
  } else if (!should && emergencyPoll !== undefined) {
    window.clearInterval(emergencyPoll);
    emergencyPoll = undefined;
  }
}

watch([locked, emergencyEdit, status, canEmergencyEdit], () => syncEmergencyPolling());

/* ───────────────────── Estructura y selección de la hoja ───────────────────── */
interface OutlineItem {
  pos: number;
  level: number;
  text: string;
}

const outlineOpen = ref(true);
const outline = ref<OutlineItem[]>([]);
const activeOutlinePos = ref<number | null>(null);
const pageCount = ref(0);

let saveTimer: number | undefined;
let previewTimer: number | undefined;
/** Guardado en curso: las llamadas concurrentes esperan a esta misma promesa. */
let saveInFlight: Promise<boolean> | null = null;
/** Evita que una respuesta vieja de la vista previa pise a la nueva. */
let previewRequestId = 0;

/**
 * El remitente queda bloqueado mientras el jefe revisa. El administrador
 * aprobador conserva la edición para poder corregir antes de decidir.
 */
const pendingSenderLocked = computed(
  () => Boolean(pendingMessage.value && !auth.isAdmin),
);

const canEdit = computed(
  () =>
    ((permission.value === 'owner' || permission.value === 'editor') ||
      emergencyActive.value) &&
    (!locked.value || emergencyActive.value) &&
    !pendingSenderLocked.value,
);

const canReview = computed(() =>
  Boolean(reviewMessage.value?.canApprove && pendingMessage.value && !locked.value),
);
/** Restauración aplicada a una solicitud concreta (mensaje + versión nueva). */
const restoredReview = ref<{ messageId: string; version: number } | null>(null);
const restoringReviewVersion = ref(false);
const restoreReviewConfirmOpen = ref(false);
const reviewVersionChanged = computed(() => {
  if (!reviewMessage.value) return false;
  // Restaurar el contenido enviado crea una versión nueva: el número cambia,
  // pero ya no hay nada distinto que revisar.
  if (
    restoredReview.value?.messageId === reviewMessage.value.id &&
    restoredReview.value.version === version.value
  ) {
    return false;
  }
  return reviewMessage.value.documentVersion !== version.value;
});
/** La corrección que hay ahora la guardó el propio aprobador. */
const reviewEditedByMe = computed(
  () =>
    Boolean(reviewMessage.value?.lastEditedById) &&
    reviewMessage.value?.lastEditedById === auth.user?.id,
);
const reviewRecipientNames = computed(
  () => reviewMessage.value?.recipients.map((recipient) => recipient.name).join(', ') ?? '',
);
const approveSentVersion = computed(() =>
  sendMode.value === 'approve' ? (reviewMessage.value?.documentVersion ?? null) : null,
);

/**
 * Devuelve el documento al contenido que se envió a aprobación. Es la salida
 * segura cuando una corrección posterior dejó el documento vacío o distinto:
 * el aprobador recupera la versión enviada y luego firma la versión actual.
 */
async function restoreReviewSentVersion(): Promise<void> {
  const message = reviewMessage.value;
  const id = documentId.value;
  if (!message || !id || restoringReviewVersion.value) return;

  restoringReviewVersion.value = true;
  try {
    const result = await api.post<{ version: number }>(
      `/documents/${id}/restore/${message.documentVersion}`,
      {},
    );
    await load();
    restoredReview.value = result
      ? { messageId: message.id, version: result.version }
      : null;
    restoreReviewConfirmOpen.value = false;
    toast.success(
      'Volvió la versión que se envió. Revísala y fírmala desde la app Firma.',
    );
  } catch (error) {
    toast.failure(error, 'No se pudo restaurar la versión enviada');
  } finally {
    restoringReviewVersion.value = false;
  }
}

/** Los estados finales solo los asigna el flujo de bandeja. */
const manualStatusOptions = (
  Object.entries(STATUS_LABELS) as [DocumentStatus, string][]
).filter(([value]) => value !== 'sent' && value !== 'approved' && value !== 'cancelled');

/** Valores con el número vigente para previsualizar cabecera y pie como el servidor. */
const chromeValues = computed<VariableValues>(() => ({
  ...data.value,
  [DOCUMENT_NUMBER_VARIABLE]: docNumber.value ?? numberingPreview.value?.number ?? '',
}));

const autoDescription = computed(() =>
  buildAutoDescription({
    docType: docType.value as DocType,
    schema: schema.value,
    data: data.value,
  }),
);

const chromeOpen = ref(false);
const activeChrome = ref<'body' | 'header' | 'footer'>('body');
const headerConfig = ref<ChromeConfig>(emptyChrome('header'));
const footerConfig = ref<ChromeConfig>(emptyChrome('footer'));
const headerSource = ref<ChromeSource>('design');
const footerSource = ref<ChromeSource>('design');
const inheritedChrome = ref<ResolvedChrome | null>(null);
/** Evita que cargar contenido programáticamente cree una sobrescritura. */
let syncingChrome = false;

function valueAtPath(values: VariableValues, path: string): unknown {
  const parts = path.split('.');
  let current: unknown = values;
  for (const part of parts) {
    if (current === null || current === undefined) return undefined;
    if (Array.isArray(current)) {
      const index = Number(part);
      current = Number.isInteger(index) ? current[index] : undefined;
    } else if (typeof current === 'object') {
      current = (current as Record<string, unknown>)[part];
    } else {
      return undefined;
    }
  }
  return current;
}

/**
 * Sustituye visualmente todas las variables con el mismo texto que usa el
 * servidor. Así la paginación del editor mide igual que la vista previa.
 * Las decoraciones no modifican el documento guardado.
 */
function resolveEditorVariable(variableKey: string): { text: string; title?: string } | null {
  if (variableKey === DOCUMENT_NUMBER_VARIABLE) {
    if (docNumber.value) {
      return { text: docNumber.value, title: NUMBERING_MESSAGES.variableLabel };
    }
    if (numberingPreview.value) {
      return {
        text: numberingPreview.value.number,
        title: NUMBERING_MESSAGES.variablePendingTitle,
      };
    }
    // Sin número previsto: se deja el token visible, no un hueco vacío.
    return null;
  }

  const value = valueAtPath(data.value, variableKey);
  // El servidor interpola con `formatVariableValue` (importes, fechas…): la
  // decoración debe medir exactamente el mismo texto que el PDF.
  const text = formatVariableValue(value);
  // Una variable sin valor debe seguir viéndose como {{CLAVE}} para que el
  // usuario sepa qué falta; ocultarla produce huecos invisibles en el texto.
  return text.trim() ? { text } : null;
}

/**
 * Contenido vivo del editor.
 *
 * No se usa un `computed` sobre `editor.getJSON()`: el envoltorio de Vue 3 de
 * TipTap difiere la invalidación reactiva del estado dos `requestAnimationFrame`,
 * de modo que el `computed` seguía devolviendo el documento anterior al
 * último `setContent`. Un `ref` sincronizado de forma explícita mantiene la
 * vista reactiva sin que el contenido llegue atrasado.
 */
const currentContent = shallowRef<JSONContent>({ type: 'doc', content: [] });

const editor = useEditor({
  extensions: [
    ...createEditorExtensions({
      placeholder: 'Escribe el contenido del documento…',
    }),
    VariableHighlight.configure({ resolve: resolveEditorVariable }),
    PaginationExtension,
  ],
  content: null,
  editable: false,
  editorProps: {
    attributes: {
      class: 'tiptap',
      spellcheck: 'true',
    },
  },
  onUpdate: () => {
    syncEditorContent();
    // Si el usuario vuelve a escribir contenido, el aviso de vaciado deja de
    // aplicar y el autoguardado puede continuar con normalidad.
    if (blankSaveWarning.value && !isBlankContent(currentContent.value)) {
      blankSaveWarning.value = false;
    }
    markDirty();
  },
  onFocus: () => {
    activeChrome.value = 'body';
  },
});

/** Refleja en la vista el contenido real del editor. */
function syncEditorContent(): void {
  currentContent.value = readEditorContent(editor.value);
  refreshOutline();
}

/** Reconstruye el índice de títulos con sus posiciones ProseMirror. */
function refreshOutline(): void {
  const instance = editor.value;
  if (!instance || instance.isDestroyed) {
    outline.value = [];
    return;
  }
  const items: OutlineItem[] = [];
  instance.state.doc.descendants((node, pos) => {
    if (node.type.name !== 'heading') return true;
    const text = node.textContent.trim();
    if (text) {
      items.push({ pos, level: Number(node.attrs.level) || 1, text });
    }
    return true;
  });
  outline.value = items;
  syncActiveOutline();
}

function syncActiveOutline(): void {
  const instance = editor.value;
  if (!instance) return;
  const from = instance.state.selection.from;
  let active: number | null = null;
  for (const item of outline.value) {
    if (item.pos <= from) active = item.pos;
    else break;
  }
  activeOutlinePos.value = active;
}

function goToOutline(pos: number): void {
  const instance = editor.value;
  if (!instance) return;
  instance.chain().focus().setTextSelection(pos + 1).scrollIntoView().run();
}

/* ─────────────── Protección contra guardar un documento vacío ─────────────── */

/** Referencia a la hoja para pedirle que recalcule la paginación. */
const documentSheet = ref<{ refreshPagination: () => void } | null>(null);

/**
 * Fuerza el recálculo de la paginación tras cargar contenido o cambiar el
 * diseño/cabecera/pie. `nextTick` deja que Vue aplique el nuevo DOM antes de
 * medir las franjas de la hoja.
 */
function refreshSheetPagination(): void {
  void nextTick(() => {
    documentSheet.value?.refreshPagination();
  });
}

/* ─────────── Layout de paginación medido por el servidor ─────────── */

const LAYOUT_DEBOUNCE_MS = 400;
const serverLayout = ref<ServerLayoutState | null>(null);
let layoutTimer: number | undefined;
let layoutGeneration = 0;

function cancelScheduledLayout(): void {
  if (layoutTimer !== undefined) {
    window.clearTimeout(layoutTimer);
    layoutTimer = undefined;
  }
}

/**
 * Programa la petición del layout real (Chrome). Cada programación invalida
 * la anterior: una respuesta de un contenido o documento viejo no puede pisar
 * el layout actual del editor.
 */
function scheduleServerLayout(delay = LAYOUT_DEBOUNCE_MS): void {
  cancelScheduledLayout();
  layoutGeneration += 1;
  const generation = layoutGeneration;

  // Sin fila en la base de datos no hay endpoint al que pedir el layout; el
  // documento nuevo sigue usando el motor local.
  if (isNew.value || !documentId.value) {
    serverLayout.value = null;
    return;
  }

  layoutTimer = window.setTimeout(() => {
    layoutTimer = undefined;
    void requestServerLayout(generation);
  }, delay);
}

async function requestServerLayout(generation: number): Promise<void> {
  const id = documentId.value;
  const instance = editor.value;
  if (!id || !instance || instance.isDestroyed || generation !== layoutGeneration) return;

  try {
    const response = await api.post<ServerLayoutState>(`/documents/${id}/layout`, {
      content: readEditorContent(instance),
      // `chromeValues` incluye `numero_documento`: el servidor debe paginar
      // con el mismo texto que muestra el editor (el número real o el previsto).
      data: chromeValues.value,
      title: title.value.trim() || 'Sin título',
      chrome: {
        header: headerConfig.value,
        footer: footerConfig.value,
        headerSource: headerSource.value,
        footerSource: footerSource.value,
      },
    });

    if (generation !== layoutGeneration) return;
    serverLayout.value = response;
  } catch {
    // Un fallo de layout no se muestra al usuario: el motor local mide el DOM
    // y sigue paginando mientras el servidor no responda un layout válido.
    if (generation !== layoutGeneration) return;
    serverLayout.value = null;
  }
}

// Al cambiar de documento se descarta el layout anterior antes de que llegue
// el del documento nuevo.
watch(documentId, () => {
  cancelScheduledLayout();
  layoutGeneration += 1;
  serverLayout.value = null;
});

// Cualquier cambio que altere el reparto de bloques invalida el layout.
// `docNumber`/`numberingPreview` entran porque `chromeValues` (el texto de
// `numero_documento`) forma parte del contenido que mide el servidor.
watch(
  [currentContent, title, headerConfig, footerConfig, design, docNumber, numberingPreview],
  () => scheduleServerLayout(),
);
watch(data, () => scheduleServerLayout(), { deep: true });

// El diseño, la cabecera y el pie cambian los márgenes útiles de la hoja:
// hay que recalcular los cortes de página cuando cualquiera de ellos cambia.
watch([design, headerConfig, footerConfig], () => refreshSheetPagination());

/** Vuelve a poner en el editor la última versión confirmada por el servidor. */
function restorePersistedContent(): void {
  const content = lastPersistedContent.value;
  const instance = editor.value;
  if (!content || !instance || instance.isDestroyed) return;

  setEditorContentWithoutHistory(instance, content);
  instance.commands.setTextSelection(1);
  syncEditorContent();
  refreshVariableDecorations();
  window.clearTimeout(saveTimer);
  dirty.value = false;
  blankSaveWarning.value = false;
  allowBlankSaveOnce = false;
  refreshSheetPagination();
  toast.success('Se restauró la última versión guardada');
}

/** El usuario confirma que quiere persistir el documento vacío. */
async function saveBlankAnyway(): Promise<void> {
  allowBlankSaveOnce = true;
  blankSaveWarning.value = false;
  const saved = await save(false, documentId.value);
  // Si no llegó a guardarse (sin permisos, editor no listo, error de red) se
  // vuelve a armar la guardia para no persistir vacío sin confirmación.
  if (!saved) allowBlankSaveOnce = false;
}

function closeAssistant(): void {
  assistantOpen.value = false;
  assistantPrefill.value = '';
}

function toggleAssistant(): void {
  if (assistantOpen.value) closeAssistant();
  else openAssistantWithPrompt('');
}

function openAssistantWithPrompt(prompt: string): void {
  inlineDiscard();
  assistantPrefill.value = prompt.trim();
  assistantOpen.value = true;
  rightTab.value = 'ai';
}

function insertTableFromAiBar(): void {
  const instance = editor.value;
  if (!instance) return;
  instance.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run();
  markDirty();
}

watch(
  editor,
  (instance, _previous, onCleanup) => {
    if (!instance) return;
    const sync = (): void => syncActiveOutline();
    instance.on('selectionUpdate', sync);
    refreshOutline();
    onCleanup(() => instance.off('selectionUpdate', sync));
  },
  { immediate: true },
);

const {
  selectionText: inlineSelectionText,
  hasSelection: inlineHasSelection,
  busy: inlineBusy,
  error: inlineError,
  result: inlineResult,
  previewHtml: inlinePreviewHtml,
  submit: inlineSubmit,
  retry: inlineRetry,
  apply: inlineApply,
  discard: inlineDiscard,
} = useInlineAi({
  editor: computed(() => editor.value),
  documentId,
  templateId,
  docType,
  title,
  templateName: modelName,
  canEdit,
  onApplied: () => {
    markDirty();
  },
});

/**
 * Esquema visible en el panel de datos.
 *
 * Cuando el asistente integra el cuerpo redactable en la hoja, el marcador
 * `{{clave}}` desaparece del contenido: el campo deja de mostrarse para no
 * duplicar la edición (la prosa ya vive en el documento).
 */
const effectiveSchema = computed(() => {
  if (loading.value) return schema.value;
  const body = resolveBodyVariable(schema.value);
  return schema.value.filter(
    (variable) => !(body && variable.key === body.key && !contentHasVariable(currentContent.value, variable.key)),
  );
});

/* ─────────────────── Cabecera y pie editables ─────────────────── */

function chromeEditorOptions(kind: ChromeKind) {
  return {
    extensions: [
      ...createEditorExtensions({
        placeholder:
          kind === 'header'
            ? 'Cabecera: texto, logo o cintillo institucional…'
            : 'Pie: texto, {page} y {total} para la numeración…',
        pageBreak: false,
      }),
      VariableHighlight.configure({ resolve: resolveEditorVariable }),
    ],
    content: null,
    editable: false,
    editorProps: {
      attributes: {
        class: 'tiptap',
        spellcheck: 'true',
      },
    },
    onUpdate: () => onChromeUpdate(kind),
    onFocus: () => {
      activeChrome.value = kind;
    },
  };
}

const headerEditor = useEditor(chromeEditorOptions('header'));
const footerEditor = useEditor(chromeEditorOptions('footer'));

function refreshVariableDecorations(): void {
  for (const instance of [editor.value, headerEditor.value, footerEditor.value]) {
    const view = instance?.view;
    if (view) view.dispatch(view.state.tr.setMeta(VARIABLE_HIGHLIGHT_REFRESH, true));
  }
}

// El valor que sustituye a `{{numero_documento}}` debe refrescarse cuando se
// asigna el número o cambia el previsto.
watch([docNumber, numberingPreview], refreshVariableDecorations);

// Al escribir en el panel de datos, las decoraciones del cuerpo, cabecera y
// pie deben reflejar el valor nuevo inmediatamente. Sin este watcher el texto
// seguía mostrando el valor anterior (o el token oculto) hasta la siguiente
// transacción del editor.
watch(data, refreshVariableDecorations, { deep: true });

const activeEditor = computed(() => {
  if (activeChrome.value === 'header') return headerEditor.value ?? null;
  if (activeChrome.value === 'footer') return footerEditor.value ?? null;
  return editor.value ?? null;
});

watch(canEdit, (editable) => {
  // `setEditable` emite un evento `update` en TipTap v3: sin el segundo
  // argumento marcaba el documento como modificado (y guardaba un borrador
  // vacío) sin que el usuario hubiera escrito nada.
  editor.value?.setEditable(editable, false);
  headerEditor.value?.setEditable(editable && chromeOpen.value, false);
  footerEditor.value?.setEditable(editable && chromeOpen.value, false);
});

watch(chromeOpen, (open) => {
  // No tocamos el editor del cuerpo al abrir/cerrar las bandas: cambiar su
  // estado `editable` puede emitir una actualización y marcar el documento
  // como modificado sin que el usuario haya editado nada.
  headerEditor.value?.setEditable(canEdit.value && open, false);
  footerEditor.value?.setEditable(canEdit.value && open, false);
});

function chromeConfigFor(kind: ChromeKind): ChromeConfig {
  return kind === 'header' ? headerConfig.value : footerConfig.value;
}

function chromeEditorFor(kind: ChromeKind) {
  return kind === 'header' ? headerEditor.value : footerEditor.value;
}

function setChromeContent(kind: ChromeKind, content: JSONContent): void {
  syncingChrome = true;
  setEditorContentWithoutHistory(chromeEditorFor(kind), content);
  queueMicrotask(() => {
    syncingChrome = false;
  });
}

function applyChromeConfig(
  kind: ChromeKind,
  config: ChromeConfig,
  source: ChromeSource,
  syncContent = false,
): void {
  if (kind === 'header') {
    headerConfig.value = config;
    headerSource.value = source;
  } else {
    footerConfig.value = config;
    footerSource.value = source;
  }
  // Solo se reinyecta contenido cuando la banda cambia por carga o reset;
  // hacerlo en cada pulsación rompería la selección y el historial de TipTap.
  if (syncContent) setChromeContent(kind, config.content);
}

/** Cualquier edición dentro de la banda crea una sobrescritura del documento. */
function onChromeUpdate(kind: ChromeKind): void {
  // TipTap puede emitir una actualización al cambiar `editable`; solo
  // consideramos edición real cuando la banda está activa en modo chrome.
  if (syncingChrome || !canEdit.value || !chromeOpen.value || activeChrome.value !== kind) return;
  const current = chromeConfigFor(kind);
  const content = chromeEditorFor(kind)?.getJSON() ?? current.content;
  // Si el usuario escribe en una banda oculta, se muestra automáticamente.
  applyChromeConfig(kind, { ...current, enabled: true, content }, 'document');
  markDirty();
}

function toggleChrome(kind: ChromeKind, enabled: boolean): void {
  if (!canEdit.value) return;
  const current = chromeConfigFor(kind);
  applyChromeConfig(kind, { ...current, enabled }, 'document');
  markDirty();
}

function setChromeHeight(kind: ChromeKind, heightMm: number): void {
  if (!canEdit.value) return;
  const current = chromeConfigFor(kind);
  const clamped = Math.min(80, Math.max(5, Math.round(heightMm * 10) / 10));
  applyChromeConfig(kind, { ...current, heightMm: clamped }, 'document');
  markDirty();
}

function setChromeWidth(kind: ChromeKind, widthPercent: number): void {
  if (!canEdit.value) return;
  const current = chromeConfigFor(kind);
  applyChromeConfig(
    kind,
    { ...current, widthPercent: clampChromeWidth(widthPercent) },
    'document',
  );
  markDirty();
}

/** Quita la sobrescritura y vuelve a lo heredado de plantilla/diseño. */
function resetChrome(kind: ChromeKind): void {
  if (!canEdit.value || !inheritedChrome.value) return;
  const inherited = kind === 'header' ? inheritedChrome.value.header : inheritedChrome.value.footer;
  const source = kind === 'header' ? inheritedChrome.value.headerSource : inheritedChrome.value.footerSource;
  // `inheritedChrome` es reactivo; se copia como JSON para quitar los proxies.
  applyChromeConfig(kind, JSON.parse(JSON.stringify(inherited)) as ChromeConfig, source, true);
  markDirty();
}

function toggleChromeMode(): void {
  if (!canEdit.value) return;
  chromeOpen.value = !chromeOpen.value;
  if (!chromeOpen.value) {
    activeChrome.value = 'body';
    editor.value?.commands.focus();
  }
}

/** Configuración que se envía al guardar; null conserva la herencia. */
function chromePayload(kind: ChromeKind): ChromeConfig | null {
  const source = kind === 'header' ? headerSource.value : footerSource.value;
  if (source !== 'document') return null;
  const current = chromeConfigFor(kind);
  const content = chromeEditorFor(kind)?.getJSON() ?? current.content;
  return { ...current, content };
}

/**
 * Estado del botón Guardar. Después de la vista previa el documento ya está
 * guardado: el botón debe decirlo, no quedarse como un «Guardar» gris.
 */
const saveButtonLabel = computed(() => {
  if (saving.value) return 'Guardando…';
  if (dirty.value) return 'Guardar';
  if (isNew.value) return 'Guardar';
  return 'Guardado';
});

const saveButtonTitle = computed(() => {
  if (dirty.value) return 'Guardar en el servidor';
  if (isNew.value) return 'Aún no hay cambios que guardar';
  return 'Todo guardado';
});

const saveLabel = computed(() => {
  if (saving.value) return 'Guardando…';
  if (isNew.value) {
    return dirty.value ? 'Borrador en este navegador · sin guardar' : 'Borrador en este navegador';
  }
  if (conflict.value) return 'Conflicto de versión';
  if (dirty.value) return 'Cambios sin guardar';
  if (lastSavedAt.value) return `Guardado ${relativeTime(lastSavedAt.value)}`;
  return 'Sin cambios';
});

async function load(): Promise<void> {
  const id = documentId.value;
  if (!id) {
    loading.value = false;
    void router.replace({ name: 'documents' });
    return;
  }

  loading.value = true;
  loadError.value = '';
  try {
    const response = await api.get<DocumentDetailResponse>(`/documents/${id}`);
    title.value = response.document.title;
    description.value = response.document.description ?? '';
    docNumber.value = response.document.docNumber;
    numberingPreview.value = response.document.numberingPreview ?? null;
    docType.value = response.document.docType;
    status.value = response.document.status;
    permission.value = response.document.permission;
    version.value = response.document.version;
    const active = applyEmergencyState(response);
    locked.value =
      (Boolean(response.document.lockedAt) ||
        response.document.status === 'sent' ||
        response.document.status === 'cancelled' ||
        Boolean(response.document.emergencyEditOpen)) &&
      !active;
    canExport.value = response.canExport;
    exportAccess.value = response.exportAccess ?? null;
    pendingMessage.value = response.document.pendingMessage ?? null;
    lastRejection.value = response.document.lastRejection ?? null;
    rejectionPanelOpen.value = true;
    reviewExpanded.value = false;
    data.value = response.document.data ?? {};
    schema.value = response.templateSchema ?? [];
    modelName.value = response.templateName;
    design.value = response.design?.tokens ?? response.document.designTokens ?? null;
    shares.value = response.shares ?? [];
    ownerName.value = response.document.ownerName;
    lastSavedAt.value = new Date(response.document.updatedAt);

    lastPersistedContent.value = structuredClone(response.document.content);
    blankSaveWarning.value = false;
    allowBlankSaveOnce = false;
    setEditorContentWithoutHistory(editor.value, response.document.content);
    editor.value?.commands.setTextSelection(1);
    editor.value?.setEditable(canEdit.value, false);
    syncEditorContent();
    refreshVariableDecorations();
    refreshSheetPagination();

    inheritedChrome.value = response.inheritedChrome;
    headerConfig.value = structuredClone(response.chrome.header);
    footerConfig.value = structuredClone(response.chrome.footer);
    headerSource.value = response.chrome.headerSource;
    footerSource.value = response.chrome.footerSource;
    setChromeContent('header', headerConfig.value.content);
    setChromeContent('footer', footerConfig.value.content);
    headerEditor.value?.setEditable(canEdit.value && chromeOpen.value, false);
    footerEditor.value?.setEditable(canEdit.value && chromeOpen.value, false);
    activeChrome.value = 'body';

    dirty.value = false;
    conflict.value = false;
    previewMode.value = false;
    previewHtml.value = '';
    liveNotice.value = null;
    remoteDeleted.value = false;
    remoteRevoked.value = false;
    void loadReviewMessage();
    // Con el documento y las bandas ya cargados se pide el layout real.
    scheduleServerLayout();
    // Si el envío venía pedido desde la vista «nueva», ahora que el documento
    // ya tiene id se abre el diálogo sin que el usuario tenga que repetir el clic.
    consumePendingSend();
  } catch (error) {
    takePendingSend();
    loadError.value = explainError(error, 'No se pudo cargar el documento');
  } finally {
    loading.value = false;
  }
}

/**
 * Carga el mensaje completo del envío pendiente para que el jefe pueda
 * revisarlo y decidir sin salir del editor.
 */
async function loadReviewMessage(): Promise<void> {
  if (!pendingMessage.value || !auth.isAdmin) {
    reviewMessage.value = null;
    reviewError.value = false;
    reviewLoading.value = false;
    return;
  }

  reviewLoading.value = true;
  reviewError.value = false;
  try {
    reviewMessage.value = await api.get<InboxMessageDetail>(
      `/inbox/${pendingMessage.value.id}`,
    );
  } catch {
    reviewMessage.value = null;
    reviewError.value = true;
  } finally {
    reviewLoading.value = false;
  }
}

/**
 * Prepara el editor para un documento que todavía no existe en la base de
 * datos. No crea ninguna fila: hidrata desde la plantilla (o en blanco) y
 * recupera el borrador guardado en este navegador, si lo hay.
 */
async function hydrateNewDocument(): Promise<void> {
  loading.value = true;
  loadError.value = '';
  permission.value = 'owner';
  status.value = 'draft';
  locked.value = false;
  // Un borrador no se exporta: la exportación se habilita al firmar y sellar.
  canExport.value = auth.isAdmin;
  exportAccess.value = {
    signed: false,
    allowed: auth.isAdmin,
    unlockable: false,
    unlocked: false,
    unlockedUntil: null,
    hasSigningDevice: false,
  };
  pendingMessage.value = null;
  lastRejection.value = null;
  shares.value = [];
  ownerName.value = auth.user?.name ?? '';
  docNumber.value = null;
  numberingPreview.value = null;
  conflict.value = false;
  blankSaveWarning.value = false;
  allowBlankSaveOnce = false;

  const draft = readLocalDraft();

  try {
    if (templateId.value) {
      const response = await api.get<TemplateDetailResponse>(`/templates/${templateId.value}`);
      const template = response.template;

      title.value = draft?.title ?? template.name;
      description.value = draft?.description ?? (template.description ?? '').slice(0, 500);
      docType.value = template.docType;
      schema.value = template.schema ?? [];
      modelName.value = template.name;
      data.value = { ...defaultData(template.schema ?? []), ...(draft?.data ?? {}) };
      design.value = response.design?.tokens ?? null;
      inheritedChrome.value = response.inheritedChrome;
      numberingPreview.value = response.numberingPreview ?? null;

      const header = draft?.header ?? response.chrome.header;
      headerConfig.value = structuredClone(header);
      headerSource.value = draft?.header ? 'document' : response.chrome.headerSource;
      const footer = draft?.footer ?? response.chrome.footer;
      footerConfig.value = structuredClone(footer);
      footerSource.value = draft?.footer ? 'document' : response.chrome.footerSource;
      setChromeContent('header', headerConfig.value.content);
      setChromeContent('footer', footerConfig.value.content);

      // Un borrador heredado (v1) puede haberse guardado con el cuerpo vacío:
      // en ese caso se conservan el resto de sus datos (título, variables,
      // cabecera) y se restituye el cuerpo original de la plantilla. Un
      // borrador v2 en blanco es intencional y se respeta tal cual.
      const legacyBlankDraft =
        draft !== null &&
        draft.version !== DRAFT_VERSION &&
        isBlankContent(draft.content) &&
        !isBlankContent(template.body);

      const body = legacyBlankDraft ? template.body : (draft?.content ?? template.body);

      setEditorContentWithoutHistory(editor.value, body);
    } else {
      title.value = draft?.title ?? 'Documento sin título';
      description.value = draft?.description ?? '';
      docType.value = 'blank';
      schema.value = [];
      modelName.value = null;
      data.value = draft?.data ?? {};
      design.value = null;
      inheritedChrome.value = null;
      headerConfig.value = emptyChrome('header');
      footerConfig.value = emptyChrome('footer');
      headerSource.value = 'design';
      footerSource.value = 'design';
      setChromeContent('header', headerConfig.value.content);
      setChromeContent('footer', footerConfig.value.content);
      // Un borrador heredado en blanco no debe tapar la hoja inicial.
      const legacyBlankDraft =
        draft !== null &&
        draft.version !== DRAFT_VERSION &&
        isBlankContent(draft.content);
      const blankBody = legacyBlankDraft
        ? BLANK_CONTENT
        : (draft?.content ?? BLANK_CONTENT);
      setEditorContentWithoutHistory(editor.value, blankBody);
    }

    editor.value?.commands.setTextSelection(1);
    editor.value?.setEditable(canEdit.value, false);
    headerEditor.value?.setEditable(false, false);
    footerEditor.value?.setEditable(false, false);
    syncEditorContent();
    refreshVariableDecorations();
    refreshSheetPagination();
    activeChrome.value = 'body';
    // Un documento nuevo no tiene endpoint de layout; esto limpia cualquier
    // layout heredado de la navegación anterior y deja el motor local.
    scheduleServerLayout();

    dirty.value = Boolean(draft);
    lastSavedAt.value = draft ? new Date(draft.savedAt) : null;
    previewMode.value = false;
    previewHtml.value = '';
    if (draft) {
      toast.success('Se recuperó el borrador guardado en este navegador');
      // Si el borrador era heredado y se reparó con el cuerpo de la
      // plantilla, se reescribe ya con la versión actual para no tener que
      // repararlo en cada visita.
      if (draft.version !== DRAFT_VERSION) persistLocalDraft(draftStorageKey());
    }
  } catch (error) {
    loadError.value = explainError(error, 'No se pudo preparar el documento');
  } finally {
    loading.value = false;
  }
}

/**
 * Crea la fila del documento en la base de datos con el contenido actual.
 * Es la única vía por la que un documento nuevo llega a existir.
 */
async function materialize(
  navigateToDocument = true,
  openPreview = false,
): Promise<string | null> {
  if (!isNew.value) return documentId.value;
  if (saving.value) return null;

  const content = readContentForSave();
  if (!content) {
    toast.warning('El editor todavía no está listo. Espera un momento y vuelve a intentarlo.');
    return null;
  }

  saving.value = true;
  try {
    const response = await api.post<{ document: DocumentSummary }>('/documents', {
      templateId: templateId.value ?? undefined,
      title: title.value.trim() || 'Documento sin título',
      description: description.value.trim(),
      docType: docType.value,
      data: data.value,
      content,
      header: chromePayload('header'),
      footer: chromePayload('footer'),
      ...(aiApplied.value ? { ai: true } : {}),
    });

    const created = response.document;
    lastPersistedContent.value = structuredClone(content);
    blankSaveWarning.value = false;
    allowBlankSaveOnce = false;

    // La conversación del asistente sobrevive a la materialización: se mueve
    // de la clave de «documento nuevo» a la del documento ya creado.
    try {
      const previousKey = assistantStorageKey.value;
      const chat = localStorage.getItem(previousKey);
      if (chat) {
        localStorage.setItem(`sirpef:ai-chat:doc:${created.id}`, chat);
        localStorage.removeItem(previousKey);
      }
    } catch {
      /* almacenamiento no disponible */
    }

    clearLocalDraft();
    dirty.value = false;
    conflict.value = false;
    aiApplied.value = false;
    version.value = created.version;
    docNumber.value = created.docNumber;
    numberingPreview.value = created.numberingPreview ?? null;
    lastSavedAt.value = new Date(created.updatedAt);

    if (navigateToDocument) {
      const query = { ...route.query };
      if (openPreview) query.preview = '1';
      else delete query.preview;
      await router.replace({
        name: 'document',
        params: { id: created.id },
        query,
      });
    }
    return created.id;
  } catch (error) {
    toast.failure(error, 'No se pudo crear el documento');
    return null;
  } finally {
    saving.value = false;
    const pending = pendingLiveEvent;
    pendingLiveEvent = null;
    if (pending) handleLiveEvent(pending);
  }
}

function markDirty(): void {
  if (!canEdit.value) return;
  dirty.value = true;
  // Un documento nuevo nunca se guarda en la base de datos por autoguardado:
  // se conserva en el navegador hasta que el usuario pulsa Guardar/Enviar.
  if (isNew.value) {
    scheduleLocalDraftPersist();
    return;
  }
  window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => void save(), 1400);
}

async function save(checkpoint = false, targetId: string | null = documentId.value): Promise<boolean> {
  // Si ya hay un guardado en curso, se espera y, si el documento sigue sucio
  // o se pidió un punto de control, se encola otro. Antes se retornaba sin
  // guardar y la vista previa salía con la versión anterior.
  if (saveInFlight) {
    const previous = await saveInFlight;
    if (dirty.value || checkpoint) return save(checkpoint, targetId);
    return previous;
  }

  if (isNew.value && !targetId) {
    // Un borrador local recién abierto desde una plantilla aún no está
    // «sucio», pero el aviso pide guardarlo: debe poder materializarse tal cual.
    const id = await materialize();
    return Boolean(id);
  }
  if (!targetId) return false;
  if (!canEdit.value) {
    if (dirty.value && emergencyEdit.value && !emergencyActive.value) {
      toast.warning(
        'La ventana de edición de emergencia venció: los cambios sin guardar no se pueden enviar. Autoriza otra desde la app Firma o termina con la última versión guardada.',
      );
    }
    return false;
  }
  if (remoteDeleted.value || remoteRevoked.value) {
    toast.warning('El documento ya no está disponible para guardar.');
    return false;
  }
  if (!checkpoint && !dirty.value) return true;

  const run = performSave(checkpoint, targetId);
  saveInFlight = run;
  try {
    return await run;
  } finally {
    if (saveInFlight === run) saveInFlight = null;
  }
}

async function performSave(checkpoint: boolean, targetId: string): Promise<boolean> {
  window.clearTimeout(saveTimer);
  saving.value = true;

  const content = readContentForSave();
  if (!content) {
    saving.value = false;
    toast.warning('El editor todavía no está listo. Espera un momento y vuelve a guardar.');
    return false;
  }

  // Un documento que estaba guardado con contenido no debe persistirse vacío
  // por accidente (por ejemplo, al deshacer hasta el documento inicial). El
  // aviso se muestra una sola vez aunque el autoguardado vuelva a intentarlo.
  if (
    !allowBlankSaveOnce &&
    isBlankContent(content) &&
    lastPersistedContent.value !== null &&
    !isBlankContent(lastPersistedContent.value)
  ) {
    blankSaveWarning.value = true;
    saving.value = false;
    return false;
  }

  try {
    const response = await api.put<{ version: number; updatedAt: string }>(
      `/documents/${targetId}/content`,
      {
        content,
        header: chromePayload('header'),
        footer: chromePayload('footer'),
        data: data.value,
        title: title.value.trim() || 'Sin título',
        description: description.value.trim(),
        expectedVersion: version.value,
        checkpoint,
        ...(aiApplied.value && !checkpoint ? { ai: true } : {}),
      },
    );

    version.value = response.version;
    lastSavedAt.value = new Date(response.updatedAt);
    lastPersistedContent.value = structuredClone(content);
    dirty.value = false;
    conflict.value = false;
    aiApplied.value = false;
    blankSaveWarning.value = false;

    // El servidor acaba de persistir este contenido: su medición es la que
    // debe mandar en la paginación del editor.
    scheduleServerLayout();

    if (checkpoint) toast.success('Punto de control guardado');
    return true;
  } catch (error) {
    const apiError = error as { status?: number; code?: string; message?: string };
    if (
      apiError.code === 'EMERGENCY_EDIT_EXPIRED' ||
      apiError.code === 'EMERGENCY_EDIT_REQUIRED'
    ) {
      // Los cambios siguen en el editor: al reautorizar se pueden guardar.
      toast.warning(
        apiError.message ??
          'La ventana de edición de emergencia terminó. Autoriza otra desde la app Firma.',
      );
      await refreshEmergencyAuthorization();
      return false;
    }
    if (apiError.code === 'EMERGENCY_EDIT_NOT_APPROVER') {
      toast.failure(
        error,
        'Solo el administrador que aprobó este documento puede editarlo de emergencia.',
      );
      return false;
    }
    if (apiError.code === 'DOCUMENT_LOCKED') {
      dirty.value = false;
      toast.warning(apiError.message ?? 'El documento fue aprobado y enviado; ahora es de solo lectura.');
      await load();
      return false;
    }
    if (apiError.status === 409) {
      conflict.value = true;
      toast.warning('Otra sesión modificó el documento. Revisa el conflicto.');
    } else {
      toast.failure(error, 'No se pudo guardar el documento');
    }
    return false;
  } finally {
    allowBlankSaveOnce = false;
    saving.value = false;
  }
}

async function saveAndExit(): Promise<void> {
  if (isNew.value) {
    const id = await materialize(false);
    if (!id) return;
    toast.success('Documento guardado');
    await router.replace({ name: 'documents' });
    return;
  }

  const id = documentId.value;
  if (!id || !canEdit.value || saving.value) return;

  window.clearTimeout(saveTimer);
  if (dirty.value) await save(false, id);
  if (dirty.value || conflict.value) return;

  toast.success('Documento guardado');
  await router.replace(backTarget.value);
}

/**
 * Guarda los cambios pendientes antes de abrir el diálogo de envío.
 *
 * Con un documento nuevo, crearlo cambia la ruta y `App.vue` remonta la
 * vista: la intención se anota antes y la recoge la instancia nueva al
 * terminar de cargar (ver `consumePendingSend`).
 */
async function openSendDialog(prefill?: {
  subject?: string;
  body?: string;
  recipientIds?: string[];
}): Promise<void> {
  if (!canEdit.value) return;
  if (pendingMessage.value) {
    toast.info('Este documento ya tiene un envío pendiente de aprobación. La decisión se toma en la app.');
    return;
  }
  // Los datos obligatorios se comprueban antes de crear o enviar nada.
  if (warnMissingRequired()) return;
  sendMode.value = 'send';
  approveMessageId.value = null;

  if (isNew.value) {
    setPendingSend({
      subject: prefill?.subject ?? '',
      body: prefill?.body ?? '',
      recipientIds: prefill?.recipientIds ?? [],
    });
    const id = await materialize();
    if (!id) takePendingSend();
    return;
  }

  if (dirty.value) await save();
  if (dirty.value || conflict.value) {
    toast.warning('No se pudo guardar el documento. Revisa el conflicto antes de enviarlo.');
    return;
  }
  sendPrefill.value = {
    subject: prefill?.subject ?? '',
    body: prefill?.body ?? '',
    recipientIds: prefill?.recipientIds ?? [],
  };
  sendOpen.value = true;
}

/** Abre el diálogo de envío si venía pedido desde antes del remontaje. */
function consumePendingSend(): void {
  const prefill = takePendingSend();
  if (!prefill) return;
  if (isNew.value || !canEdit.value || pendingMessage.value) return;

  sendMode.value = 'send';
  approveMessageId.value = null;
  sendPrefill.value = {
    subject: prefill.subject ?? '',
    body: prefill.body ?? '',
    recipientIds: prefill.recipientIds ?? [],
  };
  sendOpen.value = true;
}

/** Abre la aprobación del envío pendiente sin salir del editor. */
async function openApproveDialog(): Promise<void> {
  if (!reviewMessage.value) return;
  if (warnMissingRequired()) return;
  if (dirty.value) await save();
  if (dirty.value || conflict.value) return;

  sendMode.value = 'approve';
  approveMessageId.value = reviewMessage.value.id;
  sendPrefill.value = {
    subject: reviewMessage.value.subject,
    body: reviewMessage.value.body,
    recipientIds: reviewMessage.value.recipients.map((recipient) => recipient.userId),
  };
  sendOpen.value = true;
}

function openRejectDialog(): void {
  rejectOpen.value = true;
}

async function onRejected(): Promise<void> {
  rejectOpen.value = false;
  await load();
}

function openHistory(initialVersion: number | null = null): void {
  reviewInitialVersion.value = initialVersion;
  historyOpen.value = true;
}

/** Reenvía el documento con los datos del envío rechazado. */
function resendRejected(): void {
  if (!lastRejection.value) return;
  void openSendDialog({
    subject: lastRejection.value.subject,
    body: lastRejection.value.body,
    recipientIds: lastRejection.value.recipientIds,
  });
}

async function onSent(payload?: { id: string; status: 'sent' | 'pending_approval' }): Promise<void> {
  const wasApprove = sendMode.value === 'approve';
  sendOpen.value = false;
  sendMode.value = 'send';
  approveMessageId.value = null;
  await refreshInbox();

  // Al aprobar desde el editor, el documento se sella y se queda a la vista.
  if (wasApprove) {
    await load();
    return;
  }

  // El envío del administrador ya no se autoaprueba: queda en su bandeja y se
  // aprueba en la app. Llevarlo allí evita que parezca que «no hizo nada».
  if (payload?.status === 'pending_approval' && auth.isAdmin) {
    await router.push({ name: 'inbox' });
    return;
  }

  // Al corregir y reenviar, lleva de vuelta al mensaje para que el asistente
  // vea de inmediato el estado «Esperando aprobación».
  if ((lastRejection.value || fromInbox.value) && payload?.id) {
    await router.replace({ name: 'inbox-message', params: { id: payload.id } });
    return;
  }

  await load();
}

async function overwriteConflict(): Promise<void> {
  const id = documentId.value;
  if (!id) return;
  try {
    const fresh = await api.get<DocumentDetailResponse>(`/documents/${id}`);
    version.value = fresh.document.version;
    conflict.value = false;
    dirty.value = true;
    await save();
  } catch (error) {
    toast.failure(error, 'No se pudo resolver el conflicto');
  }
}

async function updateStatus(next: DocumentStatus): Promise<void> {
  let id = documentId.value;
  if (!id) {
    if (!isNew.value || !auth.isAdmin || !canEdit.value) return;
    id = await materialize();
    if (!id) return;
  }
  if (!auth.isAdmin || !canEdit.value) return;
  const previous = status.value;
  status.value = next;
  try {
    await api.patch(`/documents/${id}`, { status: next });
    toast.success(`Estado: ${STATUS_LABELS[next]}`);
    await load();
  } catch (error) {
    status.value = previous;
    toast.failure(error, 'No se pudo cambiar el estado');
  }
}

function useAutoDescription(): void {
  if (!autoDescription.value) return;
  description.value = autoDescription.value;
  markDirty();
}

/**
 * Un borrador no tiene número definitivo. El archivo sale con la marca
 * «(previsto)»; conviene avisar antes de que lo impriman o lo envíen.
 */
function confirmProvisionalNumber(): boolean {
  if (docNumber.value) return true;
  return window.confirm(
    'Este documento todavía no tiene número definitivo: en el archivo aparecerá «(previsto)». ¿Quieres descargarlo igualmente?',
  );
}

/** Refresca el estado de exportación (por ejemplo, tras consumir el QR). */
async function refreshExportAccess(): Promise<void> {
  const id = documentId.value;
  if (!id) return;
  try {
    exportAccess.value = await api.get<ExportAccess>(`/documents/${id}/export-access`);
  } catch {
    // El siguiente intento de exportación dará el mensaje correcto.
  }
}

/**
 * Comprueba que la sesión actual puede descargar. Si el documento está
 * firmado y el usuario es administrador pero falta el escaneo, abre la
 * tarjeta del QR en lugar de dejar que el servidor rechace la descarga.
 */
function requireExportAccess(): boolean {
  const access = exportAccess.value;
  if (!access?.signed) {
    toast.warning('Firma y envía el documento para poder exportarlo.');
    return false;
  }
  if (!access.allowed) {
    toast.error(EXPORT_FORBIDDEN_MESSAGE);
    return false;
  }
  if (!access.unlocked) {
    exportUnlockOpen.value = true;
    return false;
  }
  return true;
}

async function exportAs(format: 'pdf' | 'docx' | 'html'): Promise<void> {
  if (!requireExportAccess()) return;
  if (!confirmProvisionalNumber()) return;
  let id = documentId.value;
  if (!id) {
    if (!isNew.value) return;
    id = await materialize();
    if (!id) return;
  }
  try {
    if (dirty.value) await save(true, id);
    await downloadFile(`/documents/${id}/export/${format}`);
    toast.success(`Archivo ${format.toUpperCase()} generado`);
    await refreshExportAccess();
  } catch (error) {
    toast.failure(error, 'No se pudo exportar');
    await refreshExportAccess();
  }
}

async function printPreview(): Promise<void> {
  if (!requireExportAccess()) return;
  if (!confirmProvisionalNumber()) return;
  let id = documentId.value;
  if (!id) {
    if (!isNew.value) return;
    id = await materialize();
    if (!id) return;
  }
  try {
    if (dirty.value) await save(true, id);
    // Sin `preview=1`: es el documento completo, listo para imprimir o guardar.
    const html = await api.get<string>(`/documents/${id}/html`);
    const url = URL.createObjectURL(new Blob([html], { type: 'text/html' }));
    window.open(url, '_blank', 'noopener');
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
    await refreshExportAccess();
  } catch (error) {
    toast.failure(error, 'No se pudo abrir la vista previa');
    await refreshExportAccess();
  }
}

async function generateWithAI(): Promise<void> {
  const id = documentId.value;
  if (!id || generating.value) return;
  generating.value = true;
  try {
    const response = await api.post<{
      data?: VariableValues;
      filled?: string[];
      version?: number;
    }>(`/documents/${id}/ai/generate`, { overwrite: false });

    if (response.data) data.value = response.data;
    if (typeof response.version === 'number') version.value = response.version;
    dirty.value = false;
    previewHtml.value = '';

    const count = response.filled?.length ?? 0;
    toast.success(
      count > 0 ? `La IA rellenó ${count} campo${count === 1 ? '' : 's'}. Revísalos antes de exportar.` : 'No había campos por rellenar',
    );
  } catch (error) {
    toast.failure(error, 'No se pudo generar con IA');
  } finally {
    generating.value = false;
  }
}

/** Clave local de la conversación, separada por documento o plantilla. */
const assistantStorageKey = computed(() =>
  isNew.value
    ? `sirpef:ai-chat:new:${templateId.value ?? 'blank'}:${chatSessionId.value ?? 'default'}`
    : `sirpef:ai-chat:doc:${documentId.value ?? 'blank'}`,
);

const assistantEnabled = computed(
  () =>
    aiConfigured.value &&
    canEdit.value &&
    (Boolean(documentId.value) || (isNew.value && Boolean(templateId.value))),
);

const assistantDisabledReason = computed(() => {
  if (!aiConfigured.value) {
    return 'Configura el proveedor de IA en Ajustes para usar el asistente.';
  }
  if (!canEdit.value) return 'Este documento es de solo lectura.';
  if (isNew.value && !templateId.value) {
    return 'Elige una plantilla para que el asistente redacte con su estructura.';
  }
  return '';
});

function loadAssistantChat(): void {
  try {
    const raw = localStorage.getItem(assistantStorageKey.value);
    if (!raw) {
      assistantMessages.value = [];
      return;
    }
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return;
    assistantMessages.value = parsed
      .filter(
        (item): item is AiDraftMessage =>
          !!item &&
          typeof item === 'object' &&
          ((item as AiDraftMessage).role === 'user' || (item as AiDraftMessage).role === 'assistant') &&
          typeof (item as AiDraftMessage).content === 'string',
      )
      .slice(-20);
  } catch {
    assistantMessages.value = [];
  }
}

watch(
  assistantMessages,
  (messages) => {
    try {
      if (messages.length === 0) localStorage.removeItem(assistantStorageKey.value);
      else localStorage.setItem(assistantStorageKey.value, JSON.stringify(messages.slice(-20)));
    } catch {
      /* almacenamiento no disponible */
    }
  },
  { deep: true },
);

/** Aplica la propuesta de la IA al editor sin guardarla en el servidor. */
function applyAiDraft(draft: AiDraftResult['document']): void {
  if (!canEdit.value) return;
  if (draft.title) title.value = draft.title;
  if (draft.description !== undefined) description.value = draft.description;
  aiApplied.value = true;
  data.value = { ...draft.data };
  editor.value?.commands.setContent(draft.content, { emitUpdate: false });
  syncEditorContent();
  refreshSheetPagination();
  previewHtml.value = '';
  dirty.value = true;
  markDirty();
}

/** Envía una instrucción al asistente y aplica la propuesta resultante. */
async function sendAssistantMessage(instruction: string): Promise<void> {
  const text = instruction.trim();
  if (!text || assistantBusy.value) return;

  if (!assistantEnabled.value) {
    assistantError.value = assistantDisabledReason.value;
    return;
  }

  const content = readEditorContent(editor.value);
  const messages: AiDraftMessage[] = [
    ...assistantMessages.value,
    { role: 'user', content: text },
  ];
  assistantMessages.value = messages;
  assistantError.value = '';
  assistantWarnings.value = [];
  assistantQuestions.value = [];
  assistantBusy.value = true;
  assistantProgress.value = 0;

  try {
    const payload = {
      messages,
      current: {
        title: title.value,
        description: description.value,
        content,
        data: data.value,
      },
    };

    // El modelo tarda: se pide el avance para que la pantalla no se quede
    // muda mientras redacta. Al terminar llega la propuesta completa.
    const onProgress = (chars: number): void => {
      assistantProgress.value = chars;
    };

    const result =
      isNew.value || !documentId.value
        ? await api.stream<AiDraftResult>(
            `/templates/${templateId.value}/ai/draft/stream`,
            payload,
            onProgress,
          )
        : await api.stream<AiDraftResult>(
            `/documents/${documentId.value}/ai/draft/stream`,
            {
              ...payload,
              // Detecta si otra sesión guardó mientras conversábamos.
              expectedVersion: version.value,
            },
            onProgress,
          );

    applyAiDraft(result.document);
    assistantMessages.value = [
      ...messages,
      { role: 'assistant', content: result.reply },
    ];
    assistantWarnings.value = result.warnings ?? [];
    assistantQuestions.value = result.questions ?? [];
    assistantModel.value = result.model ?? null;
  } catch (error) {
    assistantError.value = explainError(error, 'No se pudo redactar con IA');
  } finally {
    assistantBusy.value = false;
    assistantProgress.value = 0;
  }
}

/* ── Edición de emergencia ─────────────────────────────────────────── */

async function finishEmergencyEdit(force = false): Promise<void> {
  const id = documentId.value;
  const edit = emergencyEdit.value;
  if (!id || !edit || emergencyClosing.value) return;
  if (dirty.value && !emergencyActive.value && !force) {
    emergencyDiscardOpen.value = true;
    return;
  }
  emergencyClosing.value = true;
  try {
    // El autoguardado puede estar en cola: la revisión debe incluir lo último.
    // Si la ventana venció, no se puede guardar: se termina con lo ya guardado.
    if (dirty.value && emergencyActive.value) {
      await save(true, id);
      if (dirty.value || conflict.value) return;
    }
    const response = await api.post<{ changed: boolean; messageId: string | null }>(
      `/documents/${id}/emergency-edit/${edit.id}/finish`,
      {},
    );
    toast.success(
      response.changed
        ? 'Revisión de emergencia creada. El documento vuelve a revisión.'
        : 'No había cambios. La edición se cerró sin invalidar nada.',
    );
    await load();
  } catch (error) {
    toast.failure(error, 'No se pudo cerrar la edición de emergencia');
  } finally {
    emergencyClosing.value = false;
  }
}

async function cancelEmergencyEdit(): Promise<void> {
  const id = documentId.value;
  const edit = emergencyEdit.value;
  if (!id || !edit || emergencyClosing.value) return;
  if (dirty.value) {
    toast.warning('Hay cambios sin guardar. Termina la edición para enviarlos a revisión.');
    return;
  }
  emergencyClosing.value = true;
  try {
    await api.post(`/documents/${id}/emergency-edit/${edit.id}/cancel`, {});
    toast.success('Edición de emergencia cancelada.');
    await load();
  } catch (error) {
    toast.failure(error, 'No se pudo cancelar la edición de emergencia');
  } finally {
    emergencyClosing.value = false;
  }
}

/** Alterna entre el editor y la vista renderizada con los datos aplicados. */
async function togglePreview(): Promise<void> {
  if (previewMode.value) {
    previewMode.value = false;
    previewRequestId += 1;
    return;
  }
  // Un doble clic no debe lanzar dos generaciones en paralelo.
  if (loadingPreview.value) return;
  if (conflict.value) {
    toast.warning('Resuelve el conflicto antes de previsualizar.');
    return;
  }

  let id = documentId.value;
  if (!id) {
    if (!isNew.value) return;
    // El documento se crea y se navega con ?preview=1. La vista nueva abre
    // la previsualización después de cargar; el componente actual no debe
    // intentar guardar con un editor que ya se está desmontando.
    await materialize(true, true);
    return;
  }
  const request = ++previewRequestId;
  loadingPreview.value = true;
  previewHtml.value = '';
  try {
    // Espera al autoguardado en curso y fuerza un punto de control. Sin esto
    // el primer clic podía leer el HTML anterior y parecía necesitar dos.
    // Un lector sin permiso de edición previsualiza la versión del servidor.
    let saved = true;
    if (canEdit.value) {
      saved = await save(true, id);
      if (request !== previewRequestId) return;
      if (!saved || conflict.value || dirty.value) {
        // No se abre una hoja con la versión de otra sesión: primero se resuelve
        // el conflicto o el error de guardado.
        toast.warning('No se pudo guardar el documento. Resuelve el conflicto antes de previsualizar.');
        return;
      }
    }
    const html = await api.get<string>(`/documents/${id}/html`, { preview: '1' });
    if (request !== previewRequestId) return;
    if (!html.trim()) {
      toast.warning('La vista previa quedó vacía. Vuelve a intentarlo.');
      return;
    }
    previewHtml.value = html;
    await nextTick();
    previewMode.value = true;
  } catch (error) {
    toast.failure(error, 'No se pudo generar la vista previa');
  } finally {
    if (request === previewRequestId) loadingPreview.value = false;
  }
}

function onDataChange(value: VariableValues): void {
  data.value = value;
  markDirty();
  schedulePreview();
}

/**
 * Si el panel de vista previa está abierto, vuelve a renderizar el documento
 * con los datos recién escritos (con un pequeño retardo para no saturar).
 */
function schedulePreview(): void {
  if (!previewMode.value) return;
  window.clearTimeout(previewTimer);
  previewTimer = window.setTimeout(async () => {
    if (!previewMode.value) return;
    const request = ++previewRequestId;
    const saved = await save();
    if (request !== previewRequestId) return;
    if (!saved || conflict.value || dirty.value) return;
    const id = documentId.value;
    if (!id) return;
    try {
      // `preview=1`: vista previa dentro de la app (no es una exportación).
      const html = await api.get<string>(`/documents/${id}/html`, { preview: '1' });
      if (request !== previewRequestId) return;
      previewHtml.value = html;
    } catch {
      /* la vista previa se reintentará en el siguiente cambio */
    }
  }, 900);
}

async function saveAsTemplate(): Promise<void> {
  const name = window.prompt('Nombre de la nueva plantilla', title.value);
  if (!name?.trim()) return;
  try {
    await api.post('/templates', {
      name: name.trim(),
      description: `Creada desde «${title.value}»`,
      docType: docType.value,
      designId: null,
      schema: effectiveSchema.value,
      body: readEditorContent(editor.value),
      // La plantilla nueva conserva el marco visible del documento.
      header: chromePayload('header') ?? headerConfig.value,
      footer: chromePayload('footer') ?? footerConfig.value,
      isShared: false,
    });
    toast.success('Plantilla creada');
  } catch (error) {
    toast.failure(error, 'No se pudo crear la plantilla');
  }
}

function onBeforeUnload(event: BeforeUnloadEvent): void {
  // Se vuelca el borrador pendiente antes de cerrar: `localStorage` es
  // síncrono, así que el contenido llega a guardarse.
  flushLocalDraft();
  if (dirty.value) {
    event.preventDefault();
    event.returnValue = '';
  }
}

function onKeydown(event: KeyboardEvent): void {
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
    if (!canEdit.value) return;
    event.preventDefault();
    findOpen.value = true;
  } else if (event.key === 'Escape' && findOpen.value) {
    findOpen.value = false;
  }
}

/** ¿Hay un diálogo que depende de la versión actual? */
function liveApplyBlocked(): boolean {
  return sendOpen.value || shareOpen.value || historyOpen.value || rejectOpen.value;
}

/** Aplica en silencio el detalle recibido del servidor. */
function applyDocumentDetail(response: DocumentDetailResponse): void {
  const selection = editor.value
    ? { from: editor.value.state.selection.from, to: editor.value.state.selection.to }
    : null;

  title.value = response.document.title;
  description.value = response.document.description ?? '';
  docNumber.value = response.document.docNumber;
  numberingPreview.value = response.document.numberingPreview ?? null;
  docType.value = response.document.docType;
  status.value = response.document.status;
  permission.value = response.document.permission;
  version.value = response.document.version;
  const active = applyEmergencyState(response);
  locked.value =
    (Boolean(response.document.lockedAt) ||
      response.document.status === 'sent' ||
      response.document.status === 'cancelled' ||
      Boolean(response.document.emergencyEditOpen)) &&
    !active;
  canExport.value = response.canExport;
  pendingMessage.value = response.document.pendingMessage ?? null;
  lastRejection.value = response.document.lastRejection ?? null;
  data.value = response.document.data ?? {};
  schema.value = response.templateSchema ?? [];
  modelName.value = response.templateName;
  design.value = response.design?.tokens ?? response.document.designTokens ?? null;
  shares.value = response.shares ?? [];
  ownerName.value = response.document.ownerName;
  lastSavedAt.value = new Date(response.document.updatedAt);

  lastPersistedContent.value = structuredClone(response.document.content);
  blankSaveWarning.value = false;
  allowBlankSaveOnce = false;
  setEditorContentWithoutHistory(editor.value, response.document.content);
  if (selection) {
    const size = editor.value?.state.doc.content.size ?? 1;
    const from = Math.max(1, Math.min(selection.from, size));
    const to = Math.max(from, Math.min(selection.to, size));
    editor.value?.commands.setTextSelection({ from, to });
  }
  editor.value?.setEditable(canEdit.value, false);
  syncEditorContent();
  refreshSheetPagination();

  inheritedChrome.value = response.inheritedChrome;
  headerConfig.value = structuredClone(response.chrome.header);
  footerConfig.value = structuredClone(response.chrome.footer);
  headerSource.value = response.chrome.headerSource;
  footerSource.value = response.chrome.footerSource;
  setChromeContent('header', headerConfig.value.content);
  setChromeContent('footer', footerConfig.value.content);
  headerEditor.value?.setEditable(canEdit.value && chromeOpen.value, false);
  footerEditor.value?.setEditable(canEdit.value && chromeOpen.value, false);
  activeChrome.value = 'body';

  // El documento cambió (recarga remota): se vuelve a medir en el servidor.
  scheduleServerLayout();

  dirty.value = false;
  conflict.value = false;
  if (!loadingPreview.value) {
    previewMode.value = false;
    previewHtml.value = '';
  }
  liveNotice.value = null;
  void loadReviewMessage();
}

/** Recarga el documento tras un aviso remoto. */
async function reloadFromRemote(): Promise<void> {
  const id = documentId.value;
  if (!id || saving.value) return;
  try {
    const response = await api.get<DocumentDetailResponse>(`/documents/${id}`);
    applyDocumentDetail(response);
    remoteDeleted.value = false;
    remoteRevoked.value = false;
  } catch (error) {
    toast.failure(error, 'No se pudo actualizar el documento');
  }
}

/** Decide si un cambio remoto se aplica, se avisa o se ignora. */
function handleLiveEvent(event: RealtimeMessage): void {
  if (!isDocumentMessage(event)) return;
  const payload = event.payload;
  if (payload.documentId !== documentId.value) return;
  // El WebSocket devuelve también el guardado propio: no es un cambio remoto.
  if (payload.actorId === auth.user?.id) {
    // La autorización de emergencia la hace el mismo usuario desde la app
    // Firma, así que hay que comprobar el detalle aunque el evento sea propio.
    if (locked.value && canEmergencyEdit.value && !emergencyActive.value) {
      void refreshEmergencyAuthorization();
    }
    return;
  }

  if (event.type === 'document.deleted') {
    remoteDeleted.value = true;
    sendOpen.value = false;
    shareOpen.value = false;
    historyOpen.value = false;
    rejectOpen.value = false;
    toast.warning('Este documento se movió a la papelera.');
    return;
  }

  if (event.type === 'document.unshared') {
    if (permission.value !== 'owner') {
      remoteRevoked.value = true;
      sendOpen.value = false;
      shareOpen.value = false;
      historyOpen.value = false;
      rejectOpen.value = false;
      toast.warning('Ya no tienes acceso a este documento.');
      return;
    }
  }

  if (event.type === 'document.locked') {
    if (dirty.value || liveApplyBlocked()) {
      liveNotice.value = {
        actorName: payload.actorName,
        version: payload.version,
        locked: true,
      };
      return;
    }
    void reloadFromRemote();
    return;
  }

  if (event.type === 'document.updated') {
    if (payload.change === 'content' && payload.version <= version.value) return;
    if (
      payload.change !== 'content' &&
      payload.version <= version.value &&
      new Date(payload.updatedAt).getTime() <= (lastSavedAt.value?.getTime() ?? 0)
    ) {
      return;
    }
  }

  if (saving.value) {
    pendingLiveEvent = event;
    return;
  }

  if (dirty.value || liveApplyBlocked()) {
    liveNotice.value = {
      actorName: payload.actorName,
      version: payload.version,
      locked: false,
    };
    return;
  }

  window.clearTimeout(liveTimer);
  liveTimer = window.setTimeout(() => void reloadFromRemote(), 250);
}

function onConnectionReady(): void {
  if (loading.value || saving.value || dirty.value || loadingPreview.value) return;
  void reloadFromRemote();
}

onBeforeRouteLeave(async () => {
  // Un documento nuevo se materializa al salir: así aparece en Documentos y no
  // depende de que alguien recuerde pulsar Guardar. Si la API falla, el
  // borrador local sigue disponible en «Tus últimos documentos».
  if (isNew.value) {
    flushLocalDraft();
    if (!dirty.value) return true;

    const created = await new Promise<string | null>((resolve) => {
      const timer = window.setTimeout(() => resolve(null), 4000);
      void materialize(false).then((id) => {
        window.clearTimeout(timer);
        resolve(id);
      });
    });
    if (created) toast.success('Borrador guardado en el servidor');
    return true;
  }
  if (!dirty.value || !canEdit.value) return true;

  const id = documentId.value;
  if (!id) return true;

  // El guardado no debe dejar la navegación colgada si la API no responde.
  await new Promise<void>((resolve) => {
    const timer = window.setTimeout(resolve, 4000);
    void save(false, id).finally(() => {
      window.clearTimeout(timer);
      resolve();
    });
  });

  return true;
});

onMounted(async () => {
  window.addEventListener('beforeunload', onBeforeUnload);
  window.addEventListener('keydown', onKeydown);
  unsubscribeRealtime = onRealtimeEvent((event) => {
    if (event.type === 'connection.ready') onConnectionReady();
    else handleLiveEvent(event);
  });

  if (isNew.value) {
    await hydrateNewDocument();
  } else if (!documentId.value) {
    await router.replace({ name: 'documents' });
    return;
  } else {
    await load();
  }

  // La bandeja puede pedir abrir el historial en una versión concreta:
  // `/documents/<id>?history=5`. Sin número, se abre en la versión actual.
  if (route.query.history !== undefined && documentId.value) {
    const requested = Number.parseInt(String(route.query.history), 10);
    const id = documentId.value;
    const query = { ...route.query };
    delete query.history;
    await router.replace({ name: 'document', params: { id }, query });
    openHistory(Number.isInteger(requested) && requested > 0 ? requested : version.value);
    await nextTick();
  }

  // Un documento recién creado puede pedir la vista previa desde la URL.
  // Se abre después de que la nueva instancia haya cargado el editor.
  if (route.query.preview === '1' && documentId.value) {
    const id = documentId.value;
    const query = { ...route.query };
    delete query.preview;
    await router.replace({ name: 'document', params: { id }, query });
    await nextTick();
    void togglePreview();
  }

  try {
    const settings = await api.get<{ configured: boolean }>('/ai/status');
    aiConfigured.value = settings.configured;
  } catch {
    aiConfigured.value = false;
  }

  loadAssistantChat();
  if (route.query.ai === '1') {
    rightTab.value = 'ai';
    assistantOpen.value = true;
  }

  // Encargo escrito en el panel de trabajo: se envía una sola vez al llegar.
  const pendingPrompt = takeAiPrompt(chatSessionId.value);
  if (pendingPrompt) {
    rightTab.value = 'ai';
    assistantOpen.value = true;
    void sendAssistantMessage(pendingPrompt);
  }
});

onBeforeUnmount(() => {
  window.removeEventListener('beforeunload', onBeforeUnload);
  window.removeEventListener('keydown', onKeydown);
  unsubscribeRealtime?.();
  window.clearTimeout(liveTimer);
  window.clearTimeout(saveTimer);
  window.clearTimeout(previewTimer);
  if (emergencyPoll !== undefined) window.clearInterval(emergencyPoll);
  if (emergencyExpiryTimer !== undefined) window.clearTimeout(emergencyExpiryTimer);
  emergencyPoll = undefined;
  emergencyExpiryTimer = undefined;
  // Se vuelca el borrador pendiente: si no, se perdería lo escrito en los
  // últimos milisegundos antes de salir de la vista.
  flushLocalDraft();
});
</script>

<template>
  <div class="flex h-full min-h-0 flex-col bg-canvas">
    <!-- Barra superior -->
    <header class="flex h-14 shrink-0 items-center gap-2 border-b border-hairline bg-surface px-3">
      <RouterLink
        :to="backTarget"
        class="rounded-lg p-2 text-ink-muted hover:bg-surface-hover hover:text-ink"
        :aria-label="backLabel"
        :title="backLabel"
      >
        <ArrowLeft class="size-4.5" />
      </RouterLink>

      <span class="hidden h-8 w-px bg-hairline sm:block" />

      <button
        v-if="!previewMode"
        type="button"
        :class="[
          'hidden rounded-lg p-2 text-ink-muted transition-colors hover:bg-surface-hover hover:text-ink xl:inline-flex',
          outlineOpen ? 'bg-accent-soft text-accent' : '',
        ]"
        :title="outlineOpen ? 'Ocultar estructura' : 'Mostrar estructura'"
        aria-label="Estructura del documento"
        @click="outlineOpen = !outlineOpen"
      >
        <PanelLeftClose v-if="outlineOpen" class="size-4.5" />
        <PanelLeft v-else class="size-4.5" />
      </button>

      <div class="min-w-0 flex-1">
        <div class="flex items-center gap-2">
          <input
            v-model="title"
            class="min-w-0 max-w-[520px] flex-1 truncate rounded-md border border-transparent bg-transparent px-1.5 py-0.5 text-[14px] font-semibold text-ink hover:border-hairline focus:border-accent focus:outline-none"
            :readonly="!canEdit"
            aria-label="Título del documento"
            @input="markDirty"
          />
          <NumberingBadge
            :doc-number="docNumber"
            :numbering="numberingPreview"
            :loading="loading"
            variant="full"
            class="shrink-0"
          />
        </div>
        <p class="text-meta mt-0.5 flex items-center gap-1.5 px-1.5">
          <component
            :is="saving ? Loader2 : conflict ? CloudOff : Cloud"
            :class="['size-3', saving ? 'animate-spin' : '', conflict ? 'text-danger' : '']"
          />
          {{ saveLabel }}
          <span aria-hidden="true">·</span>
          {{ docTypeLabel(docType) }}
        </p>
      </div>

      <select
        v-if="auth.isAdmin && canEdit"
        :value="status"
        :class="['hidden rounded-full border-0 px-2.5 py-1 text-[12px] font-medium sm:block', STATUS_STYLES[status]]"
        aria-label="Estado del documento"
        @change="updateStatus(($event.target as HTMLSelectElement).value as DocumentStatus)"
      >
        <option v-for="[value, label] in manualStatusOptions" :key="value" :value="value">{{ label }}</option>
      </select>
      <span
        v-else
        :class="['hidden items-center gap-1 rounded-full px-2.5 py-1 text-[12px] font-medium sm:inline-flex', STATUS_STYLES[status]]"
        :title="STATUS_ADMIN_ONLY_MESSAGE"
        aria-readonly="true"
      >
        {{ STATUS_LABELS[status] }}
        <Lock class="size-3 opacity-60" />
      </span>

      <button
        v-if="canEdit"
        type="button"
        class="btn btn-ghost btn-sm"
        :disabled="saving || (!dirty && !isNew)"
        :title="saveButtonTitle"
        aria-label="Guardar"
        @click="save()"
      >
        <Check v-if="!dirty && !isNew && !saving" class="size-3.5 text-success" />
        <Save v-else class="size-3.5" />
        <span class="hidden sm:inline">{{ saveButtonLabel }}</span>
      </button>

      <button
        type="button"
        :class="['btn btn-outline btn-sm', previewMode ? 'is-active' : '']"
        :title="previewMode ? 'Volver a editar' : 'Vista previa con los datos aplicados'"
        aria-label="Vista previa"
        @click="togglePreview"
      >
        <component
          :is="loadingPreview ? Loader2 : previewMode ? Pencil : Eye"
          :class="['size-3.5', loadingPreview ? 'animate-spin' : '']"
        />
        <span class="hidden sm:inline">{{ previewMode ? 'Volver a editar' : 'Vista previa' }}</span>
      </button>

      <button
        v-if="aiConfigured && canEdit"
        type="button"
        :class="['btn btn-outline btn-sm', assistantOpen ? 'is-active' : '']"
        :title="assistantOpen ? 'Cerrar asistente de redacción' : 'Redactar con el asistente'"
        aria-label="Asistente de redacción"
        @click="toggleAssistant"
      >
        <Sparkles class="size-3.5" />
        <span class="hidden sm:inline">Asistente</span>
      </button>

      <RouterLink
        v-if="pendingMessage && auth.canSeeMenu('inbox')"
        :to="{ name: 'inbox-message', params: { id: pendingMessage.id } }"
        class="tool-btn sm:hidden"
        title="Ver mensaje del envío pendiente"
      >
        <Send class="size-4" />
      </RouterLink>

      <button
        v-else-if="canEdit && auth.canSeeMenu('inbox')"
        type="button"
        class="tool-btn sm:hidden"
        :disabled="saving"
        title="Enviar documento"
        @click="openSendDialog()"
      >
        <Send class="size-4" />
      </button>

      <RouterLink
        v-if="pendingMessage && auth.canSeeMenu('inbox')"
        :to="{ name: 'inbox-message', params: { id: pendingMessage.id } }"
        class="btn btn-outline btn-sm hidden sm:inline-flex"
      >
        <Send class="size-3.5" />
        Ver mensaje
      </RouterLink>

      <button
        v-else-if="canEdit && auth.canSeeMenu('inbox')"
        type="button"
        class="btn btn-primary btn-sm hidden sm:inline-flex"
        :disabled="saving"
        @click="openSendDialog()"
      >
        <Send class="size-3.5" />
        Enviar
      </button>

      <BaseDropdown align="right" width="w-64">
        <template #trigger>
          <button type="button" class="tool-btn" aria-label="Más acciones" title="Más acciones">
            <MoreHorizontal class="size-4" />
          </button>
        </template>
        <template #content>
          <button
            v-if="!essential && canEdit"
            type="button"
            class="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-[13px] text-ink-muted hover:bg-surface-hover hover:text-ink"
            @click="save(true)"
          >
            <Save class="size-4" />
            Guardar punto de control
          </button>
          <button
            v-if="!essential && canEdit"
            type="button"
            class="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-[13px] text-ink-muted hover:bg-surface-hover hover:text-ink"
            @click="findOpen = true"
          >
            <Search class="size-4" />
            Buscar y reemplazar
          </button>
          <button
            v-if="!essential && canEdit && !locked"
            type="button"
            class="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-[13px] text-ink-muted hover:bg-surface-hover hover:text-ink"
            @click="toggleChromeMode"
          >
            <PanelTop class="size-4" />
            Cabecera y pie
          </button>
          <button
            v-if="!essential"
            type="button"
            class="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-[13px] text-ink-muted hover:bg-surface-hover hover:text-ink"
            @click="openHistory()"
          >
            <History class="size-4" />
            Historial de versiones
          </button>
          <button
            v-if="!essential && permission === 'owner' && !locked"
            type="button"
            class="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-[13px] text-ink-muted hover:bg-surface-hover hover:text-ink"
            @click="shareOpen = true"
          >
            <Share2 class="size-4" />
            Compartir
          </button>

          <div v-if="!essential" class="my-1 border-t border-hairline" />
          <p class="px-2.5 pb-1 pt-1 text-[12px] font-semibold uppercase tracking-wide text-ink-subtle">
            Descargar
          </p>
          <template v-if="exportAccess?.signed && exportAccess.allowed">
            <template v-if="exportAccess.unlocked">
              <button type="button" class="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-[13px] text-ink-muted hover:bg-surface-hover hover:text-ink" @click="exportAs('pdf')">
                <FileText class="size-4" />
                PDF
              </button>
              <button type="button" class="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-[13px] text-ink-muted hover:bg-surface-hover hover:text-ink" @click="exportAs('docx')">
                <FileText class="size-4" />
                Word (.docx)
              </button>
              <button v-if="!essential" type="button" class="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-[13px] text-ink-muted hover:bg-surface-hover hover:text-ink" @click="exportAs('html')">
                <FileCode2 class="size-4" />
                HTML
              </button>
              <button type="button" class="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-[13px] text-ink-muted hover:bg-surface-hover hover:text-ink" @click="printPreview">
                <Printer class="size-4" />
                Vista de impresión
              </button>
            </template>
            <button
              v-else
              type="button"
              class="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-[13px] text-ink-muted hover:bg-surface-hover hover:text-ink"
              @click="exportUnlockOpen = true"
            >
              <Lock class="size-4" />
              Desbloquear exportación
            </button>
          </template>
          <p
            v-else-if="exportAccess?.signed && !exportAccess.allowed"
            class="px-2.5 py-1.5 text-[12.5px] leading-snug text-ink-muted"
          >
            {{ EXPORT_FORBIDDEN_MESSAGE }}
          </p>
          <p v-else class="px-2.5 py-1.5 text-[12.5px] leading-snug text-ink-muted">
            La exportación se habilita cuando el documento esté firmado y sellado.
          </p>

          <template v-if="!essential">
            <div class="my-1 border-t border-hairline" />
            <button
              type="button"
              class="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-[13px] text-ink-muted hover:bg-surface-hover hover:text-ink"
              @click="saveAsTemplate"
            >
              <FileText class="size-4" />
              Guardar como plantilla
            </button>
          </template>
        </template>
      </BaseDropdown>
    </header>

    <!-- Ruta del documento: dónde estoy y qué falta para terminar -->
    <nav
      v-if="!locked && !previewMode"
      class="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-hairline bg-surface px-4 py-1.5 text-[12.5px]"
      aria-label="Pasos del documento"
    >
      <span class="inline-flex shrink-0 items-center gap-1 rounded-full bg-success-soft px-2.5 py-0.5 font-medium text-success">
        <Check class="size-3" />
        1. Modelo<template v-if="modelName">: {{ modelName }}</template>
      </span>
      <ChevronRight class="size-3 shrink-0 text-ink-subtle" />
      <span class="inline-flex shrink-0 items-center gap-1 rounded-full bg-accent-soft px-2.5 py-0.5 font-semibold text-accent">
        2. Contenido
      </span>
      <ChevronRight class="size-3 shrink-0 text-ink-subtle" />
      <button
        type="button"
        class="inline-flex shrink-0 items-center gap-1 rounded-full px-2.5 py-0.5 font-medium text-ink-muted transition-colors hover:bg-surface-hover hover:text-ink disabled:opacity-50"
        :disabled="!canEdit || saving"
        @click="openSendDialog()"
      >
        3. Revisar y enviar
        <ArrowRight class="size-3" />
      </button>
    </nav>

    <!-- Aviso de conflicto -->
    <div v-if="conflict" class="flex flex-wrap items-center gap-3 border-b border-danger/20 bg-danger-soft px-4 py-2 text-[13.5px] text-danger">
      <TriangleAlert class="size-4 shrink-0" />
      <span class="flex-1">Otra sesión guardó cambios en este documento.</span>
      <button type="button" class="btn btn-outline btn-sm" @click="load">Descartar y recargar</button>
      <button type="button" class="btn btn-danger btn-sm" @click="overwriteConflict">Conservar mis cambios</button>
    </div>

    <!-- Cambio remoto pendiente de aplicar -->
    <div
      v-if="liveNotice && !conflict"
      class="flex flex-wrap items-center gap-3 border-b border-warning/20 bg-warning-soft/60 px-4 py-2 text-[13.5px] text-ink"
    >
      <Cloud class="size-4 shrink-0 text-warning" />
      <span class="flex-1">
        <strong class="font-semibold">{{ liveNotice.actorName }}</strong>
        {{ liveNotice.locked ? 'aprobó o envió el documento' : 'guardó cambios' }}
        (v{{ liveNotice.version }}).
        <template v-if="liveNotice.locked">
          Tus cambios locales no se podrán guardar.
        </template>
        <template v-else>
          Carga la nueva versión o sigue con tus cambios.
        </template>
      </span>
      <button type="button" class="btn btn-outline btn-sm" @click="reloadFromRemote">
        Cargar la versión nueva
      </button>
      <button
        type="button"
        class="btn btn-ghost btn-sm"
        @click="liveNotice = null"
      >
        Seguir editando
      </button>
    </div>

    <!-- Documento borrado o acceso retirado -->
    <div
      v-if="remoteDeleted || remoteRevoked"
      class="flex flex-wrap items-center gap-3 border-b border-danger/20 bg-danger-soft px-4 py-2 text-[13.5px] text-danger"
    >
      <TriangleAlert class="size-4 shrink-0" />
      <span class="flex-1">
        {{ remoteDeleted ? 'Este documento se movió a la papelera.' : 'Ya no tienes acceso a este documento.' }}
        Guarda una copia de tu contenido si lo necesitas.
      </span>
      <button type="button" class="btn btn-outline btn-sm" @click="router.push({ name: 'documents' })">
        Volver a documentos
      </button>
    </div>

    <!-- Documento nuevo: el borrador vive en este navegador hasta guardarlo -->
    <div
      v-if="isNew"
      class="flex flex-wrap items-center gap-3 border-b border-hairline bg-surface-muted/50 px-4 py-2 text-[13.5px] text-ink-muted"
    >
      <Cloud class="size-4 shrink-0" />
      <span class="flex-1">
        Este documento aún no está en el servidor: se guarda solo en este navegador.
        Pulsa <strong class="font-semibold text-ink">Guardar</strong> para crearlo y que no se pierda.
      </span>
    </div>

    <!-- Panel de revisión del envío pendiente -->
    <div v-if="pendingMessage && !locked" class="border-b border-warning/20 bg-warning-soft/50">
      <!-- Jefe / aprobador -->
      <div v-if="auth.isAdmin" class="flex flex-wrap items-start gap-3 px-4 py-3 text-[13.5px]">
        <ShieldCheck class="mt-0.5 size-5 shrink-0 text-warning" />
        <div class="min-w-0 flex-1">
          <p class="font-semibold text-ink">Revisión de envío</p>

          <p v-if="reviewLoading" class="mt-0.5 flex items-center gap-1.5 text-ink-muted">
            <Loader2 class="size-3.5 animate-spin" />
            Cargando detalles de la solicitud…
          </p>

          <template v-else-if="reviewMessage">
            <p class="mt-0.5 text-ink-muted">
              Enviado por
              <strong class="font-medium text-ink">{{ reviewMessage.senderName }}</strong>
              · {{ formatDateTime(reviewMessage.createdAt) }}
            </p>
            <p class="mt-1 font-medium text-ink">{{ reviewMessage.subject }}</p>

            <p v-if="reviewVersionChanged" :class="['mt-1 flex items-start gap-1 font-medium', reviewEditedByMe ? 'text-success' : 'text-warning']">
              <CheckCircle2 v-if="reviewEditedByMe" class="mt-0.5 size-3.5 shrink-0" />
              <Info v-else class="mt-0.5 size-3.5 shrink-0" />
              <span>
                {{
                  reviewEditedByMe
                    ? 'Corrección guardada por ti. Firma esta versión desde la app.'
                    : 'La solicitud cambió después del envío. Revisa esta versión antes de firmar.'
                }}
              </span>
            </p>
            <p
              v-if="reviewVersionChanged && reviewMessage.lastEditedByName"
              class="mt-0.5 text-[11.5px] text-ink-subtle"
            >
              <template v-if="reviewEditedByMe">Corrección tuya</template>
              <template v-else>Corregido por {{ reviewMessage.lastEditedByName }}</template>
              <template v-if="reviewMessage.lastEditedAt">
                · {{ formatDateTime(reviewMessage.lastEditedAt) }}
              </template>
            </p>

            <div class="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1">
              <button
                type="button"
                class="text-[12.5px] font-medium text-accent hover:underline"
                @click="reviewExpanded = !reviewExpanded"
              >
                {{ reviewExpanded ? 'Ocultar detalles' : 'Ver detalles del mensaje' }}
              </button>
              <RouterLink
                :to="{ name: 'inbox-message', params: { id: reviewMessage.id } }"
                class="text-[12.5px] font-medium text-ink-muted hover:text-ink"
              >
                Ver mensaje completo
              </RouterLink>
              <button
                v-if="reviewVersionChanged"
                type="button"
                class="inline-flex items-center gap-1 text-[12.5px] font-medium text-accent hover:underline"
                @click="openHistory(reviewMessage.documentVersion)"
              >
                <GitCompareArrows class="size-3.5" />
                Ver qué cambió
              </button>
              <button
                type="button"
                class="inline-flex items-center gap-1 text-[12.5px] font-medium text-accent hover:underline"
                @click="togglePreview()"
              >
                <Eye class="size-3.5" />
                {{ previewMode ? 'Volver a editar' : 'Ver resultado final' }}
              </button>
            </div>

            <div v-if="reviewExpanded" class="mt-2 rounded-lg border border-warning/20 bg-surface/80 px-3 py-2 text-[12px]">
              <p v-if="reviewMessage.body" class="whitespace-pre-wrap text-ink-muted">
                {{ reviewMessage.body }}
              </p>
              <p :class="['mt-1 text-ink-subtle', reviewMessage.body ? '' : 'mt-0']">
                <span class="font-medium text-ink-muted">Para:</span>
                {{ reviewRecipientNames || 'Sin destinatarios' }}
              </p>
            </div>

            <div v-if="reviewVersionChanged" class="mt-1.5">
              <button
                type="button"
                class="inline-flex items-center gap-1.5 text-[12px] font-medium text-ink-muted hover:text-ink"
                @click="restoreReviewConfirmOpen = true"
              >
                <RotateCcw class="size-3.5" />
                Volver a la versión que se envió
              </button>
            </div>
          </template>

          <p v-else class="mt-0.5 text-ink-muted">
            No se pudieron cargar los detalles.
            <RouterLink
              :to="{ name: 'inbox-message', params: { id: pendingMessage.id } }"
              class="font-medium text-accent hover:underline"
            >
              Abrir mensaje
            </RouterLink>
          </p>
        </div>

        <p class="max-w-[260px] rounded-lg border border-warning/20 bg-surface/80 px-3 py-2 text-[12.5px] leading-snug text-ink-muted">
          La aprobación o el rechazo se realizan desde la
          <strong class="font-medium text-ink">aplicación móvil de firma</strong>.
        </p>
      </div>

      <!-- Remitente / otros usuarios -->
      <div v-else class="flex flex-wrap items-center gap-2 px-4 py-2 text-[13.5px] text-ink-muted">
        <Send class="size-4 shrink-0 text-warning" />
        <span class="flex-1">
          Este documento tiene un envío pendiente de aprobación.
          <template v-if="pendingSenderLocked">
            Está bloqueado en solo lectura hasta que el jefe lo revise.
          </template>
        </span>
        <RouterLink :to="{ name: 'inbox-message', params: { id: pendingMessage.id } }" class="btn btn-outline btn-sm">
          Ver solicitud
        </RouterLink>
      </div>
    </div>

    <!-- Documento devuelto para corrección (móvil; en escritorio va en el panel lateral) -->
    <div
      v-if="lastRejection"
      :class="[
        'flex flex-wrap items-start gap-3 border-b px-4 py-2.5 text-[13.5px] lg:hidden',
        lastRejection.allowSenderEdit
          ? 'border-danger/20 bg-danger-soft/70 text-danger'
          : 'border-danger/20 bg-danger-soft/50 text-danger',
      ]"
    >
      <TriangleAlert class="mt-0.5 size-4 shrink-0" />
      <div class="min-w-0 flex-1">
        <p class="font-semibold">
          {{ lastRejection.allowSenderEdit ? 'Devuelto para corrección' : 'Rechazado definitivamente' }}
          <template v-if="lastRejection.rejectedByName"> por {{ lastRejection.rejectedByName }}</template>
          <template v-if="lastRejection.rejectedAt"> el {{ formatDateTime(lastRejection.rejectedAt) }}</template>
        </p>
        <p v-if="lastRejection.reason" class="mt-0.5 whitespace-pre-wrap text-ink-muted">
          <strong class="font-medium text-ink">Motivo:</strong> {{ lastRejection.reason }}
        </p>
        <p v-if="!lastRejection.allowSenderEdit" class="mt-0.5 text-ink-muted">
          El documento quedó cerrado con la marca «RECHAZADO» y no se puede editar.
        </p>
        <p v-else class="mt-0.5 text-ink-muted">
          Corrige lo indicado y reenvía el documento a aprobación.
        </p>
      </div>
      <button
        v-if="lastRejection.allowSenderEdit && canEdit"
        type="button"
        class="btn btn-primary btn-sm shrink-0"
        :disabled="saving"
        @click="resendRejected"
      >
        <Send class="size-3.5" />
        Reenviar
      </button>
    </div>

    <!-- Documento sellado -->
    <div v-if="locked" class="flex flex-wrap items-center gap-2 border-b border-hairline bg-surface-hover px-4 py-2 text-[13.5px] text-ink-muted">
      <Lock class="size-4 shrink-0" />
      <span class="flex-1">
        <template v-if="emergencyEdit && !emergencyActive">
          La ventana de edición de emergencia venció. Autoriza otra desde la app Firma para
          seguir corrigiendo: tus cambios siguen aquí.
        </template>
        <template v-else>
          {{
            status === 'rejected'
              ? 'Documento rechazado. Es de solo lectura: ya no se puede editar.'
              : 'Documento aprobado y enviado. Es de solo lectura: ya no se puede editar, borrar ni restaurar.'
          }}
          <template v-if="status !== 'rejected' && canEmergencyEdit">
            En la <strong class="font-medium text-ink">app Firma</strong>: abre este documento →
            <strong class="font-medium text-ink">Acciones del aprobador</strong> →
            <strong class="font-medium text-ink">Edición de emergencia</strong> →
            <strong class="font-medium text-ink">Autorizar con Token</strong>. Esta pantalla se
            desbloqueará sola.
          </template>
          <template v-else-if="status !== 'rejected'">
            Si necesitas cambiarlo, pide a quien lo aprobó que lo devuelva para corrección.
          </template>
          <template v-if="!canExport"> La exportación está reservada al administrador.</template>
          <template v-else-if="exportAccess && !exportAccess.unlockable">
            Un administrador debe desbloquear la exportación con la app Firma.
          </template>
          <template v-else> Para exportarlo, desbloquéalo con la app Firma.</template>
        </template>
      </span>
      <span class="chip">Solo lectura</span>
      <button
        v-if="status !== 'rejected' && canEmergencyEdit && !emergencyEdit"
        type="button"
        class="btn btn-outline btn-sm"
        :disabled="emergencyChecking"
        @click="refreshEmergencyAuthorization(true)"
      >
        <Loader2 v-if="emergencyChecking" class="size-3.5 animate-spin" />
        <RefreshCw v-else class="size-3.5" />
        {{ emergencyChecking ? 'Comprobando…' : 'Comprobar ahora' }}
      </button>
    </div>

    <!-- Edición de emergencia activa -->
    <div
      v-if="emergencyEdit"
      :class="[
        'flex flex-wrap items-center gap-3 border-b px-4 py-2.5 text-[13px]',
        emergencyActive
          ? 'border-danger/25 bg-danger-soft/60 text-danger'
          : 'border-hairline bg-surface-hover text-ink-muted',
      ]"
    >
      <TriangleAlert class="size-4 shrink-0" />
      <div class="min-w-0 flex-1">
        <p class="font-semibold">
          {{ emergencyActive ? 'EDICIÓN DE EMERGENCIA' : 'EDICIÓN DE EMERGENCIA VENCIDA' }} ·
          {{ emergencyEdit.reason }}
        </p>
        <p v-if="emergencyActive" class="mt-0.5 text-[12px]">
          Ya puedes editar el cuerpo, la cabecera y el pie. Todos los cambios quedan auditados; la
          firma anterior queda invalidada y deberá reaprobarse. Ventana hasta
          {{ formatDateTime(emergencyEdit.expiresAt) }}.
        </p>
        <p v-else class="mt-0.5 text-[12px]">
          La autorización caducó y el documento volvió a bloquearse. Autoriza otra desde la app
          Firma para seguir editando, o termina/cancela esta ventana.
        </p>
      </div>
      <button
        type="button"
        class="btn btn-outline btn-sm"
        :disabled="emergencyClosing"
        @click="cancelEmergencyEdit"
      >
        Cancelar
      </button>
      <button
        type="button"
        class="btn btn-primary btn-sm"
        :disabled="emergencyClosing"
        @click="finishEmergencyEdit()"
      >
        {{ emergencyClosing ? 'Cerrando…' : 'Terminar y enviar a revisión' }}
      </button>
    </div>

    <!-- Aviso: el editor quedó vacío pero hay una versión guardada con contenido -->
    <div
      v-if="blankSaveWarning"
      class="flex flex-wrap items-center gap-3 border-b border-warning/25 bg-warning-soft/60 px-4 py-2.5 text-[13px] text-ink"
    >
      <TriangleAlert class="size-4 shrink-0 text-warning" />
      <div class="min-w-0 flex-1">
        <p class="font-semibold text-warning">El documento quedó vacío</p>
        <p class="mt-0.5 text-[12px] text-ink-muted">
          No se guardó en blanco para no perder la última versión. Restaura lo que estaba
          guardado o confirma que quieres guardar el documento vacío.
        </p>
      </div>
      <button type="button" class="btn btn-outline btn-sm" @click="restorePersistedContent">
        Restaurar lo guardado
      </button>
      <button type="button" class="btn btn-primary btn-sm" @click="saveBlankAnyway">
        Guardar vacío igualmente
      </button>
    </div>

    <!-- Barra de herramientas -->
    <EditorToolbar
      v-if="activeEditor && !previewMode && !locked"
      :editor="activeEditor"
      :page-tokens="activeChrome !== 'body'"
      @image="toast.error('La imagen supera el máximo de 8 MB')"
    />

    <div class="relative">
      <FindReplacePanel :editor="activeEditor ?? null" :open="findOpen" @close="findOpen = false" />
    </div>

    <!-- Cuerpo -->
    <div v-if="loading" class="grid flex-1 place-items-center">
      <BaseSpinner label="Abriendo documento…" />
    </div>

    <div v-else-if="loadError" class="grid flex-1 place-items-center px-6">
      <div class="text-center">
        <p class="text-[15px] font-medium">{{ loadError }}</p>
        <RouterLink :to="{ name: 'documents' }" class="btn btn-outline mt-4">Volver a documentos</RouterLink>
      </div>
    </div>

    <div v-else class="flex min-h-0 flex-1">
      <!-- Estructura del documento -->
      <aside
        v-if="outlineOpen && !previewMode"
        class="hidden w-[240px] shrink-0 border-r border-hairline bg-surface xl:flex xl:flex-col"
      >
        <DocumentOutline
          :title="title"
          :headings="outline"
          :active-pos="activeOutlinePos"
          :page-count="pageCount"
          @navigate="goToOutline"
          @close="outlineOpen = false"
        />
      </aside>

      <div class="relative flex min-h-0 min-w-0 flex-1 flex-col">
        <!-- Vista previa con los datos aplicados -->
        <main v-if="previewMode" class="min-h-0 flex-1 bg-white">
          <iframe
            v-if="previewHtml"
            :srcdoc="previewHtml"
            class="size-full border-0 bg-white"
            sandbox=""
            title="Vista previa del documento"
          />
          <div v-else class="grid h-full place-items-center">
            <BaseSpinner label="Generando vista previa…" />
          </div>
        </main>

        <main v-else class="doc-desk relative min-h-0 flex-1 overflow-auto px-4 py-6 sm:px-8">
          <TextBubbleMenu v-if="activeEditor" :editor="activeEditor" />
          <TableBubbleMenu v-if="activeEditor" :editor="activeEditor" />
          <ImageBubbleMenu v-if="activeEditor" :editor="activeEditor" />

          <div
            class="mx-auto w-fit transition-[padding] duration-150"
            :class="!assistantOpen ? 'pb-44' : 'pb-16'"
          >
            <DocumentSheet
              ref="documentSheet"
              :editor="editor ?? null"
              :design="design"
              :header="{
                editor: headerEditor ?? null,
                config: headerConfig,
                source: headerSource,
                own: headerSource === 'document',
              }"
              :footer="{
                editor: footerEditor ?? null,
                config: footerConfig,
                source: footerSource,
                own: footerSource === 'document',
              }"
              :values="chromeValues"
              :chrome-open="chromeOpen"
              :editable="canEdit"
              :watermark="documentWatermark(status)"
              :active-chrome="activeChrome"
              :server-layout="serverLayout"
              @toggle="toggleChrome"
              @height="setChromeHeight"
              @width="setChromeWidth"
              @reset="resetChrome"
              @pages="pageCount = $event"
            >
              <template #meta>
                {{ design?.pageFormat ?? 'A4' }} · {{ docTypeLabel(docType) }}
                <template v-if="ownerName"> · {{ ownerName }}</template>
                <template v-if="chromeOpen"> · Cabecera y pie editables</template>
              </template>
            </DocumentSheet>
          </div>

          <button
            v-if="!assistantOpen"
            type="button"
            class="fixed bottom-40 right-5 z-30 flex items-center gap-2 rounded-full bg-surface px-4 py-2.5 text-[13px] font-medium shadow-pop lg:hidden"
            @click="mobileDataOpen = true"
          >
            <Sparkles class="size-4 text-accent" />
            Datos del documento
          </button>
        </main>

        <!-- Barra rápida flotante: edición inline sin conversación invasiva -->
        <div
          v-if="!assistantOpen && !previewMode && !chromeOpen"
          class="absolute bottom-3 left-1/2 z-20 w-[min(760px,calc(100%-24px))] -translate-x-1/2 rounded-2xl border border-hairline bg-surface shadow-pop"
        >
          <DocumentAiBar
            class="rounded-2xl"
            :enabled="aiConfigured && canEdit"
            :disabled-reason="
              !aiConfigured
                ? 'Configura el proveedor de IA en Ajustes para usar el asistente.'
                : 'Este documento es de solo lectura.'
            "
            :doc-type="docType"
            :template-name="modelName"
            :has-selection="inlineHasSelection"
            :selection-preview="inlineSelectionText"
            :busy="inlineBusy"
            :error="inlineError"
            :result="inlineResult"
            :preview-html="inlinePreviewHtml"
            :show-assistant="true"
            :show-generate="true"
            @submit="inlineSubmit"
            @apply="inlineApply"
            @retry="inlineRetry"
            @discard="inlineDiscard"
            @open-assistant="openAssistantWithPrompt"
            @generate="generateWithAI"
            @insert-table="insertTableFromAiBar"
            @open-settings="router.push({ name: 'settings' })"
          />
        </div>
      </div>

      <!-- Panel derecho: IA o variables -->
      <aside class="hidden w-[352px] shrink-0 border-l border-hairline bg-surface lg:flex lg:flex-col">
        <div class="flex shrink-0 items-center gap-1 border-b border-hairline px-2 py-1.5">
          <button
            type="button"
            class="flex items-center gap-1 rounded-md px-2 py-1 text-[11.5px] font-medium transition-colors"
            :class="
              assistantOpen && rightTab === 'ai'
                ? 'bg-accent-soft text-accent'
                : 'text-ink-muted hover:bg-surface-hover'
            "
            @click="openAssistantWithPrompt('')"
          >
            <Sparkles class="size-3.5" />
            IA
          </button>
          <button
            type="button"
            class="flex items-center gap-1 rounded-md px-2 py-1 text-[11.5px] font-medium transition-colors"
            :class="
              !assistantOpen || rightTab === 'manual'
                ? 'bg-accent-soft text-accent'
                : 'text-ink-muted hover:bg-surface-hover'
            "
            @click="rightTab = 'manual'"
          >
            <FileText class="size-3.5" />
            Manual
          </button>
          <button
            v-if="assistantOpen"
            type="button"
            class="ml-auto flex items-center gap-1 rounded-md px-2 py-1 text-[11px] text-ink-muted transition-colors hover:bg-surface-hover hover:text-ink"
            title="Usar la barra inferior"
            @click="closeAssistant"
          >
            <ChevronDown class="size-3.5" />
            Abajo
          </button>
        </div>

        <div v-if="assistantOpen && rightTab === 'ai'" class="min-h-0 flex-1">
          <AssistantPanel
            :messages="assistantMessages"
            :busy="assistantBusy"
            :progress="assistantProgress"
            :error="assistantError"
            :warnings="assistantWarnings"
            :questions="assistantQuestions"
            :model="assistantModel"
            :template-name="modelName"
            :enabled="assistantEnabled"
            :disabled-reason="assistantDisabledReason"
            :prefill="assistantPrefill"
            @close="closeAssistant"
            @send="sendAssistantMessage"
          />
        </div>

        <template v-else>
        <!-- Mensaje del revisor mientras se corrige -->
        <div v-if="lastRejection" class="shrink-0 border-b border-danger/20 bg-danger-soft/40">
          <div class="flex items-center gap-2 px-4 py-2.5">
            <TriangleAlert class="size-4 shrink-0 text-danger" />
            <p class="text-[12px] font-semibold text-danger">Mensaje del revisor</p>
            <button
              type="button"
              class="ml-auto rounded p-1 text-danger/70 transition-colors hover:bg-danger/10"
              :aria-label="rejectionPanelOpen ? 'Ocultar mensaje del revisor' : 'Mostrar mensaje del revisor'"
              @click="rejectionPanelOpen = !rejectionPanelOpen"
            >
              <ChevronDown
                :class="['size-3.5 transition-transform', rejectionPanelOpen ? 'rotate-180' : '']"
              />
            </button>
          </div>

          <div v-if="rejectionPanelOpen" class="max-h-[44vh] overflow-y-auto px-4 pb-3 text-[12px]">
            <p class="text-[13px] text-ink-muted">
              <template v-if="lastRejection.rejectedByName">
                Devuelto por
                <strong class="font-medium text-ink">{{ lastRejection.rejectedByName }}</strong>
              </template>
              <template v-if="lastRejection.rejectedAt">
                · {{ formatDateTime(lastRejection.rejectedAt) }}
              </template>
            </p>

            <p class="mt-1.5 font-medium text-ink">{{ lastRejection.subject }}</p>
            <p
              v-if="lastRejection.body"
              class="mt-1 whitespace-pre-wrap text-[13px] leading-snug text-ink-muted"
            >
              {{ lastRejection.body }}
            </p>

            <div class="mt-2 rounded-lg border border-danger/20 bg-surface px-2.5 py-2">
              <p class="text-[12px] font-semibold uppercase tracking-wide text-danger">Motivo</p>
              <p class="mt-0.5 whitespace-pre-wrap text-[12px] text-ink">
                {{ lastRejection.reason || 'Sin motivo indicado' }}
              </p>
            </div>

            <p class="text-meta mt-1.5">
              Lo que enviaste · {{ lastRejection.recipientIds.length }} destinatario{{ lastRejection.recipientIds.length === 1 ? '' : 's' }}
            </p>

            <p v-if="!lastRejection.allowSenderEdit" class="mt-1.5 text-[13px] text-ink-muted">
              El documento quedó cerrado con la marca «RECHAZADO» y no se puede editar.
            </p>

            <div class="mt-2 flex flex-wrap gap-2">
              <button
                v-if="lastRejection.allowSenderEdit && canEdit"
                type="button"
                class="btn btn-primary btn-sm"
                :disabled="saving"
                @click="resendRejected"
              >
                <Send class="size-3.5" />
                Reenviar
              </button>
              <button type="button" class="btn btn-outline btn-sm" @click="togglePreview()">
                <Eye class="size-3.5" />
                Ver resultado final
              </button>
            </div>

            <p v-if="lastRejection.allowSenderEdit" class="text-meta mt-1.5">
              Corrige lo indicado y reenvía el documento a aprobación.
            </p>
          </div>
        </div>

        <div class="shrink-0 border-b border-hairline px-4 py-3">
          <label class="label" for="document-description">Descripción</label>
          <textarea
            id="document-description"
            v-model="description"
            class="field min-h-[70px]"
            maxlength="500"
            :readonly="!canEdit"
            :placeholder="autoDescription || 'Para qué trata este documento'"
            @input="markDirty"
          />
          <p v-if="autoDescription" class="text-meta mt-1.5 leading-snug">
            Sugerencia automática: «{{ autoDescription }}»
            <button
              v-if="canEdit && description.trim() !== autoDescription"
              type="button"
              class="ml-1 font-medium text-accent hover:underline"
              @click="useAutoDescription"
            >
              Usar
            </button>
          </p>
        </div>
        <div class="min-h-0 flex-1">
          <VariablePanel
            :schema="effectiveSchema"
            :model-value="data"
            :disabled="!canEdit"
            :ai-enabled="aiConfigured && canEdit"
            :generating="generating"
            :doc-number="docNumber"
            :numbering="numberingPreview"
            @update:model-value="onDataChange"
            @generate="generateWithAI"
          />
        </div>
        </template>
      </aside>
    </div>

    <!-- Asistente de redacción móvil -->
    <Teleport to="body">
      <div
        v-if="assistantOpen"
        class="fixed inset-0 z-[90] flex flex-col bg-surface lg:hidden"
      >
        <AssistantPanel
          input-id="assistant-input-mobile"
          :messages="assistantMessages"
          :busy="assistantBusy"
          :progress="assistantProgress"
          :error="assistantError"
          :warnings="assistantWarnings"
          :questions="assistantQuestions"
          :model="assistantModel"
          :template-name="modelName"
          :enabled="assistantEnabled"
          :disabled-reason="assistantDisabledReason"
          :prefill="assistantPrefill"
          @close="closeAssistant"
          @send="sendAssistantMessage"
        />
      </div>
    </Teleport>

    <!-- Panel de datos móvil -->
    <Teleport to="body">
      <Transition
        enter-active-class="transition duration-150"
        enter-from-class="opacity-0"
        enter-to-class="opacity-100"
        leave-active-class="transition duration-120"
        leave-from-class="opacity-100"
        leave-to-class="opacity-0"
      >
        <div v-if="mobileDataOpen" class="fixed inset-0 z-[80] bg-[#0b1220]/35 lg:hidden" @mousedown.self="mobileDataOpen = false" />
      </Transition>
      <Transition
        enter-active-class="transition duration-200 ease-out"
        enter-from-class="translate-y-full"
        enter-to-class="translate-y-0"
        leave-active-class="transition duration-150 ease-in"
        leave-from-class="translate-y-0"
        leave-to-class="translate-y-full"
      >
        <div v-if="mobileDataOpen" class="fixed inset-x-0 bottom-0 z-[85] flex h-[72vh] flex-col rounded-t-2xl bg-surface shadow-pop lg:hidden">
          <div class="flex items-center justify-between border-b border-hairline px-4 py-2">
            <span class="text-[13px] font-semibold">Datos del documento</span>
            <button type="button" class="btn btn-ghost btn-sm" @click="mobileDataOpen = false">Cerrar</button>
          </div>
          <div class="shrink-0 border-b border-hairline px-4 py-3">
            <label class="label" for="document-description-mobile">Descripción</label>
            <textarea
              id="document-description-mobile"
              v-model="description"
              class="field min-h-[70px]"
              maxlength="500"
              :readonly="!canEdit"
              :placeholder="autoDescription || 'Para qué trata este documento'"
              @input="markDirty"
            />
            <p v-if="autoDescription" class="text-meta mt-1.5 leading-snug">
              Sugerencia automática: «{{ autoDescription }}»
              <button
                v-if="canEdit && description.trim() !== autoDescription"
                type="button"
                class="ml-1 font-medium text-accent hover:underline"
                @click="useAutoDescription"
              >
                Usar
              </button>
            </p>
          </div>
          <div class="min-h-0 flex-1 overflow-hidden">
            <VariablePanel
              :schema="effectiveSchema"
              :model-value="data"
              :disabled="!canEdit"
              :ai-enabled="aiConfigured && canEdit"
              :generating="generating"
              :doc-number="docNumber"
              :numbering="numberingPreview"
              @update:model-value="onDataChange"
              @generate="generateWithAI"
            />
          </div>
        </div>
      </Transition>
    </Teleport>

    <VersionHistoryPanel
      :open="historyOpen"
      :document-id="documentId ?? ''"
      :current-content="currentContent"
      :current-version="version"
      :initial-version="reviewInitialVersion"
      :can-restore="canEdit"
      @close="historyOpen = false"
      @restored="load"
    />

    <ShareDialog
      :open="shareOpen"
      :document-id="documentId ?? ''"
      :shares="shares"
      @close="shareOpen = false"
      @changed="load"
    />

    <SendDocumentDialog
      :open="sendOpen"
      :document-id="documentId ?? ''"
      :document-title="title"
      :expected-version="version"
      :initial-subject="sendPrefill.subject"
      :initial-body="sendPrefill.body"
      :initial-recipient-ids="sendPrefill.recipientIds"
      :doc-number="docNumber"
      :numbering="numberingPreview"
      @close="sendOpen = false"
      @sent="onSent"
    />

    <BaseModal
      :open="emergencyDiscardOpen"
      title="La ventana de emergencia venció"
      description="Los cambios que no se guardaron no se pueden enviar."
      size="sm"
      @close="emergencyDiscardOpen = false"
    >
      <div class="space-y-3 px-5 py-4 text-[13px] leading-relaxed text-ink-muted">
        <p v-if="canEmergencyEdit">
          Puedes volver a autorizar la edición desde la app Firma y guardar los cambios, o
          terminar con la última versión guardada.
        </p>
        <p v-else>
          Ya no se puede reabrir esta ventana. Si terminas, se enviará a revisión la última
          versión guardada y se descartarán los cambios que no llegaron a guardarse.
        </p>
      </div>
      <template #footer>
        <button type="button" class="btn btn-outline" @click="emergencyDiscardOpen = false">
          Seguir editando
        </button>
        <button
          type="button"
          class="btn btn-primary"
          @click="emergencyDiscardOpen = false; finishEmergencyEdit(true)"
        >
          Terminar con lo guardado
        </button>
      </template>
    </BaseModal>

    <BaseModal
      :open="exportUnlockOpen"
      title="Desbloquear exportación"
      description="Escanea el código con la app Firma. Cada código permite una descarga."
      size="sm"
      @close="exportUnlockOpen = false"
    >
      <ExportAccessPanel
        v-if="exportAccess && documentId"
        ref="exportPanel"
        :document-id="documentId"
        :access="exportAccess"
        @access-change="exportAccess = $event"
      >
        <template #formats>
          <div class="space-y-1.5">
            <button
              type="button"
              class="btn btn-primary btn-sm w-full"
              @click="exportUnlockOpen = false; exportAs('pdf')"
            >
              <FileText class="size-4" />
              PDF
            </button>
            <button
              type="button"
              class="btn btn-outline btn-sm w-full"
              @click="exportUnlockOpen = false; exportAs('docx')"
            >
              <FileText class="size-4" />
              Word (.docx)
            </button>
            <button
              v-if="!essential"
              type="button"
              class="btn btn-outline btn-sm w-full"
              @click="exportUnlockOpen = false; exportAs('html')"
            >
              <FileCode2 class="size-4" />
              HTML
            </button>
            <button
              type="button"
              class="btn btn-outline btn-sm w-full"
              @click="exportUnlockOpen = false; printPreview()"
            >
              <Printer class="size-4" />
              Vista de impresión
            </button>
          </div>
        </template>
      </ExportAccessPanel>
      <p v-else class="text-[13px] leading-relaxed text-ink-muted">
        Guarda el documento para desbloquear la exportación.
      </p>
    </BaseModal>

    <BaseModal
      :open="restoreReviewConfirmOpen"
      title="Volver a la versión que se envió"
      size="sm"
      @close="restoreReviewConfirmOpen = false"
    >
      <p class="text-[13.5px] leading-relaxed text-ink-muted">
        Se descartarán las correcciones y volverá el documento que envió el remitente.
        Tendrás que firmarlo de nuevo.
      </p>
      <template #footer>
        <button
          type="button"
          class="btn btn-outline"
          :disabled="restoringReviewVersion"
          @click="restoreReviewConfirmOpen = false"
        >
          Cancelar
        </button>
        <button
          type="button"
          class="btn btn-primary"
          :disabled="restoringReviewVersion"
          @click="restoreReviewSentVersion"
        >
          <Loader2 v-if="restoringReviewVersion" class="size-4 animate-spin" />
          <RotateCcw v-else class="size-4" />
          {{ restoringReviewVersion ? 'Restaurando…' : 'Volver a la versión enviada' }}
        </button>
      </template>
    </BaseModal>

    <div v-if="!canEdit" class="pointer-events-none fixed bottom-4 left-1/2 z-40 -translate-x-1/2">
      <span class="rounded-full bg-ink/85 px-3 py-1.5 text-[12.5px] font-medium text-white">
        {{
          locked
            ? status === 'rejected'
              ? 'Solo lectura · documento rechazado'
              : 'Solo lectura · documento aprobado y enviado'
            : 'Solo lectura · no tienes permiso de edición'
        }}
      </span>
    </div>

    <div v-if="saving" class="fixed bottom-4 right-4 z-40 flex items-center gap-2 rounded-full bg-surface px-3 py-1.5 text-[12.5px] text-ink-muted shadow-card">
      <Loader2 class="size-3 animate-spin" />
      Guardando cambios…
    </div>

    <div v-else-if="!dirty && lastSavedAt" class="pointer-events-none fixed bottom-4 right-4 z-40 flex items-center gap-1.5 rounded-full bg-surface px-3 py-1.5 text-[12.5px] text-ink-subtle opacity-0 transition-opacity duration-300">
      <Check class="size-3" />
      Guardado
    </div>

  </div>
</template>

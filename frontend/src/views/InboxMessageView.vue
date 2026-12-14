<script setup lang="ts">
import {
  ArrowLeft,
  Ban,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Download,
  FileCode2,
  FileText,
  History,
  Info,
  Loader2,
  Lock,
  Pencil,
  RotateCcw,
  Send,
  ShieldCheck,
  TriangleAlert,
  X,
  XCircle,
} from 'lucide-vue-next';
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';

import { ApiError, api, downloadFile } from '@/api/client';
import DocumentViewer from '@/components/documents/DocumentViewer.vue';
import ExportAccessPanel from '@/components/documents/ExportAccessPanel.vue';
import InboxStatusChip from '@/components/inbox/InboxStatusChip.vue';
import AppShell from '@/components/layout/AppShell.vue';
import BaseDropdown from '@/components/ui/BaseDropdown.vue';
import BaseModal from '@/components/ui/BaseModal.vue';
import BaseSpinner from '@/components/ui/BaseSpinner.vue';
import UserAvatar from '@/components/ui/UserAvatar.vue';
import { useInboxBadge } from '@/composables/useInboxBadge';
import { onRealtimeEvent } from '@/composables/useRealtime';
import { useToast } from '@/composables/useToast';
import { errorMessage as explainError } from '@/lib/error-message';
import {
  formatDateTime,
  type InboxStatusContext,
} from '@/lib/labels';
import { normalizeRouteId } from '@/lib/routes';
import type { EmergencyEditSummary, ExportAccess } from '@sirpefoffice/shared';
import { isDocumentMessage, isInboxMessage } from '@sirpefoffice/shared';
import { useAuthStore } from '@/stores/auth';
import type {
  ApproverOption,
  InboxMessageDetail,
  InboxMessageSummary,
  ListResponse,
  OfficeSummary,
} from '@/types';

const route = useRoute();
const router = useRouter();
const toast = useToast();
const auth = useAuthStore();
const { refresh: refreshInbox } = useInboxBadge();

const message = ref<InboxMessageDetail | null>(null);
const exportPanel = ref<InstanceType<typeof ExportAccessPanel> | null>(null);
const loading = ref(true);
const errorMessage = ref('');
const messageUnavailable = ref(false);
const cancelling = ref(false);
const viewerExpanded = ref(false);
const detailsOpen = ref(true);
const noteExpanded = ref(false);
const pendingQueue = ref<InboxMessageSummary[]>([]);
let liveTimer: number | undefined;
let unsubscribeRealtime: (() => void) | undefined;

/** Edición de emergencia autorizada desde la app Firma para este usuario. */
const emergencyEdit = ref<EmergencyEditSummary | null>(null);
const emergencyRemaining = ref('');
const emergencyExpired = ref(false);
let emergencyClock: number | undefined;
let emergencyPoll: number | undefined;
let emergencyPollBusy = false;
/** Evita recrear intervalos/toasts cuando la vista ya se desmontó. */
let alive = true;

const messageId = computed(() => normalizeRouteId(route.params.id));

const locked = computed(
  () =>
    Boolean(message.value?.document.lockedAt) ||
    message.value?.document.status === 'sent' ||
    message.value?.document.status === 'cancelled' ||
    Boolean(message.value?.document.emergencyEditOpen),
);
const exportAccess = computed<ExportAccess>(() => {
  const access = message.value?.exportAccess;
  if (access) return access;
  // Compatibilidad con respuestas antiguas mientras se despliega el backend.
  return {
    signed: Boolean(message.value?.signature),
    allowed: message.value?.canExport ?? false,
    unlockable: false,
    unlocked: false,
    unlockedUntil: null,
    hasSigningDevice: false,
  };
});
const canApprove = computed(() => Boolean(message.value?.canApprove && message.value.status === 'pending_approval'));
const canCancel = computed(
  () =>
    message.value?.status === 'pending_approval' &&
    Boolean(message.value.isSender) &&
    !locked.value,
);
const canAnnul = computed(() => Boolean(message.value?.canAnnul));
const canReassign = computed(() => Boolean(message.value?.canReassign && message.value.status === 'pending_approval'));
const recipientNames = computed(() => message.value?.recipients.map((recipient) => recipient.name).join(', ') ?? '');
const recipientCount = computed(() => message.value?.recipients.length ?? 0);
const pendingPosition = computed(() => {
  const id = message.value?.id;
  if (!id) return -1;
  return pendingQueue.value.findIndex((item) => item.id === id);
});
const prevPending = computed(() => {
  const total = pendingQueue.value.length;
  if (total === 0) return null;
  const position = pendingPosition.value;
  if (position === -1) return pendingQueue.value[total - 1] ?? null;
  return pendingQueue.value[position - 1] ?? pendingQueue.value[total - 1] ?? null;
});
const nextPending = computed(() => {
  const total = pendingQueue.value.length;
  if (total === 0) return null;
  const position = pendingPosition.value;
  if (position === -1) return pendingQueue.value[0] ?? null;
  return pendingQueue.value[position + 1] ?? pendingQueue.value[0] ?? null;
});
const queueLabel = computed(() => {
  const total = pendingQueue.value.length;
  if (total === 0) return '';
  if (pendingPosition.value === -1) {
    return `${total} pendiente${total === 1 ? '' : 's'}`;
  }
  return `${pendingPosition.value + 1} de ${total}`;
});
const showQueue = computed(() => canApprove.value && pendingQueue.value.length > 1);
/** Versión en la que quedó el documento al restaurar el contenido enviado. */
const restoredSentVersion = ref<number | null>(null);
const restoringVersion = ref(false);
/** Confirmación antes de descartar correcciones y volver a lo enviado. */
const restoreConfirmOpen = ref(false);
/** Diálogo de reasignación del responsable de firma de un pendiente. */
const reassignOpen = ref(false);
const reassignLoading = ref(false);
const reassignSaving = ref(false);
const reassignError = ref('');
const reassignApproverId = ref<string | null>(null);
const reassignReason = ref('');
const reassignOptions = ref<{
  office: OfficeSummary | null;
  signers: ApproverOption[];
  backups: ApproverOption[];
} | null>(null);
const reassignChoices = computed<ApproverOption[]>(() => {
  const data = reassignOptions.value;
  if (!data) return [];
  const currentId = message.value?.pendingApprover?.id ?? null;
  return [...data.signers, ...data.backups].filter((option) => option.id !== currentId);
});
const editedByMe = computed(
  () =>
    Boolean(
      message.value?.lastEditedById &&
        auth.user?.id === message.value.lastEditedById,
    ),
);
const versionChanged = computed(() => {
  if (!message.value) return false;
  // Restaurar crea una versión nueva con el contenido enviado: mientras nadie
  // vuelva a editarlo, no hay nada distinto que revisar.
  if (
    restoredSentVersion.value !== null &&
    message.value.document.version === restoredSentVersion.value
  ) {
    return false;
  }
  return message.value.documentVersion !== message.value.document.version;
});
const showDecisionBlock = computed(() => {
  if (!message.value) return false;
  if (canApprove.value) return true;
  if (message.value.status === 'rejected') return true;
  if (message.value.annulledAt) return true;
  if (message.value.status === 'pending_approval' && message.value.isSender) return true;
  if (message.value.status === 'pending_approval' && canReassign.value) return true;
  if (message.value.status === 'sent' && (message.value.isSender || auth.isAdmin)) return true;
  return false;
});

const chipContext = computed<InboxStatusContext>(() => {
  if (!message.value) return 'result';
  if (message.value.status === 'pending_approval') {
    return message.value.canApprove ? 'pending-approver' : 'pending-owner';
  }
  if (message.value.status === 'sent' && message.value.isRecipient && !message.value.isSender) {
    return 'recipient';
  }
  return 'result';
});

async function load(): Promise<void> {
  const id = messageId.value;
  if (!id) {
    void router.replace({ name: 'inbox' });
    return;
  }

  loading.value = true;
  errorMessage.value = '';
  messageUnavailable.value = false;
  try {
    const data = await api.get<InboxMessageDetail>(`/inbox/${id}`);
    if (!alive) return;
    message.value = data;
    emergencyEdit.value = data.emergencyEdit ?? null;
    emergencyExpired.value = Boolean(
      data.emergencyEdit &&
        new Date(data.emergencyEdit.expiresAt).getTime() <= Date.now(),
    );
    updateEmergencyClock();

    if (data.isRecipient && data.status === 'sent' && !data.readAt) {
      await api.patch(`/inbox/${id}`, { read: true });
      data.readAt = new Date().toISOString();
      data.unread = false;
      await refreshInbox();
    }

    if (
      data.isSender &&
      data.unread &&
      (data.status === 'sent' || data.status === 'rejected')
    ) {
      await api.patch(`/inbox/${id}`, { resultRead: true });
      data.senderReadAt = new Date().toISOString();
      data.unread = false;
      await refreshInbox();
    }

    if (auth.isAdmin) await loadPendingQueue();
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) {
      messageUnavailable.value = true;
      errorMessage.value = 'Este mensaje ya no está disponible. Puede que se haya cancelado o eliminado.';
    } else {
      errorMessage.value = explainError(error, 'No se pudo cargar el mensaje');
    }
  } finally {
    loading.value = false;
    if (alive) syncEmergencyPolling();
  }
}

/** Actualiza el tiempo restante de la ventana de emergencia. */
function updateEmergencyClock(): void {
  if (!emergencyEdit.value) {
    emergencyRemaining.value = '';
    emergencyExpired.value = false;
    syncEmergencyClock();
    return;
  }

  const remaining = new Date(emergencyEdit.value.expiresAt).getTime() - Date.now();
  if (remaining <= 0) {
    const alreadyExpired = emergencyExpired.value;
    emergencyRemaining.value = 'La autorización expiró';
    emergencyExpired.value = true;
    syncEmergencyClock();
    // El servidor manda: puede haber una ventana nueva o haberse cerrado.
    if (!alreadyExpired) void refreshEmergencyState();
    return;
  }

  emergencyExpired.value = false;
  const minutes = Math.max(1, Math.ceil(remaining / 60_000));
  emergencyRemaining.value = minutes === 1 ? 'Queda 1 minuto' : `Quedan ${minutes} minutos`;
  syncEmergencyClock();
}

/** Refresca solo el estado de emergencia, sin recargar la vista ni marcar leído. */
async function refreshEmergencyState(): Promise<void> {
  const current = message.value;
  if (!current || emergencyPollBusy) return;
  emergencyPollBusy = true;
  try {
    const data = await api.get<InboxMessageDetail>(`/inbox/${current.id}`);
    if (!alive) return;
    const hadActive = Boolean(emergencyEdit.value) && !emergencyExpired.value;
    const wasExpired = emergencyExpired.value;
    message.value = data;
    emergencyEdit.value = data.emergencyEdit ?? null;
    const active = Boolean(
      data.emergencyEdit && new Date(data.emergencyEdit.expiresAt).getTime() > Date.now(),
    );
    emergencyExpired.value = Boolean(data.emergencyEdit) && !active;
    if (active) {
      if (!hadActive) {
        toast.success('Edición de emergencia autorizada desde la app. Ya puedes editar.');
      }
    } else if (data.emergencyEdit) {
      if (!wasExpired) {
        toast.warning(
          'La ventana de edición de emergencia venció. Vuelve a autorizarla desde la app Firma.',
        );
      }
    } else if (hadActive) {
      toast.warning(
        'La autorización de edición de emergencia ya no está vigente. Vuelve a autorizarla desde la app Firma.',
      );
    }
    updateEmergencyClock();
    syncEmergencyPolling();
  } catch {
    /* se reintenta en el siguiente ciclo */
  } finally {
    emergencyPollBusy = false;
  }
}

/** Sondeo de respaldo mientras el aprobador espera o la ventana está vencida. */
function syncEmergencyPolling(): void {
  const should =
    Boolean(message.value?.canEmergencyEdit) &&
    message.value?.status === 'sent';
  if (should && emergencyPoll === undefined) {
    emergencyPoll = window.setInterval(() => void refreshEmergencyState(), 15_000);
  } else if (!should && emergencyPoll !== undefined) {
    window.clearInterval(emergencyPoll);
    emergencyPoll = undefined;
  }
}

function syncEmergencyClock(): void {
  const should = Boolean(emergencyEdit.value) && !emergencyExpired.value;
  if (should && emergencyClock === undefined) {
    emergencyClock = window.setInterval(updateEmergencyClock, 30_000);
  } else if (!should && emergencyClock !== undefined) {
    window.clearInterval(emergencyClock);
    emergencyClock = undefined;
  }
}

/** Cola de solicitudes pendientes para navegar sin volver a la bandeja. */
async function loadPendingQueue(): Promise<void> {
  if (!auth.isAdmin) {
    pendingQueue.value = [];
    return;
  }
  try {
    const data = await api.get<ListResponse<InboxMessageSummary>>('/inbox', {
      scope: 'received',
      filter: 'pending',
      pageSize: 50,
    });
    pendingQueue.value = data.items;
  } catch {
    pendingQueue.value = [];
  }
}

function openMessage(id: string): void {
  viewerExpanded.value = false;
  void router.push({ name: 'inbox-message', params: { id } });
}

function openPrevPending(): void {
  if (prevPending.value) openMessage(prevPending.value.id);
}

function openNextPending(): void {
  if (nextPending.value) openMessage(nextPending.value.id);
}

function openDocument(): void {
  if (!message.value) return;
  viewerExpanded.value = false;
  void router.push({
    name: 'document',
    params: { id: message.value.document.id },
    query: { from: 'inbox', message: message.value.id },
  });
}

async function exportDocument(format: 'pdf' | 'docx' | 'html'): Promise<void> {
  if (!message.value) return;
  const access = exportAccess.value;
  if (!access.signed || !access.allowed || !access.unlocked) return;
  try {
    await downloadFile(`/documents/${message.value.document.id}/export/${format}`);
    toast.success(`Archivo ${format.toUpperCase()} descargado`);
    // El desbloqueo se consumió: la tarjeta vuelve a pedir un QR nuevo.
    await exportPanel.value?.refresh();
  } catch (error) {
    toast.failure(error, 'No se pudo exportar el documento');
    // Si el desbloqueo caducó o lo consumió otra pestaña, vuelve la tarjeta.
    await exportPanel.value?.refresh();
  }
}

/** Abre el historial del documento; si se indica versión, la muestra. */
function openHistory(version: number | null = null): void {
  if (!message.value) return;
  viewerExpanded.value = false;
  void router.push({
    name: 'document',
    params: { id: message.value.document.id },
    query: {
      from: 'inbox',
      message: message.value.id,
      history: version ? String(version) : '1',
    },
  });
}

/** Devuelve el documento pendiente al contenido que se envió a aprobación. */
async function restoreSentVersion(): Promise<void> {
  const current = message.value;
  if (!current || restoringVersion.value) return;
  restoreConfirmOpen.value = false;
  restoringVersion.value = true;
  try {
    const result = await api.post<{ version: number }>(
      `/documents/${current.document.id}/restore/${current.documentVersion}`,
    );
    restoredSentVersion.value = result?.version ?? null;
    await load();
    toast.success('Se recuperó la versión que se envió. El documento vuelve a coincidir con el envío.');
  } catch (error) {
    toast.failure(error, 'No se pudo recuperar la versión enviada');
  } finally {
    restoringVersion.value = false;
  }
}

async function cancelSend(): Promise<void> {
  if (!message.value || cancelling.value) return;
  if (
    !window.confirm(
      '¿Cancelar este envío pendiente? El responsable de firma ya no podrá atenderlo y la solicitud desaparecerá de su bandeja.',
    )
  ) {
    return;
  }
  cancelling.value = true;
  try {
    await api.post(`/inbox/${message.value.id}/cancel`);
    await refreshInbox();
    toast.success('Solicitud de envío cancelada');
    await load();
  } catch (error) {
    toast.failure(error, 'No se pudo cancelar el envío');
  } finally {
    cancelling.value = false;
  }
}

async function openReassign(): Promise<void> {
  const current = message.value;
  if (!current) return;
  reassignOpen.value = true;
  reassignLoading.value = true;
  reassignSaving.value = false;
  reassignError.value = '';
  reassignApproverId.value = null;
  reassignReason.value = '';
  reassignOptions.value = null;
  try {
    const data = await api.get<{
      office: OfficeSummary | null;
      signers: ApproverOption[];
      backups: ApproverOption[];
    }>(`/inbox/${current.id}/approvers`);
    if (!alive) return;
    reassignOptions.value = data;
  } catch (error) {
    if (!alive) return;
    reassignError.value = explainError(
      error,
      'No se pudieron cargar los responsables disponibles',
    );
  } finally {
    reassignLoading.value = false;
  }
}

function closeReassign(): void {
  if (reassignSaving.value) return;
  reassignOpen.value = false;
}

async function submitReassign(): Promise<void> {
  const current = message.value;
  const approverId = reassignApproverId.value;
  if (!current || !approverId || reassignSaving.value) return;
  reassignSaving.value = true;
  reassignError.value = '';
  try {
    await api.post(`/inbox/${current.id}/reassign`, {
      approverId,
      ...(reassignReason.value.trim() ? { reason: reassignReason.value.trim() } : {}),
    });
    reassignOpen.value = false;
    toast.success('Pendiente reasignado');
    await refreshInbox();
    // Si el pendiente pasa a otra persona, el detalle deja de estar
    // disponible para este administrador salvo que sea el remitente.
    if (approverId === auth.user?.id || current.isSender) {
      await load();
    } else {
      void router.push({ name: 'inbox' });
    }
  } catch (error) {
    reassignError.value = explainError(error, 'No se pudo reasignar el pendiente');
  } finally {
    reassignSaving.value = false;
  }
}

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName.toLowerCase();
  return tag === 'input' || tag === 'textarea' || tag === 'select' || target.isContentEditable;
}

function onKeydown(event: KeyboardEvent): void {
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  if (isTypingTarget(event.target)) return;

  if (event.key === 'Escape' && viewerExpanded.value) {
    viewerExpanded.value = false;
    return;
  }

  if (!canApprove.value) return;

  if (event.key === 'e' || event.key === 'E') {
    event.preventDefault();
    openDocument();
  } else if (event.key === 'n' || event.key === 'N') {
    const next = nextPending.value;
    if (next) {
      event.preventDefault();
      openMessage(next.id);
    }
  }
}

watch(messageId, () => {
  viewerExpanded.value = false;
  restoredSentVersion.value = null;
  reassignOpen.value = false;
  void load();
});
function handleRealtime(event: import('@sirpefoffice/shared').RealtimeMessage): void {
  const current = message.value?.id;
  const currentDocument = message.value?.document.id;
  let relevant = false;

  if (isInboxMessage(event) && event.payload) {
    relevant =
      event.payload.messageId === current ||
      (event.payload.documentId === currentDocument &&
        (event.type === 'inbox.message.signed' || event.type === 'inbox.message.reviewed'));
  } else if (isDocumentMessage(event) && event.payload) {
    relevant = event.payload.documentId === currentDocument;
  }
  if (!relevant) return;

  window.clearTimeout(liveTimer);
  liveTimer = window.setTimeout(async () => {
    const wasPending = message.value?.status === 'pending_approval';
    await load();
    if (wasPending && message.value?.status !== 'pending_approval') {
      toast.info('Este envío ya fue procesado desde otra sesión.');
    }
  }, 250);
}

onMounted(() => {
  window.addEventListener('keydown', onKeydown);
  void load();
  unsubscribeRealtime = onRealtimeEvent(handleRealtime);
});
onBeforeUnmount(() => {
  alive = false;
  window.removeEventListener('keydown', onKeydown);
  window.clearTimeout(liveTimer);
  window.clearInterval(emergencyClock);
  window.clearInterval(emergencyPoll);
  emergencyClock = undefined;
  emergencyPoll = undefined;
  unsubscribeRealtime?.();
});
</script>

<template>
  <AppShell>
    <div class="mx-auto max-w-[1280px] px-5 pb-6 pt-5 sm:px-8 lg:flex lg:h-full lg:min-h-0 lg:flex-col">
      <RouterLink
        :to="{ name: 'inbox' }"
        class="btn btn-ghost btn-sm mb-4 -ml-2 shrink-0 self-start"
      >
        <ArrowLeft class="size-4" />
        Bandeja
      </RouterLink>

      <div v-if="loading" class="grid place-items-center py-24">
        <BaseSpinner label="Cargando mensaje…" />
      </div>

      <div v-else-if="errorMessage" class="card px-6 py-10 text-center">
        <XCircle class="mx-auto size-8 text-danger" />
        <p class="mt-3 text-[14px] font-medium text-ink">{{ errorMessage }}</p>
        <div v-if="messageUnavailable" class="mt-4">
          <RouterLink :to="{ name: 'inbox' }" class="btn btn-outline">
            <ArrowLeft class="size-4" />
            Volver a la bandeja
          </RouterLink>
        </div>
        <button v-else type="button" class="btn btn-outline mt-4" @click="load">Reintentar</button>
      </div>

      <template v-else-if="message">
        <!-- Resumen del mensaje -->
        <header class="card shrink-0 px-5 py-3.5 sm:px-6">
          <div class="flex flex-wrap items-center gap-2">
            <InboxStatusChip :status="message.status" :context="chipContext" size="md" />
            <span
              v-if="message.status === 'pending_approval' && !message.pendingApprover"
              class="chip !bg-surface-hover !text-ink-subtle"
              title="Solicitud anterior a la asignación por oficina: cualquier administrador puede reasignarla."
            >
              Heredado
            </span>
            <span
              v-if="emergencyEdit && !emergencyExpired"
              class="inline-flex items-center gap-1 rounded-full bg-warning-soft px-2 py-0.5 text-[12px] font-medium text-warning"
            >
              <Pencil class="size-3" />
              Edición de emergencia · puedes editar
            </span>
            <span
              v-else-if="locked"
              class="inline-flex items-center gap-1 rounded-full bg-surface-hover px-2 py-0.5 text-[12px] font-medium text-ink-subtle"
            >
              <Lock class="size-3" />
              Solo lectura
            </span>
            <p class="sr-only" role="status" aria-live="polite">
              <template v-if="emergencyEdit && !emergencyExpired">
                Edición de emergencia autorizada. Ya puedes editar el documento.
              </template>
              <template v-else-if="emergencyEdit">
                La autorización de edición de emergencia venció.
              </template>
            </p>
          </div>

          <h1 class="mt-2 text-[20px] font-semibold leading-tight tracking-tight text-ink">
            {{ message.subject }}
          </h1>

          <div class="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-ink-muted">
            <UserAvatar :name="message.senderName" :src="message.senderAvatarUrl" size="xs" />
            <span>De <strong class="font-medium text-ink">{{ message.senderName }}</strong></span>
            <span aria-hidden="true">·</span>
            <span>{{ formatDateTime(message.sentAt ?? message.createdAt) }}</span>
            <span aria-hidden="true">·</span>
            <span :title="recipientNames">{{ recipientCount }} destinatario{{ recipientCount === 1 ? '' : 's' }}</span>
          </div>

          <div
            v-if="!canApprove && message.body"
            class="mt-2 border-t border-hairline pt-2 text-[12px] text-ink-muted"
          >
            <p :class="['whitespace-pre-wrap', noteExpanded ? '' : 'line-clamp-2']">
              {{ message.body }}
            </p>
            <button
              v-if="message.body.length > 110"
              type="button"
              class="mt-1 text-[12.5px] font-medium text-accent hover:underline"
              @click="noteExpanded = !noteExpanded"
            >
              {{ noteExpanded ? 'Ver menos' : 'Ver más' }}
            </button>
          </div>
        </header>

        <!-- Documento + ficha/decisión -->
        <section
          class="mt-3 grid gap-4 lg:min-h-0 lg:flex-1 lg:grid-cols-[minmax(0,1fr)_300px] lg:grid-rows-[minmax(0,1fr)]"
        >
          <!-- El documento, un solo bloque -->
          <div class="min-w-0 lg:h-full">
            <DocumentViewer
              :document-id="message.document.id"
              :version="message.document.version"
              :updated-at="message.document.updatedAt"
              :design-updated-at="message.document.designUpdatedAt"
              :signature-serial="message.signature?.serial"
              :signature-signed-at="message.signature?.signedAt"
              :tokens="message.document.designTokens"
              :title="message.document.title"
              expandable
              fill
              @expand="viewerExpanded = true"
            >
              <template #actions>
                <button
                  v-if="emergencyEdit && !emergencyExpired"
                  type="button"
                  class="btn btn-primary btn-sm shrink-0"
                  @click="openDocument"
                >
                  <Pencil class="size-3.5" />
                  Editar de emergencia
                </button>
                <button
                  v-else-if="emergencyEdit"
                  type="button"
                  class="btn btn-outline btn-sm shrink-0"
                  @click="openDocument"
                >
                  <FileText class="size-3.5" />
                  Abrir el editor
                </button>
              </template>
            </DocumentViewer>
          </div>

          <aside class="flex min-w-0 flex-col gap-2.5 lg:min-h-0 lg:overflow-y-auto">
            <!-- Decisión: primero en móvil -->
            <section v-if="showDecisionBlock" class="card p-4">
              <!-- Aprobador -->
              <template v-if="canApprove">
                <p class="flex items-center gap-1.5 text-[12px] font-semibold uppercase tracking-wide text-ink-subtle">
                  <ShieldCheck class="size-3.5 text-warning" />
                  Revisión del envío
                </p>

                <div v-if="message.body" class="mt-2.5">
                  <p class="flex items-center gap-1 text-[12px] font-semibold uppercase tracking-wide text-ink-subtle">
                    <Send class="size-3" />
                    Nota del remitente
                  </p>
                  <p
                    :class="[
                      'mt-1 whitespace-pre-wrap text-[12px] leading-snug text-ink-muted',
                      noteExpanded ? '' : 'line-clamp-2',
                    ]"
                  >
                    {{ message.body }}
                  </p>
                  <button
                    v-if="message.body.length > 110"
                    type="button"
                    class="mt-1 text-[12.5px] font-medium text-accent hover:underline"
                    @click="noteExpanded = !noteExpanded"
                  >
                    {{ noteExpanded ? 'Ver menos' : 'Ver más' }}
                  </button>
                </div>

                <p
                  v-if="versionChanged"
                  class="mt-1.5 flex items-center gap-1.5 text-[12.5px] text-ink-muted"
                >
                  <CheckCircle2 v-if="editedByMe" class="size-3.5 shrink-0 text-success" />
                  <Info v-else class="size-3.5 shrink-0 text-warning" />
                  <span class="min-w-0 truncate">
                    <strong class="font-medium text-ink">
                      {{ editedByMe ? 'Corregido por ti' : 'Cambios de otra persona' }}
                    </strong>
                    <template v-if="message.lastEditedAt">
                      · {{ formatDateTime(message.lastEditedAt) }}
                    </template>
                  </span>
                </p>

                <button
                  type="button"
                  class="btn btn-outline mt-2 w-full justify-start"
                  @click="openDocument"
                >
                  <Pencil class="size-4" />
                  Corregir antes de firmar
                </button>

                <div
                  v-if="showQueue"
                  class="mt-2 flex items-center justify-between gap-2 rounded-lg border border-hairline px-2 py-1 text-[12.5px] text-ink-muted"
                >
                  <button
                    type="button"
                    class="grid size-6 place-items-center rounded transition-colors hover:bg-surface-hover"
                    aria-label="Solicitud pendiente anterior"
                    @click="openPrevPending"
                  >
                    <ChevronLeft class="size-3.5" />
                  </button>
                  <span class="font-medium">{{ queueLabel }}</span>
                  <button
                    type="button"
                    class="grid size-6 place-items-center rounded transition-colors hover:bg-surface-hover"
                    aria-label="Solicitud pendiente siguiente"
                    @click="openNextPending"
                  >
                    <ChevronRight class="size-3.5" />
                  </button>
                </div>

                <div class="mt-2 flex items-center justify-between gap-2">
                  <BaseDropdown align="left" width="w-64">
                    <template #trigger>
                      <button
                        type="button"
                        class="inline-flex items-center gap-1 text-[12.5px] font-medium text-ink-muted hover:text-ink"
                      >
                        Más opciones
                        <ChevronDown class="size-3.5" />
                      </button>
                    </template>
                    <template #content>
                      <button
                        v-if="canReassign"
                        type="button"
                        class="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[13px] text-ink-muted hover:bg-surface-hover hover:text-ink"
                        @click="openReassign"
                      >
                        <ShieldCheck class="size-4" />
                        Reasignar responsable
                      </button>
                      <button
                        type="button"
                        class="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[13px] text-ink-muted hover:bg-surface-hover hover:text-ink"
                        @click="openHistory(message.documentVersion)"
                      >
                        <History class="size-4" />
                        Ver la versión que se envió
                      </button>
                      <button
                        type="button"
                        class="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[13px] text-ink-muted hover:bg-surface-hover hover:text-ink"
                        @click="openHistory()"
                      >
                        <FileText class="size-4" />
                        Ver historial
                      </button>
                      <button
                        type="button"
                        class="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[13px] text-ink-muted hover:bg-surface-hover hover:text-ink"
                        @click="restoreConfirmOpen = true"
                      >
                        <RotateCcw class="size-4" />
                        Volver a la versión que se envió
                      </button>
                    </template>
                  </BaseDropdown>
                  <span
                    class="grid size-5 cursor-help place-items-center rounded-full border border-hairline text-[11.5px] font-semibold text-ink-subtle"
                    title="Atajos: E editar · N siguiente. La firma se realiza en la app."
                  >?</span>
                </div>
              </template>

              <!-- Remitente con rechazo -->
              <template v-else-if="message.status === 'rejected'">
                <p class="text-[12px] font-semibold uppercase tracking-wide text-danger">
                  {{ message.allowSenderEdit ? 'Devuelto para corrección' : 'Rechazado definitivamente' }}
                </p>
                <p class="mt-1 text-[13px] text-ink-muted">
                  <template v-if="message.approvedByName">por {{ message.approvedByName }}</template>
                  <template v-if="message.approvedAt"> · {{ formatDateTime(message.approvedAt) }}</template>
                </p>
                <p
                  v-if="message.rejectedReason"
                  class="mt-2 whitespace-pre-wrap rounded-lg border border-danger/20 bg-danger-soft/50 px-2.5 py-2 text-[12px] text-ink"
                >
                  {{ message.rejectedReason }}
                </p>
                <p
                  v-if="!message.allowSenderEdit"
                  class="mt-2 text-[13px] leading-snug text-ink-muted"
                >
                  El documento quedó cerrado con la marca «RECHAZADO» y no se puede editar.
                </p>
                <button
                  v-if="message.isSender && message.allowSenderEdit"
                  type="button"
                  class="btn btn-primary mt-3 w-full"
                  @click="openDocument"
                >
                  <Pencil class="size-4" />
                  Corregir y reenviar
                </button>
                <button
                  v-else-if="message.isSender"
                  type="button"
                  class="btn btn-outline mt-3 w-full"
                  @click="openDocument"
                >
                  <FileText class="size-4" />
                  Ver documento
                </button>
                <button
                  v-if="auth.isAdmin && nextPending"
                  type="button"
                  class="btn btn-outline mt-2 w-full"
                  @click="openNextPending"
                >
                  Siguiente pendiente
                  <ChevronRight class="size-3.5" />
                </button>
              </template>

              <!-- Memo anulado por el aprobador -->
              <template v-else-if="message.annulledAt">
                <p class="flex items-center gap-1.5 text-[12px] font-semibold uppercase tracking-wide text-danger">
                  <Ban class="size-3.5" />
                  Documento anulado
                </p>
                <p class="mt-1 text-[13px] leading-snug text-ink-muted">
                  <template v-if="message.annulledByName">Por {{ message.annulledByName }}</template>
                  <template v-if="message.annulledAt"> · {{ formatDateTime(message.annulledAt) }}</template>.
                </p>
                <p
                  v-if="message.annulledReason"
                  class="mt-2 whitespace-pre-wrap rounded-lg border border-danger/20 bg-danger-soft/50 px-2.5 py-2 text-[12px] text-ink"
                >
                  {{ message.annulledReason }}
                </p>
                <p class="mt-2 text-[12px] leading-snug text-ink-subtle">
                  Queda sin efecto con la marca «ANULADO». Conserva su número y sigue como
                  solo lectura.
                </p>
                <button
                  v-if="message.isSender || auth.isAdmin"
                  type="button"
                  class="btn btn-outline mt-3 w-full"
                  @click="openDocument"
                >
                  <FileText class="size-4" />
                  Ver documento
                </button>
              </template>

              <!-- Remitente esperando aprobación -->
              <template v-else-if="message.status === 'pending_approval' && message.isSender">
                <p class="text-[12px] font-semibold uppercase tracking-wide text-ink-subtle">
                  Esperando firma
                </p>
                <p class="mt-1 text-[12px] leading-snug text-ink-muted">
                  <template v-if="message.pendingApprover">
                    {{ message.pendingApprover.name }} recibió la solicitud y debe firmarla desde la
                    app móvil.
                  </template>
                  <template v-else>
                    La solicitud está heredada y pendiente de asignación. Cualquier administrador
                    puede atenderla.
                  </template>
                  Puedes cancelarla mientras siga pendiente.
                </p>
                <button
                  v-if="canCancel"
                  type="button"
                  class="btn btn-outline mt-3 w-full"
                  :disabled="cancelling"
                  @click="cancelSend"
                >
                  <component
                    :is="cancelling ? Loader2 : XCircle"
                    :class="['size-4', cancelling ? 'animate-spin' : '']"
                  />
                  Cancelar envío
                </button>
                <button
                  v-if="canReassign"
                  type="button"
                  class="btn btn-outline mt-2 w-full"
                  @click="openReassign"
                >
                  <ShieldCheck class="size-4" />
                  {{ message.pendingApprover ? 'Reasignar responsable' : 'Asignar responsable' }}
                </button>
              </template>

              <!-- Pendiente heredado o con responsable no disponible -->
              <template v-else-if="message.status === 'pending_approval' && canReassign">
                <p class="flex items-center gap-1.5 text-[12px] font-semibold uppercase tracking-wide text-ink-subtle">
                  <ShieldCheck class="size-3.5" />
                  Pendiente sin responsable disponible
                </p>
                <p class="mt-1 text-[13px] leading-snug text-ink-muted">
                  <template v-if="message.pendingApprover">
                    Está asignado a {{ message.pendingApprover.name }}, pero ya no puede firmar
                    este documento.
                  </template>
                  <template v-else>
                    Es una solicitud heredada sin responsable asignado. Asígnala a un firmante
                    para que pueda revisarse.
                  </template>
                </p>
                <button
                  type="button"
                  class="btn btn-primary mt-3 w-full"
                  @click="openReassign"
                >
                  <ShieldCheck class="size-4" />
                  {{ message.pendingApprover ? 'Reasignar responsable' : 'Asignar responsable' }}
                </button>
              </template>

              <!-- Resultado de un envío -->
              <template v-else-if="message.status === 'sent'">
                <p
                  :class="[
                    'flex items-center gap-1.5 text-[12px] font-semibold uppercase tracking-wide',
                    emergencyEdit ? 'text-warning' : 'text-success',
                  ]"
                >
                  <Pencil v-if="emergencyEdit" class="size-3.5" />
                  <CheckCircle2 v-else class="size-3.5" />
                  {{
                    emergencyEdit
                      ? emergencyExpired
                        ? 'Edición de emergencia vencida'
                        : 'Edición de emergencia autorizada'
                      : message.isRecipient && !message.isSender
                        ? 'Recibido'
                        : 'Aprobado y enviado'
                  }}
                </p>
                <template v-if="emergencyEdit">
                  <p v-if="!emergencyExpired" class="mt-1 text-[13px] leading-snug text-ink-muted">
                    Autorizada desde la app Firma. {{ emergencyRemaining }} · hasta
                    {{ formatDateTime(emergencyEdit.expiresAt) }}.
                  </p>
                  <p v-else class="mt-1 text-[13px] leading-snug text-ink-muted">
                    La autorización caducó. Vuelve a autorizarla desde la app Firma; el botón
                    aparecerá aquí solo.
                  </p>
                  <p class="mt-1 rounded-lg border border-hairline bg-surface-hover px-2.5 py-2 text-[12px] text-ink">
                    <strong class="font-medium">Motivo:</strong> {{ emergencyEdit.reason }}
                  </p>
                  <button
                    v-if="!emergencyExpired"
                    type="button"
                    class="btn btn-primary mt-3 w-full"
                    @click="openDocument"
                  >
                    <Pencil class="size-4" />
                    Editar de emergencia
                  </button>
                  <button
                    v-else
                    type="button"
                    class="btn btn-outline mt-3 w-full"
                    @click="openDocument"
                  >
                    <FileText class="size-4" />
                    Abrir el editor para terminar
                  </button>
                </template>
                <p v-else class="mt-1 text-[13px] leading-snug text-ink-muted">
                  <template v-if="message.isRecipient && !message.isSender">
                    El documento quedó bloqueado como solo lectura.
                  </template>
                  <template v-else>
                    <template v-if="message.approvedByName">Por {{ message.approvedByName }}</template>
                    <template v-if="message.approvedAt"> · {{ formatDateTime(message.approvedAt) }}</template>.
                    Quedó bloqueado como solo lectura.
                  </template>
                </p>
                <p
                  v-if="!emergencyEdit && message.canEmergencyEdit"
                  class="mt-3 rounded-lg border border-warning/20 bg-warning-soft/50 px-2.5 py-2 text-[12.5px] text-ink-muted"
                >
                  Para corregirlo, autoriza una
                  <strong class="font-medium text-ink">edición de emergencia</strong> en la app
                  Firma (Acciones del aprobador). El botón aparecerá aquí automáticamente.
                </p>
                <p
                  v-if="!message.signature && !message.annulledAt"
                  class="mt-2 rounded-lg border border-warning/20 bg-warning-soft/50 px-2.5 py-2 text-[12px] text-ink-muted"
                >
                  <strong class="font-medium text-ink">Pendiente de firma en la app.</strong>
                  El aprobador debe completar el sellado desde la app móvil de firma para generar el certificado.
                </p>
                <div
                  v-if="message.signature"
                  class="mt-2 rounded-lg border border-success/20 bg-success-soft/50 px-2.5 py-2 text-[12px] text-ink"
                >
                  <p class="flex items-center gap-1.5 font-semibold text-success">
                    <ShieldCheck class="size-3.5" />
                    Firmado electrónicamente
                  </p>
                  <p class="mt-0.5 text-ink-muted">
                    {{ message.signature.signerName }} · {{ formatDateTime(message.signature.signedAt) }}
                  </p>
                  <p class="mt-0.5 break-all text-[11px] text-ink-subtle">
                    Serie {{ message.signature.serial }}
                  </p>
                </div>
                <p
                  v-if="canAnnul"
                  class="mt-3 rounded-lg border border-hairline bg-surface-hover px-2.5 py-2 text-[12.5px] text-ink-muted"
                >
                  Para anularlo, usa <strong class="font-medium text-ink">Anular con Token</strong>
                  en la app móvil de firma.
                </p>
                <button
                  v-if="auth.isAdmin && nextPending"
                  type="button"
                  class="btn btn-outline mt-3 w-full"
                  @click="openNextPending"
                >
                  Siguiente pendiente
                  <ChevronRight class="size-3.5" />
                </button>
              </template>
            </section>

            <!-- Ficha: primero en escritorio -->
            <section class="card p-4">
              <button
                type="button"
                class="flex w-full items-center justify-between gap-2 text-left"
                @click="detailsOpen = !detailsOpen"
              >
                <span class="text-[12px] font-semibold uppercase tracking-wide text-ink-subtle">Detalles</span>
                <ChevronDown
                  :class="['size-3.5 text-ink-subtle transition-transform', detailsOpen ? 'rotate-180' : '']"
                />
              </button>

              <dl
                v-if="detailsOpen"
                class="mt-2.5 grid grid-cols-[auto_minmax(0,1fr)] items-start gap-x-3 gap-y-1.5 text-[12px]"
              >
                <dt class="text-ink-subtle">Asunto del envío</dt>
                <dd class="min-w-0 font-medium text-ink">{{ message.subject }}</dd>

                <dt class="text-ink-subtle">Documento</dt>
                <dd class="min-w-0 font-medium text-ink">{{ message.document.title }}</dd>

                <template v-if="message.pendingApprover">
                  <dt class="text-ink-subtle">Responsable</dt>
                  <dd class="min-w-0 font-medium text-ink">{{ message.pendingApprover.name }}</dd>
                </template>
                <template v-else-if="message.status === 'pending_approval'">
                  <dt class="text-ink-subtle">Responsable</dt>
                  <dd class="min-w-0 text-ink-muted">Heredado (sin asignar)</dd>
                </template>

                <template v-if="message.document.docNumber">
                  <dt class="text-ink-subtle">Número</dt>
                  <dd class="min-w-0 font-medium text-ink">{{ message.document.docNumber }}</dd>
                </template>
                <template v-else-if="message.document.numberingPreview">
                  <dt class="text-ink-subtle">Número</dt>
                  <dd class="min-w-0">
                    <span
                      class="chip"
                      title="Se asigna al aprobar y enviar. Puede cambiar si otro documento de esta plantilla se aprueba antes."
                    >
                      Se asignará {{ message.document.numberingPreview.number }}
                    </span>
                  </dd>
                </template>

                <template v-if="locked">
                  <dt class="text-ink-subtle">Exportación</dt>
                  <dd class="min-w-0 font-medium text-ink">
                    Solo administrador, con desbloqueo por QR
                  </dd>
                </template>

                <dt class="col-span-2 mt-1 text-ink-subtle">Destinatarios</dt>
                <dd class="col-span-2 mt-0 space-y-1.5">
                  <div v-for="recipient in message.recipients" :key="recipient.userId" class="flex items-center gap-2">
                    <UserAvatar :name="recipient.name" size="xs" />
                    <span class="min-w-0 flex-1 truncate text-ink">{{ recipient.name }}</span>
                    <span v-if="recipient.readAt" class="text-[12px] text-success">Leído</span>
                    <span v-else-if="message.status === 'sent'" class="text-[12px] text-ink-subtle">Sin leer</span>
                  </div>
                </dd>
              </dl>

              <ExportAccessPanel
                ref="exportPanel"
                :document-id="message.document.id"
                :access="exportAccess"
                @access-change="message.exportAccess = $event"
              >
                <template #formats>
                  <BaseDropdown class="w-full" align="right" width="w-full">
                    <template #trigger>
                      <button type="button" class="btn btn-ghost btn-sm w-full text-ink-muted">
                        <span class="flex w-full items-center justify-between">
                          <span class="flex items-center gap-2">
                            <Download class="size-3.5" />
                            Exportar
                          </span>
                          <ChevronDown class="size-3" />
                        </span>
                      </button>
                    </template>
                    <template #content>
                      <button type="button" class="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[13px] text-ink-muted hover:bg-surface-hover hover:text-ink" @click="exportDocument('pdf')">
                        <FileText class="size-4" />
                        PDF
                      </button>
                      <button type="button" class="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[13px] text-ink-muted hover:bg-surface-hover hover:text-ink" @click="exportDocument('docx')">
                        <FileText class="size-4" />
                        Word (.docx)
                      </button>
                      <button type="button" class="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[13px] text-ink-muted hover:bg-surface-hover hover:text-ink" @click="exportDocument('html')">
                        <FileCode2 class="size-4" />
                        HTML
                      </button>
                    </template>
                  </BaseDropdown>
                </template>
              </ExportAccessPanel>
            </section>
          </aside>
        </section>
      </template>
    </div>

    <!-- Vista final a pantalla completa -->
    <Teleport to="body">
      <div
        v-if="viewerExpanded && message"
        class="fixed inset-0 z-[125] flex flex-col bg-[#0b1220]/70 p-2 sm:p-4"
        @mousedown.self="viewerExpanded = false"
      >
        <div class="card flex min-h-0 flex-1 flex-col overflow-hidden">
          <div class="flex flex-wrap items-center gap-2 border-b border-hairline px-4 py-2.5">
            <FileText class="size-4 shrink-0 text-accent" />
            <div class="min-w-0">
              <p class="truncate text-[13px] font-semibold text-ink">{{ message.document.title }}</p>
              <p class="text-meta truncate">
                {{ message.subject }}
              </p>
            </div>
            <button
              type="button"
              class="btn btn-ghost btn-sm ml-auto"
              @click="viewerExpanded = false"
            >
              <X class="size-4" />
              Cerrar
            </button>
          </div>

          <div class="min-h-0 flex-1 overflow-hidden p-3">
            <DocumentViewer
              :document-id="message.document.id"
              :version="message.document.version"
              :updated-at="message.document.updatedAt"
              :design-updated-at="message.document.designUpdatedAt"
              :signature-serial="message.signature?.serial"
              :signature-signed-at="message.signature?.signedAt"
              :tokens="message.document.designTokens"
              :title="message.document.title"
              max-height-class="max-h-[calc(100vh_-_190px)]"
            />
          </div>

          <div class="flex flex-wrap items-center gap-2 border-t border-hairline bg-surface px-4 py-2.5">
            <span
              :class="[
                'mr-auto flex items-center gap-1.5 text-[13px]',
                versionChanged
                  ? editedByMe
                    ? 'font-medium text-success'
                    : 'font-medium text-warning'
                  : 'text-ink-subtle',
              ]"
            >
              <CheckCircle2 v-if="versionChanged && editedByMe" class="size-3.5 shrink-0" />
              <TriangleAlert v-else-if="versionChanged" class="size-3.5 shrink-0" />
              <template v-if="versionChanged">
                {{
                  editedByMe
                    ? 'Corrección guardada por ti. Revisa esta versión.'
                    : 'Cambios de otra persona. Revisa esta versión.'
                }}
              </template>
              <template v-else>
                {{ canApprove ? 'Documento pendiente de aprobación.' : 'Vista final del documento.' }}
              </template>
            </span>
            <button
              v-if="versionChanged && canApprove"
              type="button"
              class="btn btn-outline btn-sm"
              :disabled="restoringVersion"
              @click="restoreConfirmOpen = true"
            >
              <RotateCcw class="size-3.5" />
              Volver a la versión que se envió
            </button>
            <button
              v-if="emergencyEdit && !emergencyExpired"
              type="button"
              class="btn btn-primary btn-sm"
              @click="openDocument"
            >
              <Pencil class="size-4" />
              Editar de emergencia
            </button>
            <button type="button" class="btn btn-outline btn-sm" @click="viewerExpanded = false">
              Cerrar
            </button>
          </div>
        </div>
      </div>
    </Teleport>

    <BaseModal
      :open="restoreConfirmOpen"
      title="Volver a la versión que se envió"
      description="Se descartarán las correcciones y volverá el contenido del envío original."
      size="sm"
      @close="restoreConfirmOpen = false"
    >
      <p class="text-[13px] leading-relaxed text-ink-muted">
        El documento volverá a ser el que envió
        <strong class="font-medium text-ink">{{ message?.senderName ?? 'el remitente' }}</strong>.
        Tendrás que revisarlo y firmarlo de nuevo.
      </p>
      <template #footer>
        <button type="button" class="btn btn-outline" @click="restoreConfirmOpen = false">
          Cancelar
        </button>
        <button
          type="button"
          class="btn btn-primary"
          :disabled="restoringVersion"
          @click="restoreSentVersion"
        >
          {{ restoringVersion ? 'Restaurando…' : 'Volver a la versión enviada' }}
        </button>
      </template>
    </BaseModal>

    <BaseModal
      :open="reassignOpen"
      title="Reasignar responsable de firma"
      description="El pendiente solo será visible y firmable por la persona que elijas."
      size="md"
      @close="closeReassign"
    >
      <p v-if="reassignLoading" class="flex items-center gap-2 text-[13px] text-ink-muted">
        <Loader2 class="size-4 animate-spin" />
        Cargando responsables…
      </p>
      <p
        v-else-if="reassignError && !reassignOptions"
        class="rounded-lg border border-danger/20 bg-danger-soft/50 px-3 py-2 text-[12.5px] text-danger"
      >
        {{ reassignError }}
      </p>
      <template v-else-if="reassignOptions">
        <p v-if="message?.pendingApprover" class="text-[12.5px] text-ink-muted">
          Responsable actual:
          <strong class="font-medium text-ink">{{ message.pendingApprover.name }}</strong>
        </p>
        <p v-else class="text-[12.5px] text-ink-muted">
          Este pendiente heredado no tiene responsable asignado.
        </p>

        <p
          v-if="reassignChoices.length === 0"
          class="mt-2 rounded-lg border border-warning/25 bg-warning-soft/60 px-3 py-2 text-[12.5px] leading-snug text-warning"
        >
          No hay otro firmante disponible para la oficina del remitente ni respaldos globales.
          Un administrador debe designarlos en <strong class="font-semibold">Oficinas</strong>.
        </p>
        <template v-else>
          <div class="mt-2 max-h-64 space-y-1 overflow-y-auto pr-1">
            <label
              v-for="option in reassignChoices"
              :key="option.id"
              :class="[
                'flex cursor-pointer items-center gap-2 rounded-lg border px-2.5 py-2 transition-colors',
                reassignApproverId === option.id
                  ? 'border-accent/40 bg-accent-soft/50'
                  : 'border-hairline hover:bg-surface-hover',
              ]"
            >
              <input
                v-model="reassignApproverId"
                type="radio"
                name="reassign-approver"
                class="sr-only"
                :value="option.id"
              />
              <UserAvatar :name="option.name" :src="option.avatarUrl" size="xs" />
              <span class="min-w-0 flex-1">
                <span class="block truncate text-[13px] font-medium text-ink">{{ option.name }}</span>
                <span class="block truncate text-[12px] text-ink-muted">
                  {{
                    option.kind === 'backup'
                      ? 'Respaldo global'
                      : option.officeName
                        ? `Oficina ${option.officeName}`
                        : 'Firmante de oficina'
                  }}
                </span>
              </span>
              <CheckCircle2 v-if="reassignApproverId === option.id" class="size-4 shrink-0 text-accent" />
            </label>
          </div>
          <label class="mt-3 block">
            <span class="label">Motivo (opcional)</span>
            <textarea
              v-model="reassignReason"
              rows="2"
              maxlength="500"
              class="field mt-1 w-full"
              placeholder="Ej.: el responsable está de vacaciones"
            />
          </label>
          <p v-if="reassignError" class="mt-2 text-[12.5px] text-danger">{{ reassignError }}</p>
        </template>
      </template>
      <template #footer>
        <button
          type="button"
          class="btn btn-outline"
          :disabled="reassignSaving"
          @click="closeReassign"
        >
          Cancelar
        </button>
        <button
          type="button"
          class="btn btn-primary"
          :disabled="!reassignApproverId || reassignSaving"
          @click="submitReassign"
        >
          {{ reassignSaving ? 'Reasignando…' : 'Reasignar' }}
        </button>
      </template>
    </BaseModal>
  </AppShell>
</template>

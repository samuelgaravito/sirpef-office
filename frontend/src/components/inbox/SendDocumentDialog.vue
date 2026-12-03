<script setup lang="ts">
import {
  FileText,
  Hash,
  Loader2,
  Search,
  Send,
  ShieldCheck,
  TriangleAlert,
  Users,
  X,
} from 'lucide-vue-next';
import { computed, nextTick, reactive, ref, watch } from 'vue';

import {
  NUMBERING_MESSAGES,
  type NumberingPreview,
  type UserMenuAssignment,
} from '@sirpefoffice/shared';

import { api } from '@/api/client';
import BaseModal from '@/components/ui/BaseModal.vue';
import UserAvatar from '@/components/ui/UserAvatar.vue';
import { useInboxBadge } from '@/composables/useInboxBadge';
import { useToast } from '@/composables/useToast';
import { errorMessage as explainError } from '@/lib/error-message';
import { useAuthStore } from '@/stores/auth';
import type {
  ApproverOption,
  OfficeMember,
  OfficeSummary,
  PaginatedResponse,
  SendPreview,
  UserCapabilities,
} from '@/types';

const props = withDefaults(
  defineProps<{
    open: boolean;
    documentId: string;
    documentTitle: string;
    expectedVersion: number;
    mode?: 'send' | 'approve';
    messageId?: string | null;
    /** Versión que tenía el documento cuando se envió a aprobación. */
    sentVersion?: number | null;
    initialSubject?: string;
    initialBody?: string;
    initialRecipientIds?: string[];
    /** Número ya asignado al documento, si lo tiene. */
    docNumber?: string | null;
    /** Número previsto mientras el documento es borrador. */
    numbering?: NumberingPreview | null;
  }>(),
  {
    mode: 'send',
    messageId: null,
    sentVersion: null,
    initialSubject: '',
    initialBody: '',
    initialRecipientIds: () => [],
    docNumber: null,
    numbering: null,
  },
);

const emit = defineEmits<{
  close: [];
  sent: [payload: { id: string; status: 'sent' | 'pending_approval' }];
}>();

const MEMBER_PAGE_SIZE = 100;

const auth = useAuthStore();
const toast = useToast();
const { refresh: refreshInbox } = useInboxBadge();

const offices = ref<OfficeSummary[]>([]);
const capabilities = ref<UserCapabilities | null>(null);
const approverData = ref<{
  office: OfficeSummary | null;
  signers: ApproverOption[];
  backups: ApproverOption[];
} | null>(null);
const loadingSetup = ref(false);
const setupError = ref('');

const adminUsers = ref<UserMenuAssignment[]>([]);
const loadingAdminUsers = ref(false);

interface OfficeMembersState {
  items: OfficeMember[];
  total: number;
  page: number;
  pageSize: number;
  loading: boolean;
}

const memberStates = reactive<Record<string, OfficeMembersState>>({});
const memberSeq = new Map<string, number>();

const search = ref('');
const searchInput = ref<HTMLInputElement | null>(null);
const selected = ref<string[]>([]);
const selectedOffices = ref<string[]>([]);
const approverId = ref<string | null>(null);
const bulkConfirmed = ref(false);

const subject = ref('');
const body = ref('');
const preview = ref<SendPreview | null>(null);
const previewLoading = ref(false);
const previewError = ref('');
let previewTimer: number | undefined;
let previewSeq = 0;
let searchTimer: number | undefined;
let memberErrorShown = false;

const submitting = ref(false);
const editing = ref(false);

const isApprove = computed(() => props.mode === 'approve');
const pendingNumber = computed(() =>
  props.docNumber ? null : (props.numbering?.number ?? null),
);
const versionChanged = computed(
  () =>
    isApprove.value &&
    props.sentVersion !== null &&
    props.sentVersion !== props.expectedVersion,
);
const title = computed(() => (isApprove.value ? 'Aprobar y enviar' : 'Revisar y enviar'));
const description = computed(() =>
  isApprove.value
    ? 'Confirma el envío y los destinatarios. Al aprobar, el documento quedará bloqueado como solo lectura.'
    : auth.isAdmin
      ? 'Se enviará a la bandeja de firma. El responsable asignado lo revisa y lo firma desde la app móvil.'
      : 'Tu envío se asigna a un responsable de firma. Cuando lo firme, se entregará a los destinatarios.',
);

function emptyState(): OfficeMembersState {
  return { items: [], total: 0, page: 1, pageSize: MEMBER_PAGE_SIZE, loading: false };
}

function stateFor(officeId: string): OfficeMembersState {
  const existing = memberStates[officeId];
  if (existing) return existing;
  const created = emptyState();
  memberStates[officeId] = created;
  return created;
}

function mergeMembers(current: OfficeMember[], incoming: OfficeMember[]): OfficeMember[] {
  const seen = new Set(current.map((member) => member.id));
  return [...current, ...incoming.filter((member) => !seen.has(member.id))];
}

async function loadMembers(
  officeId: string,
  options: { page?: number; q?: string; append?: boolean } = {},
): Promise<void> {
  const state = stateFor(officeId);
  const page = options.page ?? 1;
  const q = options.q ?? search.value.trim();
  const append = options.append ?? false;
  const seq = (memberSeq.get(officeId) ?? 0) + 1;
  memberSeq.set(officeId, seq);
  state.loading = true;
  try {
    const data = await api.get<PaginatedResponse<OfficeMember>>(
      `/offices/${officeId}/members`,
      {
        q: q || undefined,
        page,
        pageSize: MEMBER_PAGE_SIZE,
      },
    );
    if (memberSeq.get(officeId) !== seq) return;
    state.items = append ? mergeMembers(state.items, data.items) : data.items;
    state.total = data.total;
    state.page = data.page || page;
    state.pageSize = data.pageSize || MEMBER_PAGE_SIZE;
  } catch (error) {
    if (memberSeq.get(officeId) !== seq) return;
    state.items = [];
    state.total = 0;
    if (!memberErrorShown) {
      memberErrorShown = true;
      toast.failure(error, 'No se pudieron cargar los miembros de las oficinas');
    }
  } finally {
    if (memberSeq.get(officeId) === seq) state.loading = false;
  }
}

async function loadMore(officeId: string): Promise<void> {
  const state = stateFor(officeId);
  if (state.loading) return;
  await loadMembers(officeId, { page: state.page + 1, append: true });
}

/** Carga todas las páginas de una oficina, con un tope de seguridad. */
async function ensureAllMembers(officeId: string): Promise<void> {
  const state = stateFor(officeId);
  let guard = 0;
  while (state.items.length < state.total && guard < 30) {
    guard += 1;
    const before = state.items.length;
    await loadMembers(officeId, { page: state.page + 1, append: true });
    if (state.items.length === before) break;
  }
}

async function loadAdminUsers(): Promise<void> {
  if (!auth.isAdmin || loadingAdminUsers.value) return;
  loadingAdminUsers.value = true;
  try {
    const data = await api.get<{ items: UserMenuAssignment[] }>('/menus/users');
    adminUsers.value = data.items;
  } catch {
    // El grupo «Sin oficina» es una ayuda: si falla, no bloquea el envío.
    adminUsers.value = [];
  } finally {
    loadingAdminUsers.value = false;
  }
}

async function loadSetup(): Promise<void> {
  loadingSetup.value = true;
  setupError.value = '';
  try {
    const [officeData, capabilityData, approvers] = await Promise.all([
      api.get<{ items: OfficeSummary[] }>('/offices'),
      api.get<UserCapabilities>('/auth/capabilities'),
      api.get<{
        office: OfficeSummary | null;
        signers: ApproverOption[];
        backups: ApproverOption[];
      }>('/offices/approvers'),
    ]);

    offices.value = officeData.items.filter((office) => office.isActive);
    capabilities.value = capabilityData;
    approverData.value = approvers;
    pickDefaultApprover();

    await Promise.all(
      offices.value.map((office) =>
        loadMembers(office.id, { page: 1, q: search.value.trim() }),
      ),
    );
    void loadAdminUsers();
  } catch (error) {
    setupError.value = explainError(error, 'No se pudieron cargar las oficinas');
  } finally {
    loadingSetup.value = false;
    schedulePreview(0);
  }
}

function isSelf(memberId: string): boolean {
  return memberId === auth.user?.id;
}

const officeGroups = computed(() =>
  offices.value.map((office) => {
    const state = memberStates[office.id];
    return {
      office,
      members: state?.items ?? [],
      total: state?.total ?? office.memberCount,
      loaded: state?.items.length ?? 0,
      loading: state?.loading ?? false,
    };
  }),
);

const visibleOfficeGroups = computed(() => {
  const term = search.value.trim().toLowerCase();
  if (!term) return officeGroups.value;
  return officeGroups.value.filter((group) => {
    if (group.office.name.toLowerCase().includes(term)) return true;
    return group.members.some((member) =>
      `${member.name} ${member.email ?? ''}`.toLowerCase().includes(term),
    );
  });
});

const unassignedAll = computed<OfficeMember[]>(() => {
  if (!auth.isAdmin) return [];
  return adminUsers.value
    .filter((user) => user.isActive && !user.officeId && !isSelf(user.id))
    .map((user) => ({
      id: user.id,
      name: user.name,
      email: user.email,
      avatarUrl: user.avatarUrl,
      isSigner: false,
      isBackupSigner: false,
      canSign: false,
    }));
});

const unassignedMembers = computed(() => {
  const term = search.value.trim().toLowerCase();
  if (!term) return unassignedAll.value;
  return unassignedAll.value.filter((member) =>
    `${member.name} ${member.email ?? ''}`.toLowerCase().includes(term),
  );
});

const memberIndex = computed(() => {
  const index = new Map<string, OfficeMember>();
  for (const state of Object.values(memberStates)) {
    for (const member of state.items) index.set(member.id, member);
  }
  for (const member of unassignedAll.value) index.set(member.id, member);
  return index;
});

const selectedUsers = computed(() =>
  selected.value
    .map((id) => memberIndex.value.get(id))
    .filter((member): member is OfficeMember => Boolean(member)),
);

const visibleSelectedUsers = computed(() => selectedUsers.value.slice(0, 6));
const hiddenSelectedCount = computed(() =>
  Math.max(0, selectedUsers.value.length - visibleSelectedUsers.value.length),
);

const selectedOfficeObjects = computed(() =>
  selectedOffices.value
    .map((id) => offices.value.find((office) => office.id === id))
    .filter((office): office is OfficeSummary => Boolean(office)),
);

const recipientNames = computed(() => {
  const parts: string[] = [];
  for (const office of selectedOfficeObjects.value) parts.push(office.name);
  for (const user of selectedUsers.value) parts.push(user.name);
  return parts.join(', ');
});

const selectionSummary = computed(() => {
  const bits: string[] = [];
  if (selectedOfficeObjects.value.length > 0) {
    bits.push(
      `${selectedOfficeObjects.value.length} oficina${selectedOfficeObjects.value.length === 1 ? '' : 's'}`,
    );
  }
  if (selected.value.length > 0) {
    bits.push(`${selected.value.length} persona${selected.value.length === 1 ? '' : 's'}`);
  }
  return bits.join(' · ') || 'Sin destinatarios';
});

const totalSelected = computed(() => selected.value.length + selectedOffices.value.length);
const serverCount = computed(() => preview.value?.recipientCount ?? null);

const approverChoices = computed<ApproverOption[]>(() => {
  const data = approverData.value;
  if (!data) return [];
  if (data.signers.length > 0) {
    const usable = data.signers.some((signer) => !approverDisabledReason(signer));
    if (usable || data.backups.length === 0) return data.signers;
  }
  return data.backups;
});

const usingBackupFallback = computed(
  () =>
    Boolean(approverData.value?.signers.length) &&
    approverChoices.value.length > 0 &&
    approverChoices.value.every((option) => option.kind === 'backup'),
);

const selectedApprover = computed(
  () => approverChoices.value.find((option) => option.id === approverId.value) ?? null,
);

const hasUsableApprover = computed(() =>
  approverChoices.value.some((option) => !approverDisabledReason(option)),
);

function approverDisabledReason(option: ApproverOption): string {
  if (option.id === auth.user?.id) {
    return 'No puedes asignarte la firma a ti mismo.';
  }
  if (!option.canSign) {
    return option.reason || 'No puede firmar en este momento.';
  }
  return '';
}

function pickDefaultApprover(): void {
  if (isApprove.value) return;
  const option = approverChoices.value.find((item) => !approverDisabledReason(item));
  approverId.value = option?.id ?? null;
}

function schedulePreview(delay = 320): void {
  window.clearTimeout(previewTimer);
  if (!props.open) return;
  previewTimer = window.setTimeout(() => void runPreview(), delay);
}

async function runPreview(): Promise<void> {
  if (!props.open) return;
  if (selected.value.length === 0 && selectedOffices.value.length === 0) {
    preview.value = null;
    previewError.value = '';
    previewLoading.value = false;
    return;
  }
  const seq = ++previewSeq;
  previewLoading.value = true;
  previewError.value = '';
  try {
    const data = await api.post<SendPreview>('/inbox/preview', {
      documentId: props.documentId,
      recipientIds: selected.value,
      officeIds: selectedOffices.value,
    });
    if (seq !== previewSeq) return;
    preview.value = data;
  } catch (error) {
    if (seq !== previewSeq) return;
    preview.value = null;
    previewError.value = explainError(error, 'No se pudo calcular el envío');
  } finally {
    if (seq === previewSeq) previewLoading.value = false;
  }
}

function toggleMember(member: OfficeMember): void {
  if (isSelf(member.id)) return;
  if (selectedOffices.value.some((id) => officeContainsMember(id, member.id))) return;
  selected.value = selected.value.includes(member.id)
    ? selected.value.filter((id) => id !== member.id)
    : [...selected.value, member.id];
}

function officeContainsMember(officeId: string, memberId: string): boolean {
  const state = memberStates[officeId];
  return Boolean(state?.items.some((member) => member.id === memberId));
}

function isOfficeSelected(officeId: string): boolean {
  return selectedOffices.value.includes(officeId);
}

async function toggleOffice(officeId: string): Promise<void> {
  if (isOfficeSelected(officeId)) {
    selectedOffices.value = selectedOffices.value.filter((id) => id !== officeId);
    return;
  }
  selectedOffices.value = [...selectedOffices.value, officeId];
  // La oficina completa sustituye a las selecciones individuales de esa oficina.
  selected.value = selected.value.filter((id) => !officeContainsMember(officeId, id));
  await ensureAllMembers(officeId);
}

function removeSelectedUser(memberId: string): void {
  selected.value = selected.value.filter((id) => id !== memberId);
}

function clearSelection(): void {
  selected.value = [];
  selectedOffices.value = [];
  bulkConfirmed.value = false;
}

const showBulkConfirmation = computed(
  () =>
    Boolean(
      preview.value &&
        !preview.value.overLimit &&
        preview.value.recipientCount > 50,
    ),
);

const canSubmit = computed(
  () =>
    !submitting.value &&
    Boolean(subject.value.trim()) &&
    totalSelected.value > 0 &&
    Boolean(preview.value) &&
    !previewLoading.value &&
    !previewError.value &&
    !preview.value?.overLimit &&
    (preview.value?.recipientCount ?? 0) > 0 &&
    (!showBulkConfirmation.value || bulkConfirmed.value) &&
    (isApprove.value ? Boolean(props.messageId) : Boolean(approverId.value)),
);

watch(
  () => props.open,
  async (open) => {
    if (!open) return;
    subject.value = props.initialSubject || props.documentTitle;
    body.value = props.initialBody;
    selected.value = [...props.initialRecipientIds];
    selectedOffices.value = [];
    approverId.value = null;
    search.value = '';
    editing.value = false;
    bulkConfirmed.value = false;
    preview.value = null;
    previewError.value = '';
    previewSeq += 1;
    memberErrorShown = false;
    offices.value = [];
    approverData.value = null;
    capabilities.value = null;
    setupError.value = '';
    for (const id of Object.keys(memberStates)) delete memberStates[id];
    memberSeq.clear();
    void loadSetup();
    await nextTick();
    searchInput.value?.focus();
  },
);

watch([selected, selectedOffices], () => {
  bulkConfirmed.value = false;
  schedulePreview();
});

watch(search, () => {
  window.clearTimeout(searchTimer);
  if (!props.open) return;
  searchTimer = window.setTimeout(() => {
    const term = search.value.trim();
    void Promise.all(offices.value.map((office) => loadMembers(office.id, { page: 1, q: term })));
  }, 280);
});

async function submit(): Promise<void> {
  if (!canSubmit.value) return;
  submitting.value = true;
  try {
    const payload = {
      subject: subject.value.trim(),
      body: body.value.trim(),
      recipientIds: selected.value,
      officeIds: selectedOffices.value,
      expectedVersion: props.expectedVersion,
    };

    if (isApprove.value && props.messageId) {
      const response = await api.post<{
        ok: boolean;
        id: string;
        status: string;
        docNumber: string | null;
        recipientCount?: number;
      }>(`/inbox/${props.messageId}/approve`, payload);

      const count = response.recipientCount ?? preview.value?.recipientCount ?? 0;
      const assigned = response.docNumber;
      const previous = pendingNumber.value;
      let message: string;
      if (assigned && previous && assigned !== previous) {
        message = NUMBERING_MESSAGES.changedFrom(assigned, previous);
      } else if (assigned) {
        message = NUMBERING_MESSAGES.approvedAs(assigned);
      } else {
        message = 'Documento aprobado y enviado';
      }
      message += ` · ${count} destinatario${count === 1 ? '' : 's'}.`;
      toast.success(message);

      await refreshInbox();
      emit('sent', { id: props.messageId, status: 'sent' });
    } else {
      const response = await api.post<{
        id: string;
        status: 'sent' | 'pending_approval';
        docNumber: string | null;
        recipientCount?: number;
      }>('/inbox', {
        ...payload,
        documentId: props.documentId,
        approverId: approverId.value,
      });

      const count = response.recipientCount ?? preview.value?.recipientCount ?? 0;
      const approverName = selectedApprover.value?.name;
      if (response.status === 'pending_approval') {
        toast.success(
          `Enviado a ${approverName ?? 'la bandeja de firma'} · ${count} destinatario${count === 1 ? '' : 's'}.`,
        );
      } else if (response.docNumber) {
        toast.success(
          `${NUMBERING_MESSAGES.approvedAs(response.docNumber)} · ${count} destinatario${count === 1 ? '' : 's'}.`,
        );
      } else {
        toast.success(`Documento enviado a ${count} destinatario${count === 1 ? '' : 's'}.`);
      }
      await refreshInbox();
      emit('sent', { id: response.id, status: response.status });
    }
  } catch (error) {
    toast.failure(error, 'No se pudo enviar el documento');
  } finally {
    submitting.value = false;
  }
}
</script>

<template>
  <BaseModal :open="open" :title="title" :description="description" size="lg" @close="emit('close')">
    <div class="space-y-4">
      <!-- Documento adjunto -->
      <div class="flex items-center gap-2.5 rounded-xl border border-hairline bg-surface-muted/60 px-3 py-2.5">
        <span class="grid size-9 shrink-0 place-items-center rounded-lg bg-accent-soft text-accent">
          <FileText class="size-4" />
        </span>
        <div class="min-w-0 flex-1">
          <p class="text-[12px] font-semibold uppercase tracking-wide text-ink-subtle">Documento adjunto</p>
          <p class="truncate text-[13px] font-medium text-ink">{{ documentTitle }}</p>
          <p class="text-meta mt-0.5">Versión a sellar: v{{ expectedVersion }}</p>
        </div>
      </div>

      <!-- Número que tendrá el documento al oficializarse -->
      <div
        v-if="pendingNumber"
        class="flex items-start gap-2.5 rounded-xl border border-dashed border-accent/40 bg-accent-soft/40 px-3 py-2.5"
      >
        <Hash class="mt-0.5 size-4 shrink-0 text-accent" />
        <div class="min-w-0">
          <p class="text-description leading-snug text-ink">
            Al aprobarse, este documento quedará numerado como
            <strong class="font-semibold text-accent">{{ pendingNumber }}</strong>.
          </p>
          <p class="text-meta mt-0.5">{{ NUMBERING_MESSAGES.pendingWarning }}</p>
        </div>
      </div>
      <div
        v-else-if="docNumber"
        class="flex items-center gap-2.5 rounded-xl border border-hairline bg-surface-muted/60 px-3 py-2.5"
      >
        <Hash class="size-4 shrink-0 text-accent" />
        <p class="text-[12.5px] text-ink">
          Número del documento:
          <strong class="font-semibold">{{ docNumber }}</strong>
        </p>
      </div>

      <div
        v-if="versionChanged"
        class="flex items-start gap-2 rounded-xl border border-danger/25 bg-danger-soft/60 px-3 py-2.5 text-[13px] leading-snug text-danger"
      >
        <TriangleAlert class="mt-0.5 size-4 shrink-0" />
        <span>
          El documento cambió desde el envío: se envió la v{{ sentVersion }} y ahora está en la
          v{{ expectedVersion }}. Revisa el contenido en el mensaje antes de aprobar.
        </span>
      </div>

      <!-- Resumen para el responsable de firma: primero lo esencial -->
      <div v-if="isApprove && !editing" class="rounded-xl border border-hairline bg-surface-muted/50 px-3.5 py-3">
        <div class="flex items-center justify-between gap-2">
          <p class="text-[12px] font-semibold uppercase tracking-wide text-ink-subtle">Resumen del envío</p>
          <button
            type="button"
            class="text-[13px] font-medium text-accent hover:underline"
            @click="editing = true"
          >
            Ajustar antes de enviar
          </button>
        </div>
        <dl class="mt-2.5 space-y-2 text-[13.5px]">
          <div class="flex gap-2">
            <dt class="w-[86px] shrink-0 text-ink-subtle">Destinatarios</dt>
            <dd :class="['min-w-0 flex-1', recipientNames ? 'text-ink' : 'font-medium text-danger']">
              {{ recipientNames || 'Sin destinatarios' }}
            </dd>
          </div>
          <div class="flex gap-2">
            <dt class="w-[86px] shrink-0 text-ink-subtle">Asunto</dt>
            <dd class="min-w-0 flex-1 font-medium text-ink">{{ subject || '—' }}</dd>
          </div>
          <div v-if="body.trim()" class="flex gap-2">
            <dt class="w-[86px] shrink-0 text-ink-subtle">Mensaje</dt>
            <dd class="line-clamp-3 min-w-0 flex-1 whitespace-pre-wrap text-ink-muted">{{ body }}</dd>
          </div>
        </dl>
      </div>

      <div v-if="isApprove && editing" class="flex justify-end">
        <button
          type="button"
          class="text-[13px] font-medium text-accent hover:underline"
          @click="editing = false"
        >
          Volver al resumen
        </button>
      </div>

      <!-- Destinatarios -->
      <div v-if="!isApprove || editing">
        <div class="mb-1.5 flex flex-wrap items-center justify-between gap-2">
          <label class="label mb-0" for="send-recipient-search">Destinatarios</label>
          <span class="text-[12.5px] text-ink-subtle">{{ selectionSummary }}</span>
        </div>

        <div class="rounded-xl border border-hairline bg-surface-muted/40 px-3 py-2.5">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <p class="text-[12px] font-semibold uppercase tracking-wide text-ink-subtle">Selección</p>
            <button
              v-if="totalSelected > 0"
              type="button"
              class="text-[12.5px] font-medium text-accent hover:underline"
              @click="clearSelection"
            >
              Limpiar
            </button>
          </div>

          <p class="mt-1 text-[13px] font-medium text-ink" aria-live="polite" role="status">
            <template v-if="previewLoading">Calculando destinatarios…</template>
            <template v-else-if="preview">
              {{ preview.recipientCount }} destinatario{{ preview.recipientCount === 1 ? '' : 's' }}
            </template>
            <template v-else-if="previewError">{{ previewError }}</template>
            <template v-else>Sin destinatarios seleccionados</template>
          </p>

          <p v-if="preview" class="mt-0.5 text-[11.5px] text-ink-subtle">
            <template v-if="preview.excluded.sender">Se excluye al remitente. </template>
            <template v-if="preview.excluded.inactive > 0">
              {{ preview.excluded.inactive }} inactivo{{ preview.excluded.inactive === 1 ? '' : 's' }} excluido{{ preview.excluded.inactive === 1 ? '' : 's' }}.
            </template>
            <template v-if="preview.excluded.duplicates > 0">
              {{ preview.excluded.duplicates }} duplicado{{ preview.excluded.duplicates === 1 ? '' : 's' }}.
            </template>
          </p>

          <div v-if="selectedOfficeObjects.length > 0" class="mt-2 flex flex-wrap gap-1.5">
            <span
              v-for="office in selectedOfficeObjects"
              :key="office.id"
              class="inline-flex items-center gap-1 rounded-full bg-accent-soft py-1 pl-2 pr-1 text-[12px] font-medium text-accent"
            >
              {{ office.name }}
              <button
                type="button"
                class="grid size-4 place-items-center rounded-full hover:bg-accent/15"
                :aria-label="`Quitar la oficina ${office.name}`"
                @click="toggleOffice(office.id)"
              >
                <X class="size-3" />
              </button>
            </span>
          </div>

          <div v-if="visibleSelectedUsers.length > 0" class="mt-2 flex flex-wrap gap-1.5">
            <span
              v-for="member in visibleSelectedUsers"
              :key="member.id"
              class="inline-flex items-center gap-1 rounded-full bg-surface py-1 pl-1 pr-1 text-[12px] font-medium text-ink-muted ring-1 ring-hairline"
            >
              <UserAvatar :name="member.name" :src="member.avatarUrl" size="xs" />
              {{ member.name }}
              <button
                type="button"
                class="grid size-4 place-items-center rounded-full hover:bg-surface-hover"
                :aria-label="`Quitar a ${member.name}`"
                @click="removeSelectedUser(member.id)"
              >
                <X class="size-3" />
              </button>
            </span>
            <span v-if="hiddenSelectedCount > 0" class="self-center text-[12px] text-ink-subtle">
              +{{ hiddenSelectedCount }} más
            </span>
          </div>
        </div>

        <div class="relative mt-2">
          <Search class="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-ink-subtle" />
          <input
            id="send-recipient-search"
            ref="searchInput"
            v-model="search"
            class="field pl-9"
            type="search"
            placeholder="Buscar por persona, correo u oficina…"
            autocomplete="off"
          />
        </div>

        <div v-if="loadingSetup && offices.length === 0" class="mt-2 grid place-items-center rounded-xl border border-hairline py-8">
          <Loader2 class="size-5 animate-spin text-ink-subtle" />
        </div>
        <p
          v-else-if="setupError"
          class="mt-2 rounded-xl border border-danger/20 bg-danger-soft/50 px-3 py-2.5 text-[13px] text-danger"
        >
          {{ setupError }}
        </p>

        <div v-else class="mt-2 max-h-64 space-y-2 overflow-y-auto pr-1">
          <fieldset
            v-for="group in visibleOfficeGroups"
            :key="group.office.id"
            class="rounded-xl border border-hairline"
          >
            <legend class="flex w-full flex-wrap items-center gap-2 px-3 py-2">
              <input
                type="checkbox"
                class="size-4 accent-[var(--color-accent)]"
                :checked="isOfficeSelected(group.office.id)"
                :aria-label="`Seleccionar toda la oficina ${group.office.name}`"
                @change="toggleOffice(group.office.id)"
              />
              <span class="text-[13.5px] font-semibold text-ink">{{ group.office.name }}</span>
              <span class="chip">{{ group.office.memberCount }} miembro{{ group.office.memberCount === 1 ? '' : 's' }}</span>
              <span v-if="isOfficeSelected(group.office.id)" class="chip !bg-accent-soft !text-accent">
                Toda la oficina
              </span>
            </legend>

            <div class="px-3 pb-2">
              <p v-if="isOfficeSelected(group.office.id)" class="mb-2 rounded-md bg-accent-soft/60 px-2 py-1.5 text-[12px] text-ink-muted">
                Todos los miembros activos de la oficina recibirán el documento. El servidor excluye
                al remitente y a las personas inactivas.
              </p>

              <div v-if="group.loading && group.loaded === 0" class="grid place-items-center py-4">
                <Loader2 class="size-4 animate-spin text-ink-subtle" />
              </div>
              <p v-else-if="group.loaded === 0" class="py-2 text-[12.5px] text-ink-muted">
                {{ search.trim() ? 'Sin coincidencias en esta oficina.' : 'Esta oficina no tiene miembros activos.' }}
              </p>
              <div v-else class="max-h-40 overflow-y-auto rounded-lg border border-hairline">
                <label
                  v-for="member in group.members"
                  :key="member.id"
                  :class="[
                    'flex cursor-pointer items-center gap-2 border-b border-hairline px-2.5 py-1.5 last:border-b-0 hover:bg-surface-hover',
                    isSelf(member.id) ? 'cursor-not-allowed opacity-60' : '',
                  ]"
                >
                  <input
                    type="checkbox"
                    class="size-4 accent-[var(--color-accent)]"
                    :checked="selected.includes(member.id)"
                    :disabled="isOfficeSelected(group.office.id) || isSelf(member.id)"
                    @change="toggleMember(member)"
                  />
                  <UserAvatar :name="member.name" :src="member.avatarUrl" size="xs" />
                  <span class="min-w-0 flex-1">
                    <span class="block truncate text-[12.5px] font-medium text-ink">
                      {{ member.name }}
                      <span v-if="isSelf(member.id)" class="font-normal text-ink-subtle">(tú)</span>
                    </span>
                    <span v-if="member.email" class="block truncate text-[11px] text-ink-subtle">{{ member.email }}</span>
                  </span>
                  <span v-if="member.isSigner" class="chip !bg-accent-soft !text-accent">Firma</span>
                </label>
              </div>

              <button
                v-if="group.loaded < group.total"
                type="button"
                class="mt-1.5 text-[12px] font-medium text-accent hover:underline"
                @click="loadMore(group.office.id)"
              >
                Cargar más ({{ group.loaded }} de {{ group.total }})
              </button>
            </div>
          </fieldset>

          <fieldset
            v-if="unassignedAll.length > 0"
            class="rounded-xl border border-hairline"
          >
            <legend class="flex w-full flex-wrap items-center gap-2 px-3 py-2">
              <span class="text-[13.5px] font-semibold text-ink">Sin oficina</span>
              <span class="chip">{{ unassignedAll.length }} persona{{ unassignedAll.length === 1 ? '' : 's' }}</span>
            </legend>
            <div class="px-3 pb-2">
              <p v-if="unassignedMembers.length === 0" class="py-2 text-[12.5px] text-ink-muted">
                Sin coincidencias.
              </p>
              <div v-else class="max-h-40 overflow-y-auto rounded-lg border border-hairline">
                <label
                  v-for="member in unassignedMembers"
                  :key="member.id"
                  class="flex cursor-pointer items-center gap-2 border-b border-hairline px-2.5 py-1.5 last:border-b-0 hover:bg-surface-hover"
                >
                  <input
                    type="checkbox"
                    class="size-4 accent-[var(--color-accent)]"
                    :checked="selected.includes(member.id)"
                    @change="toggleMember(member)"
                  />
                  <UserAvatar :name="member.name" :src="member.avatarUrl" size="xs" />
                  <span class="min-w-0 flex-1">
                    <span class="block truncate text-[12.5px] font-medium text-ink">{{ member.name }}</span>
                    <span v-if="member.email" class="block truncate text-[11px] text-ink-subtle">{{ member.email }}</span>
                  </span>
                </label>
              </div>
            </div>
          </fieldset>

          <p
            v-if="visibleOfficeGroups.length === 0 && unassignedMembers.length === 0"
            class="rounded-xl border border-hairline px-3 py-6 text-center text-[13px] text-ink-muted"
          >
            No hay personas que coincidan con la búsqueda.
          </p>
        </div>

        <p class="mt-1.5 flex items-center gap-1 text-[12.5px] text-ink-subtle">
          <Users class="size-3" />
          Los destinatarios podrán leerlo, pero no editarlo.
        </p>
      </div>

      <!-- Responsable de firma -->
      <fieldset v-if="!isApprove" class="rounded-xl border border-hairline bg-surface-muted/40 px-3 py-3">
        <legend class="px-1 text-[12px] font-semibold uppercase tracking-wide text-ink-subtle">
          Responsable de firma
        </legend>
        <p class="text-description leading-snug">
          <template v-if="capabilities?.office">
            Oficina del remitente: <strong class="font-medium text-ink">{{ capabilities.office.name }}</strong>.
          </template>
          Recibirá la solicitud y la firmará desde la app móvil.
        </p>

        <div v-if="loadingSetup" class="mt-2 flex items-center gap-2 text-[12.5px] text-ink-muted">
          <Loader2 class="size-4 animate-spin" />
          Cargando responsables…
        </div>

        <p
          v-else-if="approverChoices.length === 0"
          class="mt-2 rounded-lg border border-warning/25 bg-warning-soft/60 px-2.5 py-2 text-[12.5px] leading-snug text-warning"
        >
          No hay un responsable de firma disponible para tu oficina ni respaldos globales.
          Un administrador debe designarlos en <strong class="font-semibold">Oficinas</strong>.
        </p>

        <div v-else class="mt-2 space-y-1">
          <p
            v-if="usingBackupFallback"
            class="mb-1 rounded-lg bg-warning-soft/60 px-2.5 py-1.5 text-[12px] leading-snug text-warning"
          >
            Ningún firmante de la oficina puede firmar ahora. Se muestran los respaldos globales.
          </p>
          <label
            v-for="option in approverChoices"
            :key="option.id"
            :class="[
              'flex items-start gap-2 rounded-lg border px-2.5 py-2',
              approverDisabledReason(option)
                ? 'cursor-not-allowed border-hairline opacity-70'
                : 'cursor-pointer border-hairline hover:bg-surface-hover',
              approverId === option.id ? '!border-accent/40 !bg-accent-soft/50' : '',
            ]"
          >
            <input
              v-model="approverId"
              type="radio"
              name="send-approver"
              class="mt-0.5 size-4 accent-[var(--color-accent)]"
              :value="option.id"
              :disabled="Boolean(approverDisabledReason(option))"
            />
            <UserAvatar :name="option.name" :src="option.avatarUrl" size="sm" />
            <span class="min-w-0 flex-1">
              <span class="flex flex-wrap items-center gap-1.5">
                <span class="truncate text-[13px] font-medium text-ink">{{ option.name }}</span>
                <span v-if="option.kind === 'backup'" class="chip">Respaldo global</span>
                <span v-else class="chip !bg-accent-soft !text-accent">
                  <ShieldCheck class="size-3" />
                  Firmante
                </span>
              </span>
              <span class="block truncate text-[11.5px] text-ink-subtle">
                {{ option.officeName ?? 'Sin oficina' }}
              </span>
              <span
                v-if="approverDisabledReason(option)"
                class="mt-0.5 block text-[11.5px] font-medium text-danger"
              >
                {{ approverDisabledReason(option) }}
              </span>
            </span>
          </label>

          <p
            v-if="!hasUsableApprover"
            class="rounded-lg border border-warning/25 bg-warning-soft/60 px-2.5 py-2 text-[12px] leading-snug text-warning"
          >
            Todos los responsables disponibles están bloqueados. No se puede enviar hasta que un
            administrador habilite a alguien.
          </p>
        </div>
      </fieldset>

      <!-- Conteo y confirmación -->
      <div
        v-if="showBulkConfirmation"
        class="rounded-xl border border-warning/30 bg-warning-soft/50 px-3 py-2.5"
      >
        <p class="text-[12.5px] leading-snug text-warning">
          Este envío llegará a <strong class="font-semibold">{{ serverCount }}</strong> personas,
          más de 50. Revisa la selección antes de continuar.
        </p>
        <label class="mt-2 flex cursor-pointer items-start gap-2 text-[12.5px] leading-snug text-ink">
          <input
            v-model="bulkConfirmed"
            type="checkbox"
            class="mt-0.5 size-4 accent-[var(--color-accent)]"
          />
          Confirmo el envío a {{ serverCount }} destinatarios.
        </label>
      </div>

      <div
        v-if="preview?.overLimit"
        class="rounded-xl border border-danger/25 bg-danger-soft/60 px-3 py-2.5 text-[12.5px] leading-snug text-danger"
      >
        <p class="flex items-start gap-1.5 font-medium">
          <TriangleAlert class="mt-0.5 size-4 shrink-0" />
          El envío supera el máximo de 1000 destinatarios.
        </p>
        <p class="mt-1">Quita oficinas o personas de la selección para poder continuar.</p>
      </div>

      <div
        v-if="isApprove"
        class="rounded-xl border border-hairline bg-surface-muted/50 px-3 py-2.5 text-description leading-snug"
      >
        <p class="font-medium text-ink">Exportación protegida</p>
        <p>
          Los memos sellados solo los exporta un administrador, desbloqueando
          con la app Firma y un código QR.
        </p>
      </div>

      <div v-if="!isApprove || editing">
        <label class="label" for="inbox-subject">Asunto</label>
        <input id="inbox-subject" v-model="subject" class="field" maxlength="240" placeholder="Asunto del envío" />
      </div>

      <div v-if="!isApprove || editing">
        <label class="label" for="inbox-body">Mensaje</label>
        <textarea
          id="inbox-body"
          v-model="body"
          class="field min-h-[110px] resize-y"
          maxlength="5000"
          placeholder="Escribe una nota para los destinatarios (opcional)…"
        />
      </div>
    </div>

    <template #footer>
      <button type="button" class="btn btn-outline" :disabled="submitting" @click="emit('close')">Cancelar</button>
      <button type="button" class="btn btn-primary" :disabled="!canSubmit" @click="submit">
        <component :is="submitting ? Loader2 : Send" :class="['size-4', submitting ? 'animate-spin' : '']" />
        {{ submitting ? 'Enviando…' : isApprove ? 'Aprobar y enviar' : 'Enviar a firma' }}
      </button>
    </template>
  </BaseModal>
</template>

<script setup lang="ts">
import {
  Download,
  Eye,
  GitCompareArrows,
  History,
  Info,
  RotateCcw,
  Save,
  Send,
  ShieldAlert,
  Sparkles,
  Undo2,
  X,
} from 'lucide-vue-next';
import { computed, onBeforeUnmount, ref, watch, type Component } from 'vue';

import { api } from '@/api/client';
import BaseModal from '@/components/ui/BaseModal.vue';
import BaseSpinner from '@/components/ui/BaseSpinner.vue';
import { useToast } from '@/composables/useToast';
import { diffBlocks, diffStats } from '@/lib/diff';
import { formatDateTime, relativeTime } from '@/lib/labels';
import type { JSONContent } from '@sirpefoffice/shared';
import type { ListResponse, VersionRecord, VersionSummary } from '@/types';

const props = defineProps<{
  open: boolean;
  documentId: string;
  currentContent: JSONContent;
  currentVersion: number;
  /** Versión concreta que se quiere comparar al abrir el panel. */
  initialVersion?: number | null;
  canRestore: boolean;
}>();

const emit = defineEmits<{ close: []; restored: [] }>();

const toast = useToast();

const versions = ref<VersionSummary[]>([]);
const loading = ref(false);
const loadingDetail = ref(false);
const restoring = ref(false);
const selected = ref<number | null>(null);
const snapshot = ref<VersionRecord | null>(null);
const mode = ref<'diff' | 'preview'>('diff');
const previewHtml = ref('');
/** Por defecto solo se muestran los hitos; los autoguardados quedan ocultos. */
const showAll = ref(false);
const restoreConfirmOpen = ref(false);

const diff = computed(() => (snapshot.value ? diffBlocks(snapshot.value.content, props.currentContent) : []));
const stats = computed(() => diffStats(diff.value));

const isCurrent = computed(() => selected.value === props.currentVersion);

/** Hitos: todo lo que no sea un autoguardado. */
const milestones = computed(() => versions.value.filter((version) => version.kind !== 'auto'));
const visibleVersions = computed(() =>
  showAll.value ? versions.value : milestones.value,
);
const onlyAutos = computed(
  () => versions.value.length > 0 && milestones.value.length === 0,
);

/** Al ocultar los autoguardados puede quedar seleccionada una versión invisible. */
function onShowAllChange(): void {
  if (visibleVersions.value.some((version) => version.version === selected.value)) return;
  const first = visibleVersions.value[0];
  if (first) void loadVersion(first.version);
}

async function load(): Promise<void> {
  loading.value = true;
  try {
    const data = await api.get<ListResponse<VersionSummary>>(`/documents/${props.documentId}/versions`);
    versions.value = data.items;
    // Si el editor pide una versión concreta (por ejemplo, la enviada a
    // aprobación), se compara esa. Si no, la anterior con la actual, tomando
    // como referencia los hitos y no los autoguardados.
    const preferred =
      props.initialVersion && data.items.some((item) => item.version === props.initialVersion)
        ? props.initialVersion
        : null;
    const milestonesOnly = data.items.filter((item) => item.kind !== 'auto');
    const initial =
      preferred ??
      (milestonesOnly.length > 0
        ? milestonesOnly[1]?.version ?? milestonesOnly[0]?.version
        : data.items[0]?.version) ??
      null;
    selected.value = initial;
    if (initial) await loadVersion(initial);
  } catch (error) {
    toast.failure(error, 'No se pudo cargar el historial');
  } finally {
    loading.value = false;
  }
}

async function loadVersion(version: number): Promise<void> {
  selected.value = version;
  loadingDetail.value = true;
  previewHtml.value = '';
  try {
    const data = await api.get<{ version: VersionRecord }>(
      `/documents/${props.documentId}/versions/${version}`,
    );
    snapshot.value = data.version;
  } catch (error) {
    toast.failure(error, 'No se pudo cargar la versión');
  } finally {
    loadingDetail.value = false;
  }
}

async function loadPreview(): Promise<void> {
  if (!selected.value || previewHtml.value) return;
  try {
    previewHtml.value = await api.get<string>(
      `/documents/${props.documentId}/versions/${selected.value}/html`,
      // `preview=1`: es una vista previa dentro de la app, no una exportación.
      { preview: '1' },
    );
  } catch (error) {
    toast.failure(error, 'No se pudo generar la vista previa');
  }
}

watch(mode, (value) => {
  if (value === 'preview') void loadPreview();
});

watch(
  () => props.open,
  (open) => {
    if (open) {
      // Cada apertura vuelve a la vista de hitos, sin autoguardados.
      showAll.value = false;
      restoreConfirmOpen.value = false;
      void load();
      document.addEventListener('keydown', onKeydown);
    } else {
      restoreConfirmOpen.value = false;
      document.removeEventListener('keydown', onKeydown);
    }
  },
);

function onKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Escape') return;
  // La confirmación de restauración se cierra sola; el panel no debe hacerlo también.
  if (restoreConfirmOpen.value) return;
  emit('close');
}

onBeforeUnmount(() => document.removeEventListener('keydown', onKeydown));

/** Abre la confirmación; restaurar nunca se ejecuta con un solo clic. */
function askRestore(): void {
  if (!selected.value || !props.canRestore || isCurrent.value || restoring.value || !snapshot.value) {
    return;
  }
  restoreConfirmOpen.value = true;
}

async function restore(): Promise<void> {
  if (!selected.value || restoring.value) return;
  restoring.value = true;
  try {
    await api.post(`/documents/${props.documentId}/restore/${selected.value}`);
    restoreConfirmOpen.value = false;
    toast.success('Volvió la versión elegida. Revísala y fírmala desde la app Firma.');
    emit('restored');
    emit('close');
  } catch (error) {
    toast.failure(error, 'No se pudo restaurar la versión');
  } finally {
    restoring.value = false;
  }
}

/**
 * El backend guarda tipos que el contrato compartido aún no lista, como
 * `emergency`; se leen como texto para no perder sus acciones.
 */
type VersionEntry = Omit<VersionSummary, 'kind'> & { kind: string };

/**
 * El historial se lee como una lista de acciones, no de números: la nota del
 * servidor ya cuenta qué pasó («Enviado a aprobación», «Restaurada la versión
 * 2»…) y el tipo cubre los casos sin nota.
 */
function versionLabel(version: VersionEntry): string {
  const note = version.note.trim();
  if (version.kind === 'manual' && note) return note;
  if (version.kind === 'emergency') return 'Edición de emergencia';
  if (version.kind === 'restore') return 'Restauración';
  if (version.kind === 'ai') return 'Redacción con IA';
  if (version.kind === 'export') return 'Exportación';
  if (version.kind === 'manual') return 'Punto de control';
  if (version.kind === 'auto') return 'Autoguardado';
  return note || 'Cambio';
}

/** Nota que añade detalle a la acción (motivo, versión restaurada, modelo…). */
function versionNote(version: VersionEntry): string {
  const note = version.note.trim();
  if (!note || version.kind === 'manual') return '';
  if (version.kind === 'emergency') {
    return note.replace(/^Edición de emergencia:\s*/i, '');
  }
  return note === versionLabel(version) ? '' : note;
}

function versionIcon(version: VersionEntry): Component {
  if (version.kind === 'emergency') return ShieldAlert;
  if (version.kind === 'restore') return Undo2;
  if (version.kind === 'ai') return Sparkles;
  if (version.kind === 'export') return Download;
  if (version.kind === 'manual') {
    const note = version.note.toLowerCase();
    if (note.includes('enviado') || note.includes('aprobado')) return Send;
    return Save;
  }
  return Save;
}

function versionTone(version: VersionEntry): string {
  if (version.kind === 'emergency' || version.kind === 'restore') return 'text-warning';
  if (version.kind === 'ai') return 'text-accent';
  if (version.kind === 'manual') return 'text-ink-muted';
  return 'text-ink-subtle';
}
</script>

<template>
  <Teleport to="body">
    <Transition
      enter-active-class="transition duration-150"
      enter-from-class="opacity-0"
      enter-to-class="opacity-100"
      leave-active-class="transition duration-120"
      leave-from-class="opacity-100"
      leave-to-class="opacity-0"
    >
      <div v-if="open" class="fixed inset-0 z-[90] bg-[#0b1220]/30" @mousedown.self="emit('close')" />
    </Transition>

    <Transition
      enter-active-class="transition duration-200 ease-out"
      enter-from-class="translate-x-full"
      enter-to-class="translate-x-0"
      leave-active-class="transition duration-150 ease-in"
      leave-from-class="translate-x-0"
      leave-to-class="translate-x-full"
    >
      <aside
        v-if="open"
        class="fixed inset-y-0 right-0 z-[95] flex w-full max-w-[520px] flex-col border-l border-hairline bg-surface shadow-pop"
      >
        <header class="flex items-center justify-between border-b border-hairline px-5 py-3.5">
          <div class="flex items-center gap-2">
            <History class="size-4 text-ink-muted" />
            <h2 class="text-[14px] font-semibold">Historial de versiones</h2>
          </div>
          <button type="button" class="rounded-lg p-1.5 text-ink-subtle hover:bg-surface-hover hover:text-ink" aria-label="Cerrar historial" @click="emit('close')">
            <X class="size-4" />
          </button>
        </header>

        <div v-if="loading" class="grid flex-1 place-items-center">
          <BaseSpinner label="Cargando historial…" />
        </div>

        <div v-else class="flex min-h-0 flex-1">
          <!-- Lista -->
          <div class="flex w-[190px] shrink-0 flex-col border-r border-hairline bg-surface-muted/40">
            <label class="flex shrink-0 items-center gap-2 border-b border-hairline px-3 py-2 text-[11.5px] font-medium text-ink-muted">
              <input v-model="showAll" type="checkbox" class="accent-[var(--color-accent)]" @change="onShowAllChange" />
              Ver todos los cambios
            </label>
            <div class="min-h-0 flex-1 overflow-y-auto">
              <p
                v-if="onlyAutos && !showAll"
                class="flex items-start gap-1.5 px-3 py-4 text-[11.5px] leading-snug text-ink-muted"
              >
                <Info class="mt-0.5 size-3.5 shrink-0 text-ink-subtle" />
                <span>
                  Solo hay autoguardados. Activa «Ver todos los cambios» para consultarlos.
                </span>
              </p>
              <button
                v-for="version in visibleVersions"
                :key="version.id"
                type="button"
                :class="[
                  'block w-full border-b border-hairline px-3 py-2.5 text-left transition-colors',
                  selected === version.version ? 'bg-accent-soft/60' : 'hover:bg-surface-hover',
                ]"
                @click="loadVersion(version.version)"
              >
                <span class="flex items-start gap-1.5">
                  <component
                    :is="versionIcon(version)"
                    :class="['mt-0.5 size-3.5 shrink-0', versionTone(version)]"
                  />
                  <span class="min-w-0 flex-1">
                    <span class="flex items-center justify-between gap-1">
                      <span
                        class="min-w-0 truncate text-[12.5px] font-medium leading-snug text-ink"
                        :title="versionLabel(version)"
                      >
                        {{ versionLabel(version) }}
                      </span>
                      <span v-if="version.version === currentVersion" class="chip !h-4 shrink-0 !px-1.5 !text-[10px]">actual</span>
                    </span>
                    <span v-if="versionNote(version)" class="mt-0.5 block truncate text-[11px] text-ink-muted">
                      {{ versionNote(version) }}
                    </span>
                    <span class="mt-0.5 block truncate text-[10.5px] text-ink-subtle">
                      <span :title="`Versión ${version.version}`">v{{ version.version }}</span>
                      <template v-if="version.authorName"> · {{ version.authorName }}</template>
                    </span>
                    <span class="block text-[10.5px] text-ink-subtle">{{ relativeTime(version.createdAt) }}</span>
                  </span>
                </span>
              </button>
            </div>
          </div>

          <!-- Detalle -->
          <div class="flex min-w-0 flex-1 flex-col">
            <div class="flex items-center justify-between gap-2 border-b border-hairline px-4 py-2">
              <div class="flex items-center gap-1 rounded-lg border border-hairline p-0.5">
                <button
                  type="button"
                  :class="['flex items-center gap-1 rounded-md px-2 py-1 text-[11.5px] font-medium', mode === 'diff' ? 'bg-accent-soft text-accent' : 'text-ink-muted']"
                  @click="mode = 'diff'"
                >
                  <GitCompareArrows class="size-3.5" />
                  Cambios
                </button>
                <button
                  type="button"
                  :class="['flex items-center gap-1 rounded-md px-2 py-1 text-[11.5px] font-medium', mode === 'preview' ? 'bg-accent-soft text-accent' : 'text-ink-muted']"
                  @click="mode = 'preview'"
                >
                  <Eye class="size-3.5" />
                  Vista
                </button>
              </div>
              <span v-if="mode === 'diff'" class="text-[11px] text-ink-subtle">
                <span class="text-success">+{{ stats.added }}</span>
                <span class="mx-0.5">/</span>
                <span class="text-danger">−{{ stats.removed }}</span>
              </span>
            </div>

            <div class="min-h-0 flex-1 overflow-y-auto px-4 py-3">
              <div v-if="loadingDetail" class="grid h-full place-items-center">
                <BaseSpinner size="sm" />
              </div>

              <template v-else-if="snapshot">
                <div class="mb-3">
                  <p class="flex items-center gap-1.5 text-[12.5px] font-medium text-ink">
                    <component
                      :is="versionIcon(snapshot)"
                      :class="['size-3.5 shrink-0', versionTone(snapshot)]"
                    />
                    <span class="min-w-0">{{ versionLabel(snapshot) }}</span>
                    <span
                      class="ml-auto shrink-0 text-[10.5px] font-normal text-ink-subtle"
                      :title="`Versión ${snapshot.version}`"
                    >v{{ snapshot.version }}</span>
                  </p>
                  <p class="mt-0.5 text-[11px] text-ink-subtle">
                    {{ formatDateTime(snapshot.createdAt) }}
                    <template v-if="snapshot.authorName"> · {{ snapshot.authorName }}</template>
                  </p>
                  <p v-if="versionNote(snapshot)" class="mt-1 text-[11.5px] leading-snug text-ink-muted">
                    {{ versionNote(snapshot) }}
                  </p>
                </div>

                <div v-if="mode === 'preview'" class="overflow-hidden rounded-lg border border-hairline">
                  <iframe
                    v-if="previewHtml"
                    :srcdoc="previewHtml"
                    class="h-[560px] w-full bg-white"
                    sandbox=""
                    title="Vista previa de la versión"
                  />
                  <div v-else class="grid h-[240px] place-items-center">
                    <BaseSpinner size="sm" label="Generando vista…" />
                  </div>
                </div>

                <ul v-else class="space-y-1">
                  <li
                    v-for="(block, index) in diff"
                    :key="index"
                    :class="[
                      'whitespace-pre-wrap rounded-md px-2.5 py-1.5 text-[12px] leading-relaxed',
                      block.kind === 'added'
                        ? 'border-l-2 border-success bg-success-soft/60 text-ink'
                        : block.kind === 'removed'
                          ? 'border-l-2 border-danger bg-danger-soft/50 text-ink-muted line-through'
                          : 'text-ink-muted',
                    ]"
                  >
                    {{ block.text }}
                  </li>
                </ul>
              </template>
            </div>

            <footer class="flex items-center justify-between gap-2 border-t border-hairline px-4 py-3">
              <p
                class="text-[11px] text-ink-subtle"
                :title="selected ? 'Comparando esta versión con la actual' : undefined"
              >
                Comparando con la versión actual
              </p>
              <button
                type="button"
                class="btn btn-outline btn-sm"
                :disabled="!canRestore || isCurrent || restoring || !snapshot"
                @click="askRestore"
              >
                <RotateCcw class="size-3.5" />
                {{ restoring ? 'Restaurando…' : 'Restaurar esta versión' }}
              </button>
            </footer>
          </div>
        </div>
      </aside>
    </Transition>

    <BaseModal
      :open="restoreConfirmOpen"
      title="Volver a esta versión"
      size="sm"
      @close="restoreConfirmOpen = false"
    >
      <p class="text-[13.5px] leading-relaxed text-ink-muted">
        Se descartarán los cambios posteriores a esta versión. Después tendrás que
        revisarla y firmarla de nuevo desde la app.
      </p>
      <template #footer>
        <button
          type="button"
          class="btn btn-outline"
          :disabled="restoring"
          @click="restoreConfirmOpen = false"
        >
          Cancelar
        </button>
        <button
          type="button"
          class="btn btn-primary"
          :disabled="restoring"
          @click="restore"
        >
          <RotateCcw v-if="!restoring" class="size-4" />
          {{ restoring ? 'Restaurando…' : 'Volver a esta versión' }}
        </button>
      </template>
    </BaseModal>
  </Teleport>
</template>

<script setup lang="ts">
import { Lock, QrCode, RefreshCw, ShieldCheck, Smartphone } from 'lucide-vue-next';
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';

import { api } from '@/api/client';
import BaseSpinner from '@/components/ui/BaseSpinner.vue';
import { onRealtimeEvent } from '@/composables/useRealtime';
import { errorMessage } from '@/lib/error-message';
import type { ExportAccess, ExportRealtimeEventPayload } from '@sirpefoffice/shared';

/**
 * Tarjeta de exportación protegida.
 *
 * Muestra el QR cuando el documento está firmado y el usuario es
 * administrador. Al escanearlo con la app Firma, la sesión web queda
 * desbloqueada para una única descarga. El componente solo pinta la tarjeta y
 * gestiona el desbloqueo: los botones de formato los aporta cada vista con el
 * slot `formats`.
 */
const props = defineProps<{
  documentId: string;
  access: ExportAccess;
}>();

const emit = defineEmits<{ 'access-change': [access: ExportAccess] }>();

interface QrResponse {
  requestId: string;
  qrDataUrl: string;
  expiresAt: string;
}

const qr = ref<QrResponse | null>(null);
const loading = ref(false);
const error = ref('');
const now = ref(Date.now());
const unlocked = ref(props.access.unlocked);
const unlockedUntil = ref<string | null>(props.access.unlockedUntil);

let pollTimer: number | undefined;
let clockTimer: number | undefined;
let unsubscribe: (() => void) | undefined;
let lastGrantCheck = 0;

const qrRemaining = computed(() => {
  if (!qr.value) return 0;
  return Math.max(0, Math.floor((new Date(qr.value.expiresAt).getTime() - now.value) / 1000));
});
const qrExpired = computed(() => Boolean(qr.value) && qrRemaining.value <= 0);
const grantRemaining = computed(() => {
  if (!unlockedUntil.value) return 0;
  return Math.max(0, Math.floor((new Date(unlockedUntil.value).getTime() - now.value) / 1000));
});

function formatCountdown(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return `${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}`;
}

function stopPolling(): void {
  if (pollTimer !== undefined) {
    window.clearInterval(pollTimer);
    pollTimer = undefined;
  }
}

function startPolling(): void {
  if (pollTimer !== undefined) return;
  pollTimer = window.setInterval(() => {
    void refresh();
  }, 1500);
}

function apply(next: ExportAccess): void {
  unlocked.value = next.unlocked;
  unlockedUntil.value = next.unlockedUntil;
  emit('access-change', next);
  if (next.unlocked) {
    lastGrantCheck = 0;
    qr.value = null;
    stopPolling();
  }
}

async function refresh(): Promise<void> {
  try {
    const next = await api.get<ExportAccess>(`/documents/${props.documentId}/export-access`);
    apply(next);
  } catch {
    // La tarjeta conserva su estado; el siguiente sondeo lo corrige.
  }
}

async function requestQr(): Promise<void> {
  if (loading.value || !props.access.unlockable) return;
  loading.value = true;
  error.value = '';
  try {
    const response = await api.post<QrResponse>(
      `/documents/${props.documentId}/export-unlock`,
    );
    qr.value = response;
    now.value = Date.now();
    startPolling();
  } catch (e) {
    error.value = errorMessage(e, 'No se pudo generar el código de desbloqueo.');
  } finally {
    loading.value = false;
  }
}

async function cancelQr(): Promise<void> {
  const current = qr.value;
  qr.value = null;
  if (!current) return;
  try {
    await api.del(`/documents/${props.documentId}/export-unlock/${current.requestId}`);
  } catch {
    // El token caduca solo; no hace falta alarmar.
  }
}

let wasUnlockable = props.access.unlockable;

watch(
  () => props.access,
  (next) => {
    const becameUnlockable = next.unlockable && !wasUnlockable;
    wasUnlockable = next.unlockable;
    unlocked.value = next.unlocked;
    unlockedUntil.value = next.unlockedUntil;
    if (next.unlocked) {
      qr.value = null;
      stopPolling();
      return;
    }
    // El documento se firmó mientras la vista estaba abierta: aparece el QR.
    if (becameUnlockable && next.hasSigningDevice && !qr.value && !loading.value) {
      void requestQr();
    }
  },
  { deep: true },
);

onMounted(() => {
  clockTimer = window.setInterval(() => {
    now.value = Date.now();
    if (qr.value && new Date(qr.value.expiresAt).getTime() <= now.value) {
      // El QR ya no sirve: se deja de sondear hasta que se genere otro.
      stopPolling();
    }
    if (unlocked.value && unlockedUntil.value) {
      if (new Date(unlockedUntil.value).getTime() <= now.value) {
        // No ocultes los formatos por el reloj del navegador: el servidor es
        // la única fuente de verdad. Pregunta como máximo cada 5 s para no
        // desmontar el desplegable de formatos ni perder el clic.
        if (now.value - lastGrantCheck >= 5000) {
          lastGrantCheck = now.value;
          void refresh();
        }
      }
    }
  }, 1000);

  unsubscribe = onRealtimeEvent((message) => {
    if (message.type !== 'export.unlock.granted') return;
    const payload = message.payload as ExportRealtimeEventPayload;
    if (payload.documentId === props.documentId) void refresh();
  });

  if (props.access.unlockable && !props.access.unlocked && props.access.hasSigningDevice) {
    void requestQr();
  }
});

onBeforeUnmount(() => {
  stopPolling();
  if (clockTimer !== undefined) window.clearInterval(clockTimer);
  unsubscribe?.();
  void cancelQr();
});

defineExpose({ refresh });
</script>

<template>
  <div v-if="access.signed && access.allowed">
    <div v-if="unlocked" class="mt-2">
      <p class="mb-2 flex flex-wrap items-center gap-1.5 text-[12px] font-medium text-success">
        <ShieldCheck class="size-3.5 shrink-0" />
        Exportación desbloqueada
        <span v-if="grantRemaining > 0" class="font-normal text-ink-subtle">
          · {{ formatCountdown(grantRemaining) }}
        </span>
      </p>
      <slot name="formats" />
      <p class="mt-2 text-[11px] leading-snug text-ink-subtle">
        El desbloqueo se consume con la descarga. Para otra copia, escanea un código nuevo.
      </p>
    </div>

    <div
      v-else-if="access.unlockable"
      class="mt-2 rounded-xl border border-hairline bg-surface-muted p-3"
    >
      <p class="flex items-center gap-1.5 text-[12px] font-semibold text-ink">
        <Lock class="size-3.5 shrink-0" />
        Exportación protegida
      </p>

      <div
        v-if="!access.hasSigningDevice"
        class="mt-2 flex items-start gap-2 rounded-lg border border-hairline bg-surface px-2.5 py-2 text-[12px] leading-snug text-ink-muted"
      >
        <Smartphone class="mt-0.5 size-4 shrink-0 text-ink-subtle" />
        <span>
          Vincula tu teléfono en <strong class="font-medium text-ink">Ajustes →
          Dispositivos de firma</strong> para desbloquear la exportación.
        </span>
      </div>

      <template v-else>
        <div class="mt-3 flex justify-center">
          <div class="rounded-xl bg-white p-2 shadow-sm">
            <img
              v-if="qr"
              :src="qr.qrDataUrl"
              alt="Código QR para desbloquear la exportación"
              class="size-[132px]"
            />
            <div v-else class="flex size-[132px] items-center justify-center">
              <BaseSpinner v-if="loading" />
              <QrCode v-else class="size-8 text-ink-subtle" />
            </div>
          </div>
        </div>

        <p class="mt-2.5 text-center text-[12px] leading-snug text-ink-muted">
          Abre la app <strong class="font-medium text-ink">Firma</strong>, toca
          <strong class="font-medium text-ink">+</strong> y escanea este código.
          Desbloquea <strong class="font-medium text-ink">una descarga</strong>.
        </p>

        <p v-if="qr" class="mt-1 text-center text-[11px] text-ink-subtle">
          <template v-if="!qrExpired">Caduca en {{ formatCountdown(qrRemaining) }}</template>
          <template v-else>El código caducó.</template>
        </p>

        <p
          v-if="error"
          class="mt-2 rounded-lg border border-warning/20 bg-warning-soft/60 px-2.5 py-1.5 text-[12px] leading-snug text-ink-muted"
        >
          {{ error }}
        </p>

        <button
          v-if="qrExpired || (!qr && !loading)"
          type="button"
          class="btn btn-outline btn-sm mt-2 w-full"
          :disabled="loading"
          @click="requestQr"
        >
          <RefreshCw class="size-3.5" />
          Generar código nuevo
        </button>
      </template>
    </div>

    <p
      v-else
      class="mt-3 rounded-lg bg-surface-muted px-3 py-2 text-[12.5px] leading-snug text-ink-subtle"
    >
      Solo un administrador puede desbloquear y exportar este documento.
    </p>
  </div>

  <p
    v-else-if="access.signed && !access.allowed"
    class="mt-3 rounded-lg bg-surface-muted px-3 py-2 text-[12.5px] leading-snug text-ink-subtle"
  >
    Solo el administrador que aprobó el envío o un administrador destinatario
    puede exportar este documento sellado.
  </p>

  <p
    v-else
    class="mt-3 rounded-lg bg-surface-muted px-3 py-2 text-[12.5px] leading-snug text-ink-subtle"
  >
    La exportación se habilita cuando el documento esté firmado y sellado.
  </p>
</template>

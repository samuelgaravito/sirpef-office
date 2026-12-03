<script setup lang="ts">
import {
  Building2,
  ChevronDown,
  Command,
  Inbox,
  LogOut,
  Search,
  Settings,
  Users,
} from 'lucide-vue-next';
import { computed, inject, onMounted, onUnmounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';

import { MENU_CATALOG } from '@sirpefoffice/shared';

import BaseDropdown from '@/components/ui/BaseDropdown.vue';
import AiModeBadge from '@/components/layout/AiModeBadge.vue';
import NotificationCenter from '@/components/layout/NotificationCenter.vue';
import CommandPalette from '@/components/layout/CommandPalette.vue';
import UserAvatar from '@/components/ui/UserAvatar.vue';
import { useInboxBadge } from '@/composables/useInboxBadge';
import { logoutFromSva, redirectToSvaLogin } from '@/lib/sva';
import { PANEL_MODE } from '@/lib/panel';
import type { Point } from '@/lib/motion';
import { useAuthStore } from '@/stores/auth';

const auth = useAuthStore();
const router = useRouter();
const route = useRoute();
const { totalCount, refresh: refreshInbox } = useInboxBadge();

/** Dentro de un panel modal el marco lo pone `ModulePanel`. */
const embedded = inject(PANEL_MODE, false);

const paletteOpen = ref(false);
const paletteOrigin = ref<Point | null>(null);
const isMac = ref(false);

const canSeeInbox = computed(() => auth.canSeeMenu('inbox'));

const sectionLabel = computed(() => {
  const title = typeof route.meta.title === 'string' ? route.meta.title : 'Inicio';
  const explicit = typeof route.meta.section === 'string' ? route.meta.section : null;
  if (route.name === 'home') return 'Panel de trabajo';
  if (explicit) return explicit;
  const menu = MENU_CATALOG.find((item) => item.key === route.meta.menu);
  return menu?.label ?? title;
});

const initials = computed(() => {
  const source = auth.user?.name?.trim() || auth.user?.email || '?';
  return source
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => part.charAt(0).toUpperCase())
    .join('');
});

/**
 * Sondeo de seguridad. El canal de eventos mantiene los contadores al día,
 * pero si se cae (proxy, red) el sondeo los vuelve a poner al día aunque sea
 * más tarde.
 */
const FALLBACK_POLL_MS = 5 * 60_000;

let pollTimer: number | undefined;

function onGlobalKeydown(event: KeyboardEvent): void {
  const target = event.target as HTMLElement | null;
  const typing =
    target?.tagName === 'INPUT' ||
    target?.tagName === 'TEXTAREA' ||
    target?.isContentEditable === true;

  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
    event.preventDefault();
    if (paletteOpen.value) paletteOpen.value = false;
    else openPalette();
    return;
  }

  if (event.key === '/' && !typing && !paletteOpen.value) {
    event.preventDefault();
    openPalette();
  }
}

/** Abre la paleta anclada al botón que la invoca (o centrada con teclado). */
function openPalette(event?: Event): void {
  const el = event?.currentTarget as HTMLElement | null;
  if (el) {
    const rect = el.getBoundingClientRect();
    paletteOrigin.value = { x: rect.left + rect.width / 2, y: rect.bottom - 4 };
  } else {
    paletteOrigin.value = null;
  }
  paletteOpen.value = true;
}

onMounted(() => {
  if (embedded) return;
  isMac.value = /Mac|iPhone|iPad/.test(navigator.platform);
  window.addEventListener('keydown', onGlobalKeydown);

  if (!canSeeInbox.value) return;
  void refreshInbox();
  // Sondeo ligero como red de seguridad si el canal de eventos se cae.
  pollTimer = window.setInterval(() => void refreshInbox(), FALLBACK_POLL_MS);
});

onUnmounted(() => {
  if (pollTimer !== undefined) window.clearInterval(pollTimer);
  window.removeEventListener('keydown', onGlobalKeydown);
});

watch(
  () => route.fullPath,
  () => {
    paletteOpen.value = false;
    if (canSeeInbox.value) void refreshInbox();
  },
);

async function signOut(): Promise<void> {
  await auth.logout();
  if (auth.authMode !== 'local') {
    await logoutFromSva();
    redirectToSvaLogin();
    return;
  }
  await router.push({ name: 'login' });
}
</script>

<template>
  <!-- Dentro de un panel modal: sin barra superior, solo el contenido. -->
  <div v-if="embedded" class="h-full min-h-0 overflow-y-auto">
    <slot />
  </div>

  <div v-else class="flex h-full min-h-0 flex-col bg-canvas">
    <!-- Barra superior -->
    <header
      class="app-header sticky top-0 z-30 shrink-0 border-b border-white/10 bg-navy/95 shadow-[0_1px_0_rgb(255_255_255/0.04)] backdrop-blur-md"
    >
      <div class="mx-auto flex h-16 w-full max-w-[1280px] items-center gap-3 px-4 sm:px-6">
        <!-- Marca -->
        <RouterLink
          :to="{ name: 'home' }"
          class="group flex shrink-0 items-center gap-2.5"
          aria-label="SirpefOffice, ir al panel"
        >
          <span
            class="relative grid size-9 place-items-center rounded-[10px] border border-white/15 bg-white/10 text-[15px] font-bold text-white transition-transform group-hover:-translate-y-px group-hover:bg-white/15"
          >
            S
            <span
              class="absolute -bottom-0.5 -right-0.5 size-2.5 rounded-full bg-mint ring-2 ring-navy"
            />
          </span>
          <span class="hidden flex-col leading-none sm:flex">
            <span class="text-[15px] font-semibold tracking-tight text-white">SirpefOffice</span>
            <span class="mt-1 text-[10px] font-medium uppercase tracking-[0.12em] text-white/50">
              Gestión documental
            </span>
          </span>
        </RouterLink>

        <span class="mx-1 hidden h-6 w-px bg-white/15 lg:block" />

        <div class="hidden min-w-0 items-center gap-1.5 text-[12.5px] lg:flex">
          <RouterLink
            :to="{ name: 'home' }"
            class="rounded px-1.5 py-1 font-medium text-white/60 transition-colors hover:bg-white/10 hover:text-white"
          >
            Inicio
          </RouterLink>
          <span class="text-white/30">/</span>
          <span class="truncate rounded bg-white/10 px-1.5 py-1 font-medium text-white/80">
            {{ sectionLabel }}
          </span>
        </div>

        <div class="flex-1" />

        <!-- Buscador / paleta -->
        <button
          type="button"
          class="hidden h-9 items-center gap-2 rounded-field border border-white/15 bg-white/[0.07] pl-2.5 pr-2 text-[12.5px] text-white/65 transition-colors hover:border-white/25 hover:bg-white/10 hover:text-white sm:flex sm:w-56 lg:w-64"
          @click="openPalette"
        >
          <Search class="size-3.5 shrink-0" />
          <span class="flex-1 truncate text-left">Buscar o ir a…</span>
          <kbd
            class="flex items-center gap-0.5 rounded border border-white/15 bg-white/10 px-1 py-0.5 text-[10px] font-semibold text-white/70"
          >
            <Command v-if="isMac" class="size-2.5" />
            <span v-else>Ctrl</span>
            K
          </kbd>
        </button>

        <button
          type="button"
          class="grid size-9 place-items-center rounded-field border border-white/15 bg-white/[0.07] text-white/75 transition-colors hover:bg-white/10 hover:text-white sm:hidden"
          aria-label="Buscar"
          @click="openPalette"
        >
          <Search class="size-4" />
        </button>

        <!-- Modo de IA: mi equipo, servidor o manual -->
        <AiModeBadge />

        <!-- Notificaciones -->
        <NotificationCenter />

        <!-- Bandeja -->
        <button
          v-if="canSeeInbox"
          type="button"
          class="relative grid size-9 place-items-center rounded-field border border-white/15 bg-white/[0.07] text-white/75 transition-colors hover:bg-white/10 hover:text-white"
          aria-label="Abrir bandeja"
          @click="router.push({ name: 'inbox' })"
        >
          <Inbox class="size-4" />
          <span
            v-if="totalCount > 0"
            class="absolute -right-1.5 -top-1.5 grid min-w-[18px] place-items-center rounded-full bg-mint px-1 py-0.5 text-[10px] font-bold leading-none text-navy ring-2 ring-navy"
          >
            {{ totalCount > 99 ? '99+' : totalCount }}
          </span>
        </button>

        <!-- Usuario -->
        <BaseDropdown align="right" width="w-64">
          <template #trigger>
            <button
              type="button"
              class="flex h-9 items-center gap-2 rounded-field border border-transparent pl-1 pr-1.5 transition-colors hover:border-white/15 hover:bg-white/10"
              aria-label="Menú de usuario"
            >
              <UserAvatar
                :name="auth.user?.name"
                :src="auth.user?.avatarUrl"
                size="sm"
                class="ring-1 ring-white/25"
              />
              <span class="hidden max-w-[120px] truncate text-[12.5px] font-semibold text-white lg:block">
                {{ auth.user?.name }}
              </span>
              <ChevronDown class="hidden size-3.5 shrink-0 text-white/60 lg:block" />
            </button>
          </template>
          <template #content>
            <div class="border-b border-hairline px-2.5 pb-2.5 pt-1">
              <p class="truncate text-[13px] font-semibold text-ink">{{ auth.user?.name }}</p>
              <p class="truncate text-[11.5px] text-ink-subtle">{{ auth.user?.email }}</p>
            </div>
            <RouterLink
              :to="{ name: 'settings' }"
              class="mt-1 flex items-center gap-2 rounded-lg px-2.5 py-2 text-[13px] text-ink-muted hover:bg-surface-hover hover:text-ink"
            >
              <Settings class="size-4" />
              Ajustes
            </RouterLink>
            <RouterLink
              v-if="auth.isAdmin"
              :to="{ name: 'settings-users' }"
              class="flex items-center gap-2 rounded-lg px-2.5 py-2 text-[13px] text-ink-muted hover:bg-surface-hover hover:text-ink"
            >
              <Users class="size-4" />
              Usuarios y menús
            </RouterLink>
            <RouterLink
              v-if="auth.isAdmin"
              :to="{ name: 'settings-offices' }"
              class="flex items-center gap-2 rounded-lg px-2.5 py-2 text-[13px] text-ink-muted hover:bg-surface-hover hover:text-ink"
            >
              <Building2 class="size-4" />
              Oficinas
            </RouterLink>
            <button
              type="button"
              class="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-[13px] text-ink-muted hover:bg-surface-hover hover:text-ink"
              @click="signOut"
            >
              <LogOut class="size-4" />
              Cerrar sesión
            </button>
          </template>
        </BaseDropdown>
      </div>
    </header>

    <!-- Contenido -->
    <main class="min-h-0 flex-1 overflow-y-auto">
      <slot />
    </main>

    <CommandPalette :open="paletteOpen" :origin="paletteOrigin" @close="paletteOpen = false" />
  </div>
</template>

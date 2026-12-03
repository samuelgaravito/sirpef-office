<script setup lang="ts">
import {
  Building2,
  Check,
  ChevronLeft,
  ChevronRight,
  Loader2,
  Pencil,
  Plus,
  Search,
  ShieldCheck,
  UserMinus,
  UserPlus,
  Users,
  X,
} from 'lucide-vue-next';
import { computed, onMounted, ref, watch } from 'vue';

import type { UserMenuAssignment } from '@sirpefoffice/shared';

import { api } from '@/api/client';
import AppShell from '@/components/layout/AppShell.vue';
import PageHeader from '@/components/layout/PageHeader.vue';
import BaseModal from '@/components/ui/BaseModal.vue';
import EmptyState from '@/components/ui/EmptyState.vue';
import UserAvatar from '@/components/ui/UserAvatar.vue';
import { useToast } from '@/composables/useToast';
import { formatDate } from '@/lib/labels';
import type { OfficeDetail, OfficeMember, OfficeSummary } from '@/types';

type PickerMode = 'members' | 'signers' | 'backups';

const toast = useToast();

const offices = ref<OfficeSummary[]>([]);
const loadingList = ref(true);
const listError = ref('');
const listSearch = ref('');
const includeInactive = ref(false);
const selectedId = ref<string | null>(null);

const detail = ref<OfficeDetail | null>(null);
const loadingDetail = ref(false);

const members = ref<OfficeMember[]>([]);
const membersTotal = ref(0);
const membersPage = ref(1);
const membersPageSize = 20;
const membersQuery = ref('');
const loadingMembers = ref(false);
let membersTimer: number | undefined;
let membersSeq = 0;

const users = ref<UserMenuAssignment[]>([]);
const loadingUsers = ref(false);

const creating = ref(false);
const createOpen = ref(false);
const createName = ref('');
const createDescription = ref('');

const editing = ref(false);
const editName = ref('');
const editDescription = ref('');
const savingEdit = ref(false);
const togglingActive = ref(false);

const pickerMode = ref<PickerMode | null>(null);
const pickerQuery = ref('');
const pickerSelected = ref<string[]>([]);
const pickerSaving = ref(false);

const filteredOffices = computed(() => {
  const term = listSearch.value.trim().toLowerCase();
  if (!term) return offices.value;
  return offices.value.filter((office) =>
    `${office.name} ${office.description}`.toLowerCase().includes(term),
  );
});

const memberPages = computed(() => Math.max(1, Math.ceil(membersTotal.value / membersPageSize)));

const deactivateBlocked = computed(
  () => Boolean(detail.value?.isActive && (detail.value?.memberCount ?? 0) > 0),
);

const pickerTitle = computed(() => {
  if (pickerMode.value === 'members') return 'Añadir miembros';
  if (pickerMode.value === 'signers') return 'Designar responsables de firma';
  return 'Designar respaldos globales';
});

const pickerDescription = computed(() => {
  if (pickerMode.value === 'members') {
    return 'Los usuarios seleccionados pasarán a esta oficina. Si ya tenían otra, se moverán.';
  }
  if (pickerMode.value === 'signers') {
    return 'Se designan administradores activos. Lo habitual es que pertenezcan a esta oficina; la designación queda registrada con fecha.';
  }
  return 'Los respaldos globales firman cuando la oficina del remitente no tiene un responsable disponible.';
});

const pickerCandidates = computed(() => {
  const office = detail.value;
  if (!office || !pickerMode.value) return [];
  const term = pickerQuery.value.trim().toLowerCase();

  return users.value
    .filter((user) => {
      if (!user.isActive) return false;
      if (pickerMode.value === 'members') return user.officeId !== office.id;
      if (pickerMode.value === 'signers') {
        return (
          user.role === 'admin' &&
          !office.signers.some((signer) => signer.id === user.id)
        );
      }
      return (
        user.role === 'admin' &&
        !office.backupSigners.some((signer) => signer.id === user.id)
      );
    })
    .filter((user) => {
      if (!term) return true;
      return `${user.name} ${user.email} ${user.officeName ?? ''}`.toLowerCase().includes(term);
    })
    .sort((a, b) => a.name.localeCompare(b.name, 'es'));
});

function signerHistory(signer: OfficeMember): string {
  const parts: string[] = [];
  if (signer.signerSince) parts.push(`Desde ${formatDate(signer.signerSince)}`);
  if (signer.signerAssignedBy) parts.push(`asignado por ${signer.signerAssignedBy}`);
  return parts.join(' · ');
}

function roleLabel(user: UserMenuAssignment): string {
  return user.role === 'admin' ? 'Administrador' : 'Miembro';
}

async function loadOffices(): Promise<void> {
  loadingList.value = true;
  listError.value = '';
  try {
    const data = await api.get<{ items: OfficeSummary[] }>('/offices', {
      includeInactive: includeInactive.value ? 1 : undefined,
    });
    offices.value = data.items;
    if (!offices.value.some((office) => office.id === selectedId.value)) {
      selectedId.value = offices.value[0]?.id ?? null;
    }
  } catch (error) {
    listError.value = 'No se pudieron cargar las oficinas.';
    toast.failure(error, 'No se pudieron cargar las oficinas');
  } finally {
    loadingList.value = false;
  }
}

async function loadDetail(): Promise<void> {
  const id = selectedId.value;
  if (!id) {
    detail.value = null;
    return;
  }
  loadingDetail.value = true;
  try {
    detail.value = await api.get<OfficeDetail>(`/offices/${id}`);
  } catch (error) {
    detail.value = null;
    toast.failure(error, 'No se pudo cargar la oficina');
  } finally {
    loadingDetail.value = false;
  }
}

async function loadMembers(): Promise<void> {
  const id = selectedId.value;
  if (!id) {
    members.value = [];
    membersTotal.value = 0;
    return;
  }
  const seq = ++membersSeq;
  loadingMembers.value = true;
  try {
    const data = await api.get<{ items: OfficeMember[]; total: number; page: number; pageSize: number }>(
      `/offices/${id}/members`,
      {
        q: membersQuery.value.trim() || undefined,
        page: membersPage.value,
        pageSize: membersPageSize,
      },
    );
    if (seq !== membersSeq) return;
    members.value = data.items;
    membersTotal.value = data.total;
  } catch (error) {
    if (seq !== membersSeq) return;
    members.value = [];
    membersTotal.value = 0;
    toast.failure(error, 'No se pudieron cargar los miembros');
  } finally {
    if (seq === membersSeq) loadingMembers.value = false;
  }
}

async function loadUsers(): Promise<void> {
  if (loadingUsers.value) return;
  loadingUsers.value = true;
  try {
    const data = await api.get<{ items: UserMenuAssignment[] }>('/menus/users');
    users.value = data.items;
  } catch (error) {
    toast.failure(error, 'No se pudo cargar la lista de usuarios');
  } finally {
    loadingUsers.value = false;
  }
}

async function refreshAll(): Promise<void> {
  await Promise.all([loadOffices(), loadDetail(), loadMembers(), loadUsers()]);
}

watch(selectedId, () => {
  membersPage.value = 1;
  membersQuery.value = '';
  editing.value = false;
  void loadDetail();
  void loadMembers();
});

watch(includeInactive, () => void loadOffices());

watch(membersPage, () => void loadMembers());

watch(membersQuery, () => {
  window.clearTimeout(membersTimer);
  membersTimer = window.setTimeout(() => {
    membersPage.value = 1;
    void loadMembers();
  }, 280);
});

function selectOffice(id: string): void {
  if (selectedId.value === id) return;
  selectedId.value = id;
}

async function createOffice(): Promise<void> {
  const name = createName.value.trim();
  if (!name || creating.value) return;
  creating.value = true;
  try {
    await api.post('/offices', { name, description: createDescription.value.trim() });
    toast.success('Oficina creada');
    createName.value = '';
    createDescription.value = '';
    createOpen.value = false;
    await loadOffices();
    const created = offices.value.find((office) => office.name.toLowerCase() === name.toLowerCase());
    if (created) selectedId.value = created.id;
  } catch (error) {
    toast.failure(error, 'No se pudo crear la oficina');
  } finally {
    creating.value = false;
  }
}

function startEdit(): void {
  if (!detail.value) return;
  editName.value = detail.value.name;
  editDescription.value = detail.value.description;
  editing.value = true;
}

async function saveEdit(): Promise<void> {
  const office = detail.value;
  const name = editName.value.trim();
  if (!office || !name || savingEdit.value) return;
  savingEdit.value = true;
  try {
    await api.patch(`/offices/${office.id}`, {
      name,
      description: editDescription.value.trim(),
    });
    toast.success('Oficina actualizada');
    editing.value = false;
    await Promise.all([loadOffices(), loadDetail()]);
  } catch (error) {
    toast.failure(error, 'No se pudo actualizar la oficina');
  } finally {
    savingEdit.value = false;
  }
}

async function toggleActive(): Promise<void> {
  const office = detail.value;
  if (!office || togglingActive.value) return;
  if (office.isActive && deactivateBlocked.value) {
    toast.warning('Quita primero los miembros de la oficina para poder desactivarla.');
    return;
  }
  const action = office.isActive ? 'desactivar' : 'reactivar';
  if (!window.confirm(`¿Quieres ${action} la oficina «${office.name}»?`)) return;
  togglingActive.value = true;
  try {
    await api.patch(`/offices/${office.id}`, { isActive: !office.isActive });
    toast.success(office.isActive ? 'Oficina desactivada' : 'Oficina reactivada');
    await Promise.all([loadOffices(), loadDetail()]);
  } catch (error) {
    toast.failure(error, `No se pudo ${action} la oficina`);
  } finally {
    togglingActive.value = false;
  }
}

async function removeMember(member: OfficeMember): Promise<void> {
  const office = detail.value;
  if (!office) return;
  if (!window.confirm(`¿Quitar a ${member.name} de «${office.name}»?`)) return;
  try {
    await api.del(`/offices/${office.id}/members/${member.id}`);
    toast.success(`${member.name} ya no pertenece a la oficina`);
    await refreshAll();
  } catch (error) {
    toast.failure(error, 'No se pudo quitar el miembro');
  }
}

async function removeSigner(signer: OfficeMember): Promise<void> {
  const office = detail.value;
  if (!office) return;
  if (!window.confirm(`¿Retirar la designación de firma de ${signer.name}?`)) return;
  try {
    await api.del(`/offices/${office.id}/signers/${signer.id}`);
    toast.success('Designación de firma retirada');
    await refreshAll();
  } catch (error) {
    toast.failure(error, 'No se pudo retirar la designación');
  }
}

async function removeBackup(signer: OfficeMember): Promise<void> {
  const office = detail.value;
  if (!office) return;
  if (!window.confirm(`¿Retirar a ${signer.name} de los respaldos globales?`)) return;
  try {
    await api.del(`/offices/backups/${signer.id}`);
    toast.success('Respaldo global retirado');
    await refreshAll();
  } catch (error) {
    toast.failure(error, 'No se pudo retirar el respaldo');
  }
}

function openPicker(mode: PickerMode): void {
  if (!detail.value) return;
  pickerMode.value = mode;
  pickerQuery.value = '';
  pickerSelected.value = [];
  if (users.value.length === 0) void loadUsers();
}

function closePicker(): void {
  pickerMode.value = null;
  pickerSelected.value = [];
  pickerQuery.value = '';
}

function togglePicker(userId: string): void {
  pickerSelected.value = pickerSelected.value.includes(userId)
    ? pickerSelected.value.filter((id) => id !== userId)
    : [...pickerSelected.value, userId];
}

async function submitPicker(): Promise<void> {
  const office = detail.value;
  const mode = pickerMode.value;
  if (!office || !mode || pickerSelected.value.length === 0 || pickerSaving.value) return;
  pickerSaving.value = true;
  try {
    if (mode === 'members') {
      await api.post(`/offices/${office.id}/members`, { userIds: pickerSelected.value });
      toast.success('Miembros añadidos');
    } else if (mode === 'signers') {
      await api.post(`/offices/${office.id}/signers`, { userIds: pickerSelected.value });
      toast.success('Responsables de firma designados');
    } else {
      await api.post('/offices/backups', { userIds: pickerSelected.value });
      toast.success('Respaldos globales designados');
    }
    closePicker();
    await refreshAll();
  } catch (error) {
    toast.failure(error, 'No se pudieron guardar los cambios');
  } finally {
    pickerSaving.value = false;
  }
}

onMounted(async () => {
  await loadOffices();
  void loadUsers();
  if (selectedId.value) {
    await Promise.all([loadDetail(), loadMembers()]);
  }
});
</script>

<template>
  <AppShell>
    <PageHeader
      title="Oficinas"
      subtitle="Agrupa personas y designa quién firma los envíos de cada oficina."
    />

    <div class="mx-auto max-w-[1220px] px-5 pb-14 pt-2 sm:px-8">
      <div class="grid gap-4 lg:grid-cols-[320px_minmax(0,1fr)] lg:items-start">
        <!-- Lista de oficinas -->
        <section class="card p-4 lg:sticky lg:top-4">
          <div class="flex items-center justify-between gap-2">
            <div class="flex items-center gap-2">
              <Building2 class="size-4 text-ink-muted" />
              <h2 class="text-[15px] font-semibold">Oficinas</h2>
            </div>
            <button
              type="button"
              class="btn btn-outline btn-sm !px-2"
              title="Nueva oficina"
              @click="createOpen = !createOpen"
            >
              <Plus class="size-3.5" />
            </button>
          </div>

          <div v-if="createOpen" class="mt-3 rounded-lg border border-hairline bg-surface-muted/50 p-3">
            <form class="space-y-2" @submit.prevent="createOffice">
              <input
                v-model="createName"
                class="field"
                maxlength="120"
                placeholder="Nombre de la oficina"
                aria-label="Nombre de la oficina"
              />
              <input
                v-model="createDescription"
                class="field"
                maxlength="240"
                placeholder="Descripción (opcional)"
                aria-label="Descripción de la oficina"
              />
              <div class="flex justify-end gap-1.5">
                <button type="button" class="btn btn-ghost btn-sm" @click="createOpen = false">
                  Cancelar
                </button>
                <button type="submit" class="btn btn-primary btn-sm" :disabled="creating || !createName.trim()">
                  <component :is="creating ? Loader2 : Plus" :class="['size-3.5', creating ? 'animate-spin' : '']" />
                  Crear
                </button>
              </div>
            </form>
          </div>

          <label class="relative mt-3 block">
            <Search class="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-ink-subtle" />
            <input
              v-model="listSearch"
              class="field pl-8"
              type="search"
              placeholder="Buscar oficina…"
              aria-label="Buscar oficina"
            />
          </label>

          <label class="mt-2 flex cursor-pointer items-center gap-2 text-[12.5px] text-ink-muted">
            <input v-model="includeInactive" type="checkbox" class="size-4 accent-[var(--color-accent)]" />
            Mostrar inactivas
          </label>

          <div v-if="loadingList" class="grid place-items-center py-10">
            <Loader2 class="size-5 animate-spin text-ink-subtle" />
          </div>

          <p v-else-if="listError" class="mt-4 rounded-lg bg-danger-soft px-3 py-2.5 text-[12.5px] text-danger">
            {{ listError }}
          </p>

          <EmptyState
            v-else-if="filteredOffices.length === 0"
            :icon="Building2"
            title="Sin oficinas"
            description="Crea la primera oficina para agrupar personas."
            class="mt-4"
          />

          <ul v-else class="mt-3 space-y-1">
            <li v-for="office in filteredOffices" :key="office.id">
              <button
                type="button"
                :class="[
                  'flex w-full items-start gap-2.5 rounded-lg border px-2.5 py-2 text-left transition-colors',
                  office.id === selectedId
                    ? 'border-accent/30 bg-accent-soft/60'
                    : 'border-transparent hover:bg-surface-hover',
                ]"
                @click="selectOffice(office.id)"
              >
                <span
                  :class="[
                    'mt-0.5 grid size-7 shrink-0 place-items-center rounded-md',
                    office.isActive ? 'bg-accent-soft text-accent' : 'bg-surface-hover text-ink-subtle',
                  ]"
                >
                  <Building2 class="size-3.5" />
                </span>
                <span class="min-w-0 flex-1">
                  <span class="flex flex-wrap items-center gap-1.5">
                    <span class="truncate text-[13.5px] font-medium text-ink">{{ office.name }}</span>
                    <span v-if="!office.isActive" class="chip !bg-surface-hover !text-ink-subtle">Inactiva</span>
                  </span>
                  <span class="mt-0.5 block text-[12px] text-ink-muted">
                    {{ office.memberCount }} miembro{{ office.memberCount === 1 ? '' : 's' }}
                    · {{ office.signerCount }} firmante{{ office.signerCount === 1 ? '' : 's' }}
                  </span>
                </span>
              </button>
            </li>
          </ul>
        </section>

        <!-- Detalle -->
        <section class="min-w-0">
          <div v-if="!selectedId" class="card px-6 py-12 text-center">
            <Building2 class="mx-auto size-8 text-ink-subtle" />
            <p class="mt-3 text-[14px] font-medium text-ink">Selecciona o crea una oficina</p>
            <p class="text-description mt-1">Aquí podrás gestionar sus miembros y responsables de firma.</p>
          </div>

          <div v-else-if="loadingDetail && !detail" class="card grid place-items-center py-16">
            <Loader2 class="size-6 animate-spin text-ink-subtle" />
          </div>

          <template v-else-if="detail">
            <!-- Cabecera -->
            <section class="card p-5">
              <div class="flex flex-wrap items-start justify-between gap-3">
                <div class="min-w-0 flex-1">
                  <div class="flex flex-wrap items-center gap-2">
                    <h2 class="truncate text-[19px] font-semibold tracking-tight text-ink">
                      {{ detail.name }}
                    </h2>
                    <span
                      :class="[
                        'chip',
                        detail.isActive ? '!bg-success-soft !text-success' : '!bg-surface-hover !text-ink-subtle',
                      ]"
                    >
                      {{ detail.isActive ? 'Activa' : 'Inactiva' }}
                    </span>
                  </div>
                  <p class="text-description mt-1">
                    {{ detail.description || 'Sin descripción.' }}
                  </p>
                  <p class="mt-2 text-[12px] text-ink-subtle">
                    {{ detail.memberCount }} miembro{{ detail.memberCount === 1 ? '' : 's' }}
                    · {{ detail.signerCount }} responsable{{ detail.signerCount === 1 ? '' : 'es' }} de firma
                    · {{ detail.backupSigners.length }} respaldo{{ detail.backupSigners.length === 1 ? '' : 's' }} global{{ detail.backupSigners.length === 1 ? '' : 'es' }}
                  </p>
                </div>

                <div class="flex flex-wrap items-center gap-2">
                  <button type="button" class="btn btn-outline btn-sm" @click="startEdit">
                    <Pencil class="size-3.5" />
                    Editar
                  </button>
                  <button
                    type="button"
                    class="btn btn-outline btn-sm"
                    :disabled="togglingActive || (detail.isActive && deactivateBlocked)"
                    :title="
                      deactivateBlocked
                        ? 'Quita primero los miembros para poder desactivar la oficina'
                        : undefined
                    "
                    @click="toggleActive"
                  >
                    <component :is="togglingActive ? Loader2 : X" :class="['size-3.5', togglingActive ? 'animate-spin' : '']" />
                    {{ detail.isActive ? 'Desactivar' : 'Reactivar' }}
                  </button>
                </div>
              </div>

              <p
                v-if="deactivateBlocked"
                class="mt-3 rounded-lg bg-warning-soft px-3 py-2 text-[12px] leading-relaxed text-warning"
              >
                No se puede desactivar mientras tenga miembros. Quita a las {{ detail.memberCount }}
                persona{{ detail.memberCount === 1 ? '' : 's' }} o asígnalas a otra oficina.
                Tampoco se puede desactivar si tiene solicitudes de firma pendientes.
              </p>

              <form v-if="editing" class="mt-4 space-y-3 border-t border-hairline pt-4" @submit.prevent="saveEdit">
                <div>
                  <label class="label" for="office-name">Nombre</label>
                  <input id="office-name" v-model="editName" class="field" maxlength="120" />
                </div>
                <div>
                  <label class="label" for="office-description">Descripción</label>
                  <input id="office-description" v-model="editDescription" class="field" maxlength="240" />
                </div>
                <div class="flex justify-end gap-2">
                  <button type="button" class="btn btn-ghost" @click="editing = false">Cancelar</button>
                  <button type="submit" class="btn btn-primary" :disabled="savingEdit || !editName.trim()">
                    <component :is="savingEdit ? Loader2 : Check" :class="['size-4', savingEdit ? 'animate-spin' : '']" />
                    Guardar
                  </button>
                </div>
              </form>
            </section>

            <!-- Miembros -->
            <section class="card mt-4 p-5">
              <header class="flex flex-wrap items-center justify-between gap-2">
                <div class="flex items-center gap-2">
                  <Users class="size-4 text-ink-muted" />
                  <h3 class="text-[14px] font-semibold">Miembros</h3>
                  <span class="chip">{{ detail.memberCount }}</span>
                </div>
                <button type="button" class="btn btn-outline btn-sm" @click="openPicker('members')">
                  <UserPlus class="size-3.5" />
                  Añadir miembros
                </button>
              </header>

              <label class="relative mt-3 block">
                <Search class="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-ink-subtle" />
                <input
                  v-model="membersQuery"
                  class="field pl-8"
                  type="search"
                  placeholder="Buscar miembro por nombre o correo…"
                  aria-label="Buscar miembro"
                />
              </label>

              <div v-if="loadingMembers" class="grid place-items-center py-8">
                <Loader2 class="size-5 animate-spin text-ink-subtle" />
              </div>

              <p v-else-if="members.length === 0" class="mt-3 rounded-lg bg-surface-muted px-3 py-3 text-[13px] text-ink-muted">
                {{ membersQuery.trim() ? 'No hay miembros que coincidan con la búsqueda.' : 'Esta oficina aún no tiene miembros.' }}
              </p>

              <ul v-else class="mt-2 divide-y divide-hairline">
                <li v-for="member in members" :key="member.id" class="flex flex-wrap items-center gap-2.5 py-2.5">
                  <UserAvatar :name="member.name" :src="member.avatarUrl" size="sm" />
                  <div class="min-w-0 flex-1">
                    <p class="truncate text-[13.5px] font-medium text-ink">{{ member.name }}</p>
                    <p v-if="member.email" class="truncate text-[12px] text-ink-subtle">{{ member.email }}</p>
                  </div>
                  <span v-if="member.isSigner" class="chip !bg-accent-soft !text-accent">
                    <ShieldCheck class="size-3" />
                    Firma
                  </span>
                  <span v-if="member.isBackupSigner" class="chip">Respaldo</span>
                  <button
                    type="button"
                    class="btn btn-ghost btn-sm !px-2 text-ink-muted hover:text-danger"
                    :title="`Quitar a ${member.name} de la oficina`"
                    @click="removeMember(member)"
                  >
                    <UserMinus class="size-4" />
                  </button>
                </li>
              </ul>

              <div v-if="memberPages > 1" class="mt-3 flex items-center justify-between">
                <p class="text-[12.5px] text-ink-muted">Página {{ membersPage }} de {{ memberPages }}</p>
                <div class="flex gap-1.5">
                  <button
                    type="button"
                    class="btn btn-outline btn-sm !px-2"
                    :disabled="membersPage <= 1"
                    aria-label="Página anterior"
                    @click="membersPage -= 1"
                  >
                    <ChevronLeft class="size-4" />
                  </button>
                  <button
                    type="button"
                    class="btn btn-outline btn-sm !px-2"
                    :disabled="membersPage >= memberPages"
                    aria-label="Página siguiente"
                    @click="membersPage += 1"
                  >
                    <ChevronRight class="size-4" />
                  </button>
                </div>
              </div>
            </section>

            <!-- Responsables de firma -->
            <section class="card mt-4 p-5">
              <header class="flex flex-wrap items-center justify-between gap-2">
                <div class="flex items-center gap-2">
                  <ShieldCheck class="size-4 text-ink-muted" />
                  <h3 class="text-[14px] font-semibold">Responsables de firma</h3>
                </div>
                <button type="button" class="btn btn-outline btn-sm" @click="openPicker('signers')">
                  <Plus class="size-3.5" />
                  Designar firmantes
                </button>
              </header>
              <p class="text-description mt-1">
                Recibirán los envíos de esta oficina para firmarlos desde la app móvil.
              </p>

              <p v-if="detail.signers.length === 0" class="mt-3 rounded-lg bg-surface-muted px-3 py-3 text-[13px] text-ink-muted">
                Esta oficina no tiene responsables de firma. Si alguien envía desde aquí, se
                usará un respaldo global mientras haya uno disponible.
              </p>

              <ul v-else class="mt-3 divide-y divide-hairline">
                <li v-for="signer in detail.signers" :key="signer.id" class="flex flex-wrap items-start gap-2.5 py-3">
                  <UserAvatar :name="signer.name" :src="signer.avatarUrl" size="sm" />
                  <div class="min-w-0 flex-1">
                    <p class="truncate text-[13.5px] font-medium text-ink">{{ signer.name }}</p>
                    <p v-if="signer.email" class="truncate text-[12px] text-ink-subtle">{{ signer.email }}</p>
                    <p v-if="signerHistory(signer)" class="mt-0.5 text-[11.5px] text-ink-subtle">
                      {{ signerHistory(signer) }}
                    </p>
                    <p
                      v-if="signer.signBlockedReason"
                      class="mt-1 rounded-md bg-warning-soft px-2 py-1 text-[11.5px] leading-snug text-warning"
                    >
                      No puede firmar ahora: {{ signer.signBlockedReason }}
                    </p>
                  </div>
                  <button
                    type="button"
                    class="btn btn-ghost btn-sm !px-2 text-ink-muted hover:text-danger"
                    title="Retirar designación"
                    @click="removeSigner(signer)"
                  >
                    <UserMinus class="size-4" />
                  </button>
                </li>
              </ul>
            </section>

            <!-- Respaldos globales -->
            <section class="card mt-4 p-5">
              <header class="flex flex-wrap items-center justify-between gap-2">
                <div class="flex items-center gap-2">
                  <Users class="size-4 text-ink-muted" />
                  <h3 class="text-[14px] font-semibold">Respaldos globales</h3>
                </div>
                <button type="button" class="btn btn-outline btn-sm" @click="openPicker('backups')">
                  <Plus class="size-3.5" />
                  Añadir respaldo
                </button>
              </header>
              <p class="text-description mt-1">
                Firman cuando la oficina del remitente no tiene un responsable disponible.
              </p>

              <p v-if="detail.backupSigners.length === 0" class="mt-3 rounded-lg bg-surface-muted px-3 py-3 text-[13px] text-ink-muted">
                No hay respaldos globales designados.
              </p>

              <ul v-else class="mt-3 divide-y divide-hairline">
                <li v-for="signer in detail.backupSigners" :key="signer.id" class="flex flex-wrap items-start gap-2.5 py-3">
                  <UserAvatar :name="signer.name" :src="signer.avatarUrl" size="sm" />
                  <div class="min-w-0 flex-1">
                    <p class="truncate text-[13.5px] font-medium text-ink">{{ signer.name }}</p>
                    <p v-if="signer.email" class="truncate text-[12px] text-ink-subtle">{{ signer.email }}</p>
                    <p v-if="signerHistory(signer)" class="mt-0.5 text-[11.5px] text-ink-subtle">
                      {{ signerHistory(signer) }}
                    </p>
                    <p
                      v-if="signer.signBlockedReason"
                      class="mt-1 rounded-md bg-warning-soft px-2 py-1 text-[11.5px] leading-snug text-warning"
                    >
                      No puede firmar ahora: {{ signer.signBlockedReason }}
                    </p>
                  </div>
                  <button
                    type="button"
                    class="btn btn-ghost btn-sm !px-2 text-ink-muted hover:text-danger"
                    title="Retirar respaldo"
                    @click="removeBackup(signer)"
                  >
                    <UserMinus class="size-4" />
                  </button>
                </li>
              </ul>
            </section>
          </template>
        </section>
      </div>
    </div>

    <!-- Selector de personas -->
    <BaseModal
      :open="pickerMode !== null"
      :title="pickerTitle"
      :description="pickerDescription"
      size="md"
      @close="closePicker"
    >
      <div v-if="loadingUsers" class="grid place-items-center py-8">
        <Loader2 class="size-5 animate-spin text-ink-subtle" />
      </div>

      <template v-else>
        <label class="relative block">
          <Search class="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-ink-subtle" />
          <input
            v-model="pickerQuery"
            class="field pl-8"
            type="search"
            placeholder="Buscar por nombre, correo u oficina…"
            aria-label="Buscar persona"
          />
        </label>

        <p v-if="pickerCandidates.length === 0" class="mt-3 rounded-lg bg-surface-muted px-3 py-3 text-[13px] text-ink-muted">
          No hay personas disponibles para esta selección.
        </p>

        <div v-else class="mt-2 max-h-72 overflow-y-auto rounded-xl border border-hairline">
          <label
            v-for="candidate in pickerCandidates"
            :key="candidate.id"
            class="flex cursor-pointer items-center gap-2.5 border-b border-hairline px-3 py-2 last:border-b-0 hover:bg-surface-hover"
          >
            <input
              type="checkbox"
              class="size-4 accent-[var(--color-accent)]"
              :checked="pickerSelected.includes(candidate.id)"
              @change="togglePicker(candidate.id)"
            />
            <UserAvatar :name="candidate.name" :src="candidate.avatarUrl" size="sm" />
            <span class="min-w-0 flex-1">
              <span class="flex flex-wrap items-center gap-1.5">
                <span class="truncate text-[13.5px] font-medium text-ink">{{ candidate.name }}</span>
                <span v-if="candidate.isOfficeSigner" class="chip !bg-accent-soft !text-accent">Firma</span>
              </span>
              <span class="block truncate text-[12px] text-ink-subtle">{{ candidate.email }}</span>
              <span class="block truncate text-[11.5px] text-ink-subtle">
                {{ roleLabel(candidate) }}
                <template v-if="candidate.officeName"> · {{ candidate.officeName }}</template>
              </span>
            </span>
          </label>
        </div>
      </template>

      <template #footer>
        <button type="button" class="btn btn-outline" @click="closePicker">Cancelar</button>
        <button
          type="button"
          class="btn btn-primary"
          :disabled="pickerSaving || pickerSelected.length === 0"
          @click="submitPicker"
        >
          <component :is="pickerSaving ? Loader2 : Check" :class="['size-4', pickerSaving ? 'animate-spin' : '']" />
          {{ pickerSaving ? 'Guardando…' : 'Guardar' }}
        </button>
      </template>
    </BaseModal>
  </AppShell>
</template>

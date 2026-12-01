<script setup lang="ts">
import { computed, ref } from 'vue';
import type { GroupDTO } from '../../../shared/types';
import { api, ApiError } from '../api';
import AppModal from '../components/vue/AppModal.vue';
import OsBadge from '../components/vue/OsBadge.vue';
import StatusBadge from '../components/vue/StatusBadge.vue';
import { fleetDevices, fleetGroups, hydrateFleetFromCache, refreshFleet } from '../composables/useFleet';
import { useKeepAliveView } from '../composables/useKeepAliveView';
import { isSessionCurrent, runGuardedMutation, sessionEpoch } from '../composables/useSession';
import { t } from '../i18n';
import { icons } from '../icons';
import { groupToneClass } from '../lib/poll-health';
import { state, toast } from '../state';
import { deviceGroupIds, formatDate, platformMeta } from '../utils';

defineOptions({ name: 'GroupsView' });

const formModalOpen = ref(false);
const editingGroup = ref<GroupDTO | null>(null);
const formName = ref('');
const formDesc = ref('');
const formSubmitting = ref(false);

const deleteTarget = ref<GroupDTO | null>(null);
const deleting = ref(false);

const membersTarget = ref<GroupDTO | null>(null);
const memberSearch = ref('');
const memberInitialIds = ref<Set<string>>(new Set());
const memberChosenIds = ref<Set<string>>(new Set());
const membersSaving = ref(false);

function memberIdsOf(g: GroupDTO): Set<string> {
  const ids = new Set<string>(g.device_ids ?? []);
  for (const d of fleetDevices.value) {
    if (deviceGroupIds(d).includes(g.id)) ids.add(d.id);
  }
  return ids;
}

const groupCards = computed(() =>
  fleetGroups.value.map((group) => {
    const ids = memberIdsOf(group);
    const members = fleetDevices.value.filter((d) => ids.has(d.id));
    const onlineCount = members.filter((d) => d.status === 'online').length;
    const count = Math.max(group.device_count ?? 0, members.length);
    return { group, members, onlineCount, count };
  }),
);

const groupNameMap = computed(() => new Map(fleetGroups.value.map((x) => [x.id, x.name])));

const filteredDevices = computed(() => {
  const q = memberSearch.value.trim().toLowerCase();
  if (!q) return fleetDevices.value;
  return fleetDevices.value.filter((d) =>
    `${d.name} ${d.hostname ?? ''} ${d.ip_address ?? ''}`.toLowerCase().includes(q),
  );
});

async function load(silent = false) {
  const seq = keepAlive.viewSeq.value;
  try {
    await refreshFleet();
  } catch (err) {
    if (!silent && !keepAlive.isStale(seq)) {
      toast(err instanceof ApiError ? err.message : t('groups.loadFailed'), 'err');
    }
  }
}

function openGroupForm(existing?: GroupDTO) {
  editingGroup.value = existing ?? null;
  formName.value = existing?.name ?? '';
  formDesc.value = existing?.description ?? '';
  formSubmitting.value = false;
  formModalOpen.value = true;
}

async function submitGroupForm() {
  const name = formName.value.trim();
  const description = formDesc.value.trim();
  if (!name || formSubmitting.value) return;
  const target = editingGroup.value;
  const seq = keepAlive.viewSeq.value;
  formSubmitting.value = true;
  try {
    await runGuardedMutation(
      () => (target ? api.updateGroup(target.id, { name, description }) : api.createGroup({ name, description })),
      {
        isAlive: () => keepAlive.isActive.value,
        errorTitle: t('groups.opFailed'),
        onSuccess: async () => {
          toast(target ? t('groups.updated') : t('groups.created'), 'ok');
          formModalOpen.value = false;
          await load(false);
        },
      },
    );
  } finally {
    if (!keepAlive.isStale(seq)) {
      formSubmitting.value = false;
    }
  }
}

function openDeleteModal(g: GroupDTO) {
  deleteTarget.value = g;
  deleting.value = false;
}

async function confirmDeleteGroup() {
  const g = deleteTarget.value;
  if (!g || deleting.value) return;
  const seq = keepAlive.viewSeq.value;
  deleting.value = true;
  try {
    await runGuardedMutation(() => api.deleteGroup(g.id), {
      isAlive: () => keepAlive.isActive.value,
      errorTitle: t('groups.opFailed'),
      onSuccess: async () => {
        toast(t('groups.deleted', { name: g.name }), 'ok');
        deleteTarget.value = null;
        await load(false);
      },
    });
  } finally {
    if (!keepAlive.isStale(seq)) {
      deleting.value = false;
    }
  }
}

function openMembersModal(g: GroupDTO) {
  const init = memberIdsOf(g);
  membersTarget.value = g;
  memberSearch.value = '';
  memberInitialIds.value = init;
  memberChosenIds.value = new Set(init);
  membersSaving.value = false;
}

function toggleMemberDevice(id: string, checked: boolean) {
  const next = new Set(memberChosenIds.value);
  if (checked) next.add(id);
  else next.delete(id);
  memberChosenIds.value = next;
}

async function saveMembers() {
  const g = membersTarget.value;
  if (!g || membersSaving.value) return;
  const toAdd = Array.from(memberChosenIds.value).filter((id) => !memberInitialIds.value.has(id));
  const toRemove = Array.from(memberInitialIds.value).filter((id) => !memberChosenIds.value.has(id));
  const seq = keepAlive.viewSeq.value;
  const epoch = sessionEpoch.value;
  const uid = state.user?.id;
  membersSaving.value = true;
  try {
    await runGuardedMutation(
      async () => {
        if (toAdd.length) {
          await api.assignGroupDevices(g.id, toAdd);
        }
        if (toRemove.length) {
          try {
            await api.removeGroupDevices(g.id, toRemove);
          } catch (err) {
            if (
              toAdd.length &&
              !keepAlive.isStale(seq) &&
              isSessionCurrent(epoch, uid) &&
              membersTarget.value?.id === g.id
            ) {
              const nextInitial = new Set(memberInitialIds.value);
              for (const id of toAdd) nextInitial.add(id);
              memberInitialIds.value = nextInitial;
            }
            throw err;
          }
        }
      },
      {
        isAlive: () => keepAlive.isActive.value,
        errorTitle: t('groups.updateMembersFailed'),
        onSuccess: async () => {
          membersTarget.value = null;
          toast(t('groups.membersUpdated', { name: g.name }), 'ok');
          await load(false);
        },
      },
    );
  } finally {
    if (!keepAlive.isStale(seq)) {
      membersSaving.value = false;
    }
  }
}

function closeAllModals() {
  formModalOpen.value = false;
  deleteTarget.value = null;
  membersTarget.value = null;
  formSubmitting.value = false;
  deleting.value = false;
  membersSaving.value = false;
}

const keepAlive = useKeepAliveView({
  onEnter: ({ isInitial }) => {
    const hasWarm = isInitial
      ? hydrateFleetFromCache()
      : hydrateFleetFromCache() || fleetGroups.value.length > 0 || fleetDevices.value.length > 0;
    void load(hasWarm);
  },
  onLeave: () => {
    closeAllModals();
  },
});
</script>

<template>
  <div>
    <div class="page-head">
      <div>
        <h2 class="page-title">{{ t('groups.title') }}</h2>
        <div class="mut txs mt-1">{{ t('groups.subtitle') }}</div>
      </div>
      <div class="row gsm wrap">
        <button type="button" class="btn bsm bg" id="grp-refresh" @click="load(false)">
          <span style="display: inline-flex" v-html="icons.refresh()" /> {{ t('groups.refresh') }}
        </button>
        <button type="button" class="btn bsm bp" id="grp-create" @click="openGroupForm()">
          <span style="display: inline-flex" v-html="icons.plus()" /> {{ t('groups.createBtn') }}
        </button>
      </div>
    </div>

    <div v-if="!groupCards.length" class="card">
      <div class="emp-i mut">{{ t('groups.empty') }}</div>
    </div>

    <div v-else class="cards-grid">
      <div v-for="item in groupCards" :key="item.group.id" class="card ssm">
        <div class="rb">
          <div>
            <h3 class="card-title">{{ item.group.name }}</h3>
            <div class="mut txs">{{ item.group.description || t('groups.noDesc') }}</div>
          </div>
          <span class="grp-pill num" :class="groupToneClass(item.group.id)">
            {{ t('groups.hostCount', { count: item.count }) }}
          </span>
        </div>

        <div class="mut txs num">
          <template v-if="item.members.length">
            <span class="tok">{{ t('groups.onlineCount', { count: item.onlineCount }) }}</span> ·
          </template>
          {{ t('groups.createdAt', { date: formatDate(item.group.created_at).slice(0, 10) }) }}
        </div>

        <div v-if="item.members.length" class="grp-members">
          <a
            v-for="d in item.members.slice(0, 4)"
            :key="d.id"
            class="tag node-link"
            :href="`#/devices/${encodeURIComponent(d.id)}`"
          >
            <span class="dot" :class="d.status === 'online' ? 'dot-ok' : d.status === 'busy' ? 'dot-warn' : 'dot-err'" />
            <span class="truncate max-w-160">{{ d.name }}</span>
          </a>
          <span v-if="item.members.length > 4" class="tag num">+{{ item.members.length - 4 }}</span>
        </div>

        <div class="rb wrap gxs pt-1">
          <div class="row gxs">
            <button type="button" class="btn bxs ba" @click="openMembersModal(item.group)">
              <span style="display: inline-flex" v-html="icons.devices()" /> {{ t('groups.assignHosts') }}
            </button>
            <a class="btn bxs bg" :href="`#/console?group=${encodeURIComponent(item.group.id)}`">
              <span style="display: inline-flex" v-html="icons.console()" /> {{ t('groups.batchRun') }}
            </a>
          </div>
          <div class="row gxs">
            <button
              type="button"
              class="btn bxs bg"
              :title="t('groups.edit')"
              @click="openGroupForm(item.group)"
              v-html="icons.edit()"
            />
            <button
              type="button"
              class="btn bxs bg ter"
              :title="t('groups.delete')"
              @click="openDeleteModal(item.group)"
              v-html="icons.trash()"
            />
          </div>
        </div>
      </div>
    </div>

    <AppModal
      :open="formModalOpen"
      :title="editingGroup ? t('groups.editModalTitle', { name: editingGroup.name }) : t('groups.createModalTitle')"
      @close="formModalOpen = false"
    >
      <form id="grp-form" class="smd" @submit.prevent="submitGroupForm">
        <div class="field">
          <label for="gf-name">{{ t('groups.nameLabel') }}</label>
          <input
            id="gf-name"
            v-model="formName"
            class="input"
            type="text"
            required
            maxlength="80"
            :placeholder="t('groups.namePlaceholder')"
          />
        </div>
        <div class="field">
          <label for="gf-desc">{{ t('groups.descLabel') }}</label>
          <textarea
            id="gf-desc"
            v-model="formDesc"
            class="input"
            rows="3"
            :placeholder="t('groups.descPlaceholder')"
          />
        </div>
      </form>
      <template #footer>
        <button type="button" class="btn bg" @click="formModalOpen = false">{{ t('groups.cancel') }}</button>
        <button type="submit" form="grp-form" class="btn bp" :disabled="formSubmitting">
          {{ editingGroup ? t('groups.saveChanges') : t('groups.createNow') }}
        </button>
      </template>
    </AppModal>

    <AppModal
      :open="Boolean(deleteTarget)"
      :title="t('groups.deleteModalTitle')"
      @close="deleteTarget = null"
    >
      <p v-if="deleteTarget">
        {{ t('groups.deleteConfirmPrefix') }}<strong>{{ deleteTarget.name }}</strong>{{ t('groups.deleteConfirmSuffix') }}
      </p>
      <template #footer>
        <button type="button" class="btn bg" @click="deleteTarget = null">{{ t('groups.cancel') }}</button>
        <button type="button" class="btn be" :disabled="deleting" @click="confirmDeleteGroup">
          {{ t('groups.confirmDelete') }}
        </button>
      </template>
    </AppModal>

    <AppModal
      :open="Boolean(membersTarget)"
      :title="membersTarget ? t('groups.membersModalTitle', { name: membersTarget.name }) : ''"
      wide
      @close="membersTarget = null"
    >
      <div class="ssm">
        <input
          id="gm-search"
          v-model="memberSearch"
          class="input ism"
          type="search"
          :placeholder="t('groups.searchHostsPlaceholder')"
        />
        <div id="gm-list" class="target-list max-h-340">
          <div v-if="!filteredDevices.length" class="mut txs p-2">{{ t('groups.noMatchedHosts') }}</div>
          <label
            v-for="d in filteredDevices"
            :key="d.id"
            class="target-item"
            :class="{ selected: memberChosenIds.has(d.id) }"
          >
            <input
              type="checkbox"
              class="gm-chk"
              :checked="memberChosenIds.has(d.id)"
              @change="toggleMemberDevice(d.id, ($event.target as HTMLInputElement).checked)"
            />
            <div class="rb flex-1 gsm wrap">
              <div>
                <strong>{{ d.name }}</strong>
                <span class="mut txs mono">{{ d.ip_address || d.hostname || '' }}</span>
                <div v-if="deviceGroupIds(d).length" class="grp-members mt-1">
                  <span
                    v-for="gid in deviceGroupIds(d)"
                    :key="gid"
                    class="grp-pill"
                    :class="groupToneClass(gid)"
                  >
                    {{ groupNameMap.get(gid) ?? gid }}
                  </span>
                </div>
              </div>
              <div class="row gxs">
                <span class="plat-pill" :class="`plat-${platformMeta(d.platform).key}`">
                  <OsBadge :platform="d.platform" size="sm" />
                  <span>{{ platformMeta(d.platform).label }}</span>
                </span>
                <StatusBadge :status="d.status" />
              </div>
            </div>
          </label>
        </div>
      </div>
      <template #footer>
        <button type="button" class="btn bg" @click="membersTarget = null">{{ t('groups.cancel') }}</button>
        <button type="button" class="btn bp" id="gm-save" :disabled="membersSaving" @click="saveMembers">
          {{ t('groups.saveMembers') }}
        </button>
      </template>
    </AppModal>
  </div>
</template>

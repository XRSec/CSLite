<script setup lang="ts">
import { computed, onBeforeUnmount, onDeactivated, ref, watch } from 'vue';
import { UserRole, type ApiKeyDTO, type UserDTO } from '../../../../shared/types';
import { t } from '../../i18n';
import { icons } from '../../icons';
import { copyText } from '../../state';
import AppModal from './AppModal.vue';
import CustomSelect from './CustomSelect.vue';

defineOptions({ name: 'SettingsModals' });

const props = defineProps<{
  mintedKeyOpen: boolean;
  mintedApiKey: string;
  revokeTarget: ApiKeyDTO | null;
  revokingKey: boolean;
  newUserOpen: boolean;
  creatingUser: boolean;
  deleteUserTarget: UserDTO | null;
  deletingUser: boolean;
}>();

const emit = defineEmits<{
  'close:mintedKey': [];
  'close:revoke': [];
  'confirm:revoke': [];
  'close:newUser': [];
  'submit:newUser': [payload: { username: string; email: string; password: string; role: number }];
  'close:deleteUser': [];
  'confirm:deleteUser': [];
}>();

const roleOpts = computed<Array<[string, string]>>(() => [
  ['0', t('settings.roleRegular')],
  ['1', t('settings.roleAdmin')],
]);

const mintedCopied = ref(false);
let copyTimer: ReturnType<typeof setTimeout> | null = null;

const nuUser = ref('');
const nuEmail = ref('');
const nuPass = ref('');
const nuRole = ref('0');

function clearTimers(): void {
  if (copyTimer) {
    clearTimeout(copyTimer);
    copyTimer = null;
  }
}

watch(
  () => props.mintedKeyOpen,
  (open) => {
    mintedCopied.value = false;
    if (!open) clearTimers();
  },
);

watch(
  () => props.newUserOpen,
  (open) => {
    if (open) {
      nuUser.value = '';
      nuEmail.value = '';
      nuPass.value = '';
      nuRole.value = '0';
    }
  },
);

function copyMintedKey(fromPre = false): void {
  if (!props.mintedApiKey) return;
  if (fromPre) {
    const sel = window.getSelection?.()?.toString() ?? '';
    if (sel && sel.length < props.mintedApiKey.length) return;
  }
  void copyText(props.mintedApiKey, t('settings.copiedApiKey'));
  mintedCopied.value = true;
  clearTimers();
  copyTimer = setTimeout(() => {
    mintedCopied.value = false;
    copyTimer = null;
  }, 900);
}

function handleCreateUser(): void {
  if (props.creatingUser) return;
  emit('submit:newUser', {
    username: nuUser.value.trim(),
    email: nuEmail.value.trim(),
    password: nuPass.value,
    role: Number(nuRole.value),
  });
}

onDeactivated(clearTimers);
onBeforeUnmount(clearTimers);
</script>

<template>
  <!-- Minted API Key Modal -->
  <AppModal
    :open="mintedKeyOpen"
    :title="t('settings.mintedKeyTitle')"
    @close="emit('close:mintedKey')"
  >
    <div class="ssm">
      <div class="alert alert-warn">{{ t('settings.mintedKeyWarn') }}</div>
      <div class="code-box" data-vue-codebox :class="{ 'is-copied': mintedCopied }">
        <button
          id="ak-copy"
          type="button"
          class="btn bxs code-copy"
          @click="copyMintedKey(false)"
        >
          <template v-if="mintedCopied">{{ t('settings.copiedBadge') }}</template>
          <template v-else><span v-html="icons.copy()" /> {{ t('settings.copy') }}</template>
        </button>
        <pre
          class="code-pre"
          :title="t('settings.clickToCopy')"
          @click="copyMintedKey(true)"
          @dblclick.prevent="copyMintedKey(false)"
        ><code>{{ mintedApiKey }}</code></pre>
      </div>
    </div>
    <template #footer>
      <button type="button" class="btn bp" @click="emit('close:mintedKey')">{{ t('settings.done') }}</button>
    </template>
  </AppModal>

  <!-- Revoke API Key Confirm Modal -->
  <AppModal
    :open="Boolean(revokeTarget)"
    :title="t('settings.revokeKeyTitle')"
    @close="emit('close:revoke')"
  >
    <p v-if="revokeTarget && (revokeTarget.device_name || revokeTarget.device_id)">
      {{ t('settings.revokeBoundMsg', { device: revokeTarget.device_name || revokeTarget.device_id || '' }) }}
    </p>
    <p v-else>{{ t('settings.revokeGlobalMsg') }}</p>
    <template #footer>
      <button type="button" class="btn bg" @click="emit('close:revoke')">{{ t('settings.cancel') }}</button>
      <button
        type="button"
        class="btn be"
        :disabled="revokingKey"
        @click="emit('confirm:revoke')"
      >
        {{ t('settings.confirmRevoke') }}
      </button>
    </template>
  </AppModal>

  <!-- New User Modal -->
  <AppModal
    :open="newUserOpen"
    :title="t('settings.newUserTitle')"
    @close="emit('close:newUser')"
  >
    <form id="nu-form" class="smd" @submit.prevent="handleCreateUser">
      <div class="field">
        <label for="nu-user">{{ t('settings.username') }}</label>
        <input
          id="nu-user"
          v-model="nuUser"
          class="input"
          type="text"
          required
          minlength="3"
          maxlength="50"
        >
      </div>
      <div class="field">
        <label for="nu-email">{{ t('settings.email') }}</label>
        <input
          id="nu-email"
          v-model="nuEmail"
          class="input"
          type="email"
          placeholder="operator@example.com"
        >
      </div>
      <div class="field">
        <label for="nu-pass">{{ t('settings.password') }}</label>
        <input
          id="nu-pass"
          v-model="nuPass"
          class="input"
          type="password"
          required
          minlength="6"
        >
      </div>
      <div class="field">
        <label for="nu-role">{{ t('settings.colRole') }}</label>
        <CustomSelect
          id="nu-role"
          v-model="nuRole"
          :options="roleOpts"
          size="full"
        />
      </div>
    </form>
    <template #footer>
      <button type="button" class="btn bg" @click="emit('close:newUser')">{{ t('settings.cancel') }}</button>
      <button
        type="submit"
        form="nu-form"
        class="btn bp"
        :disabled="creatingUser"
      >
        {{ t('settings.createUser') }}
      </button>
    </template>
  </AppModal>

  <!-- Delete User Confirm Modal -->
  <AppModal
    :open="Boolean(deleteUserTarget)"
    :title="deleteUserTarget?.role === UserRole.ADMIN ? t('settings.deleteAdminTitle') : t('settings.deleteUserTitle')"
    @close="emit('close:deleteUser')"
  >
    <template v-if="deleteUserTarget?.role === UserRole.ADMIN">
      <p>{{ t('settings.deleteAdminConfirmPrefix') }}<strong>{{ deleteUserTarget.username }}</strong>{{ t('settings.deleteAdminConfirmSuffix') }}</p>
      <p class="mut txs mt-1">
        {{ t('settings.deleteAdminNote') }}
      </p>
    </template>
    <template v-else-if="deleteUserTarget">
      <p>{{ t('settings.deleteUserConfirmPrefix') }}<strong>{{ deleteUserTarget.username }}</strong>{{ t('settings.deleteUserConfirmSuffix') }}</p>
      <p class="mut txs mt-1">
        {{ t('settings.deleteUserNote') }}
      </p>
    </template>
    <template #footer>
      <button type="button" class="btn bg" @click="emit('close:deleteUser')">{{ t('settings.cancel') }}</button>
      <button
        type="button"
        class="btn be"
        :disabled="deletingUser"
        @click="emit('confirm:deleteUser')"
      >
        {{ t('settings.confirmDelete') }}
      </button>
    </template>
  </AppModal>
</template>

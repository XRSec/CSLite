<script setup lang="ts">
import { onBeforeUnmount, onDeactivated, ref, watch } from 'vue';
import { UserRole, type ApiKeyDTO, type UserDTO } from '../../../../shared/types';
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

const ROLE_OPTS: Array<[string, string]> = [
  ['0', '普通成员'],
  ['1', '管理员'],
];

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
  void copyText(props.mintedApiKey, '已复制 API Key');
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
    title="API Key 已生成 — 请立即复制"
    @close="emit('close:mintedKey')"
  >
    <div class="ssm">
      <div class="alert alert-warn">此明文仅展示这一次，关闭后无法找回。</div>
      <div class="code-box" data-vue-codebox :class="{ 'is-copied': mintedCopied }">
        <button
          id="ak-copy"
          type="button"
          class="btn bxs code-copy"
          @click="copyMintedKey(false)"
        >
          <template v-if="mintedCopied">✓ 已复制</template>
          <template v-else><span v-html="icons.copy()" /> 复制</template>
        </button>
        <pre
          class="code-pre"
          title="点击或双击复制"
          @click="copyMintedKey(true)"
          @dblclick.prevent="copyMintedKey(false)"
        ><code>{{ mintedApiKey }}</code></pre>
      </div>
    </div>
    <template #footer>
      <button type="button" class="btn bp" @click="emit('close:mintedKey')">完成</button>
    </template>
  </AppModal>

  <!-- Revoke API Key Confirm Modal -->
  <AppModal
    :open="Boolean(revokeTarget)"
    title="吊销 API Key"
    @close="emit('close:revoke')"
  >
    <p v-if="revokeTarget && (revokeTarget.device_name || revokeTarget.device_id)">
      吊销后仅绑定主机 "{{ revokeTarget.device_name || revokeTarget.device_id }}" 失去认证权限，可在主机“安装命令”中重新签发。
    </p>
    <p v-else>吊销后使用该密钥的探针将立即失去认证权限，确定继续吗？</p>
    <template #footer>
      <button type="button" class="btn bg" @click="emit('close:revoke')">取消</button>
      <button
        type="button"
        class="btn be"
        :disabled="revokingKey"
        @click="emit('confirm:revoke')"
      >
        确认吊销
      </button>
    </template>
  </AppModal>

  <!-- New User Modal -->
  <AppModal
    :open="newUserOpen"
    title="新增用户账号"
    @close="emit('close:newUser')"
  >
    <form id="nu-form" class="smd" @submit.prevent="handleCreateUser">
      <div class="field">
        <label for="nu-user">用户名</label>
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
        <label for="nu-email">邮箱</label>
        <input
          id="nu-email"
          v-model="nuEmail"
          class="input"
          type="email"
          placeholder="operator@example.com"
        >
      </div>
      <div class="field">
        <label for="nu-pass">密码</label>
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
        <label for="nu-role">角色</label>
        <CustomSelect
          id="nu-role"
          v-model="nuRole"
          :options="ROLE_OPTS"
          size="full"
        />
      </div>
    </form>
    <template #footer>
      <button type="button" class="btn bg" @click="emit('close:newUser')">取消</button>
      <button
        type="submit"
        form="nu-form"
        class="btn bp"
        :disabled="creatingUser"
      >
        创建用户
      </button>
    </template>
  </AppModal>

  <!-- Delete User Confirm Modal -->
  <AppModal
    :open="Boolean(deleteUserTarget)"
    :title="deleteUserTarget?.role === UserRole.ADMIN ? '删除管理员' : '删除用户'"
    @close="emit('close:deleteUser')"
  >
    <template v-if="deleteUserTarget?.role === UserRole.ADMIN">
      <p>确定删除管理员 <strong>{{ deleteUserTarget.username }}</strong> 吗？</p>
      <p class="mut txs mt-1">
        删除管理员后，其名下探针 API Keys、主机与分组将自动移交至当前管理员名下，已部署探针不会断联。
      </p>
    </template>
    <template v-else-if="deleteUserTarget">
      <p>确定删除用户 <strong>{{ deleteUserTarget.username }}</strong> 吗？</p>
      <p class="mut txs mt-1">
        其名下主机与分组将移交至当前管理员，个人 API Keys 将被吊销。
      </p>
    </template>
    <template #footer>
      <button type="button" class="btn bg" @click="emit('close:deleteUser')">取消</button>
      <button
        type="button"
        class="btn be"
        :disabled="deletingUser"
        @click="emit('confirm:deleteUser')"
      >
        确认删除
      </button>
    </template>
  </AppModal>
</template>

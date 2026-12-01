<script setup lang="ts">
import { computed, nextTick, ref } from 'vue';
import type { RedeemAuthCodeResponse } from '../../../shared/types';
import { api, ApiError } from '../api';
import CodeBox from '../components/vue/CodeBox.vue';
import { useKeepAliveView } from '../composables/useKeepAliveView';
import { loginWithPassword } from '../composables/useSession';
import { icons } from '../icons';
import { navigate } from '../router';
import { state, themeLabel, toast, toggleTheme } from '../state';

defineOptions({ name: 'LoginView' });

const mode = ref<'account' | 'code'>('account');
const errorMsg = ref('');
const loading = ref(false);
const redeemed = ref<RedeemAuthCodeResponse | null>(null);

const username = ref('');
const password = ref('');
const authCode = ref('');

const userInputRef = ref<HTMLInputElement | null>(null);
const passInputRef = ref<HTMLInputElement | null>(null);
const codeInputRef = ref<HTMLInputElement | null>(null);

let authReqSeq = 0;

function bumpAuthSeq(): number {
  return ++authReqSeq;
}

const keepAlive = useKeepAliveView({
  onEnter: () => {
    errorMsg.value = '';
    loading.value = false;
    password.value = '';
    redeemed.value = null;
    focusActiveInput();
  },
  onLeave: () => {
    bumpAuthSeq();
    loading.value = false;
  },
});

const windowHost = typeof window !== 'undefined' ? window.location.host : '';

const themeIconSvg = computed(() =>
  state.theme === 'light' ? icons.sun() : state.theme === 'system' ? icons.monitor() : icons.moon(),
);

function focusActiveInput() {
  void nextTick(() => {
    if (mode.value === 'account') userInputRef.value?.focus();
    else codeInputRef.value?.focus();
  });
}

function switchMode(nextMode: 'account' | 'code') {
  if (nextMode !== mode.value) {
    bumpAuthSeq();
    mode.value = nextMode;
    errorMsg.value = '';
    loading.value = false;
    focusActiveInput();
  }
}

function fillDemo() {
  username.value = 'admin';
  password.value = 'admin';
  passInputRef.value?.focus();
}

async function submitAccount() {
  if (loading.value) return;
  const seq = bumpAuthSeq();
  errorMsg.value = '';
  loading.value = true;
  try {
    const user = await loginWithPassword(username.value, password.value);
    if (seq !== authReqSeq || !keepAlive.isActive.value) return;
    toast(`欢迎回来，${user.username}`, 'ok');
    navigate('/');
  } catch (err) {
    if (seq !== authReqSeq || !keepAlive.isActive.value) return;
    errorMsg.value = err instanceof ApiError ? err.message : '登录失败';
  } finally {
    if (seq === authReqSeq) {
      loading.value = false;
    }
  }
}

async function submitCode() {
  if (loading.value) return;
  const seq = bumpAuthSeq();
  const raw = authCode.value.trim();
  errorMsg.value = '';
  loading.value = true;
  try {
    const res = await api.redeemAuthCode(raw);
    if (seq !== authReqSeq || !keepAlive.isActive.value) return;
    redeemed.value = res;
    toast('授权码验证成功', 'ok');
  } catch (err) {
    if (seq !== authReqSeq || !keepAlive.isActive.value) return;
    errorMsg.value = err instanceof ApiError ? err.message : '授权码校验失败';
  } finally {
    if (seq === authReqSeq) {
      loading.value = false;
    }
  }
}
</script>

<template>
  <div class="login-wrap">
    <div class="login-card">
      <div class="login-top">
        <div class="brand-row">
          <span class="brand-mark" v-html="icons.brand()" />
          <div>
            <h1 class="login-title">CSLite</h1>
            <div class="mut txs">轻量多平台主机与边缘设备控制台</div>
          </div>
        </div>
        <button type="button" class="theme-pill" id="login-theme-btn" title="切换主题" @click="toggleTheme()">
          <span style="display: inline-flex" v-html="themeIconSvg" />
          <span class="t2xs">{{ themeLabel(state.theme) }}</span>
        </button>
      </div>

      <div class="tabs">
        <button
          type="button"
          class="tab-btn"
          :class="{ active: mode === 'account' }"
          data-login-tab="account"
          @click="switchMode('account')"
        >
          账号登录
        </button>
        <button
          type="button"
          class="tab-btn"
          :class="{ active: mode === 'code' }"
          data-login-tab="code"
          @click="switchMode('code')"
        >
          授权码
        </button>
      </div>

      <div id="login-err" class="alert alert-err" :class="{ hidden: !errorMsg }">{{ errorMsg }}</div>

      <template v-if="mode === 'account'">
        <form id="login-form" class="smd" @submit.prevent="submitAccount">
          <div class="field">
            <label for="login-user">用户名</label>
            <input
              id="login-user"
              ref="userInputRef"
              v-model="username"
              class="input"
              type="text"
              autocomplete="username"
              required
              placeholder="admin"
              autofocus
            />
          </div>
          <div class="field">
            <label for="login-pass">密码</label>
            <input
              id="login-pass"
              ref="passInputRef"
              v-model="password"
              class="input"
              type="password"
              autocomplete="current-password"
              required
              placeholder="••••••••"
            />
          </div>
          <button type="submit" class="btn bp bbl" id="login-submit" :disabled="loading">
            {{ loading ? '登录中…' : '登录控制台' }}
          </button>
        </form>
        <div class="login-foot mut txs">
          <span>默认账号: <code class="mono">admin</code> / <code class="mono">admin</code></span>
          <button type="button" class="link-btn txs" id="fill-demo" @click="fillDemo">一键填充</button>
        </div>
      </template>

      <template v-else>
        <form id="code-form" class="smd" @submit.prevent="submitCode">
          <div class="field">
            <label for="auth-code-input">6 位动态授权码</label>
            <input
              id="auth-code-input"
              ref="codeInputRef"
              v-model="authCode"
              class="input"
              type="text"
              inputmode="numeric"
              maxlength="10"
              autocomplete="one-time-code"
              required
              placeholder="输入 6 位数字（如 482910）"
              autofocus
            />
          </div>
          <button type="submit" class="btn bp bbl" id="code-submit" :disabled="loading">
            {{ loading ? '校验中…' : '兑换部署凭证' }}
          </button>
        </form>
        <div class="t2xs mut">
          默认关闭，每 60 秒轮换；终端也可运行 <code class="mono">curl {{ windowHost }}/i | sh</code>。
        </div>
        <div v-if="redeemed" class="card card-inset sxs mt-2" id="code-result">
          <div class="rb wrap gxs">
            <span>
              <strong>{{ redeemed.device_name }}</strong>
              <code class="mono t2xs"> {{ redeemed.device_id }}</code>
            </span>
            <span class="tag tag-clay">剩余 {{ redeemed.remaining_uses }}/{{ redeemed.max_uses }} 次</span>
          </div>
          <div class="t2xs mut">UNIX / macOS Recovery / OpenWrt</div>
          <CodeBox :code="redeemed.install_commands.unix || redeemed.install_command" />
          <div class="t2xs mut">Windows (PowerShell)</div>
          <CodeBox :code="redeemed.install_commands.windows || ''" />
          <div class="t2xs mut">Android (Termux / Root)</div>
          <CodeBox :code="redeemed.install_commands.android || ''" />
          <div class="t2xs mut">专属 API Key</div>
          <CodeBox :code="redeemed.api_key" copy-label="API Key 已复制" title="复制 API Key" />
        </div>
      </template>
    </div>
  </div>
</template>

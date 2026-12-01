<script setup lang="ts">
import { computed, nextTick, ref } from 'vue';
import type { RedeemAuthCodeResponse } from '../../../shared/types';
import { api, ApiError } from '../api';
import CodeBox from '../components/vue/CodeBox.vue';
import { useKeepAliveView } from '../composables/useKeepAliveView';
import { loginWithPassword } from '../composables/useSession';
import { localeState, t, toggleLocale } from '../i18n';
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
    toast(t('login.welcome', { name: user.username }), 'ok');
    navigate('/');
  } catch (err) {
    if (seq !== authReqSeq || !keepAlive.isActive.value) return;
    errorMsg.value = err instanceof ApiError ? err.message : t('login.failed');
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
    toast(t('login.codeVerified'), 'ok');
  } catch (err) {
    if (seq !== authReqSeq || !keepAlive.isActive.value) return;
    errorMsg.value = err instanceof ApiError ? err.message : t('login.codeFailed');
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
            <div class="mut txs">{{ t('login.subtitle') }}</div>
          </div>
        </div>
        <div class="row gxs">
          <button
            id="login-lang-btn"
            type="button"
            class="theme-pill"
            :title="t('nav.switchToOtherLang')"
            :aria-label="t('nav.switchLang')"
            @click="toggleLocale()"
          >
            <span style="display: inline-flex" v-html="icons.globe()" />
            <span class="t2xs">{{ localeState.resolved === 'en-US' ? '中文' : 'EN' }}</span>
          </button>
          <button
            type="button"
            class="theme-pill"
            id="login-theme-btn"
            :title="t('nav.switchTheme')"
            @click="toggleTheme()"
          >
            <span style="display: inline-flex" v-html="themeIconSvg" />
            <span class="t2xs">{{ themeLabel(state.theme) }}</span>
          </button>
        </div>
      </div>

      <div class="tabs">
        <button
          type="button"
          class="tab-btn"
          :class="{ active: mode === 'account' }"
          data-login-tab="account"
          @click="switchMode('account')"
        >
          {{ t('login.tabAccount') }}
        </button>
        <button
          type="button"
          class="tab-btn"
          :class="{ active: mode === 'code' }"
          data-login-tab="code"
          @click="switchMode('code')"
        >
          {{ t('login.tabCode') }}
        </button>
      </div>

      <div id="login-err" class="alert alert-err" :class="{ hidden: !errorMsg }">{{ errorMsg }}</div>

      <template v-if="mode === 'account'">
        <form id="login-form" class="smd" @submit.prevent="submitAccount">
          <div class="field">
            <label for="login-user">{{ t('login.username') }}</label>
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
            <label for="login-pass">{{ t('login.password') }}</label>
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
            {{ loading ? t('login.submitting') : t('login.submit') }}
          </button>
        </form>
        <div class="login-foot mut txs">
          <span>{{ t('login.defaultAccount') }} <code class="mono">admin</code> / <code class="mono">admin</code></span>
          <button type="button" class="link-btn txs" id="fill-demo" @click="fillDemo">{{ t('login.fillDemo') }}</button>
        </div>
      </template>

      <template v-else>
        <form id="code-form" class="smd" @submit.prevent="submitCode">
          <div class="field">
            <label for="auth-code-input">{{ t('login.authCodeLabel') }}</label>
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
              :placeholder="t('login.authCodePlaceholder')"
              autofocus
            />
          </div>
          <button type="submit" class="btn bp bbl" id="code-submit" :disabled="loading">
            {{ loading ? t('login.verifying') : t('login.redeem') }}
          </button>
        </form>
        <div class="t2xs mut">
          {{ t('login.codeHintPre') }} <code class="mono">curl {{ windowHost }}/i | sh</code>.
        </div>
        <div v-if="redeemed" class="card card-inset sxs mt-2" id="code-result">
          <div class="rb wrap gxs">
            <span>
              <strong>{{ redeemed.device_name }}</strong>
              <code class="mono t2xs"> {{ redeemed.device_id }}</code>
            </span>
            <span class="tag tag-clay">{{ t('login.usesLeft', { remaining: redeemed.remaining_uses, max: redeemed.max_uses }) }}</span>
          </div>
          <div class="t2xs mut">UNIX / macOS Recovery / OpenWrt</div>
          <CodeBox :code="redeemed.install_commands.unix || redeemed.install_command" />
          <div class="t2xs mut">Windows (PowerShell)</div>
          <CodeBox :code="redeemed.install_commands.windows || ''" />
          <div class="t2xs mut">Android (Termux / Root)</div>
          <CodeBox :code="redeemed.install_commands.android || ''" />
          <div class="t2xs mut">{{ t('login.deviceApiKey') }}</div>
          <CodeBox :code="redeemed.api_key" :copy-label="t('login.apiKeyCopied')" :title="t('login.copyApiKey')" />
        </div>
      </template>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, reactive, ref } from 'vue';
import { UserRole, type ApiKeyDTO, type ReleaseStorageConfigDTO, type ReleaseStorageProvider, type UserDTO } from '../../../shared/types';
import { api, ApiError } from '../api';
import { openSysEditModal, type SysEditKey } from '../components/system-settings-modal';
import CustomSelect from '../components/vue/CustomSelect.vue';
import SettingsModals from '../components/vue/SettingsModals.vue';
import { useCachedQuery } from '../composables/useCachedQuery';
import { useKeepAliveView } from '../composables/useKeepAliveView';
import { currentUserId, isAdmin, runGuardedMutation } from '../composables/useSession';
import { activeTimeZone, ensureSystemInfo, refreshSystemInfo, systemInfo, updateSystemSettingsPatch } from '../composables/useSystemInfo';
import { applyLocale, detectBrowserLocale, localeDisplayName, localeState, t, type LocaleMode } from '../i18n';
import { icons } from '../icons';
import { loadViewCache } from '../lib/fleet-cache';
import { clearCachedDeployKey, loadCachedDeployKey, saveCachedDeployKey, setTimezonePref, state, toast } from '../state';
import { formatDate, formatRelativeZh, TIMEZONE_PRESETS } from '../utils';

defineOptions({ name: 'SettingsView' });

type SettingsCachePayload = { keys: ApiKeyDTO[]; users: UserDTO[]; healthOk: boolean };
type SettingSource = 'setting' | 'env' | 'default' | undefined;
interface RuntimeSettingItem {
  label: string;
  displayText: string;
  displayClass?: string;
  source: SettingSource;
  envName: string;
  envValue: string | null;
  defaultText: string;
  editKey: SysEditKey;
  extraText?: string;
}

const storageProviders = computed<Array<{ id: ReleaseStorageProvider; label: string }>>(() => [
  { id: 'r2', label: t('storage.providerR2') },
  { id: 'tencent_cos', label: t('storage.providerTencentCos') },
  { id: 'aliyun_oss', label: t('storage.providerAliyunOss') },
  { id: 's3', label: t('storage.providerS3') },
  { id: 'github', label: t('storage.providerGithub') },
]);

const pwOld = ref('');
const pwNew = ref('');
const pwConfirm = ref('');
const pwSubmitting = ref(false);
const cleanupConfirmOpen = ref(false);
const cleaningUp = ref(false);
const newKeyName = ref('');
const creatingKey = ref(false);
const mintedKeyModalOpen = ref(false);
const mintedApiKey = ref('');
const revokeTarget = ref<ApiKeyDTO | null>(null);
const revokingKey = ref(false);
const newUserModalOpen = ref(false);
const creatingUser = ref(false);
const deleteUserTarget = ref<UserDTO | null>(null);
const deletingUser = ref(false);
const savingStorage = ref(false);

const defaultStorageForm = () => ({
  provider: 'r2' as ReleaseStorageProvider,
  bucket: '',
  region: '',
  endpoint: '',
  customHost: '',
  scheme: 'auto' as 'auto' | 'http' | 'https',
  prefix: 'releases',
  pathStyle: false,
  directRedirect: false,
  accessKey: '',
  secretKey: '',
  secretConfigured: false,
  maxVersions: '5',
  keyHourly: '10',
  globalDaily: '500',
  r2Bound: false,
});
const rs = reactive(defaultStorageForm());

function applyStorageDto(dto: ReleaseStorageConfigDTO | null | undefined): void {
  if (!dto) return;
  Object.assign(rs, {
    provider: dto.provider,
    bucket: dto.bucket || '',
    region: dto.region || '',
    endpoint: dto.endpoint || '',
    customHost: dto.custom_host || '',
    scheme: dto.scheme === 'http' || dto.scheme === 'https' ? dto.scheme : 'auto',
    prefix: dto.prefix || 'releases',
    pathStyle: Boolean(dto.path_style),
    directRedirect: Boolean(dto.direct_redirect),
    accessKey: dto.access_key || '',
    secretKey: '',
    secretConfigured: Boolean(dto.secret_key_configured),
    maxVersions: String(dto.max_versions ?? 5),
    keyHourly: String(dto.rate_limit_key_hourly ?? 10),
    globalDaily: String(dto.rate_limit_global_daily ?? 500),
    r2Bound: Boolean(dto.r2_bound),
  });
}

const keepAlive = useKeepAliveView({
  onEnter: () => {
    if (!systemInfo.value) void ensureSystemInfo();
  },
  onLeave: () => {
    cleanupConfirmOpen.value = false;
    mintedKeyModalOpen.value = false;
    revokeTarget.value = null;
    newUserModalOpen.value = false;
    deleteUserTarget.value = null;
  },
  watchUserChange: () => {
    Object.assign(rs, defaultStorageForm());
  },
});

const settingsQuery = useCachedQuery<SettingsCachePayload>({
  key: () => 'settings',
  bag: 'view',
  enabled: () => currentUserId.value !== undefined,
  fetcher: async (): Promise<SettingsCachePayload> => {
    const adminFlag = isAdmin.value;
    const fetchUid = currentUserId.value;
    const prev =
      settingsQuery.data.value ??
      (fetchUid !== undefined ? loadViewCache<SettingsCachePayload>(fetchUid, 'settings') : null) ??
      undefined;

    const [kRes, sRes, hRes, uRes, rsRes] = await Promise.allSettled([
      api.listApiKeys(),
      refreshSystemInfo(false),
      api.getHealth(),
      adminFlag ? api.listUsers({ per_page: 100 }) : Promise.resolve(null),
      adminFlag ? api.getReleaseStorage() : Promise.resolve(null),
    ]);

    const keysOk = kRes.status === 'fulfilled';
    const sysOk = sRes.status === 'fulfilled' && sRes.value !== null;
    const healthEndpointOk = hRes.status === 'fulfilled';
    const usersFetchOk = adminFlag && uRes.status === 'fulfilled' && uRes.value !== null;
    const storageFetchOk = adminFlag && rsRes.status === 'fulfilled' && rsRes.value !== null;

    if (storageFetchOk && keepAlive.isActive.value && currentUserId.value === fetchUid) {
      applyStorageDto(rsRes.value);
    }

    const anySucceeded = keysOk || sysOk || healthEndpointOk || usersFetchOk || storageFetchOk;
    const criticalFailedWithoutCache = !prev && (!keysOk || (adminFlag && !usersFetchOk));

    if (!anySucceeded || criticalFailedWithoutCache) {
      const firstErr = [kRes, sRes, hRes, uRes, rsRes].find(
        (r): r is PromiseRejectedResult => r.status === 'rejected',
      )?.reason;
      throw firstErr ?? new Error(t('settings.loadFailed'));
    }

    if (adminFlag && rsRes.status === 'rejected' && keepAlive.isActive.value && !rs.r2Bound) {
      toast(rsRes.reason instanceof ApiError ? rsRes.reason.message : t('storage.loadFailed'), 'err');
    }

    return {
      keys: keysOk ? kRes.value : (prev?.keys ?? []),
      users: adminFlag ? (usersFetchOk ? (uRes.value?.users ?? []) : (prev?.users ?? [])) : [],
      healthOk: healthEndpointOk,
    };
  },
  onError: (err) => {
    if (!settingsQuery.data.value && keepAlive.isActive.value) {
      toast(err instanceof ApiError ? err.message : t('settings.loadFailed'), 'err');
    }
  },
});

const keys = computed(() => settingsQuery.data.value?.keys ?? []);
const users = computed(() => settingsQuery.data.value?.users ?? []);
const healthOk = computed(() => settingsQuery.data.value?.healthOk ?? Boolean(systemInfo.value));
const dispTz = activeTimeZone;
const fmtDate = (iso: string | null | undefined): string => formatDate(iso, dispTz.value);

const dispOpts = computed<Array<[string, string]>>(() => {
  const opts: Array<[string, string]> = [
    ['server', t('settings.followSystemTz', { tz: systemInfo.value?.timezone || 'UTC' })],
    ['browser', t('settings.browserLocal')],
    ...TIMEZONE_PRESETS.map(([z, l]): [string, string] => [z, l]),
  ];
  if (state.timezonePref !== 'server' && state.timezonePref !== 'browser' && !opts.some(([z]) => z === state.timezonePref)) {
    opts.push([state.timezonePref, state.timezonePref]);
  }
  return opts;
});

const boolEnv = (v: boolean | null | undefined): string | null =>
  v != null ? (v ? t('settings.envBoolOn') : t('settings.envBoolOff')) : null;

const runtimeSettingItems = computed<RuntimeSettingItem[]>(() => {
  const info = systemInfo.value;
  if (!info) return [];
  const retDays = info.log_retention_days ?? 30;
  return [
    { label: t('settings.rtAutoRegister'), displayText: info.allow_registration ? t('settings.enabled') : t('settings.disabled'), source: info.allow_registration_source, envName: 'CSLITE_ALLOW_REGISTRATION', envValue: boolEnv(info.env_allow_registration), defaultText: t('settings.enabled'), editKey: 'allow_registration' },
    { label: t('settings.rtAutoUpgrade'), displayText: info.auto_upgrade !== false ? t('settings.enabled') : t('settings.disabled'), source: info.auto_upgrade_source, envName: 'CSLITE_AUTO_UPGRADE', envValue: boolEnv(info.env_auto_upgrade), defaultText: t('settings.enabled'), editKey: 'auto_upgrade' },
    { label: t('settings.rtGithubToken'), displayText: info.github_token_configured ? t('settings.configured') : t('settings.notConfigured'), source: info.github_token_source, envName: 'CSLITE_GITHUB_TOKEN / GITHUB_TOKEN', envValue: info.env_github_token_configured ? t('settings.configured') : null, defaultText: t('settings.notConfigured'), editKey: 'github_token' },
    { label: t('settings.rtHeartbeat'), displayText: `${info.heartbeat_interval}s`, displayClass: 'mono num', source: info.heartbeat_interval_source, envName: 'CSLITE_HEARTBEAT_INTERVAL', envValue: info.env_heartbeat_interval != null ? `${info.env_heartbeat_interval}s` : null, defaultText: '60s', editKey: 'heartbeat_interval' },
    { label: t('settings.rtPoll'), displayText: `${info.poll_interval}s`, displayClass: 'mono num', source: info.poll_interval_source, envName: 'CSLITE_POLL_INTERVAL', envValue: info.env_poll_interval != null ? `${info.env_poll_interval}s` : null, defaultText: '10s', editKey: 'poll_interval' },
    { label: t('settings.rtTimezone'), displayText: info.timezone, displayClass: 'mono', source: info.timezone_source, envName: 'CSLITE_TIMEZONE / TZ', envValue: info.env_timezone ?? null, defaultText: 'UTC', editKey: 'timezone' },
    {
      label: t('settings.rtLogRetention'),
      displayText: retDays > 0 ? t('settings.daysCount', { n: retDays }) : t('settings.noAutoCleanup'),
      displayClass: 'mono num',
      source: info.log_retention_source,
      envName: 'CSLITE_LOG_RETENTION_DAYS',
      envValue: info.env_log_retention_days != null ? (info.env_log_retention_days > 0 ? t('settings.daysCount', { n: info.env_log_retention_days }) : t('settings.zeroNoAutoCleanup')) : null,
      defaultText: t('settings.daysCount', { n: 30 }),
      editKey: 'log_retention_days',
      extraText: info.last_cleanup_at ? t('settings.lastCleanup', { time: formatRelativeZh(info.last_cleanup_at) }) : '',
    },
  ];
});

function sourceTip(item: RuntimeSettingItem): string {
  if (item.source === 'setting') {
    return item.envValue !== null
      ? t('settings.sourceOverrideEnv', { env: item.envName, val: item.envValue })
      : t('settings.sourceOverrideDefault', { def: item.defaultText, env: item.envName });
  }
  return t('settings.sourceEnvTip', { env: item.envName, val: item.envValue ?? '' });
}

const localeOpts = computed<Array<[string, string]>>(() => {
  const autoName = localeDisplayName(detectBrowserLocale());
  return [
    ['auto', t('settings.followBrowser', { lang: autoName })],
    ['zh-CN', localeDisplayName('zh-CN')],
    ['en-US', localeDisplayName('en-US')],
  ];
});

function handleLocaleChange(nextVal: string): void {
  applyLocale(nextVal as LocaleMode);
  toast(t('settings.localeUpdated'), 'ok');
}

function handleTimezoneChange(nextVal: string): void {
  setTimezonePref(nextVal);
  toast(t('settings.tzUpdated'), 'ok');
}

function handleOpenSysEdit(key: SysEditKey): void {
  if (!isAdmin.value || !systemInfo.value) return;
  openSysEditModal(systemInfo.value, key, async () => {
    await settingsQuery.refresh({ force: true });
  });
}

async function handleRunCleanup(): Promise<void> {
  if (cleaningUp.value) return;
  cleaningUp.value = true;
  try {
    await runGuardedMutation(() => api.runSystemCleanup(), {
      isAlive: () => keepAlive.isActive.value,
      invalidatePrefixes: ['settings'],
      errorTitle: t('settings.cleanupFailed'),
      onSuccess: (res) => {
        const totalDel = Object.values(res.deleted ?? {}).reduce((a, n) => a + (Number(n) || 0), 0);
        toast(t('settings.cleanupSuccess', { count: totalDel }), 'ok');
        cleanupConfirmOpen.value = false;
      },
    });
  } finally {
    cleaningUp.value = false;
  }
}

async function handleChangePassword(): Promise<void> {
  if (pwSubmitting.value) return;
  if (pwNew.value !== pwConfirm.value) {
    toast(t('settings.pwMismatch'), 'warn');
    return;
  }
  pwSubmitting.value = true;
  try {
    await runGuardedMutation(
      () => api.changePassword({ old_password: pwOld.value, new_password: pwNew.value }),
      {
        isAlive: () => keepAlive.isActive.value,
        invalidatePrefixes: ['settings'],
        errorTitle: t('settings.pwChangeFailed'),
        onSuccess: () => {
          toast(t('settings.pwUpdated'), 'ok');
          pwOld.value = '';
          pwNew.value = '';
          pwConfirm.value = '';
        },
      },
    );
  } finally {
    pwSubmitting.value = false;
  }
}

async function handleSaveReleaseStorage(): Promise<void> {
  if (savingStorage.value) return;
  const maxVersions = Number.parseInt(rs.maxVersions, 10);
  const keyHourly = Number.parseInt(rs.keyHourly, 10);
  const globalDaily = Number.parseInt(rs.globalDaily, 10);
  if (!Number.isInteger(maxVersions) || maxVersions < 0 || maxVersions > 100) {
    toast(t('storage.errMaxVersions'), 'err');
    return;
  }
  if (!Number.isInteger(keyHourly) || keyHourly < 0 || keyHourly > 10000) {
    toast(t('storage.errKeyHourly'), 'err');
    return;
  }
  if (!Number.isInteger(globalDaily) || globalDaily < 0 || globalDaily > 100000) {
    toast(t('storage.errGlobalDaily'), 'err');
    return;
  }
  savingStorage.value = true;
  try {
    await runGuardedMutation(
      () =>
        updateSystemSettingsPatch({
          release_storage: {
            provider: rs.provider,
            bucket: rs.bucket.trim(),
            region: rs.region.trim(),
            endpoint: rs.endpoint.trim(),
            custom_host: rs.customHost.trim(),
            scheme: rs.scheme,
            prefix: rs.prefix.trim() || 'releases',
            path_style: rs.pathStyle,
            direct_redirect: rs.directRedirect,
            access_key: rs.accessKey.trim(),
            max_versions: maxVersions,
            rate_limit_key_hourly: keyHourly,
            rate_limit_global_daily: globalDaily,
            ...(rs.secretKey.trim() ? { secret_key: rs.secretKey.trim() } : {}),
          },
        }),
      {
        isAlive: () => keepAlive.isActive.value,
        errorTitle: t('storage.saveFailed'),
        onSuccess: (updated) => {
          if (updated?.release_storage) applyStorageDto(updated.release_storage);
          toast(t('storage.saved'), 'ok');
        },
      },
    );
  } finally {
    savingStorage.value = false;
  }
}

async function handleCreateKey(): Promise<void> {
  if (creatingKey.value) return;
  const uid = currentUserId.value;
  const name = newKeyName.value.trim() || undefined;
  creatingKey.value = true;
  try {
    await runGuardedMutation(() => api.createApiKey({ name }), {
      isAlive: () => keepAlive.isActive.value,
      invalidatePrefixes: ['settings'],
      errorTitle: t('settings.createKeyFailed'),
      onSuccess: (res) => {
        state.mintedKeys[res.id] = res.api_key;
        saveCachedDeployKey(res.id, res.api_key, uid);
        newKeyName.value = '';
        mintedApiKey.value = res.api_key;
        mintedKeyModalOpen.value = true;
      },
    });
  } finally {
    creatingKey.value = false;
  }
}

async function confirmRevokeKey(): Promise<void> {
  const target = revokeTarget.value;
  if (!target || revokingKey.value) return;
  const uid = currentUserId.value;
  revokingKey.value = true;
  try {
    await runGuardedMutation(() => api.deleteApiKey(target.id), {
      isAlive: () => keepAlive.isActive.value,
      invalidatePrefixes: ['settings'],
      onSuccess: () => {
        delete state.mintedKeys[target.id];
        if (loadCachedDeployKey(uid)?.id === target.id) clearCachedDeployKey();
        toast(t('settings.keyRevoked'), 'ok');
        revokeTarget.value = null;
      },
    });
  } finally {
    revokingKey.value = false;
  }
}

async function handleCreateUser(payload: { username: string; email: string; password: string; role: number }): Promise<void> {
  if (creatingUser.value) return;
  creatingUser.value = true;
  try {
    await runGuardedMutation(
      () => api.createUser({ username: payload.username, email: payload.email || undefined, password: payload.password, role: payload.role as UserRole }),
      {
        isAlive: () => keepAlive.isActive.value,
        invalidatePrefixes: ['settings'],
        onSuccess: () => {
          newUserModalOpen.value = false;
          toast(t('settings.userCreated', { name: payload.username }), 'ok');
        },
      },
    );
  } finally {
    creatingUser.value = false;
  }
}

async function confirmDeleteUser(): Promise<void> {
  const target = deleteUserTarget.value;
  if (!target || deletingUser.value) return;
  deletingUser.value = true;
  try {
    await runGuardedMutation(() => api.deleteUser(target.id), {
      isAlive: () => keepAlive.isActive.value,
      invalidatePrefixes: ['settings'],
      onSuccess: () => {
        toast(t('settings.userDeleted', { name: target.username }), 'ok');
        deleteUserTarget.value = null;
      },
    });
  } finally {
    deletingUser.value = false;
  }
}
</script>

<template>
  <div class="settings-view">
    <div class="page-head">
      <div>
        <h2 class="page-title">{{ t('settings.title') }}</h2>
        <div class="mut txs mt-1">{{ t('settings.subtitle') }}</div>
      </div>
    </div>

    <div class="grid-2">
      <!-- Profile & Password Security -->
      <section class="card">
        <div class="card-head">
          <h3>{{ t('settings.profileCardTitle') }}</h3>
          <span class="tag">{{ isAdmin ? t('settings.roleAdmin') : t('settings.roleMember') }}</span>
        </div>
        <div class="info-grid">
          <div>
            <span class="mut t2xs">{{ t('settings.username') }}</span>
            <div class="mt-1"><strong>{{ state.user?.username ?? '—' }}</strong></div>
          </div>
          <div>
            <span class="mut t2xs">{{ t('settings.email') }}</span>
            <div class="mt-1">{{ state.user?.email || '—' }}</div>
          </div>
        </div>
        <form id="pw-form" class="ssm mt-2" @submit.prevent="handleChangePassword">
          <div class="field">
            <label for="pw-old">{{ t('settings.currentPassword') }}</label>
            <input id="pw-old" v-model="pwOld" class="input ism" type="password" autocomplete="current-password" required>
          </div>
          <div class="field">
            <label for="pw-new">{{ t('settings.newPassword') }}</label>
            <input id="pw-new" v-model="pwNew" class="input ism" type="password" autocomplete="new-password" required minlength="6">
          </div>
          <div class="field">
            <label for="pw-confirm">{{ t('settings.confirmNewPassword') }}</label>
            <input id="pw-confirm" v-model="pwConfirm" class="input ism" type="password" autocomplete="new-password" required minlength="6">
          </div>
          <button type="submit" class="btn bsm bp" :disabled="pwSubmitting">{{ t('settings.updatePassword') }}</button>
        </form>
      </section>

      <!-- Runtime & System Info -->
      <section class="card">
        <div class="card-head">
          <h3>{{ t('settings.runtimeCardTitle') }}</h3>
          <span class="bdg" :class="healthOk ? 'bd-ok' : 'bd-er'"><span class="dot" />{{ healthOk ? t('settings.healthOk') : t('settings.healthErr') }}</span>
        </div>
        <div v-if="systemInfo" class="info-grid">
          <div>
            <span class="mut t2xs">{{ t('settings.sysVersion') }}</span>
            <div class="mt-1"><span class="mono">{{ systemInfo.version }}</span></div>
          </div>
          <div>
            <span class="mut t2xs">{{ t('settings.targetAgentVersion') }}</span>
            <div class="mt-1"><span class="mono">{{ systemInfo.agent_version || '—' }}</span></div>
          </div>
          <div>
            <span class="mut t2xs">{{ t('settings.runtimeEnv') }}</span>
            <div class="mt-1"><span class="tag">{{ systemInfo.runtime }}</span></div>
          </div>
          <div>
            <span class="mut t2xs">{{ t('settings.dbDialect') }}</span>
            <div class="mt-1"><span class="tag">{{ systemInfo.db_dialect }}</span></div>
          </div>
          <div v-for="item in runtimeSettingItems" :key="item.editKey">
            <span class="mut t2xs">{{ item.label }}</span>
            <div class="mt-1">
              <div class="row gxs wrap">
                <span :class="item.displayClass">{{ item.displayText }}</span>
                <span v-if="item.source === 'setting'" class="tag tag-accent ovr-plus tip-trig" tabindex="0" :data-hover-tip="sourceTip(item)">+1</span>
                <span v-else-if="item.source === 'env'" class="tag tip-trig" tabindex="0" :data-hover-tip="sourceTip(item)">{{ t('settings.sourceEnv') }}</span>
                <span v-else class="tag">{{ t('settings.sourceDefault') }}</span>
                <button v-if="isAdmin" type="button" class="sys-edit-btn" :data-sys-edit="item.editKey" :title="t('settings.edit')" :aria-label="t('settings.edit')" @click="handleOpenSysEdit(item.editKey)" v-html="icons.edit()" />
                <span v-if="item.extraText" class="mut t2xs">{{ item.extraText }}</span>
              </div>
            </div>
          </div>
          <div>
            <span class="mut t2xs">{{ t('settings.serverTime') }}</span>
            <div class="mt-1">
              <div class="row gxs wrap">
                <span class="mono txs num">{{ fmtDate(systemInfo.server_time) }}</span>
                <span class="tag">{{ dispTz || t('settings.localTimezone') }}</span>
              </div>
            </div>
          </div>
        </div>
        <div v-else class="mut txs">{{ t('settings.runtimeUnavailable') }}</div>
      </section>
    </div>

    <!-- Display Preferences & Log Cleanup -->
    <section id="tz-sys-card" class="card mt-3">
      <div class="card-head">
        <h3>{{ t('settings.prefsCardTitle') }}</h3>
        <span class="tag">{{ localeDisplayName(localeState.resolved) }} · {{ dispTz || t('settings.browserLocal') }}</span>
      </div>
      <div class="ssm">
        <div class="field">
          <label for="lang-disp-sel">{{ t('settings.interfaceLanguage') }}</label>
          <CustomSelect id="lang-disp-sel" :model-value="localeState.mode" :options="localeOpts" size="sm" @change="handleLocaleChange" />
        </div>
        <div class="field">
          <label for="tz-disp-sel">{{ t('settings.displayTimezone') }}</label>
          <CustomSelect id="tz-disp-sel" :model-value="state.timezonePref" :options="dispOpts" size="sm" @change="handleTimezoneChange" />
        </div>
        <template v-if="isAdmin">
          <div class="rb gxs wrap mt-1">
            <span class="mut t2xs">{{ t('settings.priorityHint') }}</span>
            <button id="btn-run-cleanup" type="button" class="btn bsm bg" @click="cleanupConfirmOpen = !cleanupConfirmOpen">
              <span v-html="icons.trash()" /> {{ t('settings.runCleanup') }}
            </button>
          </div>
          <div v-if="cleanupConfirmOpen" id="cleanup-confirm-box" class="card-inset rb gxs wrap">
            <span class="txs">{{ t('settings.cleanupConfirmMsg') }}</span>
            <div class="row gxs">
              <button id="btn-cleanup-cancel" type="button" class="btn bxs bg" @click="cleanupConfirmOpen = false">{{ t('settings.cancel') }}</button>
              <button id="btn-cleanup-confirm" type="button" class="btn bxs be" :disabled="cleaningUp" @click="handleRunCleanup">{{ t('settings.confirmCleanup') }}</button>
            </div>
          </div>
        </template>
      </div>
    </section>

    <!-- Release Storage (R2 / Tencent COS / Aliyun OSS / S3) -->
    <section v-if="isAdmin" id="release-storage-card" class="card mt-3">
      <div class="card-head">
        <h3>{{ t('storage.cardTitle') }}</h3>
        <span class="tag">{{ storageProviders.find((p) => p.id === rs.provider)?.label || rs.provider }}</span>
      </div>
      <div class="ssm">
        <div class="row gxs wrap">
          <button v-for="p in storageProviders" :key="p.id" type="button" class="btn bsm" :class="rs.provider === p.id ? 'bp' : 'bg'" @click="rs.provider = p.id">
            {{ p.label }}
          </button>
        </div>

        <p v-if="rs.provider === 'r2'" class="mut t2xs">
          {{ t('storage.r2DescPrefix') }}<code>RELEASES_BUCKET</code>{{ t('storage.r2DescSuffix', { status: rs.r2Bound ? t('storage.r2Bound') : t('storage.r2Unbound') }) }}
        </p>
        <p v-else-if="rs.provider === 'github'" class="mut t2xs">
          {{ t('storage.githubDescPrefix') }}<code>/api/agent/download</code>{{ t('storage.githubDescSuffix') }}
        </p>

        <template v-if="rs.provider === 'tencent_cos' || rs.provider === 'aliyun_oss' || rs.provider === 's3'">
          <div class="row gxs wrap">
            <div class="field" style="flex:1;min-width:160px">
              <label for="rs-bucket">{{ t('storage.bucketName') }}</label>
              <input id="rs-bucket" v-model="rs.bucket" class="input ism" type="text" placeholder="cslite-releases">
            </div>
            <div class="field" style="flex:1;min-width:140px">
              <label for="rs-region">{{ t('storage.region') }}</label>
              <input id="rs-region" v-model="rs.region" class="input ism" type="text" :placeholder="rs.provider === 'tencent_cos' ? 'ap-guangzhou' : rs.provider === 'aliyun_oss' ? 'cn-hangzhou' : 'us-east-1'">
            </div>
            <div class="field" style="width:140px">
              <label for="rs-scheme">{{ t('storage.directScheme') }}</label>
              <CustomSelect id="rs-scheme" :model-value="rs.scheme" :options="[['auto', t('storage.schemeAuto')], ['http', 'HTTP'], ['https', 'HTTPS']]" size="sm" @change="rs.scheme = $event === 'http' || $event === 'https' ? $event : 'auto'" />
            </div>
          </div>
          <div class="row gxs wrap">
            <div class="field" style="flex:1;min-width:200px">
              <label for="rs-endpoint">{{ t('storage.endpointLabel') }}</label>
              <input id="rs-endpoint" v-model="rs.endpoint" class="input ism" type="text" :placeholder="rs.provider === 's3' ? 's3.bitiful.net' : t('storage.endpointAutoPlaceholder')">
            </div>
            <div class="field" style="flex:1;min-width:180px">
              <label for="rs-custom-host">{{ t('storage.customHostLabel') }}</label>
              <input id="rs-custom-host" v-model="rs.customHost" class="input ism" type="text" placeholder="dl.example.com">
            </div>
            <div class="field" style="width:140px">
              <label for="rs-prefix">{{ t('storage.prefixLabel') }}</label>
              <input id="rs-prefix" v-model="rs.prefix" class="input ism" type="text" placeholder="releases">
            </div>
          </div>
          <div class="row gxs wrap">
            <div class="field" style="flex:1;min-width:180px">
              <label for="rs-ak">{{ rs.provider === 'tencent_cos' ? 'SecretId' : 'AccessKey ID' }}</label>
              <input id="rs-ak" v-model="rs.accessKey" class="input ism" type="text" autocomplete="off">
            </div>
            <div class="field" style="flex:1;min-width:180px">
              <label for="rs-sk">{{ rs.provider === 'tencent_cos' ? 'SecretKey' : 'AccessKey Secret' }}</label>
              <input id="rs-sk" v-model="rs.secretKey" class="input ism" type="password" autocomplete="new-password" :placeholder="rs.secretConfigured ? t('storage.secretConfiguredPlaceholder') : t('storage.secretPlaceholder')">
            </div>
          </div>
          <label v-if="rs.provider === 's3'" class="row gxs txs">
            <input v-model="rs.pathStyle" type="checkbox">
            {{ t('storage.pathStyleLabel') }}
          </label>
          <label class="row gxs txs">
            <input v-model="rs.directRedirect" type="checkbox">
            {{ t('storage.directRedirectLabel') }}
          </label>
        </template>

        <div class="row gxs wrap">
          <div class="field" style="flex:1;min-width:140px">
            <label for="rs-max-ver">{{ t('storage.maxVersionsLabel') }}</label>
            <input id="rs-max-ver" v-model="rs.maxVersions" class="input ism" type="number" min="0" max="100">
          </div>
          <div class="field" style="flex:1;min-width:160px">
            <label for="rs-key-hourly">{{ t('storage.keyHourlyLabel') }}</label>
            <input id="rs-key-hourly" v-model="rs.keyHourly" class="input ism" type="number" min="0" max="10000">
          </div>
          <div class="field" style="flex:1;min-width:160px">
            <label for="rs-global-daily">{{ t('storage.globalDailyLabel') }}</label>
            <input id="rs-global-daily" v-model="rs.globalDaily" class="input ism" type="number" min="0" max="100000">
          </div>
        </div>
        <div class="row gxs">
          <button id="btn-save-release-storage" type="button" class="btn bsm bp" :disabled="savingStorage" @click="handleSaveReleaseStorage">
            {{ savingStorage ? t('storage.saving') : t('storage.saveBtn') }}
          </button>
        </div>
      </div>
    </section>

    <!-- Probe API Keys -->
    <section class="card mt-3">
      <div class="card-head">
        <h3>
          {{ t('settings.apiKeysTitle') }}
          <button type="button" class="info-help-btn tip-trig" :data-hover-tip="t('settings.keysHelpTip')" :aria-label="t('settings.apiKeysHelpAria')" v-html="icons.alertCircle()" />
        </h3>
        <form id="key-form" class="row gxs" @submit.prevent="handleCreateKey">
          <input id="key-name" v-model="newKeyName" class="input ism" type="text" :placeholder="t('settings.keyNamePlaceholder')">
          <button type="submit" class="btn bsm bp" :disabled="creatingKey"><span v-html="icons.plus()" /> {{ t('settings.generateApiKey') }}</button>
        </form>
      </div>
      <div v-if="keys.length" class="table-wrap">
        <table class="tbl tbl-r">
          <thead>
            <tr>
              <th>{{ t('settings.colName') }}</th><th>{{ t('settings.colScope') }}</th><th>{{ t('settings.colKeyPrefix') }}</th><th>{{ t('settings.colOwner') }}</th><th>{{ t('settings.colCreatedAt') }}</th><th>{{ t('settings.colLastUsed') }}</th>
              <th><span class="tr" style="display:block">{{ t('settings.colActions') }}</span></th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="k in keys" :key="k.id">
              <td :data-lbl="t('settings.colName')"><strong>{{ k.name }}</strong></td>
              <td :data-lbl="t('settings.colScope')">
                <a v-if="k.device_id" :href="`#/devices/${encodeURIComponent(k.device_id)}`" class="tag">{{ t('settings.scopeBound', { device: k.device_name || k.device_id }) }}</a>
                <span v-else class="tag tag-clay">{{ t('settings.scopeGlobal') }}</span>
              </td>
              <td class="mono txs" :data-lbl="t('settings.colKeyPrefix')">{{ k.key_prefix || k.id.slice(0, 12) }}…</td>
              <td class="txs" :data-lbl="t('settings.colOwner')"><span class="tag">{{ k.owner_username || (k.user_id ? `uid:${k.user_id}` : '—') }}</span></td>
              <td class="txs mut num" :data-lbl="t('settings.colCreatedAt')">{{ fmtDate(k.created_at) }}</td>
              <td class="txs mut" :data-lbl="t('settings.colLastUsed')">{{ k.last_used ? formatRelativeZh(k.last_used) : t('settings.neverUsed') }}</td>
              <td class="tr">
                <button type="button" class="btn bxs bg ter" @click="revokeTarget = k"><span v-html="icons.trash()" /> {{ t('settings.revoke') }}</button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <div v-else class="emp-i mut">{{ t('settings.emptyKeys') }}</div>
    </section>

    <!-- User Management (Admin) -->
    <section v-if="isAdmin" class="card mt-3">
      <div class="card-head">
        <h3>{{ t('settings.usersCardTitle') }}</h3>
        <button id="btn-new-user" type="button" class="btn bsm bp" @click="newUserModalOpen = true">
          <span v-html="icons.plus()" /> {{ t('settings.addUser') }}
        </button>
      </div>
      <div v-if="users.length" class="table-wrap">
        <table class="tbl tbl-r">
          <thead>
            <tr>
              <th>ID</th><th>{{ t('settings.username') }}</th><th>{{ t('settings.email') }}</th><th>{{ t('settings.colRole') }}</th><th>{{ t('settings.colCreatedAt') }}</th>
              <th><span class="tr" style="display:block">{{ t('settings.colActions') }}</span></th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="u in users" :key="u.id">
              <td class="mono txs num" data-lbl="ID">{{ u.id }}</td>
              <td :data-lbl="t('settings.username')"><strong>{{ u.username }}</strong></td>
              <td class="txs mut" :data-lbl="t('settings.email')">{{ u.email || '—' }}</td>
              <td :data-lbl="t('settings.colRole')"><span class="tag">{{ u.role === UserRole.ADMIN ? t('settings.roleAdmin') : t('settings.roleRegular') }}</span></td>
              <td class="txs mut num" :data-lbl="t('settings.colCreatedAt')">{{ fmtDate(u.created_at) }}</td>
              <td class="tr">
                <span v-if="u.id === state.user?.id" class="mut txs">{{ t('settings.currentAccount') }}</span>
                <button v-else type="button" class="btn bxs bg ter" :aria-label="t('settings.deleteUserAria')" @click="deleteUserTarget = u" v-html="icons.trash()" />
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <div v-else class="emp-i mut">{{ t('settings.emptyUsers') }}</div>
    </section>

    <SettingsModals
      :minted-key-open="mintedKeyModalOpen"
      :minted-api-key="mintedApiKey"
      :revoke-target="revokeTarget"
      :revoking-key="revokingKey"
      :new-user-open="newUserModalOpen"
      :creating-user="creatingUser"
      :delete-user-target="deleteUserTarget"
      :deleting-user="deletingUser"
      @close:minted-key="mintedKeyModalOpen = false"
      @close:revoke="revokeTarget = null"
      @confirm:revoke="confirmRevokeKey"
      @close:new-user="newUserModalOpen = false"
      @submit:new-user="handleCreateUser"
      @close:delete-user="deleteUserTarget = null"
      @confirm:delete-user="confirmDeleteUser"
    />
  </div>
</template>

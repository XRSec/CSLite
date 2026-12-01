import type { SystemInfoDTO, UpdateSystemSettingsRequest } from '../../../shared/types';
import { api, ApiError } from '../api';
import { isSessionCurrent, sessionEpoch } from '../composables/useSession';
import { t } from '../i18n';
import { state, syncActiveTimeZone, toast } from '../state';
import { esc, isValidTimeZone, TIMEZONE_PRESETS } from '../utils';
import { btn, fieldHtml, formModal, hInp, on, onAll, selectHtml, syncSelectUi, val } from './ui';

export type SysEditKey =
  | 'allow_registration'
  | 'auto_upgrade'
  | 'github_token'
  | 'heartbeat_interval'
  | 'poll_interval'
  | 'timezone'
  | 'log_retention_days';

interface SysModalCtx {
  savePatch: (patch: UpdateSystemSettingsRequest, msg: string) => Promise<boolean>;
  mount: (panel: HTMLElement, close: () => void, resetKey: SysEditKey, extra?: () => void) => () => void;
  submit: (
    panel: HTMLElement,
    close: () => void,
    build: () => { patch: UpdateSystemSettingsRequest; msg: string } | null,
  ) => Promise<void>;
}

function resetBtnHtml(ovr: boolean, extraCls = ''): string {
  return ovr ? btn(t('sysModal.resetDefault'), 'id="sys-reset-ovr"', `bxs bg${extraCls}`) : '';
}

function chipRowHtml(items: Array<[string | number, string]>, ovr: boolean): string {
  return `<div class="row gxs wrap">${items
    .map(([v, l]) => `<button type="button" class="chip t2xs" data-sys-pre="${v}">${l}</button>`)
    .join('')}${resetBtnHtml(ovr, ' ml-auto')}</div>`;
}

function bindPresetChips(panel: HTMLElement, sel: string): void {
  onAll(panel, '[data-sys-pre]', (c) => {
    const inp = panel.querySelector<HTMLInputElement>(sel);
    if (inp && c.dataset.sysPre !== undefined) inp.value = c.dataset.sysPre;
  });
}

function parseBoundedInt(raw: string, min: number, max: number): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  return n >= min && n <= max ? n : null;
}

function openGithubTokenModal(info: SystemInfoDTO, ctx: SysModalCtx): void {
  const isOverridden = info.github_token_source === 'setting';
  const envText = info.env_github_token_configured
    ? t('sysModal.envConfigured')
    : t('sysModal.envUnsetRateLimit');
  formModal({
    title: t('sysModal.githubTokenTitle'),
    formId: 'sys-gh-form',
    submitLabel: t('sysModal.saveConfig'),
    fieldsHtml:
      `<div class="mut txs">${esc(t('sysModal.statusPrefix'))}<strong>${esc(info.github_token_configured ? t('settings.configured') : t('settings.notConfigured'))}</strong>${esc(t('sysModal.paren', { text: envText }))}</div>` +
      fieldHtml(
        'sys-gh-tok',
        t('sysModal.githubPatLabel'),
        hInp('sys-gh-tok', 'password', 'autocomplete="off" placeholder="ghp_... / github_pat_..."', 'input mono'),
      ) +
      (isOverridden ? `<div class="row re">${resetBtnHtml(true)}</div>` : ''),
    onMount(panel, close) {
      return ctx.mount(panel, close, 'github_token');
    },
    onSubmit(panel, close) {
      return ctx.submit(panel, close, () => {
        const tok = val(panel, '#sys-gh-tok');
        if (!tok || /\s/.test(tok)) {
          toast(t('sysModal.invalidToken'), 'warn');
          return null;
        }
        return { patch: { github_token: tok }, msg: t('sysModal.githubTokenSaved') };
      });
    },
  });
}

function openIntervalModal(
  info: SystemInfoDTO,
  key: 'heartbeat_interval' | 'poll_interval',
  ctx: SysModalCtx,
): void {
  const isHb = key === 'heartbeat_interval';
  const title = isHb ? t('sysModal.editHeartbeatTitle') : t('sysModal.editPollTitle');
  const envName = isHb ? 'CSLITE_HEARTBEAT_INTERVAL' : 'CSLITE_POLL_INTERVAL';
  const envVal = isHb ? info.env_heartbeat_interval : info.env_poll_interval;
  const curVal = isHb ? info.heartbeat_interval : info.poll_interval;
  const isOverridden = (isHb ? info.heartbeat_interval_source : info.poll_interval_source) === 'setting';
  const [min, max, defVal] = isHb ? [10, 3600, 60] : [1, 300, 10];
  const presets: Array<[number, string]> = (isHb ? [30, 60, 120, 300] : [5, 10, 15, 30, 60]).map((n) => [n, `${n}s`]);
  const envText = envVal != null ? `${envName}=${envVal}s` : t('sysModal.defaultSeconds', { n: defVal });

  formModal({
    title,
    formId: 'sys-int-form',
    submitLabel: t('sysModal.saveConfig'),
    fieldsHtml:
      `<div class="mut txs">${esc(t('sysModal.currentPrefix'))}<strong>${curVal}s</strong>${esc(t('sysModal.paren', { text: envText }))}</div>` +
      fieldHtml(
        'sys-int-val',
        isHb ? t('sysModal.heartbeatRangeLabel', { min, max }) : t('sysModal.pollRangeLabel', { min, max }),
        hInp('sys-int-val', 'number', `min="${min}" max="${max}" step="1" required value="${curVal}"`, 'input mono num'),
      ) +
      chipRowHtml(presets, isOverridden),
    onMount(panel, close) {
      return ctx.mount(panel, close, key, () => bindPresetChips(panel, '#sys-int-val'));
    },
    onSubmit(panel, close) {
      return ctx.submit(panel, close, () => {
        const parsed = parseBoundedInt(val(panel, '#sys-int-val'), min, max);
        if (parsed === null) {
          toast(t('sysModal.intRangeWarn', { min, max }), 'warn');
          return null;
        }
        return { patch: { [key]: parsed }, msg: t('sysModal.intervalUpdated') };
      });
    },
  });
}

function openToggleModal(
  info: SystemInfoDTO,
  key: 'allow_registration' | 'auto_upgrade',
  ctx: SysModalCtx,
): void {
  const isAutoUpg = key === 'auto_upgrade';
  const isOverridden = (isAutoUpg ? info.auto_upgrade_source : info.allow_registration_source) === 'setting';
  const envRaw = isAutoUpg ? info.env_auto_upgrade : info.env_allow_registration;
  const envName = isAutoUpg ? 'CSLITE_AUTO_UPGRADE' : 'CSLITE_ALLOW_REGISTRATION';
  const curBool = isAutoUpg ? info.auto_upgrade !== false : info.allow_registration;
  const envText = envRaw != null ? `${envName}=${envRaw}` : t('sysModal.envUnsetDefaultOn');
  const opts: Array<[string, string]> = isAutoUpg
    ? [
        ['true', t('sysModal.autoUpgradeOn', { ver: info.agent_version || t('sysModal.latestVersion') })],
        ['false', t('sysModal.autoUpgradeOff')],
      ]
    : [
        ['true', t('sysModal.autoRegOn')],
        ['false', t('sysModal.autoRegOff')],
      ];
  formModal({
    title: isAutoUpg ? t('sysModal.editAutoUpgradeTitle') : t('sysModal.editAutoRegTitle'),
    formId: 'sys-reg-form',
    submitLabel: t('sysModal.saveConfig'),
    fieldsHtml:
      `<div class="mut txs">${esc(envText)}</div>` +
      fieldHtml('sys-reg-sel', isAutoUpg ? t('sysModal.upgradePolicy') : t('sysModal.regPolicy'), selectHtml('sys-reg-sel', opts, curBool ? 'true' : 'false', 'input')) +
      (isOverridden ? `<div class="row re">${resetBtnHtml(true)}</div>` : ''),
    onMount(panel, close) {
      return ctx.mount(panel, close, key);
    },
    onSubmit(panel, close) {
      return ctx.submit(panel, close, () => ({
        patch: { [key]: val(panel, '#sys-reg-sel') === 'true' },
        msg: t('sysModal.configUpdated'),
      }));
    },
  });
}

function openTimezoneModal(info: SystemInfoDTO, ctx: SysModalCtx): void {
  const isOverridden = info.timezone_source === 'setting';
  const isPreset = Boolean(info.timezone && TIMEZONE_PRESETS.some(([z]) => z === info.timezone));
  const tzOpts: Array<[string, string]> = [
    ...TIMEZONE_PRESETS.map(([z, l]): [string, string] => [z, l]),
    ['__custom__', t('sysModal.customIanaOpt')],
  ];
  const initSel = isPreset ? info.timezone : '__custom__';
  const initCust = !isPreset ? info.timezone : '';
  const envText = info.env_timezone ? `TZ=${info.env_timezone}` : t('sysModal.defaultUtc');
  formModal({
    title: t('sysModal.editTimezoneTitle'),
    formId: 'sys-tz-form',
    submitLabel: t('sysModal.saveConfig'),
    fieldsHtml:
      `<div class="mut txs">${esc(t('sysModal.currentPrefix'))}<strong>${esc(info.timezone)}</strong>${esc(t('sysModal.paren', { text: envText }))}</div>` +
      fieldHtml('m-tz-sel', t('sysModal.presetTimezone'), selectHtml('m-tz-sel', tzOpts, initSel, 'input')) +
      fieldHtml('m-tz-cust', t('sysModal.customIanaLabel'), hInp('m-tz-cust', 'text', `placeholder="${esc(t('sysModal.customIanaPlaceholder'))}" value="${esc(initCust)}"`, 'input mono')) +
      (isOverridden ? `<div class="row re">${resetBtnHtml(true)}</div>` : ''),
    onMount(panel, close) {
      return ctx.mount(panel, close, 'timezone', () => {
        const sel = panel.querySelector<HTMLSelectElement>('#m-tz-sel');
        const cust = panel.querySelector<HTMLInputElement>('#m-tz-cust');
        sel?.addEventListener('change', () => {
          if (sel.value !== '__custom__' && cust) cust.value = '';
        });
        cust?.addEventListener('input', () => {
          if (cust.value.trim() && sel) {
            sel.value = '__custom__';
            syncSelectUi(sel);
          }
        });
      });
    },
    onSubmit(panel, close) {
      return ctx.submit(panel, close, () => {
        const selVal = val(panel, '#m-tz-sel');
        const custVal = val(panel, '#m-tz-cust');
        const tz = selVal === '__custom__' || custVal ? custVal : selVal;
        if (!tz || !isValidTimeZone(tz)) {
          toast(t('sysModal.invalidIanaTz'), 'warn');
          return null;
        }
        return { patch: { timezone: tz }, msg: t('sysModal.timezoneUpdated') };
      });
    },
  });
}

function openLogRetentionModal(info: SystemInfoDTO, ctx: SysModalCtx): void {
  const retDays = info.log_retention_days ?? 30;
  const retText = retDays > 0 ? t('settings.daysCount', { n: retDays }) : t('settings.noAutoCleanup');
  const isOverridden = info.log_retention_source === 'setting';
  const envText =
    info.env_log_retention_days != null
      ? t('sysModal.envRetentionDays', { n: info.env_log_retention_days })
      : t('sysModal.defaultRetentionDays');
  formModal({
    title: t('sysModal.editRetentionTitle'),
    formId: 'sys-ret-form',
    submitLabel: t('sysModal.saveConfig'),
    fieldsHtml:
      `<div class="mut txs">${esc(t('sysModal.currentPrefix'))}<strong>${esc(retText)}</strong>${esc(t('sysModal.paren', { text: envText }))}</div>` +
      fieldHtml('m-ret-val', t('sysModal.retentionDaysLabel'), hInp('m-ret-val', 'number', `min="0" max="3650" step="1" required value="${retDays}"`, 'input mono num')) +
      chipRowHtml([['0', t('sysModal.chipNoCleanup')], ['7', t('sysModal.chipDays', { n: 7 })], ['14', t('sysModal.chipDays', { n: 14 })], ['30', t('sysModal.chipDays', { n: 30 })], ['90', t('sysModal.chipDays', { n: 90 })]], isOverridden),
    onMount(panel, close) {
      return ctx.mount(panel, close, 'log_retention_days', () => bindPresetChips(panel, '#m-ret-val'));
    },
    onSubmit(panel, close) {
      return ctx.submit(panel, close, () => {
        const parsed = parseBoundedInt(val(panel, '#m-ret-val'), 0, 3650);
        if (parsed === null) {
          toast(t('sysModal.intRangeWarn', { min: 0, max: 3650 }), 'warn');
          return null;
        }
        return { patch: { log_retention_days: parsed }, msg: t('sysModal.retentionUpdated') };
      });
    },
  });
}

export function openSysEditModal(
  info: SystemInfoDTO,
  key: SysEditKey,
  onSaved: () => Promise<void>,
): void {
  const epoch = sessionEpoch.value;
  const uid = state.user?.id;
  let modalClosed = false;
  let requestInFlight = false;
  const isAlive = () => !modalClosed && isSessionCurrent(epoch, uid);

  const setInFlight = (panel: HTMLElement, busy: boolean) => {
    requestInFlight = busy;
    const resetEl = panel.querySelector<HTMLButtonElement>('#sys-reset-ovr');
    const submitEl = panel.querySelector<HTMLButtonElement>('[data-sub]');
    if (resetEl) resetEl.disabled = busy;
    if (submitEl) submitEl.disabled = busy;
  };

  const savePatch = async (patch: UpdateSystemSettingsRequest, msg: string): Promise<boolean> => {
    const callEpoch = sessionEpoch.value;
    const callUid = state.user?.id;
    const updated = await api.updateSystemSettings(patch);
    if (modalClosed || !isSessionCurrent(callEpoch, callUid) || !isSessionCurrent(epoch, uid)) {
      return false;
    }
    state.systemInfo = updated;
    syncActiveTimeZone();
    toast(msg, 'ok');
    await onSaved();
    return isAlive();
  };

  const ctx: SysModalCtx = {
    savePatch,
    mount(panel, close, resetKey, extra) {
      extra?.();
      on(panel, '#sys-reset-ovr', async () => {
        if (requestInFlight || !isAlive()) return;
        setInFlight(panel, true);
        try {
          if (await savePatch({ [resetKey]: null }, t('sysModal.resetSuccess'))) {
            close();
          }
        } catch (err) {
          if (isAlive()) {
            toast(err instanceof ApiError ? err.message : t('sysModal.resetFailed'), 'err');
          }
        } finally {
          if (!modalClosed) setInFlight(panel, false);
        }
      });
      return () => {
        modalClosed = true;
      };
    },
    async submit(panel, close, build) {
      if (requestInFlight || !isAlive()) return;
      const built = build();
      if (!built) return;
      setInFlight(panel, true);
      try {
        if (await savePatch(built.patch, built.msg)) {
          close();
        }
      } catch (err) {
        if (isAlive()) {
          toast(err instanceof ApiError ? err.message : t('sysModal.opFailed'), 'err');
        }
      } finally {
        if (!modalClosed) setInFlight(panel, false);
      }
    },
  };

  if (key === 'github_token') {
    openGithubTokenModal(info, ctx);
  } else if (key === 'heartbeat_interval' || key === 'poll_interval') {
    openIntervalModal(info, key, ctx);
  } else if (key === 'allow_registration' || key === 'auto_upgrade') {
    openToggleModal(info, key, ctx);
  } else if (key === 'timezone') {
    openTimezoneModal(info, ctx);
  } else {
    openLogRetentionModal(info, ctx);
  }
}

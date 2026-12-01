import type { SystemInfoDTO, UpdateSystemSettingsRequest } from '../../../shared/types';
import { api, ApiError } from '../api';
import { isSessionCurrent, sessionEpoch } from '../composables/useSession';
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
  return ovr ? btn('恢复默认', 'id="sys-reset-ovr"', `bxs bg${extraCls}`) : '';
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
    ? '环境变量已配置'
    : '未设环境变量（匿名限 60 次/h）';
  formModal({
    title: '配置 GitHub Token',
    formId: 'sys-gh-form',
    submitLabel: '保存配置',
    fieldsHtml:
      `<div class="mut txs">状态：<strong>${info.github_token_configured ? '已配置' : '未配置'}</strong>（${esc(envText)}）</div>` +
      fieldHtml(
        'sys-gh-tok',
        'GitHub PAT（获取 Release SHA-256）',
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
          toast('请输入有效 Token（不含空格）', 'warn');
          return null;
        }
        return { patch: { github_token: tok }, msg: 'GitHub Token 已保存' };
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
  const title = isHb ? '编辑心跳间隔' : '编辑轮询间隔';
  const envName = isHb ? 'CSLITE_HEARTBEAT_INTERVAL' : 'CSLITE_POLL_INTERVAL';
  const envVal = isHb ? info.env_heartbeat_interval : info.env_poll_interval;
  const curVal = isHb ? info.heartbeat_interval : info.poll_interval;
  const isOverridden = (isHb ? info.heartbeat_interval_source : info.poll_interval_source) === 'setting';
  const [min, max, defVal] = isHb ? [10, 3600, 60] : [1, 300, 10];
  const presets: Array<[number, string]> = (isHb ? [30, 60, 120, 300] : [5, 10, 15, 30, 60]).map((n) => [n, `${n}s`]);
  const envText = envVal != null ? `${envName}=${envVal}s` : `默认 ${defVal}s`;

  formModal({
    title,
    formId: 'sys-int-form',
    submitLabel: '保存配置',
    fieldsHtml:
      `<div class="mut txs">当前：<strong>${curVal}s</strong>（${esc(envText)}）</div>` +
      fieldHtml(
        'sys-int-val',
        `${isHb ? '心跳' : '轮询'} (${min}–${max}s)`,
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
          toast(`请输入 ${min}–${max} 之间的整数`, 'warn');
          return null;
        }
        return { patch: { [key]: parsed }, msg: '间隔已更新' };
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
  const envText = envRaw != null ? `${envName}=${envRaw}` : '未设环境变量，默认开启';
  const opts: Array<[string, string]> = isAutoUpg
    ? [['true', `已开启（自动升至 ${info.agent_version || '最新版'}）`], ['false', '已关闭（仅手动升级）']]
    : [['true', '已开启（允许新探针注册）'], ['false', '已关闭（禁止未绑定注册）']];
  formModal({
    title: `编辑探针自动${isAutoUpg ? '升级' : '注册'}`,
    formId: 'sys-reg-form',
    submitLabel: '保存配置',
    fieldsHtml:
      `<div class="mut txs">${esc(envText)}</div>` +
      fieldHtml('sys-reg-sel', isAutoUpg ? '升级策略' : '注册策略', selectHtml('sys-reg-sel', opts, curBool ? 'true' : 'false', 'input')) +
      (isOverridden ? `<div class="row re">${resetBtnHtml(true)}</div>` : ''),
    onMount(panel, close) {
      return ctx.mount(panel, close, key);
    },
    onSubmit(panel, close) {
      return ctx.submit(panel, close, () => ({
        patch: { [key]: val(panel, '#sys-reg-sel') === 'true' },
        msg: '配置已更新',
      }));
    },
  });
}

function openTimezoneModal(info: SystemInfoDTO, ctx: SysModalCtx): void {
  const isOverridden = info.timezone_source === 'setting';
  const isPreset = Boolean(info.timezone && TIMEZONE_PRESETS.some(([z]) => z === info.timezone));
  const tzOpts: Array<[string, string]> = [
    ...TIMEZONE_PRESETS.map(([z, l]): [string, string] => [z, l]),
    ['__custom__', '自定义 IANA 时区…'],
  ];
  const initSel = isPreset ? info.timezone : '__custom__';
  const initCust = !isPreset ? info.timezone : '';
  const envText = info.env_timezone ? `TZ=${info.env_timezone}` : '默认 UTC';
  formModal({
    title: '编辑系统时区',
    formId: 'sys-tz-form',
    submitLabel: '保存配置',
    fieldsHtml:
      `<div class="mut txs">当前：<strong>${esc(info.timezone)}</strong>（${esc(envText)}）</div>` +
      fieldHtml('m-tz-sel', '预设时区', selectHtml('m-tz-sel', tzOpts, initSel, 'input')) +
      fieldHtml('m-tz-cust', '自定义 IANA 时区', hInp('m-tz-cust', 'text', `placeholder="如 Asia/Seoul" value="${esc(initCust)}"`, 'input mono')) +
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
          toast('请输入有效的 IANA 时区', 'warn');
          return null;
        }
        return { patch: { timezone: tz }, msg: '系统时区已更新' };
      });
    },
  });
}

function openLogRetentionModal(info: SystemInfoDTO, ctx: SysModalCtx): void {
  const retDays = info.log_retention_days ?? 30;
  const retText = retDays > 0 ? `${retDays} 天` : '不自动清理';
  const isOverridden = info.log_retention_source === 'setting';
  const envText =
    info.env_log_retention_days != null
      ? `CSLITE_LOG_RETENTION_DAYS=${info.env_log_retention_days} 天`
      : '默认 30 天';
  formModal({
    title: '编辑日志保留策略',
    formId: 'sys-ret-form',
    submitLabel: '保存配置',
    fieldsHtml:
      `<div class="mut txs">当前：<strong>${esc(retText)}</strong>（${esc(envText)}）</div>` +
      fieldHtml('m-ret-val', '保留天数 (0–3650，0 不清理)', hInp('m-ret-val', 'number', `min="0" max="3650" step="1" required value="${retDays}"`, 'input mono num')) +
      chipRowHtml([['0', '不清理'], ['7', '7天'], ['14', '14天'], ['30', '30天'], ['90', '90天']], isOverridden),
    onMount(panel, close) {
      return ctx.mount(panel, close, 'log_retention_days', () => bindPresetChips(panel, '#m-ret-val'));
    },
    onSubmit(panel, close) {
      return ctx.submit(panel, close, () => {
        const parsed = parseBoundedInt(val(panel, '#m-ret-val'), 0, 3650);
        if (parsed === null) {
          toast('请输入 0–3650 之间的整数', 'warn');
          return null;
        }
        return { patch: { log_retention_days: parsed }, msg: '日志保留策略已更新' };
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
          if (await savePatch({ [resetKey]: null }, '已恢复默认配置')) {
            close();
          }
        } catch (err) {
          if (isAlive()) {
            toast(err instanceof ApiError ? err.message : '恢复失败', 'err');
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
          toast(err instanceof ApiError ? err.message : '操作失败', 'err');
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

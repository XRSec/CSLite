import type { SystemInfoDTO, UpdateSystemSettingsRequest } from '../../../shared/types';
import { api, ApiError } from '../api';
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

export function openSysEditModal(
  info: SystemInfoDTO,
  key: SysEditKey,
  onSaved: () => Promise<void>,
): void {
  const savePatch = async (patch: UpdateSystemSettingsRequest, msg: string) => {
    const updated = await api.updateSystemSettings(patch);
    state.systemInfo = updated;
    syncActiveTimeZone();
    toast(msg, 'ok');
    await onSaved();
  };
  const resetBtn = (ovr: boolean, extraCls = '') =>
    ovr ? btn('恢复默认', 'id="sys-reset-ovr"', `bxs bg${extraCls}`) : '';
  const bindReset = (panel: HTMLElement, close: () => void, resetKey: SysEditKey) => {
    on(panel, '#sys-reset-ovr', async () => {
      try {
        await savePatch({ [resetKey]: null }, '已恢复默认配置');
        close();
      } catch (err) {
        toast(err instanceof ApiError ? err.message : '恢复失败', 'err');
      }
    });
  };
  const chipRow = (items: Array<[string | number, string]>, ovr: boolean) =>
    `<div class="row gxs wrap">${items.map(([v, l]) => `<button type="button" class="chip t2xs" data-sys-pre="${v}">${l}</button>`).join('')}${resetBtn(ovr, ' ml-auto')}</div>`;
  const bindChips = (panel: HTMLElement, sel: string) => {
    onAll(panel, '[data-sys-pre]', (c) => {
      const inp = panel.querySelector<HTMLInputElement>(sel);
      if (inp && c.dataset.sysPre !== undefined) inp.value = c.dataset.sysPre;
    });
  };

  if (key === 'github_token') {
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
        (isOverridden ? `<div class="row re">${resetBtn(true)}</div>` : ''),
      onMount(panel, close) {
        bindReset(panel, close, 'github_token');
      },
      async onSubmit(panel, close) {
        const tok = val(panel, '#sys-gh-tok');
        if (!tok || /\s/.test(tok)) {
          toast('请输入有效 Token（不含空格）', 'warn');
          return;
        }
        await savePatch({ github_token: tok }, 'GitHub Token 已保存');
        close();
      },
    });
    return;
  }

  if (key === 'heartbeat_interval' || key === 'poll_interval') {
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
        chipRow(presets, isOverridden),
      onMount(panel, close) {
        bindChips(panel, '#sys-int-val');
        bindReset(panel, close, key);
      },
      async onSubmit(panel, close) {
        const raw = val(panel, '#sys-int-val');
        if (!/^\d+$/.test(raw) || Number(raw) < min || Number(raw) > max) {
          toast(`请输入 ${min}–${max} 之间的整数`, 'warn');
          return;
        }
        await savePatch({ [key]: Number(raw) }, '间隔已更新');
        close();
      },
    });
    return;
  }

  if (key === 'allow_registration' || key === 'auto_upgrade') {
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
        (isOverridden ? `<div class="row re">${resetBtn(true)}</div>` : ''),
      onMount(panel, close) {
        bindReset(panel, close, key);
      },
      async onSubmit(panel, close) {
        await savePatch({ [key]: val(panel, '#sys-reg-sel') === 'true' }, '配置已更新');
        close();
      },
    });
    return;
  }

  if (key === 'timezone') {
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
        (isOverridden ? `<div class="row re">${resetBtn(true)}</div>` : ''),
      onMount(panel, close) {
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
        bindReset(panel, close, 'timezone');
      },
      async onSubmit(panel, close) {
        const selVal = val(panel, '#m-tz-sel');
        const custVal = val(panel, '#m-tz-cust');
        const tz = selVal === '__custom__' || custVal ? custVal : selVal;
        if (!tz || !isValidTimeZone(tz)) {
          toast('请输入有效的 IANA 时区', 'warn');
          return;
        }
        await savePatch({ timezone: tz }, '系统时区已更新');
        close();
      },
    });
    return;
  }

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
      chipRow([['0', '不清理'], ['7', '7天'], ['14', '14天'], ['30', '30天'], ['90', '90天']], isOverridden),
    onMount(panel, close) {
      bindChips(panel, '#m-ret-val');
      bindReset(panel, close, 'log_retention_days');
    },
    async onSubmit(panel, close) {
      const raw = val(panel, '#m-ret-val');
      if (!/^\d+$/.test(raw) || Number(raw) > 3650) {
        toast('请输入 0–3650 之间的整数', 'warn');
        return;
      }
      await savePatch({ log_retention_days: Number(raw) }, '日志保留策略已更新');
      close();
    },
  });
}

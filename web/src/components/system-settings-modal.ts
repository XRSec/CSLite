import type { SystemInfoDTO, UpdateSystemSettingsRequest } from '../../../shared/types';
import { api, ApiError } from '../api';
import { state, syncActiveTimeZone, toast } from '../state';
import { esc, isValidTimeZone, TIMEZONE_PRESETS } from '../utils';
import { btn, fieldHtml, formModal, hInp, on, onAll, selectHtml, syncSelectUi, val } from './ui';

export type SysEditKey =
  | 'allow_registration'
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

  if (key === 'heartbeat_interval' || key === 'poll_interval') {
    const isHb = key === 'heartbeat_interval';
    const title = isHb ? '编辑心跳间隔' : '编辑轮询间隔';
    const envName = isHb ? 'CSLITE_HEARTBEAT_INTERVAL' : 'CSLITE_POLL_INTERVAL';
    const envVal = isHb ? info.env_heartbeat_interval : info.env_poll_interval;
    const curVal = isHb ? info.heartbeat_interval : info.poll_interval;
    const isOverridden = (isHb ? info.heartbeat_interval_source : info.poll_interval_source) === 'setting';
    const [min, max, defVal] = isHb ? [10, 3600, 60] : [1, 300, 10];
    const presets = isHb ? [30, 60, 120, 300] : [5, 10, 15, 30, 60];
    const envText = envVal != null ? `环境变量 ${envName} = ${envVal}s` : `环境变量未设置，默认 ${defVal}s`;

    formModal({
      title,
      formId: 'sys-int-form',
      submitLabel: '保存配置',
      fieldsHtml:
        `<div class="mut txs">当前生效：<strong>${curVal}s</strong>（${esc(envText)}）</div>` +
        fieldHtml(
          'sys-int-val',
          `${isHb ? '心跳间隔' : '轮询间隔'} (${min}–${max} 秒)`,
          hInp('sys-int-val', 'number', `min="${min}" max="${max}" step="1" required value="${curVal}"`, 'input mono num'),
        ) +
        `<div class="row gxs wrap">${presets.map((n) => `<button type="button" class="chip t2xs" data-sys-pre="${n}">${n}s</button>`).join('')}${isOverridden ? btn('恢复环境变量/默认', 'id="sys-reset-ovr"', 'bxs bg ml-auto') : ''}</div>`,
      onMount(panel, close) {
        onAll(panel, '[data-sys-pre]', (c) => {
          const inp = panel.querySelector<HTMLInputElement>('#sys-int-val');
          if (inp && c.dataset.sysPre) inp.value = c.dataset.sysPre;
        });
        on(panel, '#sys-reset-ovr', async () => {
          try {
            await savePatch({ [key]: null }, '已清除自定义覆盖，恢复跟随环境变量/默认');
            close();
          } catch (err) {
            toast(err instanceof ApiError ? err.message : '恢复默认失败', 'err');
          }
        });
      },
      async onSubmit(panel, close) {
        const raw = val(panel, '#sys-int-val');
        if (!/^\d+$/.test(raw) || Number(raw) < min || Number(raw) > max) {
          toast(`请输入 ${min}–${max} 之间的整数秒数`, 'warn');
          return;
        }
        await savePatch({ [key]: Number(raw) }, `${isHb ? '心跳间隔' : '轮询间隔'}已更新`);
        close();
      },
    });
    return;
  }

  if (key === 'allow_registration') {
    const isOverridden = info.allow_registration_source === 'setting';
    const envText =
      info.env_allow_registration != null
        ? `环境变量 CSLITE_ALLOW_REGISTRATION = ${info.env_allow_registration ? 'true' : 'false'}`
        : '环境变量未设置，默认开启';
    formModal({
      title: '编辑探针自动注册',
      formId: 'sys-reg-form',
      submitLabel: '保存配置',
      fieldsHtml:
        `<div class="mut txs">${esc(envText)}</div>` +
        fieldHtml(
          'sys-reg-sel',
          '注册策略',
          selectHtml('sys-reg-sel', [['true', '已开启（允许新探针注册）'], ['false', '已关闭（禁止未绑定注册）']], info.allow_registration ? 'true' : 'false', 'input'),
        ) +
        (isOverridden ? `<div class="row re">${btn('恢复环境变量/默认', 'id="sys-reset-ovr"', 'bxs bg')}</div>` : ''),
      onMount(panel, close) {
        on(panel, '#sys-reset-ovr', async () => {
          try {
            await savePatch({ allow_registration: null }, '已恢复跟随环境变量/默认');
            close();
          } catch (err) {
            toast(err instanceof ApiError ? err.message : '恢复默认失败', 'err');
          }
        });
      },
      async onSubmit(panel, close) {
        await savePatch({ allow_registration: val(panel, '#sys-reg-sel') === 'true' }, '注册策略已更新');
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
    const envText = info.env_timezone ? `环境变量 CSLITE_TIMEZONE / TZ = ${info.env_timezone}` : '环境变量未设置，默认 UTC';
    formModal({
      title: '编辑系统时区',
      formId: 'sys-tz-form',
      submitLabel: '保存配置',
      fieldsHtml:
        `<div class="mut txs">当前生效：<strong>${esc(info.timezone)}</strong>（${esc(envText)}）</div>` +
        fieldHtml('m-tz-sel', '预设时区', selectHtml('m-tz-sel', tzOpts, initSel, 'input')) +
        fieldHtml('m-tz-cust', '自定义 IANA 时区', hInp('m-tz-cust', 'text', `placeholder="如 Asia/Seoul" value="${esc(initCust)}"`, 'input mono')) +
        (isOverridden ? `<div class="row re">${btn('恢复环境变量/默认', 'id="sys-reset-ovr"', 'bxs bg')}</div>` : ''),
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
        on(panel, '#sys-reset-ovr', async () => {
          try {
            await savePatch({ timezone: null }, '已清除自定义时区，恢复跟随环境变量/默认');
            close();
          } catch (err) {
            toast(err instanceof ApiError ? err.message : '恢复默认失败', 'err');
          }
        });
      },
      async onSubmit(panel, close) {
        const selVal = val(panel, '#m-tz-sel');
        const custVal = val(panel, '#m-tz-cust');
        const tz = selVal === '__custom__' || custVal ? custVal : selVal;
        if (!tz || !isValidTimeZone(tz)) {
          toast('请输入有效的 IANA 时区名称 (如 Asia/Shanghai)', 'warn');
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
      ? `环境变量 CSLITE_LOG_RETENTION_DAYS = ${info.env_log_retention_days} 天`
      : '环境变量未设置，默认 30 天';
  formModal({
    title: '编辑日志保留策略',
    formId: 'sys-ret-form',
    submitLabel: '保存配置',
    fieldsHtml:
      `<div class="mut txs">当前生效：<strong>${esc(retText)}</strong>（${esc(envText)}）</div>` +
      fieldHtml('m-ret-val', '保留天数 (0–3650，0 表示不自动清理)', hInp('m-ret-val', 'number', `min="0" max="3650" step="1" required value="${retDays}"`, 'input mono num')) +
      `<div class="row gxs wrap">${[['0', '不清理'], ['7', '7天'], ['14', '14天'], ['30', '30天'], ['90', '90天']].map(([v, l]) => `<button type="button" class="chip t2xs" data-sys-pre="${v}">${l}</button>`).join('')}${isOverridden ? btn('恢复环境变量/默认', 'id="sys-reset-ovr"', 'bxs bg ml-auto') : ''}</div>`,
    onMount(panel, close) {
      onAll(panel, '[data-sys-pre]', (c) => {
        const inp = panel.querySelector<HTMLInputElement>('#m-ret-val');
        if (inp && c.dataset.sysPre !== undefined) inp.value = c.dataset.sysPre;
      });
      on(panel, '#sys-reset-ovr', async () => {
        try {
          await savePatch({ log_retention_days: null }, '已清除自定义保留期，恢复跟随环境变量/默认');
          close();
        } catch (err) {
          toast(err instanceof ApiError ? err.message : '恢复默认失败', 'err');
        }
      });
    },
    async onSubmit(panel, close) {
      const raw = val(panel, '#m-ret-val');
      if (!/^\d+$/.test(raw) || Number(raw) > 3650) {
        toast('请输入 0–3650 之间的整数天数', 'warn');
        return;
      }
      await savePatch({ log_retention_days: Number(raw) }, '日志保留策略已更新');
      close();
    },
  });
}

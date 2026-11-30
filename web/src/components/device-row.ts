import type { DeviceDTO, DeviceHealthSummaryDTO } from '../../../shared/types';
import { icons } from '../icons';
import { derivePollHealth, derivePollHealthSlots, formatCadence, groupPillsHtml, resolvePollThresholds, type PollHealth, type PollSchedule } from '../lib/poll-health';
import { clampPercent, deviceGroupIds, deviceIps, esc, formatDate, formatDuration, formatMemory, formatRate, formatRelativeZh, getMemoryPercent, platformMeta } from '../utils';
import { metricBar, osBadge, statusBadge, uptimeDotsHtml } from './badges';
import { btn, hLnk, hMono, hMs, hMut, hRb, hRow, hStk, hTr, ipCopyHtml } from './ui';

export type OptCol = 'ip' | 'groups' | 'metrics';

export function buildDeviceRowContext(d: DeviceDTO, sched: PollSchedule, hasSystemInfo: boolean) {
  const meta = platformMeta(d.platform);
  const subOs = [d.os_version || meta.label, d.arch].filter(Boolean).join(' · ');
  const { pollSec: pollWinSec, hbSec: hbWinSec } = resolvePollThresholds(sched);
  const cadenceHint = hasSystemInfo
    ? `${formatCadence(sched.pollInterval)}/${formatCadence(sched.heartbeatInterval)}`
    : '';
  const health = derivePollHealth(d, Date.now(), sched);
  const ips = deviceIps(d);
  const encId = encodeURIComponent(d.id);
  return { meta, subOs, sched, pollWinSec, hbWinSec, cadenceHint, health, ips, encId };
}

export function renderExpandedDeviceRow(
  d: DeviceDTO,
  health: PollHealth,
  cadenceHint: string,
  subOs: string,
  ips: string[],
  encId: string,
  visCols: Set<OptCol>,
): string {
  const m = d.metrics;
  const cpu = clampPercent(m?.cpu_usage ?? 0);
  const memPct = getMemoryPercent(m);
  const disk = clampPercent(m?.disk_usage ?? 0);
  const verUp = [d.agent_version ? `v${d.agent_version.replace(/^v/, '')}` : '', m?.uptime ? `开机 ${formatDuration(m.uptime)}` : ''].filter(Boolean).join(' · ') || '—';
  const ek = (l: string, v: string) => `<div class="exp-k"><span class="mut nw">${l}</span>${v}</div>`;
  const em = (l: string, pct: number, valStr: string, tone?: 'ok') =>
    `<div class="exp-m"><span class="mut">${l}</span>${metricBar(pct, tone)}${hMono(valStr, ' num')}</div>`;
  const resHtml = m
    ? em('CPU', cpu, `${cpu.toFixed(1)}%`) +
      (m.load_avg ? ek('负载', `<span class="mono num">${esc(m.load_avg)}</span>`) : '') +
      em('内存', memPct, m.memory_total ? `${formatMemory(m.memory_used)}/${formatMemory(m.memory_total)}` : `${memPct.toFixed(0)}%`, 'ok') +
      em('磁盘', disk, `${disk.toFixed(0)}%`) +
      ek('网络', `<span class="mono num">↓ ${formatRate(m.network_in)} · ↑ ${formatRate(m.network_out)}</span>`)
    : hMs('暂无遥测快照');
  const netHtml =
    ek(
      '主 IP',
      `<span class="row gxs min-w-0">${
        ips[0] ? ipCopyHtml(ips[0]) : '<span class="mut">—</span>'
      }${
        ips.length > 1
          ? `<button type="button" class="tag tag-accent num" data-show-ips="${esc(d.id)}" title="共 ${ips.length} 个 IP · 点击查看全部">+${ips.length - 1}</button>`
          : ''
      }</span>`,
    ) +
    ek('主机名', `<span class="mono truncate" title="${esc(d.hostname || '')}">${esc(d.hostname || '—')}</span>`) +
    ek('系统/架构', `<span class="truncate" title="${esc(subOs)}">${esc(subOs || '—')}</span>`) +
    ek('探针/运行', `<span class="mono num">${esc(verUp)}</span>`);
  const healthHtml =
    ek('状态', statusBadge(d.status)) +
    ek('轮询健康', `<span class="${health.textCls}">${esc(health.label)}</span>`) +
    ek('调度周期', `<span class="mono num">${esc(cadenceHint || '—')}</span>`) +
    ek('最近轮询', `<span class="mono num">${esc(formatDate(d.last_seen))}</span>`) +
    ek('主机 ID', `<span class="mono truncate" title="${esc(d.id)}">${esc(d.id)}</span>`);
  const footHtml =
    `${hLnk(`#/devices/${encId}?tab=metrics&probe=1`, `${icons.activity()} 健康检测`, 'bxs bg', `data-open-dev="${esc(d.id)}"`)}` +
    `${hLnk(`#/devices/${encId}?tab=terminal`, `${icons.console()} 在线终端`, 'bxs bg', `data-open-dev="${esc(d.id)}"`)}` +
    `${hLnk(`#/logs?tab=health&device_id=${encId}`, `${icons.logs()} 健康日志`, 'bxs bg')}` +
    `${btn(`${icons.download()} 升级探针`, `data-upg="${esc(d.id)}"`, 'bxs ba')}` +
    `${btn(`${icons.key()} 安装命令`, `data-deploy="${esc(d.id)}"`, 'bxs bg')}` +
    `${btn(`${icons.edit()} 编辑主机`, `data-edit="${esc(d.id)}"`, 'bxs bg')}` +
    `${btn(`${icons.trash()} 删除主机`, `data-del="${esc(d.id)}"`, 'bxs bg ter')}`;
  const colSpan = 4 + (visCols.has('ip') ? 1 : 0) + (visCols.has('groups') ? 1 : 0) + (visCols.has('metrics') ? 1 : 0);
  return `<tr class="exp-tr" data-exp-detail="${esc(d.id)}"><td colspan="${colSpan}"><div class="exp-b"><div class="exp-g"><div class="exp-s">${hMut('资源监控', 't2xs')}${resHtml}</div><div class="exp-s">${hMut('网络与系统', 't2xs')}${netHtml}</div><div class="exp-s">${hMut('轮询与健康', 't2xs')}${healthHtml}</div></div><div class="row wrap exp-f">${footHtml}</div></div></td></tr>`;
}

export function renderDeviceRowHtml(
  d: DeviceDTO,
  opts: {
    nowMs: number;
    sched: PollSchedule;
    pollWinSec: number;
    hbWinSec: number;
    cadenceHint: string;
    visCols: Set<OptCol>;
    devLabels: string[];
    selected: Set<string>;
    expandedIds: Set<string>;
    groupName: (gid?: string | null) => string;
    histSummary?: DeviceHealthSummaryDTO;
    histLabels?: string[];
  },
): string {
  const { nowMs, sched, pollWinSec, hbWinSec, cadenceHint, visCols, devLabels, selected, expandedIds, groupName, histSummary, histLabels } = opts;
  const meta = platformMeta(d.platform);
  const subOs = [d.os_version || meta.label, d.arch].filter(Boolean).join(' · ');
  const health = derivePollHealth(d, nowMs, sched);
  const slots = histSummary ? histSummary.slots : derivePollHealthSlots(d, 90, nowMs, pollWinSec, hbWinSec);
  const activeSlots = slots.filter((s) => s !== 'empty');
  const availTxt = histSummary
    ? histSummary.uptime_pct !== null
      ? `${histSummary.uptime_pct.toFixed(1)}%`
      : '--'
    : activeSlots.length
      ? `${Math.round((activeSlots.filter((s) => s === 'ok').length / activeSlots.length) * 100)}%`
      : '--';
  const windowLbl = histSummary ? '近 1h' : `近 ${formatCadence(slots.length * pollWinSec)}`;
  const dots = uptimeDotsHtml(slots, {
    label: `${health.label}${cadenceHint ? ` · 调度 ${cadenceHint}` : ''} (${formatRelativeZh(d.last_seen)})`,
    windowSec: histSummary ? 30 : pollWinSec,
    labels: histSummary ? histLabels : undefined,
  });
  const sDot = d.status === 'online' ? 'dot-ok dot-pulse' : d.status === 'busy' ? 'dot-warn dot-pulse' : 'dot-err';
  const sTxt = d.status === 'online' ? '在线' : d.status === 'busy' ? '执行中' : '离线';
  const healthCell = hStk(
    `${hRb(`<span class="row gxs"><span class="dot ${sDot}"></span><span class="${health.textCls} t2xs">${sTxt}</span>${hMs(esc(formatRelativeZh(d.last_seen)), 't2xs num')}</span>${hMs(`${esc(windowLbl)} · ${availTxt}`, 't2xs num')}`, 'gxs')}${dots}`,
    'sxs',
  );

  const ips = deviceIps(d);
  const fullIpTip = ips.length > 1
    ? `${ips.slice(0, 10).join(', ')}${ips.length > 10 ? ` (+${ips.length - 10})` : ''}`
    : [d.ip_address, d.hostname].filter(Boolean).join(' · ') || '—';
  const ipCell = hRow(
    `${ips[0] ? ipCopyHtml(ips[0], 'tsm', `${fullIpTip} · 点击或双击复制`) : `<span class="ip-t mono tsm" title="${esc(fullIpTip)}">${esc(d.hostname || '—')}</span>`}${
      ips.length > 1
        ? `<button type="button" class="tag tag-accent num" data-show-ips="${esc(d.id)}" title="共 ${ips.length} 个 IP · 点击查看">${`+${ips.length - 1}`}</button>`
        : ''
    }`,
    'gxs',
  );

  const gids = deviceGroupIds(d);
  const grpCell = gids.length ? groupPillsHtml(gids, groupName) : hMs('—');
  const m = d.metrics;
  const metCell = m
    ? hMono(`CPU ${clampPercent(m.cpu_usage).toFixed(0)}% · 内存 ${getMemoryPercent(m).toFixed(0)}%`, 'txs num')
    : hMs('—');
  const hostTip = [d.id, subOs].filter(Boolean).join(' · ');
  const encId = encodeURIComponent(d.id);
  const isExp = expandedIds.has(d.id);

  const cells: Array<string | [string, string?]> = [
    [
      `<input type="checkbox" class="row-chk" data-id="${esc(d.id)}"${selected.has(d.id) ? ' checked' : ''} aria-label="选择 ${esc(d.name)}">`,
      'col-chk',
    ],
    [
      hRow(
        `<button type="button" class="exp-btn chev${isExp ? '' : ' rot'}" data-exp-btn="${esc(d.id)}" aria-expanded="${isExp ? 'true' : 'false'}" title="${isExp ? '收起详情' : '展开详情'}">${icons.chevronDown()}</button><a href="#/devices/${encId}" data-open-dev="${esc(d.id)}" title="${esc(hostTip)}">${osBadge(d.platform, 'sm')}</a><a href="#/devices/${encId}" class="node-link truncate max-w-260" data-open-dev="${esc(d.id)}" title="${esc(hostTip)}"><strong>${esc(d.name)}</strong></a>`,
        'gxs min-w-0',
      ),
      'col-host',
    ],
    [healthCell, 'col-health'],
    ...(visCols.has('ip') ? [[ipCell, 'col-ip'] as [string, string]] : []),
    ...(visCols.has('groups') ? [grpCell] : []),
    ...(visCols.has('metrics') ? [metCell] : []),
    [
      `<div class="re gxs">${hLnk(`#/devices/${encId}`, icons.cog(), 'bxs ba', `data-open-dev="${esc(d.id)}" title="管理主机" aria-label="管理"`)}${hLnk(`#/devices/${encId}?tab=terminal`, icons.console(), 'bxs bg', `data-open-dev="${esc(d.id)}" title="在线终端" aria-label="终端"`)}</div>`,
      'col-act tr',
    ],
  ];
  const mainTr = hTr(
    cells,
    devLabels,
    `class="dev-row${isExp ? ' is-exp' : ''}" data-exp-row="${esc(d.id)}"`,
  );
  return isExp ? mainTr + renderExpandedDeviceRow(d, health, cadenceHint, subOs, ips, encId, visCols) : mainTr;
}

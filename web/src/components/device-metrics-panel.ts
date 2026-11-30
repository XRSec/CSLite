import type { CommandLogDTO, DeviceDTO, HealthHistoryRange, HealthHistoryResponse } from '../../../shared/types';
import { api } from '../api';
import { icons } from '../icons';
import { derivePollHealth, derivePollHealthSlots, formatCadence, type PollSchedule } from '../lib/poll-health';
import { getTelemetrySeries } from '../state';
import { clampPercent, esc, formatDate, formatDuration, formatElapsed, formatMemory, formatRate, formatRelativeZh, getMemoryPercent, stripAnsi } from '../utils';
import { bindAdaptiveDotStrips, bindUptimeTooltips, exitCodeBadge, healthTimelineHtml, metricBar, statusBadge, uptimeDotsHtml } from './badges';
import { bindChartTooltips, networkBarChartHtml, singleBarChartHtml, type NetChartMode } from './charts';
import type { DetailTab, HealthProbeState } from './device-detail-panels';
import { bindCopyButtons, btn, copyBtnHtml, hCard, hLnk, hMono, hMs, hMut, hPre, hRb, hRow, hRw, hTag, onAll, tabsHtml } from './ui';

export interface MetricsPanelContext {
  device: DeviceDTO;
  recentLogs: CommandLogDTO[];
  healthProbe: HealthProbeState;
  pollSchedule: () => PollSchedule;
  getHealthRange: () => 'live' | HealthHistoryRange;
  setHealthRange: (r: 'live' | HealthHistoryRange) => void;
  getHealthCache: () => Partial<Record<HealthHistoryRange, HealthHistoryResponse>>;
  getHealthLoading: () => boolean;
  setHealthLoading: (v: boolean) => void;
  nextHealthReqSeq: () => number;
  getHealthReqSeq: () => number;
  getNetMode: () => NetChartMode;
  setNetMode: (m: NetChartMode) => void;
  getActiveTab: () => DetailTab;
  resolveTzParam: () => string | undefined;
  isStale: () => boolean;
  runHealthProbe: () => Promise<void>;
}

export function renderDeviceMetricsPanel(panel: HTMLElement, st: MetricsPanelContext): void {
  const { device, recentLogs, healthProbe } = st;
  const m = device.metrics;
  const series = getTelemetrySeries(device.id, m);
  const realSamples = series.filter((s) => !s.seeded).length;
  const sampleSub = realSamples > 1 ? `手动采样 ${realSamples} 点` : '';
  const cpu = clampPercent(m?.cpu_usage ?? 0);
  const memPct = getMemoryPercent(m);
  const disk = clampPercent(m?.disk_usage ?? 0);
  const sched = st.pollSchedule();
  const pollSec = Math.max(5, Number(sched.pollInterval) || 60);
  const hbSec = Math.max(pollSec, Number(sched.heartbeatInterval) || Math.max(300, pollSec * 5));
  const health = derivePollHealth(device, Date.now(), sched);
  const lastPollAt = device.last_seen ? formatDate(device.last_seen) : '--';
  const sysRows: Array<[string, string]> = [
    ['主机 ID', hMono(esc(device.id))],
    ['探针版本', hMono(esc(device.agent_version ? `v${device.agent_version.replace(/^v/, '')}` : '—'))],
    ['调度周期', hMono(`${esc(formatCadence(pollSec))} / ${esc(formatCadence(hbSec))}`, ' num')],
    ['开机时长', hMono(esc(formatDuration(m?.uptime)), ' num')],
  ];

  const healthRange = st.getHealthRange();
  const healthCache = st.getHealthCache();
  const healthLoading = st.getHealthLoading();
  const netMode = st.getNetMode();
  const rangeMeta: Record<HealthHistoryRange, [string, string]> = {
    '1h': ['1小时', '30s/格'],
    '24h': ['24小时', '15m/格'],
    '7d': ['7天', '1h/格'],
    '30d': ['30天', '6h/格'],
  };
  const rangeTabs = tabsHtml(
    [['live', '实时'], ['1h', '1小时'], ['24h', '24小时'], ['7d', '7天'], ['30d', '30天']],
    healthRange,
    'data-dd-hrange',
    true,
  );

  let passiveBadgeHtml = `<span class="bdg ${health.badgeCls}"><span class="dot"></span>${esc(health.label)}</span>`;
  let passiveSubHtml = `被动轮询 · 最近轮询请求：${esc(formatRelativeZh(device.last_seen))}${lastPollAt !== '--' ? ` (${esc(lastPollAt)})` : ''}`;
  let passiveBodyHtml = `<div class="up-wrap">${uptimeDotsHtml(derivePollHealthSlots(device, 60, Date.now(), pollSec, hbSec), { lg: true, label: health.label, windowSec: pollSec })}<div class="rb t2xs mut mt-1"><span>60 窗口前</span><span>${esc(formatCadence(pollSec))}/格</span><span>当前</span></div></div>`;

  if (healthRange !== 'live') {
    const [shortLbl, descLbl] = rangeMeta[healthRange];
    const hist = healthCache[healthRange];
    const pct = hist?.overall_uptime_pct ?? null;
    const pctCls = pct === null ? 'bd-m' : pct >= 98 ? 'bd-ok' : pct >= 85 ? 'bd-wn' : 'bd-er';
    passiveBadgeHtml = hist
      ? `<span class="bdg ${pctCls}"><span class="dot"></span>${shortLbl}可用率 ${pct !== null ? `${pct.toFixed(1)}%` : '--'}</span>`
      : `<span class="bdg bd-m">${healthLoading ? '加载中…' : '暂无历史'}</span>`;
    passiveSubHtml = `心跳历史${lastPollAt !== '--' ? ` · 最近轮询 ${esc(lastPollAt)}` : ''}`;
    passiveBodyHtml = hist
      ? `${healthTimelineHtml(hist.buckets, {
          leftAxis: hist.buckets[0]?.label ?? '',
          centerAxis: `${descLbl} · ${hist.timezone}`,
          rightAxis: '当前',
          label: `${device.name} 健康时间轴`,
        })}<div class="row gsm t2xs mut up-leg"><span class="row gxs"><i class="leg-dot up-ok"></i>正常</span><span class="row gxs"><i class="leg-dot up-warn"></i>波动</span><span class="row gxs"><i class="leg-dot up-err"></i>离线</span><span class="row gxs"><i class="leg-dot up-empty"></i>无记录</span></div>`
      : `<div class="mut txs p-2">${healthLoading ? '正在加载健康历史…' : '暂无该时段心跳记录'}</div>`;
  }

  const passiveHeadHtml = hCard(
    `${hRb(`<div>${hRw(`<h3 class="card-title">资源概览</h3>${passiveBadgeHtml}`)}${hMut(passiveSubHtml, 'txs mt-1')}</div>${rangeTabs}`, 'wrap gxs')}${passiveBodyHtml}`,
    'sxs mb-2',
  );

  const encId = encodeURIComponent(device.id);
  const healthLogsLink = hLnk(`#/logs?tab=health&device_id=${encId}`, '历史健康日志 →', 'bxs bg');
  const hasProbe = healthProbe.running || Boolean(healthProbe.status) || Boolean(healthProbe.output);
  const recentHealth = !hasProbe ? recentLogs.find((l) => (l.command_name ?? '').startsWith('health-probe:')) : undefined;
  const probeBodyHtml = hPre(
    healthProbe.output
      ? esc(healthProbe.output)
      : hMs(healthProbe.running ? '等待探针下次轮询回传检测结果…' : '(无输出)', ''),
  );
  const probeCardHtml = hasProbe
    ? hCard(
        `${hRb(
          `${hRw(`<strong>主动健康检测结果</strong>${healthProbe.status ? statusBadge(healthProbe.status) : ''}${healthProbe.exitCode !== null ? exitCodeBadge(healthProbe.exitCode, healthProbe.status) : ''}`)}${hRw(`${hMs(esc(formatElapsed(healthProbe.startedAt, healthProbe.completedAt)), 't2xs mono num')}${healthProbe.updatedAt ? hMs(esc(formatRelativeZh(healthProbe.updatedAt)), 't2xs') : ''}${healthProbe.output ? copyBtnHtml(healthProbe.output, 'bxs bg') : ''}${healthLogsLink}`)}`,
          'wrap gxs',
        )}${probeBodyHtml}`,
        'sxs mb-2',
      )
    : recentHealth
      ? hCard(
          hRb(
            `<div class="min-w-0 flex-1">${hRw(`<strong>主动健康检测结果</strong>${statusBadge(recentHealth.status)}${exitCodeBadge(recentHealth.exit_code, recentHealth.status)}${hMs(`上次检测 ${esc(formatRelativeZh(recentHealth.completed_at || recentHealth.started_at))}`, 't2xs')}`)}${recentHealth.output_preview ? `<div class="mut txs mono truncate max-w-460 mt-1">${esc(stripAnsi(recentHealth.output_preview))}</div>` : ''}</div>${hRw(`${btn(`${icons.activity()} 立即检测`, 'data-health-probe', 'bxs bp')}${healthLogsLink}`)}`,
            'wrap gxs',
          ),
          'mb-2',
        )
      : hCard(
          hRb(
            `<div><strong>主动健康检测结果</strong>${hMut('尚未执行主动检测', 'txs mt-1')}</div>${hRw(`${btn(`${icons.activity()} 立即检测`, 'data-health-probe', 'bsm bg')}${healthLogsLink}`)}`,
            'wrap gxs',
          ),
          'mb-2',
        );

  const mCard = (lbl: string, valTxt: string, rightTop: string, chart: string) =>
    hCard(`<div class="rb"><div>${hMut(lbl)}<div class="metric-big num">${valTxt}</div></div><div class="tr">${hTag(rightTop, 'mono num')}${sampleSub ? hMut(sampleSub, 't2xs mt-1') : ''}</div></div>${chart}`, 'metric-card');

  panel.innerHTML =
    passiveHeadHtml +
    probeCardHtml +
    `<div class="grid-2">` +
    mCard('CPU 负载', m ? `${cpu.toFixed(1)}%` : '—', `Load ${esc(m?.load_avg || '—')}`, singleBarChartHtml({ samples: series, pick: (s) => s.cpu, label: 'CPU' })) +
    mCard('内存占用', m ? `${memPct.toFixed(1)}%` : '—', m ? `${formatMemory(m.memory_used)}${m.memory_total ? `/${formatMemory(m.memory_total)}` : ''}` : '—', singleBarChartHtml({ samples: series, pick: (s) => s.memPct, label: '内存', tone: 'mint' })) +
    hCard(`${hRb(`<div>${hMut('网络吞吐')}${hRow(`<span class="net-pill net-tx num">↑ ${m ? formatRate(m.network_out) : '—'}</span><span class="net-pill net-rx num">↓ ${m ? formatRate(m.network_in) : '—'}</span>`, 'gxs mt-1')}</div>${tabsHtml([['both', '双向'], ['tx', '上传'], ['rx', '下载']], netMode, 'data-net-mode', true)}`, 'wrap gxs')}${networkBarChartHtml(series, netMode)}`, 'metric-card') +
    hCard(`<div class="rb"><div>${hMut('磁盘与系统')}<div class="metric-big num">${m ? `${disk.toFixed(1)}%` : '—'}</div></div>${hTag(m?.disk_total ? `总计 ${formatMemory(m.disk_total)}` : '根分区', 'mono')}</div>${metricBar(disk)}<div class="sys-kv">${sysRows.map(([k, v]) => `<div>${hMs(k, 't2xs')}<div class="tsm truncate">${v}</div></div>`).join('')}</div>`, 'metric-card ssm') +
    `</div>`;

  bindChartTooltips(panel);
  bindUptimeTooltips(panel);
  bindAdaptiveDotStrips(panel);
  bindCopyButtons(panel);
  onAll(panel, '[data-dd-hrange]', (b) => {
    const next = b.dataset.ddHrange as 'live' | HealthHistoryRange | undefined;
    if (!next || next === healthRange) return;
    st.setHealthRange(next);
    if (next === 'live' || healthCache[next]) {
      renderDeviceMetricsPanel(panel, st);
      return;
    }
    const seq = st.nextHealthReqSeq();
    st.setHealthLoading(true);
    renderDeviceMetricsPanel(panel, st);
    api
      .getHealthHistory({ range: next, device_id: device.id, tz: st.resolveTzParam(), dense: 1 })
      .then((res) => {
        if (st.isStale() || seq !== st.getHealthReqSeq()) return;
        healthCache[next] = res;
      })
      .catch(() => {})
      .finally(() => {
        if (!st.isStale() && seq === st.getHealthReqSeq()) {
          st.setHealthLoading(false);
          if (st.getActiveTab() === 'metrics') renderDeviceMetricsPanel(panel, st);
        }
      });
  });
  onAll(panel, '[data-health-probe]', () => void st.runHealthProbe());
  onAll(panel, '[data-net-mode]', (b) => {
    st.setNetMode((b.dataset.netMode as NetChartMode) || 'both');
    renderDeviceMetricsPanel(panel, st);
  });
}

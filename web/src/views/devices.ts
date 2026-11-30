import type { DeviceDTO, DeviceHealthSummaryDTO, GroupDTO, PlatformType } from '../../../shared/types';
import { api, ApiError } from '../api';
import { bindAdaptiveDotStrips, fitAdaptiveDotStrips, type PollSlotState } from '../components/badges';
import { openUpgradeDevicesModal, showDeviceIpsModal } from '../components/device-modals';
import { buildDeviceRowContext, renderDeviceRowHtml, renderExpandedDeviceRow, type OptCol } from '../components/device-row';
import { paramsFromCreateResponse, showInstallModal } from '../components/install-modal';
import {
  ADD_PLAT_OPTS,
  bindChange,
  bindCopyButtons,
  bindSearchInput,
  btn,
  confirmModal,
  fieldHtml,
  formModal,
  hEmp,
  hInp,
  hRow,
  hRw,
  hThTr,
  on,
  onAll,
  PLAT_OPTS,
  selectHtml,
  tableHtml,
  val,
} from '../components/ui';
import { icons } from '../icons';
import {
  derivePollHealth,
  derivePollHealthSlots,
  formatCadence,
  groupPillsHtml,
  groupToneClass,
  resolvePollThresholds,
  type PollHealth,
  type PollSchedule,
} from '../lib/poll-health';
import { navigate, type RouteContext } from '../router';
import { createRef, loadCachedHealthHistory, loadFleetSnapshot, saveCachedHealthHistory } from '../lib/fleet-cache';
import { openHostTab, registerCleanup, state, syncHostTabs, syncActiveTimeZone, toast } from '../state';
import {
  deviceGroupIds,
  deviceIps,
  esc,
  getActiveTimeZone,
  platformMeta,
} from '../utils';

export {
  derivePollHealth,
  derivePollHealthSlots,
  formatCadence,
  groupPillsHtml,
  groupToneClass,
  openUpgradeDevicesModal,
  showDeviceIpsModal,
  type PollHealth,
  type PollSchedule,
  type PollSlotState,
};


const DEV_COLS_KEY = 'cslite_dev_cols';
const VALID_OPT_COLS = new Set<OptCol>(['ip', 'groups', 'metrics']);

function loadDevCols(): Set<OptCol> {
  try {
    const raw = JSON.parse(localStorage.getItem(DEV_COLS_KEY) || '[]') as unknown[];
    if (Array.isArray(raw)) return new Set(raw.filter((c): c is OptCol => VALID_OPT_COLS.has(c as OptCol)));
  } catch { /* ignore */ }
  return new Set<OptCol>();
}

function saveDevCols(cols: Set<OptCol>): void {
  try { localStorage.setItem(DEV_COLS_KEY, JSON.stringify(Array.from(cols))); } catch { /* ignore */ }
}

export async function renderDevices(ctx: RouteContext): Promise<void> {
  const uid = state.user?.id;
  const cachedSnap = loadFleetSnapshot(uid);
  const initTz = getActiveTimeZone() || undefined;
  const cachedHist = loadCachedHealthHistory(uid, `dash:1h:${initTz || ''}`);
  const devicesRef = createRef<DeviceDTO[]>(cachedSnap.devices);
  const groupsRef = createRef<GroupDTO[]>(cachedSnap.groups);
  let devices: DeviceDTO[] = devicesRef.value;
  let groups: GroupDTO[] = groupsRef.value;
  let healthMap = new Map<string, DeviceHealthSummaryDTO>(
    (cachedHist?.devices ?? []).map((s) => [s.device_id, s]),
  );
  let healthLabels: string[] = (cachedHist?.buckets ?? []).map((b) => b.label);
  let lastHistSig = cachedHist ? JSON.stringify(cachedHist) : '';
  let hadPaint = false;
  let search = '';
  let statusFilter = '';
  let platformFilter = '';
  let groupFilter = '';
  let bulkGroupTarget = '';
  let colsOpen = false;
  const visCols = loadDevCols();
  const selected = new Set<string>();
  const expandedIds = new Set<string>();

  const closeCols = (refocus = false) => {
    if (!colsOpen) return;
    colsOpen = false;
    ctx.root.querySelector('#dev-cols-pop')?.classList.add('hidden');
    const btnEl = ctx.root.querySelector<HTMLElement>('#dev-cols-btn');
    btnEl?.setAttribute('aria-expanded', 'false');
    if (refocus) btnEl?.focus();
  };
  const onDocClick = (ev: Event) => {
    if (!colsOpen) return;
    const t = ev.target as HTMLElement | null;
    if (!t?.closest('#dev-cols-pop') && !t?.closest('#dev-cols-btn')) closeCols(false);
  };
  const onDocKey = (ev: KeyboardEvent) => {
    if (colsOpen && ev.key === 'Escape' && !ev.isComposing && ev.keyCode !== 229) closeCols(true);
  };
  document.addEventListener('click', onDocClick);
  document.addEventListener('keydown', onDocKey);
  registerCleanup(() => {
    document.removeEventListener('click', onDocClick);
    document.removeEventListener('keydown', onDocKey);
  });

  const loadData = async (silent = false, forceFull = false) => {
    const tzParam = getActiveTimeZone() || undefined;
    try {
      const [fleet, , hist] = await Promise.all([
        api.fetchFleet({ forceFull }),
        state.systemInfo
          ? Promise.resolve(state.systemInfo)
          : api
              .getSystemInfo()
              .then((s) => {
                state.systemInfo = s;
                syncActiveTimeZone();
                return s;
              })
              .catch(() => null),
        api.getHealthHistory({ range: '1h', tz: tzParam, dense: 1 }).catch(() => null),
      ]);
      if (ctx.isStale()) return;

      let histChanged = false;
      if (hist) {
        const nextHistSig = JSON.stringify(hist);
        if (nextHistSig !== lastHistSig) {
          histChanged = true;
          lastHistSig = nextHistSig;
          healthMap = new Map(hist.devices.map((s) => [s.device_id, s]));
          healthLabels = hist.buckets.map((b) => b.label);
          saveCachedHealthHistory(state.user?.id, `dash:1h:${tzParam || ''}`, hist);
        }
      }

      devicesRef.value = fleet.devices;
      groupsRef.value = fleet.groups;
      devices = fleet.devices;
      groups = fleet.groups;
      state.devicesCache = devices;
      state.groupsCache = groups;
      syncHostTabs(devices);
      const validIds = new Set(devices.map((d) => d.id));
      for (const id of Array.from(selected)) if (!validIds.has(id)) selected.delete(id);
      for (const id of Array.from(expandedIds)) if (!validIds.has(id)) expandedIds.delete(id);

      if (!hadPaint || fleet.structureChanged || fleet.groupsChanged || histChanged) {
        renderView();
      } else if (fleet.changedIds.length > 0) {
        patchRows(fleet.changedIds);
      }
    } catch (err) {
      if (!silent && !ctx.isStale()) toast(err instanceof ApiError ? err.message : '加载主机列表失败', 'err');
    }
  };

  const getFiltered = (): DeviceDTO[] => {
    const q = search.trim().toLowerCase();
    return devices.filter((d) => {
      if (statusFilter && d.status !== statusFilter) return false;
      if (platformFilter && platformMeta(d.platform).key !== platformFilter) return false;
      const gids = deviceGroupIds(d);
      if (groupFilter === '__none__' && gids.length > 0) return false;
      if (groupFilter && groupFilter !== '__none__' && !gids.includes(groupFilter)) return false;
      if (q && !`${d.name} ${d.hostname ?? ''} ${deviceIps(d).join(' ')} ${d.id}`.toLowerCase().includes(q)) return false;
      return true;
    });
  };

  const groupName = (gid?: string | null): string => (gid ? groups.find((g) => g.id === gid)?.name ?? gid : '');
  const groupOpts = (head: string, extra?: [string, string]): Array<[string, string]> => [
    ['', head],
    ...(extra ? [extra] : []),
    ...groups.map((g): [string, string] => [g.id, g.name]),
  ];

  const getSched = (): PollSchedule => ({
    pollInterval: state.systemInfo?.poll_interval,
    heartbeatInterval: state.systemInfo?.heartbeat_interval,
  });

  const buildRowCtx = (d: DeviceDTO) => buildDeviceRowContext(d, getSched(), Boolean(state.systemInfo));

  const buildRowOpts = () => {
    const sched = getSched();
    const { pollSec: pollWinSec, hbSec: hbWinSec } = resolvePollThresholds(sched);
    const showIp = visCols.has('ip');
    const showGrp = visCols.has('groups');
    const showMet = visCols.has('metrics');
    return {
      nowMs: Date.now(),
      sched,
      pollWinSec,
      hbWinSec,
      cadenceHint: state.systemInfo ? `${formatCadence(sched.pollInterval)}/${formatCadence(sched.heartbeatInterval)}` : '',
      visCols,
      devLabels: ['', '主机', '轮询健康值', ...(showIp ? ['IP'] : []), ...(showGrp ? ['分组'] : []), ...(showMet ? ['资源负载'] : []), ''],
      selected,
      expandedIds,
      groupName,
      histLabels: healthLabels,
    };
  };

  const renderView = () => {
    const filtered = getFiltered();
    const allChecked = filtered.length > 0 && filtered.every((d) => selected.has(d.id));
    const allExp = filtered.length > 0 && filtered.every((d) => expandedIds.has(d.id));
    const onlineCount = devices.filter((d) => d.status === 'online').length;
    const rowCfg = buildRowOpts();
    const showIp = visCols.has('ip');
    const showGrp = visCols.has('groups');
    const showMet = visCols.has('metrics');
    const isSlim = !showIp && !showGrp && !showMet;

    const rowsHtml = filtered
      .map((d) => renderDeviceRowHtml(d, { ...rowCfg, histSummary: healthMap.get(d.id) }))
      .join('');

    const statusOpts: Array<[string, string]> = [['', '全部状态'], ['online', '在线'], ['busy', '执行中'], ['offline', '已离线']];
    const platOpts: Array<[string, string]> = [['', '全部平台'], ...PLAT_OPTS];
    const grpOpts = groupOpts('全部分组', ['__none__', '未分组']);
    const bulkGrpOpts = groupOpts('加入分组…', ['__none__', '清空所有分组']);
    const colOptsHtml = [
      '<label class="col-opt dis"><input type="checkbox" checked disabled><span>主机</span></label>',
      '<label class="col-opt dis"><input type="checkbox" checked disabled><span>轮询健康值</span></label>',
      ...([['ip', 'IP 地址'], ['groups', '分组'], ['metrics', '资源负载']] as Array<[OptCol, string]>).map(
        ([k, lbl]) => `<label class="col-opt"><input type="checkbox" class="col-vis-chk" value="${k}"${visCols.has(k) ? ' checked' : ''}><span>${lbl}</span></label>`,
      ),
      '<label class="col-opt dis"><input type="checkbox" checked disabled><span>操作</span></label>',
    ].join('');

    const emptyHtml = hEmp(
      devices.length === 0
        ? `<div class="emp-ico">${icons.devices()}</div><h3>暂无纳管主机</h3><p class="mut tsm">绑定首台设备，开启实时监控与远程终端。</p><div class="mt-3">${btn(`${icons.plus()} 绑定主机`, 'id="emp-add-device"', 'bp')}</div>`
        : `<h3>无匹配主机</h3><p class="mut tsm">请调整搜索或筛选条件。</p><div class="mt-2">${btn('清除筛选', 'id="emp-clear-filter"', 'bsm bg')}</div>`,
      'emp-box',
    );

    ctx.root.innerHTML =
      `<div class="card tb-c"><div class="toolbar"><div class="search-wrap">${icons.search()}${hInp('f-search', 'search', `placeholder="搜索主机名 / IP / ID..." value="${esc(search)}"`, 'input input-pill ism')}</div>${selectHtml('f-platform', platOpts, platformFilter)}${selectHtml('f-group', grpOpts, groupFilter)}${selectHtml('f-status', statusOpts, statusFilter)}<span class="count-pill num" id="dev-count-pill">共 ${esc(filtered.length)}${filtered.length !== devices.length ? ` / ${esc(devices.length)}` : ''} 台主机 · <span class="tok">${esc(onlineCount)} 在线</span></span>${hRow(`${filtered.length ? btn(allExp ? '收起全部' : '展开全部', 'id="dev-toggle-all"', 'bsm bg') : ''}<div class="col-pick">${btn(`${icons.settings()} 表头`, `id="dev-cols-btn" aria-haspopup="true" aria-expanded="${colsOpen ? 'true' : 'false'}" title="自定义显示列"`, 'bsm bg')}<div id="dev-cols-pop" class="csel-pop col-pop${colsOpen ? '' : ' hidden'}"><div class="col-pop-hd">自定义表头列</div>${colOptsHtml}</div></div>${btn(`${icons.refresh()} 刷新`, 'id="dev-refresh" title="刷新列表"', 'bsm bg')}${btn(`${icons.plus()} 绑定主机`, 'id="btn-add-device"', 'bsm bp')}`, 'gxs ml-auto')}</div>` +
      (selected.size > 0
        ? `<div class="bulk-bar"><span class="tsm">已选 <strong class="num">${selected.size}</strong> 台主机</span>${hRw(`${selectHtml('bulk-grp-sel', bulkGrpOpts, bulkGroupTarget, 'input ixs')}${btn('应用分组', 'id="bulk-grp-apply"', 'bxs bg')}${btn(`${icons.console()} 批量执行`, 'id="bulk-console"', 'bxs ba')}${btn(`${icons.download()} 批量升级`, 'id="bulk-upgrade"', 'bxs bg')}${btn(`${icons.trash()} 批量删除`, 'id="bulk-delete"', 'bxs be')}${btn('清空', 'id="bulk-clear"', 'bxs bg')}`)}</div>`
        : '') +
      `</div>` +
      `<div class="card card-tbl mt-3">${
        rowsHtml
          ? tableHtml(
              [
                [`<input type="checkbox" id="chk-all"${allChecked ? ' checked' : ''} aria-label="全选">`, 'col-chk'],
                ['主机', 'col-host'],
                ['轮询健康值', 'col-health'],
                ...(showIp ? [['IP', 'col-ip'] as [string, string]] : []),
                ...(showGrp ? ['分组'] : []),
                ...(showMet ? ['资源负载'] : []),
                [hThTr(), 'col-act'],
              ],
              rowsHtml,
              '',
              `tbl-r${isSlim ? ' tbl-slim' : ''}`,
            )
          : emptyHtml
      }</div>`;

    hadPaint = true;
    bindEvents(filtered);
    bindAdaptiveDotStrips(ctx.root);
  };

  const syncToggleAllBtn = (filtered = getFiltered()) => {
    const b = ctx.root.querySelector('#dev-toggle-all');
    if (b) {
      const allNow = filtered.length > 0 && filtered.every((d) => expandedIds.has(d.id));
      b.textContent = allNow ? '收起全部' : '展开全部';
    }
  };

  const setRowExpanded = (id: string, nextOpen: boolean) => {
    const tr = Array.from(ctx.root.querySelectorAll<HTMLElement>('[data-exp-row]')).find(
      (el) => el.dataset.expRow === id,
    );
    if (!tr) return;
    const existingExp =
      tr.nextElementSibling?.matches('tr.exp-tr') &&
      (tr.nextElementSibling as HTMLElement).dataset.expDetail === id
        ? (tr.nextElementSibling as HTMLElement)
        : null;
    const expBtn = tr.querySelector<HTMLElement>('.exp-btn');
    if (nextOpen) {
      expandedIds.add(id);
      tr.classList.add('is-exp');
      expBtn?.classList.remove('rot');
      expBtn?.setAttribute('aria-expanded', 'true');
      if (expBtn) expBtn.title = '收起详情';
      if (!existingExp) {
        const dev = devices.find((d) => d.id === id);
        if (dev) {
          const c = buildRowCtx(dev);
          tr.insertAdjacentHTML('afterend', renderExpandedDeviceRow(dev, c.health, c.cadenceHint, c.subOs, c.ips, c.encId, visCols));
          const inserted = tr.nextElementSibling;
          if (inserted) bindExpRowEvents(inserted);
        }
      }
    } else {
      expandedIds.delete(id);
      tr.classList.remove('is-exp');
      expBtn?.classList.add('rot');
      expBtn?.setAttribute('aria-expanded', 'false');
      if (expBtn) expBtn.title = '展开详情';
      existingExp?.remove();
    }
  };

  const toggleExpand = (id?: string) => {
    if (!id) return;
    setRowExpanded(id, !expandedIds.has(id));
    syncToggleAllBtn();
  };

  const bindRowScope = (scope: ParentNode) => {
    bindExpRowEvents(scope);
    onAll(scope, '[data-exp-btn]', (el, ev) => {
      ev.stopPropagation();
      toggleExpand(el.dataset.expBtn);
    });
    onAll(scope, '[data-exp-row]', (el, ev) => {
      if ((ev.target as HTMLElement | null)?.closest('a,button,input,label')) return;
      toggleExpand(el.dataset.expRow);
    });
    if (scope instanceof Element && scope.matches('[data-exp-row]')) {
      scope.addEventListener('click', (ev) => {
        if ((ev.target as HTMLElement | null)?.closest('a,button,input,label')) return;
        toggleExpand((scope as HTMLElement).dataset.expRow);
      });
    }
  };

  const patchRows = (changedIds: string[]) => {
    if (!hadPaint || statusFilter || groupFilter || search) {
      renderView();
      return;
    }
    const filtered = getFiltered();
    const byId = new Map(filtered.map((d) => [d.id, d]));
    const rowsById = new Map<string, HTMLElement>();
    ctx.root.querySelectorAll<HTMLElement>('[data-exp-row]').forEach((el) => {
      if (el.dataset.expRow) rowsById.set(el.dataset.expRow, el);
    });
    for (const id of changedIds) {
      if (!byId.has(id) || !rowsById.has(id)) {
        renderView();
        return;
      }
    }

    const countPill = ctx.root.querySelector('#dev-count-pill');
    if (countPill) {
      const onlineCount = devices.filter((d) => d.status === 'online').length;
      countPill.innerHTML = `共 ${esc(filtered.length)}${filtered.length !== devices.length ? ` / ${esc(devices.length)}` : ''} 台主机 · <span class="tok">${esc(onlineCount)} 在线</span>`;
    }

    const rowCfg = buildRowOpts();
    const tmpTbody = document.createElement('tbody');

    for (const id of changedIds) {
      const d = byId.get(id)!;
      const oldTr = rowsById.get(id)!;
      const oldExp =
        oldTr.nextElementSibling?.matches('tr.exp-tr') &&
        (oldTr.nextElementSibling as HTMLElement).dataset.expDetail === id
          ? (oldTr.nextElementSibling as HTMLElement)
          : null;

      tmpTbody.innerHTML = renderDeviceRowHtml(d, { ...rowCfg, histSummary: healthMap.get(d.id) });
      const newTr = tmpTbody.querySelector<HTMLElement>('[data-exp-row]');
      const newExp = tmpTbody.querySelector<HTMLElement>('[data-exp-detail]');
      if (!newTr) continue;

      oldTr.replaceWith(newTr);
      bindRowScope(newTr);
      onAll(newTr, '.row-chk', (el) => {
        const chk = el as HTMLInputElement;
        const cid = chk.dataset.id;
        if (!cid) return;
        chk.checked ? selected.add(cid) : selected.delete(cid);
        renderView();
      }, 'change');
      fitAdaptiveDotStrips(newTr);
      if (oldExp && newExp) {
        oldExp.replaceWith(newExp);
        bindExpRowEvents(newExp);
      } else if (oldExp) {
        oldExp.remove();
      } else if (newExp) {
        newTr.insertAdjacentElement('afterend', newExp);
        bindExpRowEvents(newExp);
      }
    }
  };

  const bindExpRowEvents = (scope: ParentNode) => {
    bindCopyButtons(scope);
    onAll(scope, '[data-show-ips]', (el, ev) => {
      ev.stopPropagation();
      const dev = devices.find((d) => d.id === el.dataset.showIps);
      if (dev) showDeviceIpsModal(dev.name, deviceIps(dev));
    });
    onAll(scope, '[data-open-dev]', (el) => {
      const id = el.dataset.openDev;
      const dev = devices.find((d) => d.id === id);
      if (dev) openHostTab({ id: dev.id, name: dev.name, platform: dev.platform, status: dev.status });
    });
    onAll(scope, '[data-upg]', (el) => {
      const dev = devices.find((d) => d.id === el.dataset.upg);
      if (dev) openUpgradeDevicesModal([dev]);
    });
    onAll(scope, '[data-deploy]', (el) => {
      const dev = devices.find((d) => d.id === el.dataset.deploy);
      if (dev) void showInstallModal({ deviceId: dev.id, name: dev.name, platform: dev.platform });
    });
    onAll(scope, '[data-edit]', (el) => {
      const dev = devices.find((d) => d.id === el.dataset.edit);
      if (dev) openEditDeviceModal(dev);
    });
    onAll(scope, '[data-del]', (el) => {
      const dev = devices.find((d) => d.id === el.dataset.del);
      if (!dev) return;
      confirmModal({
        title: '删除主机',
        bodyHtml: `<p>确定移除主机 <strong>${esc(dev.name)}</strong> (<span class="mono">${esc(dev.id)}</span>) 吗？</p>`,
        confirmLabel: '确认删除',
        danger: true,
        async onConfirm() {
          await api.deleteDevice(dev.id);
          selected.delete(dev.id);
          toast(`已删除主机 ${dev.name}`, 'ok');
          await loadData(false);
        },
      });
    });
  };

  const bindEvents = (filtered: DeviceDTO[]) => {
    const r = ctx.root;
    bindRowScope(r);
    on(r, '#dev-toggle-all', () => {
      const allNow = filtered.length > 0 && filtered.every((d) => expandedIds.has(d.id));
      for (const d of filtered) setRowExpanded(d.id, !allNow);
      syncToggleAllBtn(filtered);
    });
    on(r, '#dev-cols-btn', (el, ev) => {
      ev.stopPropagation();
      colsOpen = !colsOpen;
      r.querySelector('#dev-cols-pop')?.classList.toggle('hidden', !colsOpen);
      el.setAttribute('aria-expanded', colsOpen ? 'true' : 'false');
    });
    onAll(r, '.col-vis-chk', (el) => {
      const c = el as HTMLInputElement;
      const k = c.value as OptCol;
      c.checked ? visCols.add(k) : visCols.delete(k);
      saveDevCols(visCols);
      renderView();
    }, 'change');
    on(r, '#dev-refresh', () => void loadData(false, true));
    on(r, '#btn-add-device', openAddDeviceModal);
    on(r, '#emp-add-device', openAddDeviceModal);
    on(r, '#emp-clear-filter', () => {
      search = '';
      statusFilter = '';
      platformFilter = '';
      groupFilter = '';
      renderView();
    });

    bindSearchInput(r, '#f-search', () => search, (v) => {
      search = v;
      renderView();
    });

    bindChange(r, [
      ['#f-status', (v) => { statusFilter = v; renderView(); }],
      ['#f-platform', (v) => { platformFilter = v; renderView(); }],
      ['#f-group', (v) => { groupFilter = v; renderView(); }],
      ['#bulk-grp-sel', (v) => { bulkGroupTarget = v; }],
    ]);

    on(r, '#chk-all', (el) => {
      const checked = (el as HTMLInputElement).checked;
      for (const d of filtered) checked ? selected.add(d.id) : selected.delete(d.id);
      renderView();
    }, 'change');

    onAll(r, '.row-chk', (el) => {
      const chk = el as HTMLInputElement;
      const id = chk.dataset.id;
      if (!id) return;
      chk.checked ? selected.add(id) : selected.delete(id);
      renderView();
    }, 'change');

    onAll(r, '[data-filter-grp]', (b) => {
      const gid = b.dataset.filterGrp ?? '';
      groupFilter = groupFilter === gid ? '' : gid;
      renderView();
    });

    on(r, '#bulk-clear', () => {
      selected.clear();
      renderView();
    });
    on(r, '#bulk-grp-apply', async () => {
      const ids = Array.from(selected);
      if (!ids.length) return;
      const gid = val(r, '#bulk-grp-sel') || bulkGroupTarget;
      if (!gid) {
        toast('请先选择目标分组', 'warn');
        return;
      }
      try {
        if (gid === '__none__') {
          await Promise.all(ids.map((id) => api.updateDevice(id, { group_ids: [] })));
          toast(`已清空 ${ids.length} 台主机的分组`, 'ok');
        } else {
          await api.assignGroupDevices(gid, ids);
          toast(`已将 ${ids.length} 台主机加入分组`, 'ok');
        }
        bulkGroupTarget = '';
        await loadData(false);
      } catch (err) {
        toast(err instanceof ApiError ? err.message : '分组分配失败', 'err');
      }
    });
    on(r, '#bulk-console', () => navigate(`/console?devices=${encodeURIComponent(Array.from(selected).join(','))}`));
    on(r, '#bulk-upgrade', () => {
      const list = devices.filter((d) => selected.has(d.id));
      openUpgradeDevicesModal(list);
    });
    on(r, '#bulk-delete', () => {
      const ids = Array.from(selected);
      if (!ids.length) return;
      confirmModal({
        title: '确认批量删除',
        bodyHtml: `<p>确定删除已选的 <strong>${ids.length}</strong> 台主机吗？此操作不可撤销。</p>`,
        confirmLabel: `删除 ${ids.length} 台主机`,
        danger: true,
        async onConfirm() {
          await api.batchDeleteDevices(ids);
          selected.clear();
          toast(`已删除 ${ids.length} 台主机`, 'ok');
          await loadData(false);
        },
      });
    });
  };

  const renderGroupPicker = (chosen: Set<string>): string => {
    if (!groups.length) return '<div class="grp-picker"><span class="mut txs">暂无分组（可在“分组”页创建）</span></div>';
    return `<div class="grp-picker">${groups
      .map(
        (g) =>
          `<label class="grp-opt${chosen.has(g.id) ? ' selected' : ''}"><input type="checkbox" class="grp-pchk" value="${esc(g.id)}"${chosen.has(g.id) ? ' checked' : ''}><span>${esc(g.name)}</span></label>`,
      )
      .join('')}</div>`;
  };

  const bindGroupPicker = (panel: HTMLElement, chosen: Set<string>) => {
    onAll(panel, '.grp-pchk', (el) => {
      const chk = el as HTMLInputElement;
      if (chk.checked) chosen.add(chk.value);
      else chosen.delete(chk.value);
      chk.closest('.grp-opt')?.classList.toggle('selected', chk.checked);
    }, 'change');
  };

  const openAddDeviceModal = () => {
    const chosen = new Set<string>();
    formModal({
      title: '绑定主机',
      formId: 'add-dev-form',
      submitLabel: '创建并获取安装指令',
      fieldsHtml:
        fieldHtml('dev-name', '主机名称', '<input id="dev-name" class="input" type="text" required maxlength="100" placeholder="例如 openwrt-edge-01">') +
        fieldHtml('dev-plat', '目标平台家族', selectHtml('dev-plat', ADD_PLAT_OPTS, 'unix', 'input')) +
        `<div class="field"><label>所属分组 (可多选)</label>${renderGroupPicker(chosen)}</div>`,
      onMount(panel) {
        bindGroupPicker(panel, chosen);
      },
      async onSubmit(panel, close) {
        const name = val(panel, '#dev-name');
        const platform = val(panel, '#dev-plat') as PlatformType;
        const group_ids = Array.from(chosen);
        if (!name) return;
        const res = await api.createDevice({
          name,
          platform,
          group_ids: group_ids.length ? group_ids : undefined,
        });
        close();
        toast(`主机 "${name}" 已创建`, 'ok');
        await loadData(true);
        await showInstallModal(paramsFromCreateResponse(res, name, platform));
      },
    });
  };

  const openEditDeviceModal = (dev: DeviceDTO) => {
    const platKey = platformMeta(dev.platform).key;
    const platOpts: Array<[string, string]> = [...PLAT_OPTS, ['unix', 'UNIX'], ['other', 'Other']];
    const chosen = new Set<string>(deviceGroupIds(dev));
    formModal({
      title: `编辑主机 — ${dev.name}`,
      formId: 'edit-dev-form',
      submitLabel: '保存修改',
      fieldsHtml:
        fieldHtml('ed-name', '主机名称', `<input id="ed-name" class="input" type="text" required value="${esc(dev.name)}">`) +
        fieldHtml('ed-plat', '平台类型', selectHtml('ed-plat', platOpts, platKey, 'input')) +
        `<div class="field"><label>所属分组 (可多选)</label>${renderGroupPicker(chosen)}</div>`,
      onMount(panel) {
        bindGroupPicker(panel, chosen);
      },
      async onSubmit(panel, close) {
        await api.updateDevice(dev.id, {
          name: val(panel, '#ed-name'),
          platform: val(panel, '#ed-plat') as PlatformType,
          group_ids: Array.from(chosen),
        });
        close();
        toast('主机信息已更新', 'ok');
        await loadData(false);
      },
    });
  };

  const hasWarmCache = devices.length > 0;
  if (hasWarmCache) renderView();
  await loadData(hasWarmCache);
}

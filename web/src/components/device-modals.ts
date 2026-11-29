import type { DeviceDTO } from '../../../shared/types';
import { api } from '../api';
import { icons } from '../icons';
import { copyText, openModal, toast } from '../state';
import { esc } from '../utils';
import { btn, fieldHtml, formModal, hInp, on, onAll, tabsHtml, val } from './ui';

/** Show searchable modal listing all reported IPs of a host (for 50+ IP hosts). */
export function showDeviceIpsModal(name: string, ips: string[]): void {
  const v4Cnt = ips.filter((ip) => !ip.includes(':')).length;
  const v6Cnt = ips.length - v4Cnt;
  const hasBoth = v4Cnt > 0 && v6Cnt > 0;
  let fam: 'all' | 'v4' | 'v6' = 'all';
  let q = '';

  const getMatched = () => {
    const f = q.trim().toLowerCase();
    return ips.filter((ip) => {
      const isV6 = ip.includes(':');
      if (fam === 'v4' && isV6) return false;
      if (fam === 'v6' && !isV6) return false;
      return !f || ip.toLowerCase().includes(f);
    });
  };
  const renderList = (list: string[]) =>
    list.length
      ? list
          .map(
            (ip) =>
              `<button type="button" class="ip-m-chip mono" data-copy-ip="${esc(ip)}" title="点击或双击复制 ${esc(ip)}"><span class="ip-m-txt">${esc(ip)}</span></button>`,
          )
          .join('')
      : '<span class="mut txs">无匹配 IP 地址</span>';

  const famTabs = hasBoth
    ? `<div class="row rb wrap gxs">${tabsHtml(
        [
          ['all', `全部 ${ips.length}`],
          ['v4', `IPv4 ${v4Cnt}`],
          ['v6', `IPv6 ${v6Cnt}`],
        ],
        'all',
        'data-ip-fam',
        true,
      )}<span class="mut t2xs num" id="ips-cnt">显示 ${ips.length} / ${ips.length}</span></div>`
    : `<div class="row re"><span class="mut t2xs num" id="ips-cnt">显示 ${ips.length} / ${ips.length}</span></div>`;

  openModal({
    title: `${name} — IP 地址列表 (${ips.length})`,
    wide: true,
    bodyHtml: `<div class="ssm"><div class="search-wrap">${icons.search()}${hInp('ips-q', 'search', 'placeholder="筛选 IPv4 / IPv6..."', 'input input-pill ism')}</div>${famTabs}<div class="ip-modal-list mono" id="ips-list">${renderList(ips)}</div></div>`,
    footerHtml: `${btn(`${icons.copy()} 复制当前 (<span id="ips-copy-n">${ips.length}</span>)`, 'id="ips-copy-all"', 'bsm bg')}${btn('关闭', 'data-close', 'bsm bp')}`,
    onMount(panel, close) {
      const listEl = panel.querySelector<HTMLElement>('#ips-list');
      const cntEl = panel.querySelector<HTMLElement>('#ips-cnt');
      const copyNEl = panel.querySelector<HTMLElement>('#ips-copy-n');
      const refresh = () => {
        const list = getMatched();
        if (listEl) listEl.innerHTML = renderList(list);
        if (cntEl) cntEl.textContent = `显示 ${list.length} / ${ips.length}`;
        if (copyNEl) copyNEl.textContent = String(list.length);
      };
      on(panel, '[data-close]', close);
      on(panel, '#ips-copy-all', () => {
        const list = getMatched();
        if (list.length) void copyText(list.join('\n'), `已复制 ${list.length} 个 IP`);
      });
      onAll(panel, '[data-ip-fam]', (b) => {
        fam = (b.dataset.ipFam as 'all' | 'v4' | 'v6') || 'all';
        panel.querySelectorAll('[data-ip-fam]').forEach((el) => el.classList.toggle('active', el === b));
        refresh();
      });
      on(panel, '#ips-q', (el) => {
        q = (el as HTMLInputElement).value;
        refresh();
      }, 'input');
    },
  });
}

/** Open single or bulk self-upgrade modal calling POST /api/devices/:id/upgrade. */
export function openUpgradeDevicesModal(targets: DeviceDTO[], onDone?: () => void): void {
  if (!targets.length) return;
  const title = targets.length === 1 ? `升级探针 — ${targets[0].name}` : `批量升级探针 (${targets.length} 台)`;
  formModal({
    title,
    formId: 'upg-dev-form',
    submitLabel: '下发升级指令',
    fieldsHtml:
      `<div class="alert alert-warn">在目标主机后台静默拉取升级脚本并平滑重启探针，保留原有绑定密钥与配置。</div>` +
      fieldHtml('upg-ver', '目标版本 (Tag)', hInp('upg-ver', 'text', 'value="latest" required placeholder="latest 或 v1.1.0"', 'input mono')) +
      fieldHtml('upg-url', '自定义下载地址 (可选)', hInp('upg-url', 'url', 'placeholder="留空自动从 GitHub Release / 服务端拉取"', 'input mono')) +
      `<label class="row gxs txs"><input type="checkbox" id="upg-lite"> 强制使用轻量脚本模式 (Lite)</label>`,
    async onSubmit(panel, close) {
      const version = val(panel, '#upg-ver') || 'latest';
      const bin_url = val(panel, '#upg-url') || undefined;
      const lite = Boolean((panel.querySelector('#upg-lite') as HTMLInputElement | null)?.checked);
      const results = await Promise.allSettled(
        targets.map((d) => api.upgradeDevice(d.id, { version, bin_url, lite })),
      );
      const okCnt = results.filter((r) => r.status === 'fulfilled').length;
      const failCnt = results.length - okCnt;
      close();
      if (okCnt > 0) toast(`已向 ${okCnt} 台主机下发升级指令 (${version})${failCnt ? `，${failCnt} 台失败` : ''}`, failCnt ? 'warn' : 'ok');
      else toast('升级指令下发失败', 'err');
      onDone?.();
    },
  });
}

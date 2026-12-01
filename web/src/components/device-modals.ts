import type { DeviceDTO } from '../../../shared/types';
import { api } from '../api';
import { t } from '../i18n';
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
              `<button type="button" class="ip-m-chip mono" data-copy-ip="${esc(ip)}" title="${esc(t('dmodal.copyIpTip', { ip }))}"><span class="ip-m-txt">${esc(ip)}</span></button>`,
          )
          .join('')
      : `<span class="mut txs">${esc(t('dmodal.noMatchIp'))}</span>`;

  const famTabs = hasBoth
    ? `<div class="row rb wrap gxs">${tabsHtml(
        [
          ['all', t('dmodal.allN', { count: ips.length })],
          ['v4', `IPv4 ${v4Cnt}`],
          ['v6', `IPv6 ${v6Cnt}`],
        ],
        'all',
        'data-ip-fam',
        true,
      )}<span class="mut t2xs num" id="ips-cnt">${esc(t('dmodal.showing', { shown: ips.length, total: ips.length }))}</span></div>`
    : `<div class="row re"><span class="mut t2xs num" id="ips-cnt">${esc(t('dmodal.showing', { shown: ips.length, total: ips.length }))}</span></div>`;

  openModal({
    title: t('dmodal.ipListTitle', { name, count: ips.length }),
    wide: true,
    bodyHtml: `<div class="ssm"><div class="search-wrap">${icons.search()}${hInp('ips-q', 'search', `placeholder="${esc(t('dmodal.filterIpPh'))}"`, 'input input-pill ism')}</div>${famTabs}<div class="ip-modal-list mono" id="ips-list">${renderList(ips)}</div></div>`,
    footerHtml: `${btn(`${icons.copy()} ${esc(t('dmodal.copyCurrent'))} (<span id="ips-copy-n">${ips.length}</span>)`, 'id="ips-copy-all"', 'bsm bg')}${btn(esc(t('dmodal.close')), 'data-close', 'bsm bp')}`,
    onMount(panel, close) {
      const listEl = panel.querySelector<HTMLElement>('#ips-list');
      const cntEl = panel.querySelector<HTMLElement>('#ips-cnt');
      const copyNEl = panel.querySelector<HTMLElement>('#ips-copy-n');
      const refresh = () => {
        const list = getMatched();
        if (listEl) listEl.innerHTML = renderList(list);
        if (cntEl) cntEl.textContent = t('dmodal.showing', { shown: list.length, total: ips.length });
        if (copyNEl) copyNEl.textContent = String(list.length);
      };
      on(panel, '[data-close]', close);
      on(panel, '#ips-copy-all', () => {
        const list = getMatched();
        if (list.length) void copyText(list.join('\n'), t('dmodal.copiedIps', { count: list.length }));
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
  const title =
    targets.length === 1
      ? t('dmodal.upgradeSingleTitle', { name: targets[0].name })
      : t('dmodal.upgradeBatchTitle', { count: targets.length });
  formModal({
    title,
    formId: 'upg-dev-form',
    submitLabel: t('dmodal.upgradeSubmit'),
    fieldsHtml:
      `<div class="alert alert-warn">${esc(t('dmodal.upgradeAlert'))}</div>` +
      fieldHtml('upg-ver', t('dmodal.targetVer'), hInp('upg-ver', 'text', `value="latest" required placeholder="${esc(t('dmodal.targetVerPh'))}"`, 'input mono')) +
      fieldHtml('upg-url', t('dmodal.customUrl'), hInp('upg-url', 'url', `placeholder="${esc(t('dmodal.customUrlPh'))}"`, 'input mono')) +
      `<label class="row gxs txs"><input type="checkbox" id="upg-lite"> ${esc(t('dmodal.forceLite'))}</label>`,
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
      if (okCnt > 0) {
        toast(
          `${t('dmodal.upgradeDispatched', { ok: okCnt, ver: version })}${failCnt ? t('dmodal.upgradePartialFail', { fail: failCnt }) : ''}`,
          failCnt ? 'warn' : 'ok',
        );
      } else {
        toast(t('dmodal.upgradeErr'), 'err');
      }
      onDone?.();
    },
  });
}

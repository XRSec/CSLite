import type { ExecutionDeviceResultDTO } from '../../../shared/types';
import { t } from '../i18n';
import { icons } from '../icons';
import { copyText } from '../state';
import { computeDiffLines, esc, formatElapsed, stripAnsi } from '../utils';
import { exitCodeBadge, logDownloadUrl, statusBadge } from './badges';
import { selectHtml } from './ui-overlays';
export {
  confirmModal,
  formModal,
  initCustomSelects,
  initHoverTips,
  selectHtml,
  syncSelectUi,
} from './ui-overlays';

export const SHELL_OPTS: Array<[string, string]> = [
  ['auto', 'auto / sh'],
  ['sh', 'sh'],
  ['bash', 'bash'],
  ['ash', 'ash'],
  ['cmd', 'cmd'],
  ['powershell', 'powershell'],
  ['pwsh', 'pwsh'],
];

export const PLAT_OPTS: Array<[string, string]> = [
  ['linux', 'Linux'],
  ['openwrt', 'OpenWrt'],
  ['macos', 'macOS'],
  ['windows', 'Windows'],
  ['android', 'Android'],
];

export const ADD_PLAT_OPTS: Array<[string, string]> = [
  ['unix', 'UNIX (Linux / OpenWrt / macOS)'],
  ['windows', 'Windows'],
  ['android', 'Android'],
];

export function isTerminalExecStatus(s: string): boolean {
  return s === 'completed' || s === 'failed' || s === 'timeout' || s === 'cancelled';
}

export function on(
  root: ParentNode,
  sel: string,
  fn: (el: HTMLElement, ev: Event) => void,
  ev = 'click',
): void {
  const el = root.querySelector(sel) as HTMLElement | null;
  el?.addEventListener(ev, (e) => fn(el, e));
}

export function onAll(
  root: ParentNode,
  sel: string,
  fn: (el: HTMLElement, ev: Event) => void,
  ev = 'click',
): void {
  root.querySelectorAll<HTMLElement>(sel).forEach((el) => {
    el.addEventListener(ev, (e) => fn(el, e));
  });
}

export function val(root: ParentNode, sel: string): string {
  const el = root.querySelector(sel) as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | null;
  return el ? el.value.trim() : '';
}

export function btn(label: string, attrs = '', cls = 'bsm bg'): string {
  return `<button type="button" class="btn ${cls}"${attrs ? ` ${attrs}` : ''}>${label}</button>`;
}

export const hRow = (body: string, cls = 'gxs'): string => `<div class="row ${cls}">${body}</div>`;
export const hRw = (body: string, cls = 'gxs'): string => `<div class="row ${cls} wrap">${body}</div>`;
export const hRb = (body: string, cls = 'wrap gsm'): string => `<div class="rb ${cls}">${body}</div>`;
export const hMut = (text: string, cls = 'txs'): string => `<div class="mut ${cls}">${text}</div>`;
export const hMs = (text: string, cls = 'txs'): string => `<span class="mut ${cls}">${text}</span>`;
export const hTag = (text: string, cls = ''): string => `<span class="tag${cls ? ` ${cls}` : ''}">${text}</span>`;
export const hMono = (text: string, cls = ''): string => `<span class="mono${cls ? ` ${cls}` : ''}">${text}</span>`;
export const hEmp = (msg: string, cls = 'emp-i mut'): string => `<div class="${cls}">${msg}</div>`;
export const hCard = (body: string, cls = ''): string => `<div class="card${cls ? ` ${cls}` : ''}">${body}</div>`;
export const hStk = (body: string, cls = 'sxs'): string => `<div class="${cls}">${body}</div>`;
export const hLnk = (href: string, label: string, cls = 'bsm bg', attrs = ''): string =>
  `<a class="btn ${cls}" href="${esc(href)}"${attrs ? ` ${attrs}` : ''}>${label}</a>`;
export const hInp = (id: string, type = 'text', attrs = '', cls = 'input'): string =>
  `<input id="${esc(id)}" class="${cls}" type="${type}"${attrs ? ` ${attrs}` : ''}>`;
export const hThTr = (label?: string): string => `<span class="tr" style="display:block">${esc(label ?? t('common.actions'))}</span>`;
export const hPre = (body: string, cls = 'term-pre host-pre'): string => `<pre class="${cls}">${body}</pre>`;
export type TrCell = string | [string, string?, string?];
export const hTr = (cells: TrCell[], labels?: string[], trAttrs = ''): string =>
  `<tr${trAttrs ? ` ${trAttrs}` : ''}>${cells
    .map((c, i) => {
      const [body, cls, lbl] = Array.isArray(c) ? c : [c, ''];
      const dl = lbl ?? labels?.[i] ?? '';
      return `<td${cls ? ` class="${cls}"` : ''}${dl ? ` data-lbl="${esc(dl)}"` : ''}>${body}</td>`;
    })
    .join('')}</tr>`;

export function copyBtnHtml(raw: string, cls = 'b2x bg', title?: string): string {
  return btn(icons.copy(), `data-copy-text="${esc(raw)}" title="${esc(title ?? t('common.copy'))}"`, cls);
}

export function ipCopyHtml(ip: string, cls = '', tipPrefix?: string): string {
  const clean = (ip ?? '').trim();
  if (!clean || clean === '—') return '<span class="mut">—</span>';
  return `<button type="button" class="ip-t ip-cp mono${cls ? ` ${cls}` : ''}" data-copy-ip="${esc(clean)}" title="${esc(`${tipPrefix ?? t('common.clickToCopy')} ${clean}`)}">${esc(clean)}</button>`;
}

function bindCopyClicks(
  extract: (target: HTMLElement, ev: MouseEvent) => { el: HTMLElement; text: string; msg: string; kind: string; mark?: (el: HTMLElement) => void } | null,
): void {
  if (typeof document === 'undefined') return;
  const locks = new WeakMap<HTMLElement, number>();
  let lastText = '';
  let lastAt = 0;
  const handle = (ev: MouseEvent) => {
    const t = ev.target as HTMLElement | null;
    if (!t) return;
    const hit = extract(t, ev);
    if (!hit || !hit.text) return;
    ev.stopPropagation();
    if (ev.type === 'dblclick') ev.preventDefault();
    const now = Date.now();
    if (now - (locks.get(hit.el) ?? 0) < 800 || (hit.text === lastText && now - lastAt < 800)) return;
    locks.set(hit.el, now);
    lastText = hit.text;
    lastAt = now;
    hit.el.classList.add('is-copied');
    hit.mark?.(hit.el);
    setTimeout(() => {
      if (hit.el.isConnected) hit.el.classList.remove('is-copied');
    }, 900);
    void copyText(hit.text, hit.msg, hit.kind);
  };
  document.addEventListener('click', handle, true);
  document.addEventListener('dblclick', handle, true);
}

let ipCopyReady = false;
export function initIpCopyHandler(): void {
  if (ipCopyReady) return;
  ipCopyReady = true;
  bindCopyClicks((target) => {
    const el = target.closest<HTMLElement>('[data-copy-ip]');
    const text = el?.dataset.copyIp?.trim() ?? '';
    return el && text ? { el, text, msg: t('common.copiedItem', { text }), kind: 'ip-copy' } : null;
  });
}

let codeCopyReady = false;
export function initCodeCopyHandler(): void {
  if (codeCopyReady) return;
  codeCopyReady = true;
  bindCopyClicks((target, ev) => {
    const box = target.closest<HTMLElement>('.code-box');
    if (!box || box.hasAttribute('data-vue-codebox') || !target.closest('.code-copy, .code-pre')) return null;
    const text = box.querySelector('.code-pre code')?.textContent?.trim() ?? '';
    if (!text) return null;
    if (ev.type === 'click' && !target.closest('.code-copy')) {
      const sel = window.getSelection?.()?.toString() ?? '';
      if (sel && sel.length < text.length) return null;
    }
    return {
      el: box,
      text,
      msg: t('common.copiedCmd'),
      kind: 'code-copy',
      mark(el) {
        const copyBtn = el.querySelector<HTMLElement>('.code-copy');
        const prevHtml = copyBtn?.innerHTML;
        if (copyBtn) copyBtn.textContent = t('common.copiedBadge');
        setTimeout(() => {
          if (copyBtn?.isConnected && prevHtml !== undefined) copyBtn.innerHTML = prevHtml;
        }, 900);
      },
    };
  });
}

export function dlBtnHtml(url: string | null, cls = 'b2x bg', title?: string): string {
  return url ? `<a class="btn ${cls}" href="${esc(url)}" download title="${esc(title ?? t('common.downloadLog'))}">${icons.download()}</a>` : '';
}

export function bindChange(root: ParentNode, entries: Array<[string, (v: string) => void]>): void {
  for (const [sel, fn] of entries) {
    on(root, sel, (el) => fn((el as HTMLSelectElement | HTMLInputElement).value), 'change');
  }
}

export function cardHtml(title: string, bodyHtml: string, rightHtml = '', cls = ''): string {
  return `<section class="card${cls ? ` ${cls}` : ''}"><div class="card-head"><h3>${title}</h3>${rightHtml}</div>${bodyHtml}</section>`;
}

export function infoGridHtml(items: Array<[string, string]>): string {
  return `<div class="info-grid">${items.map(([k, v]) => `<div>${hMs(k, 't2xs')}<div class="mt-1">${v}</div></div>`).join('')}</div>`;
}

export function pageHeadHtml(title: string, subtitle: string, actionsHtml = ''): string {
  return `<div class="page-head"><div><h2 class="page-title">${esc(title)}</h2>${subtitle ? hMut(subtitle, 'txs mt-1') : ''}</div>${
    actionsHtml ? hRw(actionsHtml, 'gsm') : ''
  }</div>`;
}

export function fieldHtml(id: string, label: string, controlHtml: string): string {
  return `<div class="field"><label for="${esc(id)}">${esc(label)}</label>${controlHtml}</div>`;
}

export function kpiCardHtml(label: string, valHtml: string, subHtml: string, midHtml = ''): string {
  return `<div class="kpi-card"><div class="kpi-label">${esc(label)}</div><div class="kpi-val num">${valHtml}</div>${midHtml}<div class="kpi-sub mut">${subHtml}</div></div>`;
}

export function tabsHtml(
  items: Array<[string, string]>,
  active: string,
  attr: string,
  sm = false,
): string {
  return `<div class="tabs${sm ? ' tabs-sm' : ''}">${items
    .map(
      ([k, l]) =>
        `<button type="button" class="tab-btn${k === active ? ' active' : ''}" ${attr}="${esc(k)}">${esc(l)}</button>`,
    )
    .join('')}</div>`;
}

export function targetItemHtml(
  id: string,
  cls: string,
  checked: boolean,
  bodyHtml: string,
  attr = 'data-id',
): string {
  return `<label class="target-item${checked ? ' selected' : ''}"><input type="checkbox" class="${cls}" ${attr}="${esc(id)}"${
    checked ? ' checked' : ''
  }>${bodyHtml}</label>`;
}

export function shellSelectHtml(id: string, current = 'auto', cls = 'input ism'): string {
  return selectHtml(id, SHELL_OPTS, current, `${cls} mono`);
}

export function tableHtml(
  headers: Array<string | [string, string?]>,
  rowsHtml: string,
  emptyMsg: string,
  cls = '',
): string {
  return rowsHtml
    ? `<div class="table-wrap"><table class="tbl${cls ? ` ${cls}` : ''}"><thead><tr>${headers
        .map((h) => {
          const [lbl, thCls] = Array.isArray(h) ? h : [h, ''];
          return `<th${thCls ? ` class="${thCls}"` : ''}>${lbl}</th>`;
        })
        .join('')}</tr></thead><tbody>${rowsHtml}</tbody></table></div>`
    : hEmp(emptyMsg);
}

export function bindSearchInput(
  root: HTMLElement,
  selector: string,
  getValue: () => string,
  onChange: (nextVal: string) => void,
): void {
  const el = root.querySelector(selector) as HTMLInputElement | null;
  el?.addEventListener('input', () => {
    const v = el.value;
    const pos = el.selectionStart ?? v.length;
    onChange(v);
    const nextEl = root.querySelector(selector) as HTMLInputElement | null;
    if (nextEl) {
      nextEl.focus();
      nextEl.setSelectionRange(pos, pos);
    }
  });
  if (el && el.value !== getValue()) el.value = getValue();
}

export function preOutputHtml(raw: string, emptyMsg?: string, cls = 'term-pre host-pre'): string {
  const clean = stripAnsi(raw);
  return hPre(clean ? esc(clean) : `<span class="mut">${emptyMsg ?? t('common.noOutput')}</span>`, cls);
}

export function codeBoxHtml(code: string, copyAttrs: string, codeAttrs = ''): string {
  return `<div class="code-box">${btn(`${icons.copy()} ${esc(t('common.copy'))}`, copyAttrs, 'bxs code-copy')}<pre class="code-pre" title="${esc(t('common.clickToCopy'))}"><code${codeAttrs ? ` ${codeAttrs}` : ''}>${esc(code)}</code></pre></div>`;
}

export function diffPreHtml(baseline: string, target: string, sameMsg?: string): string {
  const diff = computeDiffLines(baseline, target);
  if (diff.identical) return hMut(sameMsg ?? t('common.sameAsBase'), 'txs p-2');
  return hPre(
    diff.lines
      .map((ln) => `<span class="diff-${ln.kind}">${ln.kind === 'add' ? '+ ' : ln.kind === 'del' ? '- ' : '  '}${esc(ln.text)}</span>`)
      .join('\n'),
  );
}

export function hostCardHtml(
  r: ExecutionDeviceResultDTO,
  opts?: {
    hostLabel?: string;
    extraHtml?: string;
    collapsed?: boolean;
    collapsible?: boolean;
    customBodyHtml?: string;
  },
): string {
  const label = opts?.hostLabel || r.device_name || r.device_id;
  const dl = logDownloadUrl(r.result_id ?? r.id, r.log_url);
  const cleanOut = stripAnsi(r.output ?? '');
  const body =
    opts?.customBodyHtml ??
    preOutputHtml(r.output ?? '', isTerminalExecStatus(r.status) ? t('common.noOutput') : t('common.waitAgent'));

  return `<div class="hc"><div class="hc-hd"${
    opts?.collapsible ? ` data-toggle-host="${esc(r.device_id)}"` : ''
  }>${hRw(
    `${opts?.collapsible ? `<span class="chev${opts.collapsed ? ' rot' : ''}">${icons.chevronDown()}</span>` : ''}<strong>${esc(label)}</strong>${opts?.extraHtml ?? ''}${statusBadge(r.status)}${exitCodeBadge(r.exit_code, r.status)}`,
  )}${hRow(
    `${hMs(esc(formatElapsed(r.started_at, r.completed_at)), 't2xs mono num')}${copyBtnHtml(cleanOut, 'b2x bg', t('common.copyOutput'))}${dlBtnHtml(dl)}`,
  )}</div>${opts?.collapsed ? '' : body}</div>`;
}

export function bindCopyButtons(container: ParentNode): void {
  onAll(container, '[data-copy-text]', (el, ev) => {
    ev.stopPropagation();
    void copyText(el.dataset.copyText ?? '', t('common.outputCopied'));
  });
}

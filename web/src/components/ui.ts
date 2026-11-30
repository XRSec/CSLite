import type { ExecutionDeviceResultDTO } from '../../../shared/types';
import { api } from '../api';
import { icons } from '../icons';
import { copyText, setManagedInterval } from '../state';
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
export const hThTr = (label = '操作'): string => `<span class="tr" style="display:block">${esc(label)}</span>`;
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

export function copyBtnHtml(raw: string, cls = 'b2x bg', title = '复制'): string {
  return btn(icons.copy(), `data-copy-text="${esc(raw)}" title="${esc(title)}"`, cls);
}

export function ipCopyHtml(ip: string, cls = '', tipPrefix = '点击或双击复制'): string {
  const clean = (ip ?? '').trim();
  if (!clean || clean === '—') return '<span class="mut">—</span>';
  return `<button type="button" class="ip-t ip-cp mono${cls ? ` ${cls}` : ''}" data-copy-ip="${esc(clean)}" title="${esc(`${tipPrefix} ${clean}`)}">${esc(clean)}</button>`;
}

let ipCopyReady = false;
export function initIpCopyHandler(): void {
  if (ipCopyReady || typeof document === 'undefined') return;
  ipCopyReady = true;
  const locks = new WeakMap<HTMLElement, number>();
  let lastIp = '';
  let lastAt = 0;

  const handle = (ev: MouseEvent) => {
    const el = (ev.target as HTMLElement | null)?.closest<HTMLElement>('[data-copy-ip]');
    if (!el) return;
    const ip = el.dataset.copyIp?.trim() ?? '';
    if (!ip) return;
    ev.stopPropagation();
    if (ev.type === 'dblclick') ev.preventDefault();
    const now = Date.now();
    if (now - (locks.get(el) ?? 0) < 800 || (ip === lastIp && now - lastAt < 800)) return;
    locks.set(el, now);
    lastIp = ip;
    lastAt = now;
    el.classList.add('is-copied');
    setTimeout(() => {
      if (el.isConnected) el.classList.remove('is-copied');
    }, 900);
    void copyText(ip, `已复制：${ip}`, 'ip-copy');
  };

  document.addEventListener('click', handle, true);
  document.addEventListener('dblclick', handle, true);
}

let codeCopyReady = false;
export function initCodeCopyHandler(): void {
  if (codeCopyReady || typeof document === 'undefined') return;
  codeCopyReady = true;
  const locks = new WeakMap<HTMLElement, number>();
  let lastText = '';
  let lastAt = 0;

  const handle = (ev: MouseEvent) => {
    const target = ev.target as HTMLElement | null;
    const box = target?.closest<HTMLElement>('.code-box');
    if (!box) return;
    if (!target?.closest('.code-copy, .code-pre')) return;
    const text = box.querySelector('.code-pre code')?.textContent?.trim() ?? '';
    if (!text) return;
    if (ev.type === 'click' && !target.closest('.code-copy')) {
      const sel = window.getSelection?.()?.toString() ?? '';
      if (sel && sel.length < text.length) return;
    }
    ev.stopPropagation();
    if (ev.type === 'dblclick') ev.preventDefault();
    const now = Date.now();
    if (now - (locks.get(box) ?? 0) < 800 || (text === lastText && now - lastAt < 800)) return;
    locks.set(box, now);
    lastText = text;
    lastAt = now;
    box.classList.add('is-copied');
    const copyBtn = box.querySelector<HTMLElement>('.code-copy');
    const prevHtml = copyBtn?.innerHTML;
    if (copyBtn) copyBtn.textContent = '✓ 已复制';
    setTimeout(() => {
      if (box.isConnected) box.classList.remove('is-copied');
      if (copyBtn?.isConnected && prevHtml !== undefined) copyBtn.innerHTML = prevHtml;
    }, 900);
    void copyText(text, '已复制命令', 'code-copy');
  };

  document.addEventListener('click', handle, true);
  document.addEventListener('dblclick', handle, true);
}

export function dlBtnHtml(url: string | null, cls = 'b2x bg', title = '下载日志'): string {
  return url ? `<a class="btn ${cls}" href="${esc(url)}" download title="${esc(title)}">${icons.download()}</a>` : '';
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

export function preOutputHtml(raw: string, emptyMsg = '(无输出)', cls = 'term-pre host-pre'): string {
  const clean = stripAnsi(raw);
  return hPre(clean ? esc(clean) : `<span class="mut">${emptyMsg}</span>`, cls);
}

export function codeBoxHtml(code: string, copyAttrs: string, codeAttrs = ''): string {
  return `<div class="code-box">${btn(`${icons.copy()} 复制`, copyAttrs, 'bxs code-copy')}<pre class="code-pre" title="点击或双击复制"><code${codeAttrs ? ` ${codeAttrs}` : ''}>${esc(code)}</code></pre></div>`;
}

export function diffPreHtml(baseline: string, target: string, sameMsg = '(与基准输出一致)'): string {
  const diff = computeDiffLines(baseline, target);
  if (diff.identical) return hMut(sameMsg, 'txs p-2');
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
    preOutputHtml(r.output ?? '', isTerminalExecStatus(r.status) ? '(无输出)' : '等待探针返回…');

  return `<div class="hc"><div class="hc-hd"${
    opts?.collapsible ? ` data-toggle-host="${esc(r.device_id)}"` : ''
  }>${hRw(
    `${opts?.collapsible ? `<span class="chev${opts.collapsed ? ' rot' : ''}">${icons.chevronDown()}</span>` : ''}<strong>${esc(label)}</strong>${opts?.extraHtml ?? ''}${statusBadge(r.status)}${exitCodeBadge(r.exit_code, r.status)}`,
  )}${hRow(
    `${hMs(esc(formatElapsed(r.started_at, r.completed_at)), 't2xs mono num')}${copyBtnHtml(cleanOut, 'b2x bg', '复制输出')}${dlBtnHtml(dl)}`,
  )}</div>${opts?.collapsed ? '' : body}</div>`;
}

export function bindCopyButtons(container: ParentNode): void {
  onAll(container, '[data-copy-text]', (el, ev) => {
    ev.stopPropagation();
    void copyText(el.dataset.copyText ?? '', '已复制输出');
  });
}

export function startCommandPolling(opts: {
  cmdId: string;
  isStale: () => boolean;
  onUpdate: (results: ExecutionDeviceResultDTO[], allDone: boolean) => void;
  intervalMs?: number;
}): () => void {
  let active = true;
  let stopTimer: (() => void) | null = null;
  const stop = () => {
    active = false;
    if (stopTimer) {
      stopTimer();
      stopTimer = null;
    }
  };
  const tick = async () => {
    if (!active || opts.isStale()) return;
    try {
      const res = await api.getCommandResults(opts.cmdId);
      if (!active || opts.isStale()) return;
      const list = res.executions?.[0]?.device_results ?? [];
      const done = list.length > 0 && list.every((r) => isTerminalExecStatus(r.status));
      if (done) stop();
      opts.onUpdate(list, done);
    } catch {
      /* retry next tick */
    }
  };
  stopTimer = setManagedInterval(() => void tick(), opts.intervalMs ?? 1200);
  void tick();
  return stop;
}

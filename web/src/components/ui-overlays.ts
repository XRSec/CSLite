import { ApiError } from '../api';
import { icons } from '../icons';
import { openModal, toast } from '../state';
import { esc } from '../utils';

function onEl(root: ParentNode, sel: string, fn: (el: HTMLElement, ev: Event) => void, ev = 'click'): void {
  const el = root.querySelector(sel) as HTMLElement | null;
  el?.addEventListener(ev, (e) => fn(el, e));
}

function btnHtml(label: string, attrs = '', cls = 'bsm bg'): string {
  return `<button type="button" class="btn ${cls}"${attrs ? ` ${attrs}` : ''}>${label}</button>`;
}

export function selectHtml(
  id: string,
  options: Array<[string, string]>,
  current: string,
  cls = 'input ism',
): string {
  const activeLbl = options.find(([v]) => v === current)?.[1] ?? options[0]?.[1] ?? '';
  const wCls = cls.includes('ixs') ? 'csel-xs' : cls.includes('ism') ? 'csel-sm' : 'csel-full';
  return `<div class="csel ${wCls}"><select id="${esc(id)}" class="csel-nat" tabindex="-1" aria-hidden="true">${options
    .map(([v, l]) => `<option value="${esc(v)}"${v === current ? ' selected' : ''}>${esc(l)}</option>`)
    .join('')}</select><button type="button" class="${esc(cls)} csel-btn" data-csel-for="${esc(id)}" aria-haspopup="listbox" aria-expanded="false"><span class="csel-lbl truncate">${esc(activeLbl)}</span><span class="csel-ico">${icons.chevronDown()}</span></button></div>`;
}

export function syncSelectUi(sel: HTMLSelectElement | null): void {
  const lbl = sel?.closest('.csel')?.querySelector<HTMLElement>('.csel-lbl');
  if (lbl && sel) lbl.textContent = sel.selectedOptions[0]?.textContent ?? sel.value;
}

let cselReady = false;
export function initCustomSelects(): void {
  if (cselReady || typeof document === 'undefined') return;
  cselReady = true;
  const pop = document.createElement('div');
  pop.id = 'csel-pop';
  pop.className = 'csel-pop hidden';
  pop.setAttribute('role', 'listbox');
  document.body.appendChild(pop);

  let activeSel: HTMLSelectElement | null = null;
  let activeBtn: HTMLButtonElement | null = null;
  let focIdx = -1;

  const focusOpt = (idx: number, focusEl = false) => {
    const opts = pop.querySelectorAll<HTMLButtonElement>('[data-cidx]');
    if (!opts.length) return;
    focIdx = ((idx % opts.length) + opts.length) % opts.length;
    opts.forEach((o, i) => o.classList.toggle('is-foc', i === focIdx));
    const cur = opts[focIdx];
    cur?.scrollIntoView({ block: 'nearest' });
    if (focusEl) cur?.focus();
  };

  const close = (restoreFocus = false) => {
    const trigger = activeBtn;
    pop.classList.add('hidden');
    pop.innerHTML = '';
    trigger?.setAttribute('aria-expanded', 'false');
    activeSel = null;
    activeBtn = null;
    focIdx = -1;
    if (restoreFocus && trigger && trigger.isConnected) trigger.focus();
  };

  const commitOpt = (idx: number, restoreFocus: boolean) => {
    if (Number.isInteger(idx) && activeSel && activeSel.options[idx]) {
      const sel = activeSel;
      sel.selectedIndex = idx;
      syncSelectUi(sel);
      close(restoreFocus);
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    } else {
      close(restoreFocus);
    }
  };

  const openPop = (btnEl: HTMLButtonElement, sel: HTMLSelectElement, fromKey = false, startLast = false) => {
    close(false);
    activeSel = sel;
    activeBtn = btnEl;
    btnEl.setAttribute('aria-expanded', 'true');
    pop.innerHTML = Array.from(sel.options)
      .map(
        (o, idx) =>
          `<button type="button" class="csel-opt${o.selected ? ' active' : ''}" role="option" aria-selected="${o.selected ? 'true' : 'false'}" data-cidx="${idx}"><span class="truncate">${esc(o.textContent ?? o.value)}</span>${o.selected ? '<span class="csel-chk">✓</span>' : ''}</button>`,
      )
      .join('');
    const rect = btnEl.getBoundingClientRect();
    pop.style.minWidth = `${Math.max(Math.round(rect.width), 140)}px`;
    pop.style.maxWidth = `${Math.min(360, window.innerWidth - 16)}px`;
    pop.style.visibility = 'hidden';
    pop.classList.remove('hidden');

    const popW = pop.offsetWidth || Math.round(rect.width);
    const popH = Math.min(pop.offsetHeight || 220, 260);
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const left = Math.max(8, Math.min(vw - popW - 8, rect.left));
    const spaceBelow = vh - rect.bottom - 8;
    const spaceAbove = rect.top - 8;
    const placeAbove = spaceBelow < popH && spaceAbove > spaceBelow;
    const top = placeAbove ? Math.max(8, rect.top - Math.min(popH, spaceAbove) - 6) : Math.min(vh - 48, rect.bottom + 6);
    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(top)}px`;
    pop.style.maxHeight = `${Math.max(120, Math.min(260, placeAbove ? spaceAbove - 6 : spaceBelow - 4))}px`;
    pop.style.visibility = '';

    const selIdx = sel.selectedIndex >= 0 ? sel.selectedIndex : 0;
    focusOpt(startLast ? sel.options.length - 1 : selIdx, fromKey);
  };

  pop.addEventListener('click', (ev) => {
    const opt = (ev.target as HTMLElement | null)?.closest<HTMLButtonElement>('[data-cidx]');
    if (!opt) return;
    ev.stopPropagation();
    commitOpt(Number(opt.dataset.cidx), true);
  });

  document.addEventListener('click', (ev) => {
    const target = ev.target as HTMLElement | null;
    if (pop.contains(target)) return;
    const btnEl = target?.closest<HTMLButtonElement>('[data-csel-for]');
    if (!btnEl) {
      if (!pop.classList.contains('hidden')) close(false);
      return;
    }
    const sel = btnEl.parentElement?.querySelector<HTMLSelectElement>('select.csel-nat');
    if (!sel) return;
    if (activeBtn === btnEl && !pop.classList.contains('hidden')) {
      close(false);
      return;
    }
    openPop(btnEl, sel, false);
  });

  document.addEventListener('keydown', (ev) => {
    if (ev.isComposing || ev.keyCode === 229) return;
    if (pop.classList.contains('hidden')) {
      const btnEl = (ev.target as HTMLElement | null)?.closest<HTMLButtonElement>('[data-csel-for]');
      if (!btnEl || !['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(ev.key)) return;
      const sel = btnEl.parentElement?.querySelector<HTMLSelectElement>('select.csel-nat');
      if (!sel) return;
      ev.preventDefault();
      openPop(btnEl, sel, true, ev.key === 'ArrowUp');
      return;
    }
    const opts = pop.querySelectorAll<HTMLButtonElement>('[data-cidx]');
    if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      close(true);
    } else if (ev.key === 'Tab') {
      close(false);
    } else if (ev.key === 'ArrowDown') {
      ev.preventDefault();
      focusOpt(focIdx + 1, true);
    } else if (ev.key === 'ArrowUp') {
      ev.preventDefault();
      focusOpt(focIdx - 1, true);
    } else if (ev.key === 'Home') {
      ev.preventDefault();
      focusOpt(0, true);
    } else if (ev.key === 'End') {
      ev.preventDefault();
      if (opts.length) focusOpt(opts.length - 1, true);
    } else if ((ev.key === 'Enter' || ev.key === ' ') && focIdx >= 0) {
      ev.preventDefault();
      ev.stopPropagation();
      commitOpt(focIdx, true);
    }
  });
  window.addEventListener('resize', () => close(false));
  window.addEventListener('scroll', (ev) => {
    if (!pop.classList.contains('hidden') && ev.target !== pop && !pop.contains(ev.target as Node | null)) close(false);
  }, true);
}

let hoverTipReady = false;
export function initHoverTips(): void {
  if (hoverTipReady || typeof document === 'undefined') return;
  hoverTipReady = true;
  const tip = document.createElement('div');
  tip.id = 'hover-tip';
  tip.className = 'tip-pop hidden';
  tip.setAttribute('role', 'tooltip');
  document.body.appendChild(tip);

  let activeEl: HTMLElement | null = null;
  const hide = () => {
    tip.classList.add('hidden');
    activeEl = null;
  };
  const show = (el: HTMLElement) => {
    const text = el.getAttribute('data-hover-tip')?.trim();
    if (!text) return hide();
    activeEl = el;
    tip.textContent = text;
    tip.style.visibility = 'hidden';
    tip.classList.remove('hidden');

    const rect = el.getBoundingClientRect();
    const tw = tip.offsetWidth || 200;
    const th = tip.offsetHeight || 36;
    const left = Math.max(8, Math.min(window.innerWidth - tw - 8, rect.left + rect.width / 2 - tw / 2));
    const aboveTop = rect.top - th - 8;
    const top = aboveTop >= 8 ? aboveTop : Math.min(window.innerHeight - th - 8, rect.bottom + 8);
    tip.style.left = `${Math.round(left)}px`;
    tip.style.top = `${Math.round(top)}px`;
    tip.style.visibility = '';
  };

  document.addEventListener('mouseover', (ev) => {
    const trig = (ev.target as Element | null)?.closest<HTMLElement>('[data-hover-tip]');
    if (trig) show(trig);
  });
  document.addEventListener('mouseout', (ev) => {
    if (!activeEl) return;
    const next = ev.relatedTarget as Node | null;
    if (next && activeEl.contains(next)) return;
    const leavingTrig = (ev.target as Element | null)?.closest<HTMLElement>('[data-hover-tip]');
    if (leavingTrig === activeEl) hide();
  });
  document.addEventListener('focusin', (ev) => {
    const trig = (ev.target as Element | null)?.closest<HTMLElement>('[data-hover-tip]');
    if (trig) show(trig);
  });
  document.addEventListener('focusout', (ev) => {
    if (!activeEl) return;
    const next = ev.relatedTarget as Node | null;
    if (next && activeEl.contains(next)) return;
    hide();
  });
  document.addEventListener('click', (ev) => {
    const trig = (ev.target as Element | null)?.closest<HTMLElement>('[data-hover-tip]');
    if (!trig) {
      if (activeEl) hide();
      return;
    }
    if (activeEl === trig && !tip.classList.contains('hidden')) hide();
    else show(trig);
  });
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && activeEl) hide();
  });
  window.addEventListener('scroll', hide, true);
  window.addEventListener('resize', hide);
}

export function formModal(opts: {
  title: string;
  formId: string;
  fieldsHtml: string;
  submitLabel: string;
  wide?: boolean;
  onMount?: (panel: HTMLElement, close: () => void) => void | (() => void);
  onSubmit: (panel: HTMLElement, close: () => void) => Promise<void>;
}): void {
  openModal({
    title: opts.title,
    wide: opts.wide,
    bodyHtml: `<form id="${opts.formId}" class="smd">${opts.fieldsHtml}</form>`,
    footerHtml: `${btnHtml('取消', 'data-cancel', 'bg')}<button type="submit" form="${opts.formId}" class="btn bp" data-sub>${esc(opts.submitLabel)}</button>`,
    onMount(panel, close) {
      onEl(panel, '[data-cancel]', close);
      const userCleanup = opts.onMount?.(panel, close);
      const sb = panel.querySelector('[data-sub]') as HTMLButtonElement | null;
      onEl(panel, `#${opts.formId}`, async (_el, ev) => {
        ev.preventDefault();
        if (sb) sb.disabled = true;
        try {
          await opts.onSubmit(panel, close);
        } catch (err) {
          toast(err instanceof ApiError ? err.message : '操作失败', 'err');
        } finally {
          if (sb) sb.disabled = false;
        }
      }, 'submit');
      return userCleanup;
    },
  });
}

export function confirmModal(opts: {
  title: string;
  bodyHtml: string;
  confirmLabel: string;
  danger?: boolean;
  onConfirm: () => Promise<void>;
}): void {
  openModal({
    title: opts.title,
    bodyHtml: opts.bodyHtml,
    footerHtml:
      btnHtml('取消', 'data-cancel', 'bg') +
      btnHtml(esc(opts.confirmLabel), 'data-confirm', opts.danger ? 'be' : 'bp'),
    onMount(panel, close) {
      onEl(panel, '[data-cancel]', close);
      onEl(panel, '[data-confirm]', async (el) => {
        const b = el as HTMLButtonElement;
        b.disabled = true;
        try {
          await opts.onConfirm();
          close();
        } catch (err) {
          toast(err instanceof ApiError ? err.message : '操作失败', 'err');
          b.disabled = false;
        }
      });
    },
  });
}

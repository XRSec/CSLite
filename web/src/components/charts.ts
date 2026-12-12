import { t } from '../i18n';
import type { TelemetrySample } from '../state';
import { esc, formatRate } from '../utils';

export type NetChartMode = 'both' | 'tx' | 'rx';

function fmtSlotTime(ts: number, seeded?: boolean): string {
  if (seeded) return t('chart.seeded');
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function chartShell(label: string, bars: string): string {
  return `<div class="chart-wrap"><svg class="collie-chart" viewBox="0 0 400 96" preserveAspectRatio="none" role="img" aria-label="${esc(label)}"><line x1="0" y1="50" x2="400" y2="50" stroke="var(--cds-border)" stroke-dasharray="3 3" stroke-width=".8" opacity=".7"/>${bars}</svg><div class="chart-tip hidden"></div></div>`;
}

function barRect(x: number, valRatio: number, width: number, rx: number, fill: string, op: string, bg = true): string {
  const usable = 84;
  const h = valRatio > 0 ? Math.max(3, Math.min(1, valRatio) * usable) : 2;
  const y = (92 - h).toFixed(1);
  return `${bg ? `<rect x="${x}" y="8" width="${width}" height="${usable}" rx="${rx}" fill="var(--bg-circle)" opacity=".45"/>` : ''}<rect x="${x}" y="${y}" width="${width}" height="${h.toFixed(1)}" rx="${rx}" fill="${fill}" opacity="${op}"/>`;
}

export function singleBarChartHtml(opts: {
  samples: TelemetrySample[];
  pick: (s: TelemetrySample) => number;
  label: string;
  tone?: 'accent' | 'mint';
}): string {
  const bars = opts.samples
    .map((s, i) => {
      const v = Math.max(0, Math.min(100, opts.pick(s)));
      const fill = v >= 90 ? 'var(--err)' : v >= 75 ? 'var(--warn)' : opts.tone === 'mint' ? 'var(--ok)' : 'var(--cds-fill-accent)';
      const tip = `${fmtSlotTime(s.ts, s.seeded)} · ${opts.label} ${v.toFixed(1)}%`;
      return `<g class="cbar-slot" data-tip="${esc(tip)}">${barRect(i * 10 + 1.5, v / 100, 7, 2.5, fill, s.seeded ? '.32' : '.95')}</g>`;
    })
    .join('');
  return chartShell(opts.label, bars);
}

export function networkBarChartHtml(samples: TelemetrySample[], mode: NetChartMode): string {
  let maxRate = 10;
  for (const s of samples) {
    if (mode !== 'rx') maxRate = Math.max(maxRate, s.netOut);
    if (mode !== 'tx') maxRate = Math.max(maxRate, s.netIn);
  }
  const bars = samples
    .map((s, i) => {
      const x = i * 10 + 1;
      const op = s.seeded ? '.32' : '.95';
      const tip = `${fmtSlotTime(s.ts, s.seeded)} · ↑ ${formatRate(s.netOut)} / ↓ ${formatRate(s.netIn)}`;
      const body =
        mode === 'tx'
          ? barRect(x + 0.5, s.netOut / maxRate, 7, 2.5, 'var(--cds-fill-accent)', op)
          : mode === 'rx'
            ? barRect(x + 0.5, s.netIn / maxRate, 7, 2.5, 'var(--ok)', op)
            : `${barRect(x, s.netOut / maxRate, 3.5, 1.5, 'var(--cds-fill-accent)', op, false)}${barRect(x + 4.5, s.netIn / maxRate, 3.5, 1.5, 'var(--ok)', op, false)}`;
      return `<g class="cbar-slot" data-tip="${esc(tip)}">${body}</g>`;
    })
    .join('');
  return chartShell(t('chart.network'), bars);
}

let activeChartTip: { wrap: HTMLElement; tipEl: HTMLElement; slot: Element | null } | null = null;
let docDismissBound = false;

function hideActiveChartTip(): void {
  if (!activeChartTip) return;
  activeChartTip.tipEl.classList.add('hidden');
  activeChartTip = null;
}

function ensureDocDismiss(): void {
  if (docDismissBound || typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;
  docDismissBound = true;
  document.addEventListener(
    'pointerdown',
    (ev) => {
      if (!activeChartTip) return;
      const { wrap } = activeChartTip;
      if (typeof wrap.isConnected === 'boolean' && !wrap.isConnected) {
        activeChartTip = null;
        return;
      }
      const target = ev.target;
      if (
        typeof Node !== 'undefined' &&
        target instanceof Node &&
        typeof wrap.contains === 'function' &&
        wrap.contains(target)
      ) {
        return;
      }
      hideActiveChartTip();
    },
    { passive: true },
  );
}

export function bindChartTooltips(root: ParentNode): void {
  if (typeof root?.querySelectorAll !== 'function') return;
  ensureDocDismiss();
  root.querySelectorAll<HTMLElement>('.chart-wrap').forEach((wrap) => {
    const tipEl = wrap.querySelector('.chart-tip') as HTMLElement | null;
    if (!tipEl || typeof wrap.addEventListener !== 'function') return;

    const hide = () => {
      tipEl.classList.add('hidden');
      if (activeChartTip?.tipEl === tipEl) activeChartTip = null;
    };

    const showAt = (target: EventTarget | null, clientX: number, toggleIfSame = false) => {
      const slot = (target as { closest?: (sel: string) => Element | null } | null)?.closest?.('.cbar-slot') ?? null;
      const text = slot?.getAttribute?.('data-tip');
      if (!text) return hide();
      if (toggleIfSame && activeChartTip?.tipEl === tipEl && activeChartTip.slot === slot && !tipEl.classList.contains('hidden')) {
        return hide();
      }
      if (typeof wrap.getBoundingClientRect !== 'function') return;
      const rect = wrap.getBoundingClientRect();
      const width = rect.width || 200;
      tipEl.textContent = text;
      tipEl.style.left = `${Math.max(54, Math.min(width - 54, clientX - rect.left))}px`;
      tipEl.classList.remove('hidden');
      activeChartTip = { wrap, tipEl, slot };
    };

    wrap.addEventListener('mousemove', (ev) => {
      showAt(ev.target, ev.clientX);
    });
    wrap.addEventListener(
      'pointerdown',
      (ev) => {
        showAt(ev.target, ev.clientX, ev.pointerType !== 'mouse');
      },
      { passive: true },
    );
    if (typeof PointerEvent === 'undefined') {
      wrap.addEventListener(
        'touchstart',
        (ev) => {
          const touch = (ev as TouchEvent).touches?.[0];
          if (touch) showAt(ev.target, touch.clientX, true);
        },
        { passive: true },
      );
    }
    wrap.addEventListener('mouseleave', hide);
    wrap.addEventListener('focusout', hide);
  });
}

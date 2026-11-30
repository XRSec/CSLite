import type { RedeemAuthCodeResponse } from '../../../shared/types';
import { api, ApiError } from '../api';
import { codeBoxHtml, fieldHtml, hInp, hMut, hRb, hTag, onAll, tabsHtml } from '../components/ui';
import { icons } from '../icons';
import { saveCachedUser } from '../lib/fleet-cache';
import { navigate, type RouteContext } from '../router';
import { state, themeLabel, toast, toggleTheme } from '../state';
import { esc } from '../utils';

function themeBtnHtml(): string {
  const ic = state.theme === 'light' ? icons.sun() : state.theme === 'system' ? icons.monitor() : icons.moon();
  return `${ic}<span class="t2xs">${themeLabel(state.theme)}</span>`;
}

export function renderLogin(ctx: RouteContext): void {
  let mode: 'account' | 'code' = 'account';
  let errorMsg = '';
  let loading = false;
  let redeemed: RedeemAuthCodeResponse | null = null;

  const paint = () => {
    const accountHtml =
      `<form id="login-form" class="smd">${fieldHtml('login-user', '用户名', hInp('login-user', 'text', 'autocomplete="username" required placeholder="admin" autofocus'))}${fieldHtml('login-pass', '密码', hInp('login-pass', 'password', 'autocomplete="current-password" required placeholder="••••••••"'))}<button type="submit" class="btn bp bbl" id="login-submit"${loading ? ' disabled' : ''}>${loading ? '登录中…' : '登录控制台'}</button></form>` +
      `<div class="login-foot mut txs"><span>默认账号: <code class="mono">admin</code> / <code class="mono">admin</code></span><button type="button" class="link-btn txs" id="fill-demo">一键填充</button></div>`;

    const resultHtml = redeemed
      ? `<div class="card card-inset sxs mt-2" id="code-result">${hRb(
          `<span><strong>${esc(redeemed.device_name)}</strong> <code class="mono t2xs">${esc(redeemed.device_id)}</code></span>${hTag(`剩余 ${redeemed.remaining_uses}/${redeemed.max_uses} 次`, 'tag-clay')}`,
          'wrap gxs',
        )}<div class="t2xs mut">UNIX / macOS Recovery / OpenWrt</div>${codeBoxHtml(redeemed.install_commands.unix || redeemed.install_command, 'data-copy-redeem="unix"', 'data-redeem-val="unix"')}<div class="t2xs mut">Windows (PowerShell)</div>${codeBoxHtml(redeemed.install_commands.windows || '', 'data-copy-redeem="windows"', 'data-redeem-val="windows"')}<div class="t2xs mut">Android (Termux / Root)</div>${codeBoxHtml(redeemed.install_commands.android || '', 'data-copy-redeem="android"', 'data-redeem-val="android"')}<div class="t2xs mut">专属 API Key</div>${codeBoxHtml(redeemed.api_key, 'data-copy-redeem="key"', 'data-redeem-val="key"')}</div>`
      : '';

    const codeHtml =
      `<form id="code-form" class="smd">${fieldHtml('auth-code-input', '6 位动态授权码', hInp('auth-code-input', 'text', 'inputmode="numeric" maxlength="10" autocomplete="one-time-code" required placeholder="输入 6 位数字（如 482910）" autofocus'))}<button type="submit" class="btn bp bbl" id="code-submit"${loading ? ' disabled' : ''}>${loading ? '校验中…' : '兑换部署凭证'}</button></form>` +
      `<div class="t2xs mut">默认关闭，每 60 秒轮换；终端也可运行 <code class="mono">curl -fsSL ${esc(window.location.origin)}/i | sh</code>。</div>` +
      resultHtml;

    ctx.root.innerHTML =
      `<div class="login-wrap"><div class="login-card"><div class="login-top"><div class="brand-row"><span class="brand-mark">${icons.brand()}</span><div><h1 class="login-title">CSLite</h1>${hMut('轻量多平台主机与边缘设备控制台')}</div></div><button type="button" class="theme-pill" id="login-theme-btn" title="切换主题">${themeBtnHtml()}</button></div>` +
      tabsHtml([['account', '账号登录'], ['code', '授权码']], mode, 'data-login-tab') +
      `<div class="alert alert-err${errorMsg ? '' : ' hidden'}" id="login-err">${esc(errorMsg)}</div>` +
      (mode === 'account' ? accountHtml : codeHtml) +
      `</div></div>`;

    const themeBtn = ctx.root.querySelector('#login-theme-btn') as HTMLButtonElement | null;
    themeBtn?.addEventListener('click', () => {
      toggleTheme();
      themeBtn.innerHTML = themeBtnHtml();
    });

    onAll(ctx.root, '[data-login-tab]', (b) => {
      const nextMode = b.dataset.loginTab === 'code' ? 'code' : 'account';
      if (nextMode !== mode) {
        mode = nextMode;
        errorMsg = '';
        loading = false;
        paint();
      }
    });

    if (mode === 'account') {
      const userEl = ctx.root.querySelector('#login-user') as HTMLInputElement;
      const passEl = ctx.root.querySelector('#login-pass') as HTMLInputElement;
      ctx.root.querySelector('#fill-demo')?.addEventListener('click', () => {
        userEl.value = 'admin';
        passEl.value = 'admin';
        passEl.focus();
      });

      ctx.root.querySelector('#login-form')?.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        errorMsg = '';
        loading = true;
        paint();
        try {
          const res = await api.login({ username: userEl.value.trim(), password: passEl.value });
          state.user = res.user;
          saveCachedUser(res.user);
          toast(`欢迎回来，${res.user.username}`, 'ok');
          navigate('/');
        } catch (err) {
          errorMsg = err instanceof ApiError ? err.message : '登录失败';
          loading = false;
          paint();
        }
      });
    } else {
      const codeEl = ctx.root.querySelector('#auth-code-input') as HTMLInputElement;
      ctx.root.querySelector('#code-form')?.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const raw = codeEl.value.trim();
        errorMsg = '';
        loading = true;
        paint();
        try {
          redeemed = await api.redeemAuthCode(raw);
          toast('授权码验证成功', 'ok');
        } catch (err) {
          errorMsg = err instanceof ApiError ? err.message : '授权码校验失败';
        } finally {
          loading = false;
          paint();
        }
      });
    }
  };

  paint();
}

import type { CreateDeviceResponse, DeviceAuthCodeResponse, PlatformType } from '../../../shared/types';
import { api, ApiError } from '../api';
import { isSessionCurrent, sessionEpoch } from '../composables/useSession';
import { t } from '../i18n';
import { icons } from '../icons';
import { navigate, routeState } from '../router';
import { copyText, openModal, registerCleanup, state, toast } from '../state';
import {
  buildInstallCommands,
  buildNoCurlInstallCommands,
  esc,
  formatDate,
  platformMeta,
  type InstallTabId,
} from '../utils';
import {
  btn,
  codeBoxHtml,
  hMono,
  hMs,
  hMut,
  hRb,
  hRow,
  hRw,
  hStk,
  hTag,
  infoGridHtml,
  on,
  onAll,
  tabsHtml,
} from './ui';

export interface InstallModalParams {
  deviceId: string;
  name: string;
  platform: PlatformType;
  apiKey?: string;
  apiKeyPrefix?: string;
  installCommand?: string;
  installCommands?: Record<string, string>;
  expiresAt?: string;
}

function getInstallTabs(): Array<{ id: InstallTabId; label: string; note: string }> {
  return [
    { id: 'unix', label: 'UNIX (Linux / OpenWrt / macOS)', note: t('install.noteUnix') },
    { id: 'windows', label: 'Windows (PowerShell)', note: t('install.noteWin') },
    { id: 'android', label: 'Android (Termux / Root)', note: t('install.noteAndroid') },
  ];
}

export async function computeTotp6Local(secretHex: string, step: number): Promise<string | null> {
  if (typeof window === 'undefined' || !window.crypto?.subtle || !secretHex) return null;
  const clean = secretHex.trim();
  const keyBytes = new Uint8Array(Math.floor(clean.length / 2));
  for (let i = 0; i < keyBytes.length; i++) {
    keyBytes[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16) || 0;
  }
  const key = await window.crypto.subtle.importKey(
    'raw',
    keyBytes,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const msg = new ArrayBuffer(8);
  new DataView(msg).setBigUint64(0, BigInt(Math.max(0, Math.floor(step))), false);
  const sig = new Uint8Array(await window.crypto.subtle.sign('HMAC', key, msg));
  const offset = sig[sig.length - 1]! & 0x0f;
  const bin =
    ((sig[offset]! & 0x7f) << 24) |
    ((sig[offset + 1]! & 0xff) << 16) |
    ((sig[offset + 2]! & 0xff) << 8) |
    (sig[offset + 3]! & 0xff);
  return String(bin % 1_000_000).padStart(6, '0');
}

export async function showInstallModal(params: InstallModalParams): Promise<void> {
  const origin = window.location.origin.replace(/^https:\/\//i, 'http://');
  const epoch = sessionEpoch.value;
  const uid = state.user?.id;
  const entryPath = routeState.path;
  let closed = false;
  const isAlive = () => isSessionCurrent(epoch, uid) && !closed;

  const pk = platformMeta(params.platform).key;
  let activeTab: InstallTabId = pk === 'windows' ? 'windows' : pk === 'android' ? 'android' : 'unix';
  let fetchMethod: 'curl' | 'wget' = 'curl';
  let activeKey = params.apiKey?.trim() || '';
  let activeKeyPrefix = params.apiKeyPrefix?.trim() || (activeKey ? `${activeKey.slice(0, 12)}...` : '');
  let currentServerCommands = params.installCommands;
  let confirmRotate = false;
  let rotating = false;
  let autoKeyError = '';
  let showNoCurl = false;
  let authCode: DeviceAuthCodeResponse | null = null;
  let authCodeLoading = false;
  let authCodeError = '';
  let detectedOnline = false;
  let checkingOnline = false;
  const waitMsg = t('install.waitAgent');
  let footStatus = waitMsg;

  const resolveDeviceKey = async (rotate = false, keepRotating = false): Promise<void> => {
    autoKeyError = '';
    if (!rotate && activeKey) return;
    if (rotate) rotating = true;
    try {
      const dk = await api.getDeviceDeployKey(params.deviceId, rotate ? { rotate: true } : {});
      if (!isAlive()) return;
      activeKey = dk.api_key;
      activeKeyPrefix = dk.key_prefix?.trim() || (activeKey ? `${activeKey.slice(0, 12)}...` : '');
      currentServerCommands = dk.install_commands;
    } catch (err) {
      if (!isAlive()) return;
      if (!rotate) activeKey = '';
      autoKeyError = err instanceof ApiError ? err.message : t('install.keyFetchErr');
    } finally {
      if (rotate && !keepRotating) rotating = false;
    }
  };

  await resolveDeviceKey();
  if (!isAlive() || routeState.path !== entryPath) return;

  const noCurlCmds = () => buildNoCurlInstallCommands(activeTab, origin, params.deviceId, activeKey);

  const getCmd = (): string => {
    if (activeTab !== 'windows' && fetchMethod === 'wget') {
      const alt = noCurlCmds().find((x) => x.tool === 'wget');
      if (alt) return alt.command;
    }
    return buildInstallCommands({
      deviceId: params.deviceId,
      name: params.name,
      origin,
      apiKey: activeKey,
      serverCommands: currentServerCommands,
    })[activeTab];
  };

  const getSshPushCmd = (): string =>
    `curl ${window.location.host}/i | ssh root@router 'sh -s -- ${activeKey.trim() || 'YOUR_API_KEY'} ${params.deviceId}'`;

  const detectorBarHtml = () =>
    hRow(
      detectedOnline
        ? `<span class="bdg bd-ok"><span class="dot dot-pulse"></span>${esc(t('install.detectedOnline'))}</span>`
        : `<span class="bdg bd-wn"><span class="dot"></span>${esc(checkingOnline ? t('install.checkingOnline') : t('install.waitingOnline'))}</span>`,
    ) +
    hRow(
      detectedOnline
        ? btn(esc(t('install.enterHostArrow')), 'data-enter-host', 'bsm bp')
        : btn(
            checkingOnline ? esc(t('detail.probing')) : `${icons.refresh()} ${esc(t('install.checkOnline'))}`,
            `data-check-online${checkingOnline ? ' disabled' : ''}`,
            'bsm ba',
          ),
    );

  const renderInner = () => {
    const tabs = getInstallTabs();
    const activeMeta = tabs.find((tb) => tb.id === activeTab) ?? tabs[0];
    const altCmds = noCurlCmds();
    const shortCurl = `curl ${window.location.host}/i | sh`;
    const interactiveCurl = `curl ${window.location.host}/i | sh`;
    const authValidSec =
      authCode?.valid_for_seconds ??
      (60 - (Math.floor(Date.now() / 1000) % 60) || 60);
    const authCodeHtml = authCode?.enabled
      ? `<div class="card card-inset sxs">${hRb(
          `<span><strong>${esc(t('install.authCodeTitle'))}</strong> ${hTag(esc(t('install.authRemaining', { rem: authCode.remaining_uses, max: authCode.max_uses })), 'tag-clay')}</span>${hRow(`${hMs(`<span id="inst-auth-sec">${authValidSec}</span>${esc(t('install.authRotatePrefix'))}${esc(formatDate(authCode.expires_at || ''))}`, 't2xs')}${btn(esc(authCodeLoading ? t('install.processing') : t('install.disableAuth')), `data-disable-auth-code${authCodeLoading ? ' disabled' : ''}`, 'b2x bg')}`)}`,
          'wrap gxs',
        )}<div class="row rb gxs"><code id="inst-auth-code" title="${esc(t('install.copyAuthTip'))}" style="font-size:1.35rem;letter-spacing:.22em;font-weight:700;cursor:pointer">${esc(authCode.code || '------')}</code>${btn(esc(t('install.copyAuth')), `data-copy-auth-code title="${esc(t('install.copyClickTip'))}"`, 'bxs bg')}</div><div class="t2xs mut">${esc(t('install.authGuide'))}</div>${codeBoxHtml(shortCurl, 'data-copy-auth-short', 'data-auth-short-code')}${codeBoxHtml(interactiveCurl, 'data-copy-auth-interactive', 'data-auth-interactive-code')}</div>`
      : authCodeError
        ? `<div class="alert alert-warn row rb wrap gxs"><span>${esc(authCodeError)}</span>${btn(esc(t('install.retryAuth')), 'data-enable-auth-code', 'bxs ba')}</div>`
        : '';

    const helperActionsHtml = hRb(
      `${altCmds.length ? `<button type="button" class="link-btn txs" data-toggle-nocurl>${esc(showNoCurl ? t('install.hideAltCmds') : 'OpenWrt without curl?')}</button>` : '<span></span>'}${!authCode?.enabled ? btn(esc(authCodeLoading ? t('install.enabling') : t('install.enableAuth')), `data-enable-auth-code${authCodeLoading ? ' disabled' : ''}`, 'bxs ba') : ''}`,
      'wrap gxs',
    );

    const altHtml = hStk(
      `${helperActionsHtml}${authCodeHtml}${
        altCmds.length && showNoCurl
          ? altCmds.map((alt, i) => codeBoxHtml(alt.command, `data-copy-alt="${i}"`, `data-alt-code="${i}"`)).join('') +
            (activeTab === 'unix'
              ? hStk(`${hMut(esc(t('install.sshPushNote')), 't2xs')}${codeBoxHtml(getSshPushCmd(), 'data-copy-ssh-push', 'data-ssh-push-code')}`, 'sxs mt-1')
              : '')
          : ''
      }`,
      'sxs',
    );

    const keyAlertHtml = autoKeyError
      ? `<div class="alert alert-warn row rb wrap gxs"><span>${esc(autoKeyError)}</span>${btn(`${icons.refresh()} ${esc(activeKey ? t('install.retryRotate') : t('install.retryAutoKey'))}`, 'data-retry-auto-key', 'bxs ba')}</div>`
      : '';

    const rotateAlertHtml = confirmRotate
      ? `<div class="alert alert-warn row rb wrap gxs"><span>${esc(t('install.rotateWarn'))}</span>${hRow(`${btn(esc(rotating ? t('install.rotating') : t('install.confirmRotate')), `data-confirm-rotate${rotating ? ' disabled' : ''}`, 'bxs be')}${btn(esc(t('dev.cancel')), 'data-cancel-rotate', 'bxs bg')}`)}</div>`
      : '';

    const keyLabel = activeKeyPrefix || (activeKey ? `${activeKey.slice(0, 12)}...` : t('install.fetching'));
    const metaPairs: Array<[string, string]> = [
      [t('dev.hostId'), hMono(esc(params.deviceId))],
      [t('dev.hostName'), esc(params.name)],
      [t('install.server'), hMono(esc(origin))],
      [
        t('install.dedicatedKey'),
        hRw(
          `${hMono(esc(keyLabel))}${hTag(esc(t('install.singleHostBind')))}${btn(esc(t('install.rotateKey')), `data-ask-rotate${rotating ? ' disabled' : ''}`, 'b2x bg')}`,
          'gxs',
        ),
      ],
    ];
    if (params.expiresAt) metaPairs.push([t('install.tokenExp'), esc(formatDate(params.expiresAt))]);

    return hStk(
      `<div class="row rb wrap gxs card card-inset" id="inst-detector-bar">${detectorBarHtml()}</div>${infoGridHtml(metaPairs)}${rotateAlertHtml}${keyAlertHtml}${tabsHtml(tabs.map((tb) => [tb.id, tb.label]), activeTab, 'data-tab')}${hRb(`${hMs(esc(activeMeta.note))}${activeTab !== 'windows' ? tabsHtml([['curl', 'curl'], ['wget', 'wget']], fetchMethod, 'data-fetch-method', true) : ''}`, 'wrap gxs')}${codeBoxHtml(getCmd(), 'data-copy-cmd', 'data-cmd-code')}${altHtml}`,
      'ssm',
    );
  };

  openModal({
    title: t('install.modalTitle', { name: params.name }),
    wide: true,
    bodyHtml: '<div id="inst-modal-wrap"></div>',
    footerHtml: hRb(`<span id="inst-foot-status" class="txs mut">${esc(footStatus)}</span>${hRow(`${btn(esc(t('install.enterHost')), 'data-enter-host-ft', 'bsm ba')}${btn(esc(t('install.done')), 'data-modal-done', 'bsm bg')}`)}`, 'flex-1 wrap gxs'),
    onMount(panel, close) {
      const wrap = panel.querySelector('#inst-modal-wrap') as HTMLElement;
      let authCodeTimer: number | null = null;
      let lastSyncedStep = -1;
      let authCodeSeq = 0;
      const stopAuthTimer = () => {
        if (authCodeTimer !== null) {
          window.clearTimeout(authCodeTimer);
          authCodeTimer = null;
        }
      };
      const unreg = registerCleanup(() => {
        closed = true;
        stopAuthTimer();
      });
      const enterHost = () => {
        if (!isAlive()) return;
        unreg();
        close();
        navigate(`/devices/${encodeURIComponent(params.deviceId)}`);
      };

      on(panel, '[data-modal-done]', close);
      on(panel, '[data-enter-host-ft]', enterHost);

      const syncFooter = (customMsg?: string) => {
        footStatus = detectedOnline
          ? t('install.detectedOnline')
          : checkingOnline
            ? t('install.checkingOnline')
            : (customMsg ?? waitMsg);
        const ftSt = panel.querySelector('#inst-foot-status');
        const ftBtn = panel.querySelector('[data-enter-host-ft]');
        if (ftSt) ftSt.textContent = footStatus;
        if (ftBtn) ftBtn.className = `btn bsm ${detectedOnline ? 'bp' : 'ba'}`;
      };

      const syncDetector = (customMsg?: string) => {
        syncFooter(customMsg);
        const bar = wrap.querySelector('#inst-detector-bar');
        if (bar) {
          bar.innerHTML = detectorBarHtml();
          on(bar, '[data-enter-host]', enterHost);
          on(bar, '[data-check-online]', () => void pollOnline(true));
        }
      };

      const startAuthTimer = () => {
        stopAuthTimer();
        if (!authCode?.enabled || !isAlive()) return;
        const scheduleNext = () => {
          authCodeTimer = window.setTimeout(() => {
            authCodeTimer = null;
            if (!isAlive() || !authCode?.enabled) return;
            const expMs = authCode.expires_at ? Date.parse(authCode.expires_at) : 0;
            if (expMs > 0 && Date.now() >= expMs) {
              void loadAuthCode();
              return;
            }
            const stepSec = authCode.step_seconds || 60;
            const nowSec = Math.floor(Date.now() / 1000);
            const rem = stepSec - (nowSec % stepSec) || stepSec;
            const curStep = Math.floor(nowSec / stepSec);
            const secEl = wrap.querySelector('#inst-auth-sec');
            if (secEl) secEl.textContent = String(rem);
            if (curStep !== lastSyncedStep) {
              lastSyncedStep = curStep;
              if (authCode.totp_secret) {
                const secret = authCode.totp_secret;
                void computeTotp6Local(secret, curStep).then((nextCode) => {
                  if (!isAlive() || !authCode?.enabled) return;
                  if (curStep !== lastSyncedStep || authCode.totp_secret !== secret) return;
                  if (!nextCode) {
                    void loadAuthCode();
                    return;
                  }
                  authCode.code = nextCode;
                  authCode.curl_command = `curl ${window.location.host}/i | sh`;
                  const codeEl = wrap.querySelector('#inst-auth-code');
                  if (codeEl) codeEl.textContent = nextCode;
                });
              } else {
                void loadAuthCode();
                return;
              }
            }
            scheduleNext();
          }, 1000);
        };
        scheduleNext();
      };

      const loadAuthCode = async () => {
        const seq = ++authCodeSeq;
        try {
          const res = await api.getDeviceAuthCode(params.deviceId);
          if (!isAlive() || seq !== authCodeSeq) return;
          authCode = res;
          lastSyncedStep = Math.floor(Date.now() / ((res.step_seconds || 60) * 1000));
          if (res.enabled) {
            startAuthTimer();
          } else {
            stopAuthTimer();
          }
          paint();
        } catch {
          // Non-fatal: user can explicitly enable auth code
        }
      };

      let pollOnlineInflight = false;
      const pollOnline = async (manual = false) => {
        if (!isAlive() || detectedOnline || pollOnlineInflight) return;
        pollOnlineInflight = true;
        if (manual) {
          checkingOnline = true;
          syncDetector();
        }
        try {
          const dev = await api.getDevice(params.deviceId);
          if (!isAlive() || detectedOnline) return;
          checkingOnline = false;
          if (dev.status === 'online' || dev.status === 'busy') {
            detectedOnline = true;
            syncDetector();
            toast(t('install.hostOnlineToast', { name: dev.name }), 'ok');
          } else {
            syncDetector(manual ? t('install.notOnlineYet') : undefined);
            if (manual) toast(t('install.notOnlineToast'), 'info');
          }
        } catch (err) {
          if (!isAlive()) return;
          checkingOnline = false;
          if (manual) {
            syncDetector(t('install.checkFailRetry'));
            toast(err instanceof ApiError ? err.message : t('install.checkFail'), 'err');
          }
        } finally {
          pollOnlineInflight = false;
        }
      };

      const paint = () => {
        wrap.innerHTML = renderInner();
        syncFooter();
        onAll(wrap, '[data-tab]', (b) => {
          activeTab = b.dataset.tab as InstallTabId;
          paint();
        });
        onAll(wrap, '[data-fetch-method]', (b) => {
          fetchMethod = b.dataset.fetchMethod === 'wget' ? 'wget' : 'curl';
          paint();
        });
        on(wrap, '[data-toggle-nocurl]', () => {
          showNoCurl = !showNoCurl;
          paint();
        });
        on(wrap, '[data-ask-rotate]', () => {
          if (rotating) return;
          autoKeyError = '';
          confirmRotate = true;
          paint();
        });
        on(wrap, '[data-cancel-rotate]', () => {
          if (rotating) return;
          confirmRotate = false;
          paint();
        });
        on(wrap, '[data-confirm-rotate]', async () => {
          if (rotating) return;
          rotating = true;
          paint();
          const seq = ++authCodeSeq;
          try {
            await resolveDeviceKey(true, true);
            if (!isAlive()) return;
            if (authCode?.enabled) {
              await api.disableDeviceAuthCode(params.deviceId).catch(() => {});
              if (!isAlive()) return;
            }
            if (seq === authCodeSeq) {
              authCode = null;
              authCodeError = '';
              stopAuthTimer();
            }
            confirmRotate = false;
          } finally {
            rotating = false;
          }
          if (!isAlive()) return;
          paint();
          if (!autoKeyError) toast(t('install.keyRotatedToast'), 'ok');
        });
        on(wrap, '[data-retry-auto-key]', async (el) => {
          if (rotating) return;
          const b = el as HTMLButtonElement;
          b.disabled = true;
          const wasRotate = Boolean(activeKey);
          await resolveDeviceKey(wasRotate);
          if (!isAlive()) return;
          paint();
          if (wasRotate && !autoKeyError) toast(t('install.keyRotatedToast'), 'ok');
        });
        on(wrap, '[data-enter-host]', enterHost);
        on(wrap, '[data-check-online]', () => void pollOnline(true));
        let lastCodeCopyAt = 0;
        const copyAuthDigits = (ev: Event) => {
          ev.stopPropagation();
          if (ev.type === 'dblclick') ev.preventDefault();
          const code = authCode?.code;
          if (!code) return;
          const now = Date.now();
          if (now - lastCodeCopyAt < 800) return;
          lastCodeCopyAt = now;
          void copyText(code, t('install.copiedAuthToast'), 'auth-code');
        };
        for (const evName of ['click', 'dblclick'] as const) {
          on(wrap, '[data-copy-auth-code]', (_el, ev) => copyAuthDigits(ev), evName);
          on(wrap, '#inst-auth-code', (_el, ev) => copyAuthDigits(ev), evName);
        }
        on(wrap, '[data-enable-auth-code]', async () => {
          if (authCodeLoading) return;
          const seq = ++authCodeSeq;
          authCodeLoading = true;
          authCodeError = '';
          paint();
          try {
            const res = await api.enableDeviceAuthCode(params.deviceId);
            if (!isAlive() || seq !== authCodeSeq) return;
            authCode = res;
            lastSyncedStep = Math.floor(Date.now() / ((res.step_seconds || 60) * 1000));
            startAuthTimer();
            toast(t('install.enabledAuthToast'), 'ok');
          } catch (err) {
            if (!isAlive() || seq !== authCodeSeq) return;
            authCodeError = err instanceof ApiError ? err.message : t('install.enableAuthErr');
          } finally {
            authCodeLoading = false;
            if (isAlive()) paint();
          }
        });
        on(wrap, '[data-disable-auth-code]', async () => {
          if (authCodeLoading) return;
          const seq = ++authCodeSeq;
          authCodeLoading = true;
          paint();
          try {
            await api.disableDeviceAuthCode(params.deviceId);
            if (!isAlive() || seq !== authCodeSeq) return;
            authCode = { enabled: false, step_seconds: 60, max_uses: 5, remaining_uses: 0 };
            authCodeError = '';
            stopAuthTimer();
            toast(t('install.disabledAuthToast'), 'info');
          } catch (err) {
            if (!isAlive() || seq !== authCodeSeq) return;
            authCodeError = err instanceof ApiError ? err.message : t('install.disableAuthErr');
          } finally {
            authCodeLoading = false;
            if (isAlive()) paint();
          }
        });
      };
      paint();
      void pollOnline(false);
      void loadAuthCode();

      return unreg;
    },
  });
}

export function paramsFromCreateResponse(res: CreateDeviceResponse, name: string, platform: PlatformType): InstallModalParams {
  return {
    deviceId: res.id,
    name,
    platform,
    apiKey: res.api_key,
    apiKeyPrefix: res.api_key_prefix,
    installCommand: res.install_command,
    installCommands: res.install_commands,
    expiresAt: res.expires_at,
  };
}

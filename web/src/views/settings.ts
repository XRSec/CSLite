import {
  UserRole,
  type ApiKeyDTO,
  type SystemInfoDTO,
  type UserDTO,
} from '../../../shared/types';
import { api, ApiError } from '../api';
import { openSysEditModal, type SysEditKey } from '../components/system-settings-modal';
import {
  btn,
  cardHtml,
  codeBoxHtml,
  confirmModal,
  fieldHtml,
  formModal,
  hInp,
  hMono,
  hMs,
  hMut,
  hRw,
  hTag,
  hThTr,
  hTr,
  infoGridHtml,
  on,
  onAll,
  pageHeadHtml,
  selectHtml,
  tableHtml,
  val,
} from '../components/ui';
import { icons } from '../icons';
import { loadViewCache, saveCachedSystemInfo, saveViewCache } from '../lib/fleet-cache';
import type { RouteContext } from '../router';
import {
  clearCachedDeployKey,
  copyText,
  loadCachedDeployKey,
  openModal,
  saveCachedDeployKey,
  setTimezonePref,
  state,
  syncActiveTimeZone,
  toast,
} from '../state';
import { esc, formatDate, formatRelativeZh, getActiveTimeZone, TIMEZONE_PRESETS } from '../utils';

export async function renderSettings(ctx: RouteContext): Promise<void> {
  const isAdmin = Number(state.user?.role) === UserRole.ADMIN;
  const uid = state.user?.id;
  const cached = loadViewCache<{ keys: ApiKeyDTO[]; users: UserDTO[]; healthOk: boolean }>(uid, 'settings');
  let keys: ApiKeyDTO[] = cached?.keys ?? [];
  let users: UserDTO[] = cached?.users ?? [];
  let sysInfo: SystemInfoDTO | null = state.systemInfo;
  let healthOk = cached?.healthOk ?? Boolean(sysInfo);
  let lastSig = '';

  const load = async (silent = false) => {
    try {
      const [kRes, sRes, hRes, uRes] = await Promise.all([
        api.listApiKeys().catch(() => [] as ApiKeyDTO[]),
        api.getSystemInfo().catch(() => null),
        api.getHealth().then(() => true).catch(() => false),
        isAdmin ? api.listUsers({ per_page: 100 }).catch(() => null) : Promise.resolve(null),
      ]);
      if (ctx.isStale()) return;
      keys = kRes;
      if (sRes) {
        sysInfo = sRes;
        state.systemInfo = sRes;
        saveCachedSystemInfo(sRes);
        syncActiveTimeZone();
      }
      healthOk = hRes;
      users = uRes?.users ?? [];
      saveViewCache(uid, 'settings', { keys, users, healthOk });
      const sig = JSON.stringify([keys, users, sysInfo, healthOk]);
      if (sig !== lastSig) {
        lastSig = sig;
        paint();
      }
    } catch (err) {
      if (!silent && !ctx.isStale()) toast(err instanceof ApiError ? err.message : '加载设置失败', 'err');
    }
  };

  const paint = () => {
    const keyLabels = ['名称', '作用域', '密钥前缀', '归属账号', '创建时间', '最近使用', ''];
    const keyRows = keys
      .map((k) =>
        hTr(
          [
            `<strong>${esc(k.name)}</strong>`,
            k.device_id
              ? `<a href="#/devices/${encodeURIComponent(k.device_id)}" class="tag">绑定 · ${esc(k.device_name || k.device_id)}</a>`
              : '<span class="tag tag-clay">全局密钥</span>',
            [`${esc(k.key_prefix || k.id.slice(0, 12))}…`, 'mono txs'],
            [hTag(esc(k.owner_username || (k.user_id ? `uid:${k.user_id}` : '—'))), 'txs'],
            [esc(formatDate(k.created_at)), 'txs mut num'],
            [k.last_used ? esc(formatRelativeZh(k.last_used)) : '从未使用', 'txs mut'],
            [
              btn(
                `${icons.trash()} 吊销`,
                `data-del-key="${esc(k.id)}" data-key-device="${esc(k.device_name || k.device_id || '')}"`,
                'bxs bg ter',
              ),
              'tr',
            ],
          ],
          keyLabels,
        ),
      )
      .join('');

    const userLabels = ['ID', '用户名', '邮箱', '角色', '创建时间', ''];
    const userRows = users
      .map((u) =>
        hTr(
          [
            [esc(u.id), 'mono txs num'],
            `<strong>${esc(u.username)}</strong>`,
            [esc(u.email || '—'), 'txs mut'],
            hTag(u.role === UserRole.ADMIN ? '管理员' : '普通成员'),
            [esc(formatDate(u.created_at)), 'txs mut num'],
            [
              u.id === state.user?.id
                ? hMs('(当前账号)')
                : btn(icons.trash(), `data-del-user="${esc(u.id)}" data-uname="${esc(u.username)}" data-urole="${esc(u.role)}"`, 'bxs bg ter'),
              'tr',
            ],
          ],
          userLabels,
        ),
      )
      .join('');

    const profileCard = cardHtml(
      '个人资料与密码安全',
      `${infoGridHtml([
        ['用户名', `<strong>${esc(state.user?.username ?? '—')}</strong>`],
        ['邮箱', esc(state.user?.email || '—')],
      ])}<form id="pw-form" class="ssm mt-2">${fieldHtml('pw-old', '当前密码', hInp('pw-old', 'password', 'autocomplete="current-password" required', 'input ism'))}${fieldHtml('pw-new', '新密码', hInp('pw-new', 'password', 'autocomplete="new-password" required minlength="6"', 'input ism'))}${fieldHtml('pw-confirm', '确认新密码', hInp('pw-confirm', 'password', 'autocomplete="new-password" required minlength="6"', 'input ism'))}<button type="submit" class="btn bsm bp">更新密码</button></form>`,
      hTag(isAdmin ? '管理员' : '成员'),
    );

    const srcTag = (opts: {
      source?: string;
      envName: string;
      envValue: string | null;
      defaultText: string;
      editKey?: SysEditKey;
    }): string => {
      const { source, envName, envValue, defaultText, editKey } = opts;
      let badgeHtml = '';
      if (source === 'setting') {
        const tip =
          envValue !== null
            ? `已覆盖 ${envName}=${envValue}`
            : `已覆盖默认 (${defaultText})，未设 ${envName}`;
        badgeHtml = `<span class="tag tag-accent ovr-plus tip-trig" tabindex="0" data-hover-tip="${esc(tip)}">+1</span>`;
      } else if (source === 'env') {
        const tip = `环境变量 ${envName}=${envValue ?? ''}`;
        badgeHtml = `<span class="tag tip-trig" tabindex="0" data-hover-tip="${esc(tip)}">环境变量</span>`;
      } else {
        badgeHtml = hTag('默认');
      }
      const editHtml =
        isAdmin && editKey
          ? `<button type="button" class="sys-edit-btn" data-sys-edit="${esc(editKey)}" title="编辑" aria-label="编辑">${icons.edit()}</button>`
          : '';
      return `${badgeHtml}${editHtml}`;
    };

    const dispTz = getActiveTimeZone();
    const retDays = sysInfo?.log_retention_days ?? 30;
    const retText = retDays > 0 ? `${retDays} 天` : '不自动清理';
    const lastClean = sysInfo?.last_cleanup_at ? ` · 上次 ${formatRelativeZh(sysInfo.last_cleanup_at)}` : '';

    const settingVal = (
      displayHtml: string,
      source: string | undefined,
      envName: string,
      envValue: string | null,
      defaultText: string,
      editKey: SysEditKey,
      extraHtml = '',
    ) =>
      hRw(`${displayHtml}${srcTag({ source, envName, envValue, defaultText, editKey })}${extraHtml}`);

    const boolVal = (
      enabled: boolean,
      source: string | undefined,
      envVal: boolean | null | undefined,
      envName: string,
      editKey: SysEditKey,
    ) =>
      settingVal(
        `<span>${enabled ? '已开启' : '已关闭'}</span>`,
        source,
        envName,
        envVal != null ? (envVal ? 'true (已开启)' : 'false (已关闭)') : null,
        '已开启',
        editKey,
      );

    const sysBody = sysInfo
      ? infoGridHtml([
          ['系统版本', hMono(esc(sysInfo.version))],
          ['目标探针版本', hMono(esc(sysInfo.agent_version || '—'))],
          ['运行环境', hTag(esc(sysInfo.runtime))],
          ['数据库方言', hTag(esc(sysInfo.db_dialect))],
          ['探针自动注册', boolVal(sysInfo.allow_registration, sysInfo.allow_registration_source, sysInfo.env_allow_registration, 'CSLITE_ALLOW_REGISTRATION', 'allow_registration')],
          ['探针自动升级', boolVal(sysInfo.auto_upgrade !== false, sysInfo.auto_upgrade_source, sysInfo.env_auto_upgrade, 'CSLITE_AUTO_UPGRADE', 'auto_upgrade')],
          ['GitHub Token', settingVal(`<span>${sysInfo.github_token_configured ? '已配置' : '未配置'}</span>`, sysInfo.github_token_source, 'CSLITE_GITHUB_TOKEN / GITHUB_TOKEN', sysInfo.env_github_token_configured ? '已配置' : null, '未配置', 'github_token')],
          ['心跳间隔', settingVal(hMono(`${esc(sysInfo.heartbeat_interval)}s`, ' num'), sysInfo.heartbeat_interval_source, 'CSLITE_HEARTBEAT_INTERVAL', sysInfo.env_heartbeat_interval != null ? `${sysInfo.env_heartbeat_interval}s` : null, '60s', 'heartbeat_interval')],
          ['轮询间隔', settingVal(hMono(`${esc(sysInfo.poll_interval)}s`, ' num'), sysInfo.poll_interval_source, 'CSLITE_POLL_INTERVAL', sysInfo.env_poll_interval != null ? `${sysInfo.env_poll_interval}s` : null, '10s', 'poll_interval')],
          ['系统时区', settingVal(hMono(esc(sysInfo.timezone)), sysInfo.timezone_source, 'CSLITE_TIMEZONE / TZ', sysInfo.env_timezone ?? null, 'UTC', 'timezone')],
          ['日志保留', settingVal(hMono(esc(retText), ' num'), sysInfo.log_retention_source, 'CSLITE_LOG_RETENTION_DAYS', sysInfo.env_log_retention_days != null ? (sysInfo.env_log_retention_days > 0 ? `${sysInfo.env_log_retention_days} 天` : '0 (不自动清理)') : null, '30 天', 'log_retention_days', lastClean ? hMs(esc(lastClean), ' t2xs') : '')],
          ['服务端时间', hRw(`${hMono(esc(formatDate(sysInfo.server_time)), ' txs num')}${hTag(esc(dispTz || '本地时区'))}`)],
        ])
      : hMut('系统运行信息暂不可用。');

    const sysCard = cardHtml(
      '运行时与系统信息',
      sysBody,
      `<span class="bdg ${healthOk ? 'bd-ok' : 'bd-er'}"><span class="dot"></span>${healthOk ? '健康' : '异常'}</span>`,
    );

    const dispOpts: Array<[string, string]> = [
      ['server', `跟随系统 (${sysInfo?.timezone || 'UTC'})`],
      ['browser', '浏览器本地'],
      ...TIMEZONE_PRESETS.map(([z, l]): [string, string] => [z, l]),
    ];
    if (
      state.timezonePref !== 'server' &&
      state.timezonePref !== 'browser' &&
      !dispOpts.some(([z]) => z === state.timezonePref)
    ) {
      dispOpts.push([state.timezonePref, state.timezonePref]);
    }

    const tzAdminHtml = isAdmin
      ? `<div class="rb gxs wrap mt-1"><span class="mut t2xs">优先级：数据库 (+1) &gt; 环境变量 &gt; 默认，点击「编辑」修改</span>${btn(`${icons.trash()} 立即清理过期日志`, 'id="btn-run-cleanup"', 'bsm bg')}</div><div id="cleanup-confirm-box" class="card-inset rb gxs wrap hidden"><span class="txs">确定清理过期执行日志、设备事件、审计与会话？（不可恢复）</span><div class="row gxs">${btn('取消', 'id="btn-cleanup-cancel"', 'bxs bg')}${btn('确认清理', 'id="btn-cleanup-confirm"', 'bxs be')}</div></div>`
      : '';

    const tzCard = cardHtml(
      '显示时区与日志清理',
      `<div class="ssm">${fieldHtml('tz-disp-sel', '本机显示时区 (仅当前浏览器)', selectHtml('tz-disp-sel', dispOpts, state.timezonePref, 'input ism'))}${tzAdminHtml}</div>`,
      hTag(esc(dispTz || '浏览器本地')),
      'mt-3" id="tz-sys-card',
    );

    const keysHelpTip =
      '全局密钥：用于 MCP、API 与设备注册\n绑定密钥：仅用于对应单台设备的探针通信';
    const keysCard = cardHtml(
      `探针 API Keys <button type="button" class="info-help-btn tip-trig" data-hover-tip="${esc(keysHelpTip)}" aria-label="API Key 说明">${icons.alertCircle()}</button>`,
      tableHtml(['名称', '作用域', '密钥前缀', '归属账号', '创建时间', '最近使用', hThTr()], keyRows, '暂无 API Key，可在右上角点击生成。', 'tbl-r'),
      `<form id="key-form" class="row gxs">${hInp('key-name', 'text', 'placeholder="密钥名称 (可选)"', 'input ism')}<button type="submit" class="btn bsm bp">${icons.plus()} 生成 API Key</button></form>`,
      'mt-3',
    );

    const usersCard = isAdmin
      ? cardHtml(
          '用户管理 (管理员)',
          tableHtml(['ID', '用户名', '邮箱', '角色', '创建时间', hThTr()], userRows, '暂无用户数据。', 'tbl-r'),
          btn(`${icons.plus()} 新增用户`, 'id="btn-new-user"', 'bsm bp'),
          'mt-3',
        )
      : '';

    ctx.root.innerHTML =
      pageHeadHtml('系统设置', '密码、API Keys、成员与系统状态') +
      `<div class="grid-2">${profileCard}${sysCard}</div>${tzCard}${keysCard}${usersCard}`;

    on(ctx.root, '#tz-disp-sel', (el) => {
      setTimezonePref((el as HTMLSelectElement).value);
      toast('显示时区已更新', 'ok');
      paint();
    }, 'change');

    if (isAdmin) {
      onAll(ctx.root, '[data-sys-edit]', (b) => {
        const k = b.dataset.sysEdit as SysEditKey | undefined;
        if (k && sysInfo) openSysEditModal(sysInfo, k, load);
      });

      const cBox = ctx.root.querySelector('#cleanup-confirm-box');
      on(ctx.root, '#btn-run-cleanup', () => cBox?.classList.toggle('hidden'));
      on(ctx.root, '#btn-cleanup-cancel', () => cBox?.classList.add('hidden'));
      on(ctx.root, '#btn-cleanup-confirm', async (el) => {
        const b = el as HTMLButtonElement;
        b.disabled = true;
        try {
          const res = await api.runSystemCleanup();
          const totalDel = Object.values(res.deleted ?? {}).reduce((a, n) => a + (Number(n) || 0), 0);
          toast(`日志清理完成，共移除 ${totalDel} 条记录`, 'ok');
          await load();
        } catch (err) {
          toast(err instanceof ApiError ? err.message : '日志清理失败', 'err');
          b.disabled = false;
        }
      });
    }

    on(ctx.root, '#pw-form', async (el, ev) => {
      ev.preventDefault();
      const old_password = (ctx.root.querySelector('#pw-old') as HTMLInputElement).value;
      const new_password = (ctx.root.querySelector('#pw-new') as HTMLInputElement).value;
      if (new_password !== (ctx.root.querySelector('#pw-confirm') as HTMLInputElement).value) {
        toast('两次输入的新密码不一致', 'warn');
        return;
      }
      try {
        await api.changePassword({ old_password, new_password });
        toast('密码已更新', 'ok');
        (el as HTMLFormElement).reset();
      } catch (err) {
        toast(err instanceof ApiError ? err.message : '修改密码失败', 'err');
      }
    }, 'submit');

    on(ctx.root, '#key-form', async (_el, ev) => {
      ev.preventDefault();
      const nameInput = ctx.root.querySelector('#key-name') as HTMLInputElement;
      try {
        const res = await api.createApiKey({ name: nameInput.value.trim() || undefined });
        state.mintedKeys[res.id] = res.api_key;
        saveCachedDeployKey(res.id, res.api_key, state.user?.id);
        nameInput.value = '';
        await load();
        openModal({
          title: 'API Key 已生成 — 请立即复制',
          bodyHtml: `<div class="ssm"><div class="alert alert-warn">此明文仅展示这一次，关闭后无法找回。</div>${codeBoxHtml(res.api_key, 'id="ak-copy"')}</div>`,
          footerHtml: btn('完成', 'data-done', 'bp'),
          onMount(panel, close) {
            on(panel, '[data-done]', close);
            on(panel, '#ak-copy', () => void copyText(res.api_key, '已复制 API Key'));
          },
        });
      } catch (err) {
        toast(err instanceof ApiError ? err.message : '生成 API Key 失败', 'err');
      }
    }, 'submit');

    onAll(ctx.root, '[data-del-key]', (b) => {
      const id = b.dataset.delKey;
      if (!id) return;
      const keyDevice = b.dataset.keyDevice;
      confirmModal({
        title: '吊销 API Key',
        bodyHtml: keyDevice
          ? `<p>吊销后仅绑定主机 "${esc(keyDevice)}" 失去认证权限，可在主机“安装命令”中重新签发。</p>`
          : '<p>吊销后使用该密钥的探针将立即失去认证权限，确定继续吗？</p>',
        confirmLabel: '确认吊销',
        danger: true,
        async onConfirm() {
          await api.deleteApiKey(id);
          delete state.mintedKeys[id];
          if (loadCachedDeployKey(state.user?.id)?.id === id) {
            clearCachedDeployKey();
          }
          toast('已吊销 API Key', 'ok');
          await load();
        },
      });
    });

    on(ctx.root, '#btn-new-user', () => {
      formModal({
        title: '新增用户账号',
        formId: 'nu-form',
        submitLabel: '创建用户',
        fieldsHtml:
          fieldHtml('nu-user', '用户名', hInp('nu-user', 'text', 'required minlength="3" maxlength="50"')) +
          fieldHtml('nu-email', '邮箱', hInp('nu-email', 'email', 'placeholder="operator@example.com"')) +
          fieldHtml('nu-pass', '密码', hInp('nu-pass', 'password', 'required minlength="6"')) +
          fieldHtml('nu-role', '角色', selectHtml('nu-role', [['0', '普通成员'], ['1', '管理员']], '0', 'input')),
        async onSubmit(panel, close) {
          const username = val(panel, '#nu-user');
          const email = val(panel, '#nu-email') || undefined;
          const password = (panel.querySelector('#nu-pass') as HTMLInputElement).value;
          const role = Number(val(panel, '#nu-role')) as UserRole;
          await api.createUser({ username, email, password, role });
          close();
          toast(`已创建用户 "${username}"`, 'ok');
          await load();
        },
      });
    });

    onAll(ctx.root, '[data-del-user]', (b) => {
      const uid = Number(b.dataset.delUser);
      const uname = b.dataset.uname ?? String(uid);
      const isAdminTarget = Number(b.dataset.urole) === UserRole.ADMIN;
      confirmModal({
        title: isAdminTarget ? '删除管理员' : '删除用户',
        bodyHtml: isAdminTarget
          ? `<p>确定删除管理员 <strong>${esc(uname)}</strong> 吗？</p><p class="mut txs mt-1">删除管理员后，其名下探针 API Keys、主机与分组将自动移交至当前管理员名下，已部署探针不会断联。</p>`
          : `<p>确定删除用户 <strong>${esc(uname)}</strong> 吗？</p><p class="mut txs mt-1">其名下主机与分组将移交至当前管理员，个人 API Keys 将被吊销。</p>`,
        confirmLabel: '确认删除',
        danger: true,
        async onConfirm() {
          await api.deleteUser(uid);
          toast(`已删除用户 "${uname}"`, 'ok');
          await load();
        },
      });
    });
  };

  lastSig = JSON.stringify([keys, users, sysInfo, healthOk]);
  paint();
  void load(true);
}

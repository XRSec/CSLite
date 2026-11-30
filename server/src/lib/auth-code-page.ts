import type { RedeemAuthCodeResponse } from '../../../shared/types';

function escapeHtml(s: string): string {
  return s
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function renderAuthCodeResultHtml(data: RedeemAuthCodeResponse, origin: string): string {
  const esc = escapeHtml;
  const unixCmd = data.install_commands.unix || data.install_command;
  const winCmd = data.install_commands.windows || '';
  const androidCmd = data.install_commands.android || '';
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <meta name="robots" content="noindex,nofollow" />
  <title>CSLite 临时授权部署 — ${esc(data.device_name)}</title>
  <style>
    body{font-family:system-ui,-apple-system,sans-serif;background:#f7f5f2;color:#222;margin:0;padding:20px}
    .card{max-width:680px;margin:24px auto;background:#fff;border:1px solid #e5e0d8;border-radius:14px;padding:20px;box-shadow:0 4px 16px rgba(0,0,0,.04)}
    h1{font-size:1.15rem;margin:0 0 8px}
    .meta{font-size:.85rem;color:#666;margin-bottom:16px}
    .lbl{font-size:.8rem;font-weight:600;color:#444;margin:14px 0 6px}
    .box{display:flex;gap:8px;align-items:center;background:#18181b;color:#f4f4f5;border-radius:10px;padding:10px 12px;font-family:ui-monospace,monospace;font-size:.82rem;overflow-x:auto}
    .box code{flex:1;white-space:pre-wrap;word-break:break-all}
    button{background:#3f3f46;color:#fff;border:none;border-radius:6px;padding:6px 10px;cursor:pointer;font-size:.78rem;flex-shrink:0}
    button:hover{background:#52525b}
    .foot{margin-top:16px;font-size:.8rem;color:#666;display:flex;justify-content:space-between;align-items:center}
    a{color:#0f62fe;text-decoration:none}
  </style>
</head>
<body>
  <div class="card">
    <h1>主机部署凭证 — ${esc(data.device_name)}</h1>
    <div class="meta">主机 ID: <code>${esc(data.device_id)}</code> · 剩余可用次数: <strong>${data.remaining_uses}/${data.max_uses}</strong></div>
    <div class="lbl">UNIX (Linux / OpenWrt / macOS / macOS Recovery)</div>
    <div class="box"><code>${esc(unixCmd)}</code><button onclick="cp(this)">复制</button></div>
    <div class="lbl">Windows (PowerShell)</div>
    <div class="box"><code>${esc(winCmd)}</code><button onclick="cp(this)">复制</button></div>
    <div class="lbl">Android (Termux / Root)</div>
    <div class="box"><code>${esc(androidCmd)}</code><button onclick="cp(this)">复制</button></div>
    <div class="lbl">专属 API Key</div>
    <div class="box"><code>${esc(data.api_key)}</code><button onclick="cp(this)">复制</button></div>
    <div class="foot"><span>此授权码每次轮换仅短期有效</span><a href="${esc(origin)}/">返回登录页</a></div>
  </div>
  <script>
    function cp(b){
      var t=b.previousElementSibling.textContent||'';
      if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(t).then(function(){b.textContent='已复制';setTimeout(function(){b.textContent='复制';},1500);});}
    }
  </script>
</body>
</html>`;
}

export function renderAuthCodeErrorHtml(reason: 'invalid_format' | 'unavailable' | 'mismatch', remainingAttempts: number | undefined, origin: string): string {
  const esc = escapeHtml;
  const msg =
    reason === 'mismatch'
      ? `授权码无效或已过期${remainingAttempts !== undefined ? `（本轮还剩 ${remainingAttempts} 次尝试机会）` : ''}`
      : '授权码未开启、已过期或已触发次数/错误熔断，请在后台重新开启。';
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <meta name="robots" content="noindex,nofollow" />
  <title>授权码无效 — CSLite</title>
  <style>
    body{font-family:system-ui,-apple-system,sans-serif;background:#f7f5f2;color:#222;margin:0;padding:24px}
    .card{max-width:480px;margin:48px auto;background:#fff;border:1px solid #e5e0d8;border-radius:14px;padding:22px;text-align:center}
    h1{font-size:1.1rem;margin:0 0 10px}
    p{font-size:.9rem;color:#555;margin:0 0 18px}
    a{display:inline-block;background:#18181b;color:#fff;padding:8px 16px;border-radius:8px;text-decoration:none;font-size:.85rem}
  </style>
</head>
<body>
  <div class="card">
    <h1>授权码不可用</h1>
    <p>${esc(msg)}</p>
    <a href="${esc(origin)}/">前往登录页使用授权码</a>
  </div>
</body>
</html>`;
}

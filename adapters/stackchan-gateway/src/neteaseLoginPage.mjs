export function renderNeteaseLoginHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <title>StackChan · 网易云音乐扫码登录</title>
  <link rel="icon" href="data:,">
  <link rel="stylesheet" href="/stage/netease.css">
  <script src="/stage/netease.js" defer></script>
</head>
<body>
  <main class="nm-shell">
    <section class="nm-card">
      <header class="nm-header">
        <div>
          <h1 class="nm-title">网易云音乐登录</h1>
          <p class="nm-subtitle">凭据仅保存在本机 0600 文件，不出局域网</p>
        </div>
        <a class="nm-back" href="/stage">返回舞台</a>
      </header>
      <div id="nm-status-box" class="nm-status-box">
        <span id="nm-status-dot" class="nm-dot"></span>
        <span id="nm-status-text">正在读取登录状态…</span>
      </div>
      <div id="nm-qr-wrap" class="nm-qr-wrap hidden">
        <img id="nm-qr-img" class="nm-qr-img" alt="网易云音乐登录二维码">
        <p id="nm-qr-hint" class="nm-qr-hint">请打开手机网易云音乐 App 扫一扫确认登录</p>
      </div>
      <div class="nm-actions">
        <button id="nm-start-btn" class="nm-btn nm-btn-primary" type="button">生成登录二维码</button>
        <button id="nm-logout-btn" class="nm-btn nm-btn-danger hidden" type="button">退出登录</button>
      </div>
      <p id="nm-error" class="nm-error hidden" role="alert"></p>
    </section>
  </main>
</body>
</html>
`;
}

export function renderNeteaseLoginCss() {
  return `:root {
  --bg: #090d16; --surface: #121928; --border: rgba(148, 163, 184, 0.24);
  --text: #f1f5f9; --muted: #94a3b8; --accent: #38bdf8; --ok: #22c55e; --danger: #ef4444;
}
* { box-sizing: border-box; margin: 0; padding: 0; }
body {
  min-height: 100vh; display: flex; align-items: center; justify-content: center;
  background: radial-gradient(circle at 50% 10%, #142038, var(--bg) 70%);
  color: var(--text); padding: 16px;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
}
.hidden { display: none !important; }
.nm-shell { width: 100%; max-width: 420px; }
.nm-card {
  background: var(--surface); border: 1px solid var(--border); border-radius: 18px;
  padding: 20px; display: flex; flex-direction: column; gap: 16px;
}
.nm-header { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
.nm-title { font-size: 20px; font-weight: 700; }
.nm-subtitle { font-size: 13px; color: var(--muted); margin-top: 4px; }
.nm-back {
  font-size: 13px; color: var(--accent); text-decoration: none; white-space: nowrap;
  padding: 6px 10px; border: 1px solid var(--border); border-radius: 999px;
}
.nm-status-box {
  display: flex; align-items: center; gap: 10px; padding: 12px 14px;
  background: rgba(15, 23, 42, 0.72); border: 1px solid var(--border); border-radius: 12px;
  font-size: 14px;
}
.nm-dot { width: 10px; height: 10px; border-radius: 50%; background: var(--muted); flex-shrink: 0; }
.nm-dot.ok { background: var(--ok); box-shadow: 0 0 8px var(--ok); }
.nm-dot.warn { background: #f59e0b; }
.nm-qr-wrap {
  display: flex; flex-direction: column; align-items: center; gap: 10px; padding: 16px;
  background: rgba(255, 255, 255, 0.04); border-radius: 14px; border: 1px solid var(--border);
}
.nm-qr-img { width: 200px; height: 200px; border-radius: 12px; background: #fff; padding: 8px; }
.nm-qr-hint { font-size: 13px; color: var(--muted); text-align: center; }
.nm-actions { display: flex; gap: 10px; flex-wrap: wrap; }
.nm-btn {
  flex: 1 1 140px; min-height: 42px; border-radius: 12px; border: 1px solid var(--border);
  font-size: 14px; font-weight: 600; cursor: pointer; color: var(--text); background: #1e293b;
}
.nm-btn:disabled { opacity: 0.55; cursor: not-allowed; }
.nm-btn-primary { background: #0284c7; border-color: #38bdf8; }
.nm-btn-danger { background: rgba(239, 68, 68, 0.16); border-color: rgba(239, 68, 68, 0.45); color: #fecaca; }
.nm-error { font-size: 13px; color: #fca5a5; line-height: 1.45; }
`;
}

export function renderNeteaseLoginJs() {
  return `(function () {
  var statusDot = document.getElementById('nm-status-dot');
  var statusText = document.getElementById('nm-status-text');
  var qrWrap = document.getElementById('nm-qr-wrap');
  var qrImg = document.getElementById('nm-qr-img');
  var qrHint = document.getElementById('nm-qr-hint');
  var startBtn = document.getElementById('nm-start-btn');
  var logoutBtn = document.getElementById('nm-logout-btn');
  var errEl = document.getElementById('nm-error');
  var pollTimer = null;
  var activeKey = '';

  function showError(msg) {
    if (!msg) {
      errEl.textContent = '';
      errEl.classList.add('hidden');
      return;
    }
    errEl.textContent = String(msg);
    errEl.classList.remove('hidden');
  }

  function stopPoll() {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    activeKey = '';
  }

  function applyStatus(auth) {
    if (!auth || !auth.enabled) {
      statusDot.className = 'nm-dot warn';
      statusText.textContent = '网关未启用网易云音乐服务（需配置 STACKCHAN_NETEASE_API_URL）';
      startBtn.disabled = true;
      logoutBtn.classList.add('hidden');
      return;
    }
    startBtn.disabled = false;
    if (auth.loggedIn) {
      statusDot.className = 'nm-dot ok';
      var nick = auth.nickname || '已登录账号';
      statusText.textContent = '已登录：' + nick + (auth.isVip ? '（VIP）' : '（普通账号）');
      startBtn.textContent = '重新扫码登录';
      logoutBtn.classList.remove('hidden');
    } else {
      statusDot.className = 'nm-dot';
      statusText.textContent = '未登录，点击下方按钮扫码登录';
      startBtn.textContent = '生成登录二维码';
      logoutBtn.classList.add('hidden');
    }
  }

  async function apiJson(url, opts) {
    var res = await fetch(url, Object.assign({ credentials: 'same-origin' }, opts || {}));
    var data = await res.json().catch(function () { return {}; });
    if (!res.ok || data.ok === false) {
      throw new Error(data.error || ('请求失败 (HTTP ' + res.status + ')'));
    }
    return data;
  }

  async function loadStatus() {
    showError('');
    try {
      var data = await apiJson('/stage/netease/status');
      applyStatus(data.auth || data);
    } catch (e) {
      showError(e.message || '读取登录状态失败');
    }
  }

  async function pollOnce() {
    if (!activeKey) return;
    try {
      var res = await apiJson('/stage/netease/qr/check', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: activeKey }),
      });
      qrHint.textContent = res.message || '等待扫码…';
      if (res.status === 'confirmed') {
        stopPoll();
        qrWrap.classList.add('hidden');
        applyStatus(res.auth);
      } else if (res.status === 'expired') {
        stopPoll();
        showError('二维码已过期，请重新点击生成。');
      }
    } catch (e) {
      stopPoll();
      showError(e.message || '轮询扫码状态失败');
    }
  }

  startBtn.addEventListener('click', async function () {
    stopPoll();
    showError('');
    startBtn.disabled = true;
    try {
      var res = await apiJson('/stage/netease/qr/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      activeKey = res.key || '';
      if (res.qrimg) {
        qrImg.src = res.qrimg;
        qrWrap.classList.remove('hidden');
      }
      qrHint.textContent = '请打开手机网易云音乐 App 扫一扫确认登录';
      pollTimer = setInterval(pollOnce, 2000);
    } catch (e) {
      showError(e.message || '生成二维码失败');
    } finally {
      startBtn.disabled = false;
    }
  });

  logoutBtn.addEventListener('click', async function () {
    stopPoll();
    showError('');
    try {
      var res = await apiJson('/stage/netease/logout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      qrWrap.classList.add('hidden');
      applyStatus(res.auth);
    } catch (e) {
      showError(e.message || '退出登录失败');
    }
  });

  loadStatus();
})();
`;
}

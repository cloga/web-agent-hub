import { renderStageHomeworkCss, renderStageHomeworkJs } from './stageHomeworkFragment.mjs';
import { renderStageMusicCss, renderStageMusicJs } from './stageMusicFragment.mjs';
import { getStageWifiBadge, renderStageWifiBadge } from './stageWifiBadge.mjs';

export const STAGE_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' https: http: data:; media-src 'self' https: http:; connect-src 'self' ws: wss:; object-src 'none'; frame-ancestors 'none'; base-uri 'self'";

export function renderStageHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <meta name="apple-mobile-web-app-capable" content="yes">
  <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
  <meta name="mobile-web-app-capable" content="yes">
  <title>StackChan Stage</title>
  <link rel="icon" href="data:,">
  <link rel="stylesheet" href="/stage/styles.css">
  <script src="/stage/app.js" defer></script>
</head>
<body>
  <div id="stage-root" class="stage-shell">
    <header class="stage-topbar">
      <div class="topbar-left">
        <div class="wifi-badge" title="StackChan · Wi-Fi">
          <span id="conn-dot" class="conn-dot" aria-hidden="true"></span><span id="conn-label" class="conn-label" role="status">连接中...</span>
          <span id="wifi-bars" class="wifi-bars" aria-hidden="true" hidden><i></i><i></i><i></i><i></i></span>
          <span id="wifi-rssi" class="wifi-rssi"></span>
        </div>
      </div>
      <div class="topbar-right"><button id="camera-btn" class="topbar-btn" type="button">摄像头</button><span id="session-badge" class="pill-badge hidden"></span><span id="mode-badge" class="pill-badge">待机</span></div>
    </header>
    <aside id="vision-watch-bar" class="vision-watch-bar hidden" aria-label="视觉观察">
      <span id="vision-watch-status" role="status"></span>
      <button id="vision-watch-stop" type="button" class="topbar-btn">停止观察</button>
    </aside>
    <main id="stage-main" class="stage-main"></main>
    <footer id="subtitle-bar" class="stage-subtitle-bar hidden">
      <span id="subtitle-author" class="subtitle-author"></span>
      <p id="subtitle-text" class="subtitle-text"></p>
    </footer>
  </div>
  <div id="unlock-overlay" class="stage-unlock-overlay">
    <div class="unlock-card">
      <h1 class="unlock-title">StackChan 副屏舞台</h1>
      <p class="unlock-desc">点击一次即可解锁平板/浏览器自动播放视频与声音</p>
      <button id="unlock-btn" class="unlock-btn" type="button">进入舞台 / 解锁音画</button>
    </div>
  </div>
</body>
</html>
`;
}

export function renderStageCss() {
  return `:root {
  --bg: #090d16; --bg-glow: #142038; --surface: rgba(18, 25, 40, 0.86);
  --surface-strong: rgba(24, 34, 54, 0.94); --border: rgba(148, 163, 184, 0.22);
  --text: #f1f5f9; --muted: #94a3b8; --accent: #38bdf8;
  --accent-glow: rgba(56, 189, 248, 0.45); --ok: #22c55e; --warn: #f59e0b;
  --danger: #ef4444; --radius: 16px;
}
* { box-sizing: border-box; margin: 0; padding: 0; }
html, body {
  width: 100%; height: 100%; overflow: hidden; color: var(--text);
  background: radial-gradient(circle at 50% 15%, var(--bg-glow), var(--bg) 70%);
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  -webkit-font-smoothing: antialiased;
}
.hidden { display: none !important; }
.stage-shell {
  display: flex; flex-direction: column; width: 100%; height: 100%; gap: 12px;
  padding: env(safe-area-inset-top, 12px) env(safe-area-inset-right, 16px) env(safe-area-inset-bottom, 12px) env(safe-area-inset-left, 16px);
}
.stage-topbar {
  display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; min-height: 40px;
  padding: 8px 14px; background: var(--surface); border: 1px solid var(--border);
  border-radius: var(--radius); gap: 8px 12px;
}
.topbar-left, .topbar-right { display: flex; align-items: center; gap: 8px; min-width: 0; flex-wrap: wrap; }
.wifi-badge { display: inline-flex; align-items: center; gap: 5px; max-width: 100%; }
.wifi-badge .conn-dot { width: 6px; height: 6px; }
.wifi-bars:not([hidden]) { display: inline-flex; align-items: end; gap: 2px; }
.wifi-bars i { width: 2px; height: 3px; border-radius: 1px; background: currentColor; opacity: .25; }
.wifi-bars i:nth-child(2) { height: 5px; }
.wifi-bars i:nth-child(3) { height: 7px; }
.wifi-bars i:nth-child(4) { height: 9px; }
.wifi-bars:is([data-bars="1"], [data-bars="2"], [data-bars="3"], [data-bars="4"]) i:nth-child(1),
.wifi-bars:is([data-bars="2"], [data-bars="3"], [data-bars="4"]) i:nth-child(2),
.wifi-bars:is([data-bars="3"], [data-bars="4"]) i:nth-child(3),
.wifi-bars[data-bars="4"] i:nth-child(4) { opacity: 1; }
.wifi-rssi { color: var(--muted); font-size: 11px; white-space: nowrap; font-variant-numeric: tabular-nums; }
.wifi-rssi:empty { display: none; }
.topbar-btn {
  min-height: 32px; padding: 4px 12px; border-radius: 999px;
  border: 1px solid var(--border); background: rgba(15, 23, 42, 0.85);
  color: var(--text); font-size: 12px; font-weight: 600; cursor: pointer; white-space: nowrap;
}
.topbar-btn:hover { border-color: var(--accent); color: var(--accent); }
.topbar-btn.active { background: rgba(56, 189, 248, 0.22); border-color: var(--accent); color: var(--accent); }
.vision-watch-bar {
  display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px 12px;
  border: 1px solid var(--warn); border-radius: var(--radius); padding: 6px 12px;
  background: var(--surface-strong); min-width: 0;
}
.vision-watch-bar span { min-width: 0; overflow-wrap: anywhere; }
.conn-dot { width: 10px; height: 10px; border-radius: 50%; background: var(--warn); flex-shrink: 0; }
.conn-dot.connected { background: var(--ok); box-shadow: 0 0 10px var(--ok); }
.conn-dot.offline { background: var(--muted); }
.conn-dot.disconnected { background: var(--danger); }
.conn-label { font-size: 13px; color: var(--muted); white-space: nowrap; }
.pill-badge {
  font-size: 12px; color: var(--text); background: rgba(56, 189, 248, 0.14);
  border: 1px solid rgba(56, 189, 248, 0.35); border-radius: 999px; padding: 3px 10px;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 240px;
}
.stage-main {
  flex: 1 1 auto; min-height: 0; display: flex; align-items: center; justify-content: center;
  position: relative; overflow: hidden; border-radius: var(--radius);
  background: var(--surface); border: 1px solid var(--border);
}
.idle-panel {
  display: flex; flex-direction: column; align-items: center; justify-content: center;
  text-align: center; gap: 12px; padding: 24px;
}
.idle-clock { font-size: clamp(52px, 11vw, 116px); font-weight: 700; letter-spacing: 0.04em; font-variant-numeric: tabular-nums; }
.idle-date { font-size: clamp(16px, 2.2vw, 24px); color: var(--muted); }
.idle-hint { font-size: 14px; color: var(--muted); margin-top: 8px; }
.subtitle-focus {
  display: flex; flex-direction: column; align-items: center; justify-content: center;
  gap: 16px; max-width: 920px; padding: 32px; text-align: center;
}
.subtitle-focus-author { font-size: 16px; color: var(--accent); font-weight: 600; }
.subtitle-focus-text { font-size: clamp(26px, 4.2vw, 48px); line-height: 1.4; font-weight: 600; }
.media-stage {
  width: 100%; height: 100%; display: flex; flex-direction: column;
  align-items: center; justify-content: center; background: #000; position: relative;
}
.media-title {
  position: absolute; top: 12px; left: 14px; z-index: 2; background: rgba(9, 13, 22, 0.72);
  padding: 6px 12px; border-radius: 10px; font-size: 14px; max-width: calc(100% - 28px);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.media-element { width: 100%; height: 100%; object-fit: contain; background: #000; }
.camera-stage {
  width: 100%; height: 100%; display: flex; align-items: center; justify-content: center;
  background: #04070e; position: relative; overflow: hidden;
}
.camera-feed { width: 100%; height: 100%; object-fit: contain; display: block; background: #04070e; }
.camera-feed.waiting { opacity: 0; }
.camera-hud {
  position: absolute; top: 12px; left: 14px; z-index: 3; display: flex; align-items: center; gap: 8px;
  padding: 6px 12px; border-radius: 999px; background: rgba(9, 13, 22, 0.78);
  border: 1px solid var(--border); font-size: 12.5px; font-weight: 600; color: var(--text);
  font-variant-numeric: tabular-nums; max-width: calc(100% - 28px);
}
.camera-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--warn); flex-shrink: 0; }
.camera-dot.live { background: var(--danger); box-shadow: 0 0 8px var(--danger); }
.camera-empty {
  position: absolute; inset: 0; z-index: 2; display: flex; flex-direction: column;
  align-items: center; justify-content: center; gap: 10px; padding: 24px; text-align: center;
  color: var(--muted); font-size: 14px; line-height: 1.5; pointer-events: none;
}
.camera-controls {
  position: absolute; bottom: 14px; right: 14px; z-index: 3; display: flex; flex-wrap: wrap; gap: 8px;
}
.camera-ctrl-btn {
  min-height: 36px; padding: 6px 14px; border-radius: 999px;
  border: 1px solid rgba(148, 163, 184, 0.35); background: rgba(9, 13, 22, 0.84);
  color: var(--text); font-size: 13px; font-weight: 600; cursor: pointer;
}
.camera-ctrl-btn:hover { border-color: var(--accent); color: var(--accent); }
.camera-ctrl-btn.danger { border-color: rgba(239, 68, 68, 0.5); color: #fca5a5; }
.markdown-stage {
  width: 100%; height: 100%; overflow-y: auto; padding: 28px 36px;
  display: flex; flex-direction: column; gap: 14px;
}
.markdown-title { font-size: clamp(22px, 3vw, 32px); font-weight: 700; color: var(--accent); }
.markdown-body { font-size: clamp(17px, 2vw, 22px); line-height: 1.65; white-space: pre-wrap; word-break: break-word; }
.werewolf-stage {
  width: 100%; height: 100%; display: flex; flex-direction: column;
  padding: 16px; gap: 12px; overflow-y: auto;
}
.werewolf-header { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px; }
.werewolf-title { font-size: 18px; font-weight: 700; }
.werewolf-meta { font-size: 13px; color: var(--muted); }
.seat-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; flex: 1 1 auto; }
.seat-card {
  display: flex; flex-direction: column; justify-content: space-between; gap: 6px; padding: 12px;
  border-radius: 14px; background: var(--surface-strong); border: 1px solid var(--border);
  transition: transform 0.18s ease, box-shadow 0.18s ease, border-color 0.18s ease;
}
.seat-card.speaking {
  border-color: var(--accent);
  box-shadow: 0 0 0 2px var(--accent-glow), 0 0 22px var(--accent-glow);
  transform: translateY(-2px);
}
.seat-card.dead { opacity: 0.42; filter: grayscale(0.65); }
.seat-top { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
.seat-num { font-size: 16px; font-weight: 700; }
.seat-status {
  font-size: 12px; padding: 2px 8px; border-radius: 999px;
  background: rgba(34, 197, 94, 0.16); color: var(--ok);
}
.seat-card.dead .seat-status { background: rgba(239, 68, 68, 0.18); color: var(--danger); }
.seat-label { font-size: 13px; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.seat-role { font-size: 12px; color: var(--accent); font-weight: 600; }
.human-action-bar {
  display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 10px 12px;
  border-radius: 12px; background: rgba(56, 189, 248, 0.12); border: 1px solid rgba(56, 189, 248, 0.4);
}
.werewolf-offline-banner {
  padding: 10px 14px; border-radius: 12px; font-size: 14px; font-weight: 600;
  color: #fde68a; background: rgba(245, 158, 11, 0.16); border: 1px solid rgba(245, 158, 11, 0.5);
}
.action-label { font-size: 14px; font-weight: 600; color: var(--accent); margin-right: 4px; }
.action-btn {
  min-height: 36px; padding: 6px 14px; border-radius: 10px;
  border: 1px solid rgba(56, 189, 248, 0.55); background: rgba(15, 23, 42, 0.9);
  color: var(--text); font-size: 14px; font-weight: 600; cursor: pointer;
}
.action-btn:active { transform: scale(0.97); }
.public-feed {
  display: flex; flex-direction: column; gap: 4px; max-height: 96px; overflow-y: auto;
  padding: 8px 10px; border-radius: 10px; background: rgba(9, 13, 22, 0.55);
  font-size: 13px; color: var(--muted);
}
.stage-subtitle-bar {
  display: flex; align-items: baseline; gap: 12px; padding: 14px 18px;
  border-radius: var(--radius); background: rgba(9, 13, 22, 0.92);
  border: 1px solid var(--border); min-height: 58px;
}
.subtitle-author { font-size: 15px; font-weight: 700; color: var(--accent); white-space: nowrap; }
.subtitle-text { font-size: clamp(18px, 2.6vw, 28px); line-height: 1.35; font-weight: 600; color: var(--text); }
.stage-unlock-overlay {
  position: fixed; inset: 0; z-index: 50; display: flex; align-items: center;
  justify-content: center; background: rgba(5, 8, 15, 0.84); backdrop-filter: blur(8px); padding: 20px;
}
.unlock-card {
  display: flex; flex-direction: column; align-items: center; gap: 14px; max-width: 420px;
  width: 100%; padding: 28px 24px; border-radius: 20px; background: var(--surface-strong);
  border: 1px solid var(--border); text-align: center;
}
.unlock-title { font-size: 22px; font-weight: 700; }
.unlock-desc { font-size: 14px; color: var(--muted); line-height: 1.5; }
.unlock-btn {
  min-height: 46px; padding: 10px 24px; border-radius: 999px; border: none;
  background: var(--accent); color: #04111f; font-size: 16px; font-weight: 700; cursor: pointer;
}
@media (max-width: 640px) {
  .seat-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .markdown-stage { padding: 18px; }
}
` + renderStageHomeworkCss() + renderStageMusicCss();
}

export function renderStageJs() {
  return `(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const connDot = $('conn-dot'), connLabel = $('conn-label'), sessionBadge = $('session-badge');
  const wifiBars = $('wifi-bars'), wifiRssi = $('wifi-rssi');
  const cameraBtn = $('camera-btn'), modeBadge = $('mode-badge'), stageMain = $('stage-main'), subtitleBar = $('subtitle-bar');
  const subtitleAuthor = $('subtitle-author'), subtitleText = $('subtitle-text');
  const unlockOverlay = $('unlock-overlay'), unlockBtn = $('unlock-btn');
  const watchBar = $('vision-watch-bar'), watchStatus = $('vision-watch-status'), watchStop = $('vision-watch-stop');
  const KIND_LABELS = {
    idle: '待机', subtitle: '实时字幕', video: '视频播放',
    image: '图片展示', markdown: '图文看板', werewolf: '狼人杀圆桌', camera: '实时摄像头', homework: '陪写作业', music: '音乐播放',
  };
  let ws = null, wsConnected = false, everOpened = false, connectFailed = false, reconnectDelay = 1000, mediaUnlocked = false, activeVideo = null, activeCameraImg = null, cameraHudDot = null, cameraHudText = null, cameraEmptyEl = null, cameraFrameLoaded = false, cameraNeedsReconnect = false, cameraRetryTimer = null, clockEl = null, dateEl = null, idleHintEl = null, hwTimerEl = null;
  let currentState = {
    kind: 'idle', title: '', text: '', url: '', autoplay: true, muted: true, paused: false,
    subtitle: { author: '', text: '', emotion: 'neutral', seatNumber: 0 }, werewolf: null, homework: null, music: null, session: null,
    hardware: { connected: false, reachable: null, lastSeenAt: '' },
    camera: { streaming: false, active: false, viewers: 0, fps: 0, lastFrameAt: '' },
  };

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function clearChildren(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function setConnState(status, label) {
    const cls = 'conn-dot' + (status ? ' ' + status : '');
    if (connDot.className !== cls) connDot.className = cls;
    if (connLabel.textContent !== label) connLabel.textContent = label;
  }

  ${getStageWifiBadge.toString()}
  ${renderStageWifiBadge.toString()}

  function getIdleHintText() {
    const hw = currentState.hardware || {};
    if (wsConnected && hw.connected !== true && hw.reachable === false) {
      return '小机器人当前已关机或离线，开机后将自动恢复推送';
    }
    return '等待 StackChan 推送字幕、视频或狼人杀圆桌...';
  }

  function renderConnStatus() {
    const badge = renderStageWifiBadge(wifiBars, wifiRssi, wsConnected ? currentState.hardware : undefined);
    renderVisionWatch();
    if (!wsConnected) {
      if (everOpened) setConnState('disconnected', '网关重连中...');
      else if (connectFailed) setConnState('disconnected', '网关未连接（需鉴权或离线）');
      else setConnState('', '网关连接中...');
    } else {
      setConnState(badge.state === 'online' ? 'connected' : badge.state === 'offline' ? 'disconnected' : '', badge.label);
    }
    if (idleHintEl) {
      const hint = getIdleHintText();
      if (idleHintEl.textContent !== hint) idleHintEl.textContent = hint;
    }
  }

  function formatSessionLabel(session) {
    if (!session) return '';
    return typeof session === 'string' ? session : String(session.label || session.alias || session.sessionId || '');
  }

  let clockFormat, dateFormat;
  function updateClock() {
    if (wsConnected) renderConnStatus();
    renderVisionWatch();
    if (hwTimerEl && currentState.kind === 'homework' && currentState.homework) {
      hwTimerEl.textContent = formatHomeworkClock(currentState.homework);
    }
    if (currentState.kind === 'music' && currentState.music) {
      updateMusicClock();
    }
    if (!clockEl || !dateEl) return;
    const now = new Date();
    const timeZone = 'Asia/Shanghai';
    try {
      clockFormat ??= new Intl.DateTimeFormat('zh-CN', { timeZone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit' });
      dateFormat ??= new Intl.DateTimeFormat('zh-CN', { timeZone, year: 'numeric', month: 'long', day: 'numeric', weekday: 'long' });
      clockEl.textContent = clockFormat.format(now);
      dateEl.textContent = dateFormat.format(now);
    } catch {
      // Embedded browsers without zone data must not fall back to the OS timezone.
      const local = new Date(now.getTime() + 8 * 3600000);
      clockEl.textContent = local.toISOString().slice(11, 19);
      dateEl.textContent = local.getUTCFullYear() + '年' + (local.getUTCMonth() + 1) + '月'
        + local.getUTCDate() + '日星期' + '日一二三四五六'[local.getUTCDay()];
    }
  }

  function renderVisionWatch() {
    const watch = currentState.visionWatch;
    watchBar.classList.toggle('hidden', !watch);
    if (!watch) return;
    const minutes = Math.max(0, Math.ceil((Date.parse(watch.endAt) - Date.now()) / 60000));
    const label = watch.phase === 'starting' ? '正在启用视觉观察'
      : watch.phase === 'probing' ? '视觉观察 · 清晰度测试'
      : watch.phase === 'paused' ? '视觉观察已暂停' : '视觉观察中 · 剩余约 ' + minutes + ' 分钟';
    const text = label + ' · 随时可说停止观察';
    if (watchStatus.textContent !== text) watchStatus.textContent = text;
    watchStop.disabled = !wsConnected;
  }

  function sendHumanAction(text) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'stage.human_action', text: String(text || '') }));
    }
  }

  function sendHomeworkControl(action) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'stage.homework_control', action: String(action || '') }));
    }
  }

  function sendCameraControl(payload) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'stage.camera_control', ...(payload || {}) }));
    }
  }

  function teardownCameraFeed() {
    if (cameraRetryTimer) {
      window.clearTimeout(cameraRetryTimer);
      cameraRetryTimer = null;
    }
    if (activeCameraImg) {
      try { activeCameraImg.src = ''; } catch {}
      activeCameraImg = null;
    }
    cameraHudDot = null;
    cameraHudText = null;
    cameraEmptyEl = null;
    cameraFrameLoaded = false;
    cameraNeedsReconnect = false;
  }

  function updateCameraHud() {
    if (!cameraHudText || !cameraHudDot) return;
    const cam = currentState.camera || {};
    const hw = currentState.hardware || {};
    if (!wsConnected) {
      cameraHudDot.className = 'camera-dot';
      cameraHudText.textContent = '网关重连中…';
    } else if (hw.connected !== true) {
      cameraHudDot.className = 'camera-dot';
      cameraHudText.textContent = hw.reachable === false ? '小机器人已关机' : '等待小机器人连接…';
    } else if (cam.active) {
      cameraHudDot.className = 'camera-dot live';
      const fpsLabel = cam.fps > 0 ? ' · ' + cam.fps + ' fps' : '';
      cameraHudText.textContent = 'LIVE' + fpsLabel;
    } else if (cameraFrameLoaded) {
      cameraHudDot.className = 'camera-dot';
      cameraHudText.textContent = '已捕获画面 · 等待更新';
    } else {
      cameraHudDot.className = 'camera-dot';
      cameraHudText.textContent = '正在拉起摄像头画面…';
    }
    if (cameraEmptyEl) {
      cameraEmptyEl.classList.toggle('hidden', cameraFrameLoaded);
    }
  }

  function renderSubtitleBar() {
    const sub = currentState.subtitle || {};
    const text = String(sub.text || '').trim();
    if (!text || currentState.kind === 'subtitle') {
      subtitleBar.classList.add('hidden');
      return;
    }
    subtitleAuthor.textContent = sub.author ? String(sub.author) + '：' : '';
    subtitleText.textContent = text;
    subtitleBar.classList.remove('hidden');
  }

  function renderTopbar() {
    modeBadge.textContent = KIND_LABELS[currentState.kind] || currentState.kind || '待机';
    const isCam = currentState.kind === 'camera';
    if (cameraBtn) {
      cameraBtn.textContent = isCam ? '退出画面' : '摄像头';
      cameraBtn.classList.toggle('active', isCam);
    }
    const sessionText = formatSessionLabel(currentState.session);
    sessionBadge.textContent = sessionText;
    sessionBadge.classList.toggle('hidden', !sessionText);
  }

  function renderIdle() {
    const panel = el('div', 'idle-panel');
    clockEl = el('div', 'idle-clock', '');
    dateEl = el('div', 'idle-date', '');
    idleHintEl = el('div', 'idle-hint', getIdleHintText());
    panel.append(clockEl, dateEl, idleHintEl);
    stageMain.appendChild(panel);
    updateClock();
  }

  function renderSubtitleFocus() {
    const sub = currentState.subtitle || {};
    const box = el('div', 'subtitle-focus');
    if (sub.author) box.appendChild(el('div', 'subtitle-focus-author', sub.author));
    box.appendChild(el('div', 'subtitle-focus-text', sub.text || '...'));
    stageMain.appendChild(box);
  }

  const stageToken = new URLSearchParams(window.location.search).get('token') || '';

  function resolveMediaSrc(rawUrl) {
    const url = String(rawUrl || '');
    if (stageToken && (url.startsWith('/stage/media/') || url.startsWith('/stage/camera')) && !url.includes('token=')) {
      return url + (url.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(stageToken);
    }
    return url;
  }

  function renderCamera() {
    const wrap = el('div', 'camera-stage');
    const hud = el('div', 'camera-hud');
    cameraHudDot = el('span', 'camera-dot');
    cameraHudText = el('span', '', '正在拉起摄像头画面…');
    hud.append(cameraHudDot, cameraHudText);

    const img = el('img', 'camera-feed waiting');
    img.alt = 'StackChan 实时摄像头画面';
    cameraFrameLoaded = false;
    cameraNeedsReconnect = false;
    img.addEventListener('load', () => {
      if (activeCameraImg !== img) return;
      cameraFrameLoaded = true;
      cameraNeedsReconnect = false;
      img.classList.remove('waiting');
      updateCameraHud();
    });
    img.addEventListener('error', () => {
      if (activeCameraImg !== img || currentState.kind !== 'camera') return;
      cameraNeedsReconnect = true;
      updateCameraHud();
      if (!cameraRetryTimer) {
        cameraRetryTimer = window.setTimeout(() => {
          cameraRetryTimer = null;
          if (currentState.kind === 'camera' && activeCameraImg === img) {
            refreshLanStageCookie().finally(() => {
              if (currentState.kind === 'camera' && activeCameraImg === img) {
                cameraNeedsReconnect = false;
                img.src = resolveMediaSrc('/stage/camera.mjpeg?t=' + Date.now());
              }
            });
          }
        }, 2000);
      }
    });
    img.src = resolveMediaSrc('/stage/camera.mjpeg?t=' + Date.now());
    activeCameraImg = img;

    const empty = el('div', 'camera-empty');
    empty.append(
      el('div', '', '等待小机器人推送实时画面…'),
      el('div', '', '若小机器人尚未 OTA 升级到带推流补丁固件，可先点击右下角「单张抓拍」'),
    );
    cameraEmptyEl = empty;

    const controls = el('div', 'camera-controls');
    const snapBtn = el('button', 'camera-ctrl-btn', '单张抓拍');
    snapBtn.type = 'button';
    snapBtn.addEventListener('click', () => sendCameraControl({ action: 'snapshot' }));
    const stopBtn = el('button', 'camera-ctrl-btn danger', '停止监控');
    stopBtn.type = 'button';
    stopBtn.addEventListener('click', () => {
      teardownCameraFeed();
      sendCameraControl({ enabled: false });
    });
    controls.append(snapBtn, stopBtn);

    wrap.append(img, empty, hud, controls);
    stageMain.appendChild(wrap);
    updateCameraHud();
  }

  function renderVideo() {
    const wrap = el('div', 'media-stage');
    if (currentState.title) wrap.appendChild(el('div', 'media-title', currentState.title));
    const video = el('video', 'media-element');
    video.src = resolveMediaSrc(currentState.url);
    video.controls = true;
    video.playsInline = true;
    video.autoplay = Boolean(currentState.autoplay);
    video.muted = !mediaUnlocked || Boolean(currentState.muted);
    activeVideo = video;
    wrap.appendChild(video);
    stageMain.appendChild(wrap);
    if (currentState.autoplay && !currentState.paused) video.play()?.catch?.(() => {});
  }

  function renderImage() {
    const wrap = el('div', 'media-stage');
    if (currentState.title) wrap.appendChild(el('div', 'media-title', currentState.title));
    const img = el('img', 'media-element');
    img.src = resolveMediaSrc(currentState.url);
    img.alt = currentState.title || 'Stage image';
    wrap.appendChild(img);
    stageMain.appendChild(wrap);
  }

  function renderMarkdown() {
    const wrap = el('div', 'markdown-stage');
    if (currentState.title) wrap.appendChild(el('h2', 'markdown-title', currentState.title));
    wrap.appendChild(el('div', 'markdown-body', currentState.text || ''));
    stageMain.appendChild(wrap);
  }

  function buildHumanActionBar(ww) {
    const allowed = ww.allowedActions;
    if (!ww.isHumanTurn || !allowed || !allowed.action) return null;
    const bar = el('div', 'human-action-bar');
    bar.appendChild(el('span', 'action-label', '轮到你行动 (' + allowed.action + ')：'));
    const targets = Array.isArray(allowed.validTargets) ? allowed.validTargets : [];
    const addBtn = (label, text) => {
      const btn = el('button', 'action-btn', label);
      btn.type = 'button';
      btn.addEventListener('click', () => sendHumanAction(text));
      bar.appendChild(btn);
    };
    if (allowed.action === 'witch_action') {
      if (allowed.canSave) addBtn('使用解药', '救人');
      if (allowed.canPoison) targets.forEach((t) => addBtn('毒 ' + t.seatNumber + '号', '毒' + t.seatNumber + '号'));
      addBtn('跳过', '跳过');
    } else if (['vote', 'wolf_kill', 'seer_check', 'hunter_shoot'].includes(allowed.action)) {
      targets.forEach((t) => addBtn(t.seatNumber + '号', t.seatNumber + '号'));
      if (allowed.action === 'hunter_shoot') addBtn('不开枪', '不开枪');
    } else if (allowed.canSkip) {
      addBtn('跳过发言', '跳过');
    }
    return bar;
  }

  function getWerewolfOfflineNotice() {
    const ww = currentState.werewolf;
    return ww?.isHumanTurn && ww.phase !== 'finished' && (ww.offlineNotice || currentState.hardware?.connected !== true)
      ? (ww.offlineNotice || '小机器人当前已离线，正等待重连后继续轮到你的行动（也可直接点击下方按钮操作）')
      : '';
  }

  function renderWerewolf() {
    const ww = currentState.werewolf;
    if (!ww) return renderIdle();
    const wrap = el('div', 'werewolf-stage');
    const header = el('div', 'werewolf-header');
    header.append(
      el('div', 'werewolf-title', '狼人杀 · 第 ' + (ww.round || 1) + ' 轮'),
      el('div', 'werewolf-meta', '阶段：' + (ww.phase || '-') + (ww.paused ? '（已暂停）' : '')),
    );
    wrap.appendChild(header);

    const grid = el('div', 'seat-grid');
    (Array.isArray(ww.seats) ? ww.seats : []).forEach((seat) => {
      const cls = ['seat-card'];
      if (!seat.alive) cls.push('dead');
      if (ww.speakingSeatNumber && Number(seat.seatNumber) === Number(ww.speakingSeatNumber)) cls.push('speaking');
      const card = el('div', cls.join(' '));
      const top = el('div', 'seat-top');
      top.append(
        el('span', 'seat-num', seat.seatNumber + '号' + (seat.isMe ? ' (我)' : '')),
        el('span', 'seat-status', seat.alive ? '存活' : '出局'),
      );
      card.append(top, el('div', 'seat-label', seat.label || (seat.seatNumber + '号玩家')));
      if (seat.role) card.appendChild(el('div', 'seat-role', '身份：' + seat.role));
      grid.appendChild(card);
    });
    wrap.appendChild(grid);

    const offlineNotice = getWerewolfOfflineNotice();
    if (offlineNotice) wrap.appendChild(el('div', 'werewolf-offline-banner', offlineNotice));

    const actionBar = buildHumanActionBar(ww);
    if (actionBar) wrap.appendChild(actionBar);
    const entries = Array.isArray(ww.publicEntries) ? ww.publicEntries : [];
    if (entries.length > 0) {
      const feed = el('div', 'public-feed');
      entries.forEach((entry) => feed.appendChild(el('div', '', entry.text || '')));
      wrap.appendChild(feed);
    }
    stageMain.appendChild(wrap);
  }
${renderStageHomeworkJs()}
${renderStageMusicJs()}
  function renderMain() {
    teardownCameraFeed();
    activeVideo = null;
    clockEl = null;
    dateEl = null;
    hwTimerEl = null;
    musicProgressEl = null;
    musicElapsedEl = null;
    musicDurationEl = null;
    clearChildren(stageMain);
    renderTopbar();
    const views = {
      subtitle: renderSubtitleFocus, video: renderVideo, image: renderImage,
      markdown: renderMarkdown, werewolf: renderWerewolf, camera: renderCamera, homework: renderHomework, music: renderMusic,
    };
    (views[currentState.kind] || renderIdle)();
    renderSubtitleBar();
  }

  function applyControl(action) {
    if (!activeVideo) return;
    if (action === 'pause') activeVideo.pause();
    else if (action === 'resume') activeVideo.play()?.catch?.(() => {});
    else if (action === 'mute') activeVideo.muted = true;
    else if (action === 'unmute') activeVideo.muted = false;
  }

  function handleMessage(raw) {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'stage.state' && msg.state) {
      const sameCamera = currentState.kind === 'camera' && msg.state.kind === 'camera' && activeCameraImg && !cameraNeedsReconnect;
      currentState = msg.state;
      renderConnStatus();
      if (sameCamera) { renderTopbar(); updateCameraHud(); renderSubtitleBar(); }
      else renderMain();
    } else if (msg.type === 'stage.vision_watch') {
      currentState.visionWatch = msg.visionWatch;
      renderVisionWatch();
    } else if (msg.type === 'stage.hardware') {
      const offlineNotice = getWerewolfOfflineNotice();
      if (msg.state) currentState = msg.state;
      else if (msg.hardware) currentState.hardware = msg.hardware;
      renderConnStatus();
      updateCameraHud();
      if (currentState.kind === 'werewolf' && offlineNotice !== getWerewolfOfflineNotice()) renderMain();
    } else if (msg.type === 'stage.camera') {
      if (msg.state) currentState = msg.state;
      else if (msg.camera) currentState.camera = msg.camera;
      updateCameraHud();
    } else if (msg.type === 'stage.subtitle') {
      const prevKind = currentState.kind;
      if (msg.state) currentState = msg.state;
      else if (msg.subtitle) currentState.subtitle = msg.subtitle;
      if (currentState.kind === 'subtitle' || prevKind !== currentState.kind) renderMain();
      else { renderTopbar(); renderSubtitleBar(); }
    } else if (msg.type === 'stage.werewolf') {
      if (msg.state) currentState = msg.state;
      else if (msg.werewolf) currentState.werewolf = msg.werewolf;
      renderMain();
    } else if (msg.type === 'stage.homework') {
      if (msg.state) currentState = msg.state;
      else if (msg.homework) { currentState.homework = msg.homework; currentState.kind = 'homework'; }
      else { currentState.homework = null; if (currentState.kind === 'homework') currentState.kind = 'idle'; }
      renderMain();
    } else if (msg.type === 'stage.music') {
      if (msg.state) currentState = msg.state;
      else if (msg.music) { currentState.music = msg.music; currentState.kind = 'music'; }
      else { currentState.music = null; if (currentState.kind === 'music') currentState.kind = 'idle'; }
      renderMain();
    } else if (msg.type === 'stage.control') {
      if (msg.state) currentState = msg.state;
      applyControl(msg.action);
      renderTopbar();
    }
  }

  function refreshLanStageCookie() {
    if (stageToken || typeof fetch !== 'function') return Promise.resolve();
    return fetch('/stage', { credentials: 'same-origin', cache: 'no-store' }).catch(() => {});
  }

  let connecting = false;
  function connect() {
    if (connecting) return;
    connecting = true;
    const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = wsProto + '//' + window.location.host + '/stage/ws' + (stageToken ? '?token=' + encodeURIComponent(stageToken) : '');
    wsConnected = false;
    renderConnStatus();
    const prep = (!stageToken && (everOpened || connectFailed)) ? refreshLanStageCookie() : Promise.resolve();
    prep.finally(() => {
      connecting = false;
      ws = new WebSocket(wsUrl);
      ws.addEventListener('open', () => { wsConnected = true; everOpened = true; connectFailed = false; reconnectDelay = 1000; renderConnStatus(); });
      ws.addEventListener('message', (ev) => { if (typeof ev.data === 'string') handleMessage(ev.data); });
      ws.addEventListener('close', () => {
        wsConnected = false;
        currentState.hardware = {};
        if (!everOpened) connectFailed = true;
        if (currentState.kind === 'camera') {
          cameraNeedsReconnect = true;
          updateCameraHud();
        }
        renderConnStatus();
        const delay = reconnectDelay;
        reconnectDelay = Math.min(reconnectDelay * 2, 15000);
        window.setTimeout(connect, delay);
      });
      ws.addEventListener('error', () => { if (ws && ws.readyState === WebSocket.OPEN) ws.close(); });
    });
  }

  unlockBtn.addEventListener('click', () => {
    mediaUnlocked = true;
    unlockOverlay.classList.add('hidden');
    if (activeVideo) {
      activeVideo.muted = Boolean(currentState.muted);
      if (!currentState.paused) activeVideo.play()?.catch?.(() => {});
    }
  });

  if (cameraBtn) {
    cameraBtn.addEventListener('click', () => {
      if (currentState.kind === 'camera') {
        teardownCameraFeed();
        sendCameraControl({ enabled: false });
      } else {
        sendCameraControl({ enabled: true });
      }
    });
  }
  watchStop.addEventListener('click', () => {
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'stage.vision_watch_stop' }));
  });

  window.addEventListener('pagehide', teardownCameraFeed);
  window.setInterval(updateClock, 1000);
  window.setInterval(() => { void refreshLanStageCookie(); }, 6 * 60 * 60 * 1000);
  renderMain();
  connect();
})();
`;
}

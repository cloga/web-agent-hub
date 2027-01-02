export function roverHtml(token, hubUrl) {
  const hub = URL.canParse(hubUrl) ? new URL(hubUrl) : null;
  const back = hub && ['https:', 'http:'].includes(hub.protocol) && !hub.username && !hub.password
    ? `<a href="${hub.origin}" rel="noreferrer">返回 Hub 云端控制</a>` : '';
  return `<!doctype html>
<html lang="zh-CN"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="rover-token" content="${token}">
<title>小车 · 局域网直连</title>
<link rel="stylesheet" href="/rover/styles.css">
<script src="/rover/app.js" defer></script>
</head><body><main>
  <header><h1>小车控制</h1><span id="link" role="status">正在连接…</span></header>
  <aside hidden id="fallback" role="alert">直连已断开，请确认小车已停。可返回云端控制，指令不会自动重发。</aside>
  <section aria-label="实时数据">
    <div id="telemetry">电量 —　航向 —　状态未知</div>
    <strong id="rtt">总往返 — / 底盘 —</strong>
    <small id="cloud" hidden></small>
  </section>
  <fieldset disabled>
    <div class="row" id="gear" aria-label="速度">
      <button aria-pressed="true">慢</button><button aria-pressed="false">常</button><button aria-pressed="false">快</button>
    </div>
    <div class="pad">
      <button data-dir="w" aria-label="前进">↑</button>
      <button data-dir="a" aria-label="左转">←</button>
      <button id="light" aria-pressed="false">车灯</button>
      <button data-dir="d" aria-label="右转">→</button>
      <button data-dir="s" aria-label="后退">↓</button>
    </div>
    <button id="stop">紧急停车</button>
    <div class="row"><button id="step" aria-pressed="false">点动</button><small id="hint">按住行驶，松开即停</small></div>
  </fieldset>
  <div role="status" id="status">WASD / 方向键驾驶 · 空格急停</div>
  <footer>${back}</footer>
</main></body></html>`;
}

export const roverCss = `
* { box-sizing:border-box }
body { margin:0; background:#101419; color:#f4f6f8; font:16px/1.45 system-ui,sans-serif }
main { margin:auto; width:min(100%,460px); padding:clamp(14px,4vw,24px) 16px max(env(safe-area-inset-bottom),20px) }
header,.row { display:flex; gap:8px; align-items:center; justify-content:space-between; flex-wrap:wrap }
h1 { margin:0; font-size:21px }
#link,small,#status { font-size:14px; color:#bac5d2 }
#link.online { color:#72e5b9 }
section,aside { margin:14px 0; border-radius:16px; padding:12px 16px; background:#202831; font-variant-numeric:tabular-nums }
aside { color:#ffcebb }
strong { display:block; margin-top:4px }
fieldset { margin:0; border:none; padding:0; min-width:0 }
button { background:#27313d; color:inherit; font:inherit; border:0; border-radius:14px; min-height:42px;
  touch-action:none; user-select:none; -webkit-touch-callout:none; cursor:pointer }
button:disabled { opacity:.48 }
button:enabled:active,button[aria-pressed=true] { background:#c7e6ff; color:#0d202e }
.row button { flex:1 }
.pad { display:grid; grid-template-columns:repeat(3,1fr); grid-auto-rows:clamp(52px,10vh,90px);
  gap:8px; margin:14px auto; max-width:310px }
[data-dir] { font-size:30px; font-weight:600 }
[data-dir=w],[data-dir=s] { grid-column:2 }
[data-dir=a] { grid-column:1 }
#stop { display:block; width:100%; background:#c52234; color:white; font-weight:700; font-size:20px; min-height:58px; margin-bottom:14px }
#step { max-width:104px }
#status,footer { text-align:center; margin:12px 0 }
a { color:#b6ddff; padding:8px; display:inline-block }
`;

function runConsole() {
  const $ = selector => document.querySelector(selector);
  const controls = $('fieldset');
  const status = $('#status');
  const token = $('meta[name=rover-token]');
  const cloud = new URLSearchParams(location.hash.slice(1)).get('cloudMs');
  if (cloud && /^\d{1,6}$/.test(cloud)) {
    $('#cloud').hidden = false;
    $('#cloud').textContent = `上次云端总往返 ${cloud} ms`;
  }
  const socket = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/rover/ws`);
  const gears = [[0.14, 0.7], [0.20, 1], [0.25, 1.2]];
  let gear = 0, step = false, ready = false, seq = 0, held = null;
  let pulse, stepStop, ping, lightSeq, lastAck = 0;
  let silence = setTimeout(disconnect, 4000);

  function send(type, fields = {}) {
    if (!ready || socket.readyState !== WebSocket.OPEN) return;
    socket.send(JSON.stringify({ type, ...fields, seq: ++seq, clientTs: performance.now() }));
    return seq;
  }
  function halt(force = false) {
    const active = held !== null;
    held = null;
    clearInterval(pulse);
    clearTimeout(stepStop);
    if (active || force) send('stop');
  }
  function disconnect() {
    halt();
    ready = false;
    controls.disabled = true;
    clearInterval(ping);
    clearTimeout(silence);
    $('#link').className = '';
    $('#link').textContent = '直连不可用';
    $('#fallback').hidden = false;
    $('#telemetry').textContent = '电量 —　航向 —　状态未知';
    socket.close();
  }
  function start(direction, source) {
    if (!ready || held !== null || document.hidden) return;
    held = source;
    const drive = () => {
      if (document.hidden || socket.bufferedAmount) return halt();
      const [speed, turn] = gears[gear];
      send('drive', {
        velocity: direction === 'w' ? speed : direction === 's' ? -speed : 0,
        angularVelocity: direction === 'a' ? turn : direction === 'd' ? -turn : 0,
        durationMs: step ? 180 : 350, watchdogTimeoutMs: 400, stream: !step,
      });
    };
    drive();
    if (held === null) return;
    if (step) stepStop = setTimeout(halt, 180);
    else pulse = setInterval(drive, 120);
  }

  socket.onopen = () => {
    socket.send(JSON.stringify({ type: 'auth', token: token.content }));
    token.remove();
  };
  socket.onclose = socket.onerror = disconnect;
  socket.onmessage = event => {
    const msg = JSON.parse(event.data);
    clearTimeout(silence);
    silence = setTimeout(disconnect, 3000);
    if (msg.type === 'ready') {
      ready = true;
      controls.disabled = false;
      $('#link').textContent = '局域网直连 WebSocket';
      $('#link').className = 'online';
      send('ping');
      ping = setInterval(() => send('ping'), 1000);
      return;
    }
    if (msg.type === 'ack') {
      if (msg.seq < lastAck && msg.seq !== lightSeq) return;
      lastAck = Math.max(lastAck, msg.seq);
      const total = Math.round(performance.now() - msg.clientTs);
      const chassis = Number.isInteger(msg.chassisRttMs) ? `${msg.chassisRttMs} ms` : '—';
      $('#rtt').textContent = `总往返 ${total} ms / 底盘 ${chassis}`;
      if (!msg.ok) {
        halt();
        status.textContent = `指令未确认：${msg.errorCode}，请检查小车`;
        return;
      }
      if (msg.seq === lightSeq) {
        $('#light').ariaPressed = String($('#light').ariaPressed !== 'true');
        status.textContent = '车灯指令已下发';
      }
    } else if (!lastAck && msg.type === 'pong') {
      $('#rtt').textContent = `链路往返 ${Math.round(performance.now() - msg.clientTs)} ms / 底盘 —`;
    }
    const battery = Number.isFinite(msg.batteryPct) ? `${msg.batteryPct}%` : '—';
    const yaw = Number.isFinite(msg.yawDeg) ? `${msg.yawDeg}°` : '—';
    const motion = msg.moving == null ? '状态未知' : msg.moving ? '行驶中' : '已停车';
    $('#telemetry').textContent = `电量 ${battery}　航向 ${yaw}　${motion}`;
    if (msg.reachable === false) {
      halt();
      status.textContent = '底盘失联，请检查小车';
    }
  };
  const buttons = document.querySelectorAll('#gear button');
  buttons.forEach((button, index) => {
    button.onclick = () => {
      gear = index;
      buttons.forEach(b => { b.ariaPressed = String(b === button); });
    };
  });
  $('#step').onclick = () => {
    halt();
    step = !step;
    $('#step').ariaPressed = String(step);
    $('#hint').textContent = step ? '点按行驶 180 ms' : '按住行驶，松开即停';
  };
  $('#light').onclick = () => { lightSeq = send('set_led', { brightness: $('#light').ariaPressed === 'true' ? 0 : 255 }); };
  $('#stop').onpointerdown = () => halt(true);
  $('#stop').onclick = e => { if (!e.detail) halt(true); };
  for (const button of document.querySelectorAll('[data-dir]')) {
    button.onpointerdown = e => {
      if (e.button !== 0 || held !== null) return;
      button.setPointerCapture(e.pointerId);
      start(button.dataset.dir, e.pointerId);
    };
    button.onpointerup = e => { if (held === e.pointerId && !step) halt(); };
    button.onpointercancel = e => { if (held === e.pointerId) halt(); };
    button.onlostpointercapture = button.onpointerup;
    button.oncontextmenu = e => e.preventDefault();
  }
  const keys = { w: 'w', a: 'a', s: 's', d: 'd', arrowup: 'w', arrowleft: 'a', arrowdown: 's', arrowright: 'd' };
  window.onkeydown = e => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const key = e.key.toLowerCase();
    if (key !== ' ' && !Object.hasOwn(keys, key)) return;
    e.preventDefault();
    if (e.repeat) return;
    if (key === ' ') halt(true);
    else start(keys[key], key);
  };
  window.onkeyup = e => { if (held === e.key.toLowerCase() && !step) halt(); };
  window.onblur = window.onpagehide = () => halt();
  document.onvisibilitychange = () => { if (document.hidden) halt(); };
}

export const roverJs = `(${runConsole.toString()})();`;

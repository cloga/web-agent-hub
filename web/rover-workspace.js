(function () {
  'use strict';

  const SPEED_PRESETS = [
    { id: 'slow', label: '慢速 0.15', velocity: 0.15, angular: 0.45 },
    { id: 'normal', label: '常规 0.25', velocity: 0.25, angular: 0.7 },
    { id: 'fast', label: '快速 0.40', velocity: 0.4, angular: 1.0 },
  ];
  const DURATION_PRESETS = [{ ms: 500, label: '0.5s' }, { ms: 1000, label: '1.0s' }, { ms: 2000, label: '2.0s' }];
  const LED_PRESETS = [{ brightness: 0, label: '关' }, { brightness: 85, label: '弱' }, { brightness: 170, label: '中' }, { brightness: 255, label: '强' }];
  const CONTROL_MODES = [{ id: 'tap', label: '点按定距' }, { id: 'hold', label: '按住直行' }];
  const COMPASS_SECTORS = ['北', '东北', '东', '东南', '南', '西南', '西', '西北'];
  const DIRECTION_LABELS = { forward: '前进', backward: '后退', left: '左转', right: '右转' };
  const KEY_TO_DIRECTION = { w: 'forward', arrowup: 'forward', s: 'backward', arrowdown: 'backward', a: 'left', arrowleft: 'left', d: 'right', arrowright: 'right' };
  const DEFAULT_WATCHDOG_MS = 500;
  const DEFAULT_MIN_BATTERY_PCT = 15;
  const HOLD_DRIVE_DURATION_MS = 1200;
  const HOLD_RENEW_INTERVAL_MS = 700;
  const LIVE_TELEMETRY_POLL_MS = 3000;
  const RECEIPT_POLL_INTERVAL_MS = 400;
  const RECEIPT_TIMEOUT_MS = 6000;
  const OLED_MAX_LEN = 24;

  const uiPrefs = new Map();
  const activeControllers = new Map();

  function getPrefs(deviceId) {
    if (!uiPrefs.has(deviceId)) uiPrefs.set(deviceId, { speedId: 'normal', durationMs: 1000, controlMode: 'tap', ledBrightness: 0, ledAt: 0, traces: [], oledLine: 0, oledText: '', statusText: '', statusTone: '' });
    return uiPrefs.get(deviceId);
  }

  function createEl(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined && text !== null) el.textContent = String(text);
    return el;
  }

  function describeResult(label, result) {
    const data = result.data || {};
    if (result.ok !== true) return `${result.errorCode ? `[${result.errorCode}] ` : ''}${result.error || '未确认执行成功'}`;
    if (result.action === 'set_led') {
      const channels = Number.isInteger(data.io4) && Number.isInteger(data.io5)
        ? ` IO4=${data.io4} IO5=${data.io5}` : Number.isInteger(data.pwm) ? ` PWM=${data.pwm}` : '';
      return `车灯指令已下发${channels}（需确认车体已接 12V 车灯）`;
    }
    const wheels = Number.isFinite(data.left) && Number.isFinite(data.right) ? ` L=${data.left} R=${data.right}` : '';
    const duration = Number.isFinite(data.durationMs) ? `（${data.durationMs}ms）` : '';
    return `执行成功：${label}${wheels}${duration}`;
  }

  function mergeRecent(prefs, traces) {
    const labels = { drive: '行驶', stop: '急停', dock: '停车', set_led: '车灯', get_diagnostics: '遥测' };
    for (const trace of traces) {
      const existing = prefs.traces.find(t => t.commandId === trace.commandId);
      if (existing?.local && (!existing.finished || !['completed', 'expired'].includes(trace.status))) continue;
      const at = Date.parse(trace.createdAt);
      if (trace.action === 'set_led' && trace.status === 'completed' && trace.ok === true
        && Number.isInteger(trace.data?.pwm) && at >= prefs.ledAt && !prefs.ledPending) {
        prefs.ledBrightness = trace.data.pwm;
        prefs.ledAt = at;
      }
      const label = existing?.label || labels[trace.action] || trace.action;
      const text = trace.status === 'completed' ? describeResult(label, trace)
        : trace.status === 'expired' ? '指令已过期' : trace.status === 'pending' ? '排队中' : '执行中';
      const item = { label, commandId: trace.commandId, text, at, failed: trace.ok === false || trace.status === 'expired' };
      if (existing) Object.assign(existing, item);
      else prefs.traces.push(item);
    }
    prefs.traces.sort((a, b) => b.at - a.at);
    prefs.traces.splice(5);
  }

  function buildChipRow({ label, items, activeValue, dataKey, onSelect }) {
    const row = createEl('div', 'rover-ws-row');
    row.appendChild(createEl('span', 'rover-ws-metric-label', label));
    const seg = createEl('div', 'rover-ws-seg');
    const chips = [];
    for (const item of items) {
      const valStr = String(item.value);
      const chip = createEl('button', `rover-ws-chip${valStr === String(activeValue) ? ' rover-ws-chip-active' : ''}`, item.label);
      chip.type = 'button';
      chip.dataset[dataKey] = valStr;
      chip.addEventListener('click', () => {
        for (const c of chips) c.classList.toggle('rover-ws-chip-active', c.dataset[dataKey] === valStr);
        onSelect(item);
      });
      chips.push(chip);
      seg.appendChild(chip);
    }
    row.appendChild(seg);
    return { row, chips };
  }

  function createPadSvg(kind) {
    if (typeof document.createElementNS !== 'function') return null;
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    for (const [k, v] of [['class', 'rover-ws-pad-icon'], ['viewBox', '0 0 20 20'], ['fill', 'none'], ['aria-hidden', 'true']]) svg.setAttribute(k, v);
    const paths = {
      forward: 'M10 15V5M5.5 9.5L10 5l4.5 4.5',
      backward: 'M10 5v10M5.5 10.5L10 15l4.5-4.5',
      left: 'M15 10H5M9.5 5.5L5 10l4.5 4.5',
      right: 'M5 10h10M10.5 5.5L15 10l-4.5 4.5',
      stop: 'M7 3h6l4 4v6l-4 4H7l-4-4V7l4-4z',
    };
    const pathEl = document.createElementNS(ns, 'path');
    for (const [k, v] of [['d', paths[kind] || paths.stop], ['stroke', 'currentColor'], ['stroke-width', '1.8'], ['stroke-linecap', 'round'], ['stroke-linejoin', 'round']]) pathEl.setAttribute(k, v);
    svg.appendChild(pathEl);
    return svg;
  }

  function buildDrivePayload(direction, prefs, durationOverrideMs = null) {
    const preset = SPEED_PRESETS.find((p) => p.id === prefs.speedId) || SPEED_PRESETS[1];
    const rawDur = durationOverrideMs !== null && durationOverrideMs !== undefined ? durationOverrideMs : prefs.durationMs;
    const durationMs = Math.max(50, Math.min(5000, Number(rawDur) || 1000));
    let velocity = 0;
    let angularVelocity = 0;
    if (direction === 'forward') velocity = preset.velocity;
    else if (direction === 'backward') velocity = -preset.velocity;
    else if (direction === 'left') angularVelocity = preset.angular;
    else if (direction === 'right') angularVelocity = -preset.angular;
    return {
      velocity,
      angularVelocity,
      durationMs,
      watchdogTimeoutMs: DEFAULT_WATCHDOG_MS,
      minBatteryPct: DEFAULT_MIN_BATTERY_PCT,
    };
  }

  function parseOptNum(v) {
    if (v === null || v === undefined || v === '') return NaN;
    const n = Number(v);
    return Number.isFinite(n) ? n : NaN;
  }

  function classifyTilt(imu) {
    if (!imu || typeof imu !== 'object') return { label: '无姿态', tone: 'muted', maxDeg: null };
    const roll = parseOptNum(imu.roll);
    const pitch = parseOptNum(imu.pitch);
    if (!Number.isFinite(roll) && !Number.isFinite(pitch)) return { label: '无姿态', tone: 'muted', maxDeg: null };
    const maxDeg = Math.round(Math.max(Number.isFinite(roll) ? Math.abs(roll) : 0, Number.isFinite(pitch) ? Math.abs(pitch) : 0) * 10) / 10;
    if (maxDeg >= 30) return { label: `高倾角 ${maxDeg}°`, tone: 'danger', maxDeg };
    if (maxDeg >= 15) return { label: `坡度 ${maxDeg}°`, tone: 'warn', maxDeg };
    return { label: `平稳 ${maxDeg}°`, tone: 'ok', maxDeg };
  }

  function formatCompassHeading(yaw) {
    const num = parseOptNum(yaw);
    if (!Number.isFinite(num)) return '--';
    const norm = ((num % 360) + 360) % 360;
    const idx = Math.round(norm / 45) % 8;
    return `${COMPASS_SECTORS[idx]} ${Math.round(num)}°`;
  }

  function formatUptime(seconds) {
    const s = Math.floor(Number(seconds));
    if (!Number.isFinite(s) || s <= 0) return '';
    if (s < 60) return `运行 ${s}s`;
    const mins = Math.floor(s / 60);
    if (mins < 60) return `运行 ${mins}m`;
    const hrs = Math.floor(mins / 60);
    const remM = mins % 60;
    return remM > 0 ? `运行 ${hrs}h ${remM}m` : `运行 ${hrs}h`;
  }

  function extractRoverTelemetry(device) {
    const online = Boolean(device?.online);
    const reachable = device?.hardwareReachable !== false;
    const hw = (device?.diagnostics?.hardwareHealth && typeof device.diagnostics.hardwareHealth === 'object')
      ? device.diagnostics.hardwareHealth
      : {};
    const batteryPct = typeof hw.batteryLevel === 'number'
      ? hw.batteryLevel
      : (typeof hw.battery?.level === 'number' ? hw.battery.level : null);
    const voltage = typeof hw.packVoltageV === 'number'
      ? hw.packVoltageV
      : (typeof hw.battery?.voltageMv === 'number' ? Math.round((hw.battery.voltageMv / 1000) * 100) / 100 : null);
    const tempC = typeof hw.tempC === 'number' ? hw.tempC : null;
    const imu = (hw.imu && typeof hw.imu === 'object') ? hw.imu : null;
    const uptimeS = typeof hw.uptimeS === 'number' && hw.uptimeS > 0 ? hw.uptimeS : null;
    const roverHost = Array.isArray(device?.connectedHardware) && device.connectedHardware[0]?.id
      ? String(device.connectedHardware[0].id)
      : '';
    const presenceLabels = window.DeviceWorkspaceUi?.getPresenceLabels?.(device, false);
    const presence = presenceLabels?.presence || (!online || !reachable ? 'offline' : 'online');
    const badgeText = presenceLabels?.badge || (presence === 'online' ? '在线' : '离线');
    const healthLabel = String(device?.diagnostics?.availability?.primaryAttribution?.label || '').trim();
    const stateText = !online ? '网关离线' : (!reachable ? '底盘失联' : (hw.moving ? '行驶中' : '待机'));
    const canDrive = online && reachable;
    return {
      online,
      reachable,
      canDrive,
      presence,
      badgeText,
      batteryPct,
      voltage,
      tempC,
      imu,
      moving: Boolean(hw.moving),
      uptimeS,
      roverHost,
      healthLabel,
      stateText,
      tilt: classifyTilt(imu),
      heading: imu && imu.yaw !== null && imu.yaw !== undefined ? formatCompassHeading(imu.yaw) : '--',
    };
  }

  function isEditableTarget(target) {
    if (!target || typeof target !== 'object') return false;
    const tag = String(target.tagName || '').toUpperCase();
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable === true;
  }

  function delayMs(ms, signal) {
    return new Promise((resolve) => {
      if (signal?.aborted) { resolve(); return; }
      const timer = setTimeout(() => {
        signal?.removeEventListener?.('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      signal?.addEventListener?.('abort', onAbort, { once: true });
    });
  }

  function stopDevice(deviceId, opts = {}) {
    const id = String(deviceId || '').trim();
    if (!id) return;
    const ctrl = activeControllers.get(id);
    if (ctrl) {
      ctrl.dispose();
      activeControllers.delete(id);
    }
    if (opts?.dispose) uiPrefs.delete(id);
  }

  function stopAll() {
    for (const [, ctrl] of [...activeControllers.entries()]) {
      ctrl.dispose();
    }
    activeControllers.clear();
  }

  function syncVisibleDevices(visibleIds) {
    const keep = new Set(Array.isArray(visibleIds) ? visibleIds.map((id) => String(id || '').trim()).filter(Boolean) : []);
    for (const [id, ctrl] of [...activeControllers.entries()]) {
      if (!keep.has(id)) {
        activeControllers.delete(id);
        ctrl.dispose();
      }
    }
  }

  function isInteractiveBusy() {
    for (const ctrl of activeControllers.values()) {
      if (ctrl.isBusy?.()) return true;
    }
    return false;
  }

  function updateDevice(nextDevice) {
    const id = String(nextDevice?.deviceId || '').trim();
    if (!id) return false;
    const ctrl = activeControllers.get(id);
    return Boolean(ctrl && ctrl.update?.(nextDevice));
  }

  function renderRoverCard(device, ctx = {}) {
    const deviceId = String(device?.deviceId || '');
    stopDevice(deviceId);

    const prefs = getPrefs(deviceId);
    mergeRecent(prefs, device.commandTraces || []);
    let currentDevice = device;
    let tel = extractRoverTelemetry(currentDevice);
    let disposed = false;
    let holdDirection = '';
    let holdTimer = null;
    let livePollTimer = null;
    let livePollInFlight = false;
    let pollAbort = null;
    let commandSeq = 0;

    const fetchFn = typeof ctx.fetchImpl === 'function'
      ? ctx.fetchImpl
      : (typeof ctx.sendCommand === 'function' ? null : (typeof fetch === 'function' ? fetch.bind(globalThis) : null));
    const receiptPollMs = Number(ctx.receiptPollMs) > 0 ? Number(ctx.receiptPollMs) : RECEIPT_POLL_INTERVAL_MS;
    const receiptTimeoutMs = Number(ctx.receiptTimeoutMs) > 0 ? Number(ctx.receiptTimeoutMs) : RECEIPT_TIMEOUT_MS;
    const livePollMs = ctx.livePollMs === 0 ? 0 : (Number(ctx.livePollMs) > 0 ? Number(ctx.livePollMs) : LIVE_TELEMETRY_POLL_MS);

    const card = createEl('section', 'rover-ws');
    card.dataset.roverWorkspace = deviceId;

    // Header
    const header = createEl('div', 'rover-ws-header');
    const titleGroup = createEl('div', 'rover-ws-title-group');
    titleGroup.appendChild(createEl('h3', 'rover-ws-title', currentDevice.displayName || deviceId));
    const presenceBadge = createEl('span', `rover-ws-badge is-${tel.presence}`, tel.badgeText);
    presenceBadge.dataset.roverPresenceBadge = '1';
    titleGroup.appendChild(presenceBadge);

    const batPill = createEl('span', 'rover-ws-badge', '');
    batPill.dataset.roverBatteryBadge = '1';
    titleGroup.appendChild(batPill);
    header.appendChild(titleGroup);

    const metaGroup = createEl('div', 'rover-ws-meta-group');
    const hostBadge = createEl('span', 'rover-ws-badge', '');
    hostBadge.dataset.roverHostBadge = '1';
    metaGroup.appendChild(hostBadge);
    const uptimeBadge = createEl('span', 'rover-ws-badge', '');
    uptimeBadge.dataset.roverUptimeBadge = '1';
    metaGroup.appendChild(uptimeBadge);
    header.appendChild(metaGroup);
    card.appendChild(header);

    // Telemetry Dashboard
    const metrics = createEl('div', 'rover-ws-metrics');

    // 1. Battery & Voltage Gauge
    const batCard = createEl('div', 'rover-ws-metric');
    batCard.appendChild(createEl('span', 'rover-ws-metric-label', '电量 / 电压'));
    const batValEl = createEl('span', 'rover-ws-metric-value', '');
    batValEl.dataset.roverMetric = 'battery';
    batCard.appendChild(batValEl);
    const batBar = createEl('progress', 'rover-ws-bat-bar');
    batBar.max = 100;
    batBar.value = 0;
    batBar.dataset.roverBatteryBar = '1';
    batCard.appendChild(batBar);
    metrics.appendChild(batCard);

    // 2. Attitude & Tilt Risk
    const imuCard = createEl('div', 'rover-ws-metric');
    const imuTop = createEl('div', 'rover-ws-metric-top');
    imuTop.appendChild(createEl('span', 'rover-ws-metric-label', '姿态 (R/P/Y)'));
    const tiltPill = createEl('span', 'rover-ws-tilt-pill', '');
    tiltPill.dataset.roverTiltPill = '1';
    imuTop.appendChild(tiltPill);
    imuCard.appendChild(imuTop);
    const imuValEl = createEl('span', 'rover-ws-metric-value', '');
    imuValEl.dataset.roverMetric = 'imu';
    imuCard.appendChild(imuValEl);
    const headingSub = createEl('span', 'rover-ws-metric-sub', '');
    headingSub.dataset.roverHeading = '1';
    imuCard.appendChild(headingSub);
    metrics.appendChild(imuCard);

    // 3. Temperature & Chassis State
    const stateCard = createEl('div', 'rover-ws-metric');
    stateCard.appendChild(createEl('span', 'rover-ws-metric-label', '底盘状态 / 温度'));
    const stateValEl = createEl('span', 'rover-ws-metric-value', '');
    stateValEl.dataset.roverMetric = 'state';
    stateCard.appendChild(stateValEl);
    const tempSub = createEl('span', 'rover-ws-metric-sub', '');
    tempSub.dataset.roverMetric = 'temp';
    stateCard.appendChild(tempSub);
    metrics.appendChild(stateCard);

    card.appendChild(metrics);

    // Status & Receipt Line
    const statusLine = createEl(
      'div',
      `rover-ws-status${prefs.statusTone ? ` is-${prefs.statusTone}` : ''}`,
      prefs.statusText || '安全保护已启用：单次最长 5s，超时自动急停 · 桌面支持 WASD / 方向键 + Space 急停',
    );
    statusLine.dataset.roverStatus = '1';
    statusLine.setAttribute?.('role', 'status');

    function setStatus(text, tone = '') {
      prefs.statusText = text;
      prefs.statusTone = tone;
      statusLine.textContent = text;
      statusLine.classList.toggle('is-ok', tone === 'ok');
      statusLine.classList.toggle('is-error', tone === 'error');
      statusLine.classList.toggle('is-pending', tone === 'pending');
    }

    const dirButtons = new Map();
    let stopBtn = null;
    let diagBtn = null;
    let oledSendBtn = null;
    let oledClearBtn = null;
    const ledButtons = [];

    function syncControlAvailability() {
      const driveDisabled = !tel.canDrive || Boolean(ctx.isBusy);
      for (const [, btn] of dirButtons.entries()) btn.disabled = driveDisabled;
      if (stopBtn) stopBtn.disabled = !tel.online;
      for (const btn of ledButtons) btn.disabled = driveDisabled;
      if (oledSendBtn) oledSendBtn.disabled = driveDisabled;
      if (oledClearBtn) oledClearBtn.disabled = driveDisabled;
      if (diagBtn) diagBtn.disabled = !tel.online;
    }

    function applyTelemetryToDom(nextDevice, updatedLabel = '') {
      currentDevice = nextDevice;
      tel = extractRoverTelemetry(currentDevice);

      presenceBadge.textContent = tel.badgeText;
      presenceBadge.className = `rover-ws-badge is-${tel.presence}`;

      if (tel.batteryPct !== null) {
        const batText = tel.voltage !== null ? `${tel.batteryPct}% · ${tel.voltage.toFixed(2)}V` : `${tel.batteryPct}%`;
        batPill.textContent = batText;
        batPill.className = `rover-ws-badge${tel.batteryPct < DEFAULT_MIN_BATTERY_PCT ? ' rover-ws-badge-low' : ''}`;
        batValEl.textContent = batText;
        batBar.value = Math.max(0, Math.min(100, tel.batteryPct));
        batBar.className = `rover-ws-bat-bar ${tel.batteryPct < DEFAULT_MIN_BATTERY_PCT ? 'is-low' : (tel.batteryPct < 30 ? 'is-warn' : 'is-ok')}`;
      } else {
        batPill.textContent = '电量未上报';
        batPill.className = 'rover-ws-badge';
        batValEl.textContent = '未上报';
        batBar.value = 0;
        batBar.className = 'rover-ws-bat-bar';
      }

      hostBadge.textContent = tel.roverHost || 'Wi-Fi 底盘';
      uptimeBadge.textContent = formatUptime(tel.uptimeS) || tel.healthLabel || '安全守护中';

      tiltPill.textContent = tel.tilt.label;
      tiltPill.className = `rover-ws-tilt-pill is-${tel.tilt.tone}`;
      imuValEl.textContent = tel.imu && tel.imu.yaw !== null && tel.imu.yaw !== undefined
        ? `${tel.imu.roll ?? 0}° / ${tel.imu.pitch ?? 0}° / ${tel.imu.yaw ?? 0}°`
        : '--';
      headingSub.textContent = `航向：${tel.heading}`;

      stateValEl.textContent = tel.stateText;
      const tempPart = tel.tempC !== null ? `${tel.tempC}°C` : '温度 --';
      tempSub.textContent = updatedLabel ? `${tempPart} · ${updatedLabel}` : tempPart;

      syncControlAvailability();
    }

    async function refreshTelemetryInPlace() {
      if (disposed || !fetchFn || livePollInFlight) return false;
      livePollInFlight = true;
      try {
        const res = await fetchFn('/api/devices', { credentials: 'same-origin' });
        if (!res || !res.ok) return false;
        const data = await res.json().catch(() => null);
        const list = Array.isArray(data?.devices) ? data.devices : [];
        const fresh = list.find((d) => d && d.deviceId === deviceId);
        if (fresh && !disposed) {
          applyTelemetryToDom(fresh, '刚更新');
          return true;
        }
        return false;
      } catch {
        return false;
      } finally {
        livePollInFlight = false;
      }
    }

    async function pollCommandReceipt(commandId, pendingLabel, seq, controller) {
      const signal = controller?.signal;
      if (!fetchFn || !commandId) { if (controller && pollAbort === controller) pollAbort = null; return; }
      try {
        const deadline = Date.now() + receiptTimeoutMs;
        while (!disposed && !signal?.aborted && Date.now() < deadline) {
          await delayMs(receiptPollMs, signal);
          if (disposed || signal?.aborted || seq !== commandSeq) return;
          try {
            const res = await fetchFn(
              `/api/devices/${encodeURIComponent(deviceId)}/commands/${encodeURIComponent(commandId)}`,
              { method: 'GET', credentials: 'same-origin', ...(signal ? { signal } : {}) },
            );
            if (!res || !res.ok) continue;
            const data = await res.json().catch(() => null);
            if (data?.status === 'completed') {
              const result = data.result || {};
              if (result.ok === false) {
                const errMsg = result.error || '底盘执行失败';
                setStatus(`✗ ${errMsg}`, 'error');
                ctx.setFeedback?.(errMsg, 'error');
              } else {
                const okText = pendingLabel.replace(/^已发送[:：]?|^正在/, '✓ 已完成：');
                setStatus(okText, 'ok');
              }
              void refreshTelemetryInPlace();
              return;
            }
          } catch {
            if (signal?.aborted) return;
          }
        }
      } finally {
        if (controller && pollAbort === controller) pollAbort = null;
      }
    }

    async function sendAction(action, payload, label, opts = {}) {
      const isStop = action === 'stop';
      if (isStop) stopHoldLoop({ sendStop: false });
      if (pollAbort) { pollAbort.abort(); pollAbort = null; }
      const seq = ++commandSeq;
      setStatus(label, isStop ? 'ok' : 'pending');

      if (!fetchFn) {
        ctx.sendCommand?.(currentDevice, action, payload, label, { bypassBusy: isStop || opts.bypassBusy === true });
        return true;
      }

      const controller = !opts.skipReceipt && typeof AbortController === 'function' ? new AbortController() : null;
      if (controller) pollAbort = controller;
      let handedOff = false;

      try {
        const res = await fetchFn(`/api/devices/${encodeURIComponent(deviceId)}/command`, {
          method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action, payload }),
        });
        if (disposed || seq !== commandSeq) return false;
        const data = await res.json().catch(() => null);
        if (disposed || seq !== commandSeq) return false;
        if (!res.ok) {
          const errText = data?.error || `指令失败 (${res.status})`;
          setStatus(`✗ ${errText}`, 'error');
          ctx.setFeedback?.(errText, 'error');
          return false;
        }
        const cmdId = data?.command?.commandId || '';
        if (cmdId && !opts.skipReceipt) {
          handedOff = true;
          void pollCommandReceipt(cmdId, label, seq, controller);
        } else if (action === 'get_diagnostics') void refreshTelemetryInPlace();
        return true;
      } catch (err) {
        if (disposed || seq !== commandSeq) return false;
        const errText = err?.message ? `发送指令失败：${err.message}` : '网络错误，未能发送指令';
        setStatus(`✗ ${errText}`, 'error');
        ctx.setFeedback?.(errText, 'error');
        return false;
      } finally {
        if (!handedOff && controller && pollAbort === controller) pollAbort = null;
      }
    }

    function stopHoldLoop({ sendStop = true } = {}) {
      const wasHolding = Boolean(holdDirection || holdTimer);
      if (holdTimer) { clearInterval(holdTimer); holdTimer = null; }
      if (holdDirection) {
        dirButtons.get(holdDirection)?.classList?.toggle('is-pressed', false);
        holdDirection = '';
      }
      if (wasHolding && sendStop && tel.online) void sendAction('stop', {}, '已松手急停', { bypassBusy: true });
    }

    function startHoldLoop(direction) {
      if (!tel.canDrive) return;
      if (holdDirection === direction) return;
      stopHoldLoop({ sendStop: false });
      holdDirection = direction;
      const activeBtn = dirButtons.get(direction);
      activeBtn?.classList?.toggle('is-pressed', true);
      const dirName = DIRECTION_LABELS[direction] || direction;
      const sendPulse = () => {
        if (disposed || holdDirection !== direction) return;
        void sendAction(
          'drive',
          buildDrivePayload(direction, prefs, HOLD_DRIVE_DURATION_MS),
          `按住行驶：${dirName}`,
          { skipReceipt: true },
        );
      };
      sendPulse();
      holdTimer = setInterval(sendPulse, HOLD_RENEW_INTERVAL_MS);
    }

    // Driving Controls Deck
    const controls = createEl('div', 'rover-ws-controls');

    // Mode toggle (Tap vs Hold)
    let durChips = [];
    const syncDurationChipsMode = () => {
      const isHold = prefs.controlMode === 'hold';
      for (const chip of durChips) { chip.disabled = isHold; chip.classList.toggle('is-muted', isHold); }
    };
    const { row: modeRow } = buildChipRow({
      label: '操控模式',
      items: CONTROL_MODES.map((m) => ({ value: m.id, label: m.label })),
      activeValue: prefs.controlMode,
      dataKey: 'roverMode',
      onSelect: (item) => {
        stopHoldLoop({ sendStop: true });
        prefs.controlMode = item.value;
        syncDurationChipsMode();
        setStatus(item.value === 'hold' ? '已切换：按住方向键持续行驶，松手自动急停' : '已切换：点按方向键定距行驶');
      },
    });
    controls.appendChild(modeRow);

    // 3x3 D-pad + Lock-Free Emergency Stop
    const dpad = createEl('div', 'rover-ws-dpad');
    const addSpacer = () => dpad.appendChild(createEl('span', 'rover-ws-pad-spacer'));
    const addPadBtn = (label, actionAttr, isStop) => {
      const btn = createEl('button', `rover-ws-pad-btn${isStop ? ' rover-ws-stop-btn' : ''}`);
      btn.type = 'button';
      btn.dataset.roverAction = actionAttr;
      const svg = createPadSvg(actionAttr);
      if (svg) btn.appendChild(svg);
      btn.appendChild(createEl('span', 'rover-ws-pad-label', label));

      if (isStop) {
        stopBtn = btn;
        btn.addEventListener('click', () => { void sendAction('stop', {}, '已发送紧急停止', { bypassBusy: true }); });
      } else {
        dirButtons.set(actionAttr, btn);
        btn.addEventListener('click', () => {
          if (prefs.controlMode !== 'tap') return;
          void sendAction('drive', buildDrivePayload(actionAttr, prefs), `已发送：${label}`);
        });
        btn.addEventListener('pointerdown', (e) => {
          if (prefs.controlMode !== 'hold' || btn.disabled) return;
          e?.preventDefault?.();
          if (typeof btn.setPointerCapture === 'function' && e?.pointerId !== undefined) {
            try { btn.setPointerCapture(e.pointerId); } catch {}
          }
          startHoldLoop(actionAttr);
        });
        const onRelease = () => { if (holdDirection === actionAttr) stopHoldLoop({ sendStop: true }); };
        btn.addEventListener('pointerup', onRelease);
        btn.addEventListener('pointercancel', onRelease);
        btn.addEventListener('lostpointercapture', onRelease);
      }
      dpad.appendChild(btn);
    };

    addSpacer(); addPadBtn('前进', 'forward', false); addSpacer();
    addPadBtn('左转', 'left', false); addPadBtn('急停', 'stop', true); addPadBtn('右转', 'right', false);
    addSpacer(); addPadBtn('后退', 'backward', false); addSpacer();
    controls.appendChild(dpad);

    controls.appendChild(buildChipRow({
      label: '速度挡位',
      items: SPEED_PRESETS.map((p) => ({ value: p.id, label: p.label })),
      activeValue: prefs.speedId,
      dataKey: 'roverSpeed',
      onSelect: (item) => { prefs.speedId = item.value; },
    }).row);

    const durBuilt = buildChipRow({
      label: '单次时长',
      items: DURATION_PRESETS.map((d) => ({ value: d.ms, label: d.label })),
      activeValue: prefs.durationMs,
      dataKey: 'roverDuration',
      onSelect: (item) => { prefs.durationMs = item.value; },
    });
    durChips = durBuilt.chips;
    controls.appendChild(durBuilt.row);
    syncDurationChipsMode();

    const ledBuilt = buildChipRow({
      label: '补光灯亮度',
      items: LED_PRESETS.map((p) => ({ value: p.brightness, label: p.label })),
      activeValue: prefs.ledBrightness,
      dataKey: 'roverLed',
      onSelect: (item) => {
        prefs.ledBrightness = item.value;
        const msg = item.value === 0 ? '已发送：关闭补光灯' : `已发送：补光灯调至「${item.label}」`;
        void sendAction('set_led', { brightness: item.value }, msg);
      },
    });
    ledButtons.push(...ledBuilt.chips);
    controls.appendChild(ledBuilt.row);

    // OLED 4-Line Screen Panel
    const oledRow = createEl('div', 'rover-ws-oled');
    oledRow.appendChild(createEl('span', 'rover-ws-metric-label', '机身 OLED 屏幕'));
    const oledForm = createEl('div', 'rover-ws-oled-controls');
    const lineSelect = createEl('select', 'rover-ws-select');
    lineSelect.dataset.roverOledLine = '1';
    lineSelect.setAttribute?.('aria-label', 'OLED 行号');
    for (let i = 0; i < 4; i += 1) {
      const opt = createEl('option', '', `第 ${i + 1} 行`);
      opt.value = String(i);
      if (prefs.oledLine === i) opt.selected = true;
      lineSelect.appendChild(opt);
    }
    lineSelect.value = String(prefs.oledLine);
    lineSelect.addEventListener('change', () => {
      const v = Number(lineSelect.value);
      prefs.oledLine = Number.isInteger(v) && v >= 0 && v <= 3 ? v : 0;
    });
    oledForm.appendChild(lineSelect);

    const oledInput = createEl('input', 'rover-ws-input');
    oledInput.type = 'text';
    oledInput.maxLength = OLED_MAX_LEN;
    oledInput.value = prefs.oledText;
    oledInput.placeholder = '输入屏幕显示文字 (≤24字)';
    oledInput.dataset.roverOledInput = '1';
    oledInput.setAttribute?.('aria-label', 'OLED 显示文字');
    oledInput.addEventListener('input', () => {
      prefs.oledText = String(oledInput.value || '').slice(0, OLED_MAX_LEN);
    });
    oledInput.addEventListener('keydown', (e) => {
      if (e?.key === 'Enter') {
        e.preventDefault?.();
        submitOled(oledInput.value);
      }
    });
    oledForm.appendChild(oledInput);

    function submitOled(rawText) {
      const clean = String(rawText || '').replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, OLED_MAX_LEN);
      prefs.oledText = clean;
      oledInput.value = clean;
      const lineNum = Number.isInteger(prefs.oledLine) && prefs.oledLine >= 0 && prefs.oledLine <= 3 ? prefs.oledLine : 0;
      const label = clean ? `已发送：OLED 第 ${lineNum + 1} 行显示「${clean}」` : `已发送：清空 OLED 第 ${lineNum + 1} 行`;
      void sendAction('set_oled', { lineNum, text: clean }, label);
    }

    oledSendBtn = createEl('button', 'rover-ws-chip rover-ws-chip-primary', '显示');
    oledSendBtn.type = 'button';
    oledSendBtn.dataset.roverAction = 'set-oled';
    oledSendBtn.addEventListener('click', () => submitOled(oledInput.value));
    oledForm.appendChild(oledSendBtn);

    oledClearBtn = createEl('button', 'rover-ws-chip', '清空');
    oledClearBtn.type = 'button';
    oledClearBtn.dataset.roverAction = 'clear-oled';
    oledClearBtn.addEventListener('click', () => submitOled(''));
    oledForm.appendChild(oledClearBtn);

    oledRow.appendChild(oledForm);
    controls.appendChild(oledRow);

    controls.appendChild(statusLine);
    const history = createEl('ol', 'rover-ws-history');
    controls.appendChild(history);
    prefs.update = () => {
      for (const btn of ledButtons) btn.classList.toggle('rover-ws-chip-active', Number(btn.dataset.roverLed) === prefs.ledBrightness);
      history.replaceChildren(...prefs.traces.map(t => {
        const row = createEl('li', 'rover-ws-trace', `${t.commandId || '—'} · ${t.label} · ${t.text}`);
        row.classList.toggle('rover-ws-error', Boolean(t.failed));
        return row;
      }));
    };
    prefs.update();
    card.appendChild(controls);

    // Footer
    const footer = createEl('div', 'rover-ws-footer');
    diagBtn = createEl('button', 'rover-ws-chip', '刷新底盘遥测');
    diagBtn.type = 'button';
    diagBtn.dataset.roverAction = 'refresh-telemetry';
    diagBtn.addEventListener('click', () => {
      void sendAction('get_diagnostics', {}, '正在刷新底盘遥测…');
      if (!fetchFn && typeof ctx.onRefresh === 'function') ctx.onRefresh();
    });
    footer.appendChild(diagBtn);
    if (typeof ctx.makeDeleteBtn === 'function') {
      footer.appendChild(ctx.makeDeleteBtn());
    }
    card.appendChild(footer);

    applyTelemetryToDom(currentDevice);

    // Global keyboard & focus/visibility safety bindings
    const onKeyDown = (e) => {
      if (disposed || !e || e.ctrlKey || e.metaKey || e.altKey) return;
      if (typeof card.isConnected === 'boolean' && !card.isConnected) { stopDevice(deviceId); return; }
      if (isEditableTarget(e.target) || isEditableTarget(document.activeElement)) return;
      const key = String(e.key || '').toLowerCase();
      if (key === ' ' || e.code === 'Space') {
        if (!tel.online) return;
        e.preventDefault?.();
        void sendAction('stop', {}, '键盘急停 (Space)', { bypassBusy: true });
        return;
      }
      const dir = KEY_TO_DIRECTION[key];
      if (!dir || !tel.canDrive) return;
      e.preventDefault?.();
      if (e.repeat) return;
      if (prefs.controlMode === 'hold') startHoldLoop(dir);
      else void sendAction('drive', buildDrivePayload(dir, prefs), `键盘驾驶：${DIRECTION_LABELS[dir]}`);
    };

    const onKeyUp = (e) => {
      if (disposed || prefs.controlMode !== 'hold') return;
      const dir = KEY_TO_DIRECTION[String(e?.key || '').toLowerCase()];
      if (dir && holdDirection === dir) stopHoldLoop({ sendStop: true });
    };
    const onBlur = () => { if (!disposed) stopHoldLoop({ sendStop: true }); if (typeof card.isConnected === 'boolean' && !card.isConnected) stopDevice(deviceId); };
    const onVisibility = () => { if (!disposed && document.hidden) stopHoldLoop({ sendStop: true }); if (typeof card.isConnected === 'boolean' && !card.isConnected) stopDevice(deviceId); };

    const bindKeyListeners = !ctx.embedded && typeof document.addEventListener === 'function';
    const bindVisibilityListener = typeof document.addEventListener === 'function';
    const bindBlurListener = typeof window.addEventListener === 'function';
    if (bindKeyListeners) { document.addEventListener('keydown', onKeyDown); document.addEventListener('keyup', onKeyUp); }
    if (bindVisibilityListener) document.addEventListener('visibilitychange', onVisibility);
    if (bindBlurListener) window.addEventListener('blur', onBlur);

    if (fetchFn && livePollMs > 0 && !ctx.embedded) {
      livePollTimer = setInterval(() => {
        if (disposed) return;
        if (typeof card.isConnected === 'boolean' && !card.isConnected) { stopDevice(deviceId); return; }
        if (!document.hidden && !holdDirection) void refreshTelemetryInPlace();
      }, livePollMs);
    }

    activeControllers.set(deviceId, {
      isBusy: () => Boolean(!disposed && (holdDirection || pollAbort)),
      update: (nextDevice) => {
        if (disposed || (typeof card.isConnected === 'boolean' && !card.isConnected)) return false;
        applyTelemetryToDom(nextDevice);
        return true;
      },
      dispose() {
        if (disposed) return;
        stopHoldLoop({ sendStop: true });
        disposed = true;
        if (livePollTimer) { clearInterval(livePollTimer); livePollTimer = null; }
        if (pollAbort) { pollAbort.abort(); pollAbort = null; }
        if (bindKeyListeners && typeof document.removeEventListener === 'function') { document.removeEventListener('keydown', onKeyDown); document.removeEventListener('keyup', onKeyUp); }
        if (bindVisibilityListener && typeof document.removeEventListener === 'function') document.removeEventListener('visibilitychange', onVisibility);
        if (bindBlurListener && typeof window.removeEventListener === 'function') window.removeEventListener('blur', onBlur);
      },
    });

    return card;
  }

  window.RoverWorkspaceUi = {
    renderRoverCard, buildDrivePayload, classifyTilt, formatCompassHeading, formatUptime, extractRoverTelemetry,
    stopDevice, stopAll, syncVisibleDevices, isInteractiveBusy, updateDevice,
  };
})();

(function () {
  const SPEED_PRESETS = [
    { id: 'slow', label: '慢速 0.15', velocity: 0.15, angular: 0.45 },
    { id: 'normal', label: '常规 0.25', velocity: 0.25, angular: 0.7 },
    { id: 'fast', label: '快速 0.40', velocity: 0.4, angular: 1.0 },
  ];
  const DURATION_PRESETS = [
    { ms: 500, label: '0.5s' },
    { ms: 1000, label: '1.0s' },
    { ms: 2000, label: '2.0s' },
  ];
  const DEFAULT_WATCHDOG_MS = 500;
  const DEFAULT_MIN_BATTERY_PCT = 15;

  const uiPrefs = new Map();

  function getPrefs(deviceId) {
    if (!uiPrefs.has(deviceId)) {
      uiPrefs.set(deviceId, { speedId: 'normal', durationMs: 1000, ledOn: false, ledAt: 0, traces: [] });
    }
    return uiPrefs.get(deviceId);
  }

  function createEl(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined && text !== null) el.textContent = String(text);
    return el;
  }

  async function waitForReceipt(deviceId, commandId, action) {
    const deadline = Date.now() + 10000;
    let delay = 150;
    while (Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, Math.min(delay, deadline - Date.now())));
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const res = await fetch(`/api/devices/${encodeURIComponent(deviceId)}/commands/${encodeURIComponent(commandId)}`, {
        credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(remaining),
      });
      if (!res.ok) throw new Error(`查询回执失败（HTTP ${res.status}）`);
      const body = await res.json();
      if (body.status === 'expired') throw new Error('指令已过期或被急停取消');
      if (body.status === 'completed') {
        const result = body.result;
        if (result?.commandId !== commandId || (body.deviceId && body.deviceId !== deviceId)
          || (result.action && result.action !== action)) throw new Error('指令回执不匹配');
        return result;
      }
      delay = Math.min(1000, Math.round(delay * 1.5));
    }
    throw new Error('等待回执超时，请确认小车状态，勿重复发送');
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
        prefs.ledOn = trace.data.pwm > 0;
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

  async function sendAction(device, ctx, prefs, action, payload, label) {
    const item = { action, label, text: `正在发送：${label}`, local: true, at: Date.now() };
    prefs.traces.unshift(item);
    prefs.traces.splice(5);
    if (action === 'set_led') prefs.ledPending = true;
    prefs.update();
    try {
      const queued = await ctx.sendCommand(device, action, payload, label);
      if (!queued?.ok) throw new Error(queued?.error || '指令发送失败');
      item.commandId = queued.commandId;
      if (queued.deviceOnline === false) throw new Error('小车离线，无法确认执行');
      if (!item.commandId) throw new Error('未收到指令编号，无法确认执行');
      item.text = `排队执行中（${item.commandId}）…`;
      prefs.update();
      const result = await waitForReceipt(device.deviceId, item.commandId, action);
      item.failed = result.ok !== true;
      item.text = describeResult(label, { ...result, action });
      if (!item.failed && action === 'set_led') {
        prefs.ledOn = (result.data?.pwm ?? payload.brightness) > 0;
        prefs.ledAt = Date.parse(queued.data?.command?.createdAt) || item.at;
      }
    } catch (err) {
      item.failed = true;
      item.text = err.name === 'TimeoutError' ? '等待回执超时，请确认小车状态' : err.message || '无法确认执行';
    } finally {
      item.finished = true;
      if (action === 'set_led') prefs.ledPending = false;
      prefs.update();
    }
  }

  function buildDrivePayload(direction, prefs) {
    const preset = SPEED_PRESETS.find((p) => p.id === prefs.speedId) || SPEED_PRESETS[1];
    const durationMs = Math.max(50, Math.min(5000, Number(prefs.durationMs) || 1000));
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

  function renderRoverCard(device, ctx = {}) {
    const prefs = getPrefs(device.deviceId);
    mergeRecent(prefs, device.commandTraces || []);
    const online = Boolean(device.online);
    const hw = (device.diagnostics?.hardwareHealth && typeof device.diagnostics.hardwareHealth === 'object')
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
    const reachable = device.hardwareReachable !== false;
    const disabled = !online || Boolean(ctx.isBusy);

    const card = createEl('section', 'rover-ws');
    card.dataset.roverWorkspace = device.deviceId;

    // Header
    const header = createEl('div', 'rover-ws-header');
    const titleGroup = createEl('div', 'rover-ws-title-group');
    titleGroup.appendChild(createEl('h3', 'rover-ws-title', device.displayName || device.deviceId));
    titleGroup.appendChild(createEl('span', `rover-ws-badge ${online ? 'rover-ws-badge-online' : ''}`, online ? '在线' : '离线'));
    if (batteryPct !== null) {
      const batText = voltage !== null ? `${batteryPct}% · ${voltage.toFixed(2)}V` : `${batteryPct}%`;
      const lowClass = batteryPct < DEFAULT_MIN_BATTERY_PCT ? 'rover-ws-badge-low' : '';
      titleGroup.appendChild(createEl('span', `rover-ws-badge ${lowClass}`, batText));
    }
    header.appendChild(titleGroup);
    card.appendChild(header);

    // Telemetry grid
    const metrics = createEl('div', 'rover-ws-metrics');
    const addMetric = (label, value) => {
      const box = createEl('div', 'rover-ws-metric');
      box.appendChild(createEl('span', 'rover-ws-metric-label', label));
      box.appendChild(createEl('span', 'rover-ws-metric-value', value));
      metrics.appendChild(box);
    };
    addMetric('电量 / 电压', batteryPct !== null ? `${batteryPct}% (${voltage !== null ? `${voltage.toFixed(2)}V` : '--'})` : '未上报');
    addMetric('姿态 (R/P/Y)', imu && imu.yaw !== null ? `${imu.roll ?? 0}° / ${imu.pitch ?? 0}° / ${imu.yaw ?? 0}°` : '--');
    addMetric('温度', tempC !== null ? `${tempC}°C` : '--');
    addMetric('状态', hw.moving ? '行驶中' : (!reachable ? '底盘失联' : '待机'));
    card.appendChild(metrics);

    const statusLine = createEl('div', 'rover-ws-status');
    statusLine.role = 'status';
    const history = createEl('ol', 'rover-ws-history');
    const send = (action, payload, label) => sendAction(device, ctx, prefs, action, payload, label);

    // Controls: 3x3 D-pad + Emergency Stop
    const controls = createEl('div', 'rover-ws-controls');
    const dpad = createEl('div', 'rover-ws-dpad');
    const addSpacer = () => dpad.appendChild(createEl('span', ''));
    const addPadBtn = (label, actionAttr, isStop, onClick) => {
      const btn = createEl('button', `rover-ws-pad-btn ${isStop ? 'rover-ws-stop-btn' : ''}`, label);
      btn.type = 'button';
      btn.dataset.roverAction = actionAttr;
      btn.disabled = isStop ? !online : disabled;
      btn.addEventListener('click', onClick);
      dpad.appendChild(btn);
    };

    addSpacer();
    addPadBtn('前进', 'forward', false, () => send('drive', buildDrivePayload('forward', prefs), '前进'));
    addSpacer();
    addPadBtn('左转', 'left', false, () => send('drive', buildDrivePayload('left', prefs), '左转'));
    addPadBtn('急停', 'stop', true, () => send('stop', {}, '急停'));
    addPadBtn('右转', 'right', false, () => send('drive', buildDrivePayload('right', prefs), '右转'));
    addSpacer();
    addPadBtn('后退', 'backward', false, () => send('drive', buildDrivePayload('backward', prefs), '后退'));
    addSpacer();

    controls.appendChild(dpad);

    // Speed preset row
    const speedRow = createEl('div', 'rover-ws-row');
    speedRow.appendChild(createEl('span', 'rover-ws-metric-label', '速度挡位'));
    const speedSeg = createEl('div', 'rover-ws-seg');
    for (const preset of SPEED_PRESETS) {
      const chip = createEl('button', `rover-ws-chip ${prefs.speedId === preset.id ? 'rover-ws-chip-active' : ''}`, preset.label);
      chip.type = 'button';
      chip.dataset.roverSpeed = preset.id;
      chip.addEventListener('click', () => {
        prefs.speedId = preset.id;
        for (const c of speedSeg.querySelectorAll('button')) {
          c.classList.toggle('rover-ws-chip-active', c.dataset.roverSpeed === preset.id);
        }
      });
      speedSeg.appendChild(chip);
    }
    speedRow.appendChild(speedSeg);
    controls.appendChild(speedRow);

    // Duration & LED row
    const optRow = createEl('div', 'rover-ws-row');
    const durSeg = createEl('div', 'rover-ws-seg');
    for (const d of DURATION_PRESETS) {
      const chip = createEl('button', `rover-ws-chip ${prefs.durationMs === d.ms ? 'rover-ws-chip-active' : ''}`, d.label);
      chip.type = 'button';
      chip.dataset.roverDuration = String(d.ms);
      chip.addEventListener('click', () => {
        prefs.durationMs = d.ms;
        for (const c of durSeg.querySelectorAll('button')) {
          c.classList.toggle('rover-ws-chip-active', c.dataset.roverDuration === String(d.ms));
        }
      });
      durSeg.appendChild(chip);
    }
    optRow.appendChild(durSeg);

    const ledBtn = createEl('button', 'rover-ws-chip');
    ledBtn.type = 'button';
    ledBtn.dataset.roverAction = 'toggle-led';
    ledBtn.addEventListener('click', () => send('set_led', { brightness: prefs.ledOn ? 0 : 255 }, ledBtn.textContent));
    optRow.appendChild(ledBtn);
    controls.appendChild(optRow);
    controls.appendChild(statusLine);
    controls.appendChild(history);
    // The device list can re-render while a receipt is outstanding.
    prefs.update = () => {
      ledBtn.textContent = prefs.ledOn ? '关闭车灯' : '打开车灯';
      ledBtn.disabled = disabled || Boolean(prefs.ledPending);
      ledBtn.classList.toggle('rover-ws-chip-active', prefs.ledOn);
      const latest = prefs.traces[0];
      statusLine.textContent = !online ? '小车离线' : latest?.text || '安全保护已启用：看门狗最长 500ms，超时自动急停';
      statusLine.classList.toggle('rover-ws-error', !online || Boolean(latest?.failed));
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
    const diagBtn = createEl('button', 'rover-ws-chip', '刷新底盘遥测');
    diagBtn.type = 'button';
    diagBtn.disabled = disabled;
    diagBtn.addEventListener('click', () => send('get_diagnostics', {}, '刷新底盘遥测'));
    footer.appendChild(diagBtn);
    if (typeof ctx.makeDeleteBtn === 'function') {
      footer.appendChild(ctx.makeDeleteBtn());
    }
    card.appendChild(footer);

    return card;
  }

  window.RoverWorkspaceUi = {
    renderRoverCard,
    buildDrivePayload,
  };
})();

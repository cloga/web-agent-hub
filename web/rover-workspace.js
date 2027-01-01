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
      uiPrefs.set(deviceId, { speedId: 'normal', durationMs: 1000, ledOn: false, statusText: '' });
    }
    return uiPrefs.get(deviceId);
  }

  function createEl(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined && text !== null) el.textContent = String(text);
    return el;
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
    const roverHost = Array.isArray(device.connectedHardware) && device.connectedHardware[0]?.id
      ? String(device.connectedHardware[0].id)
      : '';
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
    if (roverHost) {
      header.appendChild(createEl('span', 'rover-ws-badge', roverHost));
    }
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

    const statusLine = createEl('div', 'rover-ws-status', prefs.statusText || '安全保护已启用：单次最长 5s，超时自动急停');

    const sendAction = (action, payload, label) => {
      prefs.statusText = label;
      statusLine.textContent = label;
      if (typeof ctx.sendCommand === 'function') {
        ctx.sendCommand(device, action, payload, label);
      }
    };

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
    addPadBtn('前进', 'forward', false, () => sendAction('drive', buildDrivePayload('forward', prefs), '已发送：前进'));
    addSpacer();
    addPadBtn('左转', 'left', false, () => sendAction('drive', buildDrivePayload('left', prefs), '已发送：左转'));
    addPadBtn('急停', 'stop', true, () => sendAction('stop', {}, '已发送紧急停止'));
    addPadBtn('右转', 'right', false, () => sendAction('drive', buildDrivePayload('right', prefs), '已发送：右转'));
    addSpacer();
    addPadBtn('后退', 'backward', false, () => sendAction('drive', buildDrivePayload('backward', prefs), '已发送：后退'));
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

    const ledBtn = createEl('button', `rover-ws-chip ${prefs.ledOn ? 'rover-ws-chip-active' : ''}`, prefs.ledOn ? '关闭补光灯' : '打开补光灯');
    ledBtn.type = 'button';
    ledBtn.dataset.roverAction = 'toggle-led';
    ledBtn.disabled = disabled;
    ledBtn.addEventListener('click', () => {
      prefs.ledOn = !prefs.ledOn;
      ledBtn.textContent = prefs.ledOn ? '关闭补光灯' : '打开补光灯';
      ledBtn.classList.toggle('rover-ws-chip-active', prefs.ledOn);
      sendAction('set_led', prefs.ledOn ? { red: 168, green: 168, blue: 168 } : { red: 0, green: 0, blue: 0 }, prefs.ledOn ? '已打开补光灯' : '已关闭补光灯');
    });
    optRow.appendChild(ledBtn);
    controls.appendChild(optRow);
    controls.appendChild(statusLine);
    card.appendChild(controls);

    // Footer
    const footer = createEl('div', 'rover-ws-footer');
    const diagBtn = createEl('button', 'rover-ws-chip', '刷新底盘遥测');
    diagBtn.type = 'button';
    diagBtn.disabled = disabled;
    diagBtn.addEventListener('click', () => sendAction('get_diagnostics', {}, '正在刷新底盘遥测…'));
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

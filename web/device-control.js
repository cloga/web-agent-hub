(() => {
  'use strict';

  const POLL_INTERVAL_MS = 30000;
  const MAX_SESSIONS = 30;
  let devices = [], sessions = [], speechCapabilities = null;
  let isOpen = false, isBusy = false, feedbackText = '', feedbackKind = '', feedbackTimer = null;

  const getEls = () => ({
    appView: document.getElementById('app-view'),
    btn: document.getElementById('device-control-btn'),
    sidebarSlot: document.getElementById('sidebar-devices-slot'),
    sidebarBtn: document.getElementById('sidebar-devices-btn'),
    popover: document.getElementById('device-control-popover'),
  });

  const getDevicesLabel = () => (window.SidebarI18n?.has?.('devices')
    ? window.SidebarI18n.t('devices') : (document.documentElement.lang === 'en' ? 'Devices' : '外设'));
  const isCameraDevice = (device) => String(device?.kind || '').trim().toLowerCase() === 'camera';

  function createSvgEl(tag, attrs = {}) {
    const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
    return el;
  }

  function createDeviceIcon() {
    const svg = createSvgEl('svg', { width: 15, height: 15, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.9, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', class: 'sidebar-devices-icon' });
    svg.append(
      createSvgEl('rect', { x: 4, y: 5, width: 16, height: 14, rx: 2 }),
      createSvgEl('circle', { cx: 9.5, cy: 12, r: 1.5, fill: 'currentColor', stroke: 'none' }),
      createSvgEl('circle', { cx: 14.5, cy: 12, r: 1.5, fill: 'currentColor', stroke: 'none' }),
      createSvgEl('path', { d: 'M9 19v2m6-2v2' }),
    );
    return svg;
  }

  function closeMobileSidebarIfOpen() {
    const sidebar = document.getElementById('sidebar');
    if (!sidebar?.classList.contains('open')) return;
    const closeBtn = document.getElementById('sidebar-close-btn');
    if (closeBtn) closeBtn.click();
    else { sidebar.classList.remove('open'); document.getElementById('sidebar-backdrop')?.classList.add('hidden'); }
  }

  function ensureSidebarTrigger() {
    const { sidebarSlot, sidebarBtn } = getEls();
    if (!sidebarSlot) return null;
    if (sidebarBtn) return sidebarBtn;
    const btn = createEl('button', 'sidebar-devices-trigger');
    btn.id = 'sidebar-devices-btn';
    btn.type = 'button';
    btn.setAttribute('aria-controls', 'device-control-popover');
    btn.setAttribute('aria-expanded', 'false');
    const dotEl = createEl('span', 'sidebar-devices-dot');
    dotEl.setAttribute('aria-hidden', 'true');
    const statusWrap = createEl('span', 'sidebar-devices-status');
    statusWrap.append(dotEl, createEl('span', 'sidebar-devices-count', '0'));
    btn.append(createDeviceIcon(), createEl('span', 'sidebar-devices-label'), statusWrap);
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (isOpen) { close(); return; }
      closeMobileSidebarIfOpen();
      open();
    });
    sidebarSlot.replaceChildren(btn);
    return btn;
  }

  function updateSidebarTrigger() {
    const btn = ensureSidebarTrigger();
    if (!btn) return;
    const label = getDevicesLabel();
    const onlineCount = devices.filter((d) => Boolean(d?.online)).length;
    btn.classList.toggle('is-online', onlineCount > 0);
    btn.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
    btn.setAttribute('aria-label', label);
    btn.title = label;
    const labelEl = btn.querySelector('.sidebar-devices-label');
    if (labelEl) labelEl.textContent = label;
    const countEl = btn.querySelector('.sidebar-devices-count');
    if (countEl) countEl.textContent = String(onlineCount);
  }

  const isLoggedIn = () => Boolean(getEls().appView && !getEls().appView.classList.contains('hidden'));

  function normalizeSessions(raw) {
    if (!Array.isArray(raw)) return [];
    const seen = new Set(), out = [];
    for (const item of raw) {
      if (!item || item.archived || item.status === 'archived') continue;
      const sessionId = String(item.sessionId || item.id || '').trim();
      if (!sessionId || seen.has(sessionId)) continue;
      seen.add(sessionId);
      out.push({ sessionId, title: String(item.title || item.alias || '').trim() || sessionId });
      if (out.length >= MAX_SESSIONS) break;
    }
    return out;
  }

  const getFixtureSessions = () => normalizeSessions(window.uxFixture?.state?.sessions);
  const resolveSpeechProvider = (device) => {
    const raw = String(device?.speechProvider || speechCapabilities?.defaultProvider || 'auto').trim().toLowerCase();
    return (raw === 'azure' || raw === 'volcengine' || raw === 'auto') ? raw : 'auto';
  };
  const getBoundSessionId = (device) => {
    const id = device?.activeSession?.sessionId || device?.boundSessionId || device?.sessionId;
    return typeof id === 'string' ? id.trim() : '';
  };

  function getActiveSessionId() {
    const fromFixture = window.uxFixture?.state?.activeSessionId;
    if (typeof fromFixture === 'string' && fromFixture.trim()) return fromFixture.trim();
    try {
      const fromUrl = new URLSearchParams(window.location.search).get('session');
      if (fromUrl && fromUrl.trim()) return fromUrl.trim();
    } catch { /* ignore */ }
    return document.querySelector('.session-item.active[data-session-id]')?.getAttribute('data-session-id')?.trim() || '';
  }

  function buildSafeStageUrl(lanUrl) {
    if (typeof lanUrl !== 'string' || !lanUrl.trim()) return '';
    try {
      const parsed = new URL(lanUrl.trim());
      return (parsed.protocol === 'http:' || parsed.protocol === 'https:')
        ? `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}/stage` : '';
    } catch { return ''; }
  }

  function getHardwareCount(device) {
    if (Array.isArray(device?.connectedHardware)) return device.connectedHardware.length;
    if (typeof device?.hardwareCount === 'number' && device.hardwareCount >= 0) return device.hardwareCount;
    if (typeof device?.stackChanCount === 'number' && device.stackChanCount >= 0) return device.stackChanCount;
    if (Array.isArray(device?.hardware)) return device.hardware.length;
    return device?.hardwareConnected ? 1 : 0;
  }

  function getWerewolfRound(device) {
    const round = Number(device?.werewolf?.active ? (device.werewolf.round || 1) : device?.werewolfRound);
    return Number.isFinite(round) && round > 0 ? round : 0;
  }

  function setFeedback(text, kind) {
    feedbackText = text || '';
    feedbackKind = kind || '';
    if (feedbackTimer) { clearTimeout(feedbackTimer); feedbackTimer = null; }
    renderPopover();
    if (feedbackText) {
      feedbackTimer = setTimeout(() => { feedbackText = ''; feedbackKind = ''; feedbackTimer = null; renderPopover(); }, 4000);
    }
  }

  function updateTriggerButton() {
    const { btn } = getEls();
    if (btn) {
      const hasDevices = devices.length > 0;
      btn.classList.toggle('hidden', !hasDevices);
      btn.classList.toggle('is-online', devices.some((d) => Boolean(d?.online)));
      btn.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
    }
    updateSidebarTrigger();
  }

  function createEl(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined && text !== null) el.textContent = String(text);
    return el;
  }

  function makeActionBtn(label, primary, onClick) {
    const btn = createEl('button', `device-action-btn${primary ? ' is-primary' : ''}`, label);
    btn.type = 'button';
    btn.disabled = isBusy;
    btn.addEventListener('click', onClick);
    return btn;
  }

  async function sendCommand(device, action, payload, successLabel) {
    if (isBusy || !device?.deviceId) return;
    isBusy = true;
    renderPopover();
    try {
      const res = await fetch(`/api/devices/${encodeURIComponent(device.deviceId)}/command`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, payload }),
      });
      let data = null;
      try { data = await res.json(); } catch { data = null; }
      if (res.ok && action === 'set_speech_provider' && payload?.provider) {
        device.speechProvider = payload.provider;
      } else if (res.ok && action === 'bind_session' && payload?.sessionId) {
        const matched = sessions.find((s) => s.sessionId === payload.sessionId);
        device.activeSession = { sessionId: payload.sessionId, alias: matched?.title || payload.sessionId };
      }
      setFeedback(res.ok ? successLabel : (data?.error || `指令失败 (${res.status})`), res.ok ? 'ok' : 'error');
    } catch {
      setFeedback('网络错误，未能发送指令', 'error');
    } finally {
      isBusy = false;
      renderPopover();
    }
  }

  function makeOption(value, label, disabled = false) {
    const opt = createEl('option', '', label);
    opt.value = value;
    opt.disabled = disabled;
    return opt;
  }

  function buildConfigSection(device) {
    const grid = createEl('div', 'device-config-grid');

    if (!isCameraDevice(device)) {
      const speechRow = createEl('div', 'device-config-row');
      speechRow.appendChild(createEl('span', 'device-config-label', '语音'));
      const speechSelect = createEl('select', 'device-select');
      speechSelect.setAttribute('data-device-speech-select', '');
      speechSelect.setAttribute('aria-label', '语音提供方');
      speechSelect.disabled = isBusy;
      const azureOff = speechCapabilities?.providers?.azure?.configured === false ? ' · 未配置' : '';
      const volcOff = speechCapabilities?.providers?.volcengine?.configured === false ? ' · 未配置' : '';
      speechSelect.append(
        makeOption('auto', '自动 (主备降级)'),
        makeOption('azure', `Azure Speech${azureOff}`),
        makeOption('volcengine', `火山豆包语音${volcOff}`),
      );
      speechSelect.value = resolveSpeechProvider(device);
      speechSelect.addEventListener('change', () => {
        sendCommand(device, 'set_speech_provider', { provider: speechSelect.value }, '已下发语音提供方切换指令');
      });
      speechRow.appendChild(speechSelect);
      grid.appendChild(speechRow);
    }

    const sessionRow = createEl('div', 'device-config-row');
    sessionRow.appendChild(createEl('span', 'device-config-label', '会话'));
    const sessionSelect = createEl('select', 'device-select');
    sessionSelect.setAttribute('data-device-session-select', '');
    sessionSelect.setAttribute('aria-label', '绑定会话');
    sessionSelect.disabled = isBusy;

    const boundId = getBoundSessionId(device);
    const boundAlias = String(device?.activeSession?.alias || device?.boundSessionAlias || device?.sessionAlias || boundId).trim();
    const list = sessions.length > 0 ? sessions.slice() : getFixtureSessions();
    if (boundId && !list.some((s) => s.sessionId === boundId)) {
      list.unshift({ sessionId: boundId, title: boundAlias || boundId });
    }
    if (list.length === 0) {
      sessionSelect.appendChild(makeOption('', '暂无可用会话', true));
    } else {
      for (const item of list) sessionSelect.appendChild(makeOption(item.sessionId, item.title || item.sessionId));
      if (boundId) sessionSelect.value = boundId;
    }

    const bindBtn = makeActionBtn('绑定', false, () => {
      if (!sessionSelect.value) { setFeedback('请选择要绑定的会话', 'error'); return; }
      sendCommand(device, 'bind_session', { sessionId: sessionSelect.value }, '已发送绑定指令');
    });
    bindBtn.classList.add('device-config-btn');
    if (list.length === 0) bindBtn.disabled = true;
    sessionRow.append(sessionSelect, bindBtn);
    grid.appendChild(sessionRow);
    return grid;
  }

  function renderDeviceCard(device) {
    const isCamera = isCameraDevice(device);
    const card = createEl('div', 'device-card');
    const head = createEl('div', 'device-card-head');
    head.appendChild(createEl('span', 'device-name', device.displayName || device.name || device.deviceId));

    const badges = createEl('div', 'device-badges');
    const online = Boolean(device.online);
    badges.appendChild(createEl('span', `device-pill ${online ? 'is-online' : 'is-offline'}`, online ? '在线' : '离线'));
    const hwCount = getHardwareCount(device);
    const hwLabel = isCamera
      ? (hwCount > 0 ? '已连摄像头' : '高清摄像头')
      : (hwCount > 0 ? `已连 ${hwCount} 台 StackChan` : '未连硬件');
    badges.appendChild(createEl('span', 'device-pill', hwLabel));
    if (device.version) {
      badges.appendChild(createEl('span', 'device-pill is-version', `v${String(device.version).replace(/^v/i, '')}`));
    }
    head.appendChild(badges);
    card.appendChild(head);

    const meta = createEl('div', 'device-meta');
    const bound = device.activeSession?.alias || device.activeSession?.sessionId
      || device.boundSessionAlias || device.sessionAlias || device.boundSessionId || device.sessionId;
    meta.appendChild(createEl('div', '', bound ? `会话：${bound}` : '未绑定会话'));
    const wwRound = getWerewolfRound(device);
    if (wwRound > 0) meta.appendChild(createEl('div', 'device-werewolf', `狼人杀第 ${wwRound} 轮`));
    card.appendChild(meta);

    card.appendChild(buildConfigSection(device));

    const actions = createEl('div', 'device-actions');
    actions.appendChild(makeActionBtn('绑定当前会话', true, () => {
      const sessionId = getActiveSessionId();
      if (!sessionId) { setFeedback('未检测到当前会话', 'error'); return; }
      sendCommand(device, 'bind_session', { sessionId }, '已发送绑定指令');
    }));
    actions.appendChild(makeActionBtn('拍照', false, () => {
      const sid = getActiveSessionId();
      sendCommand(device, 'capture_photo', sid ? { sessionId: sid, uploadToHub: true } : { uploadToHub: true }, '已发送拍照指令');
    }));
    if (!isCamera) {
      actions.appendChild(makeActionBtn('测试播报', false, () => {
        sendCommand(device, 'speak', { text: '你好，StackChan 已连接到 Web Agent Hub。', emotion: 'happy' }, '已发送播报指令');
      }));
    }
    const stageUrl = buildSafeStageUrl(device.lanUrl);
    if (stageUrl) {
      const stageLink = createEl('a', 'device-action-btn', '副屏');
      stageLink.href = stageUrl;
      stageLink.target = '_blank';
      stageLink.rel = 'noopener noreferrer';
      actions.appendChild(stageLink);
    }
    actions.appendChild(makeActionBtn('在线升级', false, () => {
      sendCommand(device, 'trigger_update', {}, '已发送升级指令');
    }));

    card.appendChild(actions);
    if (!isCamera) {
      card.appendChild(createEl('div', 'device-voice-hint', '语音口令：「切到总管」「切换到会话…」「切换语音到火山 / Azure / 自动」'));
    }
    return card;
  }

  const GATEWAY_URL_STORAGE_KEY = 'hub_stackchan_gateway_url';

  function loadSavedGatewayUrl() {
    try { return String(window.localStorage?.getItem(GATEWAY_URL_STORAGE_KEY) || '').trim(); } catch { return ''; }
  }

  function saveGatewayUrl(url) {
    try {
      const clean = String(url || '').trim().replace(/\/+$/, '');
      if (clean) window.localStorage?.setItem(GATEWAY_URL_STORAGE_KEY, clean);
      else window.localStorage?.removeItem(GATEWAY_URL_STORAGE_KEY);
    } catch { /* ignore storage errors */ }
  }

  function buildStackChanSetupPrompt(gatewayUrl) {
    const cleanUrl = String(gatewayUrl || '').trim().replace(/\/+$/, '') || 'https://<your-stackchan-gateway-host>';
    return [
      '请帮我把通过 USB-C 连接到本机的 M5Stack StackChan 机器人接入 Web Agent Hub（全自动完成，严禁在日志或回复中打印任何明文 token）：',
      '1. 检查本机 USB 串口设备（Linux 查看 `/dev/ttyACM*` / `/dev/ttyUSB*`，Windows 查看 COM 口）确认 StackChan 已连接。',
      '2. 检查并准备 ESP-IDF v6.1 环境；拉取官方开源固件 `https://github.com/m5stack/StackChan` 的 `firmware/` 目录并执行 `python3 ./fetch_repos.py`。',
      `3. 从本机 \`~/.web-agent-hub/stackchan-cloud.env\`（或对应环境变量）读取 \`STACKCHAN_OTA_TOKEN\`，在 \`firmware/sdkconfig.defaults.local\` 写入：\`CONFIG_OTA_URL="${cleanUrl}/xiaozhi/ota/?token=<STACKCHAN_OTA_TOKEN>"\` 与 \`CONFIG_STACKCHAN_AI_AUDIO_TRIAL=y\`（如方便可同时配置更顺口的中文唤醒词）。`,
      '4. 执行 `idf.py build flash` 将固件刷入 StackChan，刷完后监控串口确认开机成功请求 `/xiaozhi/ota/` 并连上 WebSocket。',
      `5. 访问 \`${cleanUrl}/healthz\` 验证 \`connectedDevices\` 出现设备且已上线，回报脱敏验收结果。`,
    ].join('\n');
  }

  function buildCameraSetupPrompt() {
    const origin = window.location?.origin || 'https://<your-hub-host>';
    return [
      '请帮我把本机的 USB 摄像头 / 山狗（PC 摄像头模式）/ 笔记本自带摄像头接入 Web Agent Hub 的 Devices 面板（严禁打印任何明文 token）：',
      '1. 确认本机已安装 `ffmpeg` 且存在可用摄像头设备（Linux 检查 `/dev/video*`，Windows 检查 DirectShow 视频设备）。',
      `2. 在本机 \`web-agent-hub\` 仓库拉取最新 \`origin/main\`，执行 \`bash adapters/camera-device/scripts/install-ubuntu-systemd.sh\`（或在 Windows 运行 \`adapters/camera-device/src/index.mjs\`，目标 Hub 为 \`${origin}\`）。`,
      '3. 确认服务启动成功并向 Hub 上报 `kind: "camera"` 心跳，回报脱敏状态。',
    ].join('\n');
  }

  async function copyPromptText(text, successMsg) {
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text);
        setFeedback(successMsg, 'ok');
        return true;
      }
    } catch { /* fallback below */ }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.className = 'sr-only';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      setFeedback(successMsg, 'ok');
      return true;
    } catch {
      setFeedback('复制失败，请检查浏览器剪贴板权限', 'error');
      return false;
    }
  }

  function buildOnboardingSection() {
    const box = createEl('details', 'device-setup-box');
    if (devices.length === 0) box.open = true;
    box.appendChild(createEl('summary', 'device-setup-summary', '接入新外设（Agent 自助刷机 / 安装 Prompt）'));

    const body = createEl('div', 'device-setup-body');
    const urlInput = document.createElement('input');
    urlInput.type = 'url';
    urlInput.className = 'device-setup-input';
    urlInput.dataset.deviceGatewayUrl = '1';
    urlInput.placeholder = '云端网关地址（如 https://stackchan-gateway.xxx.azurecontainerapps.io）';
    urlInput.value = loadSavedGatewayUrl();
    urlInput.addEventListener('change', () => saveGatewayUrl(urlInput.value));
    body.appendChild(urlInput);

    const row = createEl('div', 'device-setup-actions');
    const copyStackChanBtn = makeActionBtn('复制 StackChan 自助刷机 Prompt', true, () => {
      saveGatewayUrl(urlInput.value);
      copyPromptText(buildStackChanSetupPrompt(urlInput.value), '已复制 StackChan 自助刷机 Prompt，粘贴给连了 USB-C 的 Agent 即可');
    });
    copyStackChanBtn.className = 'device-setup-btn is-primary';
    copyStackChanBtn.dataset.copyStackchanPrompt = '1';
    const copyCameraBtn = makeActionBtn('复制摄像头接入 Prompt', false, () => {
      copyPromptText(buildCameraSetupPrompt(), '已复制摄像头自助接入 Prompt');
    });
    copyCameraBtn.className = 'device-setup-btn';
    copyCameraBtn.dataset.copyCameraPrompt = '1';
    row.append(copyStackChanBtn, copyCameraBtn);
    body.appendChild(row);
    box.appendChild(body);
    return box;
  }

  function renderPopover() {
    const { popover } = getEls();
    if (!popover) return;
    popover.classList.toggle('hidden', !isOpen);
    if (!isOpen) return;

    const frag = document.createDocumentFragment();
    const header = createEl('div', 'device-popover-header');
    header.appendChild(createEl('span', 'device-popover-title', '外设控制'));

    const headActions = createEl('div', 'device-popover-head-actions');
    const refreshBtn = createEl('button', 'device-popover-icon-btn', '刷新');
    refreshBtn.type = 'button';
    refreshBtn.addEventListener('click', () => { refresh(); });
    const closeBtn = createEl('button', 'device-popover-icon-btn', '×');
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', '关闭外设控制');
    closeBtn.addEventListener('click', close);
    headActions.append(refreshBtn, closeBtn);
    header.appendChild(headActions);
    frag.appendChild(header);

    const fb = createEl('div', feedbackText ? `device-feedback ${feedbackKind === 'error' ? 'is-error' : 'is-ok'}` : 'device-feedback hidden', feedbackText);
    fb.setAttribute('role', 'status');
    frag.appendChild(fb);

    const list = createEl('div', 'device-list');
    if (devices.length === 0) {
      const emptyCard = createEl('div', 'device-empty device-onboarding-card',
        '暂无在线外设 — 支持接入 StackChan 机器人、USB/山狗/笔记本摄像头与联动副屏');
      list.appendChild(emptyCard);
    } else {
      for (const device of devices) list.appendChild(renderDeviceCard(device));
    }
    list.appendChild(buildOnboardingSection());
    frag.appendChild(list);
    popover.replaceChildren(frag);
  }

  async function fetchJsonSilent(url) {
    try {
      const res = await fetch(url, { credentials: 'same-origin' });
      return res.ok ? await res.json() : null;
    } catch { return null; }
  }

  async function refresh() {
    const [devData, capData, sessData] = await Promise.all([
      fetchJsonSilent('/api/devices'),
      fetchJsonSilent('/api/speech/capabilities'),
      fetchJsonSilent('/api/sessions'),
    ]);
    if (devData) devices = Array.isArray(devData.devices) ? devData.devices : [];
    if (capData?.providers && typeof capData.providers === 'object') {
      speechCapabilities = {
        defaultProvider: typeof capData.defaultProvider === 'string' ? capData.defaultProvider : 'auto',
        providers: {
          azure: { configured: Boolean(capData.providers.azure?.configured) },
          volcengine: { configured: Boolean(capData.providers.volcengine?.configured) },
        },
      };
    }
    const remote = normalizeSessions(Array.isArray(sessData) ? sessData : sessData?.sessions);
    if (remote.length > 0) sessions = remote;
    else {
      const fixtureList = getFixtureSessions();
      if (fixtureList.length > 0) sessions = fixtureList;
    }
    updateTriggerButton();
    if (isOpen) renderPopover();
    return devices;
  }

  function open() {
    isOpen = true;
    updateTriggerButton();
    renderPopover();
    refresh();
  }

  function close() {
    if (!isOpen) return;
    isOpen = false;
    updateTriggerButton();
    renderPopover();
  }

  function init() {
    const { btn } = getEls();
    updateSidebarTrigger();
    btn?.addEventListener('click', (e) => { e.stopPropagation(); if (isOpen) close(); else open(); });
    document.addEventListener('click', (e) => {
      if (!isOpen) return;
      const { popover, btn: trigger, sidebarBtn } = getEls();
      const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
      if (path.includes(popover) || path.includes(trigger) || path.includes(sidebarBtn)
        || popover?.contains(e.target) || trigger?.contains(e.target) || sidebarBtn?.contains(e.target)) return;
      close();
    });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && isOpen) close(); });
    if (typeof MutationObserver === 'function') {
      new MutationObserver(() => { updateSidebarTrigger(); }).observe(document.documentElement, {
        attributes: true, attributeFilter: ['lang'],
      });
    }
    if (isLoggedIn()) refresh();
    setInterval(() => { if (isLoggedIn() && !document.hidden) refresh(); }, POLL_INTERVAL_MS);
  }

  window.DeviceControlUi = {
    refresh, open, close, getDevices: () => devices.slice(),
    buildStackChanSetupPrompt, buildCameraSetupPrompt,
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();
})();

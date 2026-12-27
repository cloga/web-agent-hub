(() => {
  'use strict';

  const POLL_INTERVAL_MS = 30000;
  const MAX_SESSIONS = 30;
  let devices = [], sessions = [], speechCapabilities = null;
  let isOpen = false, isBusy = false, feedbackText = '', feedbackKind = '', feedbackTimer = null;

  const getEls = () => ({
    appView: document.getElementById('app-view'),
    btn: document.getElementById('device-control-btn'),
    popover: document.getElementById('device-control-popover'),
  });

  const isLoggedIn = () => {
    const { appView } = getEls();
    return Boolean(appView && !appView.classList.contains('hidden'));
  };

  function normalizeSessions(raw) {
    if (!Array.isArray(raw)) return [];
    const seen = new Set();
    const out = [];
    for (const item of raw) {
      if (!item || item.archived || item.status === 'archived') continue;
      const sessionId = String(item.sessionId || item.id || '').trim();
      if (!sessionId || seen.has(sessionId)) continue;
      seen.add(sessionId);
      const title = String(item.title || item.alias || '').trim();
      out.push({ sessionId, title: title || sessionId });
      if (out.length >= MAX_SESSIONS) break;
    }
    return out;
  }

  function getFixtureSessions() {
    return normalizeSessions(window.uxFixture?.state?.sessions);
  }

  function resolveSpeechProvider(device) {
    const raw = String(device?.speechProvider || speechCapabilities?.defaultProvider || 'auto').trim().toLowerCase();
    return (raw === 'azure' || raw === 'volcengine' || raw === 'auto') ? raw : 'auto';
  }

  function getBoundSessionId(device) {
    const id = device?.activeSession?.sessionId || device?.boundSessionId || device?.sessionId;
    return typeof id === 'string' ? id.trim() : '';
  }

  function getActiveSessionId() {
    const fromFixture = window.uxFixture?.state?.activeSessionId;
    if (typeof fromFixture === 'string' && fromFixture.trim()) return fromFixture.trim();
    try {
      const fromUrl = new URLSearchParams(window.location.search).get('session');
      if (fromUrl && fromUrl.trim()) return fromUrl.trim();
    } catch { /* ignore */ }
    const fromDom = document.querySelector('.session-item.active[data-session-id]')?.getAttribute('data-session-id');
    return fromDom ? fromDom.trim() : '';
  }

  function buildSafeStageUrl(lanUrl) {
    if (typeof lanUrl !== 'string' || !lanUrl.trim()) return '';
    try {
      const parsed = new URL(lanUrl.trim());
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
      return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}/stage`;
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
    if (device?.werewolf?.active) {
      const round = Number(device.werewolf.round);
      return Number.isFinite(round) && round > 0 ? round : 1;
    }
    const direct = Number(device?.werewolfRound);
    return Number.isFinite(direct) && direct > 0 ? direct : 0;
  }

  function setFeedback(text, kind) {
    feedbackText = text || '';
    feedbackKind = kind || '';
    if (feedbackTimer) { clearTimeout(feedbackTimer); feedbackTimer = null; }
    renderPopover();
    if (feedbackText) {
      feedbackTimer = setTimeout(() => {
        feedbackText = ''; feedbackKind = ''; feedbackTimer = null;
        renderPopover();
      }, 4000);
    }
  }

  function updateTriggerButton() {
    const { btn } = getEls();
    if (!btn) return;
    const hasDevices = devices.length > 0;
    btn.classList.toggle('hidden', !hasDevices);
    btn.classList.toggle('is-online', devices.some((d) => Boolean(d?.online)));
    btn.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
    if (!hasDevices && isOpen) close();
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
    const card = createEl('div', 'device-card');
    const head = createEl('div', 'device-card-head');
    head.appendChild(createEl('span', 'device-name', device.displayName || device.name || device.deviceId));

    const badges = createEl('div', 'device-badges');
    const online = Boolean(device.online);
    badges.appendChild(createEl('span', `device-pill ${online ? 'is-online' : 'is-offline'}`, online ? '在线' : '离线'));
    const hwCount = getHardwareCount(device);
    badges.appendChild(createEl('span', 'device-pill', hwCount > 0 ? `已连 ${hwCount} 台 StackChan` : '未连硬件'));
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
    actions.appendChild(makeActionBtn('测试播报', false, () => {
      sendCommand(device, 'speak', { text: '你好，StackChan 已连接到 Web Agent Hub。', emotion: 'happy' }, '已发送播报指令');
    }));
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
    card.appendChild(createEl('div', 'device-voice-hint', '语音口令：「切到总管」「切换到会话…」「切换语音到火山 / Azure / 自动」'));
    return card;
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
    if (devices.length === 0) list.appendChild(createEl('div', 'device-empty', '暂无已连接的设备'));
    else for (const device of devices) list.appendChild(renderDeviceCard(device));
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
    btn?.addEventListener('click', (e) => { e.stopPropagation(); if (isOpen) close(); else open(); });
    document.addEventListener('click', (e) => {
      if (!isOpen) return;
      const { popover, btn: trigger } = getEls();
      const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
      if (path.includes(popover) || path.includes(trigger) || popover?.contains(e.target) || trigger?.contains(e.target)) return;
      close();
    });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && isOpen) close(); });
    if (isLoggedIn()) refresh();
    setInterval(() => { if (isLoggedIn() && !document.hidden) refresh(); }, POLL_INTERVAL_MS);
  }

  window.DeviceControlUi = { refresh, open, close, getDevices: () => devices.slice() };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();
})();

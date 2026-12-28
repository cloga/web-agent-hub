(() => {
  'use strict';

  const POLL_INTERVAL_MS = 30000;
  const MAX_SESSIONS = 30;
  const BUILTIN_DEVICE_TYPES = ['stackchan', 'camera'];
  let devices = [], sessions = [], hosts = [], speechCapabilities = null;
  let isOpen = false, isBusy = false, sectionCollapsed = false, focusSetupOnOpen = false;
  let activeFilterKind = '', activeFilterDeviceId = '', pendingDeleteDeviceId = '';
  const collapsedTypes = new Set();
  const draftBindings = new Map();
  let feedbackText = '', feedbackKind = '', feedbackTimer = null;
  let sidebarRenderFn = null;

  const getEls = () => ({
    appView: document.getElementById('app-view'),
    workspace: document.getElementById('device-workspace-view'),
    popover: document.getElementById('device-control-popover'),
    messagesStage: document.getElementById('messages-stage'),
    composerWrap: document.getElementById('composer-wrap'),
    composer: document.querySelector('.composer'),
    gameRoomView: document.getElementById('game-room-view'),
  });

  const normalizeKind = (device) => String(device?.kind || 'stackchan').trim().toLowerCase() || 'stackchan';
  const isCameraDevice = (device) => normalizeKind(device) === 'camera';
  const getDevicePresence = (device) => window.DeviceWorkspaceUi?.getDevicePresence?.(device) || (!device?.online ? 'offline' : 'standby');

  function createSvgEl(tag, attrs = {}) {
    const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
    return el;
  }

  function createDeviceIcon() {
    const svg = createSvgEl('svg', { width: 15, height: 15, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.9, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' });
    svg.append(
      createSvgEl('rect', { x: 4, y: 5, width: 16, height: 14, rx: 2 }),
      createSvgEl('circle', { cx: 9.5, cy: 12, r: 1.5, fill: 'currentColor', stroke: 'none' }),
      createSvgEl('circle', { cx: 14.5, cy: 12, r: 1.5, fill: 'currentColor', stroke: 'none' }),
      createSvgEl('path', { d: 'M9 19v2m6-2v2' }),
    );
    return svg;
  }

  function createCameraIcon() {
    const svg = createSvgEl('svg', { width: 15, height: 15, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.9, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' });
    svg.append(
      createSvgEl('path', { d: 'M4 8h3l2-3h6l2 3h3a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1z' }),
      createSvgEl('circle', { cx: 12, cy: 14, r: 3.5 }),
    );
    return svg;
  }

  function createChevronIcon() {
    const svg = createSvgEl('svg', { width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' });
    svg.append(createSvgEl('polyline', { points: '9 18 15 12 9 6' }));
    return svg;
  }

  function closeMobileSidebarIfOpen() {
    const sidebar = document.getElementById('sidebar');
    if (!sidebar?.classList.contains('open')) return;
    const closeBtn = document.getElementById('sidebar-close-btn');
    if (closeBtn) closeBtn.click();
    else { sidebar.classList.remove('open'); document.getElementById('sidebar-backdrop')?.classList.add('hidden'); }
  }

  const isEnglish = () => document.documentElement.lang === 'en';
  const tNav = (key, zhFallback, enFallback, ...args) => (window.SidebarI18n?.has?.(key)
    ? window.SidebarI18n.t(key, ...args)
    : (isEnglish() ? enFallback : zhFallback).replace(/\{(\d+)\}/g, (_, i) => String(args[Number(i)] ?? '')));

  function getDeviceTypeLabel(kind) {
    if (kind === 'stackchan') return tNav('deviceTypeStackchan', 'StackChan', 'StackChan');
    if (kind === 'camera') return tNav('deviceTypeCamera', '摄像头', 'Camera');
    return kind.slice(0, 1).toUpperCase() + kind.slice(1);
  }

  function groupDevicesByType(list) {
    const map = new Map();
    for (const kind of BUILTIN_DEVICE_TYPES) map.set(kind, []);
    for (const device of list) {
      const kind = normalizeKind(device);
      if (!map.has(kind)) map.set(kind, []);
      map.get(kind).push(device);
    }
    return [...map.entries()].map(([kind, items]) => ({ kind, items }));
  }

  function renderSection({ createSidebarSection, createSidebarAddButton, renderSessions } = {}) {
    if (typeof createSidebarSection !== 'function') return null;
    if (typeof renderSessions === 'function') sidebarRenderFn = renderSessions;
    const { section, header } = createSidebarSection({
      key: 'devices',
      className: 'devices-section',
      icon: createDeviceIcon(),
      collapsed: sectionCollapsed,
      count: devices.length,
      setCollapsed: (value) => { sectionCollapsed = Boolean(value); },
    });
    if (typeof createSidebarAddButton === 'function') {
      header.appendChild(createSidebarAddButton(tNav('addDevice', '接入新外设', 'Add device'), (e) => {
        e.stopPropagation();
        closeMobileSidebarIfOpen();
        open({ focusSetup: true });
      }));
    }
    if (!sectionCollapsed) {
      const list = createEl('div', 'sidebar-device-list');
      const en = isEnglish();
      for (const { kind, items } of groupDevicesByType(devices)) {
        const onlineCount = items.filter((d) => getDevicePresence(d) === 'online').length;
        const expanded = items.length > 0 && !collapsedTypes.has(kind);
        const typeLabel = getDeviceTypeLabel(kind);

        const group = createEl('div', `sidebar-device-type-group${expanded ? ' is-expanded' : ''}`);
        group.dataset.deviceType = kind;

        const row = createEl('div', 'sidebar-device-type-row');
        const chevBtn = createEl('button', 'sidebar-device-type-chev');
        chevBtn.type = 'button';
        chevBtn.disabled = items.length === 0;
        chevBtn.setAttribute('aria-expanded', String(expanded));
        const chevTitle = tNav(expanded ? 'collapse' : 'expand', expanded ? '收起{0}' : '展开{0}', expanded ? 'Collapse {0}' : 'Expand {0}', typeLabel);
        chevBtn.title = chevTitle;
        chevBtn.setAttribute('aria-label', chevTitle);
        chevBtn.appendChild(createChevronIcon());
        const toggleTypeCollapse = () => {
          if (collapsedTypes.has(kind)) collapsedTypes.delete(kind);
          else collapsedTypes.add(kind);
          updateSidebarTrigger();
        };
        chevBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          if (items.length === 0) return;
          toggleTypeCollapse();
        });

        const typeBtn = createEl('button', 'sidebar-device-type-btn');
        typeBtn.type = 'button';
        typeBtn.dataset.deviceTypeTrigger = kind;
        if (items.length > 0) typeBtn.setAttribute('aria-expanded', String(expanded));
        const iconEl = kind === 'camera' ? createCameraIcon() : createDeviceIcon();
        iconEl.classList.add('sidebar-device-type-icon');
        const countEl = createEl('span', `sidebar-device-type-count${onlineCount > 0 ? ' is-online' : ''}`, String(items.length));
        if (onlineCount > 0) {
          const onlineDot = createEl('span', 'sidebar-device-type-dot');
          onlineDot.setAttribute('aria-hidden', 'true');
          typeBtn.append(iconEl, createEl('span', 'sidebar-device-type-name', typeLabel), onlineDot, countEl);
        } else {
          typeBtn.append(iconEl, createEl('span', 'sidebar-device-type-name', typeLabel), countEl);
        }
        typeBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          if (items.length > 0) { toggleTypeCollapse(); return; }
          closeMobileSidebarIfOpen();
          open({ kind, focusSetup: true });
        });

        row.append(chevBtn, typeBtn);
        group.appendChild(row);

        if (expanded) {
          const instances = createEl('div', 'sidebar-device-instances');
          for (const device of items) {
            const { presence, sidebar: metaLabel, title: presenceTitle } = window.DeviceWorkspaceUi.getPresenceLabels(device, en);
            const itemRow = createEl('button', `sidebar-device-row is-${presence}`);
            itemRow.type = 'button';
            itemRow.dataset.deviceId = String(device.deviceId || '');
            if (presenceTitle) itemRow.title = presenceTitle;
            const dot = createEl('span', 'sidebar-device-dot');
            dot.setAttribute('aria-hidden', 'true');
            const name = createEl('span', 'sidebar-device-name', device.displayName || device.name || device.deviceId);
            const meta = createEl('span', 'sidebar-device-meta', metaLabel);
            itemRow.append(dot, name, meta);
            itemRow.addEventListener('click', (e) => {
              e.stopPropagation();
              closeMobileSidebarIfOpen();
              open({ kind, deviceId: device.deviceId });
            });
            instances.appendChild(itemRow);
          }
          group.appendChild(instances);
        }
        list.appendChild(group);
      }
      section.appendChild(list);
    }
    return section;
  }

  function updateSidebarTrigger() {
    if (typeof sidebarRenderFn === 'function') sidebarRenderFn();
  }

  const isLoggedIn = () => Boolean(getEls().appView && !getEls().appView.classList.contains('hidden'));

  function normalizeHosts(raw) {
    if (!Array.isArray(raw)) return [];
    const seen = new Set(), out = [];
    for (const h of raw) {
      const hostId = String(h?.hostId || h?.id || '').trim();
      if (!hostId || seen.has(hostId)) continue;
      seen.add(hostId);
      const rawAdapter = String(h?.adapterType || h?.adapter || h?.cliType || h?.runtime || '').trim().toLowerCase();
      const runtimeTag = rawAdapter.includes('dsh') ? 'DSH' : (rawAdapter.includes('copilot') ? 'Copilot' : '');
      const rawOs = String(h?.osPlatform || h?.osDistro || h?.platform || h?.os || '').trim().toLowerCase();
      const osTag = rawOs.includes('win') ? 'Windows' : (rawOs.includes('linux') || rawOs.includes('ubuntu') ? 'Linux' : (rawOs.includes('darwin') || rawOs.includes('mac') ? 'macOS' : ''));
      const displayName = String(h?.displayName || h?.alias || '').trim() || hostId;
      const models = Array.isArray(h?.models)
        ? h.models.map((m) => (typeof m === 'string'
          ? { id: m.trim(), label: m.trim() }
          : { id: String(m?.id || m?.name || '').trim(), label: String(m?.label || m?.name || m?.id || '').trim() }))
          .filter((m) => m.id)
        : [];
      out.push({ hostId, displayName, runtimeTag, osTag, online: Boolean(h?.online), models });
    }
    return out.sort((a, b) => Number(b.online) - Number(a.online) || a.displayName.localeCompare(b.displayName));
  }

  function normalizeSessions(raw) {
    if (!Array.isArray(raw)) return [];
    const seen = new Set(), out = [];
    for (const item of raw) {
      if (!item || item.archived || item.status === 'archived') continue;
      if (item.workOrderId) continue;
      const title = String(item.title || item.alias || '').trim();
      if (/^\[派单\]/.test(title)) continue;
      const sessionId = String(item.sessionId || item.id || '').trim();
      if (!sessionId || seen.has(sessionId)) continue;
      seen.add(sessionId);
      const hostId = String(item.hostId || '').trim();
      out.push({ sessionId, hostId, title: title || sessionId });
      if (out.length >= MAX_SESSIONS) break;
    }
    return out;
  }

  const getFixtureSessions = () => normalizeSessions(window.uxFixture?.state?.sessions);
  const getFixtureHosts = () => normalizeHosts(window.uxFixture?.state?.hosts);
  const normSpeechChoice = (raw, fb) => { const r = String(raw || fb || 'auto').trim().toLowerCase(); return (r === 'azure' || r === 'volcengine' || r === 'auto') ? r : 'auto'; };
  const resolveSpeechProvider = (d) => normSpeechChoice(d?.speechProvider, speechCapabilities?.defaultProvider);
  const resolveAsrProvider = (d) => normSpeechChoice(d?.asrProvider, resolveSpeechProvider(d));
  const resolveTtsProvider = (d) => normSpeechChoice(d?.ttsProvider, resolveSpeechProvider(d));
  const ENGINE_LABELS = { 'azure-ws': 'Azure 流式 WS', 'azure-fast': 'Azure Fast', azure: 'Azure', volcengine: '火山豆包', auto: '自动' };
  const formatEngineLabel = (raw) => ENGINE_LABELS[String(raw || '').trim().toLowerCase()] || String(raw || '').trim() || '自动';
  const getBoundSessionId = (d) => { const id = d?.computeBinding?.sessionId || d?.activeSession?.sessionId || d?.boundSessionId || d?.sessionId; return typeof id === 'string' ? id.trim() : ''; };
  const getComputeBinding = (d) => {
    const dr = draftBindings.get(d?.deviceId), sv = d?.computeBinding || {};
    const rawPolicy = String(dr ? dr.toolPolicy : (d?.toolPolicy || sv.toolPolicy || '')).trim().toLowerCase();
    const toolPolicy = rawPolicy === 'full_with_approval' ? 'full_with_approval' : 'safe_readonly';
    return { hostId: dr ? dr.hostId : String(sv.hostId || ''), sessionId: dr ? dr.sessionId : getBoundSessionId(d), model: dr ? dr.model : String(sv.model || ''), reasoningEffort: dr ? dr.reasoningEffort : String(sv.reasoningEffort || ''), contextTier: dr ? dr.contextTier : String(sv.contextTier || ''), toolPolicy };
  };
  function getActiveSessionId() {
    const f = window.uxFixture?.state?.activeSessionId;
    if (typeof f === 'string' && f.trim()) return f.trim();
    try { const u = new URLSearchParams(window.location.search).get('session'); if (u?.trim()) return u.trim(); } catch { /* ignore */ }
    return document.querySelector('.session-item.active[data-session-id]')?.getAttribute('data-session-id')?.trim() || '';
  }
  function buildSafeStageUrl(lanUrl) {
    if (typeof lanUrl !== 'string' || !lanUrl.trim()) return '';
    try { const p = new URL(lanUrl.trim()); return (p.protocol === 'http:' || p.protocol === 'https:') ? `${p.origin}${p.pathname.replace(/\/+$/, '')}/stage` : ''; } catch { return ''; }
  }
  const getHardwareCount = (d) => window.DeviceWorkspaceUi?.getHardwareCount?.(d) ?? 0;
  function getWerewolfRound(d) { const r = Number(d?.werewolf?.active ? (d.werewolf.round || 1) : d?.werewolfRound); return Number.isFinite(r) && r > 0 ? r : 0; }
  function setFeedback(text, kind) {
    feedbackText = text || ''; feedbackKind = kind || '';
    if (feedbackTimer) { clearTimeout(feedbackTimer); feedbackTimer = null; }
    renderPopover();
    if (feedbackText) {
      feedbackTimer = setTimeout(() => { feedbackText = ''; feedbackKind = ''; feedbackTimer = null; renderPopover(); }, 4000);
    }
  }

  function updateTriggerButton() {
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
      if (res.ok && action === 'set_speech_provider') {
        if (payload?.provider) device.speechProvider = payload.provider;
        if (payload?.asrProvider || payload?.provider) device.asrProvider = payload.asrProvider || payload.provider;
        if (payload?.ttsProvider || payload?.provider) device.ttsProvider = payload.ttsProvider || payload.provider;
        if (payload?.voice !== undefined) device.speechVoice = String(payload.voice || '');
      } else if (res.ok && action === 'set_relay_mode' && payload?.mode) {
        device.relayMode = payload.mode === 'cloud' ? 'cloud' : 'lan';
        device.preferredRelayHostId = device.relayMode === 'cloud' ? '' : String(payload.relayHostId || '');
      } else if (res.ok && action === 'bind_session' && payload?.sessionId) {
        const matched = sessions.find((s) => s.sessionId === payload.sessionId);
        device.activeSession = { sessionId: payload.sessionId, alias: matched?.title || payload.sessionId };
        if (device.computeBinding) device.computeBinding.sessionId = payload.sessionId;
        draftBindings.delete(device.deviceId);
      } else if (res.ok && action === 'bind_compute') {
        const appliedPolicy = payload?.toolPolicy === 'full_with_approval' ? 'full_with_approval' : 'safe_readonly';
        device.computeBinding = {
          hostId: String(payload?.hostId || ''),
          sessionId: String(payload?.sessionId || ''),
          model: String(payload?.model || ''),
          reasoningEffort: String(payload?.reasoningEffort || ''),
          contextTier: String(payload?.contextTier || ''),
          toolPolicy: appliedPolicy,
        };
        device.toolPolicy = appliedPolicy;
        if (payload?.sessionId) {
          const matched = sessions.find((s) => s.sessionId === payload.sessionId);
          device.activeSession = { sessionId: payload.sessionId, alias: matched?.title || payload.sessionId };
        } else {
          device.activeSession = null;
        }
        draftBindings.delete(device.deviceId);
      }
      setFeedback(res.ok ? successLabel : (data?.error || `指令失败 (${res.status})`), res.ok ? 'ok' : 'error');
    } catch {
      setFeedback('网络错误，未能发送指令', 'error');
    } finally {
      isBusy = false;
      renderPopover();
    }
  }

  async function deleteDeviceById(device) {
    if (isBusy || !device?.deviceId) return;
    isBusy = true;
    renderPopover();
    try {
      const res = await fetch(`/api/devices/${encodeURIComponent(device.deviceId)}`, { method: 'DELETE', credentials: 'same-origin' });
      const data = await res.json().catch(() => null);
      pendingDeleteDeviceId = '';
      if (res.ok) {
        devices = devices.filter((d) => d.deviceId !== device.deviceId);
        draftBindings.delete(device.deviceId);
        if (activeFilterDeviceId === device.deviceId) activeFilterDeviceId = '';
        updateTriggerButton();
        setFeedback(`已删除外设「${device.displayName || device.deviceId}」`, 'ok');
      } else {
        setFeedback(data?.error || `删除失败 (${res.status})`, 'error');
      }
    } catch {
      pendingDeleteDeviceId = '';
      setFeedback('网络错误，未能删除外设', 'error');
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

  function makeSelect(attr, ariaLabel, options, value, onChange) {
    const sel = createEl('select', 'device-select');
    sel.setAttribute(attr, '');
    sel.setAttribute('aria-label', ariaLabel);
    sel.disabled = isBusy;
    for (const [val, lbl, disabled] of options) sel.appendChild(makeOption(val, lbl, Boolean(disabled)));
    if (value !== undefined && value !== null) sel.value = value;
    if (onChange) sel.addEventListener('change', () => onChange(sel.value, sel));
    return sel;
  }

  function buildConfigSection(device) {
    const grid = createEl('div', 'device-config-grid');
    const isCamera = isCameraDevice(device);
    const allSessions = sessions.length > 0 ? sessions.slice() : getFixtureSessions();
    const allHosts = hosts.length > 0 ? hosts.slice() : getFixtureHosts();

    if (isCamera) {
      const boundId = getBoundSessionId(device);
      const list = allSessions.slice();
      if (boundId && !list.some((s) => s.sessionId === boundId)) {
        list.unshift({ sessionId: boundId, title: String(device?.activeSession?.alias || boundId).trim() || boundId });
      }
      const opts = list.length ? list.map((s) => [s.sessionId, s.title || s.sessionId]) : [['', '暂无可用会话', true]];
      const sessionSelect = makeSelect('data-device-session-select', '绑定会话', opts, boundId);
      const bindBtn = makeActionBtn('绑定', false, () => {
        if (!sessionSelect.value) { setFeedback('请选择要绑定的会话', 'error'); return; }
        sendCommand(device, 'bind_session', { sessionId: sessionSelect.value }, '已发送绑定指令');
      });
      bindBtn.classList.add('device-config-btn');
      if (list.length === 0) bindBtn.disabled = true;
      const sessionRow = createEl('div', 'device-config-row');
      sessionRow.append(createEl('span', 'device-config-label', '会话'), sessionSelect, bindBtn);
      grid.appendChild(sessionRow);
      return grid;
    }

    const binding = getComputeBinding(device);
    const updateDraft = (patch) => draftBindings.set(device.deviceId, { ...getComputeBinding(device), ...patch });
    const hostList = allHosts.slice();
    if (binding.hostId && !hostList.some((h) => h.hostId === binding.hostId)) {
      hostList.unshift({ hostId: binding.hostId, displayName: binding.hostId, runtimeTag: '', osTag: '', online: false, models: [] });
    }
    const computeOpts = [['', '选择算力节点（Compute）'], ...hostList.map((h) => {
      const tags = [h.runtimeTag, h.osTag, h.online ? '在线' : '离线'].filter(Boolean).join(' · ');
      return [h.hostId, tags ? `${h.displayName} (${tags})` : h.displayName];
    })];
    const computeRow = createEl('div', 'device-config-row');
    computeRow.append(
      createEl('span', 'device-config-label', '算力'),
      makeSelect('data-device-compute-select', '算力节点', computeOpts, binding.hostId, (val) => {
        updateDraft({ hostId: val, model: '', sessionId: '' });
        renderPopover();
      }),
    );
    grid.appendChild(computeRow);

    const selectedHost = hostList.find((h) => h.hostId === binding.hostId) || null;
    const modelList = selectedHost?.models?.length ? selectedHost.models.slice() : [];
    if (binding.model && !modelList.some((m) => m.id === binding.model)) modelList.unshift({ id: binding.model, label: binding.model });
    const modelRow = createEl('div', 'device-config-row');
    modelRow.append(
      createEl('span', 'device-config-label', '模型'),
      makeSelect('data-device-model-select', '模型', [['', '跟随节点默认模型'], ...modelList.map((m) => [m.id, m.label || m.id])], binding.model, (val) => updateDraft({ model: val })),
    );
    grid.appendChild(modelRow);

    const reasonWrap = createEl('div', 'device-config-half');
    reasonWrap.append(
      createEl('span', 'device-config-label', '推理'),
      makeSelect('data-device-reasoning-select', '推理深度', [['', '默认'], ['none', '关闭 (None)'], ['low', 'Low'], ['medium', 'Medium'], ['high', 'High'], ['xhigh', 'XHigh'], ['max', 'Max']], binding.reasoningEffort, (val) => updateDraft({ reasoningEffort: val })),
    );
    const ctxWrap = createEl('div', 'device-config-half');
    ctxWrap.append(
      createEl('span', 'device-config-label', '窗口'),
      makeSelect('data-device-context-select', '上下文窗口', [['', '默认'], ['default', '标准'], ['long_context', '长上下文 (1M)']], binding.contextTier, (val) => updateDraft({ contextTier: val })),
    );
    const tuningRow = createEl('div', 'device-config-row device-config-split');
    tuningRow.append(reasonWrap, ctxWrap);
    grid.appendChild(tuningRow);

    const policyRow = createEl('div', 'device-config-row');
    policyRow.append(
      createEl('span', 'device-config-label', '权限'),
      makeSelect('data-device-tool-policy-select', '工具权限', [['safe_readonly', '安全只读（默认，防语音误触）'], ['full_with_approval', '完整能力（高风险需审批）']], binding.toolPolicy, (val) => {
        const hadDraft = draftBindings.has(device.deviceId);
        const cur = { ...getComputeBinding(device), toolPolicy: val };
        if (!hadDraft && (cur.hostId || cur.sessionId)) {
          sendCommand(device, 'bind_compute', { hostId: cur.hostId, sessionId: cur.sessionId, model: cur.model, reasoningEffort: cur.reasoningEffort, contextTier: cur.contextTier, toolPolicy: cur.toolPolicy }, '已切换工具权限');
        } else {
          updateDraft({ toolPolicy: val });
        }
      }),
    );
    grid.appendChild(policyRow);

    const filteredSessions = binding.hostId ? allSessions.filter((s) => !s.hostId || s.hostId === binding.hostId) : allSessions.slice();
    const boundId = binding.sessionId;
    if (boundId && !filteredSessions.some((s) => s.sessionId === boundId)) {
      filteredSessions.unshift({ sessionId: boundId, title: String(device?.activeSession?.alias || boundId).trim() || boundId });
    }
    const applyBtn = makeActionBtn('应用配置', true, () => {
      const cur = getComputeBinding(device);
      if (!cur.hostId && !cur.sessionId) { setFeedback('请先选择算力节点或会话', 'error'); return; }
      sendCommand(device, 'bind_compute', { hostId: cur.hostId, sessionId: cur.sessionId, model: cur.model, reasoningEffort: cur.reasoningEffort, contextTier: cur.contextTier, toolPolicy: cur.toolPolicy }, '已下发算力大脑配置');
    });
    applyBtn.classList.add('device-config-btn');
    const sessionRow = createEl('div', 'device-config-row');
    sessionRow.append(
      createEl('span', 'device-config-label', '会话'),
      makeSelect('data-device-session-select', '绑定会话（可选）', [['', '自动（跟随该算力，可选）'], ...filteredSessions.map((s) => [s.sessionId, s.title || s.sessionId])], boundId, (val) => updateDraft({ sessionId: val })),
      applyBtn,
    );
    grid.appendChild(sessionRow);

    const azureOff = speechCapabilities?.providers?.azure?.configured === false ? ' · 未配置' : '';
    const volcOff = speechCapabilities?.providers?.volcengine?.configured === false ? ' · 未配置' : '';
    const activeAsr = resolveAsrProvider(device), activeTts = resolveTtsProvider(device), activeVoice = String(device?.speechVoice || '').trim();
    const mkRow = (label, attr, aria, opts, val, onChange) => { const r = createEl('div', 'device-config-row'); r.append(createEl('span', 'device-config-label', label), makeSelect(attr, aria, opts, val, onChange)); return r; };
    grid.appendChild(mkRow('ASR', 'data-device-asr-select', 'ASR 语音识别提供方', [['auto', '自动 (Azure 流式优先)'], ['azure', `Azure (流式+Fast)${azureOff}`], ['volcengine', `火山豆包 BigModel${volcOff}`]], activeAsr, (val) => sendCommand(device, 'set_speech_provider', { asrProvider: val, ttsProvider: activeTts }, '已下发 ASR 识别引擎切换指令')));
    grid.appendChild(mkRow('TTS', 'data-device-tts-select', 'TTS 语音合成提供方', [['auto', '自动 (主备降级)'], ['azure', `Azure Speech${azureOff}`], ['volcengine', `火山豆包语音${volcOff}`]], activeTts, (val) => sendCommand(device, 'set_speech_provider', { asrProvider: activeAsr, ttsProvider: val, voice: '' }, '已下发 TTS 合成引擎切换指令')));
    const azureVoices = Array.isArray(speechCapabilities?.providers?.azure?.voices) ? speechCapabilities.providers.azure.voices : [];
    const volcVoices = Array.isArray(speechCapabilities?.providers?.volcengine?.voices) ? speechCapabilities.providers.volcengine.voices : [];
    const voiceChoices = activeTts === 'azure' ? azureVoices.map((v) => [v.id, v.label || v.id]) : (activeTts === 'volcengine' ? volcVoices.map((v) => [v.id, v.label || v.id]) : [...azureVoices.map((v) => [v.id, `Azure · ${v.label || v.id}`]), ...volcVoices.map((v) => [v.id, `火山 · ${v.label || v.id}`])]);
    if (activeVoice && !voiceChoices.some(([id]) => id === activeVoice)) voiceChoices.unshift([activeVoice, activeVoice]);
    grid.appendChild(mkRow('音色', 'data-device-voice-select', 'TTS 音色', [['', '默认音色'], ...voiceChoices], activeVoice, (val) => sendCommand(device, 'set_speech_provider', { asrProvider: activeAsr, ttsProvider: activeTts, voice: val }, '已下发音色切换指令')));

    const relayRow = window.DeviceWorkspaceUi?.buildRelayModeRow?.(device, {
      isBusy,
      onChange: (mode, relayHostId = '') => sendCommand(
        device, 'set_relay_mode', { mode, relayHostId },
        mode === 'cloud' ? '已切换为云端中继（备选）' : (relayHostId ? `已指定 LAN 中继：${relayHostId}` : '已切换为局域网优先（默认）'),
      ),
    });
    if (relayRow) grid.appendChild(relayRow);

    const volRow = window.DeviceWorkspaceUi?.buildVolumeRow?.(device, { isBusy, onChange: (v) => sendCommand(device, 'set_volume', { volume: v }, `已下发音量调整 (${v}%)`) });
    if (volRow) grid.appendChild(volRow);
    return grid;
  }

  function renderDeviceCard(device) {
    const isCamera = isCameraDevice(device);
    const card = createEl('div', 'device-card');
    const head = createEl('div', 'device-card-head');
    head.appendChild(createEl('span', 'device-name', device.displayName || device.name || device.deviceId));

    const badges = createEl('div', 'device-badges');
    const { presence, badge: statusText, hardware: hwLabel } = window.DeviceWorkspaceUi.getPresenceLabels(device, false);
    badges.appendChild(createEl('span', `device-pill is-${presence}`, statusText));
    badges.appendChild(createEl('span', 'device-pill', hwLabel));
    if (!isCamera && device.activeRelay?.online) badges.appendChild(createEl('span', 'device-pill', `LAN · ${String(device.activeRelay.displayName || device.activeRelay.hostId || 'LAN').trim()}`));
    if (device.version) badges.appendChild(createEl('span', 'device-pill is-version', `v${String(device.version).replace(/^v/i, '')}`));
    if (!isCamera && device.cachedFirmware?.version) {
      const fwVer = `v${String(device.cachedFirmware.version).replace(/^v/i, '')}`;
      const fwPill = createEl('span', 'device-pill is-version', `FW ${fwVer}`); fwPill.title = `局域网已缓存固件 ${fwVer}（重启小机器人自动无线升级）`; badges.appendChild(fwPill);
    }
    head.appendChild(badges);
    card.appendChild(head);

    const meta = createEl('div', 'device-meta');
    const bound = device.activeSession?.alias || device.activeSession?.sessionId
      || device.boundSessionAlias || device.sessionAlias || device.boundSessionId || device.sessionId;
    meta.appendChild(createEl('div', '', bound ? `会话：${bound}` : '未绑定会话'));
    if (!isCamera) {
      const lt = device.telemetry?.lastTurn;
      const hitAsr = lt?.asrProvider ? formatEngineLabel(lt.asrProvider) : `${formatEngineLabel(resolveAsrProvider(device))}（待对话）`;
      const hitTts = lt?.ttsProvider ? formatEngineLabel(lt.ttsProvider) : `${formatEngineLabel(resolveTtsProvider(device))}（待对话）`;
      meta.appendChild(createEl('div', '', `语音链路：ASR ${hitAsr} · TTS ${hitTts}`));
    }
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
    const isConfirmingDel = pendingDeleteDeviceId === device.deviceId;
    const delBtn = makeActionBtn(isConfirmingDel ? '确认删除' : '删除', false, () => {
      if (pendingDeleteDeviceId !== device.deviceId) {
        pendingDeleteDeviceId = device.deviceId;
        renderPopover();
        return;
      }
      deleteDeviceById(device);
    });
    delBtn.classList.add('is-danger');
    delBtn.dataset.deviceDelete = device.deviceId;
    actions.appendChild(delBtn);

    card.appendChild(actions);
    if (!isCamera) {
      const cheat = window.DeviceWorkspaceUi?.buildVoiceCommandCheatSheet?.(device);
      card.appendChild(cheat || createEl('div', 'device-voice-hint', '语音口令：「新开对话」「切到总管」「换个音色」「切换语音到火山 / Azure / 自动」'));
    }
    return card;
  }

  function buildOnboardingSection(scopeKind = '') {
    return window.DeviceWorkspaceUi?.buildOnboardingSection?.(scopeKind, {
      openByDefault: devices.length === 0 || focusSetupOnOpen,
      isBusy,
      onFeedback: (msg, kind) => setFeedback(msg, kind),
    }) || createEl('div', 'device-setup-box');
  }

  function syncWorkspaceVisibility() {
    const { workspace, messagesStage, composerWrap, composer, gameRoomView } = getEls();
    if (!workspace) return;
    workspace.classList.toggle('hidden', !isOpen);
    workspace.closest('.chat-main')?.classList.toggle('is-device-workspace', isOpen);
    if (isOpen) {
      messagesStage?.classList.add('hidden');
      composerWrap?.classList.add('hidden');
      composer?.classList.add('hidden');
      gameRoomView?.classList.add('hidden');
    } else if (gameRoomView?.classList.contains('hidden') !== false) {
      messagesStage?.classList.remove('hidden');
      composerWrap?.classList.remove('hidden');
      composer?.classList.remove('hidden');
    }
  }

  async function sendWorkspaceTurn(device, sessionId, text) {
    if (isBusy || !text) return;
    isBusy = true;
    renderPopover();
    try {
      let targetSid = String(sessionId || '').trim();
      const cb = getComputeBinding(device);
      if (!targetSid && cb.hostId) {
        const cRes = await fetch('/api/sessions', {
          method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ hostId: cb.hostId, title: device.displayName || 'StackChan' }),
        });
        const cData = await cRes.json().catch(() => null);
        targetSid = String(cData?.sessionId || cData?.session?.sessionId || '').trim();
        if (targetSid) {
          device.activeSession = { sessionId: targetSid, alias: device.displayName || 'StackChan' };
          await fetch(`/api/devices/${encodeURIComponent(device.deviceId)}/command`, {
            method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'bind_session', payload: { sessionId: targetSid } }),
          }).catch(() => {});
        }
      }
      if (!targetSid) { setFeedback('请先在右侧选择算力节点或绑定会话', 'error'); return; }
      const res = await fetch(`/api/sessions/${encodeURIComponent(targetSid)}/turns`, {
        method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: text, executionMode: cb.toolPolicy === 'full_with_approval' ? 'hitl' : 'readonly', ...(cb.model ? { model: cb.model } : {}), ...(cb.reasoningEffort ? { reasoningEffort: cb.reasoningEffort } : {}), ...(cb.contextTier ? { contextTier: cb.contextTier } : {}) }),
      });
      if (!res.ok) { setFeedback(`发送失败 (${res.status})`, 'error'); return; }
      setFeedback('已发送到对话，Agent 正在处理…', 'ok');
      await window.DeviceWorkspaceUi?.loadSessionFeed(targetSid, { force: true });
    } catch { setFeedback('网络错误，未能发送消息', 'error'); }
    finally { isBusy = false; renderPopover(); }
  }

  function renderPopover() {
    const { workspace, popover } = getEls();
    if (!workspace || !popover) return;
    syncWorkspaceVisibility();
    if (!isOpen) return;

    const visibleDevices = activeFilterDeviceId
      ? devices.filter((d) => d.deviceId === activeFilterDeviceId)
      : (activeFilterKind ? devices.filter((d) => normalizeKind(d) === activeFilterKind) : devices);
    const titleSuffix = activeFilterDeviceId
      ? (visibleDevices[0]?.displayName || visibleDevices[0]?.name || activeFilterDeviceId)
      : (activeFilterKind ? getDeviceTypeLabel(activeFilterKind) : '');

    const frag = document.createDocumentFragment();
    const header = createEl('div', 'device-popover-header');
    header.appendChild(createEl('span', 'device-popover-title', titleSuffix ? `外设工作台 · ${titleSuffix}` : '外设工作台'));

    const headActions = createEl('div', 'device-popover-head-actions');
    if (activeFilterDeviceId || activeFilterKind) {
      const allBtn = createEl('button', 'device-popover-icon-btn', '全部');
      allBtn.type = 'button';
      allBtn.addEventListener('click', () => { activeFilterDeviceId = ''; activeFilterKind = ''; renderPopover(); });
      headActions.appendChild(allBtn);
    }
    const refreshBtn = createEl('button', 'device-popover-icon-btn', '刷新');
    refreshBtn.type = 'button';
    refreshBtn.addEventListener('click', () => { window.DeviceWorkspaceUi?.clearCache(); refresh(); });
    const closeBtn = createEl('button', 'device-popover-icon-btn', '返回聊天');
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', '关闭外设工作台');
    closeBtn.addEventListener('click', close);
    headActions.append(refreshBtn, closeBtn);
    header.appendChild(headActions);
    frag.appendChild(header);

    const fb = createEl('div', feedbackText ? `device-feedback ${feedbackKind === 'error' ? 'is-error' : 'is-ok'}` : 'device-feedback hidden', feedbackText);
    fb.setAttribute('role', 'status');
    frag.appendChild(fb);

    const onboardingKind = activeFilterKind || (activeFilterDeviceId && visibleDevices[0] ? normalizeKind(visibleDevices[0]) : '');
    if (visibleDevices.length === 0) {
      const list = createEl('div', 'device-list');
      list.appendChild(createEl('div', 'device-empty device-onboarding-card',
        activeFilterKind
          ? `暂无在线 ${getDeviceTypeLabel(activeFilterKind)} — 可在下方复制 Agent 自助接入 Prompt 添加多台设备`
          : '暂无在线外设 — 支持接入多台 StackChan 机器人、USB/山狗/笔记本摄像头与联动副屏'));
      list.appendChild(buildOnboardingSection(onboardingKind));
      frag.appendChild(list);
    } else {
      const grid = createEl('div', 'dw-grid');
      const primaryDevice = visibleDevices[0];
      if (window.DeviceWorkspaceUi?.renderLivePane) {
        const sid = getBoundSessionId(primaryDevice);
        const sLabel = primaryDevice.activeSession?.alias || sessions.find((s) => s.sessionId === sid)?.title || sid;
        grid.appendChild(window.DeviceWorkspaceUi.renderLivePane(primaryDevice, {
          isCamera: isCameraDevice(primaryDevice),
          sessionId: sid,
          sessionLabel: sLabel,
          isBusy,
          onRefreshFeed: (id, o = {}) => { if (o.fromCache) renderPopover(); else window.DeviceWorkspaceUi.loadSessionFeed(id, { force: true }).then(() => renderPopover()); },
          onSendMessage: (dev, id, text) => sendWorkspaceTurn(dev, id, text),
          onSpeakText: (dev, text) => sendCommand(dev, 'speak', { text, emotion: 'happy' }, '已发送语音播报指令'),
          onCapture: (dev) => { const curSid = getBoundSessionId(dev) || getActiveSessionId(); sendCommand(dev, 'capture_photo', curSid ? { sessionId: curSid, uploadToHub: true } : { uploadToHub: true }, '已发送拍照指令'); },
          onOpenInChat: (id) => { close(); document.querySelector(`.session-item[data-session-id="${CSS.escape(id)}"]`)?.click(); },
        }));
      }
      const configPane = createEl('div', 'device-list dw-config-pane');
      for (const device of visibleDevices) configPane.appendChild(renderDeviceCard(device));
      configPane.appendChild(buildOnboardingSection(onboardingKind));
      grid.appendChild(configPane);
      frag.appendChild(grid);
    }
    popover.replaceChildren(frag);
  }

  async function fetchJsonSilent(url) {
    try { const res = await fetch(url, { credentials: 'same-origin' }); return res.ok ? await res.json() : null; } catch { return null; }
  }

  async function refresh() {
    const [devData, capData, sessData, hostData] = await Promise.all([
      fetchJsonSilent('/api/devices'), fetchJsonSilent('/api/speech/capabilities'),
      fetchJsonSilent('/api/sessions'), fetchJsonSilent('/api/hosts'),
    ]);
    if (devData) devices = Array.isArray(devData.devices) ? devData.devices : [];
    if (capData?.providers && typeof capData.providers === 'object') {
      speechCapabilities = {
        defaultProvider: typeof capData.defaultProvider === 'string' ? capData.defaultProvider : 'auto',
        providers: {
          azure: { configured: Boolean(capData.providers.azure?.configured), voices: Array.isArray(capData.providers.azure?.voices) ? capData.providers.azure.voices : [] },
          volcengine: { configured: Boolean(capData.providers.volcengine?.configured), voices: Array.isArray(capData.providers.volcengine?.voices) ? capData.providers.volcengine.voices : [] },
        },
      };
    }
    const remote = normalizeSessions(Array.isArray(sessData) ? sessData : sessData?.sessions);
    sessions = remote.length > 0 ? remote : (getFixtureSessions().length > 0 ? getFixtureSessions() : sessions);
    const remoteHosts = normalizeHosts(Array.isArray(hostData) ? hostData : hostData?.hosts);
    hosts = remoteHosts.length > 0 ? remoteHosts : (getFixtureHosts().length > 0 ? getFixtureHosts() : hosts);
    updateTriggerButton();
    if (isOpen) renderPopover();
    return devices;
  }

  function open(opts = {}) {
    isOpen = true;
    focusSetupOnOpen = Boolean(opts?.focusSetup);
    activeFilterKind = typeof opts?.kind === 'string' ? opts.kind.trim().toLowerCase() : '';
    activeFilterDeviceId = typeof opts?.deviceId === 'string' ? opts.deviceId.trim() : '';
    renderPopover();
    refresh();
  }

  function close() {
    if (!isOpen) return;
    isOpen = false; focusSetupOnOpen = false; activeFilterKind = ''; activeFilterDeviceId = ''; pendingDeleteDeviceId = '';
    renderPopover();
  }

  function init() {
    document.getElementById('session-list')?.addEventListener('click', (e) => {
      if (isOpen && e.target && !e.target.closest?.('.devices-section')) close();
    });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && isOpen) close(); });
    if (isLoggedIn()) refresh();
    setInterval(() => { if (isLoggedIn() && !document.hidden) refresh(); }, POLL_INTERVAL_MS);
  }

  window.DeviceControlUi = {
    refresh, open, close, renderSection, getDevices: () => devices.slice(),
    buildStackChanSetupPrompt: (...a) => window.DeviceWorkspaceUi?.buildStackChanSetupPrompt?.(...a) || '',
    buildCameraSetupPrompt: (...a) => window.DeviceWorkspaceUi?.buildCameraSetupPrompt?.(...a) || '',
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();
})();

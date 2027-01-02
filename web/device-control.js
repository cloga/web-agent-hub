(() => {
  'use strict';

  const POLL_INTERVAL_MS = 30000;
  const MAX_SESSIONS = 30;
  const BUILTIN_DEVICE_TYPES = ['stackchan', 'camera'];
  let devices = [], sessions = [], hosts = [], speechCapabilities = null;
  let isOpen = false, isBusy = false, focusSetupOnOpen = false, refreshSeq = 0, inFlightRefresh = null;
  let canManageOwner = false;
  let auditSessions = [];
  let sectionCollapsed = window.HubWorkspaceShell?.initialSectionCollapsed?.('devices', true) ?? true;
  let activeFilterKind = '', activeFilterDeviceId = '', pendingDeleteDeviceId = '';
  let activeChatSessionId = null, selectedDeviceId = '', sessionDrawerDeviceId = '';
  const collapsedTypes = new Set(), draftBindings = new Map(), activeDeviceTabs = new Map();
  const STACKCHAN_TABS = Object.freeze([{ id: 'quick', label: '常用' }, { id: 'config', label: '大脑与语音' }, { id: 'voiceprint', label: '声纹' }, { id: 'diag', label: '诊断' }]);
  const getDeviceTab = (deviceId) => activeDeviceTabs.get(deviceId) || 'quick';
  let feedbackText = '', feedbackKind = '', feedbackTimer = null;
  let sidebarRenderFn = null, selectSessionFn = null;
  const getEls = () => ({
    appView: document.getElementById('app-view'), workspace: document.getElementById('device-workspace-view'),
    popover: document.getElementById('device-control-popover'), sessionBar: document.getElementById('device-session-bar'),
    messagesStage: document.getElementById('messages-stage'), composerWrap: document.getElementById('composer-wrap'),
    composer: document.querySelector('.composer'), gameRoomView: document.getElementById('game-room-view'),
  });

  const normalizeKind = (device) => String(device?.kind || 'stackchan').trim().toLowerCase() || 'stackchan';
  const isCameraDevice = (device) => normalizeKind(device) === 'camera';
  const getDevicePresence = (device) => window.DeviceWorkspaceUi?.getDevicePresence?.(device) || (!device?.online ? 'offline' : 'standby');

  const createDeviceIcon = () => window.DeviceWorkspaceUi.createDeviceIcon();
  const createCameraIcon = () => window.DeviceWorkspaceUi.createCameraIcon();
  const createChevronIcon = () => window.DeviceWorkspaceUi.createChevronIcon();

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
    if (kind === 'mobile_robot') return tNav('deviceTypeRover', '智能小车', 'Mobile Robot');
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

  function setCollapsed(v) { sectionCollapsed = Boolean(v); if (!sectionCollapsed && devices.length === 0 && isLoggedIn() && !inFlightRefresh) void refresh(); }

  function renderSection({ createSidebarSection, createSidebarAddButton, renderSessions, selectSession, activeSession } = {}) {
    if (typeof createSidebarSection !== 'function') return null;
    if (typeof renderSessions === 'function') sidebarRenderFn = renderSessions;
    if (typeof selectSession === 'function') selectSessionFn = selectSession;
    const activeDevice = getSelectedDevice(Boolean(activeSession), activeSession);
    const { section, header } = createSidebarSection({
      key: 'devices', className: 'devices-section', icon: createDeviceIcon(),
      collapsed: sectionCollapsed, count: devices.length, hasActive: isOpen || Boolean(activeDevice),
      setCollapsed,
    });
    if (typeof createSidebarAddButton === 'function') {
      header.appendChild(createSidebarAddButton(tNav('addDevice', '接入新外设', 'Add device'), (e) => {
        e.stopPropagation(); closeMobileSidebarIfOpen(); open({ focusSetup: true });
      }));
    }
    if (!sectionCollapsed) {
      const list = createEl('div', 'sidebar-device-list'), en = isEnglish();
      for (const { kind, items } of groupDevicesByType(devices)) {
        const onlineCount = items.filter((d) => getDevicePresence(d) === 'online').length;
        const expanded = items.length > 0 && !collapsedTypes.has(kind);
        const typeLabel = getDeviceTypeLabel(kind);
        const group = createEl('div', `sidebar-device-type-group${expanded ? ' is-expanded' : ''}`);
        group.dataset.deviceType = kind;
        const typeHasCollapsedActive = Boolean(!expanded && activeDevice && normalizeKind(activeDevice) === kind);
        const row = createEl('div', `sidebar-device-type-row${typeHasCollapsedActive ? ' has-collapsed-active' : ''}`);
        const chevBtn = createEl('button', 'sidebar-device-type-chev');
        chevBtn.type = 'button'; chevBtn.disabled = items.length === 0; chevBtn.setAttribute('aria-expanded', String(expanded));
        const chevTitle = tNav(expanded ? 'collapse' : 'expand', expanded ? '收起{0}' : '展开{0}', expanded ? 'Collapse {0}' : 'Expand {0}', typeLabel);
        chevBtn.title = chevTitle; chevBtn.setAttribute('aria-label', chevTitle); chevBtn.appendChild(createChevronIcon());
        const toggleTypeCollapse = () => {
          if (collapsedTypes.has(kind)) collapsedTypes.delete(kind);
          else collapsedTypes.add(kind);
          updateSidebarTrigger();
        };
        chevBtn.addEventListener('click', (e) => { e.stopPropagation(); if (items.length > 0) toggleTypeCollapse(); });
        const typeBtn = createEl('button', 'sidebar-device-type-btn');
        typeBtn.type = 'button'; typeBtn.dataset.deviceTypeTrigger = kind;
        if (items.length > 0) typeBtn.setAttribute('aria-expanded', String(expanded));
        const iconEl = kind === 'camera' ? createCameraIcon() : createDeviceIcon();
        iconEl.classList.add('sidebar-device-type-icon');
        const countEl = createEl('span', `sidebar-device-type-count${onlineCount > 0 ? ' is-online' : ''}`, String(items.length));
        if (onlineCount > 0) {
          const onlineDot = createEl('span', 'sidebar-device-type-dot'); onlineDot.setAttribute('aria-hidden', 'true');
          typeBtn.append(iconEl, createEl('span', 'sidebar-device-type-name', typeLabel), onlineDot, countEl);
        } else typeBtn.append(iconEl, createEl('span', 'sidebar-device-type-name', typeLabel), countEl);
        typeBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          if (items.length > 0) { toggleTypeCollapse(); return; }
          closeMobileSidebarIfOpen(); open({ kind, focusSetup: true });
        });
        row.append(chevBtn, typeBtn); group.appendChild(row);
        if (expanded) {
          const instances = createEl('div', 'sidebar-device-instances');
          for (const device of items) {
            const { presence, sidebar: metaLabel, title: presenceTitle } = window.DeviceWorkspaceUi.getPresenceLabels(device, en);
            const itemRow = createEl('button', `sidebar-device-row is-${presence}`);
            itemRow.type = 'button'; itemRow.dataset.deviceId = String(device.deviceId || '');
            if (presenceTitle) itemRow.title = presenceTitle;
            if (activeDevice && activeDevice.deviceId === device.deviceId) itemRow.setAttribute('aria-current', 'true');
            const dot = createEl('span', 'sidebar-device-dot'); dot.setAttribute('aria-hidden', 'true');
            itemRow.append(dot, createEl('span', 'sidebar-device-name', device.displayName || device.name || device.deviceId), createEl('span', 'sidebar-device-meta', metaLabel));
            itemRow.addEventListener('click', (e) => {
              e.stopPropagation(); closeMobileSidebarIfOpen();
              if (kind === 'camera' || kind === 'mobile_robot') { open({ kind, deviceId: device.deviceId }); return; }
              const boundSid = getBoundSessionId(device);
              if (boundSid && canSelectBoundSession(boundSid)) { openBoundSession(boundSid, device.deviceId); return; }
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
      const machine = String(h?.machine || h?.hostname || '').trim();
      const models = globalThis.CloudAgentSelectors
        ? globalThis.CloudAgentSelectors.normalizeHostModels(h?.models).map((m) => ({ id: m.id, label: m.label || m.id }))
        : [];
      out.push({ hostId, displayName, machine, runtimeTag, osTag, online: Boolean(h?.online), models });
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
  const ENGINE_LABELS = { 'azure-ws': 'Azure 流式 WS', 'azure-fast': 'Azure Fast', azure: 'Azure', volcengine: '火山豆包', auto: '未指定' };
  const formatEngineLabel = (raw) => ENGINE_LABELS[String(raw || '').trim().toLowerCase()] || String(raw || '').trim() || '未指定';
  const getBoundSessionId = (d) => { const id = d?.computeBinding?.sessionId || d?.activeSession?.sessionId || d?.boundSessionId || d?.sessionId; return typeof id === 'string' ? id.trim() : ''; };
  const normSpeedPreset = (raw) => window.DeviceWorkspaceUi?.normalizeSpeedPreset?.(raw) ?? ((v) => (v === 'fast' || v === 'balanced' || v === 'deep') ? v : '')(String(raw || '').trim().toLowerCase());
  const getComputeBinding = (d) => {
    const dr = draftBindings.get(d?.deviceId), sv = d?.computeBinding || {};
    const speedPreset = normSpeedPreset(dr ? dr.speedPreset : (sv.speedPreset ?? d?.speedPreset));
    return { hostId: dr ? dr.hostId : String(sv.hostId || ''), sessionId: dr ? dr.sessionId : getBoundSessionId(d), model: dr ? dr.model : String(sv.model || ''), reasoningEffort: dr ? dr.reasoningEffort : String(sv.reasoningEffort || ''), contextTier: dr ? dr.contextTier : String(sv.contextTier || ''), toolPolicy: 'safe_readonly', speedPreset };
  };
  function getActiveSessionId() {
    if (activeChatSessionId !== null) return activeChatSessionId;
    const f = window.uxFixture?.state?.activeSessionId;
    if (typeof f === 'string' && f.trim()) return f.trim();
    try { const u = new URLSearchParams(window.location.search).get('session'); if (u?.trim()) return u.trim(); } catch { /* ignore */ }
    return document.querySelector('.session-item.active[data-session-id]')?.getAttribute('data-session-id')?.trim() || '';
  }
  function canSelectBoundSession(sessionId) {
    const sid = String(sessionId || '').trim();
    if (!sid) return false;
    const hasHandler = typeof selectSessionFn === 'function' || typeof window.uxFixture?.selectSession === 'function';
    if (!hasHandler) return false;
    return sessions.some((s) => s.sessionId === sid);
  }
  function getSelectedDevice(isMachineViewActive, activeSession) {
    if (isOpen) return activeFilterDeviceId ? (devices.find((d) => d.deviceId === activeFilterDeviceId) || null) : null;
    const sid = isMachineViewActive ? String(activeSession?.sessionId || '').trim() : '';
    if (!sid || !selectedDeviceId) return null;
    return devices.find((d) => d.deviceId === selectedDeviceId && getBoundSessionId(d) === sid) || null;
  }
  const hasActiveDevice = (isMachineViewActive, activeSession) => isOpen || Boolean(getSelectedDevice(isMachineViewActive, activeSession));
  const clearSelectedDevice = () => { selectedDeviceId = ''; };
  function openBoundSession(sessionId, deviceId = '') {
    const sid = String(sessionId || '').trim();
    if (!sid) return false;
    const navOpts = { expandTree: false, deviceSource: String(deviceId || '').trim() };
    close({ skipSidebar: true });
    if (typeof selectSessionFn === 'function') { void selectSessionFn(sid, navOpts); return true; }
    if (typeof window.uxFixture?.selectSession === 'function') { window.uxFixture.selectSession(sid, navOpts); return true; }
    const row = document.querySelector(`.session-item[data-session-id="${CSS.escape(sid)}"]`);
    if (row) { row.click(); return true; }
    return false;
  }
  function buildSafeStageUrl(lanUrl) {
    if (typeof lanUrl !== 'string' || !lanUrl.trim()) return '';
    try { const p = new URL(lanUrl.trim()); return (p.protocol === 'http:' || p.protocol === 'https:') ? `${p.origin}${p.pathname.replace(/\/+$/, '')}/stage` : ''; } catch { return ''; }
  }
  const getHardwareCount = (d) => window.DeviceWorkspaceUi?.getHardwareCount?.(d) ?? 0;
  function getWerewolfRound(d) { const r = Number(d?.werewolf?.active ? (d.werewolf.round || 1) : d?.werewolfRound); return Number.isFinite(r) && r > 0 ? r : 0; }
  const renderViews = () => { renderPopover(); renderSessionBar(); };
  function syncFeedbackNodes() {
    document.querySelectorAll('.device-feedback').forEach((el) => { el.textContent = feedbackText; el.className = feedbackText ? `device-feedback ${feedbackKind === 'error' ? 'is-error' : 'is-ok'}` : 'device-feedback hidden'; });
  }
  function setFeedback(text, kind) {
    feedbackText = text || ''; feedbackKind = kind || '';
    if (feedbackTimer) { clearTimeout(feedbackTimer); feedbackTimer = null; }
    syncFeedbackNodes();
    if (feedbackText) feedbackTimer = setTimeout(() => { feedbackText = ''; feedbackKind = ''; feedbackTimer = null; syncFeedbackNodes(); }, 4000);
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

  async function sendCommand(device, action, payload, successLabel, opts = {}) {
    const rover = normalizeKind(device) === 'mobile_robot';
    const failure = error => ({ ok: false, status: 0, commandId: '', deviceOnline: device?.online, error, data: null });
    const bypassBusy = rover && (action === 'stop' || opts.bypassBusy === true);
    if (!device?.deviceId || (isBusy && !bypassBusy)) return failure('设备不可用或忙碌中');
    if (!rover) { isBusy = true; renderViews(); }
    try {
      const res = await fetch(`/api/devices/${encodeURIComponent(device.deviceId)}/command`, {
        method: 'POST', credentials: 'same-origin', ...(rover && { signal: AbortSignal.timeout(10000) }),
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, payload }),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && action === 'set_speech_provider') {
        if (payload?.provider) device.speechProvider = payload.provider;
        if (payload?.asrProvider || payload?.provider) device.asrProvider = payload.asrProvider || payload.provider;
        if (payload?.ttsProvider || payload?.provider) device.ttsProvider = payload.ttsProvider || payload.provider;
        if (payload?.voice !== undefined) device.speechVoice = String(payload.voice || '');
        if (typeof payload?.speed === 'number' && Number.isFinite(payload.speed)) device.speechSpeed = payload.speed;
        if (typeof payload?.pitch === 'number' && Number.isFinite(payload.pitch)) device.speechPitch = payload.pitch;
      } else if (res.ok && action === 'set_relay_mode' && payload?.mode) {
        device.relayMode = payload.mode === 'auto' || payload.mode === 'cloud' ? payload.mode : 'lan';
        if (payload.relayHostId !== undefined) device.preferredRelayHostId = String(payload.relayHostId || '');
      } else if (res.ok && action === 'bind_session' && payload?.sessionId) {
        const matched = sessions.find((s) => s.sessionId === payload.sessionId);
        device.activeSession = { sessionId: payload.sessionId, alias: matched?.title || payload.sessionId };
        if (device.computeBinding) device.computeBinding.sessionId = payload.sessionId;
        draftBindings.delete(device.deviceId);
        updateSidebarTrigger();
      } else if (res.ok && action === 'bind_compute') {
        device.computeBinding = {
          hostId: String(payload?.hostId || ''), sessionId: String(payload?.sessionId || ''), model: String(payload?.model || ''),
          reasoningEffort: String(payload?.reasoningEffort || ''), contextTier: String(payload?.contextTier || ''),
          toolPolicy: 'safe_readonly', speedPreset: normSpeedPreset(payload?.speedPreset),
        };
        device.toolPolicy = 'safe_readonly';
        if (payload?.sessionId) {
          const matched = sessions.find((s) => s.sessionId === payload.sessionId);
          device.activeSession = { sessionId: payload.sessionId, alias: matched?.title || payload.sessionId };
        } else {
          device.activeSession = null;
        }
        draftBindings.delete(device.deviceId);
        updateSidebarTrigger();
      }
      const ok = res.ok && data?.ok !== false, error = ok ? '' : data?.error || `指令失败 (${res.status})`;
      if (!rover) setFeedback(ok ? successLabel : error, ok ? 'ok' : 'error');
      return { ok, status: res.status, commandId: data?.command?.commandId || '', deviceOnline: data?.deviceOnline, error, data };
    } catch {
      const result = failure('网络错误，无法确认指令是否送达');
      if (!rover) setFeedback(result.error, 'error');
      return result;
    } finally { if (!rover) { isBusy = false; renderViews(); } }
  }

  async function deleteDeviceById(device) {
    if (isBusy || !device?.deviceId) return;
    isBusy = true; renderViews();
    try {
      const res = await fetch(`/api/devices/${encodeURIComponent(device.deviceId)}`, { method: 'DELETE', credentials: 'same-origin' });
      const data = await res.json().catch(() => null);
      pendingDeleteDeviceId = '';
      if (res.ok) {
        devices = devices.filter((d) => d.deviceId !== device.deviceId);
        draftBindings.delete(device.deviceId);
        window.DeviceTelemetryUi?.stopDevice?.(device.deviceId, { dispose: true });
        window.CameraWorkspaceUi?.stopDevice?.(device.deviceId, { dispose: true, silent: true }); window.RoverWorkspaceUi?.stopDevice?.(device.deviceId, { dispose: true });
        if (activeFilterDeviceId === device.deviceId) activeFilterDeviceId = '';
        if (selectedDeviceId === device.deviceId) selectedDeviceId = '';
        if (sessionDrawerDeviceId === device.deviceId) sessionDrawerDeviceId = '';
        updateSidebarTrigger();
        setFeedback(`已删除外设「${device.displayName || device.deviceId}」`, 'ok');
      } else setFeedback(data?.error || `删除失败 (${res.status})`, 'error');
    } catch (err) {
      pendingDeleteDeviceId = '';
      setFeedback(err?.message ? `删除外设失败：${err.message}` : '网络错误，未能删除外设', 'error');
    }
    finally { isBusy = false; renderViews(); }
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
    let applyFooter = null;
    const updateDraft = (patch) => {
      draftBindings.set(device.deviceId, { ...getComputeBinding(device), ...patch });
      window.DeviceWorkspaceUi?.updateConfigApplyFooter?.(applyFooter, true);
    };
    const hostList = allHosts.slice();
    if (binding.hostId && !hostList.some((h) => h.hostId === binding.hostId)) {
      hostList.unshift({ hostId: binding.hostId, displayName: binding.hostId, machine: '', runtimeTag: '', osTag: '', online: false, models: [] });
    }
    const relayRow = window.DeviceWorkspaceUi?.buildRelayModeRow?.(device, {
      isBusy,
      onChange: async (mode, relayHostId = '') => {
        const curHost = getComputeBinding(device).hostId;
        const linked = (mode !== 'cloud' || relayHostId) ? window.DeviceWorkspaceUi?.groupComputeHostsByRelay?.(device, hostList, curHost, { mode, relayHostId }) : null;
        const autoLink = Boolean(linked?.recommendedHostId && !linked.sameMachine?.some((h) => h.hostId === curHost));
        const modeLabel = mode === 'auto' ? '自动通路（同网直连/跨网公网）' : (mode === 'cloud' ? '强制公网通路' : '仅局域网通路');
        const baseMsg = relayHostId ? `已切换中继 ${relayHostId} · ${modeLabel}` : `已切换为${modeLabel}`;
        const { ok } = await sendCommand(device, 'set_relay_mode', { mode, relayHostId }, autoLink ? `${baseMsg}，算力已联动预选同机节点（请点击应用配置）` : baseMsg);
        if (ok && autoLink) { updateDraft({ hostId: linked.recommendedHostId, model: '', sessionId: '' }); renderViews(); }
      },
    });
    if (relayRow) grid.appendChild(relayRow);
    const builtCompute = window.DeviceWorkspaceUi?.buildComputeSelectRow?.(device, { hostList, selectedHostId: binding.hostId, isBusy, onChange: (val) => { updateDraft({ hostId: val, model: '', sessionId: '' }); renderViews(); } });
    if (builtCompute?.row) grid.appendChild(builtCompute.row);

    const selectedHost = hostList.find((h) => h.hostId === binding.hostId) || null;
    const modelList = selectedHost?.models?.length ? selectedHost.models.slice() : [];
    if (binding.model && !modelList.some((m) => m.id === binding.model)) modelList.unshift({ id: binding.model, label: binding.model });
    const modelRow = createEl('div', 'device-config-row');
    modelRow.append(
      createEl('span', 'device-config-label', '模型'),
      makeSelect('data-device-model-select', '模型', [['', '跟随节点默认模型'], ...modelList.map((m) => [m.id, m.label || m.id])], binding.model, (val) => updateDraft({ model: val })),
    );
    grid.appendChild(modelRow);

    const sendCompute = (cur, msg) => sendCommand(device, 'bind_compute', { hostId: cur.hostId, sessionId: cur.sessionId, model: cur.model, reasoningEffort: cur.reasoningEffort, contextTier: cur.contextTier, toolPolicy: cur.toolPolicy, speedPreset: cur.speedPreset }, msg);

    const reasonWrap = createEl('div', 'device-config-half');
    reasonWrap.append(createEl('span', 'device-config-label', '推理'), makeSelect('data-device-reasoning-select', '推理深度', [['', '默认'], ['none', '关闭 (None)'], ['low', 'Low'], ['medium', 'Medium'], ['high', 'High'], ['xhigh', 'XHigh'], ['max', 'Max']], binding.reasoningEffort, (val) => {
      const cur = getComputeBinding(device), nextPreset = window.DeviceWorkspaceUi?.syncSpeedPresetWithReasoning?.(cur.speedPreset, val) ?? cur.speedPreset;
      updateDraft({ reasoningEffort: val, speedPreset: nextPreset }); if (nextPreset !== cur.speedPreset) renderViews();
    }));
    const ctxWrap = createEl('div', 'device-config-half');
    ctxWrap.append(createEl('span', 'device-config-label', '窗口'), makeSelect('data-device-context-select', '上下文窗口', [['', '默认'], ['default', '标准'], ['long_context', '长上下文 (1M)']], binding.contextTier, (val) => updateDraft({ contextTier: val })));
    const tuningRow = createEl('div', 'device-config-row device-config-split');
    tuningRow.append(reasonWrap, ctxWrap);
    grid.appendChild(tuningRow);

    const policyRow = createEl('div', 'device-config-row');
    const policyBadge = createEl('span', 'device-config-static', '只读前台 · 支持 Skill · 说「认真想想」单轮深思，改代码转交 Chief');
    policyBadge.setAttribute('data-device-tool-policy-locked', 'safe_readonly');
    policyRow.append(createEl('span', 'device-config-label', '权限'), policyBadge);
    grid.appendChild(policyRow);

    const filteredSessions = binding.hostId ? allSessions.filter((s) => !s.hostId || s.hostId === binding.hostId) : allSessions.slice();
    const boundId = binding.sessionId;
    if (boundId && !filteredSessions.some((s) => s.sessionId === boundId)) {
      filteredSessions.unshift({ sessionId: boundId, title: String(device?.activeSession?.alias || boundId).trim() || boundId });
    }
    const sessionRow = createEl('div', 'device-config-row');
    sessionRow.append(
      createEl('span', 'device-config-label', '会话'),
      makeSelect('data-device-session-select', '绑定会话（可选）', [['', '自动（跟随该算力，可选）'], ...filteredSessions.map((s) => [s.sessionId, s.title || s.sessionId])], boundId, (val) => updateDraft({ sessionId: val })),
    );
    grid.appendChild(sessionRow);

    const speechRows = window.DeviceWorkspaceUi?.buildSpeechConfigRows?.(device, {
      speechCapabilities, isBusy, activeAsr: resolveAsrProvider(device), activeTts: resolveTtsProvider(device),
      onSelectSpeech: (payload, msg) => sendCommand(device, 'set_speech_provider', payload, msg),
      onPreviewVoice: () => sendCommand(device, 'speak', { text: '你好，这是当前音色的试听测试。', emotion: 'happy' }, '已发送音色试听指令'),
    });
    if (speechRows) grid.appendChild(speechRows);

    applyFooter = window.DeviceWorkspaceUi?.buildConfigApplyFooter?.({
      isDirty: draftBindings.has(device.deviceId), isBusy,
      onApply: () => { const cur = getComputeBinding(device); if (!cur.hostId && !cur.sessionId) { setFeedback('请先选择算力节点或会话', 'error'); return; } sendCompute(cur, '已下发算力大脑配置'); },
    });
    if (applyFooter) grid.appendChild(applyFooter);
    return grid;
  }

  function buildQuickControlSection(device) {
    const grid = createEl('div', 'device-config-grid');
    const volRow = window.DeviceWorkspaceUi?.buildVolumeRow?.(device, { isBusy, onChange: (v) => sendCommand(device, 'set_volume', { volume: v }, v === 0 ? '已静音 (0%)' : `已下发音量调整 (${v}%)`) });
    if (volRow) grid.appendChild(volRow);
    return grid;
  }

  function renderDeviceCard(device, opts = {}) {
    const isCamera = isCameraDevice(device);
    const card = createEl('div', 'device-card');
    const head = createEl('div', 'device-card-head');
    head.appendChild(createEl('span', 'device-name', device.displayName || device.name || device.deviceId));

    const badges = createEl('div', 'device-badges');
    const { presence, badge: statusText, hardware: hwLabel } = window.DeviceWorkspaceUi.getPresenceLabels(device, false);
    badges.appendChild(createEl('span', `device-pill is-${presence}`, statusText));
    badges.appendChild(createEl('span', 'device-pill', hwLabel));
    const relayPillText = !isCamera ? window.DeviceWorkspaceUi?.formatRelayPillText?.(device) : '';
    if (relayPillText) badges.appendChild(createEl('span', 'device-pill', relayPillText));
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

    const diagBanner = window.DeviceWorkspaceUi?.buildDiagnosticsBanner?.(device, { formatEngineLabel });
    if (diagBanner) card.appendChild(diagBanner);

    const makeDeleteBtn = () => {
      const delBtn = makeActionBtn(pendingDeleteDeviceId === device.deviceId ? '确认删除' : '删除', false, () => {
        if (pendingDeleteDeviceId !== device.deviceId) { pendingDeleteDeviceId = device.deviceId; renderViews(); return; }
        deleteDeviceById(device);
      });
      delBtn.classList.add('is-danger'); delBtn.dataset.deviceDelete = device.deviceId;
      return delBtn;
    };
    const buildQuickActions = () => {
      const actions = createEl('div', 'device-actions');
      const boundSid = getBoundSessionId(device);
      if (boundSid && !opts?.embedded) actions.appendChild(makeActionBtn('打开对话', true, () => { if (!openBoundSession(boundSid, device.deviceId)) setFeedback('未找到该绑定会话，请刷新后重试', 'error'); }));
      actions.appendChild(makeActionBtn('绑定当前会话', !boundSid || Boolean(opts?.embedded), () => { const s = getActiveSessionId(); if (!s) { setFeedback('未检测到当前会话', 'error'); return; } sendCommand(device, 'bind_session', { sessionId: s }, '已发送绑定指令'); }));
      actions.appendChild(makeActionBtn('拍照', false, () => { const s = getActiveSessionId(); sendCommand(device, 'capture_photo', s ? { sessionId: s, uploadToHub: true } : { uploadToHub: true }, '已发送拍照指令'); }));
      if (!isCamera) actions.appendChild(makeActionBtn('测试播报', false, () => sendCommand(device, 'speak', { text: '你好，StackChan 已连接到 Web Agent Hub。', emotion: 'happy' }, '已发送播报指令')));
      const stageUrl = buildSafeStageUrl(device.lanUrl);
      if (stageUrl) { const a = createEl('a', 'device-action-btn', '副屏'); a.href = stageUrl; a.target = '_blank'; a.rel = 'noopener noreferrer'; actions.appendChild(a); }
      return actions;
    };

    if (isCamera) {
      if (window.CameraWorkspaceUi?.renderCameraCard) {
        return window.CameraWorkspaceUi.renderCameraCard(device, {
          embedded: Boolean(opts?.embedded), isBusy, sessions, getBoundSessionId, getActiveSessionId, buildConfigSection, makeDeleteBtn, setFeedback,
          openBoundSession: (sid, did) => { if (!openBoundSession(sid, did)) setFeedback('未找到该绑定会话，请刷新后重试', 'error'); },
          onBindCurrentSession: (dev) => { const s = getActiveSessionId(); if (!s) { setFeedback('未检测到当前会话', 'error'); return; } sendCommand(dev, 'bind_session', { sessionId: s }, '已发送绑定指令'); },
          onUpdate: () => renderViews(),
        });
      }
      const actions = buildQuickActions(); actions.append(makeDeleteBtn());
      card.append(buildConfigSection(device), actions); return card;
    }
    if (normalizeKind(device) === 'mobile_robot' && window.RoverWorkspaceUi?.renderRoverCard) {
      return window.RoverWorkspaceUi.renderRoverCard(device, { embedded: Boolean(opts?.embedded), isBusy, sendCommand, makeDeleteBtn, setFeedback, onRefresh: refresh });
    }

    const activeTab = getDeviceTab(device.deviceId), tabBar = createEl('div', 'dc-tab-bar');
    tabBar.setAttribute('role', 'tablist'); tabBar.dataset.deviceTabBar = device.deviceId;
    for (const tab of STACKCHAN_TABS) {
      const btn = createEl('button', `dc-tab-btn${activeTab === tab.id ? ' is-active' : ''}`, tab.label);
      btn.type = 'button'; btn.setAttribute('role', 'tab'); btn.setAttribute('aria-selected', activeTab === tab.id ? 'true' : 'false'); btn.dataset.deviceTab = tab.id;
      btn.addEventListener('click', () => { activeDeviceTabs.set(device.deviceId, tab.id); pendingDeleteDeviceId = ''; renderViews(); });
      tabBar.appendChild(btn);
    }
    card.appendChild(tabBar);

    if (activeTab === 'quick') {
      card.appendChild(buildQuickControlSection(device));
      card.appendChild(buildQuickActions());
      const cheat = window.DeviceWorkspaceUi?.buildVoiceCommandCheatSheet?.(device);
      card.appendChild(cheat || createEl('div', 'device-voice-hint', '语音口令：「新开对话」「切到总管」「换个音色」「切换语音到火山 / Azure / 自动」'));
    } else if (activeTab === 'config') {
      card.appendChild(buildConfigSection(device));
    } else if (activeTab === 'voiceprint') {
      const vpSec = window.DeviceVoiceprintUi?.renderVoiceprintSection?.({
        deviceId: device.deviceId, defaultOpen: true, diagnostics: device.diagnostics || device, isBusy, canManageOwner,
        handoffAudits: window.HubVoiceprintAudit.forDevice(auditSessions, device.diagnostics?.voiceprints?.deviceId || device.deviceId),
        onCommand: async (a, p, m, deviceId) => (await sendCommand({ deviceId }, a, p, m)).ok, onRefresh: refresh,
      });
      if (vpSec) card.appendChild(vpSec);
    } else if (activeTab === 'diag') {
      const routeCard = window.DeviceRouteDiagnosticUi?.buildDiagnosticCard?.(device, { speechCapabilities, onUpdate: () => renderViews() });
      if (routeCard) card.appendChild(routeCard);
      const diagActions = createEl('div', 'device-actions');
      const asrBtn = makeActionBtn('测试 ASR', Boolean(window.DeviceTelemetryUi?.isAsrTestOpen?.(device.deviceId)), () => { window.DeviceTelemetryUi?.toggleAsrTest?.(device.deviceId); renderViews(); });
      asrBtn.dataset.deviceAsrTestBtn = device.deviceId;
      diagActions.append(asrBtn, makeActionBtn('在线升级', false, () => sendCommand(device, 'trigger_update', {}, '已发送升级指令')), makeDeleteBtn());
      card.appendChild(diagActions);
      const asrPanel = window.DeviceTelemetryUi?.buildAsrTestPanel?.(device, { speechCapabilities, onToggle: () => renderViews() });
      if (asrPanel) card.appendChild(asrPanel);
      const telSection = window.DeviceTelemetryUi?.buildTelemetrySection?.(device, { onRefresh: () => refresh() });
      if (telSection) card.appendChild(telSection);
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
    if (window.HubWorkspaceShell) { window.HubWorkspaceShell.syncMainChrome(); return; }
    const { workspace, messagesStage, composerWrap, composer, gameRoomView } = getEls();
    if (!workspace) return;
    workspace.classList.toggle('hidden', !isOpen);
    workspace.closest('.chat-main')?.classList.toggle('is-device-workspace', isOpen);
    const hideChat = isOpen || gameRoomView?.classList.contains('hidden') === false;
    messagesStage?.classList.toggle('hidden', hideChat); composerWrap?.classList.toggle('hidden', hideChat); composer?.classList.toggle('hidden', hideChat);
    if (isOpen) gameRoomView?.classList.add('hidden');
  }

  function findBoundDeviceForSession(sessionId) {
    const sid = String(sessionId || '').trim();
    const bound = sid ? devices.filter((d) => getBoundSessionId(d) === sid) : [];
    if (bound.length === 0) return null;
    return (selectedDeviceId && bound.find((d) => d.deviceId === selectedDeviceId)) || bound.find((d) => !isCameraDevice(d)) || bound[0];
  }

  function renderSessionBar() {
    const { sessionBar, gameRoomView } = getEls();
    if (!sessionBar || !window.DeviceWorkspaceUi?.buildSessionBarFragment) return;
    const gameOpen = gameRoomView && !gameRoomView.classList.contains('hidden');
    const sid = getActiveSessionId();
    const device = (!isOpen && !gameOpen && sid) ? findBoundDeviceForSession(sid) : null;
    if (!isOpen && sessionDrawerDeviceId && (!device || device.deviceId !== sessionDrawerDeviceId)) { window.RoverWorkspaceUi?.stopDevice?.(sessionDrawerDeviceId); sessionDrawerDeviceId = ''; }
    if (!device) { sessionBar.classList.add('hidden'); sessionBar.replaceChildren(); return; }
    sessionBar.classList.remove('hidden');
    const isCamera = isCameraDevice(device);
    const drawerOpen = sessionDrawerDeviceId === device.deviceId;
    if (drawerOpen && normalizeKind(device) === 'mobile_robot' && sessionBar.querySelector('[data-rover-workspace]') && window.RoverWorkspaceUi?.updateDevice?.(device)) { syncFeedbackNodes(); return; }
    const prevDrawerScroll = sessionBar.querySelector('.device-session-drawer')?.scrollTop || 0;
    sessionBar.replaceChildren(window.DeviceWorkspaceUi.buildSessionBarFragment(device, {
      isCamera, drawerOpen, isBusy,
      icon: isCamera ? createCameraIcon() : createDeviceIcon(),
      stageUrl: buildSafeStageUrl(device.lanUrl),
      feedbackText, feedbackKind,
      onCapture: normalizeKind(device) === 'mobile_robot' ? null : () => sendCommand(device, 'capture_photo', { sessionId: sid, uploadToHub: true }, '已发送拍照指令'),
      onSpeak: normalizeKind(device) === 'stackchan' ? () => sendCommand(device, 'speak', { text: '你好，StackChan 已连接到 Web Agent Hub。', emotion: 'happy' }, '已发送播报指令') : null,
      onToggleSettings: () => {
        pendingDeleteDeviceId = '';
        if (drawerOpen) { window.DeviceTelemetryUi?.stopDevice?.(device.deviceId); window.DeviceRouteDiagnosticUi?.stopAll?.(); window.RoverWorkspaceUi?.stopDevice?.(device.deviceId); }
        sessionDrawerDeviceId = drawerOpen ? '' : device.deviceId;
        renderSessionBar();
      },
      renderDrawerCard: () => renderDeviceCard(device, { embedded: true }),
    }));
    const nextDrawer = sessionBar.querySelector('.device-session-drawer');
    if (nextDrawer && prevDrawerScroll > 0) nextDrawer.scrollTop = prevDrawerScroll;
  }

  function syncActiveSession(sessionId, opts = {}) {
    const next = String(sessionId || '').trim();
    selectedDeviceId = String(opts?.deviceSource || '').trim();
    if (next !== activeChatSessionId) {
      activeChatSessionId = next;
      sessionDrawerDeviceId = '';
      pendingDeleteDeviceId = '';
      window.DeviceTelemetryUi?.stopAll?.(); window.DeviceRouteDiagnosticUi?.stopAll?.(); window.RoverWorkspaceUi?.stopAll?.();
    }
    renderSessionBar();
  }

  function setSessionHandler(fn) {
    if (typeof fn === 'function') selectSessionFn = fn;
  }

  function renderPopover() {
    const { workspace, popover } = getEls();
    if (!workspace || !popover) return;
    syncWorkspaceVisibility();
    if (!isOpen) return;

    const visibleDevices = activeFilterDeviceId
      ? devices.filter((d) => d.deviceId === activeFilterDeviceId)
      : (activeFilterKind ? devices.filter((d) => normalizeKind(d) === activeFilterKind) : devices);
    const titleSuffix = activeFilterDeviceId ? (visibleDevices[0]?.displayName || visibleDevices[0]?.name || activeFilterDeviceId) : (activeFilterKind ? getDeviceTypeLabel(activeFilterKind) : '');
    const headerTitle = titleSuffix ? `外设设置 · ${titleSuffix}` : '外设管理';
    window.RoverWorkspaceUi?.syncVisibleDevices?.(visibleDevices.filter((d) => normalizeKind(d) === 'mobile_robot').map((d) => d.deviceId));
    if (!pendingDeleteDeviceId && visibleDevices.length === 1 && normalizeKind(visibleDevices[0]) === 'mobile_robot' && popover.querySelector('.device-popover-title')?.textContent === headerTitle && popover.querySelectorAll('.device-card, [data-camera-workspace], [data-rover-workspace]').length === 1 && window.RoverWorkspaceUi?.updateDevice?.(visibleDevices[0])) { syncFeedbackNodes(); return; }
    const frag = document.createDocumentFragment();
    const header = createEl('div', 'device-popover-header');
    header.appendChild(createEl('span', 'device-popover-title', headerTitle));

    const headActions = createEl('div', 'device-popover-head-actions');
    if (activeFilterDeviceId || activeFilterKind) {
      const allBtn = createEl('button', 'device-popover-icon-btn', '全部');
      allBtn.type = 'button';
      allBtn.addEventListener('click', () => { activeFilterDeviceId = ''; activeFilterKind = ''; renderPopover(); updateSidebarTrigger(); });
      headActions.appendChild(allBtn);
    }
    const refreshBtn = createEl('button', 'device-popover-icon-btn', '刷新');
    refreshBtn.type = 'button';
    refreshBtn.addEventListener('click', () => { refresh(); });
    const closeBtn = createEl('button', 'device-popover-icon-btn', '返回聊天');
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', '关闭外设工作台');
    closeBtn.addEventListener('click', () => close({ preserveSelection: true }));
    headActions.append(refreshBtn, closeBtn);
    header.appendChild(headActions);
    frag.appendChild(header);

    const fb = createEl('div', feedbackText ? `device-feedback ${feedbackKind === 'error' ? 'is-error' : 'is-ok'}` : 'device-feedback hidden', feedbackText);
    fb.setAttribute('role', 'status');
    frag.appendChild(fb);

    const onboardingKind = activeFilterKind || (activeFilterDeviceId && visibleDevices[0] ? normalizeKind(visibleDevices[0]) : '');
    const list = createEl('div', 'device-list');
    if (visibleDevices.length === 0) {
      list.appendChild(createEl('div', 'device-empty device-onboarding-card',
        activeFilterKind
          ? `暂无在线 ${getDeviceTypeLabel(activeFilterKind)} — 可在下方复制 Agent 自助接入 Prompt 添加多台设备`
          : '暂无在线外设 — 支持接入多台 StackChan 机器人、USB/山狗/笔记本摄像头与联动副屏'));
    } else {
      for (const device of visibleDevices) list.appendChild(renderDeviceCard(device));
    }
    if (onboardingKind !== 'mobile_robot') list.appendChild(buildOnboardingSection(onboardingKind));
    frag.appendChild(list);
    const prevScroll = workspace.scrollTop || 0;
    popover.replaceChildren(frag);
    if (prevScroll > 0) workspace.scrollTop = prevScroll;
  }

  const fetchJsonSilent = async (url) => { try { const res = await fetch(url, { credentials: 'same-origin' }); return res.ok ? await res.json() : null; } catch { return null; } };

  async function refresh(opts = {}) {
    if (opts?.ifIdle && !canAutoRefresh()) return devices;
    const seq = ++refreshSeq;
    const req = Promise.all([fetchJsonSilent('/api/devices'), fetchJsonSilent('/api/speech/capabilities'), fetchJsonSilent('/api/sessions'), fetchJsonSilent('/api/hosts')]);
    inFlightRefresh = req;
    try {
      const [devData, capData, sessData, hostData] = await req;
      if (seq !== refreshSeq || !isLoggedIn()) return devices;
      canManageOwner = devData?.canManageVoiceprintOwner === true;
      if (devData) devices = Array.isArray(devData.devices) ? devData.devices : [];
      const normalizedCaps = window.DeviceWorkspaceUi?.normalizeSpeechCapabilities?.(capData);
      if (normalizedCaps) speechCapabilities = normalizedCaps;
      const rawSessions = Array.isArray(sessData) ? sessData : sessData?.sessions;
      auditSessions = canManageOwner && Array.isArray(rawSessions) ? rawSessions.filter((s) => s?.chiefHandoffs?.length) : [];
      const remote = normalizeSessions(rawSessions);
      sessions = remote.length > 0 ? remote : (getFixtureSessions().length > 0 ? getFixtureSessions() : sessions);
      const remoteHosts = normalizeHosts(Array.isArray(hostData) ? hostData : hostData?.hosts);
      hosts = remoteHosts.length > 0 ? remoteHosts : (getFixtureHosts().length > 0 ? getFixtureHosts() : hosts);
      updateSidebarTrigger(); if (isOpen) renderPopover(); renderSessionBar();
      return devices;
    } finally { if (inFlightRefresh === req) inFlightRefresh = null; }
  }

  const reset = () => { refreshSeq += 1; inFlightRefresh = null; devices = []; sessions = []; hosts = []; auditSessions = []; canManageOwner = false; speechCapabilities = null; activeChatSessionId = null; draftBindings.clear(); close({ skipSidebar: true }); };

  function open(opts = {}) {
    isOpen = true; focusSetupOnOpen = Boolean(opts?.focusSetup);
    activeFilterKind = typeof opts?.kind === 'string' ? opts.kind.trim().toLowerCase() : '';
    activeFilterDeviceId = typeof opts?.deviceId === 'string' ? opts.deviceId.trim() : '';
    window.HubWorkspaceShell?.activatePane?.('device', { skipRender: true });
    renderViews(); updateSidebarTrigger(); refresh();
  }

  function close(opts = {}) {
    window.DeviceTelemetryUi?.stopAll?.(); window.DeviceRouteDiagnosticUi?.stopAll?.();
    window.CameraWorkspaceUi?.stopAll?.(); window.RoverWorkspaceUi?.stopAll?.();
    if (!opts?.preserveSelection) selectedDeviceId = '';
    if (!isOpen) { sessionDrawerDeviceId = ''; pendingDeleteDeviceId = ''; renderSessionBar(); return; }
    isOpen = false; focusSetupOnOpen = false; activeFilterKind = ''; activeFilterDeviceId = ''; pendingDeleteDeviceId = '';
    if (!opts?.fromShell) window.HubWorkspaceShell?.closeToChat?.('device', { skipRender: Boolean(opts?.skipSidebar) });
    renderViews();
    if (!opts?.skipSidebar && !opts?.fromShell && !window.HubWorkspaceShell) updateSidebarTrigger();
  }

  const isUserEditingDeviceUi = () => Boolean(document.activeElement && /^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement.tagName) && document.activeElement.closest?.('#device-workspace-view, #device-session-bar'));
  const canAutoRefresh = () => isLoggedIn() && !document.hidden && !window.DeviceTelemetryUi?.isInteractiveBusy?.() && !window.CameraWorkspaceUi?.isLiveStreaming?.() && !window.CameraWorkspaceUi?.isCapturing?.() && !window.CameraWorkspaceUi?.isPtzMoving?.() && !window.RoverWorkspaceUi?.isInteractiveBusy?.() && !isUserEditingDeviceUi();

  function init() {
    window.HubWorkspaceShell?.registerPane?.('device', { elementId: 'device-workspace-view', onDeactivate: () => close({ fromShell: true, skipSidebar: true }) });
    document.getElementById('session-list')?.addEventListener('click', (e) => { if (isOpen && e.target && !e.target.closest?.('.devices-section')) close(); });
    document.addEventListener('keydown', (e) => {
      const ignoreEsc = window.HubWorkspaceShell?.shouldIgnoreEscape ? window.HubWorkspaceShell.shouldIgnoreEscape(e) : Boolean(e.defaultPrevented || document.querySelector('dialog[open], .modal-backdrop:not(.hidden), [role="dialog"][aria-modal="true"]:not(.hidden)'));
      if (e.key === 'Escape' && isOpen && !ignoreEsc && !isUserEditingDeviceUi()) close({ preserveSelection: true });
    });
    if (isLoggedIn()) refresh();
    setInterval(() => { if (canAutoRefresh()) refresh(); }, POLL_INTERVAL_MS);
  }

  window.DeviceControlUi = {
    refresh, reset, open, close, renderSection, syncActiveSession, setSessionHandler, hasActiveDevice, clearSelectedDevice, setCollapsed,
    isWorkspaceOpen: () => isOpen, isCollapsed: () => sectionCollapsed, getDevices: () => devices.slice(),
    buildStackChanSetupPrompt: (...a) => window.DeviceWorkspaceUi?.buildStackChanSetupPrompt?.(...a) || '', buildCameraSetupPrompt: (...a) => window.DeviceWorkspaceUi?.buildCameraSetupPrompt?.(...a) || '',
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();
})();

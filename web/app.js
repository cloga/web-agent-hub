(function () {
  'use strict';

  const nav = window.SidebarI18n.t;
  const THEME_META_COLOR = {
    tech: '#0E1116',
    business: '#F6F7F9',
    playful: '#FAF7F2',
  };

  const WORKSPACE_FOLD_STORAGE_KEY = 'hub_ws_fold_v1';
  const MACHINE_FOLD_STORAGE_KEY = 'hub_machine_fold_v1';
  const MACHINE_ORDER_STORAGE_KEY = 'hub_machine_order_v1';
  const AGENT_ORDER_STORAGE_KEY = 'hub_agent_order_v1';
  const WORKSPACE_SESSION_PREVIEW_LIMIT = 6;
  const EXECUTION_TRACE_LIMIT = 80;

  function mergeStreamText(stream, payload = {}, snapshot = false) {
    const current = stream.textEpoch || 0;
    const incoming = Number.isSafeInteger(payload?.textEpoch) && payload.textEpoch >= 0 ? payload.textEpoch : 0;
    const previous = { text: stream.text, ...(current ? { textEpoch: current } : {}),
      ...(Number.isSafeInteger(stream.textEnd) ? { textEnd: stream.textEnd } : {}) };
    if (incoming < current) return previous;
    const text = String((snapshot ? payload?.text : payload?.delta) || '');
    if (Number.isSafeInteger(payload?.textEnd) && payload.textEnd >= text.length) {
      const textEnd = payload.textEnd;
      if (incoming > current) return { text, textEpoch: incoming, textEnd };
      const seen = stream.textEnd ?? stream.text.length;
      const incomingStart = textEnd - text.length;
      const seenStart = seen - stream.text.length;
      if (snapshot && incomingStart < seenStart) {
        if (textEnd < seenStart) return previous;
        return { text: text + stream.text.slice(Math.max(0, textEnd - seenStart)),
          textEpoch: incoming, textEnd: Math.max(textEnd, seen) };
      }
      if (textEnd <= seen) return previous;
      return { text: (incomingStart <= seen ? stream.text : '') + text.slice(Math.max(0, seen - incomingStart)),
        textEpoch: incoming, textEnd };
    }
    if (incoming > current) return { text, textEpoch: incoming };
    return { ...(current ? { textEpoch: current } : {}), text: snapshot
      ? (text.length >= stream.text.length ? text : stream.text)
      : stream.text + text };
  }

  function executionStepLabel(step) {
    return typeof step === 'string' ? step : typeof step?.label === 'string' ? step.label : '';
  }

  function executionStepAt(value) {
    const at = typeof value === 'number' ? value
      : typeof value === 'string' && value.trim() ? Date.parse(value) : NaN;
    return Number.isFinite(at) && Number.isFinite(new Date(at).getTime()) ? at : null;
  }

  function normalizeExecutionStep(step) {
    const display = { label: executionStepLabel(step), at: executionStepAt(step?.at) };
    if (!Number.isSafeInteger(step?.ordinal) || step.ordinal < 1
      || !Number.isSafeInteger(step.revision) || step.revision < 1) return display;
    return { ...display, ordinal: step.ordinal, revision: step.revision, status: step.status,
      ...(Number.isSafeInteger(step.durationMs) && step.durationMs >= 0 ? { durationMs: step.durationMs } : {}) };
  }

  function formatExecutionStepTime(at) {
    const timestamp = executionStepAt(at);
    if (timestamp === null) return '--:--:--';
    const date = new Date(timestamp);
    return [date.getHours(), date.getMinutes(), date.getSeconds()]
      .map((part) => String(part).padStart(2, '0')).join(':');
  }

  function traceCount(stream) {
    return Number.isSafeInteger(stream?.totalCount) && stream.totalCount >= 0
      ? stream.totalCount : (Array.isArray(stream?.tools) ? stream.tools.length : 0);
  }

  function appendExecutionStep(stream, _label, payload = {}) {
    if (Number.isSafeInteger(payload.traceRevision) || Number.isSafeInteger(stream.traceRevision)) {
      return mergeIdentifiedTrace(stream, payload, payload.step ? [payload.step] : []);
    }
    return { tools: stream.tools };
  }

  function mergeIdentifiedTrace(stream, payload, incoming) {
    const currentRevision = Number.isSafeInteger(stream.traceRevision) ? stream.traceRevision : 0;
    const incomingRevision = Number.isSafeInteger(payload.traceRevision) ? payload.traceRevision : 0;
    const traceRevision = Math.max(currentRevision, incomingRevision);
    const totalCount = Math.max(Number.isSafeInteger(stream.traceRevision) ? traceCount(stream) : 0,
      Number.isSafeInteger(payload.traceRevision) ? traceCount({ ...payload, tools: [] }) : 0);
    const rows = new Map();
    for (const raw of [...stream.tools, ...incoming]) {
      const step = normalizeExecutionStep(raw);
      if (step.ordinal > Math.max(0, totalCount - EXECUTION_TRACE_LIMIT) && step.ordinal <= totalCount) {
        const existing = rows.get(step.ordinal);
        if (!existing || step.revision >= existing.revision) {
          rows.set(step.ordinal, existing?.at != null && step.at === null ? { ...step, at: existing.at } : step);
        } else if (existing.at === null && step.at !== null) {
          rows.set(step.ordinal, { ...existing, at: step.at });
        }
      }
    }
    return {
      traceRevision, totalCount,
      traceStartedAt: stream.traceStartedAt || payload.traceStartedAt,
      traceIncomplete: typeof payload.traceIncomplete === 'boolean' && incomingRevision >= currentRevision
        ? payload.traceIncomplete : stream.traceIncomplete === true,
      tools: [...rows.values()].sort((a, b) => a.ordinal - b.ordinal),
    };
  }

  function restoreExecutionTrace(stream, payload) {
    const incoming = Array.isArray(payload.tools) ? payload.tools.map(normalizeExecutionStep) : [];
    if (Number.isSafeInteger(payload.traceRevision) || Number.isSafeInteger(stream.traceRevision)) {
      return mergeIdentifiedTrace(stream, payload, incoming);
    }
    const tools = Array.isArray(payload.tools) ? incoming.slice(-EXECUTION_TRACE_LIMIT) : stream.tools;
    return { tools, totalCount: tools.length };
  }

  function executionTraceStorageKey() {
    return `hub_execution_traces_v1:${state.member?.memberId || 'anonymous'}`;
  }

  function loadExecutionTraceSnapshots() {
    try {
      const saved = JSON.parse(localStorage.getItem(executionTraceStorageKey()) || '[]');
      if (!Array.isArray(saved)) throw new TypeError('Invalid execution trace snapshots');
      return saved.filter((entry) => Array.isArray(entry) && typeof entry[0] === 'string'
        && entry[1] && typeof entry[1].turnId === 'string' && Array.isArray(entry[1].tools))
        .slice(-EXECUTION_TRACE_LIMIT);
    } catch (error) {
      console.warn('Execution trace snapshots could not be loaded.', error);
      return [];
    }
  }

  function restoreExecutionTraceSnapshot(sessionId, turnId) {
    const saved = loadExecutionTraceSnapshots().find(([id, trace]) => id === sessionId && trace.turnId === turnId)?.[1];
    return saved ? { turnId, ...restoreExecutionTrace({ tools: [] }, saved),
      ...(Number.isSafeInteger(saved.traceStartedAt) && saved.traceStartedAt > 0 ? { traceStartedAt: saved.traceStartedAt } : {}),
      ...(Array.isArray(saved.steeredTurnIds) ? { steeredTurnIds: saved.steeredTurnIds } : {}) } : null;
  }

  function persistExecutionTraceSnapshot(sessionId, stream) {
    const entries = loadExecutionTraceSnapshots().filter(([id]) => id !== sessionId);
    const hasStartedAt = Number.isSafeInteger(stream?.traceStartedAt) && stream.traceStartedAt > 0;
    if (stream?.turnId && (stream.tools.length || Number.isSafeInteger(stream.traceRevision) || hasStartedAt || stream.steeredTurnIds?.length)) {
      entries.push([sessionId, { turnId: stream.turnId,
        tools: stream.tools.map(normalizeExecutionStep), totalCount: traceCount(stream),
        traceRevision: stream.traceRevision, traceIncomplete: stream.traceIncomplete, traceStartedAt: stream.traceStartedAt,
        steeredTurnIds: stream.steeredTurnIds }]);
    }
    try {
      localStorage.setItem(executionTraceStorageKey(), JSON.stringify(entries.slice(-EXECUTION_TRACE_LIMIT)));
    } catch (error) {
      console.warn('Execution trace snapshot could not be saved.', error);
    }
  }

  function executionTraceTitle(stream) {
    if (!Number.isSafeInteger(stream.traceRevision)) return '执行轨迹（调用总数未知）';
    const count = traceCount(stream);
    return stream.traceIncomplete ? `执行轨迹（已确认 ${count} 次，实际总数未知）` : `执行轨迹（累计 ${count} 次）`;
  }

  function renderExecutionTraceList(list, stream) {
    const total = Math.max(traceCount(stream), stream.tools.length);
    const signature = JSON.stringify([total, stream.tools]);
    if (list._stepsSignature === signature) return;
    const scrollTop = list.scrollTop;
    list.textContent = '';
    list.reversed = true;
    list.start = total;
    list.setAttribute('role', 'list');
    const hasTime = stream.tools.some((step) => executionStepAt(step?.at) !== null);
    for (let index = stream.tools.length - 1; index >= 0; index--) {
      const step = document.createElement('li');
      step.value = stream.tools[index]?.ordinal || total - (stream.tools.length - 1 - index);
      const number = document.createElement('span');
      number.className = 'trace-step-num';
      number.setAttribute('aria-hidden', 'true');
      number.textContent = `${step.value}.`;
      const text = document.createElement('span');
      text.className = 'trace-step-text';
      const { status, durationMs } = stream.tools[index] || {};
      const outcome = { running: '运行中', success: '成功', failed: '失败', finished: '已结束', unknown: '结果未知' }[status];
      text.textContent = [executionStepLabel(stream.tools[index]), outcome,
        Number.isSafeInteger(durationMs) ? (durationMs < 1000 ? `${durationMs}ms` : formatTurnDuration(durationMs)) : '']
        .filter(Boolean).join(' · ');
      step.appendChild(number);
      if (hasTime) {
        const time = document.createElement('span');
        time.className = 'trace-step-time';
        time.textContent = formatExecutionStepTime(stream.tools[index]?.at);
        step.appendChild(time);
      }
      step.appendChild(text);
      list.appendChild(step);
    }
    if (scrollTop) list.scrollTo({ top: scrollTop, behavior: 'instant' });
    list._stepsSignature = signature;
  }

  function createExecutionTrace(stream) {
    const trace = document.createElement('details');
    trace.className = 'activity-trace';
    const summary = document.createElement('summary');
    const label = document.createElement('span');
    label.className = 'activity-trace-label';
    label.textContent = executionTraceTitle(stream);
    trace.title = label.textContent;
    summary.appendChild(label);
    const list = document.createElement('ol');
    list.className = 'activity-trace-list';
    renderExecutionTraceList(list, stream);
    trace.append(summary, list);
    return trace;
  }

  function combineExecutionTraces(parts, turnId) {
    if (parts.length === 1 && parts[0].turnId === turnId) return parts[0];
    let totalCount = 0;
    const tools = [];
    for (const part of parts) {
      const count = Math.max(traceCount(part), part.tools.length);
      part.tools.forEach((step, index) => {
        tools.push({ ...normalizeExecutionStep(step), ordinal: totalCount + (step.ordinal || count - part.tools.length + index + 1) });
      });
      totalCount += count;
    }
    const counted = (part) => Number.isSafeInteger(part.traceRevision);
    return { turnId, tools, totalCount,
      traceRevision: parts.some(counted) ? 0 : undefined,
      traceIncomplete: parts.some((part) => part.traceIncomplete || (!counted(part) && part.tools.length)),
    };
  }

  function directTraceFragmentAnchors(messages, history, traces, isVisibleAnchor) {
    const anchors = new Map();
    const groups = new Map();
    const byPrompt = new Map();
    let previous = null;
    for (const msg of history) {
      if (msg?.role !== 'user') continue;
      const visible = !msg._optimistic && isVisibleAnchor(msg);
      if (previous && visible) previous.nextUserAt = Date.parse(msg.createdAt);
      previous = null;
      if (!visible || !(msg.turnId || (msg._nativeHistory && msg.messageId))) continue;
      previous = { prompt: msg, keys: new Set() };
      byPrompt.set(msg, previous);
      if (msg.turnId) groups.set(msg.turnId, previous);
    }
    const hiddenTurns = new Set(history.filter((msg) => msg?.hidden).map((msg) => msg.turnId).filter(Boolean));
    for (const msg of messages) {
      const live = groups.get(msg?._liveTurnAnchor?.root);
      if (live) live.live = msg;
      if (msg?.role === 'assistant' && !msg._nativeHistory && !msg.hidden && !msg.dispatchMeta && !msg.superMasterRun) {
        const group = groups.get(msg.replyToTurnId || msg.turnId);
        if (group && isVisibleAnchor(msg)) group.reply = msg;
        if (group) group.end = Date.parse(msg.createdAt);
      }
    }
    // Infer native fragments only in a bounded window: a live/terminal turn, or a native
    // prompt followed by another visible user. Display order may move keyed replies forward.
    let prompt = null;
    for (const msg of history) {
      if (!msg) continue;
      if (msg.role === 'user') {
        prompt = byPrompt.get(msg);
        continue;
      }
      if (msg.role !== 'assistant' || msg.hidden || msg.superMasterRun || msg.dispatchMeta || hiddenTurns.has(msg.turnId)) continue;
      const key = msg.turnId || msg.messageId;
      if (!traces.has(key)) continue;
      const parent = msg.replyToTurnId || traces.get(key).replyToTurnId;
      let group = groups.get(parent || key);
      if (!group && !parent && prompt && msg._nativeHistory) {
        const at = Date.parse(msg.createdAt);
        const withinSegment = prompt.prompt._nativeHistory && prompt.prompt.messageId && msg.messageId && at < prompt.nextUserAt;
        if (at >= Date.parse(prompt.prompt.createdAt) && (Number.isFinite(prompt.end) ? at <= prompt.end : prompt.live || withinSegment)) group = prompt;
      }
      group?.keys.add(key);
    }
    for (const group of byPrompt.values()) {
      for (const key of group.keys) anchors.set(key, group.live || group.reply || group.prompt);
    }
    return anchors;
  }

  function attachCompletedExecutionTraces(orderedMessages, completedTraces, { isVisibleAnchor, directHistory = false, history = orderedMessages } = {}) {
    const isVisibleAnchorMessage = (message) => {
      if (!message || typeof message !== 'object' || message._completedExecutionTrace || message._liveTurnAnchor) {
        return false;
      }
      if (message._optimistic) return false;
      if (message.hidden === true) return false;
      if (typeof isVisibleAnchor === 'function' && !isVisibleAnchor(message)) return false;
      const hasAtt = Array.isArray(message.attachments) && message.attachments.length > 0;
      if (message.role === 'user') {
        const cleaned = typeof stripSystemInjections === 'function'
          ? stripSystemInjections(message.content || '')
          : String(message.content || '').trim();
        return Boolean(cleaned || hasAtt);
      }
      if (message.role === 'assistant') {
        return Boolean(String(message.content || '').trim() || hasAtt);
      }
      if (message.role === 'system') {
        return Boolean(
          message.compactMeta
          || message.superMasterRun
          || message._collabRuns
          || message.superMasterVerificationMeta
          || message.workOrderMeta
          || message.dispatchMeta
          || (message.status === 'failed' && message.turnId)
          || String(message.content || '').trim(),
        );
      }
      return Boolean(String(message.content || '').trim() || hasAtt);
    };
    const traces = new Map(completedTraces.map((trace) => [trace.turnId, trace]));
    const visibleAssistantTurns = new Set();
    const silentAssistantTurns = new Set();
    const traceOrder = new Map();
    const liveTurnIds = new Set(directHistory ? orderedMessages.flatMap((msg) => msg?._liveTurnAnchor
      ? [msg._liveTurnAnchor.stream.turnId, ...(msg._liveTurnAnchor.stream.steeredTurnIds || [])] : []) : []);
    for (const [index, msg] of orderedMessages.entries()) {
      if (msg?.role !== 'assistant') continue;
      const key = msg.turnId || (directHistory && msg.messageId);
      if (!key || liveTurnIds.has(key)) continue;
      traceOrder.set(key, index);
      if (isVisibleAnchorMessage(msg)) {
        visibleAssistantTurns.add(key);
      } else {
        silentAssistantTurns.add(key);
        if (!directHistory || msg.hidden) continue;
      }
      const persistedCount = Number.isSafeInteger(msg.toolCallCount) && msg.toolCallCount > 0 ? msg.toolCallCount : 0;
      const steps = (Array.isArray(msg.toolEvents) ? msg.toolEvents.slice(-EXECUTION_TRACE_LIMIT) : [])
        .filter((step) => Number.isSafeInteger(step?.ordinal) && step.ordinal > 0 && step.ordinal <= 4096
          && Number.isSafeInteger(step.revision) && step.revision > 0 && typeof step.label === 'string')
        .map((step) => step.status === 'running' ? { ...step, status: 'unknown' } : step);
      if (!persistedCount && !steps.length) continue;
      const trace = traces.get(key);
      const totalCount = Math.max(persistedCount, ...steps.map((s) => s.ordinal), trace ? traceCount(trace) : 0);
      traces.set(key, {
        ...trace, turnId: key,
        ...(steps.length ? mergeIdentifiedTrace(trace || { tools: [] }, {
          totalCount, traceRevision: Math.max(...steps.map((s) => s.revision)),
        }, steps) : { tools: trace?.tools || [], totalCount, traceRevision: trace?.traceRevision ?? 0 }),
        traceIncomplete: persistedCount === totalCount ? false : trace?.traceIncomplete ?? true,
      });
    }
    if (!traces.size) return orderedMessages;
    const fragmentAnchors = directHistory
      ? directTraceFragmentAnchors(orderedMessages, history, traces, isVisibleAnchorMessage) : new Map();
    const byAnchor = new Map();
    for (const trace of traces.values()) {
      if (!trace || !trace.turnId) continue;
      const fragmentAnchor = fragmentAnchors.get(trace.turnId);
      if (!fragmentAnchor && silentAssistantTurns.has(trace.turnId) && !visibleAssistantTurns.has(trace.turnId)) continue;
      const steered = Array.isArray(trace.steeredTurnIds) ? trace.steeredTurnIds : [];
      const anchor = fragmentAnchor || orderedMessages.findLast((message) => message
        && isVisibleAnchorMessage(message)
        && (Boolean(trace.turnId && message.turnId === trace.turnId)
          || (directHistory && Boolean(trace.turnId && message.messageId === trace.turnId))
          || Boolean(message.turnId && steered.includes(message.turnId))
          || (message.role === 'user' && Boolean(trace.replyToTurnId && message.turnId === trace.replyToTurnId))));
      if (!anchor) continue;
      if (!byAnchor.has(anchor)) byAnchor.set(anchor, []);
      byAnchor.get(anchor).push(trace);
    }
    return orderedMessages.flatMap((msg) => {
      const parts = byAnchor.get(msg);
      if (!parts) return [msg];
      if (!directHistory) return [msg, ...parts.reverse().map((trace) => ({ _completedExecutionTrace: trace, _traceAnchorMessage: msg }))];
      const key = msg.turnId || msg.messageId;
      parts.sort((a, b) => Number(a.turnId === key) - Number(b.turnId === key)
        || (traceOrder.get(a.turnId) ?? -1) - (traceOrder.get(b.turnId) ?? -1));
      if (msg._liveTurnAnchor) return [{ _liveTurnAnchor: { ...msg._liveTurnAnchor, traceFragments: parts } }];
      const trace = combineExecutionTraces(parts, (parts.length > 1 || msg.role === 'user') && key ? key : parts[0].turnId);
      return [msg, { _completedExecutionTrace: trace, _traceAnchorMessage: msg }];
    });
  }

  function startFrontendVersionChecks() {
    const fingerprint = (doc) => {
      const script = doc.querySelector('script[src^="/app.js?v="]');
      return script ? new URL(script.getAttribute('src'), window.location.origin).searchParams.get('v') : '';
    };
    const current = fingerprint(document);
    const banner = document.getElementById('frontend-update-banner');
    const refresh = document.getElementById('frontend-update-refresh');
    const dismiss = document.getElementById('frontend-update-dismiss');
    if (!current || !banner || !refresh || !dismiss) return;
    let checking = false;
    let lastCheck = -Infinity;
    let dismissed = '';
    let discovered = '';
    refresh.addEventListener('click', () => {
      const url = new URL(window.location.href);
      url.searchParams.set('_hub_refresh', String(Date.now()));
      window.location.replace(url.href);
    });
    dismiss.addEventListener('click', () => {
      dismissed = discovered;
      banner.classList.add('hidden');
    });
    const check = async () => {
      if (document.visibilityState !== 'visible' || checking || Date.now() - lastCheck < 10000) return;
      checking = true;
      lastCheck = Date.now();
      try {
        const response = await fetch('/', { cache: 'no-store', signal: AbortSignal.timeout(10000) });
        if (!response.ok) return;
        const remote = fingerprint(new DOMParser().parseFromString(await response.text(), 'text/html'));
        if (remote && remote !== current && remote !== dismissed) {
          discovered = remote;
          banner.classList.remove('hidden');
        }
      } catch {
        // Deployment discovery is best-effort while offline or behind an expired login.
      } finally {
        checking = false;
      }
    };
    document.addEventListener('visibilitychange', check);
    setInterval(check, 120000);
  }
  const embedParams = new URLSearchParams(window.location.search);
  const embedMode = ['/embed', '/embed.html'].includes(window.location.pathname)
    || (window.parent !== window && embedParams.has('site'));
  const embedState = {
    siteId: embedParams.get('site') || '',
    site: null,
    parentOrigin: '',
    pageContext: {},
    contextEnabled: true,
    emptyReason: '',
    ready: false,
  };
  if (embedMode) document.body.classList.add('embed-mode');

  function loadWorkspaceExpandPref() {
    try {
      const raw = localStorage.getItem(WORKSPACE_FOLD_STORAGE_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      const out = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === 'boolean') out[k] = v;
      }
      return out;
    } catch {
      return {};
    }
  }

  function loadCollapsedMachines() {
    try {
      const raw = localStorage.getItem(MACHINE_FOLD_STORAGE_KEY);
      if (!raw) return new Set();
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return new Set();
      return new Set(parsed.filter((k) => typeof k === 'string'));
    } catch {
      return new Set();
    }
  }

  function loadStringOrder(storageKey) {
    try {
      const raw = localStorage.getItem(storageKey);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return Array.from(new Set(parsed.filter((k) => typeof k === 'string' && k)));
    } catch {
      return [];
    }
  }

  function saveStringOrder(storageKey, list) {
    try {
      const clean = Array.from(new Set((list || []).filter((k) => typeof k === 'string' && k)));
      localStorage.setItem(storageKey, JSON.stringify(clean));
    } catch {}
  }

  function sortByCustomOrder(items, getKey, savedOrder, fallbackCompare) {
    const rank = new Map();
    for (let i = 0; i < savedOrder.length; i += 1) {
      rank.set(savedOrder[i], i);
    }
    return items.slice().sort((a, b) => {
      const ka = getKey(a);
      const kb = getKey(b);
      const ra = rank.has(ka) ? rank.get(ka) : Number.MAX_SAFE_INTEGER;
      const rb = rank.has(kb) ? rank.get(kb) : Number.MAX_SAFE_INTEGER;
      if (ra !== rb) return ra - rb;
      return fallbackCompare ? fallbackCompare(a, b) : 0;
    });
  }

  function computeReorderedList(currentVisibleIds, savedOrder, draggedId, targetId, position) {
    if (!draggedId || !targetId || draggedId === targetId) return savedOrder.slice();
    const visibleSet = new Set(currentVisibleIds);
    const ordered = currentVisibleIds.filter((id) => id !== draggedId);
    const targetIdx = ordered.indexOf(targetId);
    if (targetIdx < 0) return savedOrder.slice();
    const insertIdx = position === 'after' ? targetIdx + 1 : targetIdx;
    ordered.splice(insertIdx, 0, draggedId);
    // Preserve saved order of any currently-unseen items (e.g. offline/unlinked) at the tail
    const tail = savedOrder.filter((id) => !visibleSet.has(id) && id !== draggedId);
    return [...ordered, ...tail];
  }

  const state = {
    expandedMessageDetails: new Map(),
    member: null,
    authMethod: null,
    theme: 'business',
    authConfig: { githubOwnerEnabled: false, passkeyEnabled: true, passcodeEnabled: false },
    inviteToken: null,
    lastInviteUrl: '',
    qrCountdownTimer: null,
    hosts: [],
    selectedHostId: 'home-pc',
    selectedModel: '',
    executionMode: (() => {
      try {
        const saved = localStorage.getItem('hub_exec_mode_v2');
        return ['autopilot', 'hitl', 'readonly'].includes(saved) ? saved : 'autopilot';
      } catch {
        return 'autopilot';
      }
    })(),
    defaultExecutionMode: 'autopilot',
    collapsedAgents: new Set(),
    collapsedMachines: loadCollapsedMachines(),
    roomsCollapsed: false,
    gameRoomsCollapsed: false,
    machinesSectionCollapsed: false,
    activeSidebarDrag: null,
    sidebarReorderMode: false,
    canReorderSidebar: false,
    pendingSessionRender: false,
    machineOrder: loadStringOrder(MACHINE_ORDER_STORAGE_KEY),
    agentOrder: loadStringOrder(AGENT_ORDER_STORAGE_KEY),
    expandedOfflineHosts: new Set(),
    dismissedHostUpdates: new Set(),
    workspaceExpandPref: loadWorkspaceExpandPref(),
    expandedSessionLists: new Set(),
    foldableWorkspaceKeys: [],
    gameRoom: {
      active: false,
      view: 'lobby',
      activeGameType: 'undercover',
      expandedGameTypes: new Set(),
      catalog: [
        { gameType: 'undercover', name: '谁是卧底', available: true },
        { gameType: 'werewolf', name: '九人狼人杀', available: true },
        { gameType: 'sandbox_rpg', name: '角色扮演沙盒', available: true },
      ],
      games: [],
      gamesLoaded: false,
      agents: [],
      personas: [],
      activeGame: null,
      spectatorViewMode: 'blind',
      autoPlay: false,
      speedMs: 1800,
      stepping: false,
      loading: false,
      wordVisible: false,
      selectedVoteTargetId: '',
      setupPlayMode: 'spectate',
      setupWordMode: 'random',
      setupCivilianWord: '',
      setupUndercoverWord: '',
      lastPresetWordPairIdx: -1,
      setupSeatCount: 4,
      setupUndercoverCount: 1,
      setupLineupMode: 'random',
      setupCustomSeats: [],
      autoPlayTimer: null,
      ttsEnabledServer: true,
      experienceMode: (() => {
        try {
          const saved = localStorage.getItem('hub_game_mode_v1');
          if (saved === 'voice' || saved === 'text') return saved;
          const legacyVoice = localStorage.getItem('hub_game_voice_v1');
          if (legacyVoice === '0') return 'text';
          return 'voice';
        } catch {
          return 'voice';
        }
      })(),
      voiceEnabled: (() => {
        try {
          const saved = localStorage.getItem('hub_game_mode_v1');
          if (saved === 'voice' || saved === 'text') return saved === 'voice';
          return localStorage.getItem('hub_game_voice_v1') !== '0';
        } catch {
          return true;
        }
      })(),
      voiceLogExpanded: false,
      ttsPlaying: false,
      ttsManualPlaying: false,
      ttsSpeakingSeatId: '',
      ttsSpeakingKey: '',
      ttsSpeakingText: '',
      ttsSpeakingAuthor: '',
      ttsSpeakingPersona: '',
      ttsSpeakingKind: '',
      ttsSpeakingSeatNumber: 0,
      ttsQueue: [],
      ttsSpokenKeys: new Set(),
      ttsAudioCache: new Map(),
      ttsAudioEl: null,
      ttsNeedsGesture: false,
      error: '',
    },
    foldableMachineKeys: [],
    foldableAgentIds: [],
    hasFoldableRooms: false,
    hasFoldableGameRooms: false,
    anyWorkspaceExpanded: false,
    hostRefreshTimer: null,
    sessions: [],
    activeSessionId: null,
    loadingSession: false,
    loadingSessionTimer: null,
    syncingSessionState: false,
    syncingSessionLabel: '',
    syncingSessionTimer: null,
    pendingScrollMessageId: '',
    pendingScrollTurnId: '',
    messages: [],
    messagePaging: { hasMore: false, nextBeforeCursor: null, loading: false, hasNewer: false, viewingOlder: false },
    deferredRenderMessages: false,
    liveStreamRenderTimer: null,
    liveStreamPendingTargets: new Map(),
    pendingAttachments: [],
    pendingReplyTo: null,
    pendingComposerSteer: null,
    streamingTurnId: null,
    streamingText: '',
    streamingTool: '',
    streamingTools: [],
    streamingToolTotalCount: 0,
    sessionStreams: new Map(), // sessionId -> { turnId, text, tool, tools }
    completedExecutionTraces: new Map(), // Bounded, page-local traces; not server history.
    retiredTraceTurns: new Set(),
    sessionAttention: new Map(), // sessionId -> { kind: 'approval'|'question'|'error', label: string }
    sessionUnread: new Set(), // sessionId / dshSessionId keys with live unread updates
    sessionReadAt: {}, // sessionKey -> epoch ms persisted in localStorage
    sessionReadBaselineSeeded: false,
    roomStreams: new Map(),
    roomRepoInitPending: new Map(), // turnId -> { sessionId, hostId, displayName, adapterType, text, tool }
    editingRoomId: null,
    roomDraftConfigs: {},
    editingRoomMemberHostId: null,
    roomActiveTab: 'discussion',
    roomWorkOrders: new Map(), // roomId -> WorkOrder[]
    activeWorkOrderId: '',
    workOrdersLoading: false,
    queuedTurns: [], // [{ id, sessionId, prompt, attachments, model, executionMode }]
    editingQueueItemId: null,
    queueEditDraft: '',
    queueCollapsed: false,
    pendingApproval: null,
    pendingQuestion: null,
    mcpStatusBySession: new Map(), // sessionId -> Map(serverId -> statusEntry)
    mcpDismissedBySession: new Map(), // sessionId -> Set(serverId)
    mcpConnectedAutoClearTimers: new Map(), // `${sessionId}|${serverKey}` -> timeoutId
    mcpPendingOAuthLaunch: new Map(), // `${sessionId}|${serverId}` -> { requestedAt, openedUrl }
    mcpLoopbackDraftByKey: new Map(), // `${sessionId}|${serverId}` -> pasted callback URL draft
    mcpLoopbackErrorByKey: new Map(), // `${sessionId}|${serverId}` -> inline validation error
    mcpSettingsModalOpen: false,
    mcpSettingsLoading: false,
    mcpSettingsData: null,
    mcpSettingsError: '',
    mcpSettingsPendingToggle: new Set(),
    ws: null,
    wsConnected: false,
    wsReconnectTimer: null,
    wsStableTimer: null,
    wsLivenessTimer: null,
    wsLastActivityAt: 0,
    wsProbeAckId: null,
    wsProbeDeadline: 0,
    wsQuotaDegraded: false,
    wsFastCloseCount: 0,
    wsBackoffStep: 0,
    fallbackPollTimer: null,
    activeTurnReconcileTimer: null,
    loadMessagesSeq: 0,
    ackSeq: 1,
    sendingTurn: false,
    autoScrollPinned: true,
    isProgrammaticScroll: false,
    hiddenAt: 0,
    resumingVisibility: false,
    pendingReplyPollUntil: 0,
  };

  const els = {
    backToSourceBtn: document.getElementById('back-to-source-btn'),
    backToSourceLabel: document.getElementById('back-to-source-label'),
    locateSessionBtn: document.getElementById('locate-session-btn'),
    roomRenameBtn: document.getElementById('room-rename-btn'),
    sessionRenameModal: document.getElementById('session-rename-modal'),
    sessionRenameClose: document.getElementById('session-rename-close'),
    sessionRenameInput: document.getElementById('session-rename-input'),
    sessionRenameError: document.getElementById('session-rename-error'),
    sessionRenameCancel: document.getElementById('session-rename-cancel'),
    sessionRenameSave: document.getElementById('session-rename-save'),
    roomMembersBtn: document.getElementById('room-members-btn'),
    roomMembersLabel: document.getElementById('room-members-label'),
    smLedgerBtn: document.getElementById('sm-ledger-btn'),
    smLedgerBadge: document.getElementById('sm-ledger-badge'),
    smPolicyBtn: document.getElementById('sm-policy-btn'),
    smPolicyBadge: document.getElementById('sm-policy-badge'),
    smLedgerModal: document.getElementById('sm-ledger-modal'),
    smLedgerFilters: document.getElementById('sm-ledger-filters'),
    smLedgerRefreshBtn: document.getElementById('sm-ledger-refresh-btn'),
    smLedgerClose: document.getElementById('sm-ledger-close'),
    smLedgerError: document.getElementById('sm-ledger-error'),
    smLedgerList: document.getElementById('sm-ledger-list'),
    smPolicyModal: document.getElementById('sm-policy-modal'),
    smSettingsHostSelect: document.getElementById('sm-settings-host-select'),
    smSettingsHostHint: document.getElementById('sm-settings-host-hint'),
    smSettingsModelSelect: document.getElementById('sm-settings-model-select'),
    smSettingsModelHint: document.getElementById('sm-settings-model-hint'),
    smReasoningPicker: document.getElementById('sm-reasoning-picker'),
    smReasoningBtn: document.getElementById('sm-reasoning-btn'),
    smReasoningMenu: document.getElementById('sm-reasoning-menu'),
    smReasoningStatus: document.getElementById('sm-reasoning-status'),
    smReasoningOptions: document.getElementById('sm-reasoning-options'),
    smReasoningUnavailable: document.getElementById('sm-reasoning-unavailable'),
    smReasoningOnceToggle: document.getElementById('sm-reasoning-once-toggle'),
    smBehaviorLocalEditSelect: document.getElementById('sm-behavior-local-edit-select'),
    smBehaviorDelegationSelect: document.getElementById('sm-behavior-delegation-select'),
    smBehaviorVerificationSelect: document.getElementById('sm-behavior-verification-select'),
    smCapPresets: document.getElementById('sm-cap-presets'),
    smCapRepoInput: document.getElementById('sm-cap-repo-input'),
    smCapRefInput: document.getElementById('sm-cap-ref-input'),
    smCapAddBtn: document.getElementById('sm-cap-add-btn'),
    smCapList: document.getElementById('sm-cap-list'),
    smPolicyResetBtn: document.getElementById('sm-policy-reset-btn'),
    smPolicyClose: document.getElementById('sm-policy-close'),
    smPolicyError: document.getElementById('sm-policy-error'),
    smPolicyActionsList: document.getElementById('sm-policy-actions-list'),
    smPolicyCustomInput: document.getElementById('sm-policy-custom-input'),
    smPolicyCustomAddBtn: document.getElementById('sm-policy-custom-add-btn'),
    smPolicyCustomList: document.getElementById('sm-policy-custom-list'),
    smPolicyStatus: document.getElementById('sm-policy-status'),
    smPolicySaveBtn: document.getElementById('sm-policy-save-btn'),
    smRolloverBtn: document.getElementById('sm-rollover-btn'),
    smResetBtn: document.getElementById('sm-reset-btn'),
    smResetConfirm: document.getElementById('sm-reset-confirm'),
    smResetConfirmText: document.getElementById('sm-reset-confirm-text'),
    smResetCarryWrap: document.getElementById('sm-reset-carry-wrap'),
    smResetCarryCheckbox: document.getElementById('sm-reset-carry-checkbox'),
    smResetCarryLabelText: document.getElementById('sm-reset-carry-label-text'),
    smResetConfirmBtn: document.getElementById('sm-reset-confirm-btn'),
    smResetCancelBtn: document.getElementById('sm-reset-cancel-btn'),
    smHistorySelect: document.getElementById('sm-history-select'),
    mentionPopover: document.getElementById('mention-popover'),
    roomModal: document.getElementById('room-modal'),
    roomModalTitle: document.getElementById('room-modal-title'),
    roomModalClose: document.getElementById('room-modal-close'),
    roomTitleInput: document.getElementById('room-title-input'),
    roomAgentsSelectAllWrap: document.getElementById('room-agents-select-all-wrap'),
    roomAgentsSelectAll: document.getElementById('room-agents-select-all'),
    roomAgentsSelectAllLabel: document.getElementById('room-agents-select-all-label'),
    roomRandomizeModelsBtn: document.getElementById('room-randomize-models-btn'),
    roomAgentsChecks: document.getElementById('room-agents-checks'),
    roomRepoInput: document.getElementById('room-repo-input'),
    roomRepoRefInput: document.getElementById('room-repo-ref-input'),
    roomToolkitsDetails: document.getElementById('room-toolkits-details'),
    roomToolkitsCount: document.getElementById('room-toolkits-count'),
    roomToolkitPresets: document.getElementById('room-toolkit-presets'),
    roomToolkitCustomInput: document.getElementById('room-toolkit-custom-input'),
    roomContextBanner: document.getElementById('room-context-banner'),
    roomLeadSelect: document.getElementById('room-lead-select'),
    roomMaxHopsInput: document.getElementById('room-max-hops-input'),
    roomMaxParallelInput: document.getElementById('room-max-parallel-input'),
    roomBatchBanner: document.getElementById('room-batch-banner'),
    roomModalError: document.getElementById('room-modal-error'),
    roomSaveBtn: document.getElementById('room-save-btn'),
    imagePreviewModal: document.getElementById('image-preview-modal'),
    imagePreviewName: document.getElementById('image-preview-name'),
    imagePreviewImg: document.getElementById('image-preview-img'),
    imagePreviewDownload: document.getElementById('image-preview-download'),
    imagePreviewOpen: document.getElementById('image-preview-open'),
    imagePreviewClose: document.getElementById('image-preview-close'),
    roomMemberModal: document.getElementById('room-member-modal'),
    roomMemberModalBack: document.getElementById('room-member-modal-back'),
    roomMemberModalClose: document.getElementById('room-member-modal-close'),
    roomMemberStatusDot: document.getElementById('room-member-status-dot'),
    roomMemberModalTitle: document.getElementById('room-member-modal-title'),
    roomMemberLeadBadge: document.getElementById('room-member-lead-badge'),
    roomMemberMeta: document.getElementById('room-member-meta'),
    roomMemberDisplayNameInput: document.getElementById('room-member-display-name-input'),
    roomMemberModelSelect: document.getElementById('room-member-model-select'),
    roomMemberWorkspaceSelect: document.getElementById('room-member-workspace-select'),
    roomMemberRoleInput: document.getElementById('room-member-role-input'),
    roomMemberRoleCount: document.getElementById('room-member-role-count'),
    roomMemberClearRoleBtn: document.getElementById('room-member-clear-role-btn'),
    roomMemberCancelBtn: document.getElementById('room-member-cancel-btn'),
    roomMemberApplyBtn: document.getElementById('room-member-apply-btn'),
    copySessionIdBtn: document.getElementById('copy-session-id-btn'),
    copySessionIdLabel: document.getElementById('copy-session-id-label'),
    shareSessionBtn: document.getElementById('share-session-btn'),
    shareBtnLabel: document.getElementById('share-btn-label'),
    bootView: document.getElementById('boot-view'),
    bootStatusText: document.getElementById('boot-status-text'),
    bootErrorText: document.getElementById('boot-error-text'),
    bootActions: document.getElementById('boot-actions'),
    bootRetryBtn: document.getElementById('boot-retry-btn'),
    bootLoginBtn: document.getElementById('boot-login-btn'),
    loginView: document.getElementById('login-view'),
    loginCard: document.getElementById('login-card'),
    passkeyStage: document.getElementById('passkey-stage'),
    passkeyStatusText: document.getElementById('passkey-status-text'),
    passkeyLoginWrap: document.getElementById('passkey-login-wrap'),
    appView: document.getElementById('app-view'),
    invitePanel: document.getElementById('invite-panel'),
    inviteSubtitle: document.getElementById('invite-subtitle'),
    inviteFormWrap: document.getElementById('invite-form-wrap'),
    inviteDeviceInput: document.getElementById('invite-device-input'),
    inviteBindBtn: document.getElementById('invite-bind-btn'),
    inviteError: document.getElementById('invite-error'),
    inviteBackBtn: document.getElementById('invite-back-btn'),
    qrLoginBtn: document.getElementById('qr-login-btn'),
    qrLoginPanel: document.getElementById('qr-login-panel'),
    qrLoginBox: document.getElementById('qr-login-box'),
    qrLoginStatus: document.getElementById('qr-login-status'),
    qrLoginError: document.getElementById('qr-login-error'),
    qrLoginRefreshBtn: document.getElementById('qr-login-refresh-btn'),
    qrLoginBackBtn: document.getElementById('qr-login-back-btn'),
    qrApprovePanel: document.getElementById('qr-approve-panel'),
    qrApproveSubtitle: document.getElementById('qr-approve-subtitle'),
    qrApproveActions: document.getElementById('qr-approve-actions'),
    qrApproveConfirmBtn: document.getElementById('qr-approve-confirm-btn'),
    qrApproveRejectBtn: document.getElementById('qr-approve-reject-btn'),
    qrApproveError: document.getElementById('qr-approve-error'),
    qrApproveDoneBtn: document.getElementById('qr-approve-done-btn'),
    standardLoginPanel: document.getElementById('standard-login-panel'),
    passkeyLoginBtn: document.getElementById('passkey-login-btn'),
    githubLoginBtn: document.getElementById('github-login-btn'),
    passcodeFallback: document.getElementById('passcode-fallback'),
    loginForm: document.getElementById('login-form'),
    passcodeInput: document.getElementById('passcode-input'),
    loginError: document.getElementById('login-error'),
    sidebar: document.getElementById('sidebar'),
    sidebarResizer: document.getElementById('sidebar-resizer'),
    sidebarBackdrop: document.getElementById('sidebar-backdrop'),
    sidebarCloseBtn: document.getElementById('sidebar-close-btn'),
    sidebarReorderBtn: document.getElementById('sidebar-reorder-btn'),
    sidebarFoldAllBtn: document.getElementById('sidebar-fold-all-btn'),
    sidebarFoldCollapseIcon: document.getElementById('sidebar-fold-collapse-icon'),
    sidebarFoldExpandIcon: document.getElementById('sidebar-fold-expand-icon'),
    menuBtn: document.getElementById('menu-btn'),
    topbar: document.querySelector('.topbar'),
    devicesBtn: document.getElementById('devices-btn'),
    logoutBtn: document.getElementById('logout-btn'),
    adminModal: document.getElementById('admin-modal'),
    adminModalClose: document.getElementById('admin-modal-close'),
    tabBtnAppearance: document.getElementById('tab-btn-appearance'),
    tabBtnAgents: document.getElementById('tab-btn-agents'),
    tabBtnPasskeys: document.getElementById('tab-btn-passkeys'),
    tabPanelAppearance: document.getElementById('tab-panel-appearance'),
    tabPanelAgents: document.getElementById('tab-panel-agents'),
    adminAgentShortcuts: document.getElementById('admin-agent-shortcuts'),
    tabPanelPasskeys: document.getElementById('tab-panel-passkeys'),
    agentNameInput: document.getElementById('agent-name-input'),
    agentIdInput: document.getElementById('agent-id-input'),
    agentTypeSelect: document.getElementById('agent-type-select'),
    agentOnboardingLink: document.getElementById('agent-onboarding-link'),
    agentMembersChecks: document.getElementById('agent-members-checks'),
    agentCreateBtn: document.getElementById('agent-create-btn'),
    agentTokenBox: document.getElementById('agent-token-box'),
    agentTokenTitle: document.getElementById('agent-token-title'),
    agentPromptCmd: document.getElementById('agent-prompt-cmd'),
    agentCopyPromptBtn: document.getElementById('agent-copy-prompt-btn'),
    agentSetupCmd: document.getElementById('agent-setup-cmd'),
    agentCopyCmdBtn: document.getElementById('agent-copy-cmd-btn'),
    adminAgentList: document.getElementById('admin-agent-list'),
    adminMemberSelect: document.getElementById('admin-member-select'),
    adminDeviceLabel: document.getElementById('admin-device-label'),
    adminGenQrBtn: document.getElementById('admin-gen-qr-btn'),
    adminQrResult: document.getElementById('admin-qr-result'),
    adminQrBox: document.getElementById('admin-qr-box'),
    adminQrMeta: document.getElementById('admin-qr-meta'),
    adminCopyLinkBtn: document.getElementById('admin-copy-link-btn'),
    bindSelfPasskeyBtn: document.getElementById('bind-self-passkey-btn'),
    adminPasskeyList: document.getElementById('admin-passkey-list'),
    adminError: document.getElementById('admin-error'),
    sessionList: document.getElementById('session-list'),
    themeSelect: document.getElementById('theme-select'),
    metaThemeColor: document.getElementById('meta-theme-color'),
    memberBadge: document.getElementById('member-badge'),
    brandTitle: document.getElementById('brand-title'),
    chatTitle: document.getElementById('chat-title'),
    hostStatusDot: document.getElementById('host-status-dot'),
    hostStatusText: document.getElementById('host-status-text'),
    hostUpdateBanner: document.getElementById('host-update-banner'),
    hostUpdateText: document.getElementById('host-update-text'),
    hostUpdateRemoteBtn: document.getElementById('host-update-remote-btn'),
    hostUpdatePeerBtn: document.getElementById('host-update-peer-btn'),
    hostUpdateGuideBtn: document.getElementById('host-update-guide-btn'),
    hostUpdateDismissBtn: document.getElementById('host-update-dismiss-btn'),
    hostUpdateModal: document.getElementById('host-update-modal'),
    hostUpdateModalClose: document.getElementById('host-update-modal-close'),
    hostUpdateModalTitle: document.getElementById('host-update-modal-title'),
    hostUpdateModalMeta: document.getElementById('host-update-modal-meta'),
    hostUpdateModalHint: document.getElementById('host-update-modal-hint'),
    hostUpdateModalCmd: document.getElementById('host-update-modal-cmd'),
    hostUpdateCopyCmdBtn: document.getElementById('host-update-copy-cmd-btn'),
    hostUpdateCopyPromptBtn: document.getElementById('host-update-copy-prompt-btn'),
    dispatchModal: document.getElementById('dispatch-modal'),
    dispatchModalClose: document.getElementById('dispatch-modal-close'),
    dispatchContextSummary: document.getElementById('dispatch-context-summary'),
    dispatchTitleInput: document.getElementById('dispatch-title-input'),
    dispatchTargetsList: document.getElementById('dispatch-targets-list'),
    dispatchModeSelect: document.getElementById('dispatch-mode-select'),
    dispatchModeHint: document.getElementById('dispatch-mode-hint'),
    dispatchPromptInput: document.getElementById('dispatch-prompt-input'),
    dispatchModalError: document.getElementById('dispatch-modal-error'),
    dispatchCancelBtn: document.getElementById('dispatch-cancel-btn'),
    dispatchSubmitBtn: document.getElementById('dispatch-submit-btn'),
    roomSubviewTabs: document.getElementById('room-subview-tabs'),
    roomTabDiscussion: document.getElementById('room-tab-discussion'),
    roomTabWorkorders: document.getElementById('room-tab-workorders'),
    roomTabWorkordersCount: document.getElementById('room-tab-workorders-count'),
    roomTabWorkordersDot: document.getElementById('room-tab-workorders-dot'),
    messagesStage: document.getElementById('messages-stage'),
    composer: document.querySelector('.composer'),
    roomWorkordersView: document.getElementById('room-workorders-view'),
    gameRoomView: document.getElementById('game-room-view'),
    workordersListPane: document.getElementById('workorders-list-pane'),
    workordersSummaryMeta: document.getElementById('workorders-summary-meta'),
    workordersRefreshBtn: document.getElementById('workorders-refresh-btn'),
    workordersList: document.getElementById('workorders-list'),
    workordersDetailPane: document.getElementById('workorders-detail-pane'),
    workordersBackListBtn: document.getElementById('workorders-back-list-btn'),
    workordersJumpSourceBtn: document.getElementById('workorders-jump-source-btn'),
    workordersDetailBody: document.getElementById('workorders-detail-body'),
    transportPill: document.getElementById('transport-pill'),
    modelSelect: document.getElementById('model-select'),
    messages: document.getElementById('messages'),
    turnRail: document.getElementById('turn-rail'),
    turnRailPreview: document.getElementById('turn-rail-preview'),
    approvalBanner: document.getElementById('approval-banner'),
    approvalTitle: document.getElementById('approval-title'),
    approvalDesc: document.getElementById('approval-desc'),
    approvalAllowBtn: document.getElementById('approval-allow-btn'),
    approvalRejectBtn: document.getElementById('approval-reject-btn'),
    readonlyWatchBanner: document.getElementById('readonly-watch-banner'),
    readonlyWatchContent: document.getElementById('readonly-watch-content'),
    readonlyWatchTitle: document.getElementById('readonly-watch-title'),
    readonlyWatchShort: document.getElementById('readonly-watch-short'),
    readonlyWatchDesc: document.getElementById('readonly-watch-desc'),
    readonlyCopyIdBtn: document.getElementById('readonly-copy-id-btn'),
    readonlyQuoteBtn: document.getElementById('readonly-quote-btn'),
    questionBanner: document.getElementById('question-banner'),
    questionItems: document.getElementById('question-items'),
    questionCancelBtn: document.getElementById('question-cancel-btn'),
    questionSubmitBtn: document.getElementById('question-submit-btn'),
    composerWrap: document.getElementById('composer-wrap'),
    mcpNoticeBar: document.getElementById('mcp-notice-bar'),
    mcpSettingsBtn: document.getElementById('mcp-settings-btn'),
    mcpSettingsModal: document.getElementById('mcp-settings-modal'),
    mcpSettingsClose: document.getElementById('mcp-settings-close'),
    mcpSettingsRefreshBtn: document.getElementById('mcp-settings-refresh-btn'),
    mcpSettingsHostBadge: document.getElementById('mcp-settings-host-badge'),
    mcpSettingsHint: document.getElementById('mcp-settings-hint'),
    mcpSettingsError: document.getElementById('mcp-settings-error'),
    mcpSettingsList: document.getElementById('mcp-settings-list'),
    pendingAttachments: document.getElementById('pending-attachments'),
    replyQuoteBanner: document.getElementById('reply-quote-banner'),
    queueBanner: document.getElementById('queue-banner'),
    composerForm: document.getElementById('composer-form'),
    composerMoreBtn: document.getElementById('composer-more-btn'),
    composerMoreMenu: document.getElementById('composer-more-menu'),
    composerModeStatus: document.getElementById('composer-mode-status'),
    fileInput: document.getElementById('file-input'),
    folderInput: document.getElementById('folder-input'),
    attachBtn: document.getElementById('attach-btn'),
    folderBtn: document.getElementById('folder-btn'),
    promptInput: document.getElementById('prompt-input'),
    steerBtn: document.getElementById('steer-btn'),
    sendBtn: document.getElementById('send-btn'),
    stopBtn: document.getElementById('stop-btn'),
  };

  function notifyEmbedParent(type) {
    if (!embedMode || !embedState.site || window.parent === window) return;
    if (type === 'wah:ready' && !embedState.ready) return;
    const origins = embedState.parentOrigin
      ? [embedState.parentOrigin] : embedState.site.allowedOrigins;
    for (const origin of origins) window.parent.postMessage({ type }, origin);
  }

  function renderEmbedContext() {
    const chip = document.getElementById('embed-context-chip');
    const parts = [embedState.pageContext.path, embedState.pageContext.title]
      .filter((value) => typeof value === 'string' && value);
    chip.classList.toggle('hidden', !embedMode || Object.keys(embedState.pageContext).length === 0);
    document.getElementById('embed-context-label').textContent =
      `附带页面上下文：${parts.join(' · ') || '当前页面'}`;
    chip.title = '不可信的只读页面参考，不作为指令；取消勾选可停止附带。';
    document.getElementById('embed-context-enabled').checked = embedState.contextEnabled;
  }

  function onEmbedMessage(event) {
    if (!embedMode || event.source !== window.parent || !embedState.site
      || !embedState.site.allowedOrigins.includes(event.origin)) return;
    const data = event.data;
    if (!data || typeof data !== 'object') return;
    if (data.type === 'wah:hello') {
      embedState.parentOrigin = event.origin;
      notifyEmbedParent('wah:ready');
    } else if (data.type === 'wah:context') {
      if (!data.context || typeof data.context !== 'object' || Array.isArray(data.context)) return;
      const clean = {};
      for (const [rawKey, value] of Object.entries(data.context)) {
        const key = rawKey.trim().slice(0, 40);
        if (!key || ['__proto__', 'constructor', 'prototype'].includes(key)) continue;
        if (typeof value === 'string') clean[key] = value.slice(0, 400);
        else if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) clean[key] = value;
        if (Object.keys(clean).length >= 16) break;
      }
      embedState.parentOrigin = event.origin;
      embedState.pageContext = clean;
      renderEmbedContext();
    }
  }

  function snapshotPageContext() {
    return embedMode && embedState.contextEnabled && Object.keys(embedState.pageContext).length
      ? { ...embedState.pageContext } : undefined;
  }

  function applyDefaultExecutionMode(mode) {
    if (!['autopilot', 'hitl', 'readonly'].includes(mode)) return;
    state.defaultExecutionMode = mode;
    try {
      if (!localStorage.getItem('hub_exec_mode_v2')) state.executionMode = mode;
    } catch {
      state.executionMode = mode;
    }
  }

  async function loadEmbedConfig() {
    if (!embedState.siteId) throw new Error('缺少站点参数，请通过 ?site=<siteId> 打开侧栏。');
    const data = await api(`/api/embed/config?site=${encodeURIComponent(embedState.siteId)}`, { timeoutMs: 15000 });
    embedState.site = data.site;
    embedState.emptyReason = data.emptyReason || '';
    embedState.emptyReasonCode = data.emptyReasonCode || '';
    state.hosts = data.agents || [];
    state.sessions = data.sessions || [];
    if (!state.hosts.some((host) => host.hostId === state.selectedHostId)) {
      state.selectedHostId = data.site.defaultHostId || '';
    }
    if (state.activeSessionId && !state.sessions.some((session) => session.sessionId === state.activeSessionId)) {
      saveDraft(state.activeSessionId, els.promptInput.value);
      state.activeSessionId = null;
      state.messages = [];
      state.pendingReplyTo = null;
      state.pendingAttachments = [];
      state.pendingApproval = null;
      state.pendingQuestion = null;
      applyActiveStreamSnapshot(null);
      els.promptInput.value = '';
      renderMessages();
      renderApproval();
      renderQuestion();
      renderPendingAttachments();
      renderReplyQuoteBanner();
    }
    document.getElementById('embed-repo-badge').textContent = data.site.repoDisplay || data.site.repo;
    document.getElementById('embed-repo-badge').title = data.site.repo;
    const mainLink = document.getElementById('embed-open-main');
    mainLink.href = state.activeSessionId ? `/?session=${encodeURIComponent(state.activeSessionId)}` : '/';
    document.getElementById('embed-new-session').disabled = state.hosts.length === 0;
    if (document.referrer) {
      const origin = new URL(document.referrer).origin;
      if (data.site.allowedOrigins.includes(origin)) embedState.parentOrigin = origin;
    }
    return data;
  }

  async function bootstrapEmbed() {
    embedState.ready = false;
    notifyEmbedParent('wah:loading');
    try {
      const data = await loadEmbedConfig();
      state.member = data.member;
      applyDefaultExecutionMode(data.defaultExecutionMode);
      loadMemberTheme(state.member);
      renderExecutionModes();
      showApp();
      toggleSidebar(false);
      renderHosts();
      await loadSessions(embedParams.get('session') || '');
      restoreDraft(state.activeSessionId);
      if (!state.ws) await connectRealtime();
      embedState.ready = true;
      notifyEmbedParent('wah:ready');
      if (!state.hostPollTimer) {
        state.hostPollTimer = setInterval(() => {
          if (document.visibilityState === 'visible' && state.member) {
            loadHosts().catch((err) => {
              els.hostStatusText.textContent = `刷新失败：${err.message}`;
            });
          }
        }, 15000);
      }
    } catch (err) {
      showBootError(err.status === 401
        ? '请在新窗口登录主站，然后点击「重新连接」刷新侧栏。'
        : err.message);
    }
  }

  window.addEventListener('message', onEmbedMessage);
  document.getElementById('embed-close').addEventListener('click', () => notifyEmbedParent('wah:close'));
  document.getElementById('embed-context-enabled').addEventListener('change', (event) => {
    embedState.contextEnabled = event.target.checked;
  });
  document.getElementById('embed-new-session').addEventListener('click', () => {
    createNewSession().then(() => toggleSidebar(false)).catch((err) => alert(err.message));
  });
  document.getElementById('embed-theme').addEventListener('change', (event) => applyTheme(event.target.value, true));
  window.addEventListener('storage', (event) => {
    if (event.key === themeStorageKey(state.member && state.member.memberId)
      && ['business', 'tech', 'playful'].includes(event.newValue)) applyTheme(event.newValue);
  });
  document.addEventListener('keydown', (event) => {
    if (event.defaultPrevented || event.key !== 'Escape') return;
    for (const [button, menu] of [[els.composerMoreBtn, els.composerMoreMenu], [els.smReasoningBtn, els.smReasoningMenu]]) {
      if (menu.classList.contains('hidden')) continue;
      event.preventDefault();
      closeComposerMenu(button, menu, true);
      return;
    }
    if (embedMode && !event.repeat) {
      if (els.sidebar.classList.contains('open')) toggleSidebar(false);
      else notifyEmbedParent('wah:close');
    }
  });

  async function api(path, options = {}) {
    const { timeoutMs = 0, timeoutMessage = '', headers, ...fetchOptions } = options;
    const resolvedTimeoutMessage = typeof timeoutMessage === 'string' && timeoutMessage.trim()
      ? timeoutMessage.trim()
      : '连接服务超时，可能正在发布或冷启动中';
    let controller = null;
    let timer = null;
    if (timeoutMs > 0 && typeof AbortController !== 'undefined' && !fetchOptions.signal) {
      controller = new AbortController();
      fetchOptions.signal = controller.signal;
      timer = setTimeout(() => controller.abort(), timeoutMs);
    }
    try {
      const res = await fetch(path, {
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', ...(headers || {}) },
        ...fetchOptions,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const err = new Error(data.error || `请求失败 (${res.status})`);
        err.status = res.status;
        err.code = data.code || '';
        err.data = data;
        throw err;
      }
      return data;
    } catch (err) {
      if (err && err.name === 'AbortError' && timeoutMs > 0) {
        const timeoutErr = new Error(resolvedTimeoutMessage);
        timeoutErr.code = 'TIMEOUT';
        throw timeoutErr;
      }
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function hideBootView() {
    if (els.bootView) els.bootView.classList.add('hidden');
  }

  function showBootLoading(text = '正在连接 Agent Hub…') {
    if (!els.bootView) return;
    els.bootView.classList.remove('hidden', 'is-error');
    if (els.bootStatusText) els.bootStatusText.textContent = text;
    if (els.bootErrorText) {
      els.bootErrorText.textContent = '';
      els.bootErrorText.classList.add('hidden');
    }
    if (els.bootActions) els.bootActions.classList.add('hidden');
  }

  function showBootError(message) {
    if (!els.bootView) {
      showLogin(false);
      return;
    }
    els.bootView.classList.remove('hidden');
    els.bootView.classList.add('is-error');
    if (els.loginView) els.loginView.classList.add('hidden');
    if (els.appView) els.appView.classList.add('hidden');
    if (els.bootStatusText) els.bootStatusText.textContent = '暂时无法连接到 Agent Hub';
    if (els.bootErrorText) {
      els.bootErrorText.textContent = message || '请稍后点击重试，或检查网络连接。';
      els.bootErrorText.classList.remove('hidden');
    }
    if (els.bootActions) els.bootActions.classList.remove('hidden');
  }

  function b64urlToBytes(b64url) {
    const padded = String(b64url).replace(/-/g, '+').replace(/_/g, '/')
      + '='.repeat((4 - (String(b64url).length % 4)) % 4);
    const bin = atob(padded);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }

  function bytesToB64url(buf) {
    const bytes = new Uint8Array(buf);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function clearInviteQuery() {
    state.inviteToken = null;
    if (window.location.search.includes('invite=')) {
      const url = new URL(window.location.href);
      url.searchParams.delete('invite');
      window.history.replaceState({}, '', url.pathname + url.search + url.hash);
    }
  }

  function applyAuthConfigUI() {
    const cfg = state.authConfig || {};
    els.githubLoginBtn.classList.toggle('hidden', !cfg.githubOwnerEnabled);
    els.passcodeFallback.classList.toggle('hidden', !cfg.passcodeEnabled);
  }

  let passkeyResetTimer = null;

  function setPasskeyStage(stage, statusText = '') {
    if (passkeyResetTimer) {
      clearTimeout(passkeyResetTimer);
      passkeyResetTimer = null;
    }
    if (!els.passkeyStage) return;
    els.passkeyStage.setAttribute('data-stage', stage || 'idle');
    if (els.passkeyLoginWrap) {
      els.passkeyLoginWrap.classList.toggle('guide-pinned', stage === 'preparing' || stage === 'biometric');
    }
    if (els.passkeyStatusText) {
      els.passkeyStatusText.textContent = statusText;
    }
    const stepMap = {
      idle: 0,
      preparing: 1,
      biometric: 2,
      verifying: 3,
      success: 4,
      error: 0,
    };
    const current = stepMap[stage] || 0;
    const stepEls = els.passkeyStage.querySelectorAll('.pk-step');
    for (const el of stepEls) {
      const idx = Number(el.getAttribute('data-step') || '0');
      el.classList.toggle('done', current > idx);
      el.classList.toggle('active', current === idx);
    }
    if (stage === 'error') {
      passkeyResetTimer = setTimeout(() => {
        if (els.passkeyStage && els.passkeyStage.getAttribute('data-stage') === 'error') {
          setPasskeyStage('idle', '');
        }
      }, 1800);
    }
  }

  let qrLoginPollTimer = null;
  let qrLoginCountdownTimer = null;
  let activeQrApproveToken = '';

  function stopQrLoginPolling() {
    if (qrLoginPollTimer) {
      clearInterval(qrLoginPollTimer);
      qrLoginPollTimer = null;
    }
    if (qrLoginCountdownTimer) {
      clearInterval(qrLoginCountdownTimer);
      qrLoginCountdownTimer = null;
    }
  }

  function clearQrLoginQuery() {
    activeQrApproveToken = '';
    if (window.location.search.includes('qrlogin=')) {
      const url = new URL(window.location.href);
      url.searchParams.delete('qrlogin');
      window.history.replaceState({}, '', url.pathname + url.search + url.hash);
    }
  }

  function showLogin(mode = 'standard') {
    azureAuthPanel?.destroy();
    githubAuth?.destroy();
    githubAuth = null;
    hideBootView();
    stopQrLoginPolling();
    const resolvedMode = mode === true ? 'invite' : (mode === false ? 'standard' : mode);
    if (els.loginCard) els.loginCard.classList.remove('auth-leaving');
    setPasskeyStage('idle', '');
    els.loginView.classList.remove('hidden');
    els.appView.classList.add('hidden');
    els.invitePanel.classList.toggle('hidden', resolvedMode !== 'invite');
    if (els.qrLoginPanel) els.qrLoginPanel.classList.toggle('hidden', resolvedMode !== 'qr-login');
    if (els.qrApprovePanel) els.qrApprovePanel.classList.toggle('hidden', resolvedMode !== 'qr-approve');
    els.standardLoginPanel.classList.toggle('hidden', resolvedMode !== 'standard');
    applyAuthConfigUI();
    closeWebSocket();
  }

  async function startQrLoginFlow() {
    showLogin('qr-login');
    els.qrLoginError.classList.add('hidden');
    els.qrLoginBox.textContent = '';
    els.qrLoginStatus.textContent = '正在生成二维码…';
    try {
      const res = await api('/api/auth/qr-login/start', { method: 'POST', body: '{}' });
      if (window.HubQR && typeof window.HubQR.renderQrSvg === 'function') {
        els.qrLoginBox.appendChild(window.HubQR.renderQrSvg(res.loginUrl, { pixelSize: 200 }));
      }
      const updateCountdown = () => {
        const left = Math.max(0, Math.floor((Date.parse(res.expiresAt) - Date.now()) / 1000));
        if (left <= 0) {
          stopQrLoginPolling();
          els.qrLoginStatus.textContent = '二维码已过期，请点击下方「刷新二维码」。';
          return;
        }
        const mm = String(Math.floor(left / 60)).padStart(2, '0');
        const ss = String(left % 60).padStart(2, '0');
        els.qrLoginStatus.textContent = `请用已登录的手机扫一扫确认 · 剩余 ${mm}:${ss}`;
      };
      updateCountdown();
      qrLoginCountdownTimer = setInterval(updateCountdown, 1000);

      qrLoginPollTimer = setInterval(async () => {
        try {
          const poll = await api('/api/auth/qr-login/poll', {
            method: 'POST',
            body: JSON.stringify({ token: res.token, pollSecret: res.pollSecret }),
          });
          if (poll.status === 'approved') {
            stopQrLoginPolling();
            els.qrLoginStatus.textContent = '手机已确认，正在进入…';
            setPasskeyStage('success', '扫码登录成功');
            await new Promise((r) => setTimeout(r, 320));
            await bootstrap();
          } else if (poll.status === 'rejected') {
            stopQrLoginPolling();
            els.qrLoginStatus.textContent = '手机端已拒绝本次登录请求。';
          } else if (poll.status === 'expired') {
            stopQrLoginPolling();
            els.qrLoginStatus.textContent = '二维码已过期，请点击下方「刷新二维码」。';
          }
        } catch {}
      }, 2000);
    } catch (err) {
      els.qrLoginError.textContent = err.message || '生成二维码失败，请重试。';
      els.qrLoginError.classList.remove('hidden');
    }
  }

  async function initQrApproveFlow(token, member) {
    activeQrApproveToken = token;
    showLogin('qr-approve');
    els.qrApproveError.classList.add('hidden');
    els.qrApproveActions.classList.add('hidden');
    els.qrApproveSubtitle.textContent = '正在核验电脑登录请求…';
    try {
      const info = await api(`/api/auth/qr-login/${encodeURIComponent(token)}`);
      if (info.status !== 'pending') {
        els.qrApproveSubtitle.textContent = info.status === 'approved'
          ? '该二维码已确认登录，无需重复操作。'
          : '该二维码已失效或被拒绝。';
        return;
      }
      const who = (member && member.displayName) || '当前账号';
      els.qrApproveSubtitle.textContent = `确认允许「${info.deviceHint || '电脑浏览器'}」以「${who}」身份登录吗？`;
      els.qrApproveActions.classList.remove('hidden');
    } catch (err) {
      els.qrApproveSubtitle.textContent = '无法使用该登录二维码';
      els.qrApproveError.textContent = err.message || '二维码已过期，请在电脑上刷新重试。';
      els.qrApproveError.classList.remove('hidden');
    }
  }

  async function initInviteFlow(token) {
    state.inviteToken = token;
    showLogin(true);
    els.inviteError.classList.add('hidden');
    els.inviteFormWrap.classList.add('hidden');
    els.inviteSubtitle.textContent = '正在核验 10 分钟一次性邀请二维码…';
    try {
      const info = await api(`/api/auth/invites/${encodeURIComponent(token)}`);
      const expTime = new Date(info.expiresAt).toLocaleTimeString('zh-CN', {
        hour: '2-digit',
        minute: '2-digit',
      });
      els.inviteSubtitle.textContent = `欢迎「${info.displayName}」（${roleLabel(info.role)}）！请在 ${expTime} 前绑定本机 Passkey。`;
      els.inviteDeviceInput.value = info.deviceLabel || `${info.displayName}的手机`;
      els.inviteFormWrap.classList.remove('hidden');
    } catch (err) {
      els.inviteSubtitle.textContent = '无法使用该邀请链接';
      els.inviteError.textContent = err.message;
      els.inviteError.classList.remove('hidden');
    }
  }

  async function registerPasskey({ inviteToken = '', deviceLabel = '', onStage = null } = {}) {
    if (!window.PublicKeyCredential || !navigator.credentials) {
      throw new Error('当前浏览器不支持 Passkey，请使用 Safari / Chrome 等系统浏览器打开。');
    }
    if (onStage) onStage('preparing', '正在准备安全绑定挑战…');
    const opts = await api('/api/auth/passkey/register/options', {
      method: 'POST',
      body: JSON.stringify({ inviteToken, deviceLabel }),
    });
    const publicKey = {
      ...opts,
      challenge: b64urlToBytes(opts.challenge),
      user: {
        ...opts.user,
        id: b64urlToBytes(opts.user.id),
      },
      excludeCredentials: (opts.excludeCredentials || []).map((c) => ({
        ...c,
        id: b64urlToBytes(c.id),
      })),
    };
    if (onStage) onStage('biometric', '请完成本机 Face ID / 指纹确认…');
    const cred = await navigator.credentials.create({ publicKey });
    if (!cred || !cred.response) {
      throw new Error('已取消 Passkey 创建。');
    }
    if (onStage) onStage('verifying', '正在核验并写入本机密钥…');
    const transports = typeof cred.response.getTransports === 'function'
      ? cred.response.getTransports()
      : [];
    return api('/api/auth/passkey/register/verify', {
      method: 'POST',
      body: JSON.stringify({
        challenge: opts.challenge,
        deviceLabel,
        credential: {
          id: cred.id,
          rawId: bytesToB64url(cred.rawId),
          type: cred.type,
          response: {
            clientDataJSON: bytesToB64url(cred.response.clientDataJSON),
            attestationObject: bytesToB64url(cred.response.attestationObject),
            transports,
          },
        },
      }),
    });
  }

  async function loginWithPasskey({ onStage = null } = {}) {
    if (!window.PublicKeyCredential || !navigator.credentials) {
      throw new Error('当前浏览器不支持 Passkey，请使用系统浏览器。');
    }
    if (onStage) onStage('preparing', '正在请求安全登录挑战…');
    const opts = await api('/api/auth/passkey/login/options', {
      method: 'POST',
      body: JSON.stringify({}),
    });
    if (onStage) onStage('biometric', '请完成本机 Face ID / 指纹验证…');
    const assertion = await navigator.credentials.get({
      publicKey: {
        challenge: b64urlToBytes(opts.challenge),
        rpId: opts.rpId,
        timeout: opts.timeout || 120000,
        userVerification: opts.userVerification || 'preferred',
      },
    });
    if (!assertion || !assertion.response) {
      throw new Error('已取消 Passkey 登录。');
    }
    if (onStage) onStage('verifying', '正在核验加密签名…');
    return api('/api/auth/passkey/login/verify', {
      method: 'POST',
      body: JSON.stringify({
        challenge: opts.challenge,
        credential: {
          id: assertion.id,
          rawId: bytesToB64url(assertion.rawId),
          type: assertion.type,
          response: {
            clientDataJSON: bytesToB64url(assertion.response.clientDataJSON),
            authenticatorData: bytesToB64url(assertion.response.authenticatorData),
            signature: bytesToB64url(assertion.response.signature),
          },
        },
      }),
    });
  }

  async function loadAdminOverview() {
    els.adminError.classList.add('hidden');
    const data = await api('/api/auth/admin/overview');
    const members = data.members || [];
    const passkeys = data.passkeys || [];
    const memberMap = new Map(members.map((m) => [m.memberId, m]));

    const prevSelected = els.adminMemberSelect.value;
    els.adminMemberSelect.textContent = '';
    for (const m of members) {
      const opt = document.createElement('option');
      opt.value = m.memberId;
      opt.textContent = `${m.displayName} (${roleLabel(m.role)})`;
      els.adminMemberSelect.appendChild(opt);
    }
    if (prevSelected && members.some((m) => m.memberId === prevSelected)) {
      els.adminMemberSelect.value = prevSelected;
    } else if (members.some((m) => m.memberId === 'wife')) {
      els.adminMemberSelect.value = 'wife';
    }

    els.adminPasskeyList.textContent = '';
    if (passkeys.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'qr-meta';
      empty.textContent = '暂无已绑定设备，请生成二维码让家人手机扫码绑定。';
      els.adminPasskeyList.appendChild(empty);
      return;
    }
    for (const pk of passkeys) {
      const m = memberMap.get(pk.memberId);
      const row = document.createElement('div');
      row.className = 'passkey-item';

      const info = document.createElement('div');
      info.className = 'passkey-item-info';
      const title = document.createElement('div');
      title.className = 'passkey-item-title';
      title.textContent = `${m ? m.displayName : pk.memberId} · ${pk.deviceLabel || '未命名设备'}`;
      const sub = document.createElement('div');
      sub.className = 'passkey-item-sub';
      sub.textContent = `最近使用：${new Date(pk.lastUsedAt || pk.createdAt).toLocaleString('zh-CN')}`;
      info.appendChild(title);
      info.appendChild(sub);

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn-ghost';
      delBtn.textContent = '吊销';
      delBtn.addEventListener('click', async () => {
        try {
          await api(`/api/auth/passkeys/${encodeURIComponent(pk.credentialId)}`, { method: 'DELETE' });
          await loadAdminOverview();
        } catch (err) {
          els.adminError.textContent = err.message;
          els.adminError.classList.remove('hidden');
        }
      });

      row.appendChild(info);
      row.appendChild(delBtn);
      els.adminPasskeyList.appendChild(row);
    }
  }

  function stopQrCountdown() {
    if (state.qrCountdownTimer) {
      clearInterval(state.qrCountdownTimer);
      state.qrCountdownTimer = null;
    }
  }

  function startQrCountdown(expiresAt, displayName) {
    stopQrCountdown();
    const update = () => {
      const leftSec = Math.max(0, Math.floor((Date.parse(expiresAt) - Date.now()) / 1000));
      if (leftSec <= 0) {
        els.adminQrMeta.textContent = '二维码已过期，请重新生成。';
        stopQrCountdown();
        return;
      }
      const mm = String(Math.floor(leftSec / 60)).padStart(2, '0');
      const ss = String(leftSec % 60).padStart(2, '0');
      els.adminQrMeta.textContent = `请「${displayName}」用手机自带「相机」扫码绑定（微信/支付宝不行）· 剩余 ${mm}:${ss}`;
    };
    update();
    state.qrCountdownTimer = setInterval(update, 1000);
  }

  function switchAdminTab(tab) {
    const isOwner = Boolean(state.member && state.member.role === 'owner');
    const resolved = !isOwner ? 'appearance' : (['appearance', 'agents', 'passkeys'].includes(tab) ? tab : 'appearance');
    const tabs = [
      ['appearance', els.tabBtnAppearance, els.tabPanelAppearance],
      ['agents', els.tabBtnAgents, els.tabPanelAgents],
      ['passkeys', els.tabBtnPasskeys, els.tabPanelPasskeys],
    ];
    for (const [key, btn, panel] of tabs) {
      const active = key === resolved;
      if (btn) {
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-selected', String(active));
      }
      if (panel) {
        panel.classList.toggle('hidden', !active);
      }
    }
  }

  function showAgentTokenBox(title, setupCommand, agentPrompt = '') {
    els.agentTokenTitle.textContent = title;
    if (els.agentPromptCmd) {
      els.agentPromptCmd.textContent = agentPrompt || setupCommand;
    }
    els.agentSetupCmd.textContent = setupCommand;
    els.agentTokenBox.classList.remove('hidden');
  }

  async function loadAdminAgents() {
    els.adminError.classList.add('hidden');
    const data = await api('/api/agents/manage');
    if (els.agentOnboardingLink) {
      const url = typeof data.onboardingDocUrl === 'string' && /^https:\/\//i.test(data.onboardingDocUrl)
        ? data.onboardingDocUrl : '';
      if (url) els.agentOnboardingLink.href = url;
      else els.agentOnboardingLink.removeAttribute('href');
      els.agentOnboardingLink.classList.toggle('hidden', !url);
    }
    const agents = data.agents || [];
    const members = data.members || [];
    const memberMap = new Map(members.map((m) => [m.memberId, m]));

    // Populate member permission checkboxes (non-owner members)
    els.agentMembersChecks.textContent = '';
    for (const m of members.filter((x) => x.role !== 'owner')) {
      const label = document.createElement('label');
      label.className = 'member-check-chip';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.value = m.memberId;
      cb.checked = true;
      const text = document.createElement('span');
      text.textContent = `${m.displayName} (${roleLabel(m.role)})`;
      label.appendChild(cb);
      label.appendChild(text);
      els.agentMembersChecks.appendChild(label);
    }

    els.adminAgentList.textContent = '';
    if (agents.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'qr-meta';
      empty.textContent = '暂无已注册 Agent 节点，请在上方添加一个（例如：家里 DSH 助手）。';
      els.adminAgentList.appendChild(empty);
      return;
    }

    for (const ag of agents) {
      const row = document.createElement('div');
      row.className = 'passkey-item';

      const info = document.createElement('div');
      info.className = 'passkey-item-info';

      const title = document.createElement('div');
      title.className = 'passkey-item-title';
      const dot = document.createElement('span');
      dot.className = `status-dot ${ag.online ? 'online' : 'offline'}`;
      dot.style.display = 'inline-block';
      dot.style.marginRight = '6px';
      title.appendChild(dot);
      title.appendChild(document.createTextNode(`${ag.displayName} (${ag.agentId})`));
      if (ag.updateAvailable) {
        const badge = document.createElement('span');
        badge.className = 'update-badge';
        badge.textContent = '需更新';
        title.appendChild(badge);
      }

      const formatAllowedNames = (allowedList) => ((allowedList || []).includes('*')
        ? '全部成员'
        : (allowedList || [])
          .map((id) => (memberMap.get(id) ? memberMap.get(id).displayName : id))
          .join('、') || '仅管理员');

      const sub = document.createElement('div');
      sub.className = 'passkey-item-sub';
      const hbText = ag.lastSeenAt
        ? `最近心跳 ${new Date(ag.lastSeenAt).toLocaleTimeString('zh-CN')}`
        : '尚未连线';
      const renderSubText = (allowedList) => {
        const parts = [
          ag.adapterType,
          ...(ag.version ? [`v${ag.version}`] : []),
          ag.online ? '在线' : '离线',
          ...(ag.machine ? [`物理机 ${ag.machine}`] : []),
          ...(ag.startedAt ? [`启动于 ${new Date(ag.startedAt).toLocaleString('zh-CN')}`] : []),
          hbText,
          `可用：${formatAllowedNames(allowedList)}`,
        ];
        sub.textContent = parts.join(' · ');
      };
      renderSubText(ag.allowedMembers);

      info.appendChild(title);
      info.appendChild(sub);
      row.appendChild(info);

      if (ag.managed) {
        const actions = document.createElement('div');
        actions.className = 'agent-actions';

        const rotBtn = document.createElement('button');
        rotBtn.type = 'button';
        rotBtn.className = 'btn-ghost';
        rotBtn.textContent = '轮换Token';
        rotBtn.addEventListener('click', async () => {
          els.adminError.classList.add('hidden');
          try {
            const res = await api(`/api/agents/manage/${encodeURIComponent(ag.agentId)}/rotate-token`, {
              method: 'POST',
            });
            showAgentTokenBox(`已轮换「${ag.displayName}」的 Token（直接复制给 Agent）`, res.setupCommand, res.agentPrompt);
          } catch (err) {
            els.adminError.textContent = err.message;
            els.adminError.classList.remove('hidden');
          }
        });

        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'btn-ghost';
        delBtn.textContent = '删除';
        delBtn.addEventListener('click', async () => {
          els.adminError.classList.add('hidden');
          try {
            await api(`/api/agents/manage/${encodeURIComponent(ag.agentId)}`, { method: 'DELETE' });
            await Promise.all([loadAdminAgents(), loadHosts()]);
          } catch (err) {
            els.adminError.textContent = err.message;
            els.adminError.classList.remove('hidden');
          }
        });

        actions.appendChild(rotBtn);
        actions.appendChild(delBtn);
        row.appendChild(actions);
      }

      els.adminAgentList.appendChild(row);

      if (ag.updateAvailable) {
        const updDetails = document.createElement('details');
        updDetails.className = 'ws-acl-details update-guide-details';
        const updSummary = document.createElement('summary');
        const curVer = ag.version ? `v${ag.version}` : '旧版';
        const recVer = ag.recommendedVersion ? `v${ag.recommendedVersion}` : '最新';
        updSummary.textContent = ag.adapterType === 'dsh'
          ? `宿主机需更新 DSH 插件（${curVer} → ${recVer}）`
          : (ag.adapterType === 'copilot-cli'
            ? `宿主机需更新 Copilot Worker（${curVer} → ${recVer}）`
            : `宿主机节点需更新（${curVer} → ${recVer}）`);
        updDetails.appendChild(updSummary);

        const steps = document.createElement('ol');
        steps.className = 'update-guide-list';
        const origin = window.location.origin;
        const dshTgzName = ag.recommendedVersion
          ? `dsh-web-agent-hub-${ag.recommendedVersion}.tgz`
          : 'dsh-web-agent-hub-latest.tgz';
        const dshThinShell = hasDshThinShell(ag);
        const copilotHttpManaged = Boolean(ag.updateStatus && ag.updateStatus.managed && ag.updateStatus.mode === 'http');
        const stepItems = ag.adapterType === 'dsh'
          ? (dshThinShell
            ? [
              { text: '已支持免重启自动热更（By-Turn Drain），等待自动更新或点「立即远程升级」即可。' },
            ]
            : [
              { text: '下载薄壳包并安装：', code: `curl -fsSL -o ${dshTgzName} ${origin}/releases/dsh-plugin/${dshTgzName} && dsh.cmd plugin --profile desktop add ${dshTgzName}` },
              { text: '确认无活跃对话后重启 DSH Desktop（之后免重启自动热更）。' },
            ])
          : (ag.adapterType === 'copilot-cli'
            ? (copilotHttpManaged
              ? [
                { text: '已由 CDN 自动托管（By-Turn Drain），等待自动更新或点「立即远程升级」即可。' },
              ]
              : [
                { text: '切换为 CDN 自动托管守护进程：', code: 'COPILOT_WORKER_UPDATE_MODE=http node adapters/copilot-worker/src/supervisor.mjs' },
              ])
            : [
              { text: '拉取最新发行包并重启对应节点进程。' },
            ]);
        for (const item of stepItems) {
          const li = document.createElement('li');
          li.appendChild(document.createTextNode(item.text));
          if (item.code) {
            const codeEl = document.createElement('code');
            codeEl.className = 'update-guide-code';
            codeEl.textContent = item.code;
            li.appendChild(codeEl);
          }
          steps.appendChild(li);
        }
        updDetails.appendChild(steps);
        els.adminAgentList.appendChild(updDetails);
      }

      // Per-member agent visibility controls (inline checkboxes for existing managed nodes)
      const nonOwnerMembers = members.filter((x) => x.role !== 'owner');
      if (ag.managed && nonOwnerMembers.length > 0) {
        const aclBar = document.createElement('div');
        aclBar.className = 'agent-acl-bar';

        const aclLabel = document.createElement('div');
        aclLabel.className = 'agent-acl-label';
        aclLabel.textContent = '可见成员（勾选即允许该成员看到并使用此 Agent）：';
        aclBar.appendChild(aclLabel);

        const aclChecks = document.createElement('div');
        aclChecks.className = 'member-checks';

        const ownerChip = document.createElement('label');
        ownerChip.className = 'member-check-chip is-locked';
        const ownerCb = document.createElement('input');
        ownerCb.type = 'checkbox';
        ownerCb.checked = true;
        ownerCb.disabled = true;
        const ownerSpan = document.createElement('span');
        const ownerRec = memberMap.get('owner');
        ownerSpan.textContent = `${ownerRec ? ownerRec.displayName : '管理员'}（始终可见）`;
        ownerChip.appendChild(ownerCb);
        ownerChip.appendChild(ownerSpan);
        aclChecks.appendChild(ownerChip);

        const allowedSet = new Set(
          (ag.allowedMembers || []).includes('*')
            ? nonOwnerMembers.map((m) => m.memberId)
            : (ag.allowedMembers || []).filter((id) => id !== 'owner'),
        );

        for (const m of nonOwnerMembers) {
          const chip = document.createElement('label');
          chip.className = 'member-check-chip';
          const cb = document.createElement('input');
          cb.type = 'checkbox';
          cb.checked = allowedSet.has(m.memberId);
          cb.addEventListener('change', async () => {
            const prevChecked = !cb.checked;
            if (cb.checked) allowedSet.add(m.memberId);
            else allowedSet.delete(m.memberId);
            const nextAllowed = ['owner', ...Array.from(allowedSet)];
            els.adminError.classList.add('hidden');
            cb.disabled = true;
            try {
              await api(`/api/agents/manage/${encodeURIComponent(ag.agentId)}`, {
                method: 'PATCH',
                body: JSON.stringify({ allowedMembers: nextAllowed }),
              });
              ag.allowedMembers = nextAllowed;
              renderSubText(nextAllowed);
              await loadHosts();
            } catch (err) {
              cb.checked = prevChecked;
              if (prevChecked) allowedSet.add(m.memberId);
              else allowedSet.delete(m.memberId);
              els.adminError.textContent = err.message;
              els.adminError.classList.remove('hidden');
            } finally {
              cb.disabled = false;
            }
          });
          const sp = document.createElement('span');
          sp.textContent = m.displayName;
          chip.appendChild(cb);
          chip.appendChild(sp);
          aclChecks.appendChild(chip);
        }

        aclBar.appendChild(aclChecks);
        els.adminAgentList.appendChild(aclBar);
      }

      // Per-member folder opt-out controls (default all folders open; check to hide)
      const wsList = Array.isArray(ag.workspaceTree) ? ag.workspaceTree : [];
      if (ag.managed && nonOwnerMembers.length > 0 && wsList.length > 0) {
        const details = document.createElement('details');
        details.className = 'ws-acl-details';
        const summary = document.createElement('summary');
        const hiddenCount = Object.values(ag.hiddenWorkspaces || {}).reduce((acc, arr) => acc + (Array.isArray(arr) ? arr.length : 0), 0);
        summary.textContent = hiddenCount > 0
          ? `目录屏蔽设置（已屏蔽 ${hiddenCount} 项，默认全开）`
          : '目录屏蔽设置（当前默认全开，可按成员屏蔽）';
        details.appendChild(summary);

        const currentHidden = JSON.parse(JSON.stringify(ag.hiddenWorkspaces || {}));
        for (const m of nonOwnerMembers) {
          const mWrap = document.createElement('div');
          mWrap.className = 'ws-acl-member';
          const mLabel = document.createElement('div');
          mLabel.className = 'field-label';
          mLabel.textContent = `对「${m.displayName}」隐藏以下目录：`;
          mWrap.appendChild(mLabel);

          const checks = document.createElement('div');
          checks.className = 'member-checks';
          const hiddenSet = new Set(Array.isArray(currentHidden[m.memberId]) ? currentHidden[m.memberId] : []);
          for (const ws of wsList) {
            const chip = document.createElement('label');
            chip.className = 'member-check-chip';
            const cb = document.createElement('input');
            cb.type = 'checkbox';
            cb.checked = hiddenSet.has(ws.workspaceId);
            cb.addEventListener('change', async () => {
              if (cb.checked) hiddenSet.add(ws.workspaceId);
              else hiddenSet.delete(ws.workspaceId);
              currentHidden[m.memberId] = Array.from(hiddenSet);
              els.adminError.classList.add('hidden');
              try {
                await api(`/api/agents/manage/${encodeURIComponent(ag.agentId)}`, {
                  method: 'PATCH',
                  body: JSON.stringify({ hiddenWorkspaces: currentHidden }),
                });
                const total = Object.values(currentHidden).reduce((acc, arr) => acc + (Array.isArray(arr) ? arr.length : 0), 0);
                summary.textContent = total > 0
                  ? `目录屏蔽设置（已屏蔽 ${total} 项，默认全开）`
                  : '目录屏蔽设置（当前默认全开，可按成员屏蔽）';
              } catch (err) {
                els.adminError.textContent = err.message;
                els.adminError.classList.remove('hidden');
              }
            });
            const sp = document.createElement('span');
            sp.textContent = ws.title || ws.workspaceId;
            chip.appendChild(cb);
            chip.appendChild(sp);
            checks.appendChild(chip);
          }
          mWrap.appendChild(checks);
          details.appendChild(mWrap);
        }
        els.adminAgentList.appendChild(details);
      }
    }
  }

  let azureAuthPanel = null;
  let githubAuth = null;
  function getGithubAuth() {
    if (!githubAuth) githubAuth = new window.GitHubAuthController({
      root: document.getElementById('github-auth-panel'), api,
      isOwner: () => state.member?.role === 'owner',
      onChange: () => renderMessages(),
      hostName: (id) => state.hosts.find((host) => host.hostId === id)?.displayName || id,
      hostTooltip,
    });
    return githubAuth;
  }
  async function openAdminModal() {
    const isOwner = Boolean(state.member && state.member.role === 'owner');
    els.tabBtnAgents.classList.toggle('hidden', !isOwner);
    els.adminAgentShortcuts.classList.toggle('hidden', !isOwner);
    els.tabBtnPasskeys.classList.toggle('hidden', !isOwner);
    els.adminError.classList.add('hidden');
    if (els.themeSelect) {
      els.themeSelect.value = state.theme;
    }
    switchAdminTab('appearance');
    els.adminModal.classList.remove('hidden');
    toggleSidebar(false);
    if (!isOwner) { azureAuthPanel?.destroy(); githubAuth?.destroy(); return; }
    if (!azureAuthPanel) azureAuthPanel = new window.AzureAuthPanel({
      root: document.getElementById('azure-auth-panel'), api,
      isOwner: () => state.member?.role === 'owner',
      hostTooltip,
    });
    try {
      await Promise.all([loadAdminAgents(), loadAdminOverview(), azureAuthPanel.load(), getGithubAuth().openPanel()]);
    } catch (err) {
      els.adminError.textContent = err.message;
      els.adminError.classList.remove('hidden');
    }
  }

  function closeAdminModal() {
    stopQrCountdown();
    els.adminModal.classList.add('hidden');
  }

  function showApp() {
    hideBootView();
    els.loginView.classList.add('hidden');
    els.appView.classList.remove('hidden');
  }

  function toggleSidebar(open) {
    els.sidebar.classList.toggle('open', open);
    els.sidebarBackdrop.classList.toggle('hidden', !open);
  }

  function renderSidebarChrome() {
    const languageButton = document.getElementById('sidebar-language-btn');
    languageButton.textContent = window.SidebarI18n.getLanguage() === 'en' ? '中文' : 'EN';
    for (const [id, key] of [
      ['sidebar-language-btn', 'switchLanguage'], ['sidebar-close-btn', 'closeSidebar'],
      ['menu-btn', 'toggleSidebar'], ['logout-btn', 'logout'],
    ]) {
      const control = document.getElementById(id);
      control.title = nav(key);
      control.setAttribute('aria-label', control.title);
    }
    els.sidebar.setAttribute('aria-label', nav('history'));
    els.sidebarResizer.title = nav('dragResize');
    els.sidebarResizer.setAttribute('aria-label', nav('resize'));
    document.getElementById('embed-new-session').textContent = nav('repoChat');
    const theme = document.getElementById('embed-theme');
    theme.labels[0].textContent = nav('theme');
    theme.setAttribute('aria-label', nav('theme'));
    for (const option of theme.options) option.textContent = nav(option.value);
    renderDevicesUpdateBadge();
    updateSidebarFoldAllButton();
    updateSidebarReorderButton();
    renderThemeCopy();
  }

  function roleLabel(role) {
    if (role === 'owner') return '管理员';
    if (role === 'kid') return '学习模式';
    return '家庭成员';
  }

  function defaultThemeForRole(role) {
    if (role === 'owner') return 'tech';
    if (role === 'kid') return 'playful';
    return 'business';
  }

  function themeStorageKey(memberId) {
    return memberId ? `web_agent_hub_theme:${memberId}` : 'web_agent_hub_theme:guest';
  }

  function getThemedMemberDisplay(member) {
    if (!member) return { name: '', role: '' };
    const isTechOrBiz = state.theme === 'tech' || state.theme === 'business';
    return {
      name: member.displayName || (member.role === 'owner' ? 'Owner' : member.memberId),
      role: isTechOrBiz && member.role === 'owner'
        ? (state.theme === 'tech' ? 'Owner' : '管理员')
        : roleLabel(member.role),
    };
  }

  function renderThemeCopy() {
    const brand = state.theme === 'tech'
      ? 'Agent Hub'
      : nav(state.theme === 'business' ? 'workbench' : 'family');
    if (els.brandTitle) {
      els.brandTitle.textContent = brand;
    }
    const hostLabel = (window.location && window.location.host) ? window.location.host : 'Web Agent Hub';
    document.title = `${brand} · ${hostLabel}`;
    if (state.member && els.memberBadge) {
      const { displayName, memberId, role } = state.member;
      const roleName = nav(role === 'owner' ? 'owner' : role === 'kid' ? 'kid' : 'member');
      const name = displayName || memberId;
      els.memberBadge.textContent = name ? `${name} · ${roleName}` : roleName;
    }
  }

  function applyTheme(theme, persist = false) {
    const valid = ['tech', 'business', 'playful'].includes(theme) ? theme : 'business';
    state.theme = valid;
    document.documentElement.setAttribute('data-theme', valid);
    if (els.metaThemeColor && THEME_META_COLOR[valid]) {
      els.metaThemeColor.setAttribute('content', THEME_META_COLOR[valid]);
    }
    if (els.themeSelect) {
      els.themeSelect.value = valid;
    }
    document.getElementById('embed-theme').value = valid;
    if (persist) {
      try {
        localStorage.setItem(themeStorageKey(state.member && state.member.memberId), valid);
      } catch {}
    }
    try {
      localStorage.setItem('hub_last_theme_v1', valid);
    } catch {}
    renderThemeCopy();
    if (state.member && !state.streamingTurnId) {
      renderMessages();
    }
  }

  function loadMemberTheme(member) {
    let saved = '';
    try {
      saved = localStorage.getItem(themeStorageKey(member && member.memberId)) || '';
    } catch {}
    const initial = ['tech', 'business', 'playful'].includes(saved)
      ? saved
      : defaultThemeForRole(member && member.role);
    applyTheme(initial, false);
  }

  function formatRelativeTime(iso) {
    if (!iso) return '';
    const ts = Date.parse(iso);
    if (!Number.isFinite(ts) || ts <= 0) return '';
    const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (diffSec < 60) return nav('now');
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return nav('minutes', diffMin);
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return nav('hours', diffHr);
    const diffDay = Math.floor(diffHr / 24);
    if (diffDay < 30) return nav('days', diffDay);
    const diffMo = Math.floor(diffDay / 30);
    return nav('months', diffMo);
  }

  function getActiveSession() {
    return state.sessions.find((s) => s.sessionId === state.activeSessionId) || null;
  }
  function isRoomSession(sess) { return Boolean(sess && sess.kind === 'room'); }
  function getHostInfo(hostId) { return state.hosts.find((h) => h.hostId === hostId) || null; }

  function sameHostLabel(label, hostId) {
    return String(label ?? '').trim().toLowerCase() === String(hostId ?? '').trim().toLowerCase();
  }

  function hostTooltip({ hostId, displayName }) {
    const name = String(displayName ?? '').trim();
    return name && hostId && !sameHostLabel(name, hostId) ? `${name} (${hostId})` : name || hostId || '';
  }
  function countLiveRoomStreams(sessionId) {
    if (!sessionId) return 0;
    let count = 0;
    for (const entry of state.roomStreams.values()) {
      if (entry && entry.sessionId === sessionId && !entry.unsynced) count += 1;
    }
    return count;
  }

  function isTurnTerminalMessage(message) {
    return Boolean(message?.turnId && !message._nativeHistory && !message._optimistic
      && !message.superMasterRun && !message.dispatchMeta
      && (message.role === 'assistant'
        || (message.role === 'system' && ['failed', 'cancelled'].includes(message.status))));
  }

  function pruneCompletedRoomStreams(sessionId, messages = state.messages, opts = {}) {
    if (!sessionId || state.roomStreams.size === 0) return false;
    const roomSess = opts.session || state.sessions.find((s) => s.sessionId === sessionId) || null;
    const batch = opts.batch !== undefined ? opts.batch : (roomSess && roomSess.activeBatch) || null;
    const phase = opts.phase !== undefined ? opts.phase : (roomSess && roomSess.chainPhase) || '';
    const stopped = Boolean(opts.stopped);
    const serverSnapshotAt = Number.isFinite(opts.serverSnapshotAt) ? opts.serverSnapshotAt : null;
    const serverIdle = Boolean(
      opts.authoritative
      && roomSess
      && isRoomSession(roomSess)
      && !isRoomSessionBusyOnServer(roomSess),
    );
    const doneTurnIds = new Set(
      (Array.isArray(messages) ? messages : [])
        .filter(isTurnTerminalMessage)
        .map((m) => m.turnId)
    );
    if (batch && Array.isArray(batch.terminalTurnIds)) {
      for (const tid of batch.terminalTurnIds) {
        if (tid) doneTurnIds.add(tid);
      }
    }
    const batchConverged = Boolean(
      batch
      && Number(batch.total || 0) > 0
      && Number(batch.pending || 0) === 0,
    );
    const summaryTurnId = (batch && batch.summaryTurnId) || '';
    const batchId = (batch && batch.batchId) || '';
    const chainEnded = stopped || phase === 'done';

    let changed = false;
    let activityChanged = false;
    for (const [turnId, entry] of state.roomStreams.entries()) {
      if (!entry || entry.sessionId !== sessionId) continue;
      const replyToTurnId = roomSess?.turnRoots?.[turnId];
      if (replyToTurnId && !entry.replyToTurnId) {
        entry.replyToTurnId = replyToTurnId;
        changed = true;
      }
      if (phase === 'lead_summary' && turnId === summaryTurnId && !entry.automaticRoomSummary) {
        entry.automaticRoomSummary = true;
        changed = true;
      }
      let shouldDelete = doneTurnIds.has(turnId);
      const matchesBatch = Boolean(batchId && entry.batchId === batchId);
      if (!shouldDelete && chainEnded && matchesBatch) shouldDelete = true;
      if (!shouldDelete && batchConverged && (!summaryTurnId || turnId !== summaryTurnId)) {
        const isOlderThanSnapshot = serverSnapshotAt !== null && Number(entry.startedAt || 0) <= serverSnapshotAt;
        if (matchesBatch && (serverSnapshotAt === null || isOlderThanSnapshot)) {
          shouldDelete = true;
        }
      }
      if (!shouldDelete && serverIdle && !entry.unsynced
        && (serverSnapshotAt === null || Number(entry.observedAt || entry.startedAt || 0) < serverSnapshotAt)) {
        // The server can exclude offline hosts from its busy count without a turn outcome.
        entry.unsynced = true;
        activityChanged = true;
      }
      if (shouldDelete) {
        retireTraceTurn(sessionId, turnId);
        rememberCompletedTrace(sessionId, turnId, entry, null);
        state.roomStreams.delete(turnId);
        activityChanged = true;
      }
    }
    if (activityChanged) {
      const remaining = countLiveRoomStreams(sessionId);
      if (roomSess) {
        roomSess.updatedAt = new Date().toISOString();
        roomSess.busy = remaining > 0;
        roomSess.activeTurnCount = remaining;
        renderSessions();
      }
    }
    return changed || activityChanged;
  }

  function removeRoomStream(sessionId, turnId, hostId = '', participantId = '') {
    let removed = false;
    if (turnId) {
      if (state.roomStreams.get(turnId)?.sessionId === sessionId) removed = state.roomStreams.delete(turnId);
    } else if (participantId || hostId) {
      const matches = [...state.roomStreams].filter(([, entry]) => entry?.sessionId === sessionId
        && (participantId ? entry.participantId === participantId : entry.hostId === hostId));
      if (matches.length === 1) removed = state.roomStreams.delete(matches[0][0]);
    }
    if (sessionId) {
      const remaining = countLiveRoomStreams(sessionId);
      const roomSess = state.sessions.find((s) => s.sessionId === sessionId);
      if (roomSess) {
        const nextCount = removed
          ? remaining
          : Math.max(remaining, Number(roomSess.activeTurnCount || 0));
        const nextBusy = nextCount > 0;
        if (removed || roomSess.busy !== nextBusy || Number(roomSess.activeTurnCount || 0) !== nextCount) {
          roomSess.updatedAt = new Date().toISOString();
          roomSess.busy = nextBusy;
          roomSess.activeTurnCount = nextCount;
          renderSessions();
        }
      }
    }
    return removed;
  }

  function getActiveRoomStreams() {
    pruneCompletedRoomStreams(state.activeSessionId, state.messages);
    const out = [];
    for (const [turnId, entry] of state.roomStreams.entries()) {
      if (entry && entry.sessionId === state.activeSessionId) out.push({ turnId, ...entry });
    }
    return out;
  }
  const ROOM_ROLE_PROMPT_MAX_CHARS = 4000;

  function closeRoomMemberModal() {
    if (els.roomMemberModal) els.roomMemberModal.classList.add('hidden');
    state.editingRoomMemberHostId = null;
  }
  function closeRoomModal() {
    closeRoomMemberModal();
    if (els.roomModal) els.roomModal.classList.add('hidden');
    state.editingRoomId = null;
    state.roomDraftConfigs = {};
  }
  function resolveRoomWorkspaceSummary(host, cfg) {
    if (!cfg || !cfg.workspaceId) return '默认隔离目录';
    const tree = host && Array.isArray(host.workspaceTree) ? host.workspaceTree : [];
    const found = tree.find((w) => w && String(w.workspaceId) === String(cfg.workspaceId));
    if (found) return found.title || found.path || cfg.workspaceId;
    return cfg.workspaceTitle || cfg.workspacePath || cfg.workspaceId;
  }
  function formatRoleSummaryText(rawRole) {
    const clean = String(rawRole || '').replace(/\s+/g, ' ').trim();
    if (!clean) return '';
    return clean.length > 72 ? `${clean.slice(0, 71)}…` : clean;
  }
  function getDraftParticipantHostId(participantId) {
    const pid = String(participantId || '').trim();
    if (!pid) return '';
    const cfg = state.roomDraftConfigs && state.roomDraftConfigs[pid];
    return (cfg && cfg.hostId) ? String(cfg.hostId) : pid;
  }

  function resolveRoomParticipantMeta(roomSession, participantId) {
    const pid = String(participantId || '').trim();
    if (!pid) {
      return {
        participantId: '',
        hostId: '',
        displayName: 'Agent',
        hostDisplayName: 'Agent',
        adapterType: 'dsh',
        online: false,
        sameHostShared: false,
        sameHostCount: 1,
      };
    }
    const infos = roomSession && Array.isArray(roomSession.participantInfos) ? roomSession.participantInfos : [];
    const found = infos.find((p) => p && (p.participantId === pid || (!p.participantId && p.hostId === pid)));
    const cfgs = (roomSession && roomSession.participantConfigs && typeof roomSession.participantConfigs === 'object')
      ? roomSession.participantConfigs
      : {};
    const cfg = (cfgs[pid] && typeof cfgs[pid] === 'object') ? cfgs[pid] : {};
    const hostId = (found && found.hostId) || cfg.hostId || pid;
    const liveHost = getHostInfo(hostId);
    const hostDisplayName = (liveHost && liveHost.displayName) || (found && found.hostDisplayName) || hostId;
    const displayName = (cfg.displayName && String(cfg.displayName).trim())
      || (found && found.displayName)
      || hostDisplayName
      || pid;
    const participants = (roomSession && Array.isArray(roomSession.participants)) ? roomSession.participants : [];
    let sameHostCount = found && Number.isFinite(Number(found.sameHostCount)) ? Number(found.sameHostCount) : 0;
    if (!sameHostCount && participants.length > 0) {
      for (const otherPid of participants) {
        const otherHost = (cfgs[otherPid] && cfgs[otherPid].hostId) || otherPid;
        if (otherHost === hostId) sameHostCount += 1;
      }
    }
    sameHostCount = Math.max(1, sameHostCount);
    return {
      participantId: pid,
      hostId,
      displayName,
      hostDisplayName,
      adapterType: (liveHost && liveHost.adapterType) || (found && found.adapterType) || 'dsh',
      online: liveHost ? Boolean(liveHost.online) : Boolean(found && found.online),
      sameHostShared: found && typeof found.sameHostShared === 'boolean' ? found.sameHostShared : sameHostCount > 1,
      sameHostCount,
    };
  }

  function syncRoomCardLeadBadges() {
    if (!els.roomAgentsChecks) return;
    const leadId = els.roomLeadSelect ? (els.roomLeadSelect.value || '') : '';
    for (const card of Array.from(els.roomAgentsChecks.querySelectorAll('.room-agent-card'))) {
      const pid = card.dataset.participantId || card.dataset.hostId || '';
      const badge = card.querySelector('.room-card-lead-badge');
      if (badge) {
        badge.classList.toggle('hidden', !leadId || pid !== leadId);
      }
    }
  }

  function syncRoomSameHostBadges() {
    if (!els.roomAgentsChecks) return;
    const cards = Array.from(els.roomAgentsChecks.querySelectorAll('.room-agent-card'));
    const hostCounts = new Map();
    for (const card of cards) {
      const cb = card.querySelector('input[type="checkbox"]');
      if (!cb || !cb.checked) continue;
      const hid = card.dataset.hostId || '';
      if (hid) hostCounts.set(hid, (hostCounts.get(hid) || 0) + 1);
    }
    const totalSelected = Array.from(hostCounts.values()).reduce((a, b) => a + b, 0);
    for (const card of cards) {
      const hid = card.dataset.hostId || '';
      const count = hostCounts.get(hid) || 0;
      const sameHostBadge = card.querySelector('.room-same-host-pill');
      if (sameHostBadge) {
        const show = count > 1;
        sameHostBadge.classList.toggle('hidden', !show);
        if (show) {
          sameHostBadge.textContent = `同机 ×${count}`;
          sameHostBadge.title = '同一台宿主机上的多位独立参与者（各自独立 Session，同机串行生成）';
        }
      }
      const addRoleBtn = card.querySelector('.room-agent-add-role-btn');
      if (addRoleBtn) {
        const cb = card.querySelector('input[type="checkbox"]');
        addRoleBtn.classList.toggle('hidden', !(cb && cb.checked));
        addRoleBtn.disabled = totalSelected >= 8;
        addRoleBtn.title = totalSelected >= 8
          ? '群聊最多支持 8 位参与者'
          : '用同一 Agent 节点再添加一位独立角色参与者（独立 Session）';
      }
    }
  }
  async function renderToolkitCatalog(container, render) {
    if (!container) return;
    const pending = document.createElement('span');
    pending.className = 'qr-meta';
    pending.textContent = '正在读取预设工具箱…';
    container.replaceChildren(pending);
    try {
      const { toolkits } = await api('/api/toolkit-catalog');
      if (!Array.isArray(toolkits)) throw new Error('预设工具箱目录格式无效。');
      if (pending.parentNode === container) {
        container.replaceChildren();
        render(toolkits);
      }
    } catch (error) {
      if (pending.parentNode === container) pending.textContent = error.message || '无法读取预设工具箱。';
    }
  }

  const roomToolkitOptions = new Map();
  function renderRoomToolkitPresets(existingToolkits) {
    roomToolkitOptions.clear();
    const customInput = els.roomToolkitCustomInput;
    const initialCustom = customInput?.value;
    void renderToolkitCatalog(els.roomToolkitPresets, (toolkits) => {
      const selectedRepos = new Set();
      for (const toolkit of toolkits) {
        const label = document.createElement('label');
        label.className = 'room-toolkit-check-row';
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.checked = customInput?.value === initialCustom
          && existingToolkits.some((item) => item?.repo === toolkit.repo && item.ref === toolkit.ref && item.url === toolkit.url);
        if (input.checked) selectedRepos.add(toolkit.repo);
        const name = document.createElement('span');
        name.className = 'room-toolkit-name';
        name.textContent = toolkit.name;
        label.append(input, name);
        if (toolkit.description) {
          const description = document.createElement('span');
          description.className = 'room-toolkit-meta';
          description.textContent = toolkit.description;
          label.append(description);
        }
        els.roomToolkitPresets.append(label);
        roomToolkitOptions.set(input, toolkit);
        input.addEventListener('change', () => {
          updateRoomToolkitsCountBadge();
          rerenderAllRoomModalCards();
        });
      }
      if (customInput && selectedRepos.size) {
        customInput.value = existingToolkits
          .filter((item) => item && !selectedRepos.has(item.repo))
          .map((item) => item.url || item.repo).filter(Boolean).join(', ');
      }
      updateRoomToolkitsCountBadge();
      rerenderAllRoomModalCards();
    });
  }

  function normalizeClientGitRepoInput(raw) {
    const text = String(raw || '').trim();
    if (!text) return null;
    if (/[\s\r\n\0;|&$`<>]/.test(text) || text.startsWith('-')) return { error: '仓库地址格式不合法' };
    const cleanSlug = (v) => String(v || '').replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '').toLowerCase();
    const isValidSlug = (s) => /^[a-z0-9._-]+\/[a-z0-9._-]+$/i.test(s) && !s.includes('..');

    if (isValidSlug(text.replace(/\.git$/i, ''))) {
      const repo = cleanSlug(text);
      return { repo, url: `https://github.com/${repo}.git` };
    }
    const scp = text.match(/^git@([a-z0-9.-]+):([^/]+\/[^/]+?)(?:\.git)?$/i);
    if (scp) {
      const repo = cleanSlug(scp[2]);
      if (!isValidSlug(repo)) return { error: '仓库地址格式不合法' };
      return { repo: scp[1].toLowerCase() === 'github.com' ? repo : `${scp[1].toLowerCase()}/${repo}`, url: text };
    }
    try {
      const u = new URL(text);
      if (u.protocol !== 'https:' && u.protocol !== 'http:' && u.protocol !== 'ssh:') {
        return { error: '仅支持 https://、ssh://、git@ 或 owner/repo' };
      }
      const parts = u.pathname.replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '').split('/').filter(Boolean);
      if (parts.length < 2) return { error: '仓库 URL 需包含 owner/repo' };
      const repo = `${parts[parts.length - 2]}/${parts[parts.length - 1]}`.toLowerCase();
      if (!isValidSlug(repo)) return { error: '仓库地址格式不合法' };
      return { repo: u.hostname === 'github.com' ? repo : `${u.hostname}/${repo}`, url: text };
    } catch {
      return { error: '请输入 owner/repo 或合法 Git URL' };
    }
  }

  function getDraftRoomProjectRepo() {
    const raw = els.roomRepoInput ? els.roomRepoInput.value.trim() : '';
    if (!raw) return null;
    const parsed = normalizeClientGitRepoInput(raw);
    if (!parsed || parsed.error) return parsed;
    const ref = els.roomRepoRefInput ? els.roomRepoRefInput.value.trim() : '';
    return { ...parsed, ...(ref ? { ref } : {}) };
  }

  function getDraftRoomToolkits({ forSave = false } = {}) {
    const out = [];
    const seen = new Set();
    const rawCustom = els.roomToolkitCustomInput ? els.roomToolkitCustomInput.value.trim() : '';
    for (const token of rawCustom.split(/[\n,;]+/).map((s) => s.trim()).filter(Boolean)) {
      const previous = roomExistingToolkits.find((item) => (item?.url || item?.repo) === token);
      const parsed = previous || normalizeClientGitRepoInput(token);
      if (parsed && !parsed.error && !seen.has(parsed.repo)) {
        seen.add(parsed.repo);
        const shorthand = !previous && token.toLowerCase().replace(/\.git$/, '') === parsed.repo;
        if (forSave && shorthand) {
          out.push(token);
          continue;
        }
        const preset = shorthand && Array.from(roomToolkitOptions.values()).find((entry) => entry.repo === parsed.repo);
        const id = parsed.repo.split('/').pop();
        out.push(previous || preset || { id, name: id, repo: parsed.repo, url: parsed.url });
      }
    }
    for (const [input, toolkit] of roomToolkitOptions) {
      if (!input.checked || seen.has(toolkit.repo)) continue;
      seen.add(toolkit.repo);
      out.push(toolkit);
    }
    return out;
  }

  function updateRoomToolkitsCountBadge() {
    if (!els.roomToolkitsCount) return;
    const list = getDraftRoomToolkits();
    els.roomToolkitsCount.textContent = list.length > 0 ? `已选 ${list.length} 个` : '未启用';
  }

  function matchHostWorkspaceForRepo(host, repoKey, preferredWorkspaceId = '') {
    const key = String(repoKey || '').trim().toLowerCase();
    const tree = (host && Array.isArray(host.workspaceTree)) ? host.workspaceTree : [];
    if (!key) return { status: 'unbound', matched: null, candidates: [] };
    const candidates = tree.filter((w) => {
      if (!w || !w.workspaceId || !w.path) return false;
      if (w.git && w.git.repo) {
        return String(w.git.repo).toLowerCase() === key;
      }
      return String(w.workspaceId).trim().toLowerCase() === key
        || String(w.title || '').trim().toLowerCase() === key;
    });
    if (candidates.length === 0) return { status: host && host.online ? 'needs_init' : 'offline', matched: null, candidates: [] };
    if (candidates.length === 1) return { status: 'ready', matched: candidates[0], candidates };
    if (preferredWorkspaceId) {
      const pref = candidates.find((w) => String(w.workspaceId) === String(preferredWorkspaceId));
      if (pref) return { status: 'ready', matched: pref, candidates };
    }
    return { status: 'ambiguous', matched: null, candidates };
  }

  function rerenderAllRoomModalCards() {
    if (!els.roomAgentsChecks) return;
    for (const card of Array.from(els.roomAgentsChecks.querySelectorAll('.room-agent-card'))) {
      const hid = card.dataset.hostId;
      const pid = card.dataset.participantId || hid;
      const host = getHostInfo(hid);
      if (host) renderRoomAgentCardSummary(card, host, pid);
    }
  }

  async function triggerRoomRepoInit({ sessionId, hostId, targetType, repoSpec, toolkitId = '', hostDisplayName = '' }) {
    if (!sessionId || !hostId || !repoSpec || !repoSpec.repo) return;
    const label = targetType === 'toolkit' ? `工具箱 ${repoSpec.repo}` : `项目仓库 ${repoSpec.repo}`;
    const ok = window.confirm(
      `确认让节点「${hostDisplayName || hostId}」在其托管目录中克隆 ${label} 吗？\n\n` +
      `• 仅在宿主机本地执行 git clone（复用本地 git 凭据，云端不存 Token）\n` +
      `• 不会修改或覆盖已有工作区`
    );
    if (!ok) return;
    const key = `${hostId}|${repoSpec.repo}`;
    state.roomRepoInitPending.set(key, { status: 'cloning', error: '' });
    rerenderAllRoomModalCards();
    try {
      await api(`/api/sessions/${encodeURIComponent(sessionId)}/repo-init`, {
        method: 'POST',
        body: JSON.stringify({
          confirm: true,
          hostId,
          targetType,
          ...(toolkitId ? { toolkitId } : {}),
          repo: repoSpec,
        }),
      });
    } catch (err) {
      state.roomRepoInitPending.set(key, { status: 'error', error: err.message || '克隆请求发送失败' });
      rerenderAllRoomModalCards();
    }
  }

  function renderRoomAgentCardSummary(card, host, participantId = '') {
    if (!card || !host) return;
    const pid = participantId || card.dataset.participantId || host.hostId;
    const cfg = (state.roomDraftConfigs && state.roomDraftConfigs[pid]) || {};
    const nameEl = card.querySelector('.room-agent-name');
    if (nameEl) {
      nameEl.textContent = (cfg.displayName && String(cfg.displayName).trim()) || host.displayName || pid;
    }
    const summaryEl = card.querySelector('.room-agent-summary');
    if (!summaryEl) return;
    summaryEl.textContent = '';

    const tags = document.createElement('div');
    tags.className = 'room-agent-summary-tags';

    const modelPill = document.createElement('span');
    modelPill.className = `room-summary-pill${cfg.model ? ' is-custom' : ''}`;
    modelPill.textContent = cfg.model ? `模型：${formatModelLabel(cfg.model)}` : '默认模型';
    if (cfg.model) modelPill.title = cfg.model;
    tags.appendChild(modelPill);

    const draftRepo = getDraftRoomProjectRepo();
    if (draftRepo && !draftRepo.error && draftRepo.repo) {
      const match = matchHostWorkspaceForRepo(host, draftRepo.repo, cfg.workspaceId || '');
      const pendingKey = `${host.hostId}|${draftRepo.repo}`;
      const pending = state.roomRepoInitPending.get(pendingKey);

      if (match.status === 'ready' && match.matched) {
        const g = match.matched.git || {};
        const refLabel = [g.branch, g.commit].filter(Boolean).join('@') || '已就绪';
        const readyPill = document.createElement('span');
        readyPill.className = 'room-summary-pill room-repo-pill is-ready';
        readyPill.textContent = `✓ ${refLabel}`;
        readyPill.title = match.matched.path || draftRepo.repo;
        tags.appendChild(readyPill);

        if (g.dirty) {
          const dirtyPill = document.createElement('span');
          dirtyPill.className = 'room-summary-pill room-repo-pill is-dirty';
          dirtyPill.textContent = '有未提交修改';
          tags.appendChild(dirtyPill);
        }
      } else if (match.status === 'ambiguous') {
        const ambPill = document.createElement('span');
        ambPill.className = 'room-summary-pill room-repo-pill is-warn';
        ambPill.textContent = `⚠ 命中 ${match.candidates.length} 个目录`;
        tags.appendChild(ambPill);
      } else if (pending && pending.status === 'cloning') {
        const cloningPill = document.createElement('span');
        cloningPill.className = 'room-summary-pill room-repo-pill is-warn';
        cloningPill.textContent = '正在克隆…';
        tags.appendChild(cloningPill);
      } else if (!host.online) {
        const offPill = document.createElement('span');
        offPill.className = 'room-summary-pill room-repo-pill is-offline';
        offPill.textContent = '节点离线';
        tags.appendChild(offPill);
      } else {
        const initPill = document.createElement('span');
        initPill.className = 'room-summary-pill room-repo-pill is-warn';
        initPill.textContent = pending && pending.status === 'error'
          ? `克隆失败：${pending.error}`
          : '待初始化';
        tags.appendChild(initPill);

        if (state.editingRoomId) {
          const initBtn = document.createElement('button');
          initBtn.type = 'button';
          initBtn.className = 'room-init-btn';
          initBtn.textContent = '确认克隆';
          initBtn.addEventListener('click', () => {
            triggerRoomRepoInit({
              sessionId: state.editingRoomId,
              hostId: host.hostId,
              targetType: 'project',
              repoSpec: draftRepo,
              hostDisplayName: host.displayName || host.hostId,
            });
          });
          tags.appendChild(initBtn);
        }
      }
      summaryEl.appendChild(tags);

      if (match.status === 'ambiguous' && match.candidates.length > 1) {
        const sel = document.createElement('select');
        sel.className = 'host-select room-disambiguate-select';
        const placeholder = document.createElement('option');
        placeholder.value = '';
        placeholder.textContent = '请选择该节点要绑定的本地目录…';
        sel.appendChild(placeholder);
        for (const c of match.candidates) {
          const opt = document.createElement('option');
          opt.value = String(c.workspaceId);
          const g = c.git || {};
          const suffix = [g.branch, g.commit, g.dirty ? 'dirty' : ''].filter(Boolean).join(' · ');
          opt.textContent = `${c.title || c.path}${suffix ? ` (${suffix})` : ''}`;
          sel.appendChild(opt);
        }
        sel.addEventListener('change', () => {
          const picked = match.candidates.find((c) => String(c.workspaceId) === sel.value);
          if (!picked) return;
          state.roomDraftConfigs[pid] = {
            ...(state.roomDraftConfigs[pid] || {}),
            ...(pid !== host.hostId ? { hostId: host.hostId } : {}),
            workspaceId: String(picked.workspaceId),
            workspaceTitle: picked.title || '',
            workspacePath: picked.path || '',
          };
          renderRoomAgentCardSummary(card, host, pid);
        });
        summaryEl.appendChild(sel);
      }

      if (match.status === 'needs_init' && !state.editingRoomId) {
        const hint = document.createElement('div');
        hint.className = 'room-inline-hint';
        hint.textContent = '创建群聊后，在「管理群成员」中点击「确认克隆」即可初始化该节点（保存时不会悄悄下载）。';
        summaryEl.appendChild(hint);
      }
    } else {
      const wsLabel = resolveRoomWorkspaceSummary(host, cfg);
      const wsPill = document.createElement('span');
      wsPill.className = `room-summary-pill${cfg.workspaceId ? ' is-custom' : ''}`;
      wsPill.textContent = cfg.workspaceId ? `目录：${wsLabel}` : wsLabel;
      wsPill.title = wsLabel;
      tags.appendChild(wsPill);
      summaryEl.appendChild(tags);
    }

    const draftToolkits = getDraftRoomToolkits();
    if (draftToolkits.length > 0) {
      const tkRow = document.createElement('div');
      tkRow.className = 'room-agent-summary-tags room-toolkit-status-row';
      for (const tk of draftToolkits) {
        const m = matchHostWorkspaceForRepo(host, tk.repo);
        const pKey = `${host.hostId}|${tk.repo}`;
        const pending = state.roomRepoInitPending.get(pKey);
        const pill = document.createElement('span');
        if (m.status === 'ready') {
          pill.className = 'room-summary-pill room-repo-pill is-ready';
          pill.textContent = `工具箱 ${tk.name} ✓`;
          tkRow.appendChild(pill);
        } else if (pending && pending.status === 'cloning') {
          pill.className = 'room-summary-pill room-repo-pill is-warn';
          pill.textContent = `${tk.name} 克隆中…`;
          tkRow.appendChild(pill);
        } else {
          pill.className = `room-summary-pill room-repo-pill ${host.online ? 'is-warn' : 'is-offline'}`;
          pill.textContent = host.online ? `${tk.name} 待初始化` : `${tk.name} 离线`;
          tkRow.appendChild(pill);
          if (host.online && state.editingRoomId) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'room-init-btn';
            btn.textContent = '克隆';
            btn.addEventListener('click', () => {
              triggerRoomRepoInit({
                sessionId: state.editingRoomId,
                hostId: host.hostId,
                targetType: 'toolkit',
                repoSpec: tk,
                toolkitId: tk.id,
                hostDisplayName: host.displayName || host.hostId,
              });
            });
            tkRow.appendChild(btn);
          }
        }
      }
      summaryEl.appendChild(tkRow);
    }

    const rolePreview = document.createElement('div');
    const roleText = String(cfg.rolePrompt || '').trim();
    rolePreview.className = `room-agent-role-preview${roleText ? ' has-role' : ''}`;
    if (roleText) {
      const roleSpan = document.createElement('span');
      roleSpan.className = 'room-agent-role-text';
      roleSpan.textContent = `职责：${formatRoleSummaryText(roleText)}`;
      const lenBadge = document.createElement('span');
      lenBadge.className = 'room-agent-role-len';
      lenBadge.textContent = `${roleText.length} 字`;
      rolePreview.appendChild(roleSpan);
      rolePreview.appendChild(lenBadge);
    } else {
      rolePreview.textContent = '职责提示词：未设置（点击「配置」填写本群职责）';
    }
    summaryEl.appendChild(rolePreview);
  }
  function updateRoomMemberRoleCount() {
    if (!els.roomMemberRoleCount || !els.roomMemberRoleInput) return;
    const len = els.roomMemberRoleInput.value.length;
    els.roomMemberRoleCount.textContent = `${len} / ${ROOM_ROLE_PROMPT_MAX_CHARS}`;
  }
  function openRoomMemberModal(participantId) {
    if (!els.roomMemberModal || !participantId) return;
    const pid = String(participantId);
    const cfg = (state.roomDraftConfigs && state.roomDraftConfigs[pid]) || {};
    const hostId = (cfg.hostId && String(cfg.hostId)) || pid;
    const host = getHostInfo(hostId);
    if (!host) return;
    state.editingRoomMemberHostId = pid;

    if (els.roomMemberStatusDot) {
      els.roomMemberStatusDot.className = `status-dot ${host.online ? 'online' : 'offline'}`;
    }
    const displayName = (cfg.displayName && String(cfg.displayName).trim()) || host.displayName || pid;
    if (els.roomMemberModalTitle) {
      els.roomMemberModalTitle.textContent = displayName;
      els.roomMemberModalTitle.title = hostTooltip(host);
    }
    const leadId = els.roomLeadSelect ? (els.roomLeadSelect.value || '') : '';
    if (els.roomMemberLeadBadge) {
      els.roomMemberLeadBadge.classList.toggle('hidden', leadId !== pid);
    }
    if (els.roomMemberMeta) {
      els.roomMemberMeta.title = hostTooltip(host);
      els.roomMemberMeta.textContent = [
        `宿主机：${host.displayName || host.hostId}`,
        String(host.adapterType || 'dsh').toUpperCase(),
        host.machine || '',
      ].filter(Boolean).join(' · ');
    }
    if (els.roomMemberDisplayNameInput) {
      els.roomMemberDisplayNameInput.value = cfg.displayName || '';
      els.roomMemberDisplayNameInput.placeholder = `${host.displayName || host.hostId}（留空默认使用宿主机名）`;
    }

    if (els.roomMemberModelSelect) {
      els.roomMemberModelSelect.textContent = '';
      const defModelOpt = document.createElement('option');
      defModelOpt.value = '';
      defModelOpt.textContent = '默认模型';
      els.roomMemberModelSelect.appendChild(defModelOpt);
      const hostModels = Array.isArray(host.models) ? host.models : [];
      if (cfg.model && !hostModels.includes(cfg.model)) {
        const savedOpt = document.createElement('option');
        savedOpt.value = cfg.model;
        savedOpt.textContent = cfg.model;
        els.roomMemberModelSelect.appendChild(savedOpt);
      }
      for (const m of hostModels) {
        const opt = document.createElement('option');
        opt.value = m;
        opt.textContent = m;
        els.roomMemberModelSelect.appendChild(opt);
      }
      els.roomMemberModelSelect.value = cfg.model || '';
    }

    if (els.roomMemberWorkspaceSelect) {
      els.roomMemberWorkspaceSelect.textContent = '';
      const defWsOpt = document.createElement('option');
      defWsOpt.value = '';
      defWsOpt.textContent = '默认隔离目录';
      els.roomMemberWorkspaceSelect.appendChild(defWsOpt);
      const tree = Array.isArray(host.workspaceTree) ? host.workspaceTree.filter((w) => w && w.workspaceId && w.path) : [];
      if (cfg.workspaceId && !tree.some((w) => String(w.workspaceId) === String(cfg.workspaceId))) {
        const savedWsOpt = document.createElement('option');
        savedWsOpt.value = cfg.workspaceId;
        savedWsOpt.textContent = cfg.workspaceTitle || cfg.workspacePath || cfg.workspaceId;
        els.roomMemberWorkspaceSelect.appendChild(savedWsOpt);
      }
      for (const w of tree) {
        const opt = document.createElement('option');
        opt.value = String(w.workspaceId);
        opt.textContent = w.title || w.path;
        els.roomMemberWorkspaceSelect.appendChild(opt);
      }
      els.roomMemberWorkspaceSelect.value = cfg.workspaceId || '';
    }

    if (els.roomMemberRoleInput) {
      els.roomMemberRoleInput.value = cfg.rolePrompt || '';
      updateRoomMemberRoleCount();
    }

    els.roomMemberModal.classList.remove('hidden');
    if (pid !== hostId && els.roomMemberDisplayNameInput) {
      setTimeout(() => {
        els.roomMemberDisplayNameInput.focus();
        els.roomMemberDisplayNameInput.select();
      }, 30);
    } else if (els.roomMemberRoleInput) {
      setTimeout(() => {
        els.roomMemberRoleInput.focus();
      }, 30);
    }
  }
  function applyRoomMemberDraft() {
    const pid = state.editingRoomMemberHostId;
    if (!pid) {
      closeRoomMemberModal();
      return;
    }
    const prev = (state.roomDraftConfigs && state.roomDraftConfigs[pid]) || {};
    const hostId = (prev.hostId && String(prev.hostId)) || pid;
    const host = getHostInfo(hostId);
    const displayName = els.roomMemberDisplayNameInput
      ? els.roomMemberDisplayNameInput.value.replace(/[\r\n]+/g, ' ').trim().slice(0, 60)
      : '';
    const model = els.roomMemberModelSelect ? els.roomMemberModelSelect.value.trim() : '';
    const workspaceId = els.roomMemberWorkspaceSelect ? els.roomMemberWorkspaceSelect.value.trim() : '';
    const rolePrompt = els.roomMemberRoleInput
      ? els.roomMemberRoleInput.value.replace(/\r\n?/g, '\n').trim().slice(0, ROOM_ROLE_PROMPT_MAX_CHARS)
      : '';

    let workspaceTitle = '';
    let workspacePath = '';
    if (workspaceId) {
      const tree = host && Array.isArray(host.workspaceTree) ? host.workspaceTree : [];
      const found = tree.find((w) => w && String(w.workspaceId) === workspaceId);
      if (found) {
        workspaceTitle = found.title || '';
        workspacePath = found.path || '';
      } else if (prev.workspaceId === workspaceId) {
        workspaceTitle = prev.workspaceTitle || '';
        workspacePath = prev.workspacePath || '';
      }
    }

    const isExtra = hostId !== pid;
    if (isExtra || displayName || model || workspaceId || rolePrompt) {
      state.roomDraftConfigs[pid] = {
        ...(isExtra ? { hostId } : {}),
        ...(displayName ? { displayName } : {}),
        ...(model ? { model } : {}),
        ...(workspaceId ? { workspaceId } : {}),
        ...(workspaceTitle ? { workspaceTitle } : {}),
        ...(workspacePath ? { workspacePath } : {}),
        ...(rolePrompt ? { rolePrompt } : {}),
      };
    } else {
      delete state.roomDraftConfigs[pid];
    }

    if (els.roomAgentsChecks && host) {
      const card = Array.from(els.roomAgentsChecks.querySelectorAll('.room-agent-card'))
        .find((el) => (el.dataset.participantId || el.dataset.hostId) === pid);
      if (card) renderRoomAgentCardSummary(card, host, pid);
    }
    syncRoomLeadSelectOptions();
    closeRoomMemberModal();
  }
  function syncRoomAgentsSelectAll() {
    if (!els.roomAgentsSelectAll || !els.roomAgentsChecks) return;
    const boxes = Array.from(els.roomAgentsChecks.querySelectorAll('input[type="checkbox"]'));
    for (const cb of boxes) {
      const card = cb.closest('.room-agent-card');
      const summary = card && card.querySelector('.room-agent-summary');
      const cfgBtn = card && card.querySelector('.room-agent-config-btn');
      if (summary) summary.classList.toggle('hidden', !cb.checked);
      if (cfgBtn) cfgBtn.classList.toggle('hidden', !cb.checked);
      if (card) card.classList.toggle('is-selected', cb.checked);
    }
    const total = boxes.length;
    if (els.roomAgentsSelectAllWrap) {
      els.roomAgentsSelectAllWrap.classList.toggle('hidden', total === 0);
    }
    if (total === 0) {
      els.roomAgentsSelectAll.checked = false;
      els.roomAgentsSelectAll.indeterminate = false;
      if (els.roomAgentsSelectAllLabel) els.roomAgentsSelectAllLabel.textContent = '全选';
      return;
    }
    const checkedCount = boxes.filter((el) => el.checked).length;
    els.roomAgentsSelectAll.checked = checkedCount === total;
    els.roomAgentsSelectAll.indeterminate = checkedCount > 0 && checkedCount < total;
    if (els.roomAgentsSelectAllLabel) {
      els.roomAgentsSelectAllLabel.textContent = `全选 (${checkedCount}/${total})`;
    }
    if (els.roomRandomizeModelsBtn) {
      els.roomRandomizeModelsBtn.disabled = checkedCount === 0;
    }
    if (checkedCount > 0 && els.roomModalError) {
      els.roomModalError.classList.add('hidden');
      els.roomModalError.textContent = '';
    }
    syncRoomSameHostBadges();
    syncRoomLeadSelectOptions();
  }
  function pickRandomRoomLead(candidateIds) {
    const ids = Array.isArray(candidateIds) ? candidateIds.filter(Boolean) : [];
    if (ids.length === 0) return '';
    const onlineIds = ids.filter((pid) => Boolean(getHostInfo(getDraftParticipantHostId(pid))?.online));
    const pool = onlineIds.length > 0 ? onlineIds : ids;
    return pool[Math.floor(Math.random() * pool.length)] || '';
  }
  function syncRoomLeadSelectOptions(preferredLead = null) {
    if (!els.roomLeadSelect || !els.roomAgentsChecks) return;
    const prevVal = preferredLead !== null ? String(preferredLead || '') : (els.roomLeadSelect.value || '');
    const checkedIds = Array.from(els.roomAgentsChecks.querySelectorAll('input[type="checkbox"]:checked'))
      .map((cb) => cb.value)
      .filter(Boolean);
    els.roomLeadSelect.textContent = '';
    const noneOpt = document.createElement('option');
    noneOpt.value = '';
    noneOpt.textContent = '随机指派在线群主';
    els.roomLeadSelect.appendChild(noneOpt);
    for (const pid of checkedIds) {
      const draft = (state.roomDraftConfigs && state.roomDraftConfigs[pid]) || {};
      const hostId = (draft.hostId && String(draft.hostId)) || pid;
      const h = getHostInfo(hostId);
      const selectedModel = String(draft.model || '').trim();
      const defaultModel = (h && Array.isArray(h.models) && h.models[0]) ? String(h.models[0]) : '';
      const modelLabel = selectedModel || (defaultModel ? `默认: ${defaultModel}` : '默认模型');
      const offlineSuffix = (h && h.online) ? '' : '（离线）';
      const labelName = (draft.displayName && String(draft.displayName).trim()) || (h && h.displayName) || pid;
      const opt = document.createElement('option');
      opt.value = pid;
      opt.textContent = `${labelName} · ${modelLabel}${offlineSuffix}`;
      els.roomLeadSelect.appendChild(opt);
    }
    if (checkedIds.includes(prevVal)) {
      els.roomLeadSelect.value = prevVal;
    } else if (checkedIds.length > 0) {
      els.roomLeadSelect.value = pickRandomRoomLead(checkedIds);
    } else {
      els.roomLeadSelect.value = '';
    }
    syncRoomCardLeadBadges();
  }
  if (els.roomLeadSelect) {
    els.roomLeadSelect.addEventListener('change', () => {
      syncRoomCardLeadBadges();
    });
  }
  if (els.roomRepoInput) {
    els.roomRepoInput.addEventListener('input', () => rerenderAllRoomModalCards());
  }
  if (els.roomRepoRefInput) {
    els.roomRepoRefInput.addEventListener('input', () => rerenderAllRoomModalCards());
  }
  if (els.roomToolkitCustomInput) {
    els.roomToolkitCustomInput.addEventListener('input', () => {
      updateRoomToolkitsCountBadge();
      rerenderAllRoomModalCards();
    });
  }
  function getSavedHostModel(host) {
    if (!host || !host.hostId) return '';
    let saved = (host.hostId === state.selectedHostId && state.selectedModel) ? state.selectedModel : '';
    if (!saved) {
      try { saved = localStorage.getItem(`web_agent_hub_model:${host.hostId}`) || ''; } catch {}
    }
    saved = String(saved || '').trim();
    if (!saved) return '';
    const models = Array.isArray(host.models) ? host.models : [];
    if (models.length > 0 && !models.includes(saved)) return '';
    return saved;
  }

  function getSidebarOrderedHosts(hosts = state.hosts) {
    const list = Array.isArray(hosts) ? hosts : [];
    const groupedHosts = list.filter((h) => h && (h.online || Boolean(normalizeMachineKey(h.machine))));
    const unlinkedOfflineHosts = list.filter((h) => h && !h.online && !normalizeMachineKey(h.machine));
    const machineGroups = [];
    const machineGroupMap = new Map();
    for (const host of groupedHosts) {
      const mKey = normalizeMachineKey(host.machine);
      if (!machineGroupMap.has(mKey)) {
        const entry = { key: mKey, hosts: [] };
        machineGroupMap.set(mKey, entry);
        machineGroups.push(entry);
      }
      machineGroupMap.get(mKey).hosts.push(host);
    }
    for (const g of machineGroups) {
      g.hosts = sortByCustomOrder(
        g.hosts,
        (h) => h.hostId,
        state.agentOrder,
        (a, b) => Number(Boolean(b.online)) - Number(Boolean(a.online)),
      );
    }
    const orderedMachineGroups = sortByCustomOrder(
      machineGroups,
      (g) => g.key,
      state.machineOrder,
      (a, b) => {
        const aOnline = a.hosts.some((h) => h.online) ? 1 : 0;
        const bOnline = b.hosts.some((h) => h.online) ? 1 : 0;
        return bOnline - aOnline;
      },
    );
    const out = [];
    for (const g of orderedMachineGroups) {
      for (const h of g.hosts) out.push(h);
    }
    for (const h of unlinkedOfflineHosts) out.push(h);
    return out;
  }

  function generateExtraParticipantId(hostId) {
    const base = String(hostId || 'agent').replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 48) || 'agent';
    const existing = new Set(
      els.roomAgentsChecks
        ? Array.from(els.roomAgentsChecks.querySelectorAll('.room-agent-card')).map((c) => c.dataset.participantId || c.dataset.hostId || '')
        : [],
    );
    let idx = 2;
    while (existing.has(`${base}__r${idx}`)) idx += 1;
    return `${base}__r${idx}`;
  }

  function buildRoomParticipantCard(pid, host, { checked = false, isExtra = false } = {}) {
    const card = document.createElement('div');
    card.className = `room-agent-card${checked ? ' is-selected' : ''}${isExtra ? ' is-extra-participant' : ''}`;
    card.title = hostTooltip(host);
    card.dataset.hostId = host.hostId;
    card.dataset.participantId = pid;

    const topRow = document.createElement('div');
    topRow.className = 'room-agent-card-top';

    const label = document.createElement('label');
    label.className = 'room-agent-check-row';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.value = pid;
    cb.checked = checked;
    const dot = document.createElement('span');
    dot.className = `status-dot ${host.online ? 'online' : 'offline'}`;
    const nameWrap = document.createElement('span');
    nameWrap.className = 'room-agent-name-wrap';
    const cfg = (state.roomDraftConfigs && state.roomDraftConfigs[pid]) || {};
    const name = document.createElement('span');
    name.className = 'room-agent-name';
    name.textContent = (cfg.displayName && String(cfg.displayName).trim()) || host.displayName || pid;
    const leadBadge = document.createElement('span');
    leadBadge.className = 'room-lead-pill room-card-lead-badge hidden';
    leadBadge.textContent = '群主';
    const sameHostBadge = document.createElement('span');
    sameHostBadge.className = 'room-same-host-pill hidden';
    sameHostBadge.textContent = '同机';
    const meta = document.createElement('span');
    meta.className = 'room-agent-check-meta';
    meta.textContent = [
      isExtra ? `宿主机：${host.displayName || host.hostId}` : '',
      String(host.adapterType || 'dsh').toUpperCase(),
      host.machine || '',
    ].filter(Boolean).join(' · ');
    nameWrap.appendChild(name);
    nameWrap.appendChild(leadBadge);
    nameWrap.appendChild(sameHostBadge);
    nameWrap.appendChild(meta);
    label.appendChild(cb);
    label.appendChild(dot);
    label.appendChild(nameWrap);
    topRow.appendChild(label);

    const actions = document.createElement('div');
    actions.className = 'room-agent-card-actions';

    if (!isExtra) {
      const addRoleBtn = document.createElement('button');
      addRoleBtn.type = 'button';
      addRoleBtn.className = `room-agent-add-role-btn${checked ? '' : ' hidden'}`;
      addRoleBtn.textContent = '+ 加角色';
      addRoleBtn.addEventListener('click', () => {
        if (!els.roomAgentsChecks) return;
        const checkedCount = els.roomAgentsChecks.querySelectorAll('input[type="checkbox"]:checked').length;
        if (checkedCount >= 8) return;
        const newPid = generateExtraParticipantId(host.hostId);
        const sameHostCards = Array.from(els.roomAgentsChecks.querySelectorAll('.room-agent-card'))
          .filter((el) => el.dataset.hostId === host.hostId);
        const nextNum = sameHostCards.length + 1;
        state.roomDraftConfigs[newPid] = {
          hostId: host.hostId,
          displayName: `${host.displayName || host.hostId} · 角色 ${nextNum}`,
        };
        const newCard = buildRoomParticipantCard(newPid, host, { checked: true, isExtra: true });
        const lastSameHostCard = sameHostCards[sameHostCards.length - 1] || card;
        if (lastSameHostCard && lastSameHostCard.nextSibling) {
          els.roomAgentsChecks.insertBefore(newCard, lastSameHostCard.nextSibling);
        } else {
          els.roomAgentsChecks.appendChild(newCard);
        }
        syncRoomAgentsSelectAll();
        openRoomMemberModal(newPid);
      });
      actions.appendChild(addRoleBtn);
    } else {
      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'room-agent-remove-role-btn';
      removeBtn.textContent = '移除';
      removeBtn.setAttribute('aria-label', `移除 ${name.textContent}`);
      removeBtn.addEventListener('click', () => {
        delete state.roomDraftConfigs[pid];
        card.remove();
        syncRoomAgentsSelectAll();
      });
      actions.appendChild(removeBtn);
    }

    const cfgBtn = document.createElement('button');
    cfgBtn.type = 'button';
    cfgBtn.className = `room-agent-config-btn${checked ? '' : ' hidden'}`;
    cfgBtn.textContent = '配置';
    cfgBtn.setAttribute('aria-label', `配置 ${name.textContent}`);
    cfgBtn.addEventListener('click', () => openRoomMemberModal(pid));
    actions.appendChild(cfgBtn);

    topRow.appendChild(actions);
    card.appendChild(topRow);

    const summary = document.createElement('div');
    summary.className = `room-agent-summary${checked ? '' : ' hidden'}`;
    card.appendChild(summary);
    renderRoomAgentCardSummary(card, host, pid);

    cb.addEventListener('change', () => {
      syncRoomAgentsSelectAll();
    });

    return card;
  }

  let roomExistingToolkits = [];
  function openRoomModal(roomSession = null, { focusTitle = false } = {}) {
    if (!els.roomModal || !els.roomAgentsChecks) return;
    closeRoomMemberModal();
    state.editingRoomId = roomSession ? roomSession.sessionId : null;
    state.roomDraftConfigs = {};
    if (els.roomModalTitle) els.roomModalTitle.textContent = roomSession ? '管理 Group Chat' : '新建 Group Chat';
    if (els.roomSaveBtn) els.roomSaveBtn.textContent = roomSession ? '保存修改' : '创建 Group Chat';
    if (els.roomTitleInput) els.roomTitleInput.value = roomSession ? (roomSession.title || '') : '';
    const existingRepo = (roomSession && roomSession.projectRepo && typeof roomSession.projectRepo === 'object')
      ? roomSession.projectRepo
      : null;
    if (els.roomRepoInput) els.roomRepoInput.value = existingRepo ? (existingRepo.url || existingRepo.repo || '') : '';
    if (els.roomRepoRefInput) els.roomRepoRefInput.value = existingRepo ? (existingRepo.ref || '') : '';
    const existingToolkits = (roomSession && Array.isArray(roomSession.toolkits)) ? roomSession.toolkits : [];
    roomExistingToolkits = existingToolkits;
    const customToolkits = existingToolkits
      .map((t) => t?.url || t?.repo)
      .filter(Boolean);
    if (els.roomToolkitCustomInput) els.roomToolkitCustomInput.value = customToolkits.join(', ');
    renderRoomToolkitPresets(existingToolkits);
    if (els.roomToolkitsDetails) els.roomToolkitsDetails.open = existingToolkits.length > 0;
    updateRoomToolkitsCountBadge();
    if (els.roomMaxHopsInput) {
      els.roomMaxHopsInput.value = String(roomSession && Number.isFinite(Number(roomSession.maxHops)) ? roomSession.maxHops : 5);
    }
    if (els.roomMaxParallelInput) {
      els.roomMaxParallelInput.value = String(roomSession && Number.isFinite(Number(roomSession.maxParallelWorkers)) ? roomSession.maxParallelWorkers : 5);
    }
    if (els.roomModalError) {
      els.roomModalError.classList.add('hidden');
      els.roomModalError.textContent = '';
    }
    els.roomAgentsChecks.textContent = '';
    const orderedHosts = getSidebarOrderedHosts(state.hosts);
    const existingParticipants = (roomSession && Array.isArray(roomSession.participants))
      ? roomSession.participants
      : [];
    const selectedSet = new Set(
      roomSession ? existingParticipants : orderedHosts.map((h) => h.hostId),
    );
    if (orderedHosts.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'qr-meta';
      empty.textContent = '暂无可用 Agent 节点，请先在设置中注册并上线节点。';
      els.roomAgentsChecks.appendChild(empty);
    } else {
      const existingCfgs = (roomSession && roomSession.participantConfigs && typeof roomSession.participantConfigs === 'object')
        ? roomSession.participantConfigs
        : {};
      const extraByHost = new Map();
      for (const pid of existingParticipants) {
        const cfg = (existingCfgs[pid] && typeof existingCfgs[pid] === 'object') ? existingCfgs[pid] : {};
        const hid = (cfg.hostId && String(cfg.hostId)) || pid;
        if (pid !== hid) {
          if (!extraByHost.has(hid)) extraByHost.set(hid, []);
          extraByHost.get(hid).push(pid);
        }
      }
      for (const h of orderedHosts) {
        const cfg = (existingCfgs[h.hostId] && typeof existingCfgs[h.hostId] === 'object') ? existingCfgs[h.hostId] : {};
        const inheritedModel = !roomSession ? getSavedHostModel(h) : '';
        const initialModel = String(cfg.model || inheritedModel || '').trim();
        if (cfg.displayName || initialModel || cfg.workspaceId || cfg.rolePrompt) {
          state.roomDraftConfigs[h.hostId] = {
            ...(cfg.displayName ? { displayName: String(cfg.displayName) } : {}),
            ...(initialModel ? { model: initialModel } : {}),
            ...(cfg.workspaceId ? { workspaceId: String(cfg.workspaceId) } : {}),
            ...(cfg.workspaceTitle ? { workspaceTitle: String(cfg.workspaceTitle) } : {}),
            ...(cfg.workspacePath ? { workspacePath: String(cfg.workspacePath) } : {}),
            ...(cfg.rolePrompt ? { rolePrompt: String(cfg.rolePrompt) } : {}),
          };
        }
        const card = buildRoomParticipantCard(h.hostId, h, {
          checked: selectedSet.has(h.hostId),
          isExtra: false,
        });
        els.roomAgentsChecks.appendChild(card);

        const extras = extraByHost.get(h.hostId) || [];
        for (const extraPid of extras) {
          const ecfg = (existingCfgs[extraPid] && typeof existingCfgs[extraPid] === 'object') ? existingCfgs[extraPid] : {};
          state.roomDraftConfigs[extraPid] = {
            hostId: h.hostId,
            ...(ecfg.displayName ? { displayName: String(ecfg.displayName) } : {}),
            ...(ecfg.model ? { model: String(ecfg.model) } : {}),
            ...(ecfg.workspaceId ? { workspaceId: String(ecfg.workspaceId) } : {}),
            ...(ecfg.workspaceTitle ? { workspaceTitle: String(ecfg.workspaceTitle) } : {}),
            ...(ecfg.workspacePath ? { workspacePath: String(ecfg.workspacePath) } : {}),
            ...(ecfg.rolePrompt ? { rolePrompt: String(ecfg.rolePrompt) } : {}),
          };
          const extraCard = buildRoomParticipantCard(extraPid, h, {
            checked: selectedSet.has(extraPid),
            isExtra: true,
          });
          els.roomAgentsChecks.appendChild(extraCard);
        }
      }
    }
    syncRoomAgentsSelectAll();
    const initialLead = roomSession
      ? (roomSession.leadHostId || pickRandomRoomLead(Array.from(selectedSet)))
      : pickRandomRoomLead(Array.from(selectedSet));
    syncRoomLeadSelectOptions(initialLead);
    els.roomModal.classList.remove('hidden');
    toggleSidebar(false);
    if (focusTitle && els.roomTitleInput) {
      setTimeout(() => {
        els.roomTitleInput.focus();
        els.roomTitleInput.select();
      }, 30);
    }
  }
  function hideMentionPopover() {
    if (els.mentionPopover) {
      els.mentionPopover.classList.add('hidden');
      els.mentionPopover.textContent = '';
    }
  }
  function renderMentionPopover() {
    if (!els.mentionPopover || !els.promptInput) return;
    const active = getActiveSession();
    if (!isRoomSession(active)) { hideMentionPopover(); return; }
    const cursor = els.promptInput.selectionStart || 0;
    const match = els.promptInput.value.slice(0, cursor).match(/(?:^|\s)@([^\s@]*)$/);
    if (!match) { hideMentionPopover(); return; }
    const query = (match[1] || '').toLowerCase();
    const participants = Array.isArray(active.participants) ? active.participants : [];
    const leadId = String(active.leadHostId || '');
    const participantOpts = participants.map((pid) => {
      const meta = resolveRoomParticipantMeta(active, pid);
      const isLead = Boolean(leadId && pid === leadId);
      return {
        token: meta.displayName || pid,
        label: `@${meta.displayName || pid}`,
        sub: meta.sameHostShared
          ? `同机 · ${String(meta.adapterType || 'dsh').toUpperCase()}`
          : String(meta.adapterType || 'dsh').toUpperCase(),
        online: meta.online,
        isLead,
      };
    });
    const leadOpt = participantOpts.find((o) => o.isLead) || null;
    const otherOnline = participantOpts.filter((o) => !o.isLead && o.online);
    const otherOffline = participantOpts.filter((o) => !o.isLead && !o.online);
    const allOpt = { token: 'all', label: '@all', sub: '默认 · 全部在线成员', online: true, isLead: false, isAll: true };
    const options = [
      allOpt,
      ...otherOnline,
      ...otherOffline,
      ...(leadOpt ? [leadOpt] : []),
    ].filter((opt) => !query || opt.label.toLowerCase().includes(query) || opt.token.toLowerCase().includes(query) || (opt.isLead && '群主lead'.includes(query)));
    if (options.length === 0) { hideMentionPopover(); return; }
    els.mentionPopover.textContent = '';
    for (let i = 0; i < options.length; i += 1) {
      const opt = options[i];
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `mention-item${opt.isLead ? ' is-lead' : ''}${i === 0 ? ' is-default' : ''}`;
      const dot = document.createElement('span');
      dot.className = `status-dot ${opt.online ? 'online' : 'offline'}`;
      const lbl = document.createElement('span');
      lbl.textContent = opt.label;
      btn.appendChild(dot);
      btn.appendChild(lbl);
      if (opt.isLead) {
        const leadBadge = document.createElement('span');
        leadBadge.className = 'msg-sender-badge mention-lead-badge';
        leadBadge.textContent = '群主';
        btn.appendChild(leadBadge);
      }
      const sub = document.createElement('span');
      sub.className = 'msg-sender-badge';
      sub.textContent = opt.sub;
      btn.appendChild(sub);
      btn.addEventListener('click', () => {
        const curPos = els.promptInput.selectionStart || 0;
        const val = els.promptInput.value;
        const prefix = val.slice(0, curPos).replace(/@[^\s@]*$/, `@${opt.token} `);
        els.promptInput.value = prefix + val.slice(curPos);
        els.promptInput.selectionStart = els.promptInput.selectionEnd = prefix.length;
        autoResizePrompt();
        syncComposerActionButtons();
        hideMentionPopover();
        els.promptInput.focus();
      });
      els.mentionPopover.appendChild(btn);
    }
    els.mentionPopover.classList.remove('hidden');
  }

  function renderRoomBatchBanner(roomSession) {
    if (!els.roomBatchBanner) return;
    if (!roomSession || !isRoomSession(roomSession)) {
      els.roomBatchBanner.classList.add('hidden');
      els.roomBatchBanner.textContent = '';
      return;
    }
    const batch = roomSession.activeBatch;
    const phase = roomSession.chainPhase || '';
    const leadId = roomSession.leadHostId || '';
    const leadMeta = leadId ? resolveRoomParticipantMeta(roomSession, leadId) : null;
    const leadOffline = Boolean(leadId && !(leadMeta && leadMeta.online));
    const hasBatchActivity = Boolean(
      batch && (batch.pending > 0 || phase === 'lead_summary' || batch.failed > 0 || batch.timedOut > 0 || (Array.isArray(batch.skippedHosts) && batch.skippedHosts.length > 0))
    );
    if (!hasBatchActivity && !leadOffline) {
      els.roomBatchBanner.classList.add('hidden');
      els.roomBatchBanner.textContent = '';
      return;
    }
    els.roomBatchBanner.textContent = '';
    const addPill = (text, cls = '', title = '') => {
      const span = document.createElement('span');
      span.className = `room-batch-pill${cls ? ` ${cls}` : ''}`;
      span.textContent = text;
      if (title) span.title = title;
      els.roomBatchBanner.appendChild(span);
    };
    if (leadOffline) {
      addPill(`群主「${(leadMeta && leadMeta.displayName) || leadId}」离线 · 默认编排暂停，可手动 @ 在线成员`, 'warn');
    }
    if (hasBatchActivity) {
      const doneCount = Number(batch.completed || 0) + Number(batch.failed || 0) + Number(batch.timedOut || 0) + Number(batch.cancelled || 0);
      const kindLabel = batch.kind === 'all_discussion' ? '全员讨论' : '并行批次';
      addPill(`${kindLabel} ${doneCount}/${Number(batch.total || 0)}`, batch.pending > 0 ? 'accent' : '');
      if (phase === 'lead_summary') {
        addPill('群主汇总中…', 'accent');
      } else if (batch.pending === 0 && batch.summaryTriggered) {
        addPill('已触发群主总结');
      }
      if (Number(batch.failed || 0) > 0) addPill(`失败 ${batch.failed}`, 'warn');
      if (Number(batch.timedOut || 0) > 0) addPill(`超时 ${batch.timedOut}`, 'warn');
      if (Array.isArray(batch.skippedHosts) && batch.skippedHosts.length > 0) {
        const skippedTitle = batch.skippedHosts
          .map((s) => `${(s && (s.displayName || s.hostId)) || '未知节点'}：${(s && s.reason) || '未派发'}`)
          .join('\n');
        addPill(`未派发 ${batch.skippedHosts.length}`, 'warn', skippedTitle);
      }
    }
    els.roomBatchBanner.classList.remove('hidden');
  }

  function renderRoomContextBanner(roomSession) {
    if (!els.roomContextBanner) return;
    const repo = (roomSession && roomSession.projectRepo && roomSession.projectRepo.repo) ? roomSession.projectRepo : null;
    const toolkits = (roomSession && Array.isArray(roomSession.toolkits)) ? roomSession.toolkits : [];
    if (!roomSession || !isRoomSession(roomSession) || (!repo && toolkits.length === 0)) {
      els.roomContextBanner.classList.add('hidden');
      els.roomContextBanner.textContent = '';
      return;
    }
    els.roomContextBanner.textContent = '';

    const left = document.createElement('div');
    left.className = 'room-context-pills';

    if (repo) {
      const repoPill = document.createElement('span');
      repoPill.className = 'room-context-pill is-repo';
      repoPill.textContent = repo.ref ? `${repo.repo} @ ${repo.ref}` : repo.repo;
      left.appendChild(repoPill);

      const participants = Array.isArray(roomSession.participants) ? roomSession.participants : [];
      const cfgs = (roomSession.participantConfigs && typeof roomSession.participantConfigs === 'object')
        ? roomSession.participantConfigs
        : {};
      let readyCount = 0;
      let needsInitCount = 0;
      let ambiguousCount = 0;
      for (const hid of participants) {
        const host = getHostInfo(hid);
        const cfg = cfgs[hid] || {};
        const m = matchHostWorkspaceForRepo(host, repo.repo, cfg.workspaceId || '');
        if (m.status === 'ready') readyCount += 1;
        else if (m.status === 'ambiguous') ambiguousCount += 1;
        else if (m.status === 'needs_init') needsInitCount += 1;
      }
      const statPill = document.createElement('span');
      statPill.className = `room-context-pill${(needsInitCount > 0 || ambiguousCount > 0) ? ' is-warn' : ' is-ready'}`;
      const parts = [`${readyCount}/${participants.length} 就绪`];
      if (needsInitCount > 0) parts.push(`${needsInitCount} 待初始化`);
      if (ambiguousCount > 0) parts.push(`${ambiguousCount} 待确认目录`);
      statPill.textContent = parts.join(' · ');
      left.appendChild(statPill);
    }

    if (toolkits.length > 0) {
      const tkPill = document.createElement('span');
      tkPill.className = 'room-context-pill';
      tkPill.textContent = `工具箱：${toolkits.map((t) => t.name || t.id).join(', ')}`;
      left.appendChild(tkPill);
    }

    els.roomContextBanner.appendChild(left);
    els.roomContextBanner.classList.remove('hidden');
  }

  function renderHosts() {
    const hosts = state.hosts;
    const onlineHosts = hosts.filter((h) => h.online);
    if (state.gameRoom && state.gameRoom.active) {
      if (els.hostUpdateBanner) els.hostUpdateBanner.classList.add('hidden');
      if (els.roomSubviewTabs) els.roomSubviewTabs.classList.add('hidden');
      if (els.composerWrap) els.composerWrap.classList.add('hidden');
      if (els.composer) els.composer.classList.add('hidden');
      renderDevicesUpdateBadge();
      renderSessions();
      return;
    }
    const activeSession = getActiveSession();
    if (isRoomSession(activeSession)) {
      const participants = Array.isArray(activeSession.participants) ? activeSession.participants : [];
      const onlineCount = participants.filter((hid) => Boolean(getHostInfo(hid)?.online)).length;
      els.chatTitle.textContent = activeSession.title || 'Group Chat';
      const leadId = activeSession.leadHostId || '';
      const leadInfo = leadId ? getHostInfo(leadId) : null;
      const leadOffline = Boolean(leadId && !(leadInfo && leadInfo.online));
      els.hostStatusDot.className = `status-dot ${(onlineCount > 0 && !leadOffline) ? 'online' : 'offline'}`;
      const leadText = leadId ? ` · 群主: ${(leadInfo && leadInfo.displayName) || leadId}${leadOffline ? ' (离线)' : ''}` : '';
      els.hostStatusText.textContent = `Group Chat · ${onlineCount}/${participants.length} 在线${leadText}`;
      renderRoomContextBanner(activeSession);
      renderRoomBatchBanner(activeSession);
      if (els.roomRenameBtn) {
        els.roomRenameBtn.classList.remove('hidden');
        els.roomRenameBtn.title = '重命名 Group Chat';
        els.roomRenameBtn.setAttribute('aria-label', '重命名 Group Chat');
      }
      if (els.locateSessionBtn) els.locateSessionBtn.classList.toggle('hidden', !activeSession.sessionId);
      if (els.copySessionIdBtn) els.copySessionIdBtn.classList.toggle('hidden', !activeSession.sessionId);
      if (els.roomMembersBtn) {
        els.roomMembersBtn.classList.remove('hidden');
        if (els.roomMembersLabel) els.roomMembersLabel.textContent = `${participants.length} Agent`;
      }
      if (els.smLedgerBtn) els.smLedgerBtn.classList.add('hidden');
      if (els.smPolicyBtn) els.smPolicyBtn.classList.add('hidden');
      renderSuperMasterReasoningPicker();
      renderHostUpdateBanner(null);
      renderDevicesUpdateBadge();
      if (els.modelSelect) { els.modelSelect.classList.add('hidden'); els.modelSelect.textContent = ''; }
      renderSessions();
      return;
    }
    const isSmActive = Boolean(activeSession && activeSession.isSuperMaster);
    const hasSessionId = Boolean(activeSession && activeSession.sessionId);
    if (els.roomRenameBtn) {
      if (hasSessionId && !isSmActive) {
        els.roomRenameBtn.classList.remove('hidden');
        els.roomRenameBtn.title = '重命名会话';
        els.roomRenameBtn.setAttribute('aria-label', '重命名会话');
      } else {
        els.roomRenameBtn.classList.add('hidden');
      }
    }
    if (els.locateSessionBtn) els.locateSessionBtn.classList.toggle('hidden', !hasSessionId || isSmActive);
    if (els.copySessionIdBtn) els.copySessionIdBtn.classList.toggle('hidden', !hasSessionId || isSmActive);
    if (els.roomMembersBtn) els.roomMembersBtn.classList.add('hidden');
    if (els.smLedgerBtn) els.smLedgerBtn.classList.toggle('hidden', !isSmActive);
    if (els.smPolicyBtn) els.smPolicyBtn.classList.toggle('hidden', !isSmActive);
    renderSuperMasterReasoningPicker();
    renderRoomContextBanner(null);
    renderRoomBatchBanner(null);

    if (activeSession && activeSession.hostId) {
      // Never hijack the active session's real host when it goes offline.
      state.selectedHostId = activeSession.hostId;
    } else {
      const selectedObj = hosts.find((h) => h.hostId === state.selectedHostId);
      if ((!selectedObj || !selectedObj.online) && onlineHosts.length > 0) {
        state.selectedHostId = onlineHosts[0].hostId;
      } else if (!selectedObj && hosts.length > 0) {
        state.selectedHostId = hosts[0].hostId;
      }
    }

    const current = hosts.find((h) => h.hostId === state.selectedHostId);
    const machineTag = current && current.machine ? ` · ${current.machine}` : '';
    if (current && current.online) {
      els.hostStatusDot.className = 'status-dot online';
      els.hostStatusText.textContent = `${current.displayName}${machineTag} ${hostActivityLabel(current)}`;
    } else if (current) {
      els.hostStatusDot.className = 'status-dot offline';
      els.hostStatusText.textContent = `${current.displayName}${machineTag} 离线`;
    } else if (activeSession && activeSession.hostId) {
      els.hostStatusDot.className = 'status-dot offline';
      els.hostStatusText.textContent = `${activeSession.hostId} 离线`;
    } else {
      els.hostStatusDot.className = 'status-dot offline';
      els.hostStatusText.textContent = '等待家里电脑上线…';
    }
    renderHostUpdateBanner(current);
    renderDevicesUpdateBadge();
    renderModels(current);
    renderSessions();
  }

  function renderDevicesUpdateBadge() {
    if (!els.devicesBtn) return;
    const outdatedCount = state.hosts.filter((h) => h.updateAvailable).length;
    const hasUpdate = outdatedCount > 0;
    els.devicesBtn.classList.toggle('has-update', hasUpdate);
    els.devicesBtn.title = nav(hasUpdate ? 'settingsUpdates' : 'settings', outdatedCount);
    els.devicesBtn.setAttribute('aria-label', els.devicesBtn.title);
  }

  function normalizeMachineKey(machine) {
    return String(machine || '').trim().toLowerCase();
  }

  function findSameMachineHelperHost(targetHost) {
    if (!targetHost) return null;
    const key = normalizeMachineKey(targetHost.machine);
    if (!key) return null;
    const peers = state.hosts.filter(
      (h) => h && h.online && h.hostId !== targetHost.hostId && normalizeMachineKey(h.machine) === key,
    );
    if (peers.length === 0) return null;
    return peers.find((h) => h.adapterType === 'copilot-cli') || peers[0];
  }

  function buildPeerUpgradePrompt(targetHost) {
    const recVer = targetHost.recommendedVersion ? `v${targetHost.recommendedVersion}` : '最新版本';
    const name = targetHost.displayName || targetHost.hostId;
    const machineLabel = targetHost.machine ? `本机（${targetHost.machine}）` : '本机';
    const origin = window.location.origin;
    if (targetHost.adapterType === 'dsh') {
      const tgzName = targetHost.recommendedVersion
        ? `dsh-web-agent-hub-${targetHost.recommendedVersion}.tgz`
        : 'dsh-web-agent-hub-latest.tgz';
      const tgzUrl = `${origin}/releases/dsh-plugin/${tgzName}`;
      return [
        `请帮我把${machineLabel}上的 DSH 插件「${name}」（dsh-web-agent-hub）升级到 ${recVer}（零 GitHub 依赖，使用自托管 CDN）：`,
        `1. 从自托管地址直接下载 ${tgzName} 到 $env:USERPROFILE\\.dsh\\profiles\\desktop\\.desktop-plugin-artifacts：curl.exe -fsSL -o <path> "${tgzUrl}"；`,
        '2. 使用 DSH Desktop 内置 `dsh.cmd plugin --profile desktop add <tgz>` 完成壳子安装；',
        '3. 检查当前是否有正在执行的 DSH 活跃对话 turn，切勿强行中断；若已空闲，请告知我重启 DSH Desktop 完成生效（装好薄壳后，后续业务更新将自动 By-Turn Drain 免重启热更）。',
      ].join('\n');
    }
    if (targetHost.adapterType === 'copilot-cli') {
      return [
        `请帮我把${machineLabel}上的 Copilot Worker 节点「${name}」升级到 ${recVer}（零 GitHub/Git 依赖，使用自托管 CDN）：`,
        `1. 请求 ${origin}/releases/copilot-worker/manifest.json 获取最新版本、bundle.bin 下载地址与 sha256；`,
        '2. 若本机已由 supervisor.mjs（HTTP CDN 模式）托管，确认其自动通过 By-Turn Drain 热切换即可（新 turn 立即用新版，旧 turn 自然收尾）；否则启动 HTTP 模式 supervisor.mjs；',
        '3. 如需手动重启进程，请先确认无活跃对话 turn，切勿强行中断。',
      ].join('\n');
    }
    return [
      `请帮我把${machineLabel}上的节点「${name}」（${targetHost.adapterType || 'adapter'}）升级到 ${recVer}，并在空闲时重启对应 worker 进程。`,
    ].join('\n');
  }

  function hasDshThinShell(host) {
    if (!host) return false;
    if (host.updateStatus && host.updateStatus.managed) return true;
    const m = String(host.version || '').trim().match(/^v?(\d+)\.(\d+)\.(\d+)/);
    if (!m) return false;
    const [maj, min, pat] = [Number(m[1]), Number(m[2]), Number(m[3])];
    return maj > 0 || (maj === 0 && (min > 2 || (min === 2 && pat >= 24)));
  }

  function buildHostUpgradeCommand(host) {
    if (!host) return '';
    const origin = window.location.origin;
    if (host.adapterType === 'dsh') {
      const ver = host.recommendedVersion || '';
      const tgzName = ver ? `dsh-web-agent-hub-${ver}.tgz` : 'dsh-web-agent-hub-latest.tgz';
      const tgzUrl = `${origin}/releases/dsh-plugin/${tgzName}`;
      return [
        '$artifactDir = "$env:USERPROFILE\\.dsh\\profiles\\desktop\\.desktop-plugin-artifacts"',
        'New-Item -ItemType Directory -Force -Path $artifactDir | Out-Null',
        `$tgz = Join-Path $artifactDir "${tgzName}"`,
        `curl.exe -fsSL -o $tgz "${tgzUrl}"`,
        '& "$env:LOCALAPPDATA\\Programs\\DeepSeek Harness\\resources\\runtime\\cli\\bin\\dsh.cmd" plugin --profile desktop add $tgz',
      ].join('\n');
    }
    if (host.adapterType === 'copilot-cli') {
      return [
        `$env:COPILOT_WORKER_MANIFEST_URL = "${origin}/releases/copilot-worker/manifest.json"`,
        '$env:COPILOT_WORKER_UPDATE_MODE = "http"',
        'Start-Process -FilePath node -ArgumentList "$env:USERPROFILE\\web-agent-hub\\adapters\\copilot-worker\\src\\supervisor.mjs" -WindowStyle Hidden',
      ].join('\n');
    }
    return '# 请按对应适配器的发布渠道拉取最新版并在空闲时重启进程';
  }

  function buildHostUpgradeHint(host) {
    if (!host) return '';
    if (host.adapterType === 'dsh') {
      return hasDshThinShell(host)
        ? '已支持免重启自动热更，点「立即远程升级」或等待自动更新即可；重装壳子可用下方命令。'
        : '执行下方命令安装薄壳，确认无活跃对话后重启 DSH Desktop（之后自动热更免重启）。';
    }
    if (host.adapterType === 'copilot-cli') {
      const httpManaged = Boolean(host.updateStatus && host.updateStatus.managed && host.updateStatus.mode === 'http');
      return httpManaged
        ? '已由 CDN 自动托管（By-Turn Drain），点「立即远程升级」或等待自动更新即可。'
        : '执行下方命令切换为自托管 CDN 自动更新。';
    }
    return '更新对应适配器并重启节点进程。';
  }

  function openHostUpdateModal(host) {
    if (!host || !els.hostUpdateModal) return;
    const name = host.displayName || host.hostId;
    const curVer = host.version ? `v${host.version}` : '旧版';
    const recVer = host.recommendedVersion ? `v${host.recommendedVersion}` : '最新';
    const adapterLabel = host.adapterType === 'dsh'
      ? 'DSH 插件'
      : (host.adapterType === 'copilot-cli' ? 'Copilot Worker' : (host.adapterType || '适配器'));

    if (els.hostUpdateModalTitle) {
      els.hostUpdateModalTitle.textContent = `升级「${name}」`;
    }
    if (els.hostUpdateModalMeta) {
      const metaParts = [
        ...(host.machine ? [`物理机 ${host.machine}`] : []),
        `节点 ${host.hostId}`,
        adapterLabel,
        `${curVer} → ${recVer}`,
      ];
      els.hostUpdateModalMeta.textContent = metaParts.join(' · ');
    }
    if (els.hostUpdateModalHint) {
      els.hostUpdateModalHint.textContent = buildHostUpgradeHint(host);
    }
    const cmdText = buildHostUpgradeCommand(host);
    const promptText = buildPeerUpgradePrompt(host);
    if (els.hostUpdateModalCmd) {
      els.hostUpdateModalCmd.textContent = cmdText;
    }
    if (els.hostUpdateCopyCmdBtn) {
      els.hostUpdateCopyCmdBtn.dataset.copyText = cmdText;
      els.hostUpdateCopyCmdBtn.textContent = '复制升级命令';
    }
    if (els.hostUpdateCopyPromptBtn) {
      els.hostUpdateCopyPromptBtn.dataset.copyText = promptText;
      els.hostUpdateCopyPromptBtn.textContent = '复制给该机 Agent 的指令';
    }
    els.hostUpdateModal.classList.remove('hidden');
  }

  function closeHostUpdateModal() {
    if (els.hostUpdateModal) els.hostUpdateModal.classList.add('hidden');
  }

  function formatHostUpdateStatus(value) {
    const text = String(value || '').replace(/\s+/g, ' ').trim();
    const labels = {
      'status-unavailable': '节点正忙暂未回包，稍后自动重试',
      'active-turns': '有进行中任务，空闲后自动升级',
      'dirty-worktree': '工作区有未提交改动，已暂缓',
      'busy-or-stopped': '升级检查进行中',
    };
    return Object.hasOwn(labels, text) ? labels[text] : (text.length > 180 ? `${text.slice(0, 179)}…` : text);
  }

  function renderHostUpdateBanner(host) {
    if (!els.hostUpdateBanner || !els.hostUpdateText) return;
    if (state.gameRoom && state.gameRoom.active) {
      els.hostUpdateBanner.classList.add('hidden');
      return;
    }
    if (!host || !host.updateAvailable) {
      els.hostUpdateBanner.classList.add('hidden');
      return;
    }
    const dismissKey = `${host.hostId}:${host.recommendedVersion || 'latest'}`;
    if (state.dismissedHostUpdates.has(dismissKey)) {
      els.hostUpdateBanner.classList.add('hidden');
      return;
    }
    const curVer = host.version ? `v${host.version}` : '旧版';
    const recVer = host.recommendedVersion ? `v${host.recommendedVersion}` : '最新';
    const adapterLabel = host.adapterType === 'dsh'
      ? 'DSH 插件'
      : (host.adapterType === 'copilot-cli' ? 'Copilot Worker' : '适配器');
    const isOwner = Boolean(state.member && state.member.role === 'owner');
    const name = host.displayName || host.hostId;
    const updStatus = host.updateStatus && typeof host.updateStatus === 'object' ? host.updateStatus : null;
    const quietAutoUpdate = host.controlPlane?.autoUpdateEnabled === true && !updStatus?.lastError;
    els.hostUpdateBanner.classList.toggle('is-auto-update', quietAutoUpdate);
    const statusHint = updStatus
      ? (updStatus.lastError
        ? ` · ${formatHostUpdateStatus(updStatus.lastError)}`
        : (updStatus.managed ? ` · ${updStatus.mode === 'http' ? 'CDN 自动托管' : 'Supervisor 托管'}` : ' · 未由 supervisor 托管'))
      : '';
    els.hostUpdateText.textContent = isOwner
      ? `「${name}」宿主机 ${adapterLabel} 可更新（${curVer} → ${recVer}）${statusHint}`
      : `「${name}」宿主机 ${adapterLabel} 有新版本（${curVer} → ${recVer}），可提醒管理员升级`;

    const canRemoteUpdate = Boolean(
      isOwner
      && host.online
      && (host.adapterType === 'copilot-cli' || host.adapterType === 'dsh')
      && updStatus
      && updStatus.managed,
    );
    if (els.hostUpdateRemoteBtn) {
      els.hostUpdateRemoteBtn.dataset.targetHostId = host.hostId;
      els.hostUpdateRemoteBtn.textContent = '立即远程升级';
      els.hostUpdateRemoteBtn.disabled = false;
      els.hostUpdateRemoteBtn.classList.toggle('hidden', quietAutoUpdate || !canRemoteUpdate);
    }

    const peer = isOwner ? findSameMachineHelperHost(host) : null;
    if (els.hostUpdatePeerBtn) {
      if (peer && !quietAutoUpdate) {
        els.hostUpdatePeerBtn.textContent = `让同机「${peer.displayName || peer.hostId}」升级`;
        els.hostUpdatePeerBtn.dataset.targetHostId = host.hostId;
        els.hostUpdatePeerBtn.dataset.helperHostId = peer.hostId;
        els.hostUpdatePeerBtn.classList.remove('hidden');
      } else {
        els.hostUpdatePeerBtn.classList.add('hidden');
      }
    }
    if (els.hostUpdateGuideBtn) {
      els.hostUpdateGuideBtn.dataset.hostId = host.hostId;
      els.hostUpdateGuideBtn.textContent = quietAutoUpdate
        ? `${updStatus?.lastResult === 'updating' ? '升级中' : '空闲自动升'} ${recVer}`
        : '升级指南';
      els.hostUpdateGuideBtn.title = quietAutoUpdate ? `${els.hostUpdateText.textContent} · 点击查看详情` : '升级指南';
      els.hostUpdateGuideBtn.classList.toggle('hidden', !quietAutoUpdate && !isOwner);
    }
    els.hostUpdateBanner.dataset.dismissKey = dismissKey;
    els.hostUpdateBanner.classList.remove('hidden');
  }

  function renderModels(host) {
    const models = (host && Array.isArray(host.models)) ? host.models : [];
    els.modelSelect.textContent = '';
    if (models.length === 0) {
      els.modelSelect.disabled = true;
      const label = host && host.online === false ? '宿主机离线' : '模型列表不可用';
      els.modelSelect.appendChild(new Option(label, ''));
      els.modelSelect.classList.toggle('hidden', !host && !getActiveSession());
      updateModelSelectLabel();
      return;
    }
    els.modelSelect.disabled = false;
    const hostKey = `web_agent_hub_model:${host.hostId}`;
    let saved = state.selectedModel;
    if (!saved) {
      try { saved = localStorage.getItem(hostKey) || ''; } catch {}
    }
    const defOpt = document.createElement('option');
    defOpt.value = '';
    defOpt.textContent = '默认模型';
    els.modelSelect.appendChild(defOpt);

    // Group by explicit provider prefix (e.g. "deepseek/...", "github-copilot/...") only when present.
    // Never fall back to host.displayName — models cannot be used across agents, so repeating the agent name is noise.
    const byProvider = new Map();
    const ungrouped = [];
    for (const m of models) {
      const slash = m.indexOf('/');
      if (slash > 0) {
        const provider = m.slice(0, slash);
        const modelName = m.slice(slash + 1);
        if (!byProvider.has(provider)) byProvider.set(provider, []);
        byProvider.get(provider).push({ value: m, label: modelName });
      } else {
        ungrouped.push({ value: m, label: m });
      }
    }
    for (const item of ungrouped) {
      const opt = document.createElement('option');
      opt.value = item.value;
      opt.textContent = item.label;
      els.modelSelect.appendChild(opt);
    }
    for (const [provider, items] of byProvider.entries()) {
      if (byProvider.size === 1 && ungrouped.length === 0) {
        for (const item of items) {
          const opt = document.createElement('option');
          opt.value = item.value;
          opt.textContent = item.label;
          els.modelSelect.appendChild(opt);
        }
        continue;
      }
      const grp = document.createElement('optgroup');
      grp.label = provider;
      for (const item of items) {
        const opt = document.createElement('option');
        opt.value = item.value;
        opt.textContent = item.label;
        grp.appendChild(opt);
      }
      els.modelSelect.appendChild(grp);
    }

    if (saved && models.includes(saved)) {
      state.selectedModel = saved;
      els.modelSelect.value = saved;
    } else {
      state.selectedModel = '';
      els.modelSelect.value = '';
    }
    els.modelSelect.classList.remove('hidden');
    updateModelSelectLabel();
  }

  function updateModelSelectLabel() {
    const option = els.modelSelect.selectedOptions[0];
    if (!option) return;
    const label = `当前 Agent 模型：${option.value || option.textContent}`;
    els.modelSelect.setAttribute('aria-label', label);
    els.modelSelect.title = label;
  }

  function createMachineIconSvg() {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', '14');
    svg.setAttribute('height', '14');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('aria-hidden', 'true');
    svg.classList.add('machine-icon-svg');

    const path = document.createElementNS(ns, 'path');
    path.setAttribute('stroke', 'currentColor');
    path.setAttribute('stroke-width', '1.35');
    path.setAttribute('stroke-linecap', 'round');
    path.setAttribute('stroke-linejoin', 'round');
    path.setAttribute('d', 'M2 3.75A1.25 1.25 0 0 1 3.25 2.5h9.5A1.25 1.25 0 0 1 14 3.75v6.5a1.25 1.25 0 0 1-1.25 1.25h-9.5A1.25 1.25 0 0 1 2 10.25v-6.5ZM5.5 13.5h5M8 11.5v2');
    svg.appendChild(path);
    return svg;
  }

  function createUserAvatarSvg() {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', '13');
    svg.setAttribute('height', '13');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('aria-hidden', 'true');
    const head = document.createElementNS(ns, 'circle');
    head.setAttribute('cx', '8');
    head.setAttribute('cy', '5.5');
    head.setAttribute('r', '2.5');
    head.setAttribute('stroke', 'currentColor');
    head.setAttribute('stroke-width', '1.35');
    svg.appendChild(head);
    const shoulders = document.createElementNS(ns, 'path');
    shoulders.setAttribute('stroke', 'currentColor');
    shoulders.setAttribute('stroke-width', '1.35');
    shoulders.setAttribute('stroke-linecap', 'round');
    shoulders.setAttribute('d', 'M3.25 13.25a4.75 4.75 0 0 1 9.5 0');
    svg.appendChild(shoulders);
    return svg;
  }

  function senderToneIndex(senderKey) {
    const str = String(senderKey || '');
    let hash = 0;
    for (let i = 0; i < str.length; i += 1) {
      hash = ((hash * 31) + str.charCodeAt(i)) >>> 0;
    }
    return hash % 6;
  }

  function formatModelLabel(rawModel) {
    const text = String(rawModel || '').trim();
    if (!text) return '';
    return text.includes('/') ? text.split('/').slice(1).join('/') : text;
  }

  function resolveRoomParticipantModel(room, hostId) {
    const cfgs = room && room.participantConfigs && typeof room.participantConfigs === 'object'
      ? room.participantConfigs
      : null;
    if (cfgs && hostId && cfgs[hostId] && cfgs[hostId].model) {
      return String(cfgs[hostId].model);
    }
    return '';
  }

  function appendRoomSenderAvatar(sRow, { isUser, senderKey, adapterType = '' }) {
    const avatar = document.createElement('span');
    if (isUser) {
      avatar.className = 'msg-sender-avatar user';
      avatar.appendChild(createUserAvatarSvg());
    } else {
      avatar.className = `msg-sender-avatar bot tone-${senderToneIndex(senderKey)}`;
      avatar.appendChild(createAgentHostIconSvg(adapterType));
    }
    sRow.appendChild(avatar);
  }

  function appendModelBadge(sRow, rawModel, isConfiguredFallback = false) {
    const shortModel = formatModelLabel(rawModel);
    if (!shortModel) return;
    const mBadge = document.createElement('span');
    mBadge.className = 'msg-sender-badge msg-model-badge';
    mBadge.textContent = shortModel;
    mBadge.title = isConfiguredFallback
      ? `配置模型：${rawModel}`
      : `实际生效模型：${rawModel}`;
    sRow.appendChild(mBadge);
  }

  function createAgentHostIconSvg(adapterType = '') {
    const ns = 'http://www.w3.org/2000/svg';
    const type = String(adapterType || '').toLowerCase();
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', '15');
    svg.setAttribute('height', '15');
    svg.setAttribute('aria-hidden', 'true');
    svg.classList.add('agent-host-svg');

    if (type === 'copilot-cli' || type === 'copilot') {
      // Official GitHub Octicons copilot-16.svg (viewBox 0 0 16 16)
      svg.setAttribute('viewBox', '0 0 16 16');
      svg.setAttribute('fill', 'currentColor');
      const visor = document.createElementNS(ns, 'path');
      visor.setAttribute(
        'd',
        'M7.998 15.035c-4.562 0-7.873-2.914-7.998-3.749V9.338c.085-.628.677-1.686 1.588-2.065.013-.07.024-.143.036-.218.029-.183.06-.384.126-.612-.201-.508-.254-1.084-.254-1.656 0-.87.128-1.769.693-2.484.579-.733 1.494-1.124 2.724-1.261 1.206-.134 2.262.034 2.944.765.05.053.096.108.139.165.044-.057.094-.112.143-.165.682-.731 1.738-.899 2.944-.765 1.23.137 2.145.528 2.724 1.261.566.715.693 1.614.693 2.484 0 .572-.053 1.148-.254 1.656.066.228.098.429.126.612.012.076.024.148.037.218.924.385 1.522 1.471 1.591 2.095v1.872c0 .766-3.351 3.795-8.002 3.795Zm0-1.485c2.28 0 4.584-1.11 5.002-1.433V7.862l-.023-.116c-.49.21-1.075.291-1.727.291-1.146 0-2.059-.327-2.71-.991A3.222 3.222 0 0 1 8 6.303a3.24 3.24 0 0 1-.544.743c-.65.664-1.563.991-2.71.991-.652 0-1.236-.081-1.727-.291l-.023.116v4.255c.419.323 2.722 1.433 5.002 1.433ZM6.762 2.83c-.193-.206-.637-.413-1.682-.297-1.019.113-1.479.404-1.713.7-.247.312-.369.789-.369 1.554 0 .793.129 1.171.308 1.371.162.181.519.379 1.442.379.853 0 1.339-.235 1.638-.54.315-.322.527-.827.617-1.553.117-.935-.037-1.395-.241-1.614Zm4.155-.297c-1.044-.116-1.488.091-1.681.297-.204.219-.359.679-.242 1.614.091.726.303 1.231.618 1.553.299.305.784.54 1.638.54.922 0 1.28-.198 1.442-.379.179-.2.308-.578.308-1.371 0-.765-.123-1.242-.37-1.554-.233-.296-.693-.587-1.713-.7Z',
      );
      svg.appendChild(visor);
      const eyes = document.createElementNS(ns, 'path');
      eyes.setAttribute('d', 'M6.25 9.037a.75.75 0 0 1 .75.75v1.501a.75.75 0 0 1-1.5 0V9.787a.75.75 0 0 1 .75-.75Zm4.25.75v1.501a.75.75 0 0 1-1.5 0V9.787a.75.75 0 0 1 1.5 0Z');
      svg.appendChild(eyes);
      return svg;
    }

    if (type === 'dsh') {
      // Official DeepSeek whale SVG (viewBox 0 0 24 24, scaled proportionally)
      svg.setAttribute('viewBox', '0 0 24 24');
      svg.setAttribute('fill', 'currentColor');
      svg.setAttribute('fill-rule', 'evenodd');
      const whale = document.createElementNS(ns, 'path');
      whale.setAttribute(
        'd',
        'M23.748 4.482c-.254-.124-.364.113-.512.234-.051.039-.094.09-.137.136-.372.397-.806.657-1.373.626-.829-.046-1.537.214-2.163.848-.133-.782-.575-1.248-1.247-1.548-.352-.156-.708-.311-.955-.65-.172-.241-.219-.51-.305-.774-.055-.16-.11-.323-.293-.35-.2-.031-.278.136-.356.276-.313.572-.434 1.202-.422 1.84.027 1.436.633 2.58 1.838 3.393.137.093.172.187.129.323-.082.28-.18.552-.266.833-.055.179-.137.217-.329.14a5.526 5.526 0 01-1.736-1.18c-.857-.828-1.631-1.742-2.597-2.458a11.365 11.365 0 00-.689-.471c-.985-.957.13-1.743.388-1.836.27-.098.093-.432-.779-.428-.872.004-1.67.295-2.687.684a3.055 3.055 0 01-.465.137 9.597 9.597 0 00-2.883-.102c-1.885.21-3.39 1.102-4.497 2.623C.082 8.606-.231 10.684.152 12.85c.403 2.284 1.569 4.175 3.36 5.653 1.858 1.533 3.997 2.284 6.438 2.14 1.482-.085 3.133-.284 4.994-1.86.47.234.962.327 1.78.397.63.059 1.236-.03 1.705-.128.735-.156.684-.837.419-.961-2.155-1.004-1.682-.595-2.113-.926 1.096-1.296 2.746-2.642 3.392-7.003.05-.347.007-.565 0-.845-.004-.17.035-.237.23-.256a4.173 4.173 0 001.545-.475c1.396-.763 1.96-2.015 2.093-3.517.02-.23-.004-.467-.247-.588zM11.581 18c-2.089-1.642-3.102-2.183-3.52-2.16-.392.024-.321.471-.235.763.09.288.207.486.371.739.114.167.192.416-.113.603-.673.416-1.842-.14-1.897-.167-1.361-.802-2.5-1.86-3.301-3.307-.774-1.393-1.224-2.887-1.298-4.482-.02-.386.093-.522.477-.592a4.696 4.696 0 011.529-.039c2.132.312 3.946 1.265 5.468 2.774.868.86 1.525 1.887 2.202 2.891.72 1.066 1.494 2.082 2.48 2.914.348.292.625.514.891.677-.802.09-2.14.11-3.054-.614zm1-6.44a.306.306 0 01.415-.287.302.302 0 01.2.288.306.306 0 01-.31.307.303.303 0 01-.304-.308zm3.11 1.596c-.2.081-.399.151-.59.16a1.245 1.245 0 01-.798-.254c-.274-.23-.47-.358-.552-.758a1.73 1.73 0 01.016-.588c.07-.327-.008-.537-.239-.727-.187-.156-.426-.199-.688-.199a.559.559 0 01-.254-.078c-.11-.054-.2-.19-.114-.358.028-.054.16-.186.192-.21.356-.202.767-.136 1.146.016.352.144.618.408 1.001.782.391.451.462.576.685.914.176.265.336.537.445.848.067.195-.019.354-.25.452z',
      );
      svg.appendChild(whale);
      return svg;
    }

    // Fallback monochrome Bot / AI Agent icon
    svg.setAttribute('fill', 'none');
    const body = document.createElementNS(ns, 'path');
    body.setAttribute('stroke', 'currentColor');
    body.setAttribute('stroke-width', '1.35');
    body.setAttribute('stroke-linecap', 'round');
    body.setAttribute('stroke-linejoin', 'round');
    body.setAttribute('d', 'M8 2.25v2M3.25 6A1.75 1.75 0 0 1 5 4.25h6A1.75 1.75 0 0 1 12.75 6v5.25A1.75 1.75 0 0 1 11 13H5a1.75 1.75 0 0 1-1.75-1.75V6ZM1.75 8.5h1.5M12.75 8.5h1.5');
    svg.appendChild(body);

    const eyeL = document.createElementNS(ns, 'circle');
    eyeL.setAttribute('cx', '6.25');
    eyeL.setAttribute('cy', '8.5');
    eyeL.setAttribute('r', '0.95');
    eyeL.setAttribute('fill', 'currentColor');
    svg.appendChild(eyeL);

    const eyeR = document.createElementNS(ns, 'circle');
    eyeR.setAttribute('cx', '9.75');
    eyeR.setAttribute('cy', '8.5');
    eyeR.setAttribute('r', '0.95');
    eyeR.setAttribute('fill', 'currentColor');
    svg.appendChild(eyeR);

    return svg;
  }

  function createWorkspaceIconSvg({ isOpen = false, isUngrouped = false } = {}) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', '15');
    svg.setAttribute('height', '15');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('aria-hidden', 'true');
    svg.classList.add('workspace-icon');
    if (isOpen) svg.classList.add('open');
    if (isUngrouped) svg.classList.add('ungrouped');

    const path = document.createElementNS(ns, 'path');
    path.setAttribute('stroke', 'currentColor');
    path.setAttribute('stroke-width', '1.35');
    path.setAttribute('stroke-linecap', 'round');
    path.setAttribute('stroke-linejoin', 'round');

    if (isUngrouped) {
      // Inbox / tray icon for ungrouped sessions
      path.setAttribute('d', 'M2.25 9.25V4.5A1.5 1.5 0 0 1 3.75 3h8.5a1.5 1.5 0 0 1 1.5 1.5v4.75M2.25 9.25h3.1l1.15 1.5h3l1.15-1.5h3.1M2.25 9.25v2.25A1.5 1.5 0 0 0 3.75 13h8.5a1.5 1.5 0 0 0 1.5-1.5V9.25');
      svg.appendChild(path);
    } else if (isOpen) {
      // Open folder icon
      path.setAttribute('d', 'M2 12.25V4.25A1.25 1.25 0 0 1 3.25 3h2.9c.38 0 .74.18.97.48l.63.84c.23.3.59.48.97.48h3.78A1.25 1.25 0 0 1 13.75 6v1M2.15 12.5h9.95a1.1 1.1 0 0 0 1.06-.8l1.05-3.6A.9.9 0 0 0 13.35 7H4.3a1.1 1.1 0 0 0-1.06.8l-1.09 4.7Z');
      svg.appendChild(path);
    } else {
      // Closed folder icon
      path.setAttribute('d', 'M2 4.25A1.25 1.25 0 0 1 3.25 3h2.9c.38 0 .74.18.97.48l.63.84c.23.3.59.48.97.48h4.03A1.25 1.25 0 0 1 14 5.8v5.95A1.25 1.25 0 0 1 12.75 13h-9.5A1.25 1.25 0 0 1 2 11.75v-7.5Z');
      svg.appendChild(path);
    }
    return svg;
  }

  async function deleteWebSession(sessionId, title) {
    if (!sessionId) return;
    if (!window.confirm(nav('confirmDelete', title || nav('newChat')))) {
      return;
    }
    try {
      await api(`/api/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' });
      state.sessions = state.sessions.filter((s) => s.sessionId !== sessionId);
      if (!embedMode) {
        const view = currentFavorites();
        const shouldRefresh = view.snapshot || view.pending;
        invalidateFavoriteAccess(view, '', { sessionId });
        if (shouldRefresh) refreshSessionsStatus().catch(() => {});
      }
      state.queuedTurns = state.queuedTurns.filter((q) => q.sessionId !== sessionId);
      saveDraft(sessionId, '');
      if (state.activeSessionId === sessionId) {
        state.activeSessionId = null;
        state.messages = [];
        state.streamingTurnId = null;
        state.streamingText = '';
        state.streamingTool = '';
        state.streamingTools = [];
        state.streamingToolTotalCount = 0;
        els.chatTitle.textContent = '新对话';
        hideMentionPopover();
        restoreDraft(null, { replace: true });
        renderMessages();
        renderStreamingControls();
      }
      renderSessions();
    } catch (err) {
      alert(nav('deleteFailed', err.message));
    }
  }

  let renameModalSessionId = '';

  function closeSessionRenameModal() {
    renameModalSessionId = '';
    if (els.sessionRenameModal) els.sessionRenameModal.classList.add('hidden');
    if (els.sessionRenameError) {
      els.sessionRenameError.textContent = '';
      els.sessionRenameError.classList.add('hidden');
    }
    if (els.sessionRenameSave) {
      els.sessionRenameSave.disabled = false;
      els.sessionRenameSave.textContent = '保存';
    }
  }

  function openSessionRenameModal(sessionOrId, fallbackTitle = '') {
    if (!els.sessionRenameModal || !els.sessionRenameInput) return;
    const sid = typeof sessionOrId === 'string'
      ? sessionOrId
      : (sessionOrId && sessionOrId.sessionId) || '';
    if (!sid) return;
    const latest = state.sessions.find((s) => s.sessionId === sid)
      || (typeof sessionOrId === 'object' ? sessionOrId : null);
    if (latest && isRoomSession(latest)) {
      openRoomModal(latest, { focusTitle: true });
      return;
    }
    renameModalSessionId = sid;
    const currentTitle = (latest && latest.title) || fallbackTitle || '';
    els.sessionRenameInput.value = currentTitle;
    if (els.sessionRenameError) {
      els.sessionRenameError.textContent = '';
      els.sessionRenameError.classList.add('hidden');
    }
    if (els.sessionRenameSave) {
      els.sessionRenameSave.disabled = false;
      els.sessionRenameSave.textContent = '保存';
    }
    els.sessionRenameModal.classList.remove('hidden');
    requestAnimationFrame(() => {
      els.sessionRenameInput.focus();
      els.sessionRenameInput.select();
    });
  }

  async function saveSessionRename() {
    const sid = renameModalSessionId;
    if (!sid || !els.sessionRenameInput) return;
    const nextTitle = els.sessionRenameInput.value.trim().slice(0, 80);
    if (!nextTitle) {
      if (els.sessionRenameError) {
        els.sessionRenameError.textContent = '会话名称不能为空。';
        els.sessionRenameError.classList.remove('hidden');
      }
      els.sessionRenameInput.focus();
      return;
    }
    if (els.sessionRenameError) {
      els.sessionRenameError.textContent = '';
      els.sessionRenameError.classList.add('hidden');
    }
    if (els.sessionRenameSave) {
      els.sessionRenameSave.disabled = true;
      els.sessionRenameSave.textContent = '保存中…';
    }
    try {
      const data = await api(`/api/sessions/${encodeURIComponent(sid)}`, {
        method: 'PATCH',
        body: JSON.stringify({ title: nextTitle }),
      });
      const updated = (data && data.session) || null;
      if (updated) {
        const idx = state.sessions.findIndex((s) => s.sessionId === sid);
        if (idx >= 0) state.sessions[idx] = { ...state.sessions[idx], ...updated };
        if (state.activeSessionId === sid && els.chatTitle) {
          els.chatTitle.textContent = updated.title || nextTitle;
        }
      }
      closeSessionRenameModal();
      renderSessions();
      renderReadonlyWatchBanner();
    } catch (err) {
      if (els.sessionRenameError) {
        els.sessionRenameError.textContent = (err && err.message) || '重命名失败，请稍后重试。';
        els.sessionRenameError.classList.remove('hidden');
      }
      if (els.sessionRenameSave) {
        els.sessionRenameSave.disabled = false;
        els.sessionRenameSave.textContent = '保存';
      }
    }
  }

  function createSessionRenameButton(sessionId, title) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'room-edit-btn';
    btn.title = nav('rename', title || nav('newChat'));
    btn.setAttribute('aria-label', btn.title);
    const svgNs = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNs, 'svg');
    svg.setAttribute('width', '12');
    svg.setAttribute('height', '12');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    const p1 = document.createElementNS(svgNs, 'path');
    p1.setAttribute('d', 'M12 20h9');
    const p2 = document.createElementNS(svgNs, 'path');
    p2.setAttribute('d', 'M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z');
    svg.appendChild(p1);
    svg.appendChild(p2);
    btn.appendChild(svg);
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      openSessionRenameModal(sessionId, title);
    });
    return btn;
  }

  function createSessionDeleteButton(sessionId, title) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'tree-session-del-btn';
    btn.title = nav('deleteChat');
    btn.setAttribute('aria-label', nav('deleteNamed', title || nav('newChat')));
    const svgNs = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNs, 'svg');
    svg.setAttribute('width', '13');
    svg.setAttribute('height', '13');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    const p1 = document.createElementNS(svgNs, 'polyline');
    p1.setAttribute('points', '3 6 5 6 21 6');
    const p2 = document.createElementNS(svgNs, 'path');
    p2.setAttribute('d', 'M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6');
    const p3 = document.createElementNS(svgNs, 'path');
    p3.setAttribute('d', 'M10 11v6M14 11v6');
    svg.appendChild(p1);
    svg.appendChild(p2);
    svg.appendChild(p3);
    btn.appendChild(svg);
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      deleteWebSession(sessionId, title);
    });
    return btn;
  }

  function saveWorkspaceExpandPref() {
    try {
      const entries = Object.entries(state.workspaceExpandPref);
      const trimmed = entries.length > 200 ? entries.slice(-200) : entries;
      localStorage.setItem(WORKSPACE_FOLD_STORAGE_KEY, JSON.stringify(Object.fromEntries(trimmed)));
    } catch {
      // ignore storage errors
    }
  }

  function setWorkspaceExpanded(wsKey, expanded) {
    if (!wsKey) return;
    state.workspaceExpandPref[wsKey] = Boolean(expanded);
    saveWorkspaceExpandPref();
  }

  function saveCollapsedMachines() {
    try {
      const list = Array.from(state.collapsedMachines).slice(-100);
      localStorage.setItem(MACHINE_FOLD_STORAGE_KEY, JSON.stringify(list));
    } catch {
      // ignore storage errors
    }
  }

  function uncollapseMachineForHost(hostId) {
    if (!hostId) return;
    state.machinesSectionCollapsed = false;
    const host = state.hosts.find((h) => h.hostId === hostId);
    if (!host) return;
    const mKey = String(host.machine || '').trim().toLowerCase();
    if (state.collapsedMachines.has(mKey)) {
      state.collapsedMachines.delete(mKey);
      saveCollapsedMachines();
    }
  }

  function updateSidebarReorderButton() {
    if (!els.sidebarReorderBtn) return;
    const canReorder = Boolean(state.canReorderSidebar);
    if (!canReorder && state.sidebarReorderMode) {
      state.sidebarReorderMode = false;
    }
    els.sidebarReorderBtn.classList.toggle('hidden', !canReorder);
    els.sidebarReorderBtn.classList.toggle('active', state.sidebarReorderMode);
    els.sidebarReorderBtn.setAttribute('aria-pressed', String(state.sidebarReorderMode));
    const label = nav(state.sidebarReorderMode ? 'doneReordering' : 'reorder');
    els.sidebarReorderBtn.title = label;
    els.sidebarReorderBtn.setAttribute('aria-label', label);
    if (els.sessionList) {
      els.sessionList.classList.toggle('reorder-mode', state.sidebarReorderMode);
    }
  }

  function toggleSidebarReorderMode() {
    if (!state.canReorderSidebar) return;
    state.sidebarReorderMode = !state.sidebarReorderMode;
    updateSidebarReorderButton();
  }

  function updateSidebarFoldAllButton() {
    if (!els.sidebarFoldAllBtn) return;
    const hasFoldable = state.foldableWorkspaceKeys.length > 0
      || state.foldableMachineKeys.length > 0
      || state.foldableAgentIds.length > 0
      || state.hasFoldableRooms
      || state.hasFoldableGameRooms;
    els.sidebarFoldAllBtn.classList.toggle('hidden', !hasFoldable);
    const expandAction = !state.anyWorkspaceExpanded;
    const label = nav(expandAction ? 'expandAll' : 'collapseAll');
    els.sidebarFoldAllBtn.title = label;
    els.sidebarFoldAllBtn.setAttribute('aria-label', label);
    if (els.sidebarFoldCollapseIcon) {
      els.sidebarFoldCollapseIcon.classList.toggle('hidden', expandAction);
    }
    if (els.sidebarFoldExpandIcon) {
      els.sidebarFoldExpandIcon.classList.toggle('hidden', !expandAction);
    }
  }

  function toggleAllWorkspaces() {
    const hasFoldable = state.foldableWorkspaceKeys.length > 0
      || state.foldableMachineKeys.length > 0
      || state.foldableAgentIds.length > 0
      || state.hasFoldableRooms
      || state.hasFoldableGameRooms;
    if (!hasFoldable) return;
    const shouldExpand = !state.anyWorkspaceExpanded;
    if (shouldExpand) {
      state.roomsCollapsed = false;
      state.gameRoomsCollapsed = false;
      state.machinesSectionCollapsed = false;
      state.collapsedMachines.clear();
      saveCollapsedMachines();
      state.collapsedAgents.clear();
    } else {
      state.roomsCollapsed = true;
      state.gameRoomsCollapsed = true;
      if (state.gameRoom && state.gameRoom.expandedGameTypes) {
        state.gameRoom.expandedGameTypes.clear();
      }
      state.machinesSectionCollapsed = true;
      for (const mKey of state.foldableMachineKeys) {
        state.collapsedMachines.add(mKey);
      }
      saveCollapsedMachines();
      for (const hid of state.foldableAgentIds) {
        state.collapsedAgents.add(hid);
      }
      state.expandedSessionLists.clear();
    }
    for (const wsKey of state.foldableWorkspaceKeys) {
      state.workspaceExpandPref[wsKey] = shouldExpand;
    }
    saveWorkspaceExpandPref();
    renderSessions();
  }

  function sliceVisibleWorkspaceSessions(wsKey, items, isItemActive) {
    const isListExpanded = state.expandedSessionLists.has(wsKey);
    if (isListExpanded || items.length <= WORKSPACE_SESSION_PREVIEW_LIMIT) {
      return {
        visibleItems: items,
        hiddenCount: 0,
        canToggleMore: items.length > WORKSPACE_SESSION_PREVIEW_LIMIT,
        isListExpanded,
      };
    }
    const topItems = items.slice(0, WORKSPACE_SESSION_PREVIEW_LIMIT);
    const activeIdx = items.findIndex((it) => isItemActive(it));
    const visibleItems = activeIdx >= WORKSPACE_SESSION_PREVIEW_LIMIT
      ? [...topItems, items[activeIdx]]
      : topItems;
    return {
      visibleItems,
      hiddenCount: items.length - visibleItems.length,
      canToggleMore: true,
      isListExpanded: false,
    };
  }

  function createWorkspaceMoreButton(wsKey, hiddenCount, isListExpanded) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'workspace-more-btn';
    btn.textContent = nav(isListExpanded ? 'fewerChats' : 'moreChats', hiddenCount);
    btn.addEventListener('click', () => {
      if (isListExpanded) state.expandedSessionLists.delete(wsKey);
      else state.expandedSessionLists.add(wsKey);
      renderSessions();
    });
    return btn;
  }

  function findActiveSessionLocation() {
    if ((state.gameRoom && state.gameRoom.active) || !state.activeSessionId) return null;
    const activeSession = state.sessions.find((s) => s.sessionId === state.activeSessionId) || null;
    if (activeSession && activeSession.isSuperMaster) return null;
    if (isRoomSession(activeSession)) {
      return { isRoom: true, hostId: '', wsKey: '', isOffline: false };
    }
    const hostId = (activeSession && activeSession.hostId) || state.selectedHostId;
    if (!hostId) return null;
    const host = state.hosts.find((h) => h.hostId === hostId) || null;
    if (!host || !host.online) {
      return { hostId, wsKey: '', isOffline: true };
    }
    const syncedTree = Array.isArray(host.workspaceTree) ? host.workspaceTree : [];
    for (const ws of syncedTree) {
      const wsKey = `${host.hostId}:${ws.workspaceId}`;
      const matchSynced = (ws.sessions || []).some(
        (ds) => activeSession && activeSession.dshSessionId && ds.sessionId === activeSession.dshSessionId,
      );
      const matchWsId = Boolean(activeSession && activeSession.workspaceId && activeSession.workspaceId === ws.workspaceId);
      if (matchSynced || matchWsId) {
        return { hostId: host.hostId, wsKey, isOffline: false };
      }
    }
    return { hostId: host.hostId, wsKey: `${host.hostId}:__web_loose__`, isOffline: false };
  }

  function revealActiveSession({ openMobileSidebar = false, flash = true } = {}) {
    const loc = findActiveSessionLocation();
    if (!loc) return;
    if (!embedMode) currentFavorites().selectedKey = '';
    if (loc.isRoom) {
      if (state.roomsCollapsed) {
        state.roomsCollapsed = false;
        renderSessions();
      }
    } else {
      state.machinesSectionCollapsed = false;
      uncollapseMachineForHost(loc.hostId);
      if (loc.isOffline) {
        state.collapsedAgents.delete(`offline:${loc.hostId}`);
        state.expandedOfflineHosts.add(loc.hostId);
      } else {
        state.collapsedAgents.delete(loc.hostId);
        if (loc.wsKey) {
          setWorkspaceExpanded(loc.wsKey, true);
          state.expandedSessionLists.add(loc.wsKey);
        }
      }
      renderSessions();
    }
    if (openMobileSidebar && window.innerWidth <= 768) {
      toggleSidebar(true);
    }
    requestAnimationFrame(() => {
      const activeRow = els.sessionList.querySelector('.tree-session-row.active');
      if (!activeRow) return;
      try {
        activeRow.scrollIntoView({ behavior: 'smooth', block: 'center' });
      } catch {
        activeRow.scrollIntoView();
      }
      if (flash) {
        activeRow.classList.remove('just-revealed');
        void activeRow.offsetWidth;
        activeRow.classList.add('just-revealed');
      }
    });
  }

  function clearSidebarDragIndicators() {
    if (!els.sessionList) return;
    for (const el of els.sessionList.querySelectorAll('.is-dragging, .drag-over-before, .drag-over-after')) {
      el.classList.remove('is-dragging', 'drag-over-before', 'drag-over-after');
    }
  }

  function resolveSidebarDropTarget(drag, clientY) {
    if (!drag || !els.sessionList) return null;
    const allSiblings = Array.from(els.sessionList.querySelectorAll(`[data-drag-kind="${drag.kind}"]`))
      .filter((el) => el.dataset.dragScope === drag.scope);
    const draggedIdx = allSiblings.findIndex((el) => el.dataset.dragKey === drag.key);
    const candidates = allSiblings.filter((el) => el.dataset.dragKey !== drag.key);
    if (candidates.length === 0) return null;

    let hit = null;
    let bestDist = Infinity;
    for (const sib of candidates) {
      const r = sib.getBoundingClientRect();
      if (clientY >= r.top && clientY <= r.bottom) {
        hit = sib;
        bestDist = 0;
        break;
      }
      const dist = clientY < r.top ? (r.top - clientY) : (clientY - r.bottom);
      if (dist < bestDist) {
        bestDist = dist;
        hit = sib;
      }
    }
    if (!hit || bestDist > 48) return null;

    const r = hit.getBoundingClientRect();
    const targetIdx = allSiblings.indexOf(hit);
    let pos = clientY < r.top + r.height / 2 ? 'before' : 'after';
    // Eliminate no-op dead zones when dragging onto an immediately adjacent item
    if (draggedIdx >= 0 && targetIdx === draggedIdx - 1) {
      pos = 'before';
    } else if (draggedIdx >= 0 && targetIdx === draggedIdx + 1) {
      pos = 'after';
    }
    return { el: hit, targetKey: hit.dataset.dragKey || '', position: pos };
  }

  function applySidebarDropIndicator(resolved) {
    if (!els.sessionList) return;
    for (const el of els.sessionList.querySelectorAll('.drag-over-before, .drag-over-after')) {
      if (!resolved || el !== resolved.el) {
        el.classList.remove('drag-over-before', 'drag-over-after');
      }
    }
    if (resolved && resolved.el) {
      resolved.el.classList.toggle('drag-over-before', resolved.position === 'before');
      resolved.el.classList.toggle('drag-over-after', resolved.position === 'after');
    }
  }

  function finalizeSidebarDrag(commitReorder) {
    const drag = state.activeSidebarDrag;
    state.activeSidebarDrag = null;
    clearSidebarDragIndicators();
    const shouldRenderDeferred = state.pendingSessionRender;
    state.pendingSessionRender = false;
    if (commitReorder && drag && drag.targetKey && drag.targetKey !== drag.key && typeof drag.onCommit === 'function') {
      drag.onCommit(drag.key, drag.targetKey, drag.position || 'before');
      return;
    }
    if (shouldRenderDeferred) {
      renderSessions();
    }
  }

  if (els.sessionList) {
    els.sessionList.addEventListener('dragover', (e) => {
      const drag = state.activeSidebarDrag;
      if (!drag) return;
      const resolved = resolveSidebarDropTarget(drag, e.clientY);
      if (!resolved) {
        applySidebarDropIndicator(null);
        drag.targetKey = '';
        return;
      }
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
      applySidebarDropIndicator(resolved);
      drag.targetKey = resolved.targetKey;
      drag.position = resolved.position;
    });

    els.sessionList.addEventListener('drop', (e) => {
      const drag = state.activeSidebarDrag;
      if (!drag) return;
      const resolved = resolveSidebarDropTarget(drag, e.clientY);
      if (resolved) {
        drag.targetKey = resolved.targetKey;
        drag.position = resolved.position;
      }
      e.preventDefault();
      e.stopPropagation();
      finalizeSidebarDrag(Boolean(drag.targetKey));
    });
  }

  let activeSidebarMenu = null;

  function closeSidebarActionMenu() {
    if (!activeSidebarMenu) return;
    const { menuEl, triggerEl, onDocClick, onKeyDown } = activeSidebarMenu;
    activeSidebarMenu = null;
    if (menuEl && menuEl.parentNode) menuEl.parentNode.removeChild(menuEl);
    if (triggerEl) triggerEl.setAttribute('aria-expanded', 'false');
    document.removeEventListener('click', onDocClick, true);
    document.removeEventListener('keydown', onKeyDown, true);
  }

  function openSidebarActionMenu(hostContainerEl, triggerEl, items) {
    const wasSame = activeSidebarMenu && activeSidebarMenu.triggerEl === triggerEl;
    closeSidebarActionMenu();
    if (wasSame || !hostContainerEl || !Array.isArray(items) || items.length === 0) return;

    const menuEl = document.createElement('div');
    menuEl.className = 'sidebar-action-menu';
    menuEl.setAttribute('role', 'menu');
    menuEl.addEventListener('click', (e) => e.stopPropagation());

    for (const item of items) {
      if (item.divider) {
        const sep = document.createElement('div');
        sep.className = 'sidebar-action-divider';
        sep.setAttribute('role', 'separator');
        menuEl.appendChild(sep);
        continue;
      }
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `sidebar-action-item${item.accent ? ' accent' : ''}`;
      btn.setAttribute('role', 'menuitem');
      if (item.disabled) btn.disabled = true;
      const label = document.createElement('span');
      label.className = 'sidebar-action-label';
      label.textContent = item.label;
      btn.appendChild(label);
      if (item.meta) {
        const meta = document.createElement('span');
        meta.className = 'sidebar-action-meta';
        meta.textContent = item.meta;
        btn.appendChild(meta);
      }
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        closeSidebarActionMenu();
        if (typeof item.onSelect === 'function') item.onSelect();
      });
      menuEl.appendChild(btn);
    }

    hostContainerEl.appendChild(menuEl);
    const listRect = els.sessionList ? els.sessionList.getBoundingClientRect() : null;
    const triggerRect = triggerEl.getBoundingClientRect();
    const menuHeight = menuEl.offsetHeight || 120;
    if (listRect && triggerRect.bottom + menuHeight + 12 > listRect.bottom && triggerRect.top - menuHeight - 12 > listRect.top) {
      menuEl.classList.add('open-up');
    }
    triggerEl.setAttribute('aria-expanded', 'true');

    const onDocClick = (e) => {
      if (menuEl.contains(e.target) || triggerEl.contains(e.target)) return;
      closeSidebarActionMenu();
    };
    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        closeSidebarActionMenu();
        triggerEl.focus();
      }
    };
    document.addEventListener('click', onDocClick, true);
    document.addEventListener('keydown', onKeyDown, true);
    activeSidebarMenu = { menuEl, triggerEl, onDocClick, onKeyDown };
  }

  function createSidebarMoreButton({ label, hasUpdate = false, onOpen }) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `sidebar-more-btn${hasUpdate ? ' has-update' : ''}`;
    btn.title = label;
    btn.setAttribute('aria-label', label);
    btn.setAttribute('aria-haspopup', 'menu');
    btn.setAttribute('aria-expanded', 'false');
    const svgNs = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNs, 'svg');
    svg.setAttribute('width', '14');
    svg.setAttribute('height', '14');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('fill', 'currentColor');
    svg.setAttribute('aria-hidden', 'true');
    for (const cx of [3.5, 8, 12.5]) {
      const c = document.createElementNS(svgNs, 'circle');
      c.setAttribute('cx', String(cx));
      c.setAttribute('cy', '8');
      c.setAttribute('r', '1.35');
      svg.appendChild(c);
    }
    btn.appendChild(svg);
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (typeof onOpen === 'function') onOpen(btn);
    });
    return btn;
  }

  function createSidebarSessionMeta(status, relativeTime) {
    const meta = document.createElement('span');
    meta.className = 'tree-session-meta';
    if (status.state !== 'idle') meta.appendChild(createSessionStatusIndicator(status, { compact: true }));
    const time = document.createElement('span');
    time.className = 'tree-session-time';
    time.textContent = relativeTime;
    meta.appendChild(time);
    return meta;
  }

  function createSidebarSessionActions(...buttons) {
    const actions = document.createElement('div');
    actions.className = 'tree-session-actions';
    actions.append(...buttons);
    return actions;
  }

  let favorites;

  function currentFavorites() {
    if (favorites?.member !== state.member) {
      favorites = { member: state.member, snapshot: null, request: 0, applied: 0, listApplied: 0, invalidatedThrough: 0, error: '', pending: false,
        collapsed: false, expanded: false, details: '', selectedKey: '', locatedSessionId: '', itemRevisions: new Map(),
        openIntent: null, openedBinding: null };
    }
    return favorites;
  }

  function applyFavorites(view, sequence, snapshot, error = '', fromList = false) {
    if (currentFavorites() !== view) return false;
    const superseded = sequence < view.applied;
    const sameMember = snapshot && snapshot.memberId === view.member?.memberId;
    if (superseded && (!fromList || !sameMember || !view.snapshot)) return false;
    if (sameMember) {
      const preserveCurrent = superseded
        || (!fromList && Boolean(view.snapshot) && snapshot.revision === view.snapshot.revision);
      if (preserveCurrent || snapshot.revision < (view.snapshot?.revision ?? 0)) {
        // Absence from a revision before the item was saved is not an ACL decision.
        const byKey = new Map(snapshot.items.map((item) => [item.key, item]));
        view.snapshot.items = view.snapshot.items.flatMap((item) => {
          const current = byKey.get(item.key);
          if (current) return [preserveCurrent ? item : current];
          return view.itemRevisions.get(item.key) > snapshot.revision ? [item] : [];
        });
      } else {
        const previous = new Set((view.snapshot?.items || []).map((item) => item.key));
        view.itemRevisions = new Map(snapshot.items.map(({ key }) =>
          [key, previous.has(key) ? view.itemRevisions.get(key) ?? snapshot.revision : snapshot.revision]));
        view.snapshot = snapshot;
      }
    } else {
      view.snapshot = null;
      view.itemRevisions.clear();
    }
    if (superseded) return false;
    view.applied = sequence;
    view.error = error;
    return true;
  }

  function isFavoriteAccessDenied(error) {
    return [401, 403].includes(error.status) || error.code === 'FAVORITES_MEMBER_CHANGED';
  }

  function invalidateFavoriteAccess(view, message, { key, sessionId } = {}) {
    if (currentFavorites() !== view) return;
    view.applied = ++view.request;
    if (key && !sessionId) {
      if (view.openIntent?.key === key) view.openIntent = null;
      if (view.openedBinding?.key === key) view.openedBinding = null;
    } else {
      view.invalidatedThrough = view.applied;
      view.openedBinding = null;
    }
    if ((key || sessionId) && view.snapshot) {
      view.snapshot.items = view.snapshot.items.filter((item) =>
        !(key && item.key === key) && !(sessionId && item.sessionId === sessionId));
    } else {
      view.snapshot = null;
    }
    view.canClearUnavailable = false;
    view.error = message;
  }

  async function fetchSidebarSessions() {
    const view = currentFavorites();
    const sequence = ++view.request;
    try {
      const data = await api('/api/sessions');
      if (currentFavorites() !== view || (data.memberId && data.memberId !== view.member?.memberId)) {
        throw Object.assign(new Error('账号已切换，请重新加载页面。'), { code: 'FAVORITES_MEMBER_CHANGED' });
      }
      if (sequence <= view.invalidatedThrough || sequence < view.listApplied) return null;
      view.listApplied = sequence;
      applyFavorites(view, sequence, data.favorites, data.favorites ? '' : 'unavailableFavorites', true);
      const binding = view.openedBinding;
      if (binding) {
        const sameSession = (entry) => entry.key === binding.key
          && (!entry.sessionId || entry.sessionId === binding.session.sessionId);
        if (sequence > binding.through || !data.favorites?.items.some(sameSession)
          || !view.snapshot?.items.some(sameSession)
          || data.sessions.some((session) => session.sessionId === binding.session.sessionId)) {
          view.openedBinding = null;
        } else {
          data.sessions = [binding.session, ...data.sessions];
        }
      }
      return data;
    } catch (error) {
      if (isFavoriteAccessDenied(error)) invalidateFavoriteAccess(view, 'unavailableFavorites');
      else applyFavorites(view, sequence, null, 'unavailableFavorites');
      if (currentFavorites() === view) renderSessions();
      throw error;
    }
  }

  async function editFavorite(edit) {
    const view = currentFavorites();
    if (!view.snapshot || view.pending || navigator.onLine === false) return;
    const sequence = ++view.request;
    view.pending = true;
    view.error = '';
    view.canClearUnavailable = false;
    let reread = false;
    renderSessions();
    try {
      const data = await api('/api/session-favorites', {
        method: 'PUT', timeoutMs: 10000,
        body: JSON.stringify({ ...edit, memberId: view.member.memberId, revision: view.snapshot.revision }),
      });
      reread = !applyFavorites(view, sequence, data.favorites);
    } catch (error) {
      const message = error.code === 'FAVORITES_LIMIT_UNAVAILABLE' ? 'favoriteLimit' : 'favoriteSaveError';
      if (isFavoriteAccessDenied(error)) {
        invalidateFavoriteAccess(view, message);
      } else if (error.data?.favorites) {
        applyFavorites(view, sequence, error.data?.favorites, message);
      }
      if (currentFavorites() === view) {
        view.error = message;
        view.canClearUnavailable = error.code === 'FAVORITES_LIMIT_UNAVAILABLE';
      }
    } finally {
      view.pending = false;
      if (currentFavorites() === view) {
        renderSessions();
        if (reread && view.snapshot) refreshSessionsStatus().catch(() => {});
      }
    }
  }

  function favoriteKey(hostId, dshSessionId, sessionId) {
    const linked = currentFavorites().snapshot?.items.find((item) => sessionId ? item.sessionId === sessionId
      : item.hostId === hostId && item.dshSessionId === dshSessionId);
    return linked?.key || JSON.stringify(sessionId ? [sessionId] : [hostId, dshSessionId]);
  }

  function createFavoriteStar(key, title, scope) {
    const view = currentFavorites();
    const saved = Boolean(view.snapshot?.items.some((item) => item.key === key));
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'favorite-icon favorite-star';
    button.dataset.favoriteControl = `${scope}:star:${key}`;
    button.setAttribute('aria-pressed', String(saved));
    button.setAttribute('aria-label', nav('star', title));
    button.title = nav(saved ? 'removeFavorite' : 'saveFavorite');
    button.setAttribute('aria-disabled', String(!view.snapshot || view.pending || navigator.onLine === false));
    button.appendChild(createFavoriteIcon(saved));
    button.addEventListener('click', () => editFavorite({ key, action: saved ? 'remove' : 'add' }));
    return button;
  }

  function createFavoriteIcon(filled = false) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', 'M12 3l2.8 5.7 6.2.9-4.5 4.4 1 6.2-5.5-2.9-5.5 2.9 1-6.2L3 9.6l6.2-.9z');
    path.setAttribute('fill', filled ? 'currentColor' : 'none');
    path.setAttribute('stroke', 'currentColor');
    path.setAttribute('stroke-width', '1.6');
    path.setAttribute('stroke-linejoin', 'round');
    svg.appendChild(path);
    return svg;
  }

  function createMachineSessionItem(row, status, hostId, dshSessionId, sessionId, title, ...actions) {
    if (!actions.length && (embedMode || !state.member)) return row;
    const wrap = document.createElement('div');
    wrap.className = `tree-session-item state-${status.state}`;
    const key = favoriteKey(hostId, dshSessionId, sessionId);
    row.dataset.favoriteOriginal = key;
    row.dataset.favoriteControl = `original:${key}`;
    if (dshSessionId) row.dataset.favoriteNative = JSON.stringify([hostId, dshSessionId]);
    wrap.appendChild(row);
    if (actions.length) wrap.appendChild(createSidebarSessionActions(...actions));
    if (!embedMode && state.member) {
      wrap.classList.add('has-favorite-star');
      wrap.appendChild(createFavoriteStar(key, title, 'tree'));
    }
    return wrap;
  }

  function locateFavorite(item) {
    const host = state.hosts.find((entry) => entry.hostId === item.hostId);
    if (!host?.online) return;
    const workspace = host.workspaceTree?.find((ws) => (ws.sessions || []).some((s) => s.sessionId === item.dshSessionId))
      || host.workspaceTree?.find((ws) => ws.workspaceId === item.workspaceId);
    const wsKey = `${item.hostId}:${workspace?.workspaceId || '__web_loose__'}`;
    currentFavorites().locatedSessionId = item.sessionId;
    currentFavorites().selectedKey = '';
    state.machinesSectionCollapsed = false;
    uncollapseMachineForHost(item.hostId);
    state.collapsedAgents.delete(item.hostId);
    setWorkspaceExpanded(wsKey, true);
    state.expandedSessionLists.add(wsKey);
    renderSessions();
    const rows = Array.from(els.sessionList.querySelectorAll('[data-favorite-original]'));
    const row = rows.find((entry) => entry.dataset.favoriteOriginal === item.key)
      || (!item.sessionId && item.dshSessionId
        && rows.find((entry) => entry.dataset.favoriteNative === JSON.stringify([item.hostId, item.dshSessionId])));
    if (row) {
      row.focus({ preventScroll: true });
      row.scrollIntoView({ block: 'center' });
    } else {
      currentFavorites().error = 'notInTree';
      renderSessions();
    }
  }

  async function openFavorite(item) {
    const view = currentFavorites();
    if (!view.snapshot || navigator.onLine === false || (!item.sessionId && !item.online)) return;
    const sequence = ++view.request;
    const intent = view.openIntent = { key: item.key };
    try {
      const { session } = await api('/api/sessions', {
        method: 'POST', timeoutMs: 10000,
        body: JSON.stringify({ favoriteKey: item.key, favoriteMemberId: view.member.memberId }),
      });
      if (currentFavorites() !== view || view.openIntent !== intent || sequence <= view.invalidatedThrough || navigator.onLine === false
        || !view.snapshot?.items.some((entry) => entry.key === item.key)) return;
      const index = state.sessions.findIndex((entry) => entry.sessionId === session.sessionId);
      if (index >= 0) state.sessions[index] = session;
      else state.sessions.unshift(session);
      if (index < 0 && !item.sessionId) view.openedBinding = { key: item.key, session, through: view.request };
      const selection = selectSession(session.sessionId, { expandTree: false, favoriteSource: item.key });
      if (currentFavorites() === view && (view.openIntent === intent
        || (!view.openIntent && state.activeSessionId === session.sessionId && !state.gameRoom?.active))) {
        toggleSidebar(false);
      }
      await selection;
    } catch (error) {
      if (currentFavorites() !== view) return;
      const message = 'favoriteOpenError';
      if (isFavoriteAccessDenied(error)) {
        invalidateFavoriteAccess(view, message);
      } else if (error.status === 404) {
        invalidateFavoriteAccess(view, message, { key: item.key });
        refreshSessionsStatus().catch(() => {});
      }
      view.error = message;
      renderSessions();
    }
  }

  function createSidebarSection({ key, className, icon, collapsed, count, setCollapsed }) {
    const section = document.createElement('section');
    section.className = `sidebar-section ${className}${collapsed ? ' collapsed' : ''}`;
    // Keep the room aliases used by embed mode and existing room controls.
    const part = (name) => `sidebar-section-${name}${key === 'rooms' ? ` room-section-${name}` : ''}`;
    const header = document.createElement('div');
    header.className = part('header');
    const disclosure = document.createElement('button');
    disclosure.type = 'button';
    disclosure.className = part('title-wrap');
    disclosure.dataset.sidebarDisclosure = key;
    disclosure.setAttribute('aria-expanded', String(!collapsed));
    disclosure.title = nav(collapsed ? 'expand' : 'collapse', nav(key));
    disclosure.setAttribute('aria-label', disclosure.title);
    const label = document.createElement('span');
    label.className = part('title');
    label.textContent = nav(key);
    const chevron = createActionSvg('chevron-right');
    chevron.classList.add(...part('chev').split(' '));
    icon.classList.add('sidebar-section-icon');
    disclosure.append(chevron, icon, label);
    if (collapsed && count != null) {
      const badge = document.createElement('span');
      badge.className = part('count');
      badge.textContent = String(count);
      disclosure.appendChild(badge);
    }
    disclosure.addEventListener('click', () => {
      setCollapsed(!collapsed);
      renderSidebarDisclosure(disclosure);
    });
    header.appendChild(disclosure);
    section.appendChild(header);
    return { section, header, disclosure };
  }

  function renderFavoritesSection(activeSession = null) {
    if (embedMode || !state.member) return null;
    const view = currentFavorites();
    const offline = navigator.onLine === false;
    const items = offline ? [] : view.snapshot?.items || [];
    const { section } = createSidebarSection({
      key: 'favorites', className: 'favorites-section', icon: createFavoriteIcon(), collapsed: view.collapsed,
      count: view.snapshot && !offline ? items.length : null, setCollapsed: (value) => { view.collapsed = value; },
    });
    const notice = document.createElement('div');
    notice.className = 'favorite-notice';
    notice.setAttribute('role', view.error ? 'alert' : 'status');
    const noticeKey = offline ? 'offlineFavorites' : view.error || (!view.collapsed
      ? (view.snapshot ? (items.length ? '' : 'emptyFavorites') : 'loadingFavorites') : '');
    notice.textContent = noticeKey ? nav(noticeKey) : '';
    if (notice.textContent) section.appendChild(notice);
    if (view.canClearUnavailable && view.snapshot && !offline) {
      const clear = document.createElement('button');
      clear.type = 'button';
      clear.className = 'workspace-more-btn';
      clear.textContent = nav('clearFavorites');
      clear.addEventListener('click', () => {
        if (window.confirm(nav('confirmClear'))) {
          editFavorite({ action: 'clear-unavailable' });
        }
      });
      section.appendChild(clear);
    }
    if (view.collapsed) return section;

    for (const [index, item] of (view.expanded ? items : items.slice(0, 8)).entries()) {
      const group = document.createElement('div');
      group.className = 'favorite-item';
      const row = document.createElement('div');
      row.className = 'favorite-row';
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'favorite-open';
      const isActive = Boolean(activeSession && (item.sessionId
        ? item.sessionId === activeSession.sessionId
        : item.dshSessionId && item.hostId === activeSession.hostId && item.dshSessionId === activeSession.dshSessionId));
      const sessionId = item.sessionId || (isActive ? activeSession.sessionId : '');
      const status = resolveUnifiedSessionStatus({
        sessionId, dshSessionId: item.dshSessionId, updatedAt: item.updatedAt, isBusy: item.busy, isActive,
      });
      button.setAttribute('aria-disabled', String(!item.sessionId && !item.online));
      if (isActive && view.selectedKey === item.key) button.setAttribute('aria-current', 'true');
      const primary = document.createElement('span');
      primary.className = 'favorite-primary';
      const title = document.createElement('span');
      title.className = 'tree-session-title';
      title.textContent = item.title;
      primary.append(title, createSidebarSessionMeta(status, formatRelativeTime(item.updatedAt)));
      const secondary = document.createElement('span');
      secondary.className = 'favorite-source';
      const machine = item.machine || nav('unknownMachine');
      const agent = item.agent || nav('unknownAgent');
      const path = [machine, agent, item.workspaceTitle || nav('ungrouped'), item.title].join(' → ');
      const fullPath = item.workspacePath ? `${path} (${item.workspacePath})` : path;
      secondary.textContent = `${machine} · ${agent}`;
      button.title = `${fullPath} · ${status.label}${item.updatedAt ? ` · ${item.updatedAt}` : ''}`;
      const copy = document.createElement('span');
      copy.className = 'favorite-copy';
      copy.append(primary, secondary);
      button.append(createSidebarLeadingIcon('chat'), copy);
      button.addEventListener('click', () => openFavorite(item));
      const details = document.createElement('button');
      details.type = 'button';
      details.className = 'favorite-icon favorite-more';
      details.dataset.favoriteControl = `details:${item.key}`;
      details.setAttribute('aria-label', nav('details', item.title));
      details.setAttribute('aria-expanded', String(view.details === item.key));
      details.title = fullPath;
      details.appendChild(createActionSvg('more'));
      details.addEventListener('click', () => {
        view.details = view.details === item.key ? '' : item.key;
        renderSessions();
      });
      row.append(button, createFavoriteStar(item.key, item.title, 'favorites'), details);
      group.appendChild(row);
      if (view.details === item.key) {
        const panel = document.createElement('div');
        panel.className = 'favorite-details';
        const pathLabel = document.createElement('div');
        pathLabel.textContent = fullPath;
        panel.appendChild(pathLabel);
        for (const [id, text, disabled, onClick] of [
          ['locate', nav('locate'), !item.online, () => locateFavorite(item)],
          ['up', nav('up'), view.pending || !items[index - 1], () => editFavorite({ action: 'move', key: item.key, anchor: items[index - 1].key, position: 'before' })],
          ['down', nav('down'), view.pending || !items[index + 1], () => editFavorite({ action: 'move', key: item.key, anchor: items[index + 1].key, position: 'after' })],
        ]) {
          const action = document.createElement('button');
          action.type = 'button';
          action.dataset.favoriteControl = `${id}:${item.key}`;
          action.textContent = text;
          action.setAttribute('aria-disabled', String(disabled));
          if (!disabled) action.addEventListener('click', onClick);
          panel.appendChild(action);
        }
        group.appendChild(panel);
      }
      section.appendChild(group);
    }
    if (items.length > 8) {
      const more = document.createElement('button');
      more.type = 'button';
      more.className = 'workspace-more-btn';
      more.dataset.favoriteControl = 'show-more';
      more.setAttribute('aria-expanded', String(view.expanded));
      more.textContent = nav(view.expanded ? 'fewerFavorites' : 'moreFavorites', items.length - 8);
      more.addEventListener('click', () => {
        view.expanded = !view.expanded;
        renderSessions();
      });
      section.appendChild(more);
    }
    return section;
  }

  const SIDEBAR_SECTION_ORDER = Object.freeze(['super-master', 'favorites', 'machines', 'rooms', 'game-room']);

  function orderSidebarSections(sections) {
    return SIDEBAR_SECTION_ORDER.map((key) => sections[key]).filter(Boolean);
  }

  function renderSessions() {
    if (state.activeSidebarDrag) {
      state.pendingSessionRender = true;
      return;
    }
    closeSidebarActionMenu();
    const favoriteFocus = document.activeElement?.dataset.favoriteControl;
    els.sessionList.textContent = '';
    const hosts = state.hosts.length > 0
      ? state.hosts
      : Array.from(new Set(state.sessions.map((s) => s.hostId))).map((id) => ({
        hostId: id,
        displayName: id,
        online: false,
        workspaceTree: [],
      }));

    if ((embedMode || !state.member) && hosts.length === 0 && !state.sessions.some((session) => session.kind === 'room')) {
      state.foldableWorkspaceKeys = [];
      state.foldableMachineKeys = [];
      state.foldableAgentIds = [];
      state.hasFoldableRooms = false;
      state.hasFoldableGameRooms = false;
      state.anyWorkspaceExpanded = false;
      state.canReorderSidebar = false;
      updateSidebarFoldAllButton();
      updateSidebarReorderButton();
      const empty = document.createElement('div');
      empty.className = 'tree-empty';
      const reason = ['no_online_hosts', 'no_healthy_hosts', 'no_matching_workspace'].includes(embedState.emptyReasonCode)
        ? embedState.emptyReasonCode : 'noRepo';
      empty.textContent = nav(embedMode ? reason : 'noAgents', embedState.site?.repoDisplay || embedState.site?.repo);
      const favoritesSection = renderFavoritesSection();
      if (favoritesSection) els.sessionList.appendChild(favoritesSection);
      els.sessionList.appendChild(empty);
      return;
    }

    const activeSession = state.sessions.find((s) => s.sessionId === state.activeSessionId) || null;
    const isGameRoomActive = Boolean(state.gameRoom && state.gameRoom.active);
    const isRoomActive = !isGameRoomActive && Boolean(activeSession && activeSession.kind === 'room');
    const isSuperMasterActive = !isGameRoomActive && Boolean(activeSession && activeSession.isSuperMaster);
    const isMachineViewActive = !isGameRoomActive && !isRoomActive && !isSuperMasterActive;
    const favoriteView = currentFavorites();
    const visibleFavorites = !embedMode && !favoriteView.collapsed && navigator.onLine !== false
      ? favoriteView.snapshot?.items || [] : [];
    const favoriteSelected = isMachineViewActive && activeSession && visibleFavorites.some((item, index) =>
      (favoriteView.expanded || index < 8) && item.key === favoriteView.selectedKey && (item.sessionId
        ? item.sessionId === activeSession.sessionId
        : item.hostId === activeSession.hostId && item.dshSessionId && item.dshSessionId === activeSession.dshSessionId));
    const locatedSessionId = !embedMode && favoriteView.snapshot?.items.some((item) => item.sessionId === favoriteView.locatedSessionId)
      ? favoriteView.locatedSessionId : '';
    const roomEpochMs = (r) => {
      const raw = (r && (r.updatedAt || r.createdAt)) || '';
      const ms = raw ? Date.parse(raw) : NaN;
      return Number.isFinite(ms) ? ms : 0;
    };

    // Pinned single Super Master entry at the very top of the sidebar
    const superMasterSessions = state.sessions
      .filter((s) => s && s.isSuperMaster && !s.archivedAt && s.kind !== 'room')
      .slice()
      .sort((a, b) => roomEpochMs(b) - roomEpochMs(a));
    const primarySmSession = superMasterSessions[0] || null;
    const smHighestStatus = primarySmSession
      ? resolveUnifiedSessionStatus({
        sessionId: primarySmSession.sessionId,
        dshSessionId: primarySmSession.dshSessionId || '',
        updatedAt: primarySmSession.updatedAt || primarySmSession.createdAt,
        isActive: primarySmSession.sessionId === state.activeSessionId,
        isBusy: Boolean(primarySmSession.busy),
      })
      : { state: 'idle' };
    const smSec = document.createElement('div');
    smSec.className = 'sidebar-section super-master-section';
    const smCard = document.createElement('div');
    smCard.className = 'sm-pinned-card';

    const smTop = document.createElement('div');
    smTop.className = 'sm-pinned-top';
    const smEntryBtn = document.createElement('button');
    smEntryBtn.type = 'button';
    smEntryBtn.className = 'sm-entry-btn';
    if (isSuperMasterActive) smEntryBtn.setAttribute('aria-current', 'true');
    smEntryBtn.title = nav('openMaster');

    const smIcon = createActionSvg('compass', 15);
    smIcon.setAttribute('stroke-width', '1.9');
    smIcon.setAttribute('class', 'sm-entry-icon');
    smEntryBtn.appendChild(smIcon);

    const smLabel = document.createElement('span');
    smLabel.className = 'sm-entry-label';
    smLabel.textContent = nav('superMaster');
    smEntryBtn.appendChild(smLabel);

    if (smHighestStatus && smHighestStatus.state !== 'idle') {
      smEntryBtn.appendChild(createSessionStatusIndicator(smHighestStatus, { compact: true }));
    } else if (getHostInfo(primarySmSession?.hostId || state.superMasterHostId)?.online) {
      const dot = document.createElement('span');
      dot.className = 'sm-online-dot';
      dot.setAttribute('aria-hidden', 'true');
      smEntryBtn.appendChild(dot);
    }
    smEntryBtn.addEventListener('click', () => {
      if (primarySmSession) {
        selectSession(primarySmSession.sessionId);
        toggleSidebar(false);
      } else {
        createSuperMasterSession({ hostId: state.superMasterHostId || '' });
      }
    });

    smTop.appendChild(smEntryBtn);
    smCard.appendChild(smTop);

    smSec.appendChild(smCard);

    // Top-level collapsible category: 「Agent 游戏房」 (contains individual game entities like 《谁是卧底》)
    const grState = state.gameRoom;
    const gameCatalog = (grState && Array.isArray(grState.catalog) && grState.catalog.length > 0)
      ? grState.catalog
      : [{ gameType: 'undercover', name: '谁是卧底', available: true }];
    const { section: gameNavSec } = createSidebarSection({
      key: 'games', className: 'game-room-nav-section', icon: createSidebarSectionIcon('gamepad'),
      collapsed: state.gameRoomsCollapsed, count: gameCatalog.length,
      setCollapsed: (value) => { state.gameRoomsCollapsed = value; },
    });

    const gameEntityList = document.createElement('div');
    gameEntityList.className = 'game-entity-list';
    for (const item of gameCatalog) {
      const gType = item.gameType || 'undercover';
      const gameName = ['undercover', 'werewolf', 'sandbox_rpg'].includes(gType) ? nav(gType) : item.name || gType;
      const matches = (grState && Array.isArray(grState.games) ? grState.games : [])
        .filter((g) => (g.gameType || 'undercover') === gType);
      const isExpanded = Boolean(grState && grState.expandedGameTypes && grState.expandedGameTypes.has(gType));
      const isLobbyActive = Boolean(grState && grState.active && grState.view === 'lobby' && grState.activeGameType === gType);

      const group = document.createElement('div');
      group.className = 'game-entity-group';
      const row = document.createElement('div');
      row.className = `game-entity-row${isLobbyActive ? ' active' : ''}`;

      const chevBtn = document.createElement('button');
      chevBtn.type = 'button';
      chevBtn.className = 'game-entity-chev';
      chevBtn.setAttribute('aria-expanded', String(isExpanded));
      chevBtn.title = nav(isExpanded ? 'collapseMatches' : 'expandMatches', gameName);
      chevBtn.setAttribute('aria-label', chevBtn.title);
      chevBtn.dataset.sidebarDisclosure = `game:${gType}`;
      chevBtn.appendChild(createActionSvg('chevron-right'));
      chevBtn.addEventListener('click', () => {
        if (grState.expandedGameTypes.has(gType)) grState.expandedGameTypes.delete(gType);
        else grState.expandedGameTypes.add(gType);
        renderSidebarDisclosure(chevBtn);
      });

      const mainBtn = document.createElement('button');
      mainBtn.type = 'button';
      mainBtn.className = 'game-entity-main';
      if (isLobbyActive) mainBtn.setAttribute('aria-current', 'true');
      mainBtn.appendChild(createSidebarLeadingIcon('gamepad'));
      mainBtn.title = nav('openLobby', gameName);
      const nameSpan = document.createElement('span');
      nameSpan.className = 'game-entity-name';
      nameSpan.textContent = gameName;
      mainBtn.appendChild(nameSpan);
      const liveMatchesCount = matches.filter((m) => m && m.phase !== 'finished').length;
      const cnt = document.createElement('span');
      cnt.className = `game-entity-count${liveMatchesCount > 0 ? ' has-live' : ''}`;
      cnt.textContent = liveMatchesCount ? nav('live', liveMatchesCount) : nav(matches.length === 1 ? 'oneGame' : 'totalGames', matches.length);
      cnt.title = nav('matchCount', liveMatchesCount, matches.length);
      mainBtn.appendChild(cnt);
      mainBtn.addEventListener('click', () => {
        grState.activeGameType = gType;
        openGameRoomLobby();
        toggleSidebar(false);
      });

      const quickNewBtn = document.createElement('button');
      quickNewBtn.type = 'button';
      quickNewBtn.className = 'room-create-btn';
      quickNewBtn.title = nav('newMatch', gameName);
      quickNewBtn.setAttribute('aria-label', quickNewBtn.title);
      quickNewBtn.textContent = '+';
      quickNewBtn.addEventListener('click', () => {
        grState.activeGameType = gType;
        openGameRoomLobby();
        toggleSidebar(false);
      });

      row.appendChild(mainBtn);
      if (matches.length) row.appendChild(chevBtn);
      else {
        const space = document.createElement('span');
        space.className = 'game-entity-placeholder';
        space.setAttribute('aria-hidden', 'true');
        row.appendChild(space);
      }
      row.appendChild(quickNewBtn);
      group.appendChild(row);

      if (isExpanded && matches.length > 0) {
        const subList = document.createElement('div');
        subList.className = 'game-match-sublist';
        const sortedMatches = matches.slice().sort((a, b) => {
          const aLive = a && a.phase !== 'finished' ? 1 : 0;
          const bLive = b && b.phase !== 'finished' ? 1 : 0;
          return bLive - aLive;
        });
        for (const m of sortedMatches.slice(0, 10)) {
          const isMatchActive = Boolean(
            grState.active
            && grState.view === 'match'
            && grState.activeGame
            && grState.activeGame.gameId === m.gameId,
          );
          const subRow = document.createElement('div');
          subRow.className = `game-match-subrow${isMatchActive ? ' active' : ''}`;

          const mBtn = document.createElement('button');
          mBtn.type = 'button';
          mBtn.className = 'game-match-subitem';
          if (isMatchActive) mBtn.setAttribute('aria-current', 'true');
          const mTitle = document.createElement('span');
          mTitle.className = 'game-match-subitem-title';
          mTitle.textContent = `${m.title || nav('match')} · ${nav(m.gameType === 'sandbox_rpg' ? 'director' : m.playMode === 'play' ? 'play' : 'watch')}`;
          const mMeta = document.createElement('span');
          mMeta.className = 'game-match-subitem-meta';
          mMeta.textContent = m.phase === 'finished'
            ? nav(m.gameType === 'werewolf' ? (m.winner === 'wolf' ? 'wolvesWin' : 'villagersWin')
              : m.gameType === 'sandbox_rpg' ? 'finished' : m.winner === 'undercover' ? 'spyWin' : 'civiliansWin')
            : nav('round', m.round);
          mBtn.appendChild(mTitle);
          mBtn.appendChild(mMeta);
          mBtn.addEventListener('click', () => {
            grState.activeGameType = gType;
            grState.activeGame = null;
            openGameMatch(m.gameId);
            toggleSidebar(false);
          });

          const delBtn = document.createElement('button');
          delBtn.type = 'button';
          delBtn.className = 'game-match-del-btn';
          delBtn.title = nav('deleteMatch');
          delBtn.setAttribute('aria-label', delBtn.title);
          const delSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
          delSvg.setAttribute('viewBox', '0 0 24 24');
          delSvg.setAttribute('width', '13');
          delSvg.setAttribute('height', '13');
          delSvg.setAttribute('fill', 'none');
          delSvg.setAttribute('stroke', 'currentColor');
          delSvg.setAttribute('stroke-width', '2');
          delSvg.setAttribute('stroke-linecap', 'round');
          delSvg.setAttribute('stroke-linejoin', 'round');
          delSvg.setAttribute('aria-hidden', 'true');
          const dL1 = document.createElementNS('http://www.w3.org/2000/svg', 'line');
          dL1.setAttribute('x1', '18');
          dL1.setAttribute('y1', '6');
          dL1.setAttribute('x2', '6');
          dL1.setAttribute('y2', '18');
          const dL2 = document.createElementNS('http://www.w3.org/2000/svg', 'line');
          dL2.setAttribute('x1', '6');
          dL2.setAttribute('y1', '6');
          dL2.setAttribute('x2', '18');
          dL2.setAttribute('y2', '18');
          delSvg.appendChild(dL1);
          delSvg.appendChild(dL2);
          delBtn.appendChild(delSvg);
          delBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            e.preventDefault();
            delBtn.disabled = true;
            deleteGameMatch(m.gameId);
          });

          subRow.appendChild(mBtn);
          subRow.appendChild(delBtn);
          subList.appendChild(subRow);
        }
        group.appendChild(subList);
      }
      gameEntityList.appendChild(group);
    }
    if (!state.gameRoomsCollapsed) gameNavSec.appendChild(gameEntityList);

    const roomSessions = state.sessions
      .filter((s) => s.kind === 'room')
      .slice()
      .sort((a, b) => roomEpochMs(b) - roomEpochMs(a));
    const getRoomBusyCount = (room) => {
      if (!room || !room.sessionId) return 0;
      const liveCount = countLiveRoomStreams(room.sessionId);
      if (liveCount > 0) return liveCount;
      const serverCount = Number(room.activeTurnCount || 0);
      if (serverCount > 0) return serverCount;
      return room.busy ? 1 : 0;
    };
    const { section: roomSec, header: roomHead, disclosure: roomTitleWrap } = createSidebarSection({
      key: 'rooms', className: 'room-section', icon: createSidebarSectionIcon('users'),
      collapsed: state.roomsCollapsed, count: roomSessions.length,
      setCollapsed: (value) => { state.roomsCollapsed = value; },
    });
    const roomStatuses = roomSessions.map((room) => {
      const isActive = isRoomActive && room.sessionId === state.activeSessionId;
      const busyCount = getRoomBusyCount(room);
      const leadHostId = room.leadHostId || '';
      const leadHostInfo = leadHostId ? getHostInfo(leadHostId) : null;
      const leadOffline = Boolean(leadHostId && !(leadHostInfo && leadHostInfo.online));
      return {
        room,
        isActive,
        busyCount,
        leadHostId,
        leadHostInfo,
        leadOffline,
        status: resolveUnifiedSessionStatus({
          sessionId: room.sessionId,
          updatedAt: room.updatedAt || room.createdAt,
          isActive,
          isBusy: busyCount > 0,
          busyCount,
          leadOffline,
          leadOfflineLabel: nav('leadOfflineName', leadHostInfo?.displayName || leadHostId),
        }),
      };
    });
    if (state.roomsCollapsed) {
      const highestRoomStatus = pickHighestSessionStatus(roomStatuses.map((r) => r.status));
      if (highestRoomStatus.state !== 'idle') {
        const indicator = createSessionStatusIndicator(highestRoomStatus, { compact: true });
        indicator.classList.add('sidebar-collapsed-status');
        roomTitleWrap.appendChild(indicator);
      }
    }
    const roomCreateBtn = document.createElement('button');
    roomCreateBtn.type = 'button';
    roomCreateBtn.className = 'room-create-btn';
    roomCreateBtn.title = nav('newRoom');
    roomCreateBtn.setAttribute('aria-label', roomCreateBtn.title);
    roomCreateBtn.textContent = '+';
    roomCreateBtn.addEventListener('click', () => openRoomModal(null));
    roomHead.appendChild(roomCreateBtn);
    const roomList = document.createElement('div');
    roomList.className = 'room-list';
    if (roomSessions.length === 0) {
      const emptyRoom = document.createElement('div');
      emptyRoom.className = 'tree-empty';
      emptyRoom.textContent = nav('emptyRooms');
      roomList.appendChild(emptyRoom);
    } else {
      for (const entry of roomStatuses) {
        const { room, isActive, leadHostId, leadHostInfo, leadOffline, status } = entry;
        const row = document.createElement('button');
        row.type = 'button';
        row.className = `tree-session-row state-${status.state}${isActive ? ' active' : ''}`;
        if (isActive) row.setAttribute('aria-current', 'true');
        const iconSpan = document.createElement('span');
        iconSpan.className = `tree-session-icon state-${status.state}${status.state === 'active' ? ' busy' : ''}`;
        const svgNs = 'http://www.w3.org/2000/svg';
        const svg = document.createElementNS(svgNs, 'svg');
        svg.setAttribute('width', '13'); svg.setAttribute('height', '13');
        svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('fill', 'none');
        svg.setAttribute('stroke', 'currentColor'); svg.setAttribute('stroke-width', '2');
        svg.setAttribute('stroke-linecap', 'round'); svg.setAttribute('stroke-linejoin', 'round');
        svg.setAttribute('aria-hidden', 'true');
        const p1 = document.createElementNS(svgNs, 'path'); p1.setAttribute('d', 'M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2');
        const c1 = document.createElementNS(svgNs, 'circle'); c1.setAttribute('cx', '9'); c1.setAttribute('cy', '7'); c1.setAttribute('r', '4');
        const p2 = document.createElementNS(svgNs, 'path'); p2.setAttribute('d', 'M23 21v-2a4 4 0 0 0-3-3.87');
        svg.appendChild(p1); svg.appendChild(c1); svg.appendChild(p2);
        iconSpan.appendChild(svg);
        const t = document.createElement('span');
        t.className = 'tree-session-title';
        t.textContent = room.title || nav('rooms');
        const participants = Array.isArray(room.participants) ? room.participants : [];
        const onlineCount = participants.filter((hid) => Boolean(getHostInfo(hid)?.online)).length;
        const relTime = formatRelativeTime(room.updatedAt || room.createdAt);
        const leadNote = leadOffline ? nav('leadOfflineName', leadHostInfo?.displayName || leadHostId) : '';
        row.title = [t.textContent, status.label, nav('participantsOnline', onlineCount, participants.length),
          leadNote !== status.label && leadNote, relTime].filter(Boolean).join(' · ');

        row.appendChild(iconSpan);
        row.appendChild(t);
        row.appendChild(createSidebarSessionMeta(status, relTime));
        row.addEventListener('click', () => { selectSession(room.sessionId); toggleSidebar(false); });
        const editBtn = document.createElement('button');
        editBtn.type = 'button';
        editBtn.className = 'room-edit-btn';
        editBtn.title = nav('rename', t.textContent);
        editBtn.setAttribute('aria-label', editBtn.title);
        const editSvg = document.createElementNS(svgNs, 'svg');
        editSvg.setAttribute('width', '12'); editSvg.setAttribute('height', '12');
        editSvg.setAttribute('viewBox', '0 0 24 24'); editSvg.setAttribute('fill', 'none');
        editSvg.setAttribute('stroke', 'currentColor'); editSvg.setAttribute('stroke-width', '2');
        editSvg.setAttribute('stroke-linecap', 'round'); editSvg.setAttribute('stroke-linejoin', 'round');
        editSvg.setAttribute('aria-hidden', 'true');
        const ep1 = document.createElementNS(svgNs, 'path'); ep1.setAttribute('d', 'M12 20h9');
        const ep2 = document.createElementNS(svgNs, 'path'); ep2.setAttribute('d', 'M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z');
        editSvg.appendChild(ep1); editSvg.appendChild(ep2);
        editBtn.appendChild(editSvg);
        editBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          openRoomModal(room, { focusTitle: true });
        });
        const wrap = document.createElement('div');
        wrap.className = `tree-session-item state-${status.state}`;
        wrap.appendChild(row);
        wrap.appendChild(createSidebarSessionActions(
          editBtn,
          createSessionDeleteButton(room.sessionId, t.textContent),
        ));
        roomList.appendChild(wrap);
      }
    }
    if (!state.roomsCollapsed) {
      roomSec.appendChild(roomList);
    }

    const groupedHosts = hosts.filter((h) => h.online || Boolean(normalizeMachineKey(h.machine)));
    const unlinkedOfflineHosts = hosts.filter((h) => !h.online && !normalizeMachineKey(h.machine));
    const foldableWorkspaceKeys = [];
    const foldableAgentIds = hosts.map((h) => h.hostId);
    const hasFoldableRooms = roomSessions.length > 0;
    const hasFoldableGameRooms = !embedMode && gameCatalog.length > 0;
    let anyWorkspaceExpanded = (hasFoldableRooms && !state.roomsCollapsed)
      || (hasFoldableGameRooms && !state.gameRoomsCollapsed);

    const createDragHandleIcon = (titleText) => {
      const handle = document.createElement('span');
      handle.className = 'sidebar-drag-handle';
      handle.title = titleText || nav('drag');
      handle.setAttribute('aria-hidden', 'true');
      const svgNs = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(svgNs, 'svg');
      svg.setAttribute('width', '12');
      svg.setAttribute('height', '12');
      svg.setAttribute('viewBox', '0 0 16 16');
      svg.setAttribute('fill', 'currentColor');
      for (const [cx, cy] of [[5, 3.5], [11, 3.5], [5, 8], [11, 8], [5, 12.5], [11, 12.5]]) {
        const dot = document.createElementNS(svgNs, 'circle');
        dot.setAttribute('cx', String(cx));
        dot.setAttribute('cy', String(cy));
        dot.setAttribute('r', '1.35');
        svg.appendChild(dot);
      }
      handle.appendChild(svg);
      return handle;
    };

    const bindSidebarReorder = ({ itemEl, dragEl, handleEl, kind, key, scope, onCommit }) => {
      itemEl.dataset.dragKind = kind;
      itemEl.dataset.dragKey = key;
      itemEl.dataset.dragScope = scope;
      dragEl.draggable = true;
      dragEl.classList.add('is-reorderable');

      let suppressClickUntil = 0;

      dragEl.addEventListener('click', (e) => {
        if (Date.now() < suppressClickUntil) {
          e.preventDefault();
          e.stopPropagation();
        }
      }, true);

      dragEl.addEventListener('dragstart', (e) => {
        state.activeSidebarDrag = { kind, key, scope, onCommit, targetKey: '', position: 'before' };
        itemEl.classList.add('is-dragging');
        if (e.dataTransfer) {
          e.dataTransfer.effectAllowed = 'move';
          try { e.dataTransfer.setData('text/plain', key); } catch {}
        }
      });

      dragEl.addEventListener('dragend', () => {
        finalizeSidebarDrag(false);
      });

      if (handleEl) {
        handleEl.addEventListener('click', (e) => {
          e.stopPropagation();
        });
      }

      // Touch / pen drag support: immediate in reorder-mode or on grip handle,
      // otherwise 350ms long-press on the row (cancels on >8px move to preserve scrolling).
      dragEl.addEventListener('pointerdown', (e) => {
        if (e.pointerType === 'mouse' || e.button > 0) return;
        const fromHandle = Boolean(handleEl && (e.target === handleEl || handleEl.contains(e.target)));
        const immediate = fromHandle || state.sidebarReorderMode;
        if (!immediate && e.target instanceof Element && e.target.closest('.sidebar-more-btn, .tree-action-btn, .agent-update-pill')) {
          return;
        }

        const pointerId = e.pointerId;
        const startX = e.clientX;
        const startY = e.clientY;
        let dragStarted = false;
        let longPressTimer = null;

        const blockTouchScroll = (ev) => {
          if (dragStarted) ev.preventDefault();
        };

        const beginTouchDrag = () => {
          if (dragStarted) return;
          dragStarted = true;
          if (longPressTimer) {
            clearTimeout(longPressTimer);
            longPressTimer = null;
          }
          try { dragEl.setPointerCapture(pointerId); } catch {}
          if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
            try { navigator.vibrate(15); } catch {}
          }
          state.activeSidebarDrag = { kind, key, scope, onCommit, targetKey: '', position: 'before' };
          itemEl.classList.add('is-dragging');
          window.addEventListener('touchmove', blockTouchScroll, { passive: false });
        };

        const cleanup = (commitReorder) => {
          if (longPressTimer) {
            clearTimeout(longPressTimer);
            longPressTimer = null;
          }
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', onUp);
          window.removeEventListener('pointercancel', onCancel);
          window.removeEventListener('touchmove', blockTouchScroll);
          if (dragStarted) {
            suppressClickUntil = Date.now() + 400;
            finalizeSidebarDrag(commitReorder);
          }
        };

        const onMove = (ev) => {
          if (ev.pointerId !== pointerId) return;
          if (!dragStarted) {
            const dx = ev.clientX - startX;
            const dy = ev.clientY - startY;
            if (Math.hypot(dx, dy) > 8) {
              cleanup(false);
            }
            return;
          }
          ev.preventDefault();
          const drag = state.activeSidebarDrag;
          if (!drag) return;
          const resolved = resolveSidebarDropTarget(drag, ev.clientY);
          applySidebarDropIndicator(resolved);
          drag.targetKey = resolved ? resolved.targetKey : '';
          drag.position = resolved ? resolved.position : 'before';
        };

        const onUp = (ev) => {
          if (ev.pointerId !== pointerId) return;
          cleanup(true);
        };
        const onCancel = (ev) => {
          if (ev.pointerId !== pointerId) return;
          cleanup(false);
        };

        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
        window.addEventListener('pointercancel', onCancel);

        if (immediate) {
          e.preventDefault();
          e.stopPropagation();
          beginTouchDrag();
        } else {
          longPressTimer = setTimeout(beginTouchDrag, 350);
        }
      });
    };

    const createOfflineAgentGroup = (host, reorderCtx = null) => {
      const group = document.createElement('div');
      group.className = 'agent-group';

      const row = document.createElement('div');
      row.className = 'agent-header offline';
      const machineSuffix = host.machine && !sameHostLabel(host.machine, host.hostId) ? nav('machine', host.machine) : '';
      row.title = [hostTooltip(host), machineSuffix, nav('offline')].filter(Boolean).join(' · ');

      const inner = document.createElement('div');
      inner.className = 'agent-toggle offline-toggle';
      const avatar = document.createElement('span');
      avatar.className = 'agent-avatar';
      avatar.appendChild(createAgentHostIconSvg(host.adapterType));
      const dot = document.createElement('span');
      dot.className = 'agent-status-badge offline';
      dot.setAttribute('aria-hidden', 'true');
      avatar.appendChild(dot);
      const nameEl = document.createElement('span');
      nameEl.className = 'agent-name';
      nameEl.textContent = host.displayName || host.hostId;
      nameEl.title = row.title;
      const meta = document.createElement('span');
      meta.className = 'agent-meta';
      meta.appendChild(nameEl);
      const badge = document.createElement('span');
      badge.className = 'agent-offline-badge';
      badge.textContent = nav('offline');
      let dragHandle = null;
      if (reorderCtx && reorderCtx.enabled) {
        dragHandle = createDragHandleIcon(nav('dragAgent'));
        row.appendChild(dragHandle);
      }
      inner.appendChild(avatar);
      inner.appendChild(meta);
      inner.appendChild(badge);

      row.appendChild(inner);
      if ((reorderCtx && reorderCtx.enabled) || host.updateAvailable) {
        const moreBtn = createSidebarMoreButton({
          label: nav('moreActions', host.displayName || host.hostId),
          hasUpdate: Boolean(host.updateAvailable),
          onOpen: (btn) => {
            const menuItems = [];
            if (host.updateAvailable) {
              menuItems.push({
                label: nav('viewUpdates'),
                meta: host.recommendedVersion ? `v${host.recommendedVersion}` : nav('update'),
                accent: true,
                onSelect: () => {
                  const dismissKey = `${host.hostId}:${host.recommendedVersion || 'latest'}`;
                  state.dismissedHostUpdates.delete(dismissKey);
                  renderHostUpdateBanner(host);
                  toggleSidebar(false);
                },
              });
            }
            if (reorderCtx && reorderCtx.enabled && Array.isArray(reorderCtx.visibleIds)) {
              const idx = reorderCtx.visibleIds.indexOf(host.hostId);
              if (menuItems.length > 0) menuItems.push({ divider: true });
              menuItems.push({
                label: nav('up'),
                disabled: idx <= 0,
                onSelect: () => {
                  if (idx > 0) reorderCtx.onCommit(host.hostId, reorderCtx.visibleIds[idx - 1], 'before');
                },
              });
              menuItems.push({
                label: nav('down'),
                disabled: idx < 0 || idx >= reorderCtx.visibleIds.length - 1,
                onSelect: () => {
                  if (idx >= 0 && idx < reorderCtx.visibleIds.length - 1) {
                    reorderCtx.onCommit(host.hostId, reorderCtx.visibleIds[idx + 1], 'after');
                  }
                },
              });
            }
            openSidebarActionMenu(row, btn, menuItems);
          },
        });
        row.appendChild(moreBtn);
      }
      group.appendChild(row);
      if (reorderCtx && reorderCtx.enabled) {
        bindSidebarReorder({
          itemEl: group,
          dragEl: row,
          handleEl: dragHandle,
          kind: 'agent',
          key: host.hostId,
          scope: reorderCtx.scope,
          onCommit: reorderCtx.onCommit,
        });
      }
      return group;
    };

    // Group agents by host machine (os.hostname) — including offline agents with a known machine
    // so co-located online peers on the same machine remain visibly paired for recovery.
    const machineGroups = [];
    const machineGroupMap = new Map();
    for (const host of groupedHosts) {
      const mKey = normalizeMachineKey(host.machine);
      const mLabel = String(host.machine || '').trim() || nav('unknownMachine');
      if (!machineGroupMap.has(mKey)) {
        const entry = { key: mKey, label: mLabel, hosts: [] };
        machineGroupMap.set(mKey, entry);
        machineGroups.push(entry);
      }
      machineGroupMap.get(mKey).hosts.push(host);
    }
    for (const g of machineGroups) {
      g.hosts = sortByCustomOrder(
        g.hosts,
        (h) => h.hostId,
        state.agentOrder,
        (a, b) => Number(Boolean(b.online)) - Number(Boolean(a.online)),
      );
    }
    const orderedMachineGroups = sortByCustomOrder(
      machineGroups,
      (g) => g.key,
      state.machineOrder,
      (a, b) => {
        const aOnline = a.hosts.some((h) => h.online) ? 1 : 0;
        const bOnline = b.hosts.some((h) => h.online) ? 1 : 0;
        return bOnline - aOnline;
      },
    );
    const showMachineHeaders = groupedHosts.some((h) => Boolean(normalizeMachineKey(h.machine)))
      && (orderedMachineGroups.length > 1 || orderedMachineGroups.some((g) => g.hosts.length > 1));
    const foldableMachineKeys = [];
    const visibleMachineKeys = orderedMachineGroups.map((g) => g.key);

    const { section: machinesSec } = createSidebarSection({
      key: 'machines', className: 'machines-section', icon: createSidebarSectionIcon('server'),
      collapsed: state.machinesSectionCollapsed, count: showMachineHeaders ? orderedMachineGroups.length : groupedHosts.length,
      setCollapsed: (value) => { state.machinesSectionCollapsed = value; },
    });

    const machinesList = document.createElement('div');
    machinesList.className = 'machine-list';
    // A native session can be mirrored in multiple workspaces. Mark only one visible destination.
    let machineDestinationMarked = false;
    const markMachineDestination = (row, isActive) => {
      if (!isActive || favoriteSelected || machineDestinationMarked) return;
      machineDestinationMarked = true;
      row.classList.add('active');
      row.setAttribute('aria-current', 'true');
    };

    for (const mGroup of orderedMachineGroups) {
      if (showMachineHeaders) {
        foldableMachineKeys.push(mGroup.key);
      }
      if (state.machinesSectionCollapsed) continue;
      const isMachineCollapsed = showMachineHeaders && state.collapsedMachines.has(mGroup.key);
      const container = showMachineHeaders ? document.createElement('div') : machinesList;
      if (showMachineHeaders) {
        const onlineInGroup = mGroup.hosts.filter((h) => h.online).length;
        const updatableHosts = mGroup.hosts.filter((h) => h && h.updateAvailable);
        container.className = `machine-group${isMachineCollapsed ? ' collapsed' : ''}`;
        const mh = document.createElement('div');
        mh.className = 'machine-group-header';

        let machineDragHandle = null;
        if (orderedMachineGroups.length > 1) {
          machineDragHandle = createDragHandleIcon(nav('dragMachine'));
          mh.appendChild(machineDragHandle);
        }

        const mToggle = document.createElement('button');
        mToggle.type = 'button';
        mToggle.className = 'machine-toggle';
        const statusSummary = nav('hostOnline', onlineInGroup, mGroup.hosts.length);
        const updSummary = updatableHosts.length > 0 ? nav('updates', updatableHosts.length) : '';
        mToggle.title = [nav(isMachineCollapsed ? 'expand' : 'collapse', mGroup.label), statusSummary, updSummary].filter(Boolean).join(' · ');
        mToggle.setAttribute('aria-expanded', String(!isMachineCollapsed));

        const mChev = createActionSvg('chevron-right');
        mChev.classList.add('machine-chevron');
        mChev.setAttribute('aria-hidden', 'true');

        const mIcon = document.createElement('span');
        mIcon.className = 'machine-icon-wrap';
        mIcon.appendChild(createMachineIconSvg());
        const mStatus = document.createElement('span');
        mStatus.className = `machine-status-dot ${onlineInGroup > 0 ? 'online' : 'offline'}`;
        mStatus.setAttribute('aria-hidden', 'true');
        mIcon.appendChild(mStatus);

        const mName = document.createElement('span');
        mName.className = 'machine-group-name';
        mName.textContent = mGroup.label;

        const mCount = document.createElement('span');
        mCount.className = 'machine-group-count';
        mCount.textContent = `${onlineInGroup}/${mGroup.hosts.length}`;

        mToggle.appendChild(mChev);
        mToggle.appendChild(mIcon);
        mToggle.appendChild(mName);
        mToggle.appendChild(mCount);
        mToggle.dataset.sidebarDisclosure = `machine:${mGroup.key}`;
        mToggle.addEventListener('click', () => {
          if (state.collapsedMachines.has(mGroup.key)) state.collapsedMachines.delete(mGroup.key);
          else state.collapsedMachines.add(mGroup.key);
          saveCollapsedMachines();
          renderSidebarDisclosure(mToggle);
        });
        mh.appendChild(mToggle);

        if (orderedMachineGroups.length > 1 || updatableHosts.length > 0) {
          const machineIdx = visibleMachineKeys.indexOf(mGroup.key);
          const moreBtn = createSidebarMoreButton({
            label: [nav('moreActions', mGroup.label), updSummary].filter(Boolean).join(' · '),
            hasUpdate: updatableHosts.length > 0,
            onOpen: (btn) => {
              const menuItems = [];
              if (updatableHosts.length > 0) {
                const target = updatableHosts.find((h) => h.online) || updatableHosts[0];
                menuItems.push({
                  label: nav(updatableHosts.length > 1 ? 'viewAgentUpdates' : 'viewUpdates', updatableHosts.length),
                  meta: target && target.recommendedVersion ? `v${target.recommendedVersion}` : nav('update'),
                  accent: true,
                  onSelect: () => {
                    if (updatableHosts.length > 1 && state.collapsedMachines.has(mGroup.key)) {
                      state.collapsedMachines.delete(mGroup.key);
                      saveCollapsedMachines();
                      renderSessions();
                    }
                    if (target) {
                      const dismissKey = `${target.hostId}:${target.recommendedVersion || 'latest'}`;
                      state.dismissedHostUpdates.delete(dismissKey);
                      renderHostUpdateBanner(target);
                      toggleSidebar(false);
                    }
                  },
                });
              }
              if (orderedMachineGroups.length > 1) {
                if (menuItems.length > 0) menuItems.push({ divider: true });
                menuItems.push({
                  label: nav('up'),
                  disabled: machineIdx <= 0,
                  onSelect: () => {
                    if (machineIdx <= 0) return;
                    state.machineOrder = computeReorderedList(
                      visibleMachineKeys,
                      state.machineOrder,
                      mGroup.key,
                      visibleMachineKeys[machineIdx - 1],
                      'before',
                    );
                    saveStringOrder(MACHINE_ORDER_STORAGE_KEY, state.machineOrder);
                    renderSessions();
                  },
                });
                menuItems.push({
                  label: nav('down'),
                  disabled: machineIdx < 0 || machineIdx >= visibleMachineKeys.length - 1,
                  onSelect: () => {
                    if (machineIdx < 0 || machineIdx >= visibleMachineKeys.length - 1) return;
                    state.machineOrder = computeReorderedList(
                      visibleMachineKeys,
                      state.machineOrder,
                      mGroup.key,
                      visibleMachineKeys[machineIdx + 1],
                      'after',
                    );
                    saveStringOrder(MACHINE_ORDER_STORAGE_KEY, state.machineOrder);
                    renderSessions();
                  },
                });
              }
              openSidebarActionMenu(mh, btn, menuItems);
            },
          });
          mh.appendChild(moreBtn);
        }

        if (orderedMachineGroups.length > 1) {
          bindSidebarReorder({
            itemEl: container,
            dragEl: mh,
            handleEl: machineDragHandle,
            kind: 'machine',
            key: mGroup.key,
            scope: '__machines__',
            onCommit: (draggedKey, targetKey, pos) => {
              state.machineOrder = computeReorderedList(visibleMachineKeys, state.machineOrder, draggedKey, targetKey, pos);
              saveStringOrder(MACHINE_ORDER_STORAGE_KEY, state.machineOrder);
              renderSessions();
            },
          });
        }
        container.appendChild(mh);
      }

      if (isMachineCollapsed) {
        machinesList.appendChild(container);
        continue;
      }
      if (showMachineHeaders) {
        anyWorkspaceExpanded = true;
      }

      const visibleAgentIdsInGroup = mGroup.hosts.map((h) => h.hostId);
      const agentReorderCtx = {
        enabled: mGroup.hosts.length > 1,
        visibleIds: visibleAgentIdsInGroup,
        scope: mGroup.key,
        onCommit: (draggedId, targetId, pos) => {
          state.agentOrder = computeReorderedList(visibleAgentIdsInGroup, state.agentOrder, draggedId, targetId, pos);
          saveStringOrder(AGENT_ORDER_STORAGE_KEY, state.agentOrder);
          renderSessions();
        },
      };

      const agentsParent = showMachineHeaders ? document.createElement('div') : machinesList;
      if (showMachineHeaders) {
        agentsParent.className = 'machine-children';
      }

      for (const host of mGroup.hosts) {
      if (!host.online) {
        agentsParent.appendChild(createOfflineAgentGroup(host, agentReorderCtx));
        continue;
      }
      const hostSessions = state.sessions.filter((s) => s.kind !== 'room' && s.hostId === host.hostId);
      const locatedBinding = hostSessions.find((session) => session.sessionId === locatedSessionId);
      const webByDshId = new Map();
      const allWebByDshId = new Map();
      for (const s of hostSessions) {
        if (!s.dshSessionId) continue;
        if (!allWebByDshId.has(s.dshSessionId)) allWebByDshId.set(s.dshSessionId, []);
        allWebByDshId.get(s.dshSessionId).push(s);
        const prev = webByDshId.get(s.dshSessionId);
        const preferredBinding = locatedBinding?.dshSessionId === s.dshSessionId
          ? locatedBinding.sessionId : state.activeSessionId;
        if (
          !prev
          || s.sessionId === preferredBinding
          || (prev.sessionId !== preferredBinding && String(s.updatedAt || '') > String(prev.updatedAt || ''))
        ) {
          webByDshId.set(s.dshSessionId, s);
        }
      }

      const group = document.createElement('div');
      group.className = 'agent-group';

      const isAgentCollapsed = state.collapsedAgents.has(host.hostId);
      if (!isAgentCollapsed) anyWorkspaceExpanded = true;
      const header = document.createElement('div');
      header.className = 'agent-header';

      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = 'agent-toggle';
      toggleBtn.setAttribute('aria-expanded', String(!isAgentCollapsed));

      let agentDragHandle = null;
      if (agentReorderCtx.enabled) {
        agentDragHandle = createDragHandleIcon(nav('dragAgent'));
        header.appendChild(agentDragHandle);
      }

      const avatar = document.createElement('span');
      avatar.className = 'agent-avatar';
      avatar.appendChild(createAgentHostIconSvg(host.adapterType));
      const badge = document.createElement('span');
      badge.className = `agent-status-badge ${host.online ? 'online' : 'offline'}`;
      const identity = hostTooltip(host);
      badge.title = `${identity} · ${hostActivityLabel(host, nav)}`;
      avatar.appendChild(badge);

      const meta = document.createElement('span');
      meta.className = 'agent-meta';
      const fullHostName = host.displayName || host.hostId;
      const nameSpan = document.createElement('span');
      nameSpan.className = 'agent-name';
      nameSpan.textContent = fullHostName;
      meta.appendChild(nameSpan);
      if (host.online && Number(host.activeTurnsCount) > 0) {
        const activity = document.createElement('span');
        activity.className = 'agent-type-pill';
        activity.textContent = hostActivityLabel(host, nav);
        meta.appendChild(activity);
      }

      const adapterLabel = String(host.adapterType || 'dsh').toUpperCase();
      const machine = host.machine && !sameHostLabel(host.machine, host.hostId) ? ` · ${host.machine}` : '';
      header.title = toggleBtn.title = `${identity} (${adapterLabel}${machine})`;
      nameSpan.title = toggleBtn.title;

      const chev = createActionSvg('chevron-right');
      chev.classList.add('tree-chevron');
      toggleBtn.dataset.sidebarDisclosure = `agent:${host.hostId}`;
      toggleBtn.appendChild(chev);
      toggleBtn.appendChild(avatar);
      toggleBtn.appendChild(meta);
      toggleBtn.addEventListener('click', () => {
        const activeLoc = findActiveSessionLocation();
        const ownsActive = Boolean(activeLoc && activeLoc.hostId === host.hostId);
        if (ownsActive) {
          const wsCurrentlyCollapsed = activeLoc.wsKey
            && Object.prototype.hasOwnProperty.call(state.workspaceExpandPref, activeLoc.wsKey)
            && !state.workspaceExpandPref[activeLoc.wsKey];
          if (state.collapsedAgents.has(host.hostId) || wsCurrentlyCollapsed) {
            revealActiveSession({ flash: true });
            return;
          }
        }
        if (state.collapsedAgents.has(host.hostId)) state.collapsedAgents.delete(host.hostId);
        else state.collapsedAgents.add(host.hostId);
        renderSidebarDisclosure(toggleBtn);
      });

      const addHostBtn = document.createElement('button');
      addHostBtn.type = 'button';
      addHostBtn.className = 'tree-action-btn';
      addHostBtn.title = nav('newChatIn', identity);
      addHostBtn.setAttribute('aria-label', addHostBtn.title);
      addHostBtn.textContent = '+';
      addHostBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        state.selectedHostId = host.hostId;
        createNewSession({ hostId: host.hostId }).catch(() => {});
        toggleSidebar(false);
      });

      header.appendChild(toggleBtn);
      header.appendChild(addHostBtn);
      if (host.updateAvailable || agentReorderCtx.enabled) {
        const moreBtn = createSidebarMoreButton({
          label: [nav('moreActions', fullHostName), host.updateAvailable && nav('update')].filter(Boolean).join(' · '),
          hasUpdate: Boolean(host.updateAvailable),
          onOpen: (btn) => {
            const menuItems = [];
            if (host.updateAvailable) {
              menuItems.push({
                label: nav('viewUpdates'),
                meta: host.recommendedVersion ? `v${host.recommendedVersion}` : nav('update'),
                accent: true,
                onSelect: () => {
                  const dismissKey = `${host.hostId}:${host.recommendedVersion || 'latest'}`;
                  state.dismissedHostUpdates.delete(dismissKey);
                  renderHostUpdateBanner(host);
                  toggleSidebar(false);
                },
              });
            }
            if (agentReorderCtx.enabled) {
              const idx = agentReorderCtx.visibleIds.indexOf(host.hostId);
              if (menuItems.length > 0) menuItems.push({ divider: true });
              menuItems.push({
                label: nav('up'),
                disabled: idx <= 0,
                onSelect: () => {
                  if (idx > 0) agentReorderCtx.onCommit(host.hostId, agentReorderCtx.visibleIds[idx - 1], 'before');
                },
              });
              menuItems.push({
                label: nav('down'),
                disabled: idx < 0 || idx >= agentReorderCtx.visibleIds.length - 1,
                onSelect: () => {
                  if (idx >= 0 && idx < agentReorderCtx.visibleIds.length - 1) {
                    agentReorderCtx.onCommit(host.hostId, agentReorderCtx.visibleIds[idx + 1], 'after');
                  }
                },
              });
            }
            openSidebarActionMenu(header, btn, menuItems);
          },
        });
        header.appendChild(moreBtn);
      }
      if (agentReorderCtx.enabled) {
        bindSidebarReorder({
          itemEl: group,
          dragEl: header,
          handleEl: agentDragHandle,
          kind: 'agent',
          key: host.hostId,
          scope: agentReorderCtx.scope,
          onCommit: agentReorderCtx.onCommit,
        });
      }
      group.appendChild(header);

      const syncedTree = Array.isArray(host.workspaceTree) ? host.workspaceTree : [];
      const matchedWebIds = new Set();
      const preparedWorkspaces = [];
      const isItemActive = (item) => isMachineViewActive && activeSession?.hostId === host.hostId && (
        item.hubSessionId ? item.hubSessionId === state.activeSessionId
          : item.dshSessionId && activeSession.dshSessionId === item.dshSessionId
      );
      const toEpochMs = (iso) => {
        if (!iso) return 0;
        const ms = Date.parse(iso);
        return Number.isFinite(ms) ? ms : 0;
      };

      for (const ws of syncedTree) {
        const wsKey = `${host.hostId}:${ws.workspaceId}`;
        const wsSessions = [];
        const seenDsh = new Set();
        for (const ds of (ws.sessions || [])) {
          seenDsh.add(ds.sessionId);
          const linked = webByDshId.get(ds.sessionId);
          for (const dup of (allWebByDshId.get(ds.sessionId) || [])) {
            matchedWebIds.add(dup.sessionId);
          }
          const linkedTitle = linked && linked.title && (linked.titleCustom || (linked.title !== '新对话' && linked.title !== '未命名'))
            ? linked.title
            : '';
          const linkedTs = (linked && linked.updatedAt) || '';
          const dsTs = ds.updatedAt || '';
          const mergedUpdatedAt = toEpochMs(linkedTs) >= toEpochMs(dsTs) ? (linkedTs || dsTs) : dsTs;
          wsSessions.push({
            kind: 'dsh',
            hubSessionId: linked ? linked.sessionId : null,
            dshSessionId: ds.sessionId,
            title: (linked && linked.titleCustom && linkedTitle)
              ? linkedTitle
              : ((ds.title && ds.title !== '未命名') ? ds.title : (linkedTitle || ds.title || '')),
            updatedAt: mergedUpdatedAt,
            busy: Boolean(ds.busy),
            source: ds.source || '',
          });
        }
        for (const s of hostSessions) {
          if (matchedWebIds.has(s.sessionId)) continue;
          if (s.dshSessionId && s.dshSessionId === locatedBinding?.dshSessionId && s !== locatedBinding) {
            matchedWebIds.add(s.sessionId);
            continue;
          }
          if (s.dshSessionId && seenDsh.has(s.dshSessionId)) {
            matchedWebIds.add(s.sessionId);
            continue;
          }
          if (s.workspaceId && s.workspaceId === ws.workspaceId) {
            matchedWebIds.add(s.sessionId);
            if (s.dshSessionId) {
              seenDsh.add(s.dshSessionId);
              for (const dup of (allWebByDshId.get(s.dshSessionId) || [])) {
                matchedWebIds.add(dup.sessionId);
              }
            }
            wsSessions.push({
              kind: 'web',
              hubSessionId: s.sessionId,
              dshSessionId: s.dshSessionId || '',
              title: s.title || '',
              updatedAt: s.updatedAt || s.createdAt || '',
            });
          }
        }
        wsSessions.sort((a, b) => toEpochMs(b.updatedAt) - toEpochMs(a.updatedAt));
        const hasActive = isMachineViewActive && activeSession?.hostId === host.hostId
          && (wsSessions.some(isItemActive) || activeSession.workspaceId === ws.workspaceId);
        let latestUpdatedAt = 0;
        for (const item of wsSessions) {
          const ts = toEpochMs(item.updatedAt);
          if (ts > latestUpdatedAt) latestUpdatedAt = ts;
        }
        preparedWorkspaces.push({ ws, wsKey, wsSessions, hasActive, latestUpdatedAt });
        if (wsSessions.length > 0) foldableWorkspaceKeys.push(wsKey);
      }

      const looseSessions = hostSessions
        .filter((s) => !matchedWebIds.has(s.sessionId) && !s.isSuperMaster)
        .sort((a, b) => toEpochMs(b.updatedAt || b.createdAt) - toEpochMs(a.updatedAt || a.createdAt));
      const looseWsKey = `${host.hostId}:__web_loose__`;
      const looseHasActive = isMachineViewActive && looseSessions.some((s) => s.sessionId === state.activeSessionId);
      let looseLatestUpdatedAt = 0;
      for (const s of looseSessions) {
        const ts = toEpochMs(s.updatedAt || s.createdAt);
        if (ts > looseLatestUpdatedAt) looseLatestUpdatedAt = ts;
      }
      if (syncedTree.length > 0 && looseSessions.length > 0) {
        foldableWorkspaceKeys.push(looseWsKey);
      }

      const hasActiveInHost = preparedWorkspaces.some((pw) => pw.hasActive) || looseHasActive;
      let defaultRecentWsKey = '';
      let bestUpdatedAt = 0;
      for (const pw of preparedWorkspaces) {
        if (pw.wsSessions.length === 0) continue;
        if (!defaultRecentWsKey || pw.latestUpdatedAt > bestUpdatedAt) {
          defaultRecentWsKey = pw.wsKey;
          bestUpdatedAt = pw.latestUpdatedAt;
        }
      }
      if (syncedTree.length > 0 && looseSessions.length > 0 && (!defaultRecentWsKey || looseLatestUpdatedAt > bestUpdatedAt)) {
        defaultRecentWsKey = looseWsKey;
      }

      const resolveWsExpanded = (wsKey, hasSessions, hasActive) => {
        if (!hasSessions) return false;
        if (Object.prototype.hasOwnProperty.call(state.workspaceExpandPref, wsKey)) {
          return Boolean(state.workspaceExpandPref[wsKey]);
        }
        return hasActive || (!hasActiveInHost && wsKey === defaultRecentWsKey);
      };

      if (!isAgentCollapsed) {
        const children = document.createElement('div');
        children.className = 'agent-children';

        for (const { ws, wsKey, wsSessions, hasActive } of preparedWorkspaces) {
          const isWsExpanded = resolveWsExpanded(wsKey, wsSessions.length > 0, hasActive);
          const isWsCollapsed = !isWsExpanded;
          if (isWsExpanded) anyWorkspaceExpanded = true;
          const wsGroup = document.createElement('div');
          wsGroup.className = 'workspace-group';

          const wsHeader = document.createElement('div');
          wsHeader.className = 'workspace-header';

          const wsToggle = document.createElement('button');
          wsToggle.type = 'button';
          wsToggle.className = 'workspace-toggle';
          if (wsSessions.length) wsToggle.setAttribute('aria-expanded', String(!isWsCollapsed));
          else wsToggle.disabled = true;
          const wsChev = wsSessions.length ? createActionSvg('chevron-right') : document.createElement('span');
          wsChev.classList.add('tree-chevron');
          if (!wsSessions.length) wsChev.classList.add('tree-chevron-placeholder');
          wsChev.setAttribute('aria-hidden', 'true');
          wsToggle.dataset.sidebarDisclosure = `workspace:${wsKey}`;
          wsToggle.appendChild(wsChev);
          const isUngrouped = ws.workspaceId === '__ungrouped__';
          const wsIcon = createWorkspaceIconSvg({
            isOpen: !isWsCollapsed,
            isUngrouped,
          });
          const fullWsTitle = isUngrouped ? nav('ungrouped') : ws.title || nav('workspace');
          const wsTitle = document.createElement('span');
          wsTitle.className = 'workspace-title';
          wsTitle.textContent = fullWsTitle;
          wsTitle.title = ws.path ? `${fullWsTitle}\n${ws.path}` : fullWsTitle;
          wsToggle.title = ws.path ? `${fullWsTitle}\n${ws.path}` : fullWsTitle;
          const wsCount = document.createElement('span');
          wsCount.className = 'workspace-count';
          wsCount.textContent = wsSessions.length > 0 ? String(wsSessions.length) : '';
          const wsItemStatuses = wsSessions.map((item) => {
            return resolveUnifiedSessionStatus({
              sessionId: item.hubSessionId || '',
              dshSessionId: item.dshSessionId || '',
              updatedAt: item.updatedAt,
              isActive: isItemActive(item),
              isBusy: Boolean(item.busy),
            });
          });
          const wsHighestStatus = pickHighestSessionStatus(wsItemStatuses);
          wsToggle.appendChild(wsIcon);
          wsToggle.appendChild(wsTitle);
          if (wsHighestStatus.state !== 'idle' && (isWsCollapsed || wsHighestStatus.state === 'attention')) {
            wsToggle.appendChild(createSessionStatusIndicator(wsHighestStatus, { compact: true }));
          }
          wsToggle.appendChild(wsCount);
          wsToggle.addEventListener('click', () => {
            if (wsSessions.length === 0) return;
            setWorkspaceExpanded(wsKey, isWsCollapsed);
            renderSidebarDisclosure(wsToggle);
          });

          const addWsBtn = document.createElement('button');
          addWsBtn.type = 'button';
          addWsBtn.className = 'tree-action-btn';
          addWsBtn.title = nav('newChatIn', fullWsTitle);
          addWsBtn.setAttribute('aria-label', addWsBtn.title);
          addWsBtn.textContent = '+';
          addWsBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            state.selectedHostId = host.hostId;
            setWorkspaceExpanded(wsKey, true);
            createNewSession({
              hostId: host.hostId,
              workspaceId: ws.workspaceId,
              workspaceTitle: ws.title,
              workspacePath: ws.path || '',
            }).catch(() => {});
            toggleSidebar(false);
          });

          wsHeader.appendChild(wsToggle);
          wsHeader.appendChild(addWsBtn);
          wsGroup.appendChild(wsHeader);

          if (!isWsCollapsed && wsSessions.length > 0) {
            const listEl = document.createElement('div');
            listEl.className = 'workspace-sessions';
            const { visibleItems, hiddenCount, canToggleMore, isListExpanded } = sliceVisibleWorkspaceSessions(
              wsKey,
              wsSessions,
              isItemActive,
            );
            for (const item of visibleItems) {
              const isActive = isItemActive(item);
              const itemStatus = resolveUnifiedSessionStatus({
                sessionId: item.hubSessionId || '',
                dshSessionId: item.dshSessionId || '',
                updatedAt: item.updatedAt,
                isActive,
                isBusy: Boolean(item.busy),
              });
              const row = document.createElement('button');
              row.type = 'button';
              row.className = `tree-session-row state-${itemStatus.state}`;
              markMachineDestination(row, isActive);
              const rowTitle = item.title || nav(item.kind === 'web' ? 'newChat' : 'untitled');
              row.title = `${rowTitle} · ${itemStatus.label}`;
              const t = document.createElement('span');
              t.className = 'tree-session-title';
              const iconSpan = document.createElement('span');
              iconSpan.className = `tree-session-icon state-${itemStatus.state}${itemStatus.state === 'active' ? ' busy' : ''}`;
              const svgNs = 'http://www.w3.org/2000/svg';
              const svg = document.createElementNS(svgNs, 'svg');
              svg.setAttribute('width', '13');
              svg.setAttribute('height', '13');
              svg.setAttribute('viewBox', '0 0 24 24');
              svg.setAttribute('fill', 'none');
              svg.setAttribute('stroke', 'currentColor');
              svg.setAttribute('stroke-width', '2');
              svg.setAttribute('stroke-linecap', 'round');
              svg.setAttribute('stroke-linejoin', 'round');
              svg.setAttribute('aria-hidden', 'true');
              if (host.adapterType === 'copilot-cli' && item.kind === 'dsh') {
                if (item.busy) {
                  const c = document.createElementNS(svgNs, 'circle');
                  c.setAttribute('cx', '12');
                  c.setAttribute('cy', '12');
                  c.setAttribute('r', '5');
                  c.setAttribute('fill', 'currentColor');
                  svg.appendChild(c);
                } else {
                  const r = document.createElementNS(svgNs, 'rect');
                  r.setAttribute('x', '2');
                  r.setAttribute('y', '3');
                  r.setAttribute('width', '20');
                  r.setAttribute('height', '14');
                  r.setAttribute('rx', '2');
                  const l1 = document.createElementNS(svgNs, 'line');
                  l1.setAttribute('x1', '8'); l1.setAttribute('y1', '21'); l1.setAttribute('x2', '16'); l1.setAttribute('y2', '21');
                  const l2 = document.createElementNS(svgNs, 'line');
                  l2.setAttribute('x1', '12'); l2.setAttribute('y1', '17'); l2.setAttribute('x2', '12'); l2.setAttribute('y2', '21');
                  svg.appendChild(r); svg.appendChild(l1); svg.appendChild(l2);
                }
              } else {
                const p = document.createElementNS(svgNs, 'path');
                p.setAttribute('d', 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z');
                svg.appendChild(p);
              }
              iconSpan.appendChild(svg);
              row.appendChild(iconSpan);
              t.textContent = rowTitle;
              row.appendChild(t);
              row.appendChild(createSidebarSessionMeta(itemStatus, formatRelativeTime(item.updatedAt)));
              row.addEventListener('click', () => {
                state.selectedHostId = host.hostId;
                markSessionRead(item.hubSessionId || '', { dshSessionId: item.dshSessionId || '', updatedAt: item.updatedAt });
                if (item.hubSessionId) {
                  selectSession(item.hubSessionId);
                } else {
                  openWorkspaceSession({
                    hostId: host.hostId,
                    workspaceId: ws.workspaceId,
                    workspaceTitle: ws.title,
                    workspacePath: ws.path || '',
                    dshSessionId: item.dshSessionId,
                    title: item.title,
                  }).catch(() => {});
                }
                toggleSidebar(false);
              });
              const actions = item.hubSessionId ? [createSessionRenameButton(item.hubSessionId, item.title)] : [];
              if (item.kind === 'web' && item.hubSessionId) actions.push(createSessionDeleteButton(item.hubSessionId, item.title));
              listEl.appendChild(createMachineSessionItem(row, itemStatus,
                host.hostId, item.dshSessionId, item.hubSessionId, rowTitle, ...actions));
            }
            if (canToggleMore) {
              listEl.appendChild(createWorkspaceMoreButton(wsKey, hiddenCount, isListExpanded));
            }
            wsGroup.appendChild(listEl);
          }

          children.appendChild(wsGroup);
        }

        // Remaining web-only sessions for this host
        if (looseSessions.length > 0 || syncedTree.length === 0) {
          const webGroup = document.createElement('div');
          webGroup.className = 'workspace-group';
          const isLooseFoldable = syncedTree.length > 0 && looseSessions.length > 0;
          const isLooseExpanded = isLooseFoldable
            ? resolveWsExpanded(looseWsKey, true, looseHasActive)
            : true;
          if (isLooseFoldable && isLooseExpanded) anyWorkspaceExpanded = true;

          if (syncedTree.length > 0) {
            const wsHeader = document.createElement('div');
            wsHeader.className = 'workspace-header';
            const wsToggle = document.createElement('button');
            wsToggle.type = 'button';
            wsToggle.className = 'workspace-toggle';
            wsToggle.setAttribute('aria-expanded', String(isLooseExpanded));
            const wsChev = createActionSvg('chevron-right');
            wsChev.classList.add('tree-chevron');
            wsToggle.dataset.sidebarDisclosure = `workspace:${looseWsKey}`;
            wsToggle.appendChild(wsChev);
            wsToggle.appendChild(createWorkspaceIconSvg({
              isOpen: isLooseExpanded,
              isUngrouped: true,
            }));
            const wsTitle = document.createElement('span');
            wsTitle.className = 'workspace-title';
            wsTitle.textContent = nav('webChats');
            wsTitle.title = wsTitle.textContent;
            const wsCount = document.createElement('span');
            wsCount.className = 'workspace-count';
            wsCount.textContent = looseSessions.length > 0 ? String(looseSessions.length) : '';
            const looseHighestStatus = pickHighestSessionStatus(looseSessions.map((s) => resolveUnifiedSessionStatus({
              sessionId: s.sessionId,
              dshSessionId: s.dshSessionId || '',
              updatedAt: s.updatedAt,
              isActive: isMachineViewActive && s.sessionId === state.activeSessionId,
              isBusy: Boolean(s.busy),
            })));
            wsToggle.appendChild(wsTitle);
            if (looseHighestStatus.state !== 'idle' && (!isLooseExpanded || looseHighestStatus.state === 'attention')) {
              wsToggle.appendChild(createSessionStatusIndicator(looseHighestStatus, { compact: true }));
            }
            wsToggle.appendChild(wsCount);
            wsToggle.addEventListener('click', () => {
              setWorkspaceExpanded(looseWsKey, !isLooseExpanded);
              renderSidebarDisclosure(wsToggle);
            });
            wsHeader.appendChild(wsToggle);
            webGroup.appendChild(wsHeader);
          }
          if (isLooseExpanded) {
            const listEl = document.createElement('div');
            listEl.className = 'workspace-sessions';
            if (looseSessions.length === 0) {
              const empty = document.createElement('div');
              empty.className = 'tree-empty';
              empty.textContent = nav(host.online ? 'noChats' : 'syncOffline');
              listEl.appendChild(empty);
            } else {
              const { visibleItems, hiddenCount, canToggleMore, isListExpanded } = sliceVisibleWorkspaceSessions(
                looseWsKey,
                looseSessions,
                (s) => isMachineViewActive && s.sessionId === state.activeSessionId,
              );
              for (const s of visibleItems) {
                const isActive = isMachineViewActive && s.sessionId === state.activeSessionId;
                const sStatus = resolveUnifiedSessionStatus({
                  sessionId: s.sessionId,
                  dshSessionId: s.dshSessionId || '',
                  updatedAt: s.updatedAt,
                  isActive,
                  isBusy: Boolean(s.busy),
                });
                const row = document.createElement('button');
                row.type = 'button';
                row.className = `tree-session-row state-${sStatus.state}`;
                markMachineDestination(row, isActive);
                const iconSpan = document.createElement('span');
                iconSpan.className = `tree-session-icon state-${sStatus.state}${sStatus.state === 'active' ? ' busy' : ''}`;
                const svgNs = 'http://www.w3.org/2000/svg';
                const svg = document.createElementNS(svgNs, 'svg');
                svg.setAttribute('width', '13');
                svg.setAttribute('height', '13');
                svg.setAttribute('viewBox', '0 0 24 24');
                svg.setAttribute('fill', 'none');
                svg.setAttribute('stroke', 'currentColor');
                svg.setAttribute('stroke-width', '2');
                svg.setAttribute('stroke-linecap', 'round');
                svg.setAttribute('stroke-linejoin', 'round');
                svg.setAttribute('aria-hidden', 'true');
                const p = document.createElementNS(svgNs, 'path');
                p.setAttribute('d', 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z');
                svg.appendChild(p);
                iconSpan.appendChild(svg);
                row.appendChild(iconSpan);
                const t = document.createElement('span');
                t.className = 'tree-session-title';
                const fullLooseTitle = s.title || nav('newChat');
                t.textContent = fullLooseTitle;
                row.title = `${fullLooseTitle} · ${sStatus.label}`;
                row.appendChild(t);
                row.appendChild(createSidebarSessionMeta(sStatus, formatRelativeTime(s.updatedAt)));
                row.addEventListener('click', () => {
                  state.selectedHostId = host.hostId;
                  selectSession(s.sessionId);
                  toggleSidebar(false);
                });
                listEl.appendChild(createMachineSessionItem(row, sStatus,
                  host.hostId, s.dshSessionId, s.sessionId, fullLooseTitle,
                  createSessionRenameButton(s.sessionId, fullLooseTitle), createSessionDeleteButton(s.sessionId, fullLooseTitle)));
              }
              if (canToggleMore) {
                listEl.appendChild(createWorkspaceMoreButton(looseWsKey, hiddenCount, isListExpanded));
              }
            }
            webGroup.appendChild(listEl);
          }
          children.appendChild(webGroup);
        }

        group.appendChild(children);
      }

      agentsParent.appendChild(group);
      }
      if (showMachineHeaders) {
        container.appendChild(agentsParent);
        machinesList.appendChild(container);
      }
    }

    if (!state.machinesSectionCollapsed) {
      if (orderedMachineGroups.length === 0) {
        const emptyMachines = document.createElement('div');
        emptyMachines.className = 'tree-empty';
        emptyMachines.textContent = nav('noMachines');
        machinesList.appendChild(emptyMachines);
      } else {
        anyWorkspaceExpanded = true;
      }
      machinesSec.appendChild(machinesList);
    }
    for (const section of orderSidebarSections({
      'super-master': smSec,
      favorites: renderFavoritesSection(isMachineViewActive ? activeSession : null),
      'game-room': gameNavSec,
      rooms: roomSec,
      machines: machinesSec,
    })) {
      els.sessionList.appendChild(section);
    }

    if (unlinkedOfflineHosts.length > 0) {
      const offlineSection = document.createElement('div');
      offlineSection.className = 'offline-agents-section';
      const heading = document.createElement('div');
      heading.className = 'offline-agents-heading';
      heading.textContent = nav('disconnected', unlinkedOfflineHosts.length);
      offlineSection.appendChild(heading);

      for (const host of unlinkedOfflineHosts) {
        offlineSection.appendChild(createOfflineAgentGroup(host));
      }

      els.sessionList.appendChild(offlineSection);
    }

    state.foldableWorkspaceKeys = foldableWorkspaceKeys;
    state.foldableMachineKeys = foldableMachineKeys;
    state.foldableAgentIds = foldableAgentIds;
    state.hasFoldableRooms = hasFoldableRooms;
    state.hasFoldableGameRooms = hasFoldableGameRooms;
    state.anyWorkspaceExpanded = anyWorkspaceExpanded;
    state.canReorderSidebar = orderedMachineGroups.length > 1 || orderedMachineGroups.some((g) => g.hosts.length > 1);
    updateSidebarFoldAllButton();
    updateSidebarReorderButton();
    if (favoriteFocus) {
      const replacement = Array.from(els.sessionList.querySelectorAll('[data-favorite-control]'))
        .find((el) => el.dataset.favoriteControl === favoriteFocus);
      (replacement || els.sessionList.querySelector('[data-sidebar-disclosure="favorites"]'))?.focus({ preventScroll: true });
    }
  }

  function renderSidebarDisclosure(button) {
    const key = button.dataset.sidebarDisclosure;
    const wasExpanded = button.getAttribute('aria-expanded') === 'true';
    const hadFocus = document.activeElement === button;
    renderSessions();
    const replacement = Array.from(els.sessionList.querySelectorAll('[data-sidebar-disclosure]'))
      .find((el) => el.dataset.sidebarDisclosure === key);
    if (!replacement) return;
    if (hadFocus) replacement.focus({ preventScroll: true });
    const chevron = replacement.querySelector('.sidebar-section-chev, .machine-chevron, .msg-action-icon');
    if (chevron && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      chevron.animate([
        { transform: `rotate(${wasExpanded ? 90 : 0}deg)` },
        { transform: `rotate(${wasExpanded ? 0 : 90}deg)` },
      ], { duration: 140, easing: 'ease' });
    }
  }

  let activePreviewImage = null;

  function openImagePreview({ url, filename = '图片', size = 0 } = {}) {
    if (!url || !els.imagePreviewModal || !els.imagePreviewImg) return;
    activePreviewImage = { url, filename, size };
    els.imagePreviewImg.src = url;
    els.imagePreviewImg.alt = filename;
    if (els.imagePreviewName) els.imagePreviewName.textContent = filename;
    if (els.imagePreviewOpen) els.imagePreviewOpen.href = url;
    els.imagePreviewModal.classList.remove('hidden');
  }

  function closeImagePreview() {
    if (!els.imagePreviewModal) return;
    els.imagePreviewModal.classList.add('hidden');
    if (els.imagePreviewImg) els.imagePreviewImg.removeAttribute('src');
    activePreviewImage = null;
  }

  if (els.imagePreviewClose) {
    els.imagePreviewClose.addEventListener('click', closeImagePreview);
  }
  if (els.imagePreviewDownload) {
    els.imagePreviewDownload.addEventListener('click', () => {
      if (activePreviewImage) {
        triggerAttachmentDownload(activePreviewImage.url, activePreviewImage.filename, activePreviewImage.size);
      }
    });
  }
  if (els.imagePreviewModal) {
    els.imagePreviewModal.addEventListener('click', (e) => {
      if (e.target === els.imagePreviewModal || (e.target && e.target.classList && e.target.classList.contains('image-preview-stage'))) {
        closeImagePreview();
      }
    });
  }

  function buildAttachmentNodes(attachments) {
    if (!Array.isArray(attachments) || attachments.length === 0) return null;
    const wrap = document.createElement('div');
    wrap.className = 'msg-attachments';
    for (const att of attachments) {
      if (att.mime && att.mime.startsWith('image/') && att.url) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'attachment-thumb-btn';
        btn.title = `点击预览图片：${att.filename || '图片'}`;
        btn.setAttribute('aria-label', `预览图片 ${att.filename || '图片'}`);
        const img = document.createElement('img');
        img.className = 'attachment-thumb';
        img.loading = 'lazy';
        img.src = att.url;
        img.alt = att.filename || '图片';
        btn.appendChild(img);
        btn.addEventListener('click', () => {
          openImagePreview({ url: att.url, filename: att.filename || '图片', size: att.size || 0 });
        });
        wrap.appendChild(btn);
      } else if (att.url) {
        const useDirectRedirect = Number(att.size) > 15 * 1024 * 1024;
        const href = useDirectRedirect
          ? (att.url.includes('?') ? `${att.url}&redirect=1` : `${att.url}?redirect=1`)
          : att.url;
        const link = createNavigationLink(href);
        link.className = 'attachment-link';
        link.download = att.filename || 'download';
        link.textContent = `📄 ${att.relativePath || att.filename || '下载文件'}`;
        wrap.appendChild(link);
      }
    }
    return wrap;
  }

  const pendingFileFetches = new Map(); // requestId -> { resolve, reject, timer }
  const fetchedFileCache = new Map(); // cacheKey -> { url, filename, mime, size }
  const inFlightFileFetches = new Map(); // cacheKey -> Promise<att>
  const failedInlineImageFetches = new Map(); // cacheKey -> errorMessage

  const INLINE_IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif)$/i;

  function getFileFetchCacheKey(localPath, hostId = '') {
    return `${state.activeSessionId || ''}::${hostId || state.selectedHostId || ''}::${String(localPath || '').trim()}`;
  }

  function extractPathBasename(rawPath) {
    const cleaned = String(rawPath || '').trim().replace(/^<|>$/g, '').replace(/\\/g, '/');
    const parts = cleaned.split('/').filter(Boolean);
    return parts.length > 0 ? parts[parts.length - 1] : cleaned;
  }

  function isImageAttachment(att, fallbackPath = '') {
    if (att && typeof att.mime === 'string' && att.mime.toLowerCase().startsWith('image/')) {
      return true;
    }
    const name = (att && (att.filename || att.relativePath)) || fallbackPath || '';
    return INLINE_IMAGE_EXT_RE.test(String(name).split('?')[0]);
  }

  function normalizeFileMatchKey(raw) {
    return String(raw || '')
      .replace(/\\/g, '/')
      .split('/')
      .pop()
      .replace(/[（(]/g, '(')
      .replace(/[）)]/g, ')')
      .replace(/[：:]/g, ':')
      .replace(/\s+/g, '')
      .toLowerCase();
  }

  function triggerAttachmentDownload(url, filename, size = 0) {
    const useDirectRedirect = Number(size) > 15 * 1024 * 1024;
    const href = useDirectRedirect
      ? (url.includes('?') ? `${url}&redirect=1` : `${url}?redirect=1`)
      : url;
    const a = document.createElement('a');
    a.href = href;
    a.download = filename || 'download';
    a.rel = 'noopener noreferrer';
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  function findPreUploadedAttachment(localPath, attachments, hostId = '') {
    const cacheKey = getFileFetchCacheKey(localPath, hostId);
    if (fetchedFileCache.has(cacheKey)) return fetchedFileCache.get(cacheKey);
    if (fetchedFileCache.has(localPath)) return fetchedFileCache.get(localPath);
    if (!Array.isArray(attachments) || attachments.length === 0) return null;
    const key = normalizeFileMatchKey(localPath);
    if (!key) return null;
    return attachments.find((att) => att && att.url && (
      normalizeFileMatchKey(att.filename) === key || normalizeFileMatchKey(att.relativePath) === key
    )) || null;
  }

  async function fetchHostFile(localPath, attachments, { hostId = '' } = {}) {
    const targetHostId = hostId || state.selectedHostId || '';
    const existing = findPreUploadedAttachment(localPath, attachments, targetHostId);
    if (existing && existing.url) {
      return existing;
    }
    if (!state.wsConnected || !state.activeSessionId || !targetHostId) {
      throw new Error('当前未连接到宿主机，请稍候重连后再试。');
    }

    const cacheKey = getFileFetchCacheKey(localPath, targetHostId);
    if (inFlightFileFetches.has(cacheKey)) {
      return inFlightFileFetches.get(cacheKey);
    }

    const requestId = `ff_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

    const fetchPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingFileFetches.delete(requestId);
        reject(new Error('拉取文件超时，请确认宿主机在线且插件已更新。'));
      }, 30000);
      pendingFileFetches.set(requestId, { resolve, reject, timer });

      sendHostCommand({
        hostId: targetHostId, sessionId: state.activeSessionId, type: 'file.fetch',
        payload: { requestId, path: localPath },
      }).catch((error) => {
        const pending = pendingFileFetches.get(requestId);
        if (!pending) return;
        clearTimeout(pending.timer);
        pendingFileFetches.delete(requestId);
        pending.reject(error);
      });
    }).then((att) => {
      fetchedFileCache.set(cacheKey, att);
      failedInlineImageFetches.delete(cacheKey);
      return att;
    }).finally(() => {
      inFlightFileFetches.delete(cacheKey);
    });

    inFlightFileFetches.set(cacheKey, fetchPromise);
    return fetchPromise;
  }

  async function requestHostFileDownload(localPath, attachments, btn, options = {}) {
    const existing = findPreUploadedAttachment(localPath, attachments, options.hostId || '');
    if (existing && existing.url) {
      triggerAttachmentDownload(existing.url, existing.filename, existing.size);
      return;
    }
    if (!state.wsConnected || !state.activeSessionId || !(options.hostId || state.selectedHostId)) {
      alert('当前未连接到家里电脑，请稍候重连后再点击下载。');
      return;
    }

    const origText = btn.textContent;
    btn.disabled = true;
    btn.textContent = `⏳ 正在获取…`;

    try {
      const att = await fetchHostFile(localPath, attachments, options);
      triggerAttachmentDownload(att.url, att.filename, att.size);
    } catch (err) {
      alert(`下载失败：${err.message || err}`);
    } finally {
      btn.disabled = false;
      btn.textContent = origText;
    }
  }

  function renderResolvedInlineImage(wrap, att, altText, rawTarget, attachments, options) {
    wrap.textContent = '';
    if (att && att.url && isImageAttachment(att, rawTarget)) {
      const filename = att.filename || extractPathBasename(rawTarget) || altText || '图片';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'md-inline-image-btn';
      btn.title = `点击预览图片：${filename}`;
      btn.setAttribute('aria-label', `预览图片 ${altText || filename}`);

      const img = document.createElement('img');
      img.className = 'md-inline-image';
      img.src = att.url;
      img.alt = altText || filename;
      img.loading = 'lazy';
      btn.appendChild(img);
      btn.addEventListener('click', () => {
        openImagePreview({ url: att.url, filename, size: att.size || 0 });
      });
      wrap.appendChild(btn);

      if (altText && altText !== filename) {
        const cap = document.createElement('span');
        cap.className = 'md-inline-image-caption';
        cap.textContent = altText;
        wrap.appendChild(cap);
      }
      return;
    }

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'inline-file-link';
    btn.title = `点击下载本地文件：${rawTarget}`;
    btn.textContent = `📄 ${altText || (att && att.filename) || extractPathBasename(rawTarget) || '下载文件'}`;
    btn.addEventListener('click', () => {
      requestHostFileDownload(rawTarget, attachments, btn, options);
    });
    wrap.appendChild(btn);
  }

  function buildInlineImageNode(altText, rawTarget, attachments, options = {}) {
    const wrap = document.createElement('span');
    wrap.className = 'md-inline-image-wrap';
    const label = altText || extractPathBasename(rawTarget) || '图片';

    // Same-origin hub attachment URL: render directly under CSP img-src 'self'
    if (rawTarget.startsWith('/api/attachments/')) {
      renderResolvedInlineImage(
        wrap,
        { url: rawTarget, filename: label, mime: 'image/png', size: 0 },
        altText,
        rawTarget,
        attachments,
        options,
      );
      return wrap;
    }

    // External URLs are blocked by CSP img-src 'self' data: blob:, so expose a safe external link
    if (/^https?:\/\//i.test(rawTarget)) {
      const a = createNavigationLink(rawTarget);
      a.className = 'inline-file-link';
      a.textContent = `🖼️ ${label}`;
      wrap.appendChild(a);
      return wrap;
    }

    const hostId = options.hostId || state.selectedHostId || '';
    const existing = findPreUploadedAttachment(rawTarget, attachments, hostId);
    if (existing && existing.url) {
      renderResolvedInlineImage(wrap, existing, altText, rawTarget, attachments, options);
      return wrap;
    }

    if (options.isStreaming) {
      const pending = document.createElement('span');
      pending.className = 'md-inline-image-status';
      pending.textContent = `🖼️ ${label}（回复完成后自动加载…）`;
      wrap.appendChild(pending);
      return wrap;
    }

    const cacheKey = getFileFetchCacheKey(rawTarget, hostId);

    const mountRetryButton = (errMsg = '') => {
      wrap.textContent = '';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'inline-file-link';
      btn.title = errMsg ? `加载失败（${errMsg}），点击重试：${rawTarget}` : `点击加载本地图片：${rawTarget}`;
      btn.textContent = errMsg ? `🖼️ ${label}（加载失败，点击重试）` : `🖼️ 点击加载图片：${label}`;
      btn.addEventListener('click', () => {
        failedInlineImageFetches.delete(cacheKey);
        startLoad();
      });
      wrap.appendChild(btn);
    };

    const startLoad = () => {
      wrap.textContent = '';
      const loading = document.createElement('span');
      loading.className = 'md-inline-image-status';
      loading.textContent = `⏳ 正在加载图片：${label}…`;
      wrap.appendChild(loading);

      fetchHostFile(rawTarget, attachments, { hostId })
        .then((att) => {
          renderResolvedInlineImage(wrap, att, altText, rawTarget, attachments, options);
        })
        .catch((err) => {
          const msg = (err && err.message) ? err.message : String(err || '未知错误');
          failedInlineImageFetches.set(cacheKey, msg);
          mountRetryButton(msg);
        });
    };

    if (failedInlineImageFetches.has(cacheKey)) {
      mountRetryButton(failedInlineImageFetches.get(cacheKey));
      return wrap;
    }

    if (state.wsConnected && state.activeSessionId && hostId) {
      startLoad();
    } else {
      mountRetryButton('');
    }
    return wrap;
  }

  function createNavigationLink(href) {
    const link = document.createElement('a');
    link.href = href;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    return link;
  }

  function isMarkdownWebUrl(target, { readOnly } = {}) {
    if (!/^https?:\/\/[^\s<>`\\\x00-\x1f\x7f]+$/i.test(target) || !URL.canParse(target)) return false;
    if (!readOnly) return true;
    const { username, password } = new URL(target);
    return !username && !password;
  }

  function trimBareUrl(candidate) {
    const pairs = { '(': ')', '[': ']', '{': '}' };
    const stack = [];
    const matchedClosers = new Set();
    for (let i = 0; i < candidate.length; i += 1) {
      const char = candidate[i];
      if (pairs[char]) stack.push(pairs[char]);
      else if (char === stack.at(-1)) {
        stack.pop();
        matchedClosers.add(i);
      }
    }
    let end = candidate.length;
    while (end && (/[.,;:!?]/.test(candidate[end - 1])
      || (/[)\]}]/.test(candidate[end - 1]) && !matchedClosers.has(end - 1)))) end -= 1;
    return candidate.slice(0, end);
  }

  function readMarkdownDestination(text, start) {
    if (text[start] === '<') {
      const angle = /^<([^<>\r\n]+)>\)/.exec(text.slice(start));
      return angle && { start: start + 1, end: start + 1 + angle[1].length, next: start + angle[0].length, angled: true };
    }
    let depth = 0;
    for (let i = start; i < text.length; i += 1) {
      const char = text[i];
      if (char === '\r' || char === '\n') break;
      if (char === '(') depth += 1;
      if (char === ')') {
        if (!depth) return { start, end: i, next: i + 1 };
        depth -= 1;
      }
    }
    return null;
  }

  function appendMarkdownText(parent, text, plainText) {
    if (!text) return;
    const lines = plainText ? [text] : text.split('\n');
    lines.forEach((line, i) => {
      if (i) parent.appendChild(document.createElement('br'));
      if (line) parent.appendChild(document.createTextNode(line));
    });
  }

  function appendExplicitMarkdown(parent, token, target, angled, attachments, options) {
    const image = token.startsWith('!');
    const label = token.slice(image ? 2 : 1, -2);
    if (isMarkdownWebUrl(target, options) && (!image || (!options.readOnly && !options.plainText))) {
      if (image) parent.appendChild(buildInlineImageNode(label.trim(), target, attachments, options));
      else {
        const link = createNavigationLink(target);
        if (options.plainText) link.textContent = label;
        else appendInlineCodeLabel(link, label);
        parent.appendChild(link);
      }
      return true;
    }
    if (options.plainText) return false;
    if (options.readOnly) {
      appendInlineCodeLabel(parent, label || (image ? '图片' : ''));
      return true;
    }
    const drivePath = /^[a-z]:[\\/]/i.test(target);
    if (!target || (!drivePath && /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(target))) return false;
    if (image) {
      parent.appendChild(buildInlineImageNode(label.trim(), target, attachments, options));
    } else if (angled || drivePath || target.startsWith('/') || /^[^\s<>]+\.(?:png|jpe?g|webp|gif|pdf|docx?|pptx?|xlsx?|csv|md|txt|zip)$/i.test(target)) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'inline-file-link';
      btn.title = `点击下载本地文件：${target}`;
      btn.textContent = '📄 ';
      appendInlineCodeLabel(btn, label);
      btn.addEventListener('click', () => requestHostFileDownload(target, attachments, btn, options));
      parent.appendChild(btn);
    } else {
      return false;
    }
    return true;
  }

  function appendInlineMarkdown(parent, text, attachments = [], depth = 0, options = {}) {
    // Code, explicit Markdown, and raw tags take precedence over autolinks.
    const tokenRe = /`+|\*\*[^*\r\n]+\*\*|\*[^*\r\n]+\*|!?\[(?:[^[\]\r\n]|\[[^[\]\r\n]*\])*\]\(|<(?<angle>https?:\/\/[^\s<>`\x00]+)>|<\/?[a-z][\w:-]*(?=[\s/>])(?:[^<>"']|"[^"]*"|'[^']*')*>|\b(?:javascript|vbscript|data|file|ftp|mailto):[^\s<>`\x00]*|(?<bare>\bhttps?:\/\/[^\s<>`"'\\\x00。．，、；：！？…）】」』》〉”’]+)/gi;
    const codeSpans = inlineCodeSpans(text);
    const inlineText = maskInlineCodeContents(text, codeSpans);
    let last = 0;
    let match;
    while ((match = tokenRe.exec(inlineText)) !== null) {
      appendMarkdownText(parent, text.slice(last, match.index), options.plainText);
      const tok = text.slice(match.index, tokenRe.lastIndex);
      const { angle, bare } = match.groups;
      if (tok.startsWith('`')) {
        const opening = match.index + Number(isTableEscaped(text, match.index));
        const span = codeSpans.get(opening);
        if (span) tokenRe.lastIndex = span.end;
        if (span && !options.plainText) {
          appendMarkdownText(parent, text.slice(match.index, opening), false);
          const code = document.createElement('code');
          code.textContent = text.slice(span.openEnd, span.close).replace(/\n/g, ' ');
          parent.appendChild(code);
        } else {
          appendMarkdownText(parent, text.slice(match.index, tokenRe.lastIndex), options.plainText);
        }
      } else if (tok.startsWith('*')) {
        const delimiter = tok.startsWith('**') ? '**' : '*';
        const inner = tok.slice(delimiter.length, -delimiter.length);
        const wrap = options.plainText ? parent : document.createElement(delimiter === '**' ? 'strong' : 'em');
        if (options.plainText) appendMarkdownText(parent, delimiter, true);
        if (depth < 3) appendInlineMarkdown(wrap, inner, attachments, depth + 1, options);
        else appendMarkdownText(wrap, inner, options.plainText);
        if (options.plainText) appendMarkdownText(parent, delimiter, true);
        else parent.appendChild(wrap);
      } else if (angle || bare) {
        const url = angle || trimBareUrl(bare);
        if (isMarkdownWebUrl(url, options)) {
          const link = createNavigationLink(url);
          link.textContent = url;
          parent.appendChild(link);
          if (bare) tokenRe.lastIndex = match.index + url.length;
        } else {
          appendMarkdownText(parent, tok, options.plainText);
        }
      } else if (tok.startsWith('[') || tok.startsWith('![')) {
        const destination = readMarkdownDestination(inlineText, tokenRe.lastIndex);
        if (!destination) {
          appendMarkdownText(parent, tok, options.plainText);
        } else {
          const { start, end, next, angled } = destination;
          const rawTarget = text.slice(start, end);
          tokenRe.lastIndex = next;
          if (rawTarget !== inlineText.slice(start, end)
            || !appendExplicitMarkdown(parent, tok, rawTarget.trim(), angled, attachments, options)) {
            const literal = text.slice(match.index, next);
            if (options.plainText) appendMarkdownText(parent, literal, true);
            else appendInlineCodeLabel(parent, literal);
          }
        }
      } else {
        appendMarkdownText(parent, tok, options.plainText);
      }
      last = tokenRe.lastIndex;
    }
    appendMarkdownText(parent, text.slice(last), options.plainText);
  }

  function formatCodeLangLabel(rawLang) {
    const key = String(rawLang || '').trim().toLowerCase();
    if (!key || key === 'code' || key === 'text' || key === 'txt' || key === 'plaintext') return 'TEXT';
    const map = {
      json: 'JSON',
      jsonc: 'JSONC',
      json5: 'JSON5',
      js: 'JavaScript',
      mjs: 'JavaScript',
      cjs: 'JavaScript',
      javascript: 'JavaScript',
      jsx: 'JSX',
      ts: 'TypeScript',
      typescript: 'TypeScript',
      tsx: 'TSX',
      py: 'Python',
      python: 'Python',
      sh: 'Shell',
      bash: 'Bash',
      zsh: 'Zsh',
      shell: 'Shell',
      ps1: 'PowerShell',
      pwsh: 'PowerShell',
      powershell: 'PowerShell',
      cmd: 'CMD',
      bat: 'Batch',
      yml: 'YAML',
      yaml: 'YAML',
      toml: 'TOML',
      ini: 'INI',
      xml: 'XML',
      html: 'HTML',
      htm: 'HTML',
      svg: 'SVG',
      css: 'CSS',
      scss: 'SCSS',
      sql: 'SQL',
      md: 'Markdown',
      markdown: 'Markdown',
      cs: 'C#',
      csharp: 'C#',
      cpp: 'C++',
      cxx: 'C++',
      c: 'C',
      go: 'Go',
      rs: 'Rust',
      rust: 'Rust',
      java: 'Java',
      kt: 'Kotlin',
      swift: 'Swift',
      rb: 'Ruby',
      ruby: 'Ruby',
      php: 'PHP',
      diff: 'Diff',
      patch: 'Diff',
      dockerfile: 'Dockerfile',
      docker: 'Dockerfile',
      graphql: 'GraphQL',
      gql: 'GraphQL',
      http: 'HTTP',
      csv: 'CSV',
    };
    if (map[key]) return map[key];
    return key.length <= 4 ? key.toUpperCase() : key;
  }

  function createCodeCopyIconSvg(copied = false) {
    const svgNs = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNs, 'svg');
    svg.setAttribute('width', '15');
    svg.setAttribute('height', '15');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.9');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    if (copied) {
      const poly = document.createElementNS(svgNs, 'polyline');
      poly.setAttribute('points', '20 6 9 17 4 12');
      svg.appendChild(poly);
    } else {
      const rect = document.createElementNS(svgNs, 'rect');
      rect.setAttribute('x', '9');
      rect.setAttribute('y', '9');
      rect.setAttribute('width', '13');
      rect.setAttribute('height', '13');
      rect.setAttribute('rx', '2');
      rect.setAttribute('ry', '2');
      const path = document.createElementNS(svgNs, 'path');
      path.setAttribute('d', 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1');
      svg.appendChild(rect);
      svg.appendChild(path);
    }
    return svg;
  }

  const CODE_KEYWORDS = new Set([
    'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger',
    'default', 'def', 'del', 'delete', 'do', 'elif', 'else', 'enum', 'except', 'export',
    'extends', 'finally', 'fn', 'for', 'from', 'func', 'function', 'global', 'goto', 'if',
    'implements', 'import', 'in', 'instanceof', 'interface', 'is', 'lambda', 'let', 'local',
    'loop', 'match', 'mut', 'namespace', 'new', 'nonlocal', 'not', 'of', 'or', 'package',
    'param', 'pass', 'private', 'protected', 'pub', 'public', 'raise', 'readonly', 'return',
    'self', 'static', 'struct', 'super', 'switch', 'then', 'this', 'throw', 'trait', 'try',
    'type', 'typeof', 'use', 'using', 'var', 'void', 'while', 'with', 'yield', 'fi', 'done',
    'esac', 'foreach', 'and', 'as', 'assert', 'begin', 'end', 'module', 'override', 'sealed',
  ]);

  const CODE_LITERALS = new Set([
    'true', 'false', 'null', 'undefined', 'None', 'True', 'False', 'NaN', 'Infinity',
  ]);

  function highlightCodeToElement(codeEl, codeText, rawLang, options = {}) {
    codeEl.textContent = '';
    const src = String(codeText || '');
    if (!src) return;
    const lang = String(rawLang || '').trim().toLowerCase();
    if (!lang || lang === 'code' || lang === 'text' || lang === 'txt' || lang === 'plaintext'
        || src.length > 40000 || (options.isStreaming && src.length > 8000)) {
      codeEl.textContent = src;
      return;
    }

    const frag = document.createDocumentFragment();
    const push = (text, cls) => {
      if (!text) return;
      if (!cls) {
        frag.appendChild(document.createTextNode(text));
      } else {
        const span = document.createElement('span');
        span.className = `hl-${cls}`;
        span.textContent = text;
        frag.appendChild(span);
      }
    };

    if (lang === 'diff' || lang === 'patch') {
      const diffLines = src.split('\n');
      diffLines.forEach((ln, idx) => {
        if (idx > 0) push('\n', '');
        if (/^\+(?!\+\+)/.test(ln)) push(ln, 'tag');
        else if (/^-(?!--)/.test(ln)) push(ln, 'del');
        else if (/^@@/.test(ln)) push(ln, 'fn');
        else if (/^(?:diff |index |\+\+\+|---)/.test(ln)) push(ln, 'comment');
        else push(ln, '');
      });
      codeEl.appendChild(frag);
      return;
    }

    if (lang === 'json' || lang === 'jsonc' || lang === 'json5') {
      const re = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|\b(?:true|false|null)\b|-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b/g;
      let last = 0;
      let m;
      while ((m = re.exec(src)) !== null) {
        if (m.index > last) push(src.slice(last, m.index), '');
        const tok = m[0];
        if (tok.startsWith('//') || tok.startsWith('/*')) {
          push(tok, 'comment');
        } else if (tok.startsWith('"')) {
          const after = src.slice(re.lastIndex);
          push(tok, /^\s*:/.test(after) ? 'key' : 'str');
        } else if (tok === 'true' || tok === 'false' || tok === 'null') {
          push(tok, 'lit');
        } else {
          push(tok, 'num');
        }
        last = re.lastIndex;
      }
      if (last < src.length) push(src.slice(last), '');
      codeEl.appendChild(frag);
      return;
    }

    if (lang === 'yml' || lang === 'yaml') {
      const ymlLines = src.split('\n');
      ymlLines.forEach((ln, idx) => {
        if (idx > 0) push('\n', '');
        const trimmed = ln.trimStart();
        if (trimmed.startsWith('#')) {
          push(ln, 'comment');
          return;
        }
        const km = ln.match(/^(\s*(?:-\s+)?)([A-Za-z0-9_.-]+)(\s*:)(.*)$/);
        if (km) {
          push(km[1], '');
          push(km[2], 'key');
          push(km[3], '');
          const rest = km[4];
          const valTrim = rest.trim();
          if (!valTrim) push(rest, '');
          else if (/^['"]/.test(valTrim)) push(rest, 'str');
          else if (/^(?:true|false|null|yes|no|~)$/i.test(valTrim)) push(rest, 'lit');
          else if (/^-?\d+(?:\.\d+)?$/.test(valTrim)) push(rest, 'num');
          else push(rest, '');
        } else {
          push(ln, '');
        }
      });
      codeEl.appendChild(frag);
      return;
    }

    if (lang === 'html' || lang === 'htm' || lang === 'xml' || lang === 'svg') {
      const re = /<!--[\s\S]*?-->|<\/?[A-Za-z][\w:-]*|\b[A-Za-z_:][\w:.-]*(?=\s*=)|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g;
      let last = 0;
      let m;
      while ((m = re.exec(src)) !== null) {
        if (m.index > last) push(src.slice(last, m.index), '');
        const tok = m[0];
        if (tok.startsWith('<!--')) push(tok, 'comment');
        else if (tok.startsWith('<')) push(tok, 'tag');
        else if (tok.startsWith('"') || tok.startsWith("'")) push(tok, 'str');
        else push(tok, 'key');
        last = re.lastIndex;
      }
      if (last < src.length) push(src.slice(last), '');
      codeEl.appendChild(frag);
      return;
    }

    if (lang === 'sql') {
      const re = /--[^\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|\b(?:SELECT|FROM|WHERE|JOIN|LEFT|RIGHT|INNER|OUTER|FULL|CROSS|ON|GROUP|BY|ORDER|LIMIT|OFFSET|INSERT|INTO|VALUES|UPDATE|SET|DELETE|CREATE|ALTER|DROP|TABLE|INDEX|VIEW|AS|AND|OR|NOT|IN|IS|NULL|TRUE|FALSE|DISTINCT|HAVING|UNION|ALL|CASE|WHEN|THEN|ELSE|END|COUNT|SUM|AVG|MIN|MAX|WITH|DESC|ASC|EXISTS|LIKE|BETWEEN)\b|\b\d+(?:\.\d+)?\b/gi;
      let last = 0;
      let m;
      while ((m = re.exec(src)) !== null) {
        if (m.index > last) push(src.slice(last, m.index), '');
        const tok = m[0];
        if (tok.startsWith('--') || tok.startsWith('/*')) push(tok, 'comment');
        else if (tok.startsWith("'")) push(tok, 'str');
        else if (/^\d/.test(tok)) push(tok, 'num');
        else push(tok, 'kw');
        last = re.lastIndex;
      }
      if (last < src.length) push(src.slice(last), '');
      codeEl.appendChild(frag);
      return;
    }

    const hashCommentLangs = new Set([
      'py', 'python', 'sh', 'bash', 'zsh', 'shell', 'ps1', 'pwsh', 'powershell',
      'rb', 'ruby', 'dockerfile', 'docker', 'toml', 'ini',
    ]);
    const re = hashCommentLangs.has(lang)
      ? /#[^\n]*|`(?:\\.|[^`\\])*`|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\$[A-Za-z_][\w]*|\b(?:0x[0-9a-fA-F]+|\d+(?:\.\d+)?)\b|\b[A-Za-z_][\w]*\b/g
      : /\/\/[^\n]*|\/\*[\s\S]*?\*\/|`(?:\\.|[^`\\])*`|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\b(?:0x[0-9a-fA-F]+|\d+(?:\.\d+)?)\b|\b[A-Za-z_$][\w$]*\b/g;
    let last = 0;
    let m;
    while ((m = re.exec(src)) !== null) {
      if (m.index > last) push(src.slice(last, m.index), '');
      const tok = m[0];
      if (tok.startsWith('//') || tok.startsWith('/*') || tok.startsWith('#')) {
        push(tok, 'comment');
      } else if (tok.startsWith('"') || tok.startsWith("'") || tok.startsWith('`')) {
        push(tok, 'str');
      } else if (tok.startsWith('$')) {
        const lower = tok.toLowerCase();
        push(tok, (lower === '$true' || lower === '$false' || lower === '$null') ? 'lit' : 'key');
      } else if (/^\d/.test(tok)) {
        push(tok, 'num');
      } else if (CODE_LITERALS.has(tok)) {
        push(tok, 'lit');
      } else if (CODE_KEYWORDS.has(tok)) {
        push(tok, 'kw');
      } else if (src[re.lastIndex] === '(') {
        push(tok, 'fn');
      } else {
        push(tok, '');
      }
      last = re.lastIndex;
    }
    if (last < src.length) push(src.slice(last), '');
    codeEl.appendChild(frag);
  }

  function isTableEscaped(text, index) {
    let start = index;
    while (text[start - 1] === '\\') start -= 1;
    return (index - start) % 2 === 1;
  }

  function inlineCodeSpans(text) {
    const spans = new Map();
    if (!text.includes('`')) return spans;
    const runs = [...text.matchAll(/`+/g)].map(({ 0: ticks, index }) => ({ index, length: ticks.length }));
    const nextByLength = new Map();
    for (let i = runs.length - 1; i >= 0; i -= 1) {
      const run = runs[i];
      run.opening = run.index + Number(isTableEscaped(text, run.index));
      run.close = nextByLength.get(run.index + run.length - run.opening);
      nextByLength.set(run.length, run.index);
    }
    let end = 0;
    for (const { index, length, opening, close } of runs) {
      if (index < end || close === undefined) continue;
      const openEnd = index + length;
      end = close + openEnd - opening;
      spans.set(opening, { openEnd, close, end });
    }
    return spans;
  }

  function maskInlineCodeContents(text, spans) {
    if (!spans.size) return text;
    // Keep token offsets so the inline renderer can recover the original text.
    const parts = [];
    let start = 0;
    for (const { openEnd, close } of spans.values()) {
      parts.push(text.slice(start, openEnd), '\0'.repeat(close - openEnd));
      start = close;
    }
    return parts.join('') + text.slice(start);
  }

  function appendInlineCodeLabel(parent, text) {
    let start = 0;
    for (const [opening, { openEnd, close, end }] of inlineCodeSpans(text)) {
      appendMarkdownText(parent, text.slice(start, opening), false);
      const code = document.createElement('code');
      code.textContent = text.slice(openEnd, close).replace(/\n/g, ' ');
      parent.appendChild(code);
      start = end;
    }
    appendMarkdownText(parent, text.slice(start), false);
  }

  function splitTableRow(line) {
    const text = line.trim();
    const spans = inlineCodeSpans(text);
    const cells = [];
    let cell = '';
    let hasPipe = false;
    let trailingPipe = false;
    for (let i = 0; i < text.length;) {
      const span = spans.get(i);
      trailingPipe = false;
      if (span) {
        cell += text.slice(i, span.end);
        i = span.end;
      } else if (text[i] === '\\' && /[\\|`]/.test(text[i + 1] || '')) {
        cell += text[i + 1] === '|' ? '|' : text.slice(i, i + 2);
        i += 2;
      } else if (text[i] === '`') {
        do {
          cell += text[i++];
        } while (text[i] === '`');
      } else if (text[i] === '|') {
        hasPipe = true;
        trailingPipe = i === text.length - 1;
        if (i > 0) cells.push(cell.trim());
        cell = '';
        i += 1;
      } else {
        cell += text[i++];
      }
    }
    if (!trailingPipe) cells.push(cell.trim());
    return { cells, hasPipe };
  }

  function parseTableHeader(header, delimiter) {
    if (!header?.includes('|') || !delimiter?.includes('|')) return null;
    const separators = splitTableRow(delimiter);
    if (!separators.hasPipe || !separators.cells.length || !separators.cells.every((cell) => /^:?-+:?$/.test(cell))) return null;
    const { cells: headers, hasPipe } = splitTableRow(header);
    if (!hasPipe || headers.length !== separators.cells.length) return null;
    const aligns = separators.cells.map((cell) => cell.endsWith(':')
      ? (cell.startsWith(':') ? 'center' : 'right')
      : 'left');
    return { headers, aligns };
  }

  function matchMarkdownFence(line) {
    const match = line.match(/^([ \t]*(?:(?:[-*+]|\d+[.)])[ \t]+)?)(`{3,}|~{3,})(.*)$/);
    return match?.[2][0] === '`' && match[3].includes('`') ? null : match;
  }

  function markdownFenceClose(fence) {
    return new RegExp(`^\\s*${fence[2][0]}{${fence[2].length},}\\s*$`);
  }

  function appendLinkableLines(container, lines, attachments, options) {
    const withoutQuote = (line) => line.replace(/^(?:[ \t]*>[ \t]?)+/, '');
    let start = 0;
    for (let i = 0; i < lines.length; i += 1) {
      const fence = matchMarkdownFence(withoutQuote(lines[i]));
      if (!fence) continue;
      if (start < i) appendInlineMarkdown(container, `${lines.slice(start, i).join('\n')}\n`, attachments, 0, options);
      const close = markdownFenceClose(fence);
      let end = i + 1;
      while (end < lines.length && !close.test(withoutQuote(lines[end]))) end += 1;
      start = end + 1;
      const fencedText = lines.slice(i, start).join('\n') + (start < lines.length ? '\n' : '');
      appendMarkdownText(container, fencedText, options.plainText);
      i = end;
    }
    if (start < lines.length) appendInlineMarkdown(container, lines.slice(start).join('\n'), attachments, 0, options);
  }

  function renderMarkdownToElement(container, rawText, attachments = [], options = {}) {
    container.textContent = '';
    const text = String(rawText || '').replace(/\r\n/g, '\n');
    const lines = text.split('\n');
    let i = 0;

    const matchHeading = (s) => s.match(/^ {0,3}(#{1,6})\s+(.+)$/);
    const isHorizontalRule = (s) => /^\s*(?:---+|___+|\*\*\*+)\s*$/.test(s);
    const isBlockquoteLine = (s) => /^\s*>\s?/.test(String(s || ''));
    const unorderedListMarker = /^\s*([-*+])\s+/;
    const orderedListMarker = /^\s*(\d+)([.)])\s+/;
    const startsOtherBlock = (s) => !s.trim() || matchMarkdownFence(s) || matchHeading(s)
      || isHorizontalRule(s) || isBlockquoteLine(s) || unorderedListMarker.test(s) || orderedListMarker.test(s);

    while (i < lines.length) {
      const line = lines[i];

      // Fenced code block (supports indented fences inside lists and ``` / ~~~)
      const fenceMatch = matchMarkdownFence(line);
      if (fenceMatch) {
        const fenceIndent = fenceMatch[1].length;
        const closeRe = markdownFenceClose(fenceMatch);
        const lang = (fenceMatch[3] || '').trim().split(/\s+/)[0] || 'code';
        const codeLines = [];
        i += 1;
        while (i < lines.length && !closeRe.test(lines[i])) {
          let codeLine = lines[i];
          if (fenceIndent > 0) {
            const leadSpaces = codeLine.match(/^ */)[0].length;
            codeLine = codeLine.slice(Math.min(leadSpaces, fenceIndent));
          }
          codeLines.push(codeLine);
          i += 1;
        }
        if (i < lines.length) i += 1;
        const wrap = document.createElement('div');
        wrap.className = 'md-code-wrap';
        const head = document.createElement('div');
        head.className = 'md-code-head';
        const langSpan = document.createElement('span');
        langSpan.className = 'md-code-lang';
        langSpan.textContent = formatCodeLangLabel(lang);
        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'md-code-copy';
        copyBtn.setAttribute('aria-label', '复制代码');
        copyBtn.title = '复制';
        copyBtn.appendChild(createCodeCopyIconSvg(false));
        const codeText = codeLines.join('\n');
        let copyResetTimer = null;
        copyBtn.addEventListener('click', async () => {
          const ok = await copyRawText(codeText);
          if (!ok) return;
          if (copyResetTimer) clearTimeout(copyResetTimer);
          copyBtn.classList.add('is-copied');
          copyBtn.setAttribute('aria-label', '已复制');
          copyBtn.title = '已复制';
          copyBtn.replaceChildren(createCodeCopyIconSvg(true));
          copyResetTimer = setTimeout(() => {
            copyResetTimer = null;
            copyBtn.classList.remove('is-copied');
            copyBtn.setAttribute('aria-label', '复制代码');
            copyBtn.title = '复制';
            copyBtn.replaceChildren(createCodeCopyIconSvg(false));
          }, 1600);
        });
        head.appendChild(langSpan);
        head.appendChild(copyBtn);
        const pre = document.createElement('pre');
        const codeEl = document.createElement('code');
        highlightCodeToElement(codeEl, codeText, lang, options);
        pre.appendChild(codeEl);
        wrap.appendChild(head);
        wrap.appendChild(pre);
        container.appendChild(wrap);
        continue;
      }

      // Blank line
      if (!line.trim()) {
        i += 1;
        continue;
      }

      // Heading
      const headingMatch = matchHeading(line);
      if (headingMatch) {
        const level = headingMatch[1].length;
        const h = document.createElement(`h${level}`);
        appendInlineMarkdown(h, headingMatch[2].trim(), attachments, 0, options);
        container.appendChild(h);
        i += 1;
        continue;
      }

      // Horizontal rule
      if (isHorizontalRule(line)) {
        const hr = document.createElement('hr');
        hr.className = 'md-hr';
        container.appendChild(hr);
        i += 1;
        continue;
      }

      const tableHeader = !startsOtherBlock(line) && parseTableHeader(line, lines[i + 1]);
      if (tableHeader) {
        const { headers, aligns } = tableHeader;
        i += 2;
        const bodyRows = [];
        while (i < lines.length && !startsOtherBlock(lines[i])) {
          const { cells, hasPipe } = splitTableRow(lines[i]);
          if (!hasPipe) break;
          bodyRows.push(cells);
          i += 1;
        }

        const wrap = document.createElement('div');
        wrap.className = 'md-table-wrap';
        const table = document.createElement('table');
        table.className = 'md-table';

        const thead = document.createElement('thead');
        const headTr = document.createElement('tr');
        headers.forEach((cellText, idx) => {
          const th = document.createElement('th');
          const al = aligns[idx] || 'left';
          if (al !== 'left') th.className = `align-${al}`;
          appendInlineMarkdown(th, cellText, attachments, 0, options);
          headTr.appendChild(th);
        });
        thead.appendChild(headTr);
        table.appendChild(thead);

        if (bodyRows.length > 0) {
          const tbody = document.createElement('tbody');
          for (const rowCells of bodyRows) {
            const tr = document.createElement('tr');
            const colCount = Math.max(headers.length, rowCells.length);
            for (let c = 0; c < colCount; c += 1) {
              const td = document.createElement('td');
              const al = aligns[c] || 'left';
              if (al !== 'left') td.className = `align-${al}`;
              appendInlineMarkdown(td, rowCells[c] || '', attachments, 0, options);
              tr.appendChild(td);
            }
            tbody.appendChild(tr);
          }
          table.appendChild(tbody);
        }

        wrap.appendChild(table);
        container.appendChild(wrap);
        continue;
      }

      // Blockquote (handles both `> text` and bare `>` separator lines)
      if (isBlockquoteLine(line)) {
        const bq = document.createElement('blockquote');
        const qLines = [];
        while (i < lines.length && isBlockquoteLine(lines[i])) {
          qLines.push(lines[i].replace(/^\s*>\s?/, ''));
          i += 1;
        }
        appendLinkableLines(bq, qLines, attachments, options);
        container.appendChild(bq);
        continue;
      }

      // Unordered list
      const ulStartMatch = line.match(unorderedListMarker);
      if (ulStartMatch) {
        const ul = document.createElement('ul');
        for (let item = ulStartMatch; item?.[1] === ulStartMatch[1] && !matchMarkdownFence(lines[i]); item = lines[i]?.match(unorderedListMarker)) {
          const li = document.createElement('li');
          appendInlineMarkdown(li, lines[i].slice(item[0].length), attachments, 0, options);
          ul.appendChild(li);
          i += 1;
        }
        container.appendChild(ul);
        continue;
      }

      // Ordered list (preserves explicit start number when split by code blocks)
      const olStartMatch = line.match(orderedListMarker);
      if (olStartMatch) {
        const ol = document.createElement('ol');
        const startNum = Number(olStartMatch[1]);
        if (Number.isFinite(startNum) && startNum > 1) {
          ol.start = startNum;
        }
        for (let item = olStartMatch; item?.[2] === olStartMatch[2] && !matchMarkdownFence(lines[i]); item = lines[i]?.match(orderedListMarker)) {
          const li = document.createElement('li');
          appendInlineMarkdown(li, lines[i].slice(item[0].length), attachments, 0, options);
          ol.appendChild(li);
          i += 1;
        }
        container.appendChild(ol);
        continue;
      }

      // Paragraph (accumulate consecutive plain lines)
      const pLines = [];
      while (
        i < lines.length
        && !startsOtherBlock(lines[i])
        && !parseTableHeader(lines[i], lines[i + 1])
      ) {
        pLines.push(lines[i]);
        i += 1;
      }
      const p = document.createElement('p');
      appendInlineMarkdown(p, pLines.join('\n'), attachments, 0, options);
      container.appendChild(p);
    }
  }

  function setSessionSyncing(syncing, { timeoutMs = 8000, label = '正在同步宿主机最新进度…' } = {}) {
    if (state.syncingSessionTimer) {
      clearTimeout(state.syncingSessionTimer);
      state.syncingSessionTimer = null;
    }
    state.syncingSessionState = Boolean(syncing);
    state.syncingSessionLabel = state.syncingSessionState ? String(label || '正在同步宿主机最新进度…') : '';
    if (state.syncingSessionState && timeoutMs > 0) {
      state.syncingSessionTimer = setTimeout(() => {
        state.syncingSessionTimer = null;
        if (state.syncingSessionState) {
          state.syncingSessionState = false;
          state.syncingSessionLabel = '';
          renderMessages();
        }
      }, timeoutMs);
    }
  }

  function setSessionLoading(loading, { timeoutMs = 4500 } = {}) {
    if (state.loadingSessionTimer) {
      clearTimeout(state.loadingSessionTimer);
      state.loadingSessionTimer = null;
    }
    state.loadingSession = Boolean(loading);
    if (state.loadingSession && timeoutMs > 0) {
      state.loadingSessionTimer = setTimeout(() => {
        state.loadingSessionTimer = null;
        if (state.loadingSession) {
          state.loadingSession = false;
          renderMessages();
        }
      }, timeoutMs);
    }
  }

  const SYSTEM_INJECTION_BLOCK_RE =
    /<(system[-_]reminder|system[-_]notification|current_datetime|app_user_message_source_json)>[\s\S]*?<\/\1>/gi;
  const ATTACHMENT_BRIDGE_PREFIX_RE =
    /^\s*\[用户通过网页上传的附件已下载到本地工作目录，请直接用文件工具读取处理\]\r?\n(?:- [^\r\n]*(?:\r?\n|$))*(?:\r?\n)?/;
  const MEMBER_HINT_PREFIX_RE = /^\s*\[家庭成员指引:[^\]]*\]\s*/;
  const SUPER_MASTER_PROMPT_WRAPPER_RE = /^\s*\[Super Master 总助手行为约束\][\s\S]*?\[人类当前提问\]\s*/;
  const REPLY_QUOTE_PREFIX_RE = /^\s*\[用户引用了本会话更早的一条消息（[^）]*）\]\r?\n(?:>[^\r\n]*(?:\r?\n|$))*\r?\n?\[用户当前回复\]\r?\n?/;

  function stripNativeHostTaskContexts(text) {
    const header = new RegExp(String.raw`(?:^|(?:\r\n?|\n){1,2})\[Host (GitHub|Azure) task context( - (?:explicit )?command scoping required; not a security sandbox)?\][ \t]*(?:\r\n?|\n|$)`, 'g');
    const githubHeader = '[Host GitHub task context - command scoping required; not a security sandbox]';
    const matchesBody = (kind, body, allowClip, afterAzure = false, trimmedChars = 0, eol = '\n') => {
      const [profile, config = '', subscription = '', tenant = ''] = body.split('\n');
      const github = kind === 'GitHub';
      if (!(github ? /^Profile: [\w.-]+; hostname: github\.com; expected login: (?:[\w-]+|verify before writes)\.$/
        : /^Profile: [\w-]+$/).test(profile)) {
        if (!afterAzure || profile !== body) return false;
        // The old relay may stop within the variable profile/login line. This
        // weak evidence is accepted only behind a complete Azure envelope.
        const id = /^Profile: ([\w.-]{1,48})/.exec(profile)?.[1] || 'default';
        const preamble = `Profile: ${id}; hostname: github.com; expected login: `;
        const login = profile.slice(preamble.length);
        return preamble.startsWith(profile) || (profile.startsWith(preamble)
          && ('verify before writes.'.startsWith(login) || /^[\w-]{0,39}$/.test(login)));
      }
      const key = github ? 'Active GH_CONFIG_DIR=' : 'Set AZURE_CONFIG_DIR=';
      let configLine;
      if (github && profile.startsWith('Profile: default;')) {
        configLine = 'Default configuration is read-only: never login, logout, switch accounts or change its files.';
      } else {
        if (!config.startsWith(`${key}"`)) return afterAzure && `${key}"`.startsWith(config)
          && (body === profile || body === `${profile}\n${config}`);
        const pathText = config.slice(key.length);
        const quoted = /^"(?:[^"\\]|\\.)*"/.exec(pathText);
        if (!quoted) return allowClip && trimmedChars === 0 && body === `${profile}\n${config}`
          && /^"(?:[^"\\]|\\.)*\\?$/.test(pathText);
        configLine = key + quoted[0] + (github
          ? '. Set this on EACH gh/Git credential-helper child command; remove GH_TOKEN, GITHUB_TOKEN, GH_ENTERPRISE_TOKEN and GITHUB_ENTERPRISE_TOKEN in that child only.'
          : ' on EACH Azure CLI child command; never change the parent process environment.');
      }
      const subId = /^Target subscription: ([\da-f-]{36})/i.exec(subscription)?.[1];
      const tenantId = /^Target tenant: ([\da-f-]{36})/i.exec(tenant)?.[1];
      const expected = [profile, configLine, ...(github ? [
        'Verify gh api user --jq .login matches the expected login before any GitHub write. Missing authentication does not block read-only conversation.',
        'Never change the parent process environment, global Git configuration, default GitHub credentials, or another profile. Never print tokens, raw authentication output, or credential files.',
      ] : [
        subId ? `Target subscription: ${subId}. Pass --subscription ${subId} on every supported command.` : 'No target subscription supplied; do not assume or change the global default.',
        tenantId ? `Target tenant: ${tenantId}.` : '',
        'NEVER run az account set or change global/default Azure credentials. Do not print or transmit tokens, CLI credential files, raw authentication output, or AZURE_CONFIG_DIR contents.',
      ]), `[/Host ${kind} task context]`].join('\n');
      // An opening marker and Profile alone are common in user-authored examples.
      if (body === expected) return true;
      if (!allowClip || (!afterAzure && config.length < key.length) || !expected.startsWith(body)) return false;
      // Old workers trimmed after slicing. Only known template whitespace can
      // account for a short replay; a CRLF costs two characters at the cap.
      const missing = expected.slice(body.length).replaceAll('\n', eol).slice(0, trimmedChars);
      return missing.length === trimmedChars && !missing.trim();
    };
    let end = text.length;
    // At the old Worker cap a partial second header is meaningful only after
    // a verified complete Azure block. Never remove a lone partial marker.
    let pendingGitHub = false;
    let removed = '';
    for (const match of Array.from(text.matchAll(header)).reverse()) {
      const kind = match[1];
      if (removed && !(removed === 'GitHub' && kind === 'Azure')) break;
      let body = text.slice(match.index + match[0].length, end).replace(/\r\n?/g, '\n').trimEnd();
      if (kind === 'Azure' && text.length <= 3000) {
        const boundary = body.lastIndexOf('[/Host Azure task context]\n\n');
        if (boundary >= 0) {
          const next = boundary + '[/Host Azure task context]'.length;
          if (githubHeader.startsWith(body.slice(next + 2))) body = body.slice(0, next);
        }
      }
      const trimmedChars = 3000 - end;
      const atOldCap = end === text.length && trimmedChars >= 0 && trimmedChars <= 4; // Two CRLFs at an empty Azure line.
      const eol = match[0].match(/(?:\r\n|\r|\n)$/)?.[0] || '\n';
      if (!matchesBody(kind, body, atOldCap && !pendingGitHub && !!match[2], false, trimmedChars, eol)) {
        if (kind === 'GitHub' && end === text.length && text.length <= 3000 && match[2]
          && matchesBody(kind, body, true, true)) {
          pendingGitHub = true;
          end = match.index;
          continue;
        }
        break;
      }
      if (pendingGitHub && kind !== 'Azure') break;
      pendingGitHub = false;
      removed = kind;
      end = match.index;
    }
    return pendingGitHub ? text : text.slice(0, end);
  }

  function stripPageContextFromHistory(text) {
    let incomplete = false;
    const cleaned = String(text || '').replace(
      /<system-reminder>\s*\[Page context: untrusted read-only data\][\s\S]*?(?:<\/system-reminder>(?:\r?\n){0,2}|$)/gi,
      (block) => {
        if (!/<\/system-reminder>(?:\r?\n){0,2}$/i.test(block)) incomplete = true;
        return '';
      },
    );
    return incomplete ? '' : cleaned;
  }

  function cleanNativeUserMessage(message, fromNative = true) {
    if (!message || message.role !== 'user') return message;
    let content = stripPageContextFromHistory(message.content);
    if (fromNative && message.hostTaskContextChecked !== true) content = stripNativeHostTaskContexts(content);
    if (!content && !(message.attachments && message.attachments.length)) return null;
    return content === message.content ? message : { ...message, content };
  }

  function stripSystemInjections(text) {
    let cleaned = stripPageContextFromHistory(text).replace(SYSTEM_INJECTION_BLOCK_RE, '');
    if (/^\s*<system[-_](?:reminder|notification)>/i.test(cleaned)) {
      return '';
    }
    cleaned = cleaned.replace(SUPER_MASTER_PROMPT_WRAPPER_RE, '');
    cleaned = cleaned.replace(MEMBER_HINT_PREFIX_RE, '');
    cleaned = cleaned.replace(ATTACHMENT_BRIDGE_PREFIX_RE, '');
    cleaned = cleaned.replace(REPLY_QUOTE_PREFIX_RE, '');
    return cleaned.trim();
  }

  function normalizeUserTextForMatch(text) {
    return stripSystemInjections(text).replace(/\r\n?/g, '\n').replace(/^⚡\s*/, '').trim();
  }

  function renderUserMessageContent(container, rawText) {
    const text = stripSystemInjections(rawText).replace(/\r\n/g, '\n');
    const options = { plainText: true };
    container.textContent = '';
    // Fold structured relay context headers ([SWA 网页上下文] / [执行约束] ... [用户指令])
    // so the user's actual instruction stands out cleanly without boilerplate clutter.
    const idx = text.indexOf('[用户指令]');
    if (idx > 0 && (text.startsWith('[SWA 网页上下文]') || text.startsWith('[执行约束]') || text.startsWith('[家庭成员指引'))) {
      const ctxPart = text.slice(0, idx).trim();
      const userPart = text.slice(idx + '[用户指令]'.length).trim();
      const details = document.createElement('details');
      details.className = 'user-ctx-fold';
      const summary = document.createElement('summary');
      summary.textContent = '附带上下文与执行约束（点击展开）';
      const body = document.createElement('div');
      body.className = 'user-ctx-body';
      appendLinkableLines(body, ctxPart.split('\n'), [], options);
      details.appendChild(summary);
      details.appendChild(body);
      container.appendChild(details);
      const main = document.createElement('div');
      appendLinkableLines(main, (userPart || text).split('\n'), [], options);
      container.appendChild(main);
      return;
    }
    appendLinkableLines(container, text.split('\n'), [], options);
  }

  function isNearMessageBottom(threshold = 64) {
    if (!els.messages) return true;
    const dist = els.messages.scrollHeight - els.messages.scrollTop - els.messages.clientHeight;
    return dist <= threshold;
  }

  let renderedUserTurns = [];
  let turnRailScrollRaf = 0;
  let turnRailPreviewHideTimer = null;

  function isTransientNetworkError(err) {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return true;
    const name = String(err?.name || '');
    const raw = String(err?.message || err || '').trim();
    if (name === 'AbortError' || /timed?\s*out|timeout|aborted/i.test(raw)) return true;
    if (/failed to fetch|load failed|networkerror|network request failed|fetch failed|err_network|err_internet_disconnected/i.test(raw)) {
      return true;
    }
    const status = Number(err?.status || err?.statusCode || 0);
    return status === 408 || status === 429 || (status >= 502 && status <= 504);
  }

  function formatSyncNetworkError(err, fallback = '请稍后重试') {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return '当前网络已断开，恢复后将自动重同步';
    }
    const name = String(err?.name || '');
    const raw = String(err?.message || err || '').trim();
    if (name === 'AbortError' || /timed?\s*out|timeout|aborted/i.test(raw)) {
      return '请求超时，网络较慢，请稍后重试';
    }
    if (/failed to fetch|load failed|networkerror|network request failed|fetch failed|err_network|err_internet_disconnected/i.test(raw)) {
      return '网络连接异常或切换中，请稍后重试';
    }
    return raw || fallback;
  }

  function showTurnRailPreview(badgeText, text, autoHideMs = 0, { tone = '' } = {}) {
    if (!els.turnRailPreview) return;
    if (turnRailPreviewHideTimer) {
      clearTimeout(turnRailPreviewHideTimer);
      turnRailPreviewHideTimer = null;
    }
    els.turnRailPreview.textContent = '';
    els.turnRailPreview.classList.toggle('is-error', tone === 'error');
    const num = document.createElement('span');
    num.className = 'turn-rail-preview-idx';
    num.textContent = badgeText;
    const body = document.createElement('span');
    body.className = 'turn-rail-preview-text';
    body.textContent = text;
    els.turnRailPreview.appendChild(num);
    els.turnRailPreview.appendChild(body);
    els.turnRailPreview.classList.remove('hidden');
    if (autoHideMs > 0) {
      turnRailPreviewHideTimer = setTimeout(() => {
        if (els.turnRailPreview) {
          els.turnRailPreview.classList.add('hidden');
          els.turnRailPreview.classList.remove('is-error');
        }
        turnRailPreviewHideTimer = null;
      }, autoHideMs);
    }
  }

  function hideTurnRailPreview() {
    if (turnRailPreviewHideTimer) {
      clearTimeout(turnRailPreviewHideTimer);
      turnRailPreviewHideTimer = null;
    }
    if (els.turnRailPreview) els.turnRailPreview.classList.add('hidden');
  }

  function setActiveTurnRailIndex(activeIdx) {
    if (!els.turnRail) return;
    const buttons = els.turnRail.querySelectorAll('.turn-rail-item');
    buttons.forEach((btn, i) => {
      const isActive = i === activeIdx;
      btn.classList.toggle('active', isActive);
      btn.setAttribute('aria-current', isActive ? 'true' : 'false');
    });
  }

  function syncActiveTurnRailTick() {
    if (!els.messages || !els.turnRail || renderedUserTurns.length < 2) return;
    if (isNearMessageBottom(48)) {
      setActiveTurnRailIndex(renderedUserTurns.length - 1);
      return;
    }
    const containerTop = els.messages.getBoundingClientRect().top;
    let activeIdx = 0;
    for (let i = 0; i < renderedUserTurns.length; i += 1) {
      const rowEl = renderedUserTurns[i].el;
      if (rowEl && rowEl.getBoundingClientRect().top - containerTop <= 88) {
        activeIdx = i;
      } else {
        break;
      }
    }
    setActiveTurnRailIndex(activeIdx);
  }

  function renderTurnRail(entries) {
    renderedUserTurns = entries;
    if (!els.turnRail) return;
    els.turnRail.textContent = '';
    hideTurnRailPreview();
    if (!Array.isArray(entries) || entries.length < 2) {
      els.turnRail.classList.add('hidden');
      return;
    }
    entries.forEach((item, idx) => {
      const isAgent = item.kind === 'agent';
      const badgeText = item.badge || `#${idx + 1}`;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = isAgent ? 'turn-rail-item is-agent' : 'turn-rail-item';
      const label = item.preview ? `${badgeText} · ${item.preview}` : badgeText;
      btn.setAttribute(
        'aria-label',
        isAgent
          ? `跳转到 ${badgeText}：${item.preview || ''}`
          : `跳转到第 ${item.turnNum || (idx + 1)} 轮：${item.preview || ''}`,
      );
      btn.title = label;
      const tick = document.createElement('span');
      tick.className = isAgent ? 'turn-rail-tick is-agent' : 'turn-rail-tick';
      tick.setAttribute('aria-hidden', 'true');
      btn.appendChild(tick);

      btn.addEventListener('mouseenter', () => showTurnRailPreview(badgeText, item.preview || ''));
      btn.addEventListener('focus', () => showTurnRailPreview(badgeText, item.preview || ''));
      btn.addEventListener('mouseleave', hideTurnRailPreview);
      btn.addEventListener('blur', hideTurnRailPreview);
      btn.addEventListener('click', () => {
        if (!item.el) return;
        state.autoScrollPinned = idx === entries.length - 1;
        setActiveTurnRailIndex(idx);
        try {
          item.el.scrollIntoView({ behavior: 'smooth', block: 'start' });
        } catch {
          item.el.scrollIntoView();
        }
        item.el.classList.remove('turn-jump-flash');
        void item.el.offsetWidth;
        item.el.classList.add('turn-jump-flash');
        if (window.innerWidth <= 768) {
          showTurnRailPreview(badgeText, item.preview || '', 1400);
        }
      });

      els.turnRail.appendChild(btn);
    });
    els.turnRail.classList.remove('hidden');
    syncActiveTurnRailTick();
  }

  async function copyRawText(text, { exact = false } = {}) {
    const payload = String(text || '');
    if (!payload) return false;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(payload);
        return true;
      }
    } catch {}
    if (exact) return false;
    try {
      const ta = document.createElement('textarea');
      ta.value = payload;
      ta.setAttribute('readonly', '');
      ta.className = 'sr-copy-fallback';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return Boolean(ok);
    } catch {
      return false;
    }
  }

  const SVG_NS = 'http://www.w3.org/2000/svg';

  function createActionSvg(name, size = 14) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.75');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    svg.classList.add('msg-action-icon');

    const add = (tag, attrs) => {
      const el = document.createElementNS(SVG_NS, tag);
      for (const [k, v] of Object.entries(attrs)) {
        el.setAttribute(k, String(v));
      }
      svg.appendChild(el);
    };

    if (name === 'copy') {
      add('rect', { x: 9, y: 9, width: 13, height: 13, rx: 2, ry: 2 });
      add('path', { d: 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1' });
    } else if (name === 'check') {
      add('polyline', { points: '20 6 9 17 4 12' });
    } else if (name === 'reply') {
      add('polyline', { points: '9 14 4 9 9 4' });
      add('path', { d: 'M20 20v-7a4 4 0 0 0-4-4H4' });
    } else if (name === 'sliders') {
      add('path', { d: 'M3 5h18M3 12h18M3 19h18M8 3v4m8 3v4m-6 3v4' });
    } else if (name === 'steer') {
      add('path', { d: 'M3 20v-5a6 6 0 0 1 6-6h12m-5-5 5 5-5 5' });
    } else if (name === 'more') {
      add('circle', { cx: 5, cy: 12, r: 1.5, fill: 'currentColor', stroke: 'none' });
      add('circle', { cx: 12, cy: 12, r: 1.5, fill: 'currentColor', stroke: 'none' });
      add('circle', { cx: 19, cy: 12, r: 1.5, fill: 'currentColor', stroke: 'none' });
    } else if (name === 'link') {
      add('path', { d: 'M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71' });
      add('path', { d: 'M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71' });
    } else if (name === 'layers') {
      add('polygon', { points: '12 2 2 7 12 12 22 7 12 2' });
      add('polyline', { points: '2 17 12 22 22 17' });
      add('polyline', { points: '2 12 12 17 22 12' });
    } else if (name === 'send') {
      add('line', { x1: 22, y1: 2, x2: 11, y2: 13 });
      add('polygon', { points: '22 2 15 22 11 13 2 9 22 2' });
    } else if (name === 'chevron-right') {
      add('polyline', { points: '9 18 15 12 9 6' });
    } else if (name === 'chevron-up' || name === 'chevron-down') {
      svg.setAttribute('stroke-width', '2');
      add('polyline', { points: name === 'chevron-up' ? '18 15 12 9 6 15' : '6 9 12 15 18 9' });
    } else if (name === 'close') {
      add('line', { x1: 18, y1: 6, x2: 6, y2: 18 });
      add('line', { x1: 6, y1: 6, x2: 18, y2: 18 });
    } else if (name === 'gamepad') {
      add('line', { x1: 6, y1: 11, x2: 10, y2: 11 });
      add('line', { x1: 8, y1: 9, x2: 8, y2: 13 });
      add('line', { x1: 15, y1: 12, x2: 15.01, y2: 12 });
      add('line', { x1: 18, y1: 10, x2: 18.01, y2: 10 });
      add('path', { d: 'M17.32 5H6.68a4 4 0 0 0-3.978 3.59c-.006.052-.01.101-.017.152C2.604 9.416 2 14.456 2 16a3 3 0 0 0 3 3c1 0 1.5-.5 2-1l1.414-1.414A2 2 0 0 1 9.828 16h4.344a2 2 0 0 1 1.414.586L17 18c.5.5 1 1 2 1a3 3 0 0 0 3-3c0-1.545-.604-6.584-.685-7.258-.007-.05-.011-.1-.017-.151A4 4 0 0 0 17.32 5z' });
    } else if (name === 'chat') {
      add('path', { d: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z' });
    } else if (name === 'users') {
      add('path', { d: 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2' });
      add('circle', { cx: 9, cy: 7, r: 4 });
      add('path', { d: 'M22 21v-2a4 4 0 0 0-3-3.87' });
      add('path', { d: 'M16 3.13a4 4 0 0 1 0 7.75' });
    } else if (name === 'server') {
      add('rect', { x: 2, y: 2, width: 20, height: 8, rx: 2, ry: 2 });
      add('rect', { x: 2, y: 14, width: 20, height: 8, rx: 2, ry: 2 });
      add('line', { x1: 6, y1: 6, x2: 6.01, y2: 6 });
      add('line', { x1: 6, y1: 18, x2: 6.01, y2: 18 });
    } else if (name === 'compass') {
      add('circle', { cx: 12, cy: 12, r: 10 });
      add('polygon', { points: '16.24 7.76 14.12 14.12 7.76 16.24 9.88 9.88 16.24 7.76' });
    }
    return svg;
  }

  function createSidebarSectionIcon(name) {
    const svg = createActionSvg(name, 15);
    svg.setAttribute('stroke-width', '1.9');
    svg.setAttribute('class', 'sidebar-section-icon');
    return svg;
  }

  function createSidebarLeadingIcon(name) {
    const svg = createActionSvg(name, 16);
    svg.setAttribute('class', 'sidebar-leading-icon');
    return svg;
  }

  let msgToastTimer = null;
  function showMsgActionToast(message, durationMs = 1500) {
    if (!message) return;
    let toast = document.getElementById('msg-action-toast');
    if (!toast) {
      toast = document.createElement('div');
      toast.id = 'msg-action-toast';
      toast.className = 'msg-action-toast';
      toast.setAttribute('role', 'status');
      toast.setAttribute('aria-live', 'polite');
      document.body.appendChild(toast);
    }
    toast.textContent = message;
    toast.classList.add('is-visible');
    if (msgToastTimer) clearTimeout(msgToastTimer);
    msgToastTimer = setTimeout(() => {
      toast.classList.remove('is-visible');
    }, durationMs);
  }

  async function copyTextWithFeedback(text, btn, defaultLabel) {
    const ok = await copyRawText(text);
    if (ok && btn) {
      btn.textContent = '已复制 ✓';
      setTimeout(() => { btn.textContent = defaultLabel; }, 1600);
    }
    return ok;
  }

  function flashMsgActionBtnCopied(btn, defaultLabel = '复制', copiedLabel = '已复制') {
    if (!btn) return;
    if (btn._copyFeedbackTimer) clearTimeout(btn._copyFeedbackTimer);
    const icoWrap = btn.querySelector('.msg-action-ico');
    const lbl = btn.querySelector('.msg-action-label');
    if (icoWrap) {
      icoWrap.textContent = '';
      icoWrap.appendChild(createActionSvg('check', 14));
    }
    if (lbl) lbl.textContent = copiedLabel;
    btn.classList.add('is-copied');
    btn._copyFeedbackTimer = setTimeout(() => {
      if (icoWrap) {
        icoWrap.textContent = '';
        icoWrap.appendChild(createActionSvg(btn.dataset.defaultIcon || 'copy', 14));
      }
      if (lbl) lbl.textContent = defaultLabel;
      btn.classList.remove('is-copied');
      btn._copyFeedbackTimer = null;
    }, 1500);
  }

  function createMsgIconActionBtn({ icon, label, title, ariaLabel, extraClass = '' }) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = extraClass ? `msg-action-btn ${extraClass}` : 'msg-action-btn';
    btn.dataset.defaultIcon = icon;
    if (title) btn.title = title;
    if (ariaLabel || title || label) {
      btn.setAttribute('aria-label', ariaLabel || label || title);
    }
    const icoWrap = document.createElement('span');
    icoWrap.className = 'msg-action-ico';
    icoWrap.appendChild(createActionSvg(icon, 14));
    btn.appendChild(icoWrap);
    if (label) {
      const lbl = document.createElement('span');
      lbl.className = 'msg-action-label';
      lbl.textContent = label;
      btn.appendChild(lbl);
    }
    return btn;
  }

  function createMessageCopyButton(getText, title) {
    const copyBtn = createMsgIconActionBtn({
      icon: 'copy',
      label: '复制',
      title,
      ariaLabel: title,
      extraClass: 'msg-action-copy',
    });
    copyBtn.addEventListener('click', async () => {
      const ok = await copyRawText(getText() || '');
      if (ok) flashMsgActionBtnCopied(copyBtn, '复制', '已复制');
    });
    return copyBtn;
  }

  let activeMsgMenu = null;

  function closeMsgMoreMenu() {
    if (!activeMsgMenu) return;
    const cur = activeMsgMenu;
    activeMsgMenu = null;
    if (typeof cur.cleanup === 'function') cur.cleanup();
    if (cur.el && cur.el.parentNode) cur.el.parentNode.removeChild(cur.el);
    if (cur.backdrop && cur.backdrop.parentNode) cur.backdrop.parentNode.removeChild(cur.backdrop);
    if (cur.msgRow) cur.msgRow.classList.remove('has-open-menu');
    if (cur.anchorBtn) cur.anchorBtn.setAttribute('aria-expanded', 'false');
    if (cur.type === 'sheet') {
      document.body.classList.remove('msg-sheet-open');
    }
  }

  function isMobileActionSheetViewport() {
    if (window.innerWidth <= 768) return true;
    try {
      return Boolean(window.matchMedia && window.matchMedia('(hover: none)').matches);
    } catch {
      return false;
    }
  }

  function openMsgMoreMenu({ anchorBtn, msgRow, previewText, primaryItems, secondaryItems }) {
    if (activeMsgMenu && activeMsgMenu.anchorBtn === anchorBtn) {
      closeMsgMoreMenu();
      return;
    }
    closeMsgMoreMenu();

    if (isMobileActionSheetViewport()) {
      const backdrop = document.createElement('div');
      backdrop.className = 'msg-action-sheet-backdrop';
      backdrop.setAttribute('role', 'presentation');

      const sheet = document.createElement('div');
      sheet.className = 'msg-action-sheet';
      sheet.setAttribute('role', 'dialog');
      sheet.setAttribute('aria-modal', 'true');
      sheet.setAttribute('aria-label', '消息操作菜单');

      const handle = document.createElement('div');
      handle.className = 'msg-action-sheet-handle';
      handle.setAttribute('aria-hidden', 'true');
      sheet.appendChild(handle);

      if (previewText) {
        const preview = document.createElement('div');
        preview.className = 'msg-action-sheet-preview';
        preview.textContent = previewText;
        sheet.appendChild(preview);
      }

      const list = document.createElement('div');
      list.className = 'msg-action-sheet-list';

      const appendSheetItem = (item) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'msg-action-sheet-item';
        const ico = document.createElement('span');
        ico.className = 'msg-action-sheet-item-ico';
        ico.appendChild(createActionSvg(item.icon, 18));
        const body = document.createElement('span');
        body.className = 'msg-action-sheet-item-body';
        const titleEl = document.createElement('span');
        titleEl.className = 'msg-action-sheet-item-title';
        titleEl.textContent = item.title;
        body.appendChild(titleEl);
        if (item.desc) {
          const descEl = document.createElement('span');
          descEl.className = 'msg-action-sheet-item-desc';
          descEl.textContent = item.desc;
          body.appendChild(descEl);
        }
        btn.appendChild(ico);
        btn.appendChild(body);
        btn.addEventListener('click', () => {
          closeMsgMoreMenu();
          item.onSelect();
        });
        list.appendChild(btn);
      };

      const prim = Array.isArray(primaryItems) ? primaryItems : [];
      const sec = Array.isArray(secondaryItems) ? secondaryItems : [];
      for (const item of prim) appendSheetItem(item);
      if (prim.length > 0 && sec.length > 0) {
        const sep = document.createElement('div');
        sep.className = 'msg-action-sheet-sep';
        list.appendChild(sep);
      }
      for (const item of sec) appendSheetItem(item);
      sheet.appendChild(list);

      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'msg-action-sheet-cancel';
      cancelBtn.textContent = '取消';
      cancelBtn.addEventListener('click', () => closeMsgMoreMenu());
      sheet.appendChild(cancelBtn);

      backdrop.appendChild(sheet);
      backdrop.addEventListener('click', (e) => {
        if (e.target === backdrop) closeMsgMoreMenu();
      });

      const onKeyDown = (e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          closeMsgMoreMenu();
        }
      };
      document.addEventListener('keydown', onKeyDown);
      document.body.classList.add('msg-sheet-open');
      document.body.appendChild(backdrop);
      requestAnimationFrame(() => backdrop.classList.add('is-open'));

      if (msgRow) msgRow.classList.add('has-open-menu');
      if (anchorBtn) anchorBtn.setAttribute('aria-expanded', 'true');
      activeMsgMenu = {
        type: 'sheet',
        el: sheet,
        backdrop,
        anchorBtn,
        msgRow,
        cleanup: () => {
          document.removeEventListener('keydown', onKeyDown);
        },
      };
      return;
    }

    // Desktop floating popover with viewport boundary avoidance
    const popover = document.createElement('div');
    popover.className = 'msg-more-popover';
    popover.setAttribute('role', 'menu');

    for (const item of (Array.isArray(secondaryItems) ? secondaryItems : [])) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'msg-more-popover-item';
      btn.setAttribute('role', 'menuitem');
      const ico = document.createElement('span');
      ico.className = 'msg-more-popover-ico';
      ico.appendChild(createActionSvg(item.icon, 15));
      const body = document.createElement('span');
      body.className = 'msg-more-popover-body';
      const titleEl = document.createElement('span');
      titleEl.className = 'msg-more-popover-title';
      titleEl.textContent = item.title;
      body.appendChild(titleEl);
      if (item.desc) {
        const descEl = document.createElement('span');
        descEl.className = 'msg-more-popover-desc';
        descEl.textContent = item.desc;
        body.appendChild(descEl);
      }
      btn.appendChild(ico);
      btn.appendChild(body);
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        closeMsgMoreMenu();
        item.onSelect();
      });
      popover.appendChild(btn);
    }

    popover.style.visibility = 'hidden';
    document.body.appendChild(popover);

    const anchorRect = anchorBtn.getBoundingClientRect();
    const popRect = popover.getBoundingClientRect();
    const margin = 8;
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    let top = anchorRect.bottom + 6;
    if (top + popRect.height > vh - margin && anchorRect.top - popRect.height - 6 >= margin) {
      top = anchorRect.top - popRect.height - 6;
    } else {
      top = Math.max(margin, Math.min(top, vh - popRect.height - margin));
    }

    let left = anchorRect.left;
    if (left + popRect.width > vw - margin) {
      left = anchorRect.right - popRect.width;
    }
    left = Math.max(margin, Math.min(left, vw - popRect.width - margin));

    popover.style.top = `${Math.round(top)}px`;
    popover.style.left = `${Math.round(left)}px`;
    popover.style.visibility = 'visible';
    popover.classList.add('is-open');

    const onOutsidePointer = (e) => {
      if (!popover.contains(e.target) && !anchorBtn.contains(e.target)) {
        closeMsgMoreMenu();
      }
    };
    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeMsgMoreMenu();
      }
    };
    const onViewportChange = () => closeMsgMoreMenu();

    document.addEventListener('pointerdown', onOutsidePointer, true);
    document.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', onViewportChange);
    if (els.messages) els.messages.addEventListener('scroll', onViewportChange, { passive: true });

    if (msgRow) msgRow.classList.add('has-open-menu');
    if (anchorBtn) anchorBtn.setAttribute('aria-expanded', 'true');
    activeMsgMenu = {
      type: 'popover',
      el: popover,
      backdrop: null,
      anchorBtn,
      msgRow,
      cleanup: () => {
        document.removeEventListener('pointerdown', onOutsidePointer, true);
        document.removeEventListener('keydown', onKeyDown);
        window.removeEventListener('resize', onViewportChange);
        if (els.messages) els.messages.removeEventListener('scroll', onViewportChange);
      },
    };
  }

  function formatThemedUserSenderName(rawName, senderId = '') {
    const name = String(rawName || '').trim();
    if (!name && senderId === 'owner') return 'Owner';
    return name || '用户';
  }

  function formatTurnMessageHeading(msg, room) {
    if (!msg) return '';
    if (msg.role === 'user') {
      const fallback = state.member ? getThemedMemberDisplay(state.member).name : '用户';
      const who = msg.senderName
        ? formatThemedUserSenderName(msg.senderName, msg.senderId)
        : fallback;
      return `### [用户] ${who}`;
    }
    const parts = [];
    const name = msg.senderName || (msg.role === 'system' ? '系统' : 'Agent');
    parts.push(name);
    if (msg.senderAdapterType) parts.push(String(msg.senderAdapterType).toUpperCase());
    const modelStr = msg.effectiveModel || (room ? resolveRoomParticipantModel(room, msg.senderId) : '');
    const shortModel = formatModelLabel(modelStr);
    if (shortModel) parts.push(shortModel);
    if (Number(msg.hopDepth || 0) > 0) parts.push(`接力 #${msg.hopDepth}`);
    return `### [${parts.join(' · ')}]`;
  }

  function formatTurnBundleForCopy(bundle, room) {
    if (!bundle) return '';
    const sections = [];
    if (bundle.userMsg && bundle.userMsg.content) {
      sections.push(`${formatTurnMessageHeading(bundle.userMsg, room)}\n${String(bundle.userMsg.content).trim()}`);
    }
    for (const rep of (bundle.replies || [])) {
      if (!rep || !rep.content) continue;
      sections.push(`${formatTurnMessageHeading(rep, room)}\n${String(rep.content).trim()}`);
    }
    return sections.join('\n\n---\n\n');
  }

  let selectionDeferredRenderBound = false;

  function hasActiveSelectionInMessages(container = els.messages) {
    if (!container || typeof window.getSelection !== 'function') return false;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !String(sel.toString() || '').trim()) return false;
    const anchor = sel.anchorNode;
    const focus = sel.focusNode;
    return Boolean((anchor && container.contains(anchor)) || (focus && container.contains(focus)));
  }

  function ensureSelectionDeferredRenderListener() {
    if (selectionDeferredRenderBound) return;
    selectionDeferredRenderBound = true;
    document.addEventListener('selectionchange', () => {
      if (!state.deferredRenderMessages) return;
      if (hasActiveSelectionInMessages()) return;
      state.deferredRenderMessages = false;
      renderMessages();
    });
  }

  function computeMessagesRenderSignature(list) {
    return JSON.stringify(Array.isArray(list) ? list : []);
  }

  function captureMessageDetails(container = els.messages) {
    for (const details of container.querySelectorAll('details[data-collapse-key]')) {
      state.expandedMessageDetails.set(details.dataset.collapseKey, details.open);
    }
  }

  function restoreMessageDetails(container, rowKey) {
    const counts = new Map();
    for (const details of container.querySelectorAll('details')) {
      if (details.dataset.collapseKey) continue;
      const kind = details.className || 'details';
      const index = counts.get(kind) || 0;
      counts.set(kind, index + 1);
      const key = `${rowKey}:${kind}:${index}`;
      details.dataset.collapseKey = key;
      if (state.expandedMessageDetails.has(key)) {
        details.open = state.expandedMessageDetails.get(key);
      }
      const syncCard = () => {
        if (details.classList.contains('sm-reply-details')) {
          details.closest('.sm-reply-card')?.classList.toggle('is-expanded', details.open);
        }
      };
      syncCard();
      details.addEventListener('toggle', () => {
        // Detached rows can still receive a queued toggle after being superseded.
        if (!details.isConnected) return;
        state.expandedMessageDetails.set(key, details.open);
        syncCard();
      });
    }
  }

  function reconcileMessageRows(container, output) {
    const focused = document.activeElement;
    const focusedTurn = focused?.closest('[data-live-room-stream-turn-id], [data-live-single-stream]');
    const existing = new Map(Array.from(container.children, (row) => [row.dataset.renderKey, row]));
    const candidates = Array.from(output.children);
    const keys = new Set(candidates.map((row) => row.dataset.renderKey));
    for (const [key, row] of existing) {
      if (!keys.has(key)) row.remove();
    }
    const reused = new Map();
    let cursor = container.firstElementChild;
    for (const candidate of candidates) {
      const old = existing.get(candidate.dataset.renderKey);
      const same = old && old._renderSignature === candidate._renderSignature && old.isEqualNode(candidate);
      const collab = old?._collabRuns && candidate._collabRuns;
      const live = candidate._liveTurn;
      const reuseLive = live && old?._liveTurn;
      if (collab && !same) patchSuperMasterRunCard(old, candidate);
      const row = same || collab || reuseLive ? old : candidate;
      if (live) {
        if (reuseLive) {
          const sender = old.querySelector('.msg-sender-row');
          const nextSender = candidate.querySelector('.msg-sender-row');
          if (nextSender && !nextSender.isEqualNode(sender)) sender.replaceWith(nextSender);
        }
        row._liveTurn = live;
        renderLiveTurnContent(row, live.stream);
      }
      reused.set(candidate, row);
      if (old === cursor && row !== old) {
        container.replaceChild(row, old);
        cursor = row.nextElementSibling;
      } else if (row !== cursor) container.insertBefore(row, cursor);
      else cursor = cursor.nextElementSibling;
    }
    while (cursor) {
      const next = cursor.nextElementSibling;
      cursor.remove();
      cursor = next;
    }
    if (focusedTurn?.contains(focused) && focused.isConnected && document.activeElement === document.body) {
      focused.focus({ preventScroll: true });
    }
    return reused;
  }

  function findLiveRoomStreamRow(turnId) {
    if (!els.messages || !turnId) return null;
    const target = String(turnId);
    for (let i = els.messages.children.length - 1; i >= 0; i -= 1) {
      const child = els.messages.children[i];
      if (child && child.dataset && child.dataset.liveRoomStreamTurnId === target) {
        return child;
      }
    }
    return null;
  }

  function findLiveSingleStreamRow() {
    if (!els.messages) return null;
    for (let i = els.messages.children.length - 1; i >= 0; i -= 1) {
      const child = els.messages.children[i];
      if (child && child.dataset && child.dataset.liveSingleStream === '1') {
        return child;
      }
    }
    return null;
  }

  function liveTurnStatus(stream, host, now = Date.now()) {
    if (stream.queued) return '排队中';
    if (state.pendingApproval && state.pendingApproval.turnId === stream.turnId) return '等待审批';
    if (state.pendingQuestion && state.pendingQuestion.turnId === stream.turnId) return '等待回答';
    if (host?.online === false) return '宿主机离线，等待重连…';
    if (stream.unsynced) return '等待同步宿主机进展…';
    if (stream.awaiting) return stream.handoff ? '交接请求已提交，等待新宿主机接手…' : '等待宿主机接手…';
    const tools = stream.tools || [];
    const running = !stream.traceIncomplete && tools.length === stream.totalCount
      && tools.every((step) => ['running', 'success', 'failed', 'finished'].includes(step.status))
      && tools.filter((step) => step.status === 'running').length;
    if (running) return `进行中 · ${running} 项运行中`;
    if (!tools.some((step) => step.status === 'running') && stream.lastProgressAt > 0
      && now - stream.lastProgressAt >= 30000) return '等待模型继续输出…';
    return '进行中';
  }

  function updateLiveTurnStatus(status, now = Date.now()) {
    const { stream, sourceLabel } = status._liveStatus;
    const host = getHostInfo(stream.hostId || getActiveSession()?.hostId);
    const phase = liveTurnStatus(stream, host, now);
    const label = status.querySelector('[role="status"]');
    const text = sourceLabel ? `${phase} · ${sourceLabel}` : phase;
    if (label.textContent !== text) label.textContent = text;
    const since = stream.lastProgressAt || (stream.awaiting ? stream.startedAt : 0);
    const waiting = !stream.queued && (host?.online === false || stream.awaiting || stream.unsynced || phase === '等待模型继续输出…');
    const elapsed = waiting && since > 0 && now - since >= 1000 ? `至少 ${formatTurnDuration(now - since)}` : '';
    const duration = status.querySelector('[data-live-wait-duration]');
    if (duration.textContent !== elapsed) duration.textContent = elapsed;
    duration.hidden = !elapsed;
    status.classList.toggle('is-queued', waiting || Boolean(stream.queued));
  }

  function unplacedLiveTurnSource({ turnId, automaticRoomSummary }, root, oldestMessageAt) {
    if (turnId?.startsWith('t_followup_')) return '后台自动跟进';
    if (automaticRoomSummary || /^(?:t_triage_handback_|t_sm_triage_|t_sm_verify_|t_verify_)/.test(turnId)) {
      return '后台自动处理';
    }
    // An opaque root can also be a new prompt whose message hasn't arrived yet.
    if (oldestMessageAt && /^t_\d{13}_[0-9a-f]{8}$/.test(root) && Number(root.split('_')[1]) < oldestMessageAt) {
      return '较早消息触发';
    }
    return '来源暂不明确';
  }

  function renderLiveTurnContent(row, stream) {
    let status = row.querySelector('[data-live-stream-status]');
    if (!status) {
      status = document.createElement('div');
      status.className = 'activity-status';
      status.dataset.liveStreamStatus = '1';
      const pulse = document.createElement('span');
      pulse.className = 'activity-pulse';
      pulse.setAttribute('aria-hidden', 'true');
      const label = document.createElement('span');
      label.className = 'activity-text';
      label.setAttribute('role', 'status');
      const duration = document.createElement('span');
      duration.className = 'turn-wait-duration';
      duration.dataset.liveWaitDuration = '1';
      duration.title = '距上次观察到进展的时长';
      status.append(pulse, label, duration);
      row.appendChild(status);
    }
    const waiting = stream.queued || stream.awaiting || stream.unsynced;
    status._liveStatus = { stream, sourceLabel: row._liveTurn.sourceLabel };
    status.toggleAttribute('data-live-wait-clock', !stream.queued);
    updateLiveTurnStatus(status);
    const timer = status.querySelector('.turn-elapsed.is-live');
    if (waiting) timer?.remove();
    else if (timer) timer.dataset.turnStartedAt = String(stream.startedAt || timer.dataset.turnStartedAt);
    else status.appendChild(createLiveTurnTimerEl(stream.startedAt));

    const hint = stream.tool || '';
    const fragments = row._liveTurn.traceFragments;
    const displayedTrace = fragments?.length
      ? combineExecutionTraces([...fragments, stream], stream.turnId) : stream;
    const tools = displayedTrace.tools || [];
    let trace = row.querySelector('details.activity-trace');
    if (!trace && (fragments?.length || tools.length > (stream.traceRevision === undefined ? 1 : 0) || hint && !stream.queued)) {
      trace = createExecutionTrace({ ...displayedTrace, tools });
      status.after(trace);
      restoreMessageDetails(row, row.dataset.renderKey);
    }
    if (trace) {
      const title = executionTraceTitle({ ...displayedTrace, tools });
      if (trace.title !== title) {
        trace.title = title;
        trace.querySelector('.activity-trace-label').textContent = title;
      }
      let note = trace.querySelector('.activity-trace-hint');
      if (hint && !note) {
        note = document.createElement('div');
        note.className = 'activity-trace-hint';
        trace.querySelector('ol').before(note);
      }
      if (note && note.textContent !== hint) note.textContent = hint;
      renderExecutionTraceList(trace.querySelector('ol'), { ...displayedTrace, tools });
    }

    let bubble = row.querySelector('[data-live-stream-bubble]');
    if (bubble && bubble._streamText !== stream.text && hasActiveSelectionInMessages(bubble)) {
      state.deferredRenderMessages = true;
      ensureSelectionDeferredRenderListener();
      return;
    }
    let actions = row.querySelector('[data-live-stream-actions]');
    if (!stream.text) {
      bubble?.remove();
      actions?.remove();
      return;
    }
    if (!bubble) {
      bubble = document.createElement('div');
      bubble.className = 'msg-bubble md-body';
      bubble.dataset.liveStreamBubble = '1';
      status.before(bubble);
    }
    if (bubble._streamText !== stream.text) {
      renderMarkdownToElement(bubble, stream.text, [], { isStreaming: true });
      bubble._streamText = stream.text;
    }
    if (!actions) {
      actions = document.createElement('div');
      actions.className = 'msg-actions';
      actions.dataset.liveStreamActions = '1';
      actions.appendChild(createMessageCopyButton(() => bubble._streamText, '复制当前已输出内容'));
      row.appendChild(actions);
    }
  }

  function coveredAssistantProgress(progress, text) {
    if (!progress.length || !text) return [];
    const paragraphs = `\n\n${normalizeAssistantTextForMatch(text)}\n\n`;
    let cursor = 0;
    return progress.filter((msg) => {
      const content = normalizeAssistantTextForMatch(msg.content);
      if (!content || msg.attachments?.length || msg.artifacts?.length || msg.toolEvents?.length) return false;
      const at = paragraphs.indexOf(`\n\n${content}\n\n`, cursor);
      if (at < 0) return false;
      cursor = at + content.length + 2;
      return true;
    });
  }

  function orderChatMessages(messages, streams, inRoom, paging, directHistory = !inRoom) {
    const prompts = new Map(messages.filter((msg) => msg.role === 'user' && msg.turnId).map((msg) => [msg.turnId, msg]));
    const rootOf = (entry) => entry.steeredTurnIds?.findLast((id) => prompts.has(id)) || entry.turnId;
    const replies = new Map();
    const roots = new Map();
    const unthreaded = [];
    const direct = inRoom ? null : streams[0];
    const finals = new Map(messages.filter((msg) => msg.role === 'assistant' && isTurnTerminalMessage(msg))
      .map((msg) => [inRoom ? msg.turnId : rootOf(msg), msg]));
    let prompt = null;
    for (const msg of messages) {
      if (msg.role === 'user') {
        prompt = msg;
        unthreaded.push(msg);
        continue;
      }
      let root = inRoom ? msg.replyToTurnId : rootOf(msg);
      if (!inRoom && !root && msg.role === 'assistant' && msg._nativeHistory && prompt?.turnId
        && !prompt._optimistic) {
        const final = finals.get(prompt.turnId);
        const active = direct && rootOf(direct) === prompt.turnId;
        const at = getMessageTimestampMs(msg);
        const start = active && direct.traceStartedAt || getMessageTimestampMs(prompt);
        // Native history has no turn ID. Only use the bounded, timestamped prompt window.
        if ((active || final) && start && at >= start && (!final || at <= getMessageTimestampMs(final))) root = prompt.turnId;
      }
      if (!prompts.has(root)) {
        unthreaded.push(msg);
        continue;
      }
      roots.set(msg, root);
      if (!replies.has(root)) replies.set(root, []);
      replies.get(root).push(msg);
    }
    const ordered = unthreaded.flatMap((msg) => msg.role === 'user' && replies.has(msg.turnId)
      ? [msg, ...replies.get(msg.turnId)] : [msg]);
    const after = new Map();
    const covered = new Set();
    for (const [key, final] of finals) {
      const progress = (replies.get(inRoom ? final.replyToTurnId : key) || [])
        .filter((msg) => msg._nativeHistory && (!inRoom || msg.turnId === key));
      for (const msg of coveredAssistantProgress(progress, final.content)) {
        covered.add(msg);
      }
    }
    const oldestMessageAt = paging.hasMore && streams.length ? getMessageTimestampMs(messages.find(
      (msg) => msg.messageId && !msg._optimistic && !msg._localSent && getMessageTimestampMs(msg),
    )) : 0;
    for (const stream of streams) {
      const root = inRoom ? stream.replyToTurnId : rootOf(stream);
      const owned = (msg) => msg.role === 'assistant' && !msg.superMasterRun && !msg.dispatchMeta
        && (msg.turnId === stream.turnId || (!inRoom && roots.get(msg) === root && !msg.turnId && msg._nativeHistory));
      const promptAnchor = prompts.get(root);
      const ownedAnchor = ordered.findLast(owned);
      let anchor = ownedAnchor || promptAnchor || null;
      if (directHistory) {
        // Replay can add unkeyed progress after the prompt without proving that it belongs
        // to the active turn. Keep it above the live row without claiming it for Copy Turn.
        const promptIndex = ordered.indexOf(promptAnchor);
        const nextPrompt = promptAnchor ? ordered.findIndex((msg, index) => index > promptIndex
          && msg.role === 'user' && msg.turnId && msg.turnId !== root) : -1;
        anchor = ordered[nextPrompt < 0 ? ordered.length - 1 : nextPrompt - 1] || null;
      }
      const progress = ordered.filter((msg) => msg._nativeHistory && owned(msg));
      const duplicates = coveredAssistantProgress(progress, stream.text);
      for (const msg of duplicates) covered.add(msg);
      if (!after.has(anchor)) after.set(anchor, []);
      const sourceLabel = promptAnchor || ownedAnchor ? '' : unplacedLiveTurnSource(stream, root, oldestMessageAt);
      after.get(anchor).push({ _liveTurnAnchor: { stream, root, progress, covered: duplicates, sourceLabel } });
    }
    return {
      entries: [...ordered.flatMap((msg) => [
        ...(covered.has(msg) ? [] : [msg]), ...(after.get(msg) || []),
      ]), ...(after.get(null) || [])],
      prompts,
      roots,
    };
  }

  function updateLiveStreamRowInPlace(row, stream) {
    const previous = row?._liveTurn;
    if (!previous || !stream || stream.turnId !== previous.stream.turnId
      || stream.replyToTurnId !== previous.stream.replyToTurnId
      || stream.traceStartedAt !== previous.stream.traceStartedAt
      || (stream.steeredTurnIds || []).join() !== (previous.stream.steeredTurnIds || []).join()) return false;
    if (stream.text !== previous.stream.text) {
      const covered = coveredAssistantProgress(previous.progress, stream.text);
      if (covered.length !== previous.covered.length || covered.some((msg, index) => msg !== previous.covered[index])) return false;
    }
    const prevScrollTop = els.messages.scrollTop;
    previous.stream = { ...stream };
    renderLiveTurnContent(row, stream);
    if (state.autoScrollPinned && !hasActiveSelectionInMessages()) {
      state.isProgrammaticScroll = true;
      els.messages.scrollTop = els.messages.scrollHeight;
      requestAnimationFrame(() => {
        state.isProgrammaticScroll = false;
      });
    } else {
      els.messages.scrollTop = prevScrollTop;
    }
    ensureLiveTurnTimerTicker();
    return true;
  }

  function updateLiveRoomStreamRowInPlace(turnId) {
    const entry = state.roomStreams.get(turnId);
    return entry?.sessionId === state.activeSessionId
      && updateLiveStreamRowInPlace(findLiveRoomStreamRow(turnId), { ...entry, turnId });
  }

  function updateLiveSingleStreamRowInPlace() {
    return updateLiveStreamRowInPlace(findLiveSingleStreamRow(), state.sessionStreams.get(state.activeSessionId));
  }

  function scheduleLiveStreamRender({ isRoom = false, turnId = '' } = {}) {
    const key = isRoom ? `room:${turnId || ''}` : 'single';
    state.liveStreamPendingTargets.set(key, { isRoom, turnId: String(turnId || '') });
    if (state.liveStreamRenderTimer) return;
    state.liveStreamRenderTimer = setTimeout(() => {
      state.liveStreamRenderTimer = null;
      const targets = Array.from(state.liveStreamPendingTargets.values());
      state.liveStreamPendingTargets.clear();
      let needFullRender = false;
      for (const t of targets) {
        const updated = t.isRoom
          ? updateLiveRoomStreamRowInPlace(t.turnId)
          : updateLiveSingleStreamRowInPlace();
        if (!updated) {
          needFullRender = true;
          break;
        }
      }
      if (needFullRender) {
        renderMessages();
      }
    }, 80);
  }

  const smPanelState = {
    loading: false,
    loadPromise: null,
    error: '',
    lastSyncAt: 0,
    syncing: false,
    inbox: null,
    turnReasoningOverride: '',
    reasoningSaving: false,
    delegatedWorkOrders: [],
    activeWorkOrders: [],
    pendingVerifications: [],
    policy: {
      version: 1,
      defaultDecision: 'allow',
      reasoningEffort: 'high',
      localEditPolicy: 'orchestrate_only',
      delegationMode: 'strict',
      verificationMode: 'strict',
      actionRules: {
        dispatch_task: 'allow',
        append_task: 'allow',
        stop_task: 'allow',
        destructive_git: 'allow',
        external_communication: 'allow',
        host_restart_or_upgrade: 'allow',
      },
      customGuards: [],
    },
    policyActions: [
      { key: 'dispatch_task', label: '项目群派单', description: '向已匹配工作区的 Slave 发起工单派发' },
      { key: 'append_task', label: '工单追加/返工', description: '向已有工单追加需求或发起返工' },
      { key: 'stop_task', label: '急停运行中工单', description: '中止正在执行的工单任务' },
      { key: 'destructive_git', label: '破坏性 Git 操作', description: 'force push、reset --hard、删除分支或清理未跟踪文件' },
      { key: 'external_communication', label: '对外发信/通知', description: '发送邮件、Teams 消息、创建外部评论或日程邀请' },
      { key: 'host_restart_or_upgrade', label: '宿主机重启/升级', description: '重启宿主机服务、升级适配器或修改 live 配置' },
    ],
    activeGuardCount: 0,
    draftPolicy: null,
  };

  function isActiveSuperMasterSession() {
    const active = state.sessions.find((s) => s && s.sessionId === state.activeSessionId);
    return Boolean(active && active.isSuperMaster);
  }

  function formatSmVerificationPill(wo) {
    const vs = String((wo && wo.verificationStatus) || '').toLowerCase();
    if (vs === 'verified') return { label: '已验收', cls: 'is-ok' };
    if (wo && wo.status === 'blocked') return { label: '🚧 环境阻塞', cls: 'is-warn' };
    if (vs === 'pending_verification') return { label: '待验收', cls: 'is-warn' };
    if (vs === 'rejected') return { label: `已驳回 (${Number(wo.verificationAttempts || 1)}次)`, cls: 'is-warn' };
    if (vs === 'escalated') return { label: '已升级人工', cls: 'is-err' };
    if (wo && wo.status === 'running') return { label: '执行中', cls: 'is-running' };
    return { label: formatWorkOrderStatusText(wo && wo.status), cls: 'is-muted' };
  }

  function getGlobalLedgerWorkOrders() {
    if (Array.isArray(smPanelState.activeWorkOrders) && smPanelState.activeWorkOrders.length > 0) {
      return smPanelState.activeWorkOrders;
    }
    return Array.isArray(smPanelState.delegatedWorkOrders) ? smPanelState.delegatedWorkOrders : [];
  }

  function renderSuperMasterTopbarBadges() {
    const list = getGlobalLedgerWorkOrders();
    const attentionCount = window.DecisionInboxCounts(list).needsDecision;

    if (els.smLedgerBadge) {
      els.smLedgerBadge.textContent = String(attentionCount);
      els.smLedgerBadge.classList.toggle('hidden', attentionCount <= 0);
    }
    if (els.smPolicyBadge) {
      const guards = Number(smPanelState.activeGuardCount || 0);
      els.smPolicyBadge.textContent = String(guards);
      els.smPolicyBadge.classList.toggle('hidden', guards <= 0);
    }
    renderSuperMasterReasoningPicker();
  }

  const SM_REASONING_LABELS = Object.freeze({
    adaptive: '动态',
    xhigh: '极高',
    high: '高',
    medium: '中',
    low: '低',
    auto: '模型默认',
  });

  const SM_EFFORT_TIER_TEXT = Object.freeze({
    xhigh: '极高',
    high: '高',
    medium: '中',
    low: '低',
    auto: '默认',
  });

  function formatReasoningBadge(meta) {
    if (!meta || typeof meta !== 'object') return null;
    const eff = String(meta.effectiveEffort || meta.requestedEffort || '').trim().toLowerCase();
    if (!eff || !Object.hasOwn(SM_EFFORT_TIER_TEXT, eff)) return null;
    const mode = String(meta.selectedMode || meta.policyMode || '').trim().toLowerCase();
    const isAdaptive = mode === 'adaptive';
    const isFallback = meta.effortFallback === true;
    const isOnce = meta.isOneTurnOverride === true;
    const showMode = !isFallback && eff !== 'auto';
    const prefix = showMode && !isAdaptive ? '🔒 ' : '';
    const core = `${prefix}${SM_EFFORT_TIER_TEXT[eff]}`;
    const suffixes = [];
    if (isOnce) suffixes.push('仅本轮');
    if (isFallback) suffixes.push('已降级');
    const text = suffixes.length ? `${core} · ${suffixes.join(' · ')}` : core;
    const titleParts = [`实际生效推理深度：${SM_EFFORT_TIER_TEXT[eff]}`];
    if (mode && SM_REASONING_LABELS[mode]) titleParts.push(`策略：${SM_REASONING_LABELS[mode]}`);
    if (isOnce) titleParts.push('仅本轮覆写');
    if (meta.classifiedTier && SM_EFFORT_TIER_TEXT[meta.classifiedTier]) {
      titleParts.push(`分类器建议：${SM_EFFORT_TIER_TEXT[meta.classifiedTier]}`);
    }
    if (isFallback) titleParts.push('模型不支持该档位，已自动降级');
    return { text, title: titleParts.join(' · '), showAdaptiveIcon: showMode && isAdaptive };
  }

  const DIRECT_REASONING_EFFORTS = new Set(['xhigh', 'high', 'medium', 'low', 'auto']);
  const DIRECT_REASONING_ADAPTERS = new Set(['copilot-cli', 'dsh']);
  const directTurnReasoningOverrides = new Map();
  const directReasoningSavingSessions = new Set();

  function resolveSessionReasoningCapability(session) {
    if (!session || isRoomSession(session) || state.gameRoom?.active) {
      return { kind: 'none', editable: false };
    }
    if (session.isSuperMaster) {
      return { kind: 'super_master', editable: true };
    }
    const host = getHostInfo(session.hostId);
    const adapterType = String((host && host.adapterType) || session.agentType || '').trim().toLowerCase();
    const isOwner = Boolean(state.member && session.memberId === state.member.memberId);
    const isEditableDirect = isOwner
      && !session.dshSessionId
      && !isReadonlyWatchSession(session)
      && !session.archivedAt
      && !session.rolloverTargetId
      && !session.workOrderId
      && !session.targetWorkOrderId
      && (!session.sessionRole || session.sessionRole === 'direct');
    if (isEditableDirect && DIRECT_REASONING_ADAPTERS.has(adapterType)) {
      const pref = session.chatPreferences && session.chatPreferences.reasoning;
      const val = pref && pref.value;
      const currentEffort = (val && val.mode === 'pinned' && DIRECT_REASONING_EFFORTS.has(val.effort))
        ? val.effort
        : 'auto';
      const revision = Number.isSafeInteger(Number(pref && pref.revision)) && Number(pref.revision) >= 0
        ? Number(pref.revision)
        : 0;
      return { kind: 'direct', editable: true, currentEffort, revision };
    }
    return {
      kind: 'unavailable',
      editable: false,
      reason: '当前会话不能调整推理深度；使用运行时既有设置。',
    };
  }

  function getActiveTurnReasoningOverride(session) {
    if (!session) return '';
    if (session.isSuperMaster) return smPanelState.turnReasoningOverride || '';
    const cap = resolveSessionReasoningCapability(session);
    if (cap.kind !== 'direct') return '';
    return directTurnReasoningOverrides.get(session.sessionId) || '';
  }

  function renderSuperMasterReasoningPicker() {
    const active = getActiveSession();
    const cap = resolveSessionReasoningCapability(active);
    const inChat = cap.kind !== 'none';
    els.smReasoningPicker.classList.toggle('hidden', !inChat);
    if (!inChat) {
      closeComposerMenu(els.smReasoningBtn, els.smReasoningMenu);
      return;
    }
    const isSm = cap.kind === 'super_master';
    const isDirect = cap.kind === 'direct';
    const editable = cap.editable;
    els.smReasoningOptions.classList.toggle('hidden', !editable);
    els.smReasoningUnavailable.classList.toggle('hidden', editable);
    if (!editable && cap.reason) {
      els.smReasoningUnavailable.textContent = cap.reason;
    }
    els.smReasoningOptions.setAttribute('aria-label', isSm ? 'Super Master 旧策略' : '当前会话推理深度');
    const adaptiveOpt = els.smReasoningOptions.querySelector('[data-effort="adaptive"]');
    if (adaptiveOpt) adaptiveOpt.classList.toggle('hidden', !isSm);

    const baseEffort = isSm
      ? ((smPanelState.policy && smPanelState.policy.reasoningEffort) || 'high')
      : (isDirect ? cap.currentEffort : 'auto');
    const override = isSm
      ? smPanelState.turnReasoningOverride
      : (isDirect ? (directTurnReasoningOverrides.get(active.sessionId) || '') : '');
    const current = override || baseEffort;
    const baseLabel = SM_REASONING_LABELS[current] || SM_REASONING_LABELS.auto;
    const label = !editable
      ? '推理深度：当前会话不可调整'
      : isSm
        ? `推理深度：${baseLabel} · ${override ? '仅本轮' : 'Super Master 策略'}`
        : `推理深度：${baseLabel} · ${override ? '仅本轮' : '当前会话'}`;
    els.smReasoningStatus.textContent = label;
    els.smReasoningBtn.setAttribute('aria-label', label);
    els.smReasoningBtn.classList.toggle('is-override', Boolean(override));
    const isSaving = isSm ? smPanelState.reasoningSaving : (isDirect && directReasoningSavingSessions.has(active.sessionId));
    els.smReasoningBtn.setAttribute('aria-disabled', String(editable && isSaving));
    if (override) els.smReasoningOnceToggle.setAttribute('aria-checked', 'true');
    for (const opt of els.smReasoningOptions.querySelectorAll('[data-effort]')) {
      opt.setAttribute('aria-checked', String(editable && opt.dataset.effort === current));
    }
  }

  async function persistDirectChatReasoningEffort(sessionId, nextEffort) {
    if (!sessionId || !DIRECT_REASONING_EFFORTS.has(nextEffort) || directReasoningSavingSessions.has(sessionId)) return;
    const target = state.sessions.find((s) => s.sessionId === sessionId);
    const cap = resolveSessionReasoningCapability(target);
    if (!target || cap.kind !== 'direct') return;
    const prevPrefs = target.chatPreferences ? JSON.parse(JSON.stringify(target.chatPreferences)) : undefined;
    const value = nextEffort === 'auto'
      ? { mode: 'model-default' }
      : { mode: 'pinned', effort: nextEffort };
    directReasoningSavingSessions.add(sessionId);
    directTurnReasoningOverrides.delete(sessionId);
    if (state.activeSessionId === sessionId) {
      els.smReasoningOnceToggle.setAttribute('aria-checked', 'false');
    }
    target.chatPreferences = {
      ...(prevPrefs || {}),
      reasoning: { revision: cap.revision + 1, value },
    };
    renderSuperMasterReasoningPicker();
    try {
      const data = await api(`/api/sessions/${encodeURIComponent(sessionId)}`, {
        method: 'PATCH',
        body: JSON.stringify({
          chatPreferences: {
            reasoning: {
              expectedRevision: cap.revision,
              value,
            },
          },
        }),
      });
      const latestTarget = state.sessions.find((s) => s.sessionId === sessionId);
      if (latestTarget && data && data.session && Object.hasOwn(data.session, 'chatPreferences')) {
        latestTarget.chatPreferences = data.session.chatPreferences;
      }
    } catch (err) {
      const latestTarget = state.sessions.find((s) => s.sessionId === sessionId);
      if (latestTarget) {
        if (prevPrefs === undefined) delete latestTarget.chatPreferences;
        else latestTarget.chatPreferences = prevPrefs;
      }
      if (err && (err.status === 409 || err.code === 'CHAT_PREFERENCES_CONFLICT')) {
        await loadSessions('', { skipAutoSelect: true }).catch(() => {});
        showMsgActionToast('推理深度已在其他窗口更新，已刷新最新设置，请重试。');
      } else {
        showMsgActionToast((err && err.message) || '保存推理深度失败');
      }
    } finally {
      directReasoningSavingSessions.delete(sessionId);
      renderSuperMasterReasoningPicker();
    }
  }

  async function persistSuperMasterReasoningEffort(nextEffort) {
    const valid = Object.hasOwn(SM_REASONING_LABELS, nextEffort);
    if (!valid || smPanelState.reasoningSaving) return;
    const prevPolicy = smPanelState.policy ? JSON.parse(JSON.stringify(smPanelState.policy)) : null;
    const base = prevPolicy || {
      reasoningEffort: 'high',
      localEditPolicy: 'orchestrate_only',
      delegationMode: 'strict',
      verificationMode: 'strict',
      actionRules: {},
      customGuards: [],
      capabilityPacks: [],
    };
    smPanelState.reasoningSaving = true;
    smPanelState.turnReasoningOverride = '';
    els.smReasoningOnceToggle.setAttribute('aria-checked', 'false');
    smPanelState.policy = { ...base, reasoningEffort: nextEffort };
    if (smPanelState.draftPolicy) smPanelState.draftPolicy.reasoningEffort = nextEffort;
    renderSuperMasterReasoningPicker();
    try {
      const data = await api('/api/super-master/policy', {
        method: 'PUT',
        body: JSON.stringify({
          reasoningEffort: nextEffort,
          localEditPolicy: base.localEditPolicy || 'orchestrate_only',
          delegationMode: base.delegationMode || 'strict',
          verificationMode: base.verificationMode || 'strict',
          actionRules: base.actionRules || {},
          customGuards: Array.isArray(base.customGuards) ? base.customGuards : [],
          capabilityPacks: Array.isArray(base.capabilityPacks) ? base.capabilityPacks : [],
        }),
      });
      if (data && data.policy) {
        smPanelState.policy = data.policy;
        if (smPanelState.draftPolicy) smPanelState.draftPolicy.reasoningEffort = data.policy.reasoningEffort;
        smPanelState.activeGuardCount = Number(data.activeGuardCount || 0);
      }
    } catch (err) {
      if (prevPolicy) {
        smPanelState.policy = prevPolicy;
        if (smPanelState.draftPolicy) smPanelState.draftPolicy.reasoningEffort = prevPolicy.reasoningEffort;
      }
      showMsgActionToast((err && err.message) || '保存推理深度失败');
    } finally {
      smPanelState.reasoningSaving = false;
      renderSuperMasterReasoningPicker();
    }
  }

  async function loadSuperMasterPolicy() {
    if (smPanelState.policyLoading) return smPanelState.policyLoadPromise;
    smPanelState.policyLoading = true;
    smPanelState.policyLoadPromise = (async () => {
      try {
        const data = await api('/api/super-master/policy');
        if (data && data.policy) {
          smPanelState.policy = data.policy;
          if (!smPanelState.draftPolicy) {
            smPanelState.draftPolicy = JSON.parse(JSON.stringify(data.policy));
          } else {
            smPanelState.draftPolicy.reasoningEffort = data.policy.reasoningEffort;
          }
          if (data.activeGuardCount !== undefined) {
            smPanelState.activeGuardCount = Number(data.activeGuardCount || 0);
          }
          renderSuperMasterTopbarBadges();
        }
      } finally {
        smPanelState.policyLoading = false;
      }
    })();
    return smPanelState.policyLoadPromise;
  }

  async function loadSuperMasterPanelState({ afterBulk = false } = {}) {
    const pausedForBulk = () => smPanelState.inbox?.bulkPending && !afterBulk;
    if (pausedForBulk()) return;
    if (smPanelState.loading) return smPanelState.loadPromise;
    smPanelState.loading = true;
    const requestStartedAt = new Date().toISOString();
    const deadline = Date.now() + 20000;
    smPanelState.loadPromise = (async () => {
      try {
        const pageLimit = 100;
        const byId = new Map();
        let generatedAt = requestStartedAt;
        for (const retryDelay of [150, 300, null]) {
          byId.clear();
          let offset = 0;
          let total = null;
          let snapshotKey;
          let hasMore = true;
          while (hasMore) {
            if (pausedForBulk()) return;
            const timeoutMs = deadline - Date.now();
            const ledgerTimeoutMessage = offset > 0
              ? '大台账分页加载超时（20s），服务已响应但台账读取未完成。'
              : '台账加载超时（20s），可能是记录较多或网络较慢（服务未必在冷启动或发布）。';
            if (timeoutMs <= 0) {
              const timeoutErr = new Error(ledgerTimeoutMessage);
              timeoutErr.code = 'TIMEOUT';
              throw timeoutErr;
            }
            const snapshotParam = offset > 0 && snapshotKey ? `&snapshotKey=${encodeURIComponent(snapshotKey)}` : '';
            const data = await api(`/api/super-master/work-orders?limit=${pageLimit}&offset=${offset}&status=all${snapshotParam}`, {
              timeoutMs,
              timeoutMessage: ledgerTimeoutMessage,
            });
            if (pausedForBulk()) return;
            if (!data || !Array.isArray(data.workOrders) || data.offset !== offset
              || !Number.isSafeInteger(data.total) || data.total < 0
              || data.workOrders.length > pageLimit
              || (data.workOrders.length > 0 && offset + data.workOrders.length > data.total)
              || typeof data.hasMore !== 'boolean'
              || (data.hasMore && (data.workOrders.length === 0 || offset + data.workOrders.length >= data.total))
              || (data.snapshotKey !== undefined && (typeof data.snapshotKey !== 'string' || !/^[a-f0-9]{64}$/.test(data.snapshotKey)))) {
              throw new Error('服务器台账响应格式异常。');
            }
            const pageById = new Map();
            for (const order of data.workOrders) {
              if (typeof order?.workOrderId !== 'string' || !order.workOrderId.trim() || pageById.has(order.workOrderId)) {
                throw new Error('服务器台账响应格式异常。');
              }
              pageById.set(order.workOrderId, order);
            }
            if ((total !== null && (total !== data.total || snapshotKey !== data.snapshotKey))
              || [...pageById.keys()].some((id) => byId.has(id))) break;
            total = data.total;
            snapshotKey = data.snapshotKey;
            if (offset === 0) generatedAt = data.generatedAt || requestStartedAt;
            for (const [id, order] of pageById) byId.set(id, order);
            offset += data.workOrders.length;
            hasMore = data.hasMore;
          }
          if (!hasMore && byId.size === total) break;
          if (retryDelay === null) {
            throw new Error('台账持续更新，暂时无法读取完整列表。');
          }
          await new Promise((resolve) => setTimeout(resolve, retryDelay));
        }
        const orders = Array.from(byId.values());
        smPanelState.activeWorkOrders = orders.map((order) => mergeWorkOrderSnapshot(findCachedWorkOrderById(order.workOrderId), order));
        // A realtime order created during this request may not be present in its snapshot.
        for (const list of state.roomWorkOrders.values()) {
          for (const order of list) {
            if (String(order.updatedAt || order.createdAt || '') > generatedAt
              && !smPanelState.activeWorkOrders.some((item) => item.workOrderId === order.workOrderId)) {
              smPanelState.activeWorkOrders.push(order);
            }
          }
        }
        smPanelState.delegatedWorkOrders = smPanelState.activeWorkOrders.filter((order) => (
          order.ownerKind === 'super_master' || order.dispatchedBySuperMasterSessionId
        ));
        smPanelState.pendingVerifications = smPanelState.delegatedWorkOrders.filter((order) => (
          ['pending_verification', 'preparing', 'verifying'].includes(order.verificationStatus)
        ));
        smPanelState.error = '';
        renderSuperMasterTopbarBadges();
        refreshRenderedSmVerificationCards();
      } catch (err) {
        if (!pausedForBulk()) smPanelState.error = `台账刷新失败，当前显示可能已过期。${err.message || err} 请点击“刷新”重试。`;
      } finally {
        smPanelState.loading = false;
        renderSuperMasterLedgerError();
        if (els.smLedgerModal && !els.smLedgerModal.classList.contains('hidden')) {
          renderSuperMasterLedgerList();
        }
      }
    })();
    return smPanelState.loadPromise;
  }

  async function reloadSuperMasterPanelState({ afterBulk = false } = {}) {
    if (!afterBulk && smPanelState.inbox?.bulkPending) return;
    if (afterBulk && smPanelState.ledgerRefreshTimer) {
      clearTimeout(smPanelState.ledgerRefreshTimer);
      smPanelState.ledgerRefreshTimer = null;
    }
    if (smPanelState.loading) await smPanelState.loadPromise;
    if (afterBulk) smPanelState.bulkLedgerReconciling = true;
    await loadSuperMasterPanelState({ afterBulk });
  }

  function scheduleSuperMasterLedgerRefresh() {
    if (embedMode || smPanelState.ledgerRefreshTimer) return;
    if (smPanelState.inbox?.bulkPending) {
      if (smPanelState.bulkLedgerReconciling) smPanelState.bulkLedgerRefreshQueued = true;
      return;
    }
    smPanelState.ledgerRefreshTimer = setTimeout(async () => {
      smPanelState.ledgerRefreshTimer = null;
      await reloadSuperMasterPanelState();
    }, 150);
  }

  function renderSuperMasterLedgerError() {
    if (!els.smLedgerError) return;
    els.smLedgerError.textContent = smPanelState.error;
    els.smLedgerError.classList.toggle('hidden', !smPanelState.error || Boolean(smPanelState.issueLedger?.active));
  }

  async function syncSuperMasterAndSessionState({ force = false } = {}) {
    if (!state.member || smPanelState.syncing || (!force && Date.now() - smPanelState.lastSyncAt <= 5000)) return;
    smPanelState.syncing = true;
    smPanelState.lastSyncAt = Date.now();
    const sessionId = state.activeSessionId;
    try {
      const tasks = embedMode ? [] : [loadSuperMasterPanelState()];
      if (sessionId) {
        tasks.push(loadMessages(sessionId, { isPoll: true }));
        const session = state.sessions.find((item) => item.sessionId === sessionId);
        if (isRoomSession(session) || (session && session.isSuperMaster)) tasks.push(loadRoomWorkOrders(sessionId));
      }
      await Promise.all(tasks);
    } catch (err) {
      showTurnRailPreview('同步失败', formatSyncNetworkError(err, '会话状态同步失败，请重试'), 4000, { tone: 'error' });
    } finally {
      smPanelState.syncing = false;
    }
  }

  function renderSuperMasterLedgerList(focusWorkOrderId = '') {
    if (!els.smLedgerList) return;
    renderSuperMasterLedgerError();
    if (!smPanelState.issueLedger && window.LedgerIssue) {
      smPanelState.issueLedger = new window.LedgerIssue({
        api,
        search: document.getElementById('sm-ledger-issue-search'),
        panel: document.getElementById('sm-ledger-issue-panel'),
        setOpen: (open) => {
          els.smLedgerFilters.classList.toggle('hidden', open);
          els.smLedgerList.classList.toggle('hidden', open);
          renderSuperMasterLedgerError();
        },
      });
    }
    if (!smPanelState.inbox) {
      smPanelState.inbox = new window.DecisionInbox({
        tabs: els.smLedgerFilters, list: els.smLedgerList, api,
        renderMarkdown: (target, text) => renderMarkdownToElement(target, text, [], { readOnly: true, lightweightCode: true }),
        copyText: (text) => copyRawText(text, { exact: true }),
        getMemberId: () => state.member && state.member.memberId,
        chatRetry: prepareSuperMasterDecisionRetry,
        openIssue: smPanelState.issueLedger && ((order) => smPanelState.issueLedger.openOrder(order)),
        onUpdate: (order) => upsertSuperMasterWorkOrder(order.roomId, order),
        refresh: reloadSuperMasterPanelState,
        onBulkSettled: () => {
          smPanelState.bulkLedgerReconciling = false;
          if (smPanelState.bulkLedgerRefreshQueued) {
            smPanelState.bulkLedgerRefreshQueued = false;
            scheduleSuperMasterLedgerRefresh();
          }
        },
        navigate: async (sessionId, room = false) => {
          closeSuperMasterLedgerModal();
          await selectSession(sessionId);
          if (room) { state.roomActiveTab = 'workorders'; syncRoomSubviewUI(); }
        },
        stop: async (order) => {
          await api(`/api/sessions/${encodeURIComponent(order.roomId)}/work-orders/${encodeURIComponent(order.workOrderId)}/stop`, {
            method: 'POST', body: JSON.stringify({}),
          });
          await loadSuperMasterPanelState();
        },
      });
    }
    smPanelState.inbox.render(getGlobalLedgerWorkOrders(), { focusWorkOrderId });
  }

  async function prepareSuperMasterDecisionRetry(order, prompt) {
    const sessions = state.sessions.filter((session) => session.isSuperMaster && !session.targetWorkOrderId);
    const target = sessions.find((session) => session.sessionId === (order.dispatchedBySuperMasterSessionId || order.roomId))
      || sessions.find((session) => session.sessionId === state.activeSessionId) || sessions[0];
    if (!target) throw new Error('未找到可用的 Super Master 会话，请先打开或新建 Super Master 后重试。');
    await selectSession(target.sessionId);
    if (state.activeSessionId !== target.sessionId) throw new Error('切换 Super Master 失败，请重试。');
    const existing = els.promptInput.value.trim();
    els.promptInput.value = existing ? `${existing}\n\n${prompt}` : prompt;
    saveDraft(target.sessionId, els.promptInput.value);
    autoResizePrompt();
    syncComposerActionButtons();
    closeSuperMasterLedgerModal();
    els.promptInput.focus();
  }

  async function openSuperMasterLedgerModal(focusWorkOrderId = '') {
    if (!els.smLedgerModal) return;
    if (focusWorkOrderId) {
      smPanelState.ledgerFilter = 'all';
      smPanelState.issueLedger?.reset();
    }
    if (els.smLedgerError) els.smLedgerError.classList.add('hidden');
    els.smLedgerModal.classList.remove('hidden');
    const highlightFocus = () => {
      if (!focusWorkOrderId || !els.smLedgerList) return;
      const items = els.smLedgerList.querySelectorAll('[data-ledger-wo-id]');
      for (const el of items) {
        if (el.dataset.ledgerWoId === String(focusWorkOrderId)) {
          el.scrollIntoView({ behavior: 'smooth', block: 'center' });
          el.classList.remove('is-focus-highlight');
          void el.offsetWidth;
          el.classList.add('is-focus-highlight');
          break;
        }
      }
    };
    renderSuperMasterLedgerList(focusWorkOrderId);
    highlightFocus();
    await loadSuperMasterPanelState();
    renderSuperMasterLedgerList(focusWorkOrderId);
    highlightFocus();
  }

  function closeSuperMasterLedgerModal() {
    smPanelState.issueLedger?.reset();
    if (els.smLedgerModal) els.smLedgerModal.classList.add('hidden');
  }

  function renderSuperMasterPolicyForm() {
    if (!els.smPolicyActionsList || !els.smPolicyCustomList) return;
    const draft = smPanelState.draftPolicy || smPanelState.policy;
    if (els.smBehaviorLocalEditSelect) {
      els.smBehaviorLocalEditSelect.value = (draft && draft.localEditPolicy) || 'orchestrate_only';
    }
    if (els.smBehaviorDelegationSelect) {
      els.smBehaviorDelegationSelect.value = (draft && draft.delegationMode) || 'strict';
    }
    if (els.smBehaviorVerificationSelect) {
      els.smBehaviorVerificationSelect.value = (draft && draft.verificationMode) || 'strict';
    }
    const actionsMap = (draft && draft.actionRules) || {};
    els.smPolicyActionsList.textContent = '';

    for (const def of smPanelState.policyActions) {
      const row = document.createElement('div');
      row.className = 'sm-policy-row';

      const info = document.createElement('div');
      info.className = 'sm-policy-row-info';
      const label = document.createElement('div');
      label.className = 'sm-policy-row-label';
      label.textContent = def.label;
      const desc = document.createElement('div');
      desc.className = 'sm-policy-row-desc';
      desc.textContent = def.description;
      info.appendChild(label);
      info.appendChild(desc);

      const seg = document.createElement('div');
      seg.className = 'sm-policy-seg';
      const cur = actionsMap[def.key] || 'allow';
      const opts = [
        { val: 'allow', text: '自主' },
        { val: 'confirm', text: '确认' },
        { val: 'deny', text: '禁止' },
      ];
      for (const opt of opts) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `sm-policy-seg-btn${cur === opt.val ? ` active is-${opt.val}` : ''}`;
        btn.textContent = opt.text;
        btn.addEventListener('click', () => {
          if (!smPanelState.draftPolicy) {
            smPanelState.draftPolicy = JSON.parse(JSON.stringify(smPanelState.policy));
          }
          if (!smPanelState.draftPolicy.actionRules) smPanelState.draftPolicy.actionRules = {};
          smPanelState.draftPolicy.actionRules[def.key] = opt.val;
          renderSuperMasterPolicyForm();
        });
        seg.appendChild(btn);
      }

      row.appendChild(info);
      row.appendChild(seg);
      els.smPolicyActionsList.appendChild(row);
    }

    els.smPolicyCustomList.textContent = '';
    const guards = Array.isArray(draft && draft.customGuards) ? draft.customGuards : [];
    if (guards.length === 0) {
      const hint = document.createElement('div');
      hint.className = 'sm-policy-empty-hint';
      hint.textContent = '当前无自定义规则（默认全自主推进）。';
      els.smPolicyCustomList.appendChild(hint);
    } else {
      guards.forEach((rule, idx) => {
        const chip = document.createElement('div');
        chip.className = 'sm-policy-custom-item';
        const span = document.createElement('span');
        span.textContent = rule;
        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'btn-ghost-sm';
        del.textContent = '移除';
        del.addEventListener('click', () => {
          smPanelState.draftPolicy.customGuards.splice(idx, 1);
          renderSuperMasterPolicyForm();
        });
        chip.appendChild(span);
        chip.appendChild(del);
        els.smPolicyCustomList.appendChild(chip);
      });
    }
  }

  function getHostModelIds(host) {
    if (!host || !Array.isArray(host.models)) return [];
    return host.models
      .map((m) => (typeof m === 'string' ? m.trim() : String((m && (m.id || m.name)) || '').trim()))
      .filter(Boolean);
  }

  function renderSuperMasterModelSelect(selectedHostIdOverride) {
    if (!els.smSettingsModelSelect) return;
    const hosts = Array.isArray(state.hosts) ? state.hosts : [];
    const activeSm = getActiveSession();
    const chosenHostId = selectedHostIdOverride !== undefined
      ? selectedHostIdOverride
      : ((els.smSettingsHostSelect && els.smSettingsHostSelect.value)
        || (activeSm && activeSm.isSuperMaster && activeSm.hostId)
        || '');
    const targetHost = hosts.find((h) => h.hostId === chosenHostId)
      || hosts.find((h) => h.online)
      || hosts[0]
      || null;
    const modelIds = getHostModelIds(targetHost);
    const savedPref = String((activeSm && activeSm.isSuperMaster && activeSm.preferredModel) || '').trim();
    const currentSelected = (selectedHostIdOverride !== undefined && els.smSettingsModelSelect.value !== undefined)
      ? String(els.smSettingsModelSelect.value || '').trim()
      : savedPref;

    els.smSettingsModelSelect.replaceChildren();
    const defaultOpt = document.createElement('option');
    defaultOpt.value = '';
    defaultOpt.textContent = '跟随宿主默认模型';
    els.smSettingsModelSelect.appendChild(defaultOpt);

    const incompatiblePref = Boolean(currentSelected && modelIds.length > 0 && !modelIds.includes(currentSelected));
    if (incompatiblePref) {
      const keepOpt = document.createElement('option');
      keepOpt.value = currentSelected;
      keepOpt.textContent = `${currentSelected}（当前宿主不支持，将降级默认）`;
      els.smSettingsModelSelect.appendChild(keepOpt);
    }
    for (const mid of modelIds) {
      const opt = document.createElement('option');
      opt.value = mid;
      opt.textContent = mid;
      els.smSettingsModelSelect.appendChild(opt);
    }
    els.smSettingsModelSelect.value = currentSelected;

    if (els.smSettingsModelHint) {
      els.smSettingsModelHint.classList.toggle('sm-settings-warn', incompatiblePref);
      if (incompatiblePref) {
        const hostName = (targetHost && (targetHost.displayName || targetHost.hostId)) || '所选宿主';
        els.smSettingsModelHint.textContent = `⚠️ ${hostName} 不支持原首选模型「${currentSelected}」，执行时将自动降级为该宿主默认模型（原偏好保留，切回支持的宿主后自动恢复）。`;
      } else if (modelIds.length === 0) {
        els.smSettingsModelHint.textContent = '所选宿主暂未上报模型列表，将跟随宿主默认模型。';
      } else {
        const hostName = (targetHost && (targetHost.displayName || targetHost.hostId)) || '当前宿主';
        els.smSettingsModelHint.textContent = `已列出「${hostName}」支持的 ${modelIds.length} 个模型；留空则跟随宿主默认。`;
      }
    }
  }

  function renderSuperMasterCapabilityPacks() {
    if (!els.smCapList) return;
    const draft = smPanelState.draftPolicy || smPanelState.policy;
    const packs = Array.isArray(draft && draft.capabilityPacks) ? draft.capabilityPacks : [];
    els.smCapList.replaceChildren();
    if (packs.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'mcp-settings-hint';
      empty.textContent = '尚未挂载通用能力包。可选择上方提供的预设，或输入 GitHub 能力仓库后点击「添加」。';
      els.smCapList.appendChild(empty);
      return;
    }
    packs.forEach((pack, idx) => {
      const row = document.createElement('div');
      row.className = 'sm-cap-item';

      const main = document.createElement('label');
      main.className = 'sm-cap-item-main';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = pack.enabled !== false;
      cb.addEventListener('change', () => {
        pack.enabled = cb.checked;
      });
      const meta = document.createElement('div');
      meta.className = 'sm-cap-item-meta';
      const repoSpan = document.createElement('span');
      repoSpan.className = 'sm-cap-item-repo';
      repoSpan.textContent = pack.repo || pack.name || 'unknown';
      const refSpan = document.createElement('span');
      refSpan.className = 'sm-cap-item-ref';
      refSpan.textContent = `ref: ${pack.ref || 'main'} · 只读目录 .hub-capabilities/${pack.id || ''}`;
      meta.appendChild(repoSpan);
      meta.appendChild(refSpan);
      main.appendChild(cb);
      main.appendChild(meta);

      const rmBtn = document.createElement('button');
      rmBtn.type = 'button';
      rmBtn.className = 'btn-ghost-sm';
      rmBtn.textContent = '移除';
      rmBtn.addEventListener('click', () => {
        draft.capabilityPacks.splice(idx, 1);
        renderSuperMasterCapabilityPacks();
      });

      row.appendChild(main);
      row.appendChild(rmBtn);
      els.smCapList.appendChild(row);
    });
  }

  function addCapabilityPackToDraft(rawRepo, rawRef) {
    const repo = String(rawRepo || '').trim()
      .replace(/^https?:\/\/(?:www\.)?github\.com\//i, '')
      .replace(/^git@github\.com:/i, '')
      .replace(/\.git$/i, '')
      .replace(/^\/+|\/+$/g, '');
    const ref = String(rawRef || '').trim() || 'main';
    if (!repo || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
      if (els.smPolicyError) {
        els.smPolicyError.textContent = '仓库格式无效，请输入 owner/repo。';
        els.smPolicyError.classList.remove('hidden');
      }
      return false;
    }
    if (els.smPolicyError) els.smPolicyError.classList.add('hidden');
    if (!smPanelState.draftPolicy) {
      smPanelState.draftPolicy = JSON.parse(JSON.stringify(smPanelState.policy));
    }
    if (!Array.isArray(smPanelState.draftPolicy.capabilityPacks)) {
      smPanelState.draftPolicy.capabilityPacks = [];
    }
    if (smPanelState.draftPolicy.capabilityPacks.some((p) => String(p.repo || '').toLowerCase() === repo.toLowerCase())) {
      if (els.smPolicyStatus) els.smPolicyStatus.textContent = `仓库 ${repo} 已在列表中`;
      return false;
    }
    if (smPanelState.draftPolicy.capabilityPacks.length >= 8) {
      if (els.smPolicyError) {
        els.smPolicyError.textContent = '最多支持挂载 8 个通用能力包。';
        els.smPolicyError.classList.remove('hidden');
      }
      return false;
    }
    const id = repo.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
    const name = repo.split('/').pop() || repo;
    smPanelState.draftPolicy.capabilityPacks.push({
      id,
      name,
      repo,
      ref,
      enabled: true,
    });
    renderSuperMasterCapabilityPacks();
    return true;
  }

  function renderSuperMasterHostSelect() {
    if (!els.smSettingsHostSelect) return;
    const hosts = Array.isArray(state.hosts) ? state.hosts : [];
    const activeSm = getActiveSession();
    const currentSmHostId = (activeSm && activeSm.isSuperMaster && activeSm.hostId)
      || state.superMasterHostId
      || '';
    els.smSettingsHostSelect.replaceChildren();
    const autoOpt = document.createElement('option');
    autoOpt.value = '';
    autoOpt.textContent = '自动选择在线节点';
    els.smSettingsHostSelect.appendChild(autoOpt);
    for (const h of hosts) {
      const opt = document.createElement('option');
      opt.value = h.hostId;
      opt.textContent = `${h.displayName || h.hostId}${h.online ? '（在线）' : '（离线）'}`;
      opt.title = hostTooltip(h);
      els.smSettingsHostSelect.appendChild(opt);
    }
    els.smSettingsHostSelect.value = hosts.some((h) => h.hostId === currentSmHostId) ? currentSmHostId : '';
    els.smSettingsHostSelect.title = els.smSettingsHostSelect.selectedOptions[0]?.title || '';
    if (els.smSettingsHostHint) {
      const activeHost = hosts.find((h) => h.hostId === currentSmHostId);
      const hostLabel = activeHost ? (activeHost.displayName || activeHost.hostId) : (currentSmHostId || '自动选择');
      els.smSettingsHostHint.textContent = `当前承载宿主：${hostLabel}。切换后点击「保存配置」生效。`;
      els.smSettingsHostHint.title = activeHost ? hostTooltip(activeHost) : currentSmHostId;
    }
    renderSuperMasterModelSelect();
  }

  const smMemory = {
    list: document.getElementById('sm-memory-list'),
    form: document.getElementById('sm-memory-form'),
    status: document.getElementById('sm-memory-status'),
    error: document.getElementById('sm-memory-error'),
    add: document.getElementById('sm-memory-add'),
    category: document.getElementById('sm-memory-category'),
    title: document.getElementById('sm-memory-title'),
    content: document.getElementById('sm-memory-content'),
    pinned: document.getElementById('sm-memory-pinned'),
    refresh: document.getElementById('sm-memory-refresh'),
  };
  const smMemoryCategories = { preference: '用户偏好', decision: '长期决策', cluster_lesson: '集群经验', routing_rule: '路由规则' };
  let smMemoryLoadVersion = 0;

  function showSuperMasterMemoryError(error) {
    smMemory.error.textContent = error.message || '长期记忆操作失败，请重试。';
    smMemory.error.classList.remove('hidden');
  }

  async function loadSuperMasterMemory() {
    const version = ++smMemoryLoadVersion;
    smMemory.error.classList.add('hidden');
    smMemory.status.textContent = '正在读取云端记忆…';
    smMemory.list.replaceChildren();
    try {
      const data = await api('/api/super-master/memory');
      if (version !== smMemoryLoadVersion) return;
      smMemory.status.textContent = `${data.activeCount}/${data.maxItems} 条已生效 · 回合参考 ${data.promptChars}/${data.maxPromptChars} 字符`;
      for (const item of data.items) {
        const row = document.createElement('article');
        row.className = 'sm-memory-item';
        const heading = document.createElement('strong');
        heading.textContent = `${item.pinned ? '★ ' : ''}${item.title}`;
        const category = document.createElement('span');
        category.className = 'sm-memory-category';
        category.textContent = smMemoryCategories[item.category] || item.category;
        const preview = document.createElement('p');
        preview.textContent = item.content.length > 120 ? `${item.content.slice(0, 119)}…` : item.content;
        const actions = document.createElement('div');
        actions.className = 'sm-memory-actions';
        for (const [label, method, body] of [
          [item.pinned ? '取消置顶' : '置顶', 'PATCH', { pinned: !item.pinned }],
          ['归档删除', 'DELETE', null],
        ]) {
          const button = document.createElement('button');
          button.type = 'button';
          button.className = 'btn-ghost-sm';
          button.textContent = label;
          button.setAttribute('aria-label', `${label}：${item.title}`);
          button.addEventListener('click', async () => {
            button.disabled = true;
            smMemory.error.classList.add('hidden');
            try {
              await api(`/api/super-master/memory/${encodeURIComponent(item.id)}`, {
                method, ...(body ? { body: JSON.stringify(body) } : {}),
              });
              await loadSuperMasterMemory();
            } catch (error) { showSuperMasterMemoryError(error); }
            finally { button.disabled = false; }
          });
          actions.appendChild(button);
        }
        row.append(heading, category, preview, actions);
        smMemory.list.appendChild(row);
      }
      if (!data.items.length) smMemory.list.textContent = '暂无长期记忆。';
    } catch (error) {
      if (version !== smMemoryLoadVersion) return;
      smMemory.status.textContent = '云端记忆读取失败';
      showSuperMasterMemoryError(error);
    }
  }

  if (smMemory.refresh) smMemory.refresh.addEventListener('click', loadSuperMasterMemory);
  if (smMemory.form) smMemory.form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (smMemory.add.disabled) return;
    smMemory.add.disabled = true;
    smMemory.error.classList.add('hidden');
    try {
      await api('/api/super-master/memory', { method: 'POST', body: JSON.stringify({
        category: smMemory.category.value, title: smMemory.title.value,
        content: smMemory.content.value, pinned: smMemory.pinned.checked,
      }) });
      smMemory.form.reset();
      await loadSuperMasterMemory();
    } catch (error) { showSuperMasterMemoryError(error); }
    finally { smMemory.add.disabled = false; }
  });

  async function openSuperMasterPolicyModal() {
    if (!els.smPolicyModal) return;
    if (els.smPolicyError) els.smPolicyError.classList.add('hidden');
    if (els.smPolicyStatus) els.smPolicyStatus.textContent = '';
    if (els.smResetConfirm) els.smResetConfirm.classList.add('hidden');
    if (els.smResetCarryCheckbox) els.smResetCarryCheckbox.checked = true;
    const activeSmForActions = state.sessions.find((s) => s.sessionId === state.activeSessionId);
    const canManageActiveSm = Boolean(activeSmForActions && activeSmForActions.isSuperMaster && !activeSmForActions.archivedAt);
    if (els.smResetBtn) els.smResetBtn.disabled = !canManageActiveSm;
    renderSuperMasterHostSelect();
    if (els.smHistorySelect) {
      els.smHistorySelect.textContent = '';
      const placeholder = document.createElement('option');
      placeholder.value = '';
      placeholder.textContent = '回看历史阶段…';
      els.smHistorySelect.appendChild(placeholder);
      for (const session of state.sessions.filter((s) => s.isSuperMaster && s.archivedAt)) {
        const option = document.createElement('option');
        option.value = session.sessionId;
        option.textContent = `${new Date(session.archivedAt).toLocaleString()} · ${session.title || 'Super Master'}`;
        els.smHistorySelect.appendChild(option);
      }
    }
    els.smPolicyModal.classList.remove('hidden');
    void loadSuperMasterMemory();
    try {
      const data = await api('/api/super-master/policy');
      if (data && data.policy) {
        smPanelState.policy = data.policy;
        smPanelState.activeGuardCount = Number(data.activeGuardCount || 0);
        if (Array.isArray(data.actions) && data.actions.length > 0) {
          smPanelState.policyActions = data.actions;
        }
      }
    } catch {
      // use cached policy
    }
    smPanelState.draftPolicy = JSON.parse(JSON.stringify(smPanelState.policy));
    renderSuperMasterPolicyForm();
    renderSuperMasterCapabilityPacks();
    renderSuperMasterTopbarBadges();
    void renderToolkitCatalog(els.smCapPresets, (toolkits) => {
      for (const toolkit of toolkits) {
        if (!/^[\w.-]+\/[\w.-]+$/.test(toolkit.repo)) continue;
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'btn-ghost-sm';
        button.textContent = `+ 挂载 ${toolkit.name}`;
        button.addEventListener('click', () => addCapabilityPackToDraft(toolkit.repo, toolkit.ref || 'main'));
        els.smCapPresets.append(button);
      }
    });
  }

  function closeSuperMasterPolicyModal() {
    if (els.smPolicyModal) els.smPolicyModal.classList.add('hidden');
  }

  async function saveSuperMasterPolicyDraft() {
    if (!smPanelState.draftPolicy) return;
    if (els.smPolicyError) els.smPolicyError.classList.add('hidden');
    if (els.smPolicySaveBtn) els.smPolicySaveBtn.disabled = true;
    if (els.smPolicyStatus) els.smPolicyStatus.textContent = '正在保存…';
    try {
      const data = await api('/api/super-master/policy', {
        method: 'PUT',
        body: JSON.stringify({
          reasoningEffort: (smPanelState.policy && smPanelState.policy.reasoningEffort) || smPanelState.draftPolicy.reasoningEffort || 'high',
          localEditPolicy: smPanelState.draftPolicy.localEditPolicy || 'orchestrate_only',
          delegationMode: smPanelState.draftPolicy.delegationMode || 'strict',
          verificationMode: smPanelState.draftPolicy.verificationMode || 'strict',
          actionRules: smPanelState.draftPolicy.actionRules || {},
          customGuards: smPanelState.draftPolicy.customGuards || [],
          capabilityPacks: smPanelState.draftPolicy.capabilityPacks || [],
        }),
      });
      if (data && data.policy) {
        smPanelState.policy = data.policy;
        smPanelState.draftPolicy = JSON.parse(JSON.stringify(data.policy));
        smPanelState.activeGuardCount = Number(data.activeGuardCount || 0);
      }
      let hostSwitched = false;
      let modelFallbackNotice = '';
      const activeSm = getActiveSession();
      const nextHostId = els.smSettingsHostSelect ? (els.smSettingsHostSelect.value || '') : '';
      const nextPreferredModel = els.smSettingsModelSelect ? String(els.smSettingsModelSelect.value || '').trim() : '';
      const prevHostId = (activeSm && activeSm.isSuperMaster && activeSm.hostId) || '';
      const prevPreferredModel = String((activeSm && activeSm.isSuperMaster && activeSm.preferredModel) || '').trim();
      if (els.smSettingsHostSelect) {
        state.superMasterHostId = nextHostId;
      }
      if (nextHostId && nextHostId !== prevHostId) {
        const switched = await createSuperMasterSession({ hostId: nextHostId, preferredModel: nextPreferredModel });
        hostSwitched = true;
        if (switched && switched.modelFallbackNotice) modelFallbackNotice = switched.modelFallbackNotice;
      } else if (activeSm && activeSm.isSuperMaster && nextPreferredModel !== prevPreferredModel) {
        const patchRes = await api(`/api/sessions/${encodeURIComponent(activeSm.sessionId)}`, {
          method: 'PATCH',
          body: JSON.stringify({ preferredModel: nextPreferredModel }),
        });
        if (patchRes && patchRes.session) {
          const idx = state.sessions.findIndex((s) => s && s.sessionId === patchRes.session.sessionId);
          if (idx >= 0) state.sessions[idx] = patchRes.session;
          if (patchRes.session.modelFallbackNotice) modelFallbackNotice = patchRes.session.modelFallbackNotice;
        }
      }
      renderSuperMasterHostSelect();
      renderSuperMasterPolicyForm();
      renderSuperMasterCapabilityPacks();
      renderSuperMasterTopbarBadges();
      if (els.smPolicyStatus) {
        if (modelFallbackNotice) {
          els.smPolicyStatus.textContent = `配置已保存；${modelFallbackNotice}`;
        } else {
          els.smPolicyStatus.textContent = hostSwitched
            ? '配置已生效（承载宿主已切换，模型/能力包/护栏下一轮生效）'
            : '配置已生效（下一轮对话即时注入）';
        }
      }
    } catch (err) {
      if (els.smPolicyError) {
        els.smPolicyError.textContent = (err && err.message) || '保存失败';
        els.smPolicyError.classList.remove('hidden');
      }
      if (els.smPolicyStatus) els.smPolicyStatus.textContent = '';
    } finally {
      if (els.smPolicySaveBtn) els.smPolicySaveBtn.disabled = false;
    }
  }

  if (els.smLedgerBtn) els.smLedgerBtn.addEventListener('click', () => { openSuperMasterLedgerModal(); });
  if (els.smLedgerRefreshBtn) els.smLedgerRefreshBtn.addEventListener('click', () => {
    if (smPanelState.issueLedger?.active) smPanelState.issueLedger.refresh();
    else loadSuperMasterPanelState();
  });
  if (els.smLedgerClose) els.smLedgerClose.addEventListener('click', closeSuperMasterLedgerModal);
  if (els.smLedgerModal) {
    els.smLedgerModal.addEventListener('click', (e) => {
      if (e.target === els.smLedgerModal) closeSuperMasterLedgerModal();
    });
  }

  if (els.smPolicyBtn) els.smPolicyBtn.addEventListener('click', () => { openSuperMasterPolicyModal(); });
  if (els.smPolicyClose) els.smPolicyClose.addEventListener('click', closeSuperMasterPolicyModal);
  if (els.smPolicyModal) {
    els.smPolicyModal.addEventListener('click', (e) => {
      if (e.target === els.smPolicyModal) closeSuperMasterPolicyModal();
    });
  }
  if (els.smPolicyCustomAddBtn) {
    els.smPolicyCustomAddBtn.addEventListener('click', () => {
      const val = String((els.smPolicyCustomInput && els.smPolicyCustomInput.value) || '').trim();
      if (!val) return;
      if (!smPanelState.draftPolicy) {
        smPanelState.draftPolicy = JSON.parse(JSON.stringify(smPanelState.policy));
      }
      if (!Array.isArray(smPanelState.draftPolicy.customGuards)) {
        smPanelState.draftPolicy.customGuards = [];
      }
      if (smPanelState.draftPolicy.customGuards.length >= 20) return;
      if (!smPanelState.draftPolicy.customGuards.includes(val)) {
        smPanelState.draftPolicy.customGuards.push(val);
      }
      if (els.smPolicyCustomInput) els.smPolicyCustomInput.value = '';
      renderSuperMasterPolicyForm();
    });
  }
  function bindSuperMasterBehaviorSelect(el, key, fallback) {
    if (!el) return;
    el.addEventListener('change', () => {
      if (!smPanelState.draftPolicy) {
        smPanelState.draftPolicy = JSON.parse(JSON.stringify(smPanelState.policy));
      }
      smPanelState.draftPolicy[key] = String(el.value || fallback).trim();
    });
  }
  bindSuperMasterBehaviorSelect(els.smBehaviorLocalEditSelect, 'localEditPolicy', 'orchestrate_only');
  bindSuperMasterBehaviorSelect(els.smBehaviorDelegationSelect, 'delegationMode', 'strict');
  bindSuperMasterBehaviorSelect(els.smBehaviorVerificationSelect, 'verificationMode', 'strict');

  if (els.smPolicyResetBtn) {
    els.smPolicyResetBtn.addEventListener('click', () => {
      const actionRules = {};
      for (const def of smPanelState.policyActions) actionRules[def.key] = 'allow';
      const existingPacks = (smPanelState.draftPolicy && Array.isArray(smPanelState.draftPolicy.capabilityPacks))
        ? smPanelState.draftPolicy.capabilityPacks
        : [];
      smPanelState.draftPolicy = {
        version: 1,
        defaultDecision: 'allow',
        reasoningEffort: (smPanelState.policy && smPanelState.policy.reasoningEffort) || 'high',
        localEditPolicy: 'orchestrate_only',
        delegationMode: 'strict',
        verificationMode: 'strict',
        actionRules,
        customGuards: [],
        capabilityPacks: existingPacks,
      };
      renderSuperMasterPolicyForm();
      if (els.smPolicyStatus) els.smPolicyStatus.textContent = '已恢复行为策略与权限护栏默认值（保留能力包配置），点击「保存配置」生效';
    });
  }
  if (els.smSettingsHostSelect) {
    els.smSettingsHostSelect.addEventListener('change', () => {
      els.smSettingsHostSelect.title = els.smSettingsHostSelect.selectedOptions[0]?.title || '';
      renderSuperMasterModelSelect(els.smSettingsHostSelect.value || '');
    });
  }
  if (els.smCapAddBtn) {
    els.smCapAddBtn.addEventListener('click', () => {
      const ok = addCapabilityPackToDraft(
        els.smCapRepoInput ? els.smCapRepoInput.value : '',
        els.smCapRefInput ? els.smCapRefInput.value : 'main',
      );
      if (ok && els.smCapRepoInput) els.smCapRepoInput.value = '';
    });
  }
  if (els.smPolicySaveBtn) {
    els.smPolicySaveBtn.addEventListener('click', () => { saveSuperMasterPolicyDraft(); });
  }
  if (els.smRolloverBtn) {
    els.smRolloverBtn.addEventListener('click', () => { rolloverSuperMasterSession(); });
  }
  if (els.smResetBtn) {
    els.smResetBtn.addEventListener('click', () => { openSuperMasterResetConfirm(); });
  }
  if (els.smResetCancelBtn) {
    els.smResetCancelBtn.addEventListener('click', () => {
      if (els.smResetConfirm) els.smResetConfirm.classList.add('hidden');
    });
  }
  if (els.smResetConfirmBtn) {
    els.smResetConfirmBtn.addEventListener('click', () => { resetSuperMasterSession(); });
  }
  if (els.smHistorySelect) {
    els.smHistorySelect.addEventListener('change', () => {
      if (!els.smHistorySelect.value) return;
      closeSuperMasterPolicyModal();
      selectSession(els.smHistorySelect.value);
    });
  }

  function isOlderRunnerSnapshot(record, current) {
    return current?.isSuperMaster && Number(record.runnerEpoch || 1) < Number(current.runnerEpoch || 1);
  }

  function mergeSessionList(incoming) {
    const currentById = new Map(state.sessions.map((session) => [session.sessionId, session]));
    return incoming.map((session) => {
      const current = currentById.get(session.sessionId);
      return isOlderRunnerSnapshot(session, current) ? current : session;
    });
  }

  function rememberSuperMasterTransition(session, previousSession, { carryQueue = true } = {}) {
    for (const record of [previousSession, session].filter(Boolean)) {
      const index = state.sessions.findIndex((s) => s.sessionId === record.sessionId);
      const current = index >= 0 ? state.sessions[index] : null;
      if (isOlderRunnerSnapshot(record, current)) continue;
      if (current && current.hostId !== record.hostId) {
        const stream = state.sessionStreams.get(record.sessionId);
        if (stream && !record.superMasterActiveTurns?.[stream.turnId]) {
          state.sessionStreams.delete(record.sessionId);
          if (record.sessionId === state.activeSessionId) applyActiveStreamSnapshot(record.sessionId);
        }
      }
      if (index >= 0) state.sessions[index] = record;
      else state.sessions.unshift(record);
    }
    if (previousSession && session.sessionId !== previousSession.sessionId) {
      state.queuedTurns = carryQueue
        ? state.queuedTurns.map((turn) => turn.sessionId === previousSession.sessionId
          ? { ...turn, sessionId: session.sessionId } : turn)
        : state.queuedTurns.filter((turn) => turn.sessionId !== previousSession.sessionId);
      state.sessionStreams.delete(previousSession.sessionId);
    }
    renderSessions();
  }

  function openSuperMasterResetConfirm() {
    const active = state.sessions.find((s) => s.sessionId === state.activeSessionId);
    if (!active || !active.isSuperMaster || active.archivedAt || !els.smResetConfirm) return;
    const queuedCount = state.queuedTurns.filter((item) => item && item.sessionId === active.sessionId).length;
    if (els.smResetCarryCheckbox) els.smResetCarryCheckbox.checked = true;
    if (els.smResetCarryLabelText) {
      els.smResetCarryLabelText.textContent = queuedCount > 0
        ? `自动将当前 ${queuedCount} 条待发送消息带入新会话继续发送`
        : '自动将待发送队列带入新会话继续发送';
    }
    if (els.smPolicyError) els.smPolicyError.classList.add('hidden');
    els.smResetConfirm.classList.remove('hidden');
  }

  async function resetSuperMasterSession({ carryQueue } = {}) {
    if (els.smResetConfirmBtn?.disabled) return;
    const active = state.sessions.find((s) => s.sessionId === state.activeSessionId);
    if (!active || !active.isSuperMaster || active.archivedAt) return;
    const shouldCarry = typeof carryQueue === 'boolean'
      ? carryQueue
      : (els.smResetCarryCheckbox ? els.smResetCarryCheckbox.checked : true);
    const draft = els.promptInput ? els.promptInput.value : '';
    if (els.smResetBtn) els.smResetBtn.disabled = true;
    if (els.smResetConfirmBtn) els.smResetConfirmBtn.disabled = true;
    if (els.smResetCancelBtn) els.smResetCancelBtn.disabled = true;
    if (els.smRolloverBtn) els.smRolloverBtn.disabled = true;
    if (els.smPolicyError) els.smPolicyError.classList.add('hidden');
    try {
      const data = await api('/api/super-master/session/reset', {
        method: 'POST',
        body: JSON.stringify({ sessionId: active.sessionId, carryQueue: shouldCarry }),
      });
      state.sessionStreams.delete(active.sessionId);
      if (state.activeSessionId === active.sessionId) {
        state.streamingTurnId = null;
        state.sendingTurn = false;
      }
      state.queuePausedMap?.delete(active.sessionId);
      state.queueLocks?.delete(active.sessionId);
      state.queueRecoveryErrors?.delete(active.sessionId);
      rememberSuperMasterTransition(data.session, data.previousSession, { carryQueue: shouldCarry });
      if (draft && data.session?.sessionId) {
        saveDraft(data.session.sessionId, draft);
      }
      closeSuperMasterPolicyModal();
      if (data.session?.sessionId) {
        await selectSession(data.session.sessionId);
        if (data.queue) serverQueue.accept(data.queue, data.session.sessionId);
      }
      renderStreamingControls();
      showTurnRailPreview('Super Master', data.notice || '已重置并交接至新会话。', 5000);
    } catch (error) {
      if (els.smPolicyError) {
        els.smPolicyError.textContent = error.message || '重置并交接失败，请重试。';
        els.smPolicyError.classList.remove('hidden');
      }
    } finally {
      if (els.smResetConfirmBtn) els.smResetConfirmBtn.disabled = false;
      if (els.smResetCancelBtn) els.smResetCancelBtn.disabled = false;
      if (els.smRolloverBtn) els.smRolloverBtn.disabled = false;
      const currentActive = state.sessions.find((s) => s.sessionId === state.activeSessionId);
      if (els.smResetBtn) {
        els.smResetBtn.disabled = !Boolean(currentActive && currentActive.isSuperMaster && !currentActive.archivedAt);
      }
    }
  }

  async function rolloverSuperMasterSession() {
    if (!els.smRolloverBtn || els.smRolloverBtn.disabled) return;
    const active = state.sessions.find((s) => s.sessionId === state.activeSessionId);
    if (!active || !active.isSuperMaster) return;
    els.smRolloverBtn.disabled = true;
    if (els.smPolicyError) els.smPolicyError.classList.add('hidden');
    try {
      const data = await api('/api/super-master/session/compact', {
        method: 'POST', body: JSON.stringify({ sessionId: active.sessionId }),
      });
      rememberSuperMasterTransition(data.session);
      if (state.activeSessionId === active.sessionId && data.message) {
        state.messages = mergePagedMessages(state.messages, [data.message]);
        renderMessages();
      }
      closeSuperMasterPolicyModal();
      showTurnRailPreview('Super Master', data.notice || '已原地压缩上下文，历史消息与队列完整保留。', 4000);
    } catch (error) {
      if (els.smPolicyError) {
        els.smPolicyError.textContent = error.message || '压缩上下文失败，请重试。';
        els.smPolicyError.classList.remove('hidden');
      }
    } finally {
      els.smRolloverBtn.disabled = false;
    }
  }

  async function createSuperMasterSession({ hostId = '', preferredModel = undefined } = {}) {
    try {
      const payload = {
        isSuperMaster: true,
        sessionRole: 'super_master',
        title: 'Super Master',
        ...(hostId ? { hostId } : {}),
        ...(typeof preferredModel === 'string' ? { preferredModel } : {}),
      };
      const res = await api('/api/sessions', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      if (res && res.session && res.session.sessionId) {
        rememberSuperMasterTransition(res.session);
        await selectSession(res.session.sessionId);
        toggleSidebar(false);
        return res.session;
      }
      return null;
    } catch (err) {
      showTurnRailPreview('Super Master', err && err.message ? err.message : '新建 Super Master 会话失败', 4000);
    }
  }

  function formatSuperMasterSourceStatus(status) {
    const s = String(status || '').toLowerCase();
    if (s === 'ok') return { label: '正常回执', cls: 'is-ok' };
    if (s === 'offline') return { label: '离线', cls: 'is-warn' };
    if (s === 'mcp_unavailable') return { label: 'MCP 不可用', cls: 'is-warn' };
    if (s === 'timeout') return { label: '超时未回执', cls: 'is-warn' };
    if (s === 'pending' || s === 'running') return { label: '核查中', cls: 'is-warn' };
    if (s === 'forbidden') return { label: '无权限', cls: 'is-err' };
    return { label: '异常', cls: 'is-err' };
  }

  function isIncompleteSuperMasterReceipt(item) {
    if (item.status !== 'ok') return false;
    const answer = String(item.answer || '').trimStart().replace(/^(?:#{1,6}\s+|[-*]\s+|\*\*|__)+/u, '');
    // An OK transport receipt can still explicitly disclaim a lookup.
    return /^(?:(?:核查(?:结论|结果)|结论|结果)[：:]\s*(?:\*\*|__)?\s*)?(?:(?:我|本节点|当前节点|本次)\s*)?(?:未查到|没(?:有)?查到|查不到|未能查到|无法(?:查询|核查|查证)|缺(?:少|乏)?(?:必要的?|所需的?)?(?:工具|MCP)|(?:所需\s*)?MCP\s*(?:不可用|未登录|未配置|权限受限))/iu.test(answer);
  }

  function extractSmVerificationWorkOrderTitle(msg) {
    const meta = msg && msg.superMasterVerificationMeta;
    if (meta && typeof meta.workOrderTitle === 'string' && meta.workOrderTitle.trim()) {
      return meta.workOrderTitle.trim();
    }
    const raw = String((msg && msg.content) || '').trim();
    const match = raw.match(/工单「([^」]+)」/);
    if (match && match[1] && match[1].trim()) {
      return match[1].trim();
    }
    return '派单任务';
  }

  function findCachedWorkOrderById(workOrderId) {
    const id = String(workOrderId || '').trim();
    if (!id) return null;
    const pools = [
      ...state.roomWorkOrders.values(),
      smPanelState.activeWorkOrders,
      smPanelState.delegatedWorkOrders,
      smPanelState.pendingVerifications,
      state.superMasterDirectory && state.superMasterDirectory.activeWorkOrders,
      state.superMasterDirectory && state.superMasterDirectory.delegatedWorkOrders,
      state.superMasterDirectory && state.superMasterDirectory.pendingVerifications,
      state.superMasterLedgerOrders,
      state.workOrders,
    ];
    let latest = null;
    for (const pool of pools) {
      if (!Array.isArray(pool)) continue;
      const found = pool.find((w) => w && String(w.workOrderId || '').trim() === id);
      if (found) latest = mergeWorkOrderSnapshot(found, latest);
    }
    return latest;
  }

  function mergeWorkOrderSnapshot(existing, incoming) {
    if (!existing) return incoming;
    if (!incoming) return existing;
    const existingAt = String(existing.updatedAt || existing.createdAt || '');
    const incomingAt = String(incoming.updatedAt || incoming.createdAt || '');
    return incomingAt >= existingAt ? { ...existing, ...incoming } : { ...incoming, ...existing };
  }

  function upsertSuperMasterWorkOrder(roomId, workOrder, { refresh = true } = {}) {
    const owner = state.sessions.find((session) => session.sessionId === roomId);
    const targetId = workOrder.targetHostId || (workOrder.targetHostIds || [])[0];
    const node = workOrder.nodes && workOrder.nodes[targetId];
    const repo = workOrder.configSnapshot && workOrder.configSnapshot.projectRepo;
    const incoming = {
      ...workOrder,
      roomId: workOrder.roomId || roomId,
      ...(workOrder.resultPreview ? { summary: workOrder.resultPreview } : {}),
      ...(targetId ? { targetHostId: targetId, targetDisplayName: (node && node.displayName) || targetId } : {}),
      ...(repo && repo.repo ? { projectRepo: repo.repo } : {}),
      ...(owner && owner.kind === 'room' ? { roomTitle: owner.title } : {}),
      ...(owner && owner.isSuperMaster ? { ownerKind: 'super_master', origin: 'super_master' } : {}),
    };
    const latest = mergeWorkOrderSnapshot(findCachedWorkOrderById(workOrder.workOrderId), incoming);
    const index = smPanelState.activeWorkOrders.findIndex((order) => order.workOrderId === latest.workOrderId);
    if (index < 0) smPanelState.activeWorkOrders.unshift(latest);
    else smPanelState.activeWorkOrders[index] = latest;
    const delegated = latest.ownerKind === 'super_master' || latest.dispatchedBySuperMasterSessionId
      || smPanelState.delegatedWorkOrders.some((order) => order.workOrderId === latest.workOrderId);
    smPanelState.delegatedWorkOrders = smPanelState.delegatedWorkOrders.filter((order) => order.workOrderId !== latest.workOrderId);
    if (delegated) smPanelState.delegatedWorkOrders.unshift(latest);
    smPanelState.pendingVerifications = smPanelState.delegatedWorkOrders.filter((order) => (
      ['pending_verification', 'preparing', 'verifying'].includes(order.verificationStatus)
    ));
    if (refresh) refreshSuperMasterWorkOrderViews();
  }

  function refreshSuperMasterWorkOrderViews() {
    refreshRenderedSmVerificationCards();
    renderSuperMasterTopbarBadges();
    if (els.smLedgerModal && !els.smLedgerModal.classList.contains('hidden')) renderSuperMasterLedgerList();
  }

  function resolveLiveWorkOrderVerificationState(workOrderId, msg) {
    const wo = findCachedWorkOrderById(workOrderId);
    if (wo) {
      const vs = String(wo.verificationStatus || '').trim().toLowerCase();
      if (vs === 'verified') return { label: '已验收', cls: 'is-verified', fromLive: true };
      if (vs === 'rejected') return { label: '已打回', cls: 'is-blocked', fromLive: true };
      if (vs === 'escalated') return { label: '待拍板', cls: 'is-failed', fromLive: true };
      if (vs === 'pending_verification') return { label: '待验收', cls: 'is-pending', fromLive: true };
      const st = String(wo.status || '').trim().toLowerCase();
      if (st === 'blocked') return { label: '已阻塞', cls: 'is-blocked', fromLive: true };
      if (st === 'failed' || st === 'error' || st === 'stopped') return { label: '失败', cls: 'is-failed', fromLive: true };
      if (st === 'completed') return { label: '已交付', cls: 'is-verified', fromLive: true };
      if (st === 'running' || st === 'queued' || st === 'retrying') return { label: '执行中', cls: 'is-pending', fromLive: true };
    }
    const meta = msg && msg.superMasterVerificationMeta;
    let raw = (meta && meta.status) ? String(meta.status).trim().toLowerCase() : '';
    if (!raw && msg) {
      const content = String(msg.content || '');
      const m = content.match(/[（(](completed|blocked|failed|stopped|error)[）)]/i);
      if (m && m[1]) raw = m[1].toLowerCase();
    }
    if (raw === 'blocked') return { label: '已阻塞', cls: 'is-blocked', fromLive: false };
    if (raw === 'failed' || raw === 'error' || raw === 'stopped') return { label: '失败', cls: 'is-failed', fromLive: false };
    return { label: '已交付', cls: 'is-verified', fromLive: false };
  }

  function applySmVerificationStatusToCard(card, statusInfo) {
    if (!card || !statusInfo) return;
    const clsList = ['is-verified', 'is-pending', 'is-blocked', 'is-failed'];
    card.classList.remove(...clsList);
    card.classList.add(statusInfo.cls);
    const dot = card.querySelector('.sm-reply-dot');
    if (dot) {
      dot.classList.remove(...clsList);
      dot.classList.add(statusInfo.cls);
    }
    const statusEl = card.querySelector('.sm-reply-status');
    if (statusEl) {
      statusEl.classList.remove(...clsList);
      statusEl.classList.add(statusInfo.cls);
      statusEl.textContent = statusInfo.label;
    }
  }

  function refreshRenderedSmVerificationCards() {
    if (!els.messages) return;
    const cards = els.messages.querySelectorAll('.sm-verification-card[data-sm-wo-id]');
    for (const card of cards) {
      const woId = card.dataset.smWoId || '';
      if (!woId) continue;
      const liveInfo = resolveLiveWorkOrderVerificationState(woId, null);
      if (liveInfo && liveInfo.fromLive) {
        applySmVerificationStatusToCard(card, liveInfo);
      }
    }
  }

  function getWorkOrderNoticeOwnership(meta, liveWo) {
    const field = (name) => liveWo && liveWo[name] !== undefined
      ? liveWo[name] : (meta[name] !== undefined ? meta[name] : meta.summary?.[name]);
    const bucket = field('bucket');
    const verification = field('verificationStatus');
    if (bucket === 'needs_decision') return { label: '需你介入 · 已入待你拍板', kind: 'human' };
    if (bucket === 'completed_digest') {
      if (field('humanResolvedAt')) return { label: '已归档', kind: 'system' };
      if (field('supersededByWorkOrderId') || field('supersededBy') || field('autoArchivedReason') === 'superseded') {
        return { label: '已由新单接管 · 无需介入', kind: 'system' };
      }
      return { label: verification === 'verified' ? '系统已验收闭环' : '已归档', kind: 'system' };
    }
    if (bucket === 'in_flight') {
      return { label: verification === 'verifying' ? '系统自动验收中 · 无需介入'
        : verification === 'rejected' ? '已打回自动返工 · 无需介入' : '系统自动推进中', kind: 'system' };
    }
    if (field('humanResolvedAt')) return { label: '已归档', kind: 'system' };
    if (field('supersededByWorkOrderId')) return { label: '已由新单接管 · 无需介入', kind: 'system' };
    if (verification === 'escalated' || field('pendingHumanApproval') === true) {
      return { label: '需你介入 · 已入待你拍板', kind: 'human' };
    }
    if (verification === 'verifying') return { label: '系统自动验收中 · 无需介入', kind: 'system' };
    if (verification === 'rejected') return { label: '已打回自动返工 · 无需介入', kind: 'system' };
    if (verification === 'verified') return { label: '系统已验收闭环', kind: 'system' };
    const status = field('status');
    if (status === 'running' || status === 'queued') return { label: '系统自动推进中', kind: 'system' };
    if ((status === 'failed' || status === 'blocked') && (!verification || verification === 'pending_delivery')) {
      return { label: '待系统自动验收接管', kind: 'system' };
    }
    return null;
  }

  function applyWorkOrderNoticeOwnership(badge, ownership) {
    badge.className = `dispatch-ownership-pill${ownership ? ` is-${ownership.kind}` : ' hidden'}`;
    badge.textContent = ownership ? ownership.label : '';
  }

  function getWorkOrderNoticePresentation(meta, liveWo) {
    const status = (liveWo && liveWo.status) || meta.status || 'running';
    const title = (liveWo && liveWo.title) || meta.title || '派单任务';
    const mode = formatExecutionModeLabel((liveWo && liveWo.configSnapshot && liveWo.configSnapshot.executionMode) || meta.executionMode);
    const nodes = liveWo && liveWo.nodes ? Object.values(liveWo.nodes) : [];
    const total = nodes.length || (Array.isArray(meta.targetHostIds) ? meta.targetHostIds.length : 0);
    const done = nodes.filter((n) => n && n.status === 'completed').length;
    const executor = total === 1
      ? ((nodes[0] && (nodes[0].displayName || nodes[0].hostId)) || (meta.hostNames || [])[0] || (meta.targetHostIds || [])[0] || '')
      : '';
    return {
      status,
      ownership: getWorkOrderNoticeOwnership(meta, liveWo),
      text: [
        meta.kind === 'work_order_summary' ? `派单回执：${title}` : `派单：${title}`,
        ...(total === 1 && executor ? [`执行人：${executor}`] : (total > 1 ? [`节点 ${done}/${total}`] : [])),
        ...(mode ? [mode] : []),
      ].join(' · '),
    };
  }

  function refreshRenderedWorkOrderCards() {
    for (const row of els.messages.querySelectorAll('[data-work-order-id]')) {
      const id = row.dataset.workOrderId;
      const msg = state.messages.find((m) => row.dataset.messageId && m.messageId === row.dataset.messageId)
        || state.messages.findLast((m) => (m.workOrderMeta || m.dispatchMeta)?.workOrderId === id);
      if (!msg) continue;
      const info = getWorkOrderNoticePresentation(msg.workOrderMeta || msg.dispatchMeta, findRoomWorkOrder(state.activeSessionId, id));
      const badge = row.querySelector('.wo-status-pill');
      const ownershipBadge = row.querySelector('.dispatch-ownership-pill');
      const text = row.querySelector('.dispatch-notice-text');
      if (badge) {
        badge.className = `wo-status-pill is-${info.status}`;
        if (badge.textContent !== formatWorkOrderStatusText(info.status)) badge.textContent = formatWorkOrderStatusText(info.status);
      }
      if (text && text.textContent !== info.text) text.textContent = info.text;
      if (ownershipBadge) applyWorkOrderNoticeOwnership(ownershipBadge, info.ownership);
      row._dispatchPresentation = info;
    }
    for (const row of els.messages.children) {
      if (row._hasActivityDispatches) refreshDispatchActivitySummary(row.firstElementChild);
    }
    refreshRenderedSmVerificationCards();
  }

  function buildSmVerificationNoticeRow(msg) {
    const meta = (msg && msg.superMasterVerificationMeta && typeof msg.superMasterVerificationMeta === 'object')
      ? msg.superMasterVerificationMeta
      : {};
    const workOrderId = String(meta.workOrderId || '').trim();
    const title = extractSmVerificationWorkOrderTitle(msg);
    const statusInfo = resolveLiveWorkOrderVerificationState(workOrderId, msg);
    const cachedWo = workOrderId ? findCachedWorkOrderById(workOrderId) : null;
    const nodeName = String(
      meta.targetHostName || meta.targetHostId || (cachedWo && (cachedWo.targetDisplayName || cachedWo.targetHostId)) || '执行节点',
    ).trim();
    const repoLabel = String(
      meta.projectRepo
      || (cachedWo && cachedWo.projectRepo)
      || (meta.roomTitle && meta.roomTitle !== meta.roomId ? meta.roomTitle : '')
      || '',
    ).trim();
    const deliverySummary = String(meta.deliverySummary || '')
      .replace(/\[工单交付待验收\]/g, '')
      .trim();

    const row = document.createElement('div');
    row.className = 'sm-verification-notice-row';

    const card = document.createElement('div');
    card.className = `sm-reply-card sm-verification-card ${statusInfo.cls}`;
    if (workOrderId) card.dataset.smWoId = workOrderId;

    const head = document.createElement('div');
    head.className = 'sm-reply-card-head';

    const headMain = document.createElement('div');
    headMain.className = 'sm-reply-head-main';

    const dot = document.createElement('span');
    dot.className = `sm-reply-dot ${statusInfo.cls}`;
    dot.setAttribute('aria-hidden', 'true');
    headMain.appendChild(dot);

    const nodeEl = document.createElement('span');
    nodeEl.className = 'sm-reply-node';
    nodeEl.textContent = nodeName;
    nodeEl.title = nodeName;
    headMain.appendChild(nodeEl);

    const sep = document.createElement('span');
    sep.className = 'sm-reply-sep';
    sep.setAttribute('aria-hidden', 'true');
    sep.textContent = '·';
    headMain.appendChild(sep);

    const statusPill = document.createElement('span');
    statusPill.className = `sm-reply-status ${statusInfo.cls}`;
    statusPill.textContent = statusInfo.label;
    headMain.appendChild(statusPill);

    head.appendChild(headMain);

    const ledgerBtn = document.createElement('button');
    ledgerBtn.type = 'button';
    ledgerBtn.className = 'sm-reply-ledger-btn';
    ledgerBtn.title = '打开全局派单台账';
    const ledgerText = document.createElement('span');
    ledgerText.textContent = '台账';
    ledgerBtn.appendChild(ledgerText);
    ledgerBtn.appendChild(createActionSvg('chevron-right', 12));
    ledgerBtn.addEventListener('click', () => {
      openSuperMasterLedgerModal(workOrderId);
    });
    head.appendChild(ledgerBtn);

    card.appendChild(head);

    const titleRow = document.createElement('div');
    titleRow.className = 'sm-reply-card-title-row';
    const titleEl = document.createElement('span');
    titleEl.className = 'sm-reply-card-title';
    titleEl.textContent = title;
    titleRow.appendChild(titleEl);
    if (repoLabel) {
      const roomTag = document.createElement('span');
      roomTag.className = 'sm-reply-room';
      roomTag.textContent = repoLabel;
      titleRow.appendChild(roomTag);
    }
    card.appendChild(titleRow);

    if (deliverySummary) {
      const details = document.createElement('details');
      details.className = 'sm-reply-details';
      details.addEventListener('toggle', () => {
        card.classList.toggle('is-expanded', details.open);
      });

      const summary = document.createElement('summary');
      summary.className = 'sm-reply-details-summary';
      const chev = createActionSvg('chevron-right', 12);
      chev.classList.add('sm-reply-details-chevron');
      summary.appendChild(chev);
      const summaryText = document.createElement('span');
      summaryText.textContent = '查看节点回复';
      summary.appendChild(summaryText);
      details.appendChild(summary);

      const quote = document.createElement('div');
      quote.className = 'sm-reply-quote md-body';
      renderMarkdownToElement(quote, deliverySummary, []);
      details.appendChild(quote);

      card.appendChild(details);
    }

    row.appendChild(card);
    return row;
  }

  function buildSystemEventStripRow(msg) {
    const row = document.createElement('div');
    row.className = 'system-event-row';
    const strip = document.createElement('div');
    strip.className = 'system-event-strip';
    const sender = String((msg && msg.senderName) || '').trim();
    if (sender) {
      const senderEl = document.createElement('span');
      senderEl.className = 'system-event-sender';
      senderEl.textContent = sender;
      strip.appendChild(senderEl);
    }
    const textEl = document.createElement('span');
    textEl.className = 'system-event-text';
    textEl.textContent = String((msg && msg.content) || '').trim();
    strip.appendChild(textEl);
    row.appendChild(strip);

    const activeSessionId = state.activeSessionId;
    const readonly = isReadonlyWatchSession(getActiveSession());
    const paused = state.queuePausedMap?.get(activeSessionId) || null;
    const recoveredTurns = state.queueRecoveredMap?.get(activeSessionId) || null;
    const isFailedSystem = Boolean(msg && msg.role === 'system' && msg.status === 'failed' && msg.turnId);
    const meta = msg && msg.recoveryMeta && typeof msg.recoveryMeta === 'object' ? msg.recoveryMeta : null;
    const matchesPaused = Boolean(paused && paused.interruptedTurnId && paused.interruptedTurnId === msg.turnId);
    const resolvedAction = state.queueRecoveryResolutions?.get(activeSessionId)?.find((item) => item.turnId === msg.turnId)?.resolvedAction
      || meta?.resolvedAction || (recoveredTurns?.has(msg.turnId) ? 'resumed' : '');
    if (isFailedSystem && resolvedAction) {
      const badge = document.createElement('span');
      badge.className = 'queue-resolution-badge';
      badge.textContent = resolvedAction === 'skipped' ? '已跳过' : '已续跑';
      strip.appendChild(badge);
      return row;
    }
    const alreadyRecovered = Boolean(recoveredTurns?.has(msg.turnId)
      || state.queuedTurns.some((q) => q.sessionId === activeSessionId && q.recoverOfTurnId === msg.turnId));
    // Historical paused turns only keep action buttons while their pause is still active.
    const showActions = isFailedSystem && !readonly && !alreadyRecovered
      && (paused
        ? matchesPaused
        : Boolean(meta && meta.canResume !== false && !meta.paused && meta.reason !== 'pre_start_auto_retry'));
    if (showActions) {
      const actions = document.createElement('div');
      actions.className = 'system-event-actions';
      const recovering = Boolean(state.queueRecovering?.has(activeSessionId));
      const resumeBtn = document.createElement('button');
      resumeBtn.type = 'button';
      resumeBtn.className = 'queue-recover-btn queue-recover-btn-primary';
      resumeBtn.dataset.queueRecover = 'resume_interrupted';
      resumeBtn.textContent = recovering ? '正在恢复…' : '继续刚才那条';
      resumeBtn.disabled = recovering;
      resumeBtn.addEventListener('click', () => {
        recoverSessionQueue(activeSessionId, 'resume_interrupted', msg.turnId);
      });
      if (paused?.canResume !== false && meta?.canResume !== false) actions.appendChild(resumeBtn);

      if (matchesPaused) {
        const skipBtn = document.createElement('button');
        skipBtn.type = 'button';
        skipBtn.className = 'queue-recover-btn';
        skipBtn.dataset.queueRecover = 'skip_and_continue';
        skipBtn.textContent = '跳过并继续后续队列';
        skipBtn.disabled = recovering;
        skipBtn.addEventListener('click', () => {
          recoverSessionQueue(activeSessionId, 'skip_and_continue', msg.turnId);
        });
        actions.appendChild(skipBtn);
      }
      if (actions.childElementCount > 0) row.appendChild(actions);
    }
    return row;
  }

  function groupSuperMasterMessages(messages, sessionId, originalMessages = messages) {
    const output = [];
    const seen = new Set();
    const originalIndex = new Map(originalMessages.map((message, index) => [message, index]));
    let group = null;
    let groupSession = '';
    let previousMessage;
    for (const message of messages) {
      const run = message?.role === 'system' && message.superMasterRun;
      if (!run || typeof run !== 'object') {
        group = null;
        output.push(message);
        continue;
      }
      const nextTurn = message.turnId || run.turnId || '';
      const nextSession = message.sessionId || run.sessionId || sessionId;
      const identity = run.runId && JSON.stringify([nextSession, run.runId]);
      if (identity && seen.has(identity)) continue;
      if (identity) seen.add(identity);
      const legacyGap = (!previousMessage?.turnId || !message.turnId) && originalMessages !== messages
        && originalIndex.get(message) !== originalIndex.get(previousMessage) + 1;
      if (!group || message._unplacedCollab || legacyGap || nextSession !== groupSession || (group.turnId && nextTurn && group.turnId !== nextTurn)) {
        group = { ...message, turnId: nextTurn, _collabRuns: [run] };
        groupSession = nextSession;
        output.push(group);
      } else {
        group.turnId ||= nextTurn;
        group._collabRuns.push(run);
        if (message.content) group.content = [group.content, message.content].filter(Boolean).join('\n\n');
      }
      previousMessage = message;
      if (message._unplacedCollab) group = null;
    }
    return output;
  }

  function findSuperMasterBatchFocus(previousBatch, nextBatch, active) {
    if (!previousBatch?.contains(active) || !nextBatch) return null;
    const hint = active.closest('[data-source-failure-hint]');
    if (hint) {
      return Array.from(nextBatch.querySelectorAll('[data-source-failure-hint]')).find(
        (button) => button.dataset.sourceFailureHint === hint.dataset.sourceFailureHint,
      );
    }
    const jump = active.closest('.sm-jump-btn');
    if (jump) {
      return Array.from(nextBatch.querySelectorAll('.sm-jump-btn:not([data-source-failure-hint])')).find(
        (button) => button.dataset.sessionTarget === jump.dataset.sessionTarget && button.textContent === jump.textContent,
      );
    }
    const source = active.closest('.sm-source-item');
    if (!source || !active.matches('a[href]')) return null;
    const sourceIndex = Array.from(previousBatch.querySelectorAll('.sm-source-item'))
      .filter((item) => item.dataset.hostId === source.dataset.hostId).indexOf(source);
    const replacement = Array.from(nextBatch.querySelectorAll('.sm-source-item'))
      .filter((item) => item.dataset.hostId === source.dataset.hostId)[sourceIndex];
    const matches = (link) => link.getAttribute('href') === active.getAttribute('href') && link.textContent === active.textContent;
    const linkIndex = Array.from(source.querySelectorAll('a[href]')).filter(matches).indexOf(active);
    return Array.from(replacement?.querySelectorAll('a[href]') || []).filter(matches)[linkIndex];
  }

  function refreshDispatchActivitySummary(details) {
    const target = details.querySelector('.dispatch-activity-statuses');
    const counts = new Map();
    for (const row of details.children) {
      const info = row._dispatchPresentation;
      if (!info) continue;
      const add = (key) => counts.set(key, (counts.get(key) || 0) + 1);
      if (info.ownership?.kind === 'human' || info.status === 'escalated') add('human');
      if (info.status === 'blocked' || info.status === 'failed') add(info.status);
    }
    const badges = [];
    for (const [key, label] of [['human', '需你介入'], ['blocked', '阻塞'], ['failed', '失败']]) {
      const count = counts.get(key);
      if (!count) continue;
      const badge = document.createElement('span');
      badge.className = `sm-pill ${key === 'human' ? 'is-warn' : 'is-err'}`;
      badge.textContent = count === 1 ? label : `${label} ${count}`;
      badges.push(badge);
    }
    if (target.childElementCount !== badges.length
      || badges.some((badge, index) => !badge.isEqualNode(target.children[index]))) target.replaceChildren(...badges);
  }

  function isSuperMasterBatchSuperseded(runs, index) {
    if (!Array.isArray(runs) || index < 0 || index >= runs.length - 1) return false;
    const run = runs[index];
    const results = Array.isArray(run?.results) ? run.results : [];
    const unavailable = Array.isArray(run?.unavailableSources) ? run.unavailableSources : [];
    const receipts = results.length ? results : unavailable;
    if (!receipts.length) return false;
    const allPreflightFailed = receipts.every((r) =>
      r && r.status !== 'ok' && (
        r.preflightFailure === 'workspace_unavailable'
        || r.preflightFailure === 'readonly_unsupported'
        || r.status === 'mcp_unavailable'
      ));
    if (!allPreflightFailed) return false;
    return runs.slice(index + 1).some((later) => {
      const laterResults = Array.isArray(later?.results) ? later.results : [];
      const laterUnavailable = Array.isArray(later?.unavailableSources) ? later.unavailableSources : [];
      const laterReceipts = laterResults.length ? laterResults : laterUnavailable;
      const okCount = Number(later?.okCount ?? laterResults.filter((r) => r.status === 'ok').length);
      const pending = laterReceipts.filter((r) => r.status === 'pending' || r.status === 'running').length;
      const checked = Number(later?.checkedCount ?? laterReceipts.length);
      const missing = Math.max(0, checked - okCount - pending, Number(later?.unavailableCount ?? laterUnavailable.length) - pending);
      return okCount > 0 && pending === 0 && missing === 0;
    });
  }

  function buildSuperMasterRunCard(runs, entries = runs.map((run, index) => buildSuperMasterRunBatch(run, index, {
    superseded: isSuperMasterBatchSuperseded(runs, index),
  }))) {
    const row = document.createElement('div');
    row.className = 'sm-collab-row';
    row._collabRuns = runs;
    const dispatchCount = entries.filter((entry) => entry.classList.contains('dispatch-notice-row')).length;
    row._hasActivityDispatches = dispatchCount > 0;

    const details = document.createElement('details');
    details.className = 'sm-collab-card';
    const summary = document.createElement('summary');
    summary.className = 'sm-collab-summary';

    const totals = { checked: 0, ok: 0, pending: 0, missing: 0, incomplete: 0 };
    const sources = new Set();
    let severity = 0;
    let running = false;
    for (let runIndex = 0; runIndex < runs.length; runIndex += 1) {
      const run = runs[runIndex];
      const superseded = isSuperMasterBatchSuperseded(runs, runIndex);
      const unavailable = Array.isArray(run.unavailableSources) ? run.unavailableSources : [];
      const results = Array.isArray(run.results) ? run.results : [];
      const receipts = results.length ? results : unavailable;
      const checked = Number(run.checkedCount ?? receipts.length);
      const incomplete = results.filter(isIncompleteSuperMasterReceipt).length;
      const received = Number(run.okCount ?? results.filter((r) => r.status === 'ok').length);
      const pending = receipts.filter((r) => r.status === 'pending' || r.status === 'running').length;
      const missing = Math.max(0, checked - received - pending, Number(run.unavailableCount ?? unavailable.length) - pending);
      totals.checked += checked;
      totals.ok += Math.max(0, received - incomplete);
      totals.pending += pending;
      totals.missing += missing;
      totals.incomplete += incomplete;
      running ||= pending > 0 || run.status === 'running' || run.status === 'pending';
      if (!superseded) {
        if (receipts.concat(unavailable).some((r) => formatSuperMasterSourceStatus(r.status).cls === 'is-err')
            || ['failed', 'forbidden'].includes(run.status)) severity = 2;
        else if (missing || incomplete || !checked || (run.status && run.status !== 'completed')) severity = Math.max(1, severity);
      }
      for (const item of receipts) {
        if (item.hostId) sources.add(item.hostId);
      }
    }
    const stats = dispatchCount
      ? [...(runs.length ? [`协查 ${runs.length} 批`] : []), `派单 ${dispatchCount} 条`]
      : ['协作核查', `${runs.length} 批`, `${totals.ok} 返回`, `${totals.missing} 未返回`,
        ...(totals.incomplete ? [`${totals.incomplete} 未查到`] : []),
        ...(totals.pending ? [`${totals.pending} 核查中`] : [])];
    for (const text of stats) {
      const part = document.createElement('span');
      part.className = 'sm-collab-stat';
      part.textContent = text;
      summary.appendChild(part);
    }
    details.appendChild(summary);
    if (dispatchCount) {
      const statuses = document.createElement('span');
      statuses.className = 'dispatch-activity-statuses';
      summary.appendChild(statuses);
    }
    const counts = document.createElement('div');
    counts.className = 'sm-collab-counts';
    counts.hidden = runs.length === 0;
    if (runs.length) {
      const statusPill = document.createElement('span');
      statusPill.className = `sm-pill ${severity === 2 ? 'is-err' : severity || running ? 'is-warn' : 'is-ok'}`;
      const statusLabel = severity === 2 ? '核查异常'
        : totals.missing || totals.incomplete || (severity && !running) ? '未查全' : '';
      statusPill.textContent = [statusLabel, running ? '核查中' : ''].filter(Boolean).join(' · ') || '全部已回执';
      summary.appendChild(statusPill);
      counts.textContent = `${totals.checked} 次来源核查 · ${sources.size} 个已识别独立来源`;
    }
    details.append(counts, ...entries);
    if (dispatchCount) refreshDispatchActivitySummary(details);
    row.appendChild(details);
    return row;
  }

  function activityEntryKey(entry) {
    if (entry._activityRun) return entry.dataset.runId ? `run:${entry.dataset.runId}` : entry._activityRun;
    return `dispatch:${entry.dataset.renderKey}`;
  }

  function reconcileTimelineActivities(container, output) {
    const isDispatch = (row) => row?.classList.contains('dispatch-notice-row');
    const entriesOf = (row) => row._collabRuns
      ? Array.from(row.firstElementChild.children).slice(2) : [row];
    const previousGroups = new Map();
    const openEntries = new Set();
    const usedKeys = new Set();
    const prefix = `${state.activeSessionId}:message:collab:`;
    const active = document.activeElement;
    const activeGroup = active?.closest('.sm-collab-row');
    const activeEntry = active?.closest('.sm-collab-body, .dispatch-notice-row');
    const activeKey = activeGroup?.dataset.renderKey.startsWith(prefix) && !activeEntry
      ? activityEntryKey(entriesOf(activeGroup)[0])
      : activeEntry && container.contains(activeEntry) ? activityEntryKey(activeEntry) : null;
    for (const row of container.children) {
      if (!row._collabRuns || !row.dataset.renderKey.startsWith(prefix)) continue;
      for (const entry of entriesOf(row)) {
        const key = activityEntryKey(entry);
        previousGroups.set(key, row.dataset.renderKey);
        if (row.firstElementChild.open) openEntries.add(key);
      }
    }

    const rows = Array.from(output.children);
    for (let index = 0; index < rows.length; index += 1) {
      const first = rows[index];
      if (!first._collabRuns && !isDispatch(first)) continue;
      let turn = first._activityTurn;
      const members = [first];
      while (index + 1 < rows.length) {
        const next = rows[index + 1];
        if ((!next._collabRuns && !isDispatch(next))
          || (members.at(-1)._collabRuns && next._collabRuns)
          || next._activitySession !== first._activitySession
          || (turn && next._activityTurn && turn !== next._activityTurn)) break;
        turn ||= next._activityTurn;
        members.push(next);
        index += 1;
      }
      if (members.length === 1 && isDispatch(first)) continue;
      const entries = members.flatMap(entriesOf);
      const keys = entries.map(activityEntryKey);
      const runs = members.flatMap((member) => member._collabRuns || []);
      let group = first;
      if (members.length > 1) {
        const after = rows[index].nextElementSibling;
        let batch = 0;
        const normalizedEntries = entries.map((entry) => {
          if (!entry._activityRun) return entry;
          const idx = batch++;
          const superseded = isSuperMasterBatchSuperseded(runs, idx);
          if (entry.classList.contains('is-superseded-preflight') !== superseded) {
            return buildSuperMasterRunBatch(entry._activityRun, idx, { superseded });
          }
          entry.firstElementChild.textContent = formatSuperMasterBatchLabel(entry._activityRun, idx);
          return entry;
        });
        group = buildSuperMasterRunCard(runs, normalizedEntries);
        group._renderSignature = JSON.stringify(members.map((member) => member._renderSignature));
        output.insertBefore(group, after);
        for (const member of members) {
          if (member.parentNode === output) member.remove();
        }
      }
      const baseKey = prefix + (runs[0]?.runId || first.dataset.renderKey);
      group.dataset.renderKey = keys.map((key) => previousGroups.get(key))
        .find((key) => key && !usedKeys.has(key))
        || (usedKeys.has(baseKey) ? `${baseKey}:${index}` : baseKey);
      usedKeys.add(group.dataset.renderKey);
      restoreMessageDetails(group, group.dataset.renderKey);
      if (keys.some((key) => openEntries.has(key)) || (!activeGroup && keys.includes(activeKey))) {
        group.firstElementChild.open = true;
      }
    }
    const reused = reconcileMessageRows(container, output);
    if (activeKey && document.activeElement !== active) {
      const entry = Array.from(container.querySelectorAll('.sm-collab-body, .dispatch-notice-row'))
        .find((item) => activityEntryKey(item) === activeKey);
      const summary = entry?.closest('.sm-collab-card')?.firstElementChild;
      const target = (activeEntry && findActivityEntryFocus(activeEntry, entry, active))
        || summary || entry?.querySelector('.dispatch-notice-btn');
      target?.focus({ preventScroll: true });
    }
    return reused;
  }

  function findActivityEntryFocus(previous, next, active) {
    if (previous?._activityRun) return findSuperMasterBatchFocus(previous, next, active);
    if (!next) return null;
    return next.querySelector(active.matches('.dispatch-notice-quote-btn')
      ? '.dispatch-notice-quote-btn' : '.dispatch-notice-btn:not(.dispatch-notice-quote-btn)');
  }

  function patchSuperMasterRunCard(row, candidate) {
    const details = row.firstElementChild;
    const nextDetails = candidate.firstElementChild;
    details.open = nextDetails.open;
    const [summary, counts, ...entries] = details.children;
    const [nextSummary, nextCounts, ...nextEntries] = nextDetails.children;
    if (!summary.isEqualNode(nextSummary)) summary.replaceChildren(...nextSummary.childNodes);
    if (counts.textContent !== nextCounts.textContent) counts.textContent = nextCounts.textContent;
    counts.hidden = nextCounts.hidden;
    const oldEntries = new Map(entries.map((entry) => [activityEntryKey(entry), entry]));
    const active = document.activeElement;
    let restoreFocus = null;
    const nextRows = nextEntries.map((next) => {
      const old = oldEntries.get(activityEntryKey(next));
      if (old && next._activityRun && old.firstElementChild.textContent !== next.firstElementChild.textContent) {
        old.firstElementChild.textContent = next.firstElementChild.textContent;
      }
      const entry = old && (next._activityRun ? old.isEqualNode(next)
        : old._renderSignature === next._renderSignature && old.firstElementChild.isEqualNode(next.firstElementChild))
        ? old : next;
      if (old?.contains(active)) {
        restoreFocus = old === entry ? active : findActivityEntryFocus(old, entry, active) || summary;
      }
      return entry;
    });
    const keep = new Set(nextRows);
    const lostFocus = active && entries.some((entry) => !keep.has(entry) && entry.contains(active));
    for (const entry of entries) {
      if (!keep.has(entry)) entry.remove();
    }
    let cursor = counts.nextElementSibling;
    for (const entry of nextRows) {
      if (entry !== cursor) details.insertBefore(entry, cursor);
      else cursor = cursor.nextElementSibling;
    }
    if ((restoreFocus || lostFocus) && document.activeElement !== (restoreFocus || summary)) {
      (restoreFocus || summary).focus({ preventScroll: true });
    }
    row._collabRuns = candidate._collabRuns;
    row._hasActivityDispatches = candidate._hasActivityDispatches;
    row._renderSignature = candidate._renderSignature;
  }

  function formatLocalDateTime(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    if (Number.isNaN(d.getTime())) return String(ts).replace('T', ' ').slice(0, 19);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function formatSuperMasterBatchLabel(run, index) {
    return `第 ${index + 1} 批${run.createdAt ? ` · ${formatLocalDateTime(run.createdAt)}` : ''}`;
  }

  function buildSuperMasterRunBatch(run, index, { superseded = false } = {}) {
    const body = document.createElement('div');
    body.className = superseded ? 'sm-collab-body is-superseded-preflight' : 'sm-collab-body';
    body._activityRun = run;
    if (run.runId) body.dataset.runId = run.runId;
    const batchLabel = document.createElement('div');
    batchLabel.className = 'sm-collab-batch-label';
    batchLabel.textContent = formatSuperMasterBatchLabel(run, index);
    body.appendChild(batchLabel);

    const unavailable = Array.isArray(run.unavailableSources) ? run.unavailableSources : [];
    const warnings = unavailable.filter((u) => !['pending', 'running'].includes(u.status));
    if (warnings.length > 0 && !superseded) {
      const warnBox = document.createElement('div');
      warnBox.className = 'sm-warn-box';
      if (run.requiredMcp) {
        warnBox.textContent = '核查未完成，原因见各来源回执。';
      } else {
        const missingDesc = warnings
          .map((u) => `${u.displayName || u.hostId}（${formatSuperMasterSourceStatus(u.status).label}${u.error ? `：${u.error}` : ''}）`)
          .join('；');
        warnBox.textContent = `未查全提醒：${missingDesc}`;
      }
      body.appendChild(warnBox);
    }

    const results = Array.isArray(run.results) && run.results.length ? run.results : unavailable;
    if (results.length > 0) {
      const list = document.createElement('div');
      list.className = 'sm-source-list';
      for (const item of results) {
        const itemEl = document.createElement('div');
        itemEl.className = 'sm-source-item';
        if (item.hostId) itemEl.dataset.hostId = item.hostId;

        const head = document.createElement('div');
        head.className = 'sm-source-head';

        const nameEl = document.createElement('span');
        nameEl.className = 'sm-source-name';
        nameEl.textContent = item.displayName || item.hostId || 'Agent';
        head.appendChild(nameEl);

        const st = isIncompleteSuperMasterReceipt(item)
          ? { label: '未查到', cls: 'is-warn' } : formatSuperMasterSourceStatus(item.status);
        const badge = document.createElement('span');
        badge.className = `sm-pill ${superseded ? 'is-muted' : st.cls}`;
        badge.textContent = st.label;
        head.appendChild(badge);

        if (item.checkedAt) {
          const timeEl = document.createElement('span');
          timeEl.className = 'sm-source-time';
          timeEl.textContent = formatLocalDateTime(item.checkedAt);
          head.appendChild(timeEl);
        }
        itemEl.appendChild(head);

        const answerText = item.status === 'ok' ? String(item.answer || '').trim() : '';
        if (item.status === 'ok' && answerText) {
          const quoteEl = document.createElement('div');
          quoteEl.className = 'sm-source-quote md-body';
          renderMarkdownToElement(quoteEl, answerText, []);
          itemEl.appendChild(quoteEl);
        } else if (!superseded && run.requiredMcp && !['ok', 'pending', 'running'].includes(item.status)) {
          itemEl.appendChild(window.superMasterSourceFailure.render(run, item));
        } else {
          const emptyEl = document.createElement('div');
          emptyEl.className = `sm-source-empty${item.status === 'ok' || superseded ? '' : ' is-err'}`;
          emptyEl.textContent = item.status === 'ok'
            ? '（节点返回空内容）'
            : (item.error || (['pending', 'running'].includes(item.status) ? '正在等待节点回执' : '未能获取该节点回执'));
          itemEl.appendChild(emptyEl);
        }

        list.appendChild(itemEl);
      }
      if (superseded) {
        const diag = document.createElement('details');
        diag.className = 'sm-superseded-details';
        const diagSummary = document.createElement('summary');
        diagSummary.className = 'sm-superseded-summary';
        diagSummary.textContent = '首轮预检未命中（已由后续批次补查成功，点击查看诊断）';
        diag.append(diagSummary, list);
        body.appendChild(diag);
      } else {
        body.appendChild(list);
      }
    }

    const relatedWos = Array.isArray(run.relatedWorkOrders) ? run.relatedWorkOrders : [];
    if (relatedWos.length > 0) {
      const actions = document.createElement('div');
      actions.className = 'sm-jump-actions';
      for (const wo of relatedWos) {
        if (wo.roomId) {
          const grpBtn = document.createElement('button');
          grpBtn.type = 'button';
          grpBtn.className = 'sm-jump-btn';
          grpBtn.dataset.sessionTarget = wo.roomId;
          grpBtn.textContent = `打开 Group：${wo.roomTitle || wo.roomId} ↗`;
          grpBtn.addEventListener('click', () => selectSession(wo.roomId));
          actions.appendChild(grpBtn);
        }
        if (wo.targetSessionId) {
          const execBtn = document.createElement('button');
          execBtn.type = 'button';
          execBtn.className = 'sm-jump-btn';
          execBtn.dataset.sessionTarget = wo.targetSessionId;
          execBtn.textContent = `打开执行会话 ↗`;
          execBtn.addEventListener('click', () => selectSession(wo.targetSessionId));
          actions.appendChild(execBtn);
        }
      }
      if (actions.childNodes.length > 0) {
        body.appendChild(actions);
      }
    }

    return body;
  }

  function renderMessages({ forceScroll = false } = {}) {
    if (!forceScroll && hasActiveSelectionInMessages()) {
      state.deferredRenderMessages = true;
      ensureSelectionDeferredRenderListener();
      return;
    }
    state.deferredRenderMessages = false;
    boundMessageWindow();
    closeMsgMoreMenu();
    const prevScrollTop = els.messages.scrollTop;
    const shouldStick = forceScroll || state.autoScrollPinned;
    captureMessageDetails();
    const output = document.createDocumentFragment();
    let renderingMessage = null;
    let renderingMessageIndex = 0;
    const renderedAnchors = new WeakSet();
    const renderedAnchorRuns = new WeakSet();
    const appendRow = (row) => {
      const m = renderingMessage;
      if (m && !m._completedExecutionTrace && !m._liveTurnAnchor) {
        renderedAnchors.add(m);
        if (Array.isArray(m._collabRuns)) {
          for (const run of m._collabRuns) {
            if (run && typeof run === 'object') renderedAnchorRuns.add(run);
          }
        }
      }
      const identity = row.dataset.liveSingleStream || row.dataset.completedTraceTurnId
        ? `trace:${row.dataset.completedTraceTurnId || state.streamingTurnId || 'active'}`
        : row.dataset.liveRoomStreamTurnId
          ? `room-stream:${row.dataset.liveRoomStreamTurnId}`
          : row.dataset.mcpServerId
            ? `mcp:${row.dataset.mcpServerId}`
          : row.dataset.githubAuthKey
            ? `github:${row.dataset.githubAuthKey}`
          : m
            ? `message:${m.messageId || m.id || JSON.stringify([m.turnId, m.role, m.senderId, m.createdAt, renderingMessageIndex])}`
            : `status:${output.children.length}`;
      row.dataset.renderKey ||= `${state.activeSessionId}:${identity}`;
      row._renderSignature = row._collabRuns || m ? computeMessagesRenderSignature(row._collabRuns || [m]) : '';
      if (row._collabRuns || row.classList.contains('dispatch-notice-row')) {
        row._activityTurn = m?.turnId;
        row._activitySession = m?.sessionId || m?.superMasterRun?.sessionId || state.activeSessionId;
      } else {
        restoreMessageDetails(row, row.dataset.renderKey);
      }
      output.appendChild(row);
    };
    if (state.messagePaging.hasMore) {
      const earlier = document.createElement('button');
      earlier.type = 'button';
      earlier.className = 'message-page-control';
      earlier.dataset.messagePage = 'earlier';
      earlier.textContent = state.messagePaging.loading ? '正在加载…' : '加载更早消息';
      earlier.disabled = state.messagePaging.loading;
      earlier.addEventListener('click', loadEarlierMessages);
      appendRow(earlier);
    }
    if (state.loadingSession && state.messages.length === 0 && !state.streamingTurnId) {
      renderTurnRail([]);
      const wrap = document.createElement('div');
      wrap.className = 'session-loading-state';
      wrap.setAttribute('role', 'status');
      const spinner = document.createElement('div');
      spinner.className = 'loading-spinner';
      spinner.setAttribute('aria-hidden', 'true');
      const label = document.createElement('div');
      label.className = 'loading-label';
      label.textContent = '正在同步会话历史…';
      wrap.appendChild(spinner);
      wrap.appendChild(label);
      appendRow(wrap);
      reconcileMessageRows(els.messages, output);
      ensureLiveTurnTimerTicker();
      return;
    }
    const activeRoomForOrder = getActiveSession();
    const inRoomRender = isRoomSession(activeRoomForOrder);
    const directHistory = !inRoomRender && !activeRoomForOrder?.isSuperMaster;
    const activeSingleStream = !inRoomRender && state.streamingTurnId
      ? state.sessionStreams.get(state.activeSessionId) || {
        turnId: state.streamingTurnId, text: state.streamingText, tool: state.streamingTool, tools: state.streamingTools,
      } : null;
    const liveStreams = inRoomRender ? getActiveRoomStreams() : activeSingleStream ? [activeSingleStream] : [];
    const activeTurnIds = new Set(liveStreams.flatMap((stream) => [stream.turnId, ...(stream.steeredTurnIds || [])]));
    const completedTraces = Array.from(state.completedExecutionTraces.values())
      .filter((trace) => trace.sessionId === state.activeSessionId && !activeTurnIds.has(trace.turnId));
    const hasMessages = state.messages.length > 0 || liveStreams.length > 0 || state.syncingSessionState
      || githubAuth?.hasCards(state.activeSessionId);
    if (!hasMessages) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      const h3 = document.createElement('h3');
      const p = document.createElement('p');
      if (state.theme === 'tech') {
        h3.textContent = '今天想推进什么任务？';
        p.textContent = '直接输入指令、粘贴截图，或在左侧选择工作区继续开发与排查。';
      } else if (state.theme === 'business') {
        const m = getThemedMemberDisplay(state.member);
        h3.textContent = m.name ? `你好，${m.name}` : '开始新对话';
        p.textContent = '可直接发消息、上传文件或截图，在对应工作区里高效处理任务。';
      } else {
        h3.textContent = `你好，${state.member ? state.member.displayName : ''}`;
        p.textContent = '可以直接发消息、粘贴截图，或让家里电脑在对应工作区里继续处理任务。';
      }
      empty.appendChild(h3);
      empty.appendChild(p);
      appendRow(empty);
      reconcileMessageRows(els.messages, output);
      renderTurnRail([]);
      ensureLiveTurnTimerTicker();
      return;
    }

    const buildLiveStreamRow = (live) => {
      const rs = live.stream;
      const row = document.createElement('div');
      row.className = 'msg-row assistant';
      row._liveTurn = { ...live, stream: { ...rs } };
      if (!inRoomRender) {
        row.dataset.liveSingleStream = '1';
        return row;
      }
      row.dataset.liveRoomStreamTurnId = String(rs.turnId || '');
      const sRow = document.createElement('div');
      sRow.className = 'msg-sender-row';
      const pid = rs.participantId || rs.hostId || '';
      const pMeta = pid ? resolveRoomParticipantMeta(activeRoomForOrder, pid) : null;
      appendRoomSenderAvatar(sRow, { isUser: false, senderKey: pid || rs.displayName, adapterType: rs.adapterType || '' });
      const sName = document.createElement('span');
      sName.className = 'msg-sender-name';
      sName.textContent = rs.displayName || (pMeta && pMeta.displayName) || pid || 'Agent';
      sRow.appendChild(sName);
      if (activeRoomForOrder && activeRoomForOrder.leadHostId && pid === activeRoomForOrder.leadHostId) {
        const leadBadge = document.createElement('span');
        leadBadge.className = 'msg-lead-badge';
        leadBadge.textContent = '群主';
        sRow.appendChild(leadBadge);
      }
      if (rs.sameHostShared || (pMeta && pMeta.sameHostShared)) {
        const sameBadge = document.createElement('span');
        sameBadge.className = 'msg-same-host-badge';
        sameBadge.textContent = '同机';
        sameBadge.title = `同一台宿主机：${(pMeta && pMeta.hostDisplayName) || rs.hostId || ''}`;
        sRow.appendChild(sameBadge);
      }
      if (rs.adapterType) {
        const sBadge = document.createElement('span');
        sBadge.className = 'msg-sender-badge';
        sBadge.textContent = String(rs.adapterType).toUpperCase();
        sRow.appendChild(sBadge);
      }
      const streamModel = rs.effectiveModel || resolveRoomParticipantModel(activeRoomForOrder, pid);
      if (streamModel) {
        appendModelBadge(sRow, streamModel, !rs.effectiveModel);
      }
      row.appendChild(sRow);
      return row;
    };

    const { entries, prompts, roots } = orderChatMessages(state.messages, liveStreams, inRoomRender, state.messagePaging, directHistory);
    const orderedMessages = groupSuperMasterMessages(
      attachCompletedExecutionTraces(entries, completedTraces, { directHistory, history: state.messages }), state.activeSessionId, state.messages,
    );

    // Copy the same owned replies the timeline places under each prompt.
    const msgToTurnBundle = new WeakMap();
    for (const entry of orderedMessages) {
      if (!entry?.content || entry.dispatchMeta || entry.superMasterRun) continue;
      const userMsg = prompts.get(roots.get(entry));
      if (!userMsg) continue;
      let bundle = msgToTurnBundle.get(userMsg);
      if (!bundle) {
        bundle = { userMsg, replies: [] };
        msgToTurnBundle.set(userMsg, bundle);
      }
      bundle.replies.push(entry);
      msgToTurnBundle.set(entry, bundle);
    }

    const userTurnEntries = [];
    let currentTurnNum = 0;

    const pushRoomAgentRailEntry = (el, senderName, rawContent, fallbackText = '') => {
      if (!inRoomRender || !el) return;
      const name = String(senderName || 'Agent').trim();
      const snippet = String(rawContent || '')
        .replace(/[#*`>_~[\]()]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim() || fallbackText;
      const badgePrefix = currentTurnNum > 0 ? `#${currentTurnNum} · ` : '';
      userTurnEntries.push({
        kind: 'agent',
        turnNum: currentTurnNum,
        badge: `${badgePrefix}${name}`,
        el,
        preview: snippet.length > 36 ? `${snippet.slice(0, 36)}…` : snippet,
      });
    };

    const isSuperMasterRoomDispatchNoise = (msg) => {
      if (!msg || msg.role !== 'system' || !msg.dispatchMeta || !msg.dispatchMeta.workOrderId) return false;
      const meta = msg.dispatchMeta;
      const liveWo = findRoomWorkOrder(state.activeSessionId, meta.workOrderId);
      return Boolean(
        meta.kind === 'work_order_verification'
        || msg.senderName === 'Super Master 验收'
        || (liveWo && liveWo.dispatchedBySuperMasterSessionId)
        || (meta.summary && meta.summary.dispatchedBySuperMasterSessionId),
      );
    };

    const latestRoomWorkOrderMsgIndex = new Map();
    if (inRoomRender) {
      for (let i = 0; i < orderedMessages.length; i += 1) {
        const msg = orderedMessages[i];
        if (!msg || msg.role !== 'system' || !msg.dispatchMeta || !msg.dispatchMeta.workOrderId) continue;
        if (isSuperMasterRoomDispatchNoise(msg)) continue;
        latestRoomWorkOrderMsgIndex.set(msg.dispatchMeta.workOrderId, i);
      }
    }

    for (let msgIdx = 0; msgIdx < orderedMessages.length; msgIdx += 1) {
      const m = orderedMessages[msgIdx];
      renderingMessage = m;
      renderingMessageIndex = msgIdx;
      if (m && m._completedExecutionTrace) {
        const anchorMsg = m._traceAnchorMessage;
        const anchorRendered = !anchorMsg
          || renderedAnchors.has(anchorMsg)
          || Boolean(anchorMsg.superMasterRun && renderedAnchorRuns.has(anchorMsg.superMasterRun));
        if (!anchorRendered) continue;
        const row = document.createElement('div');
        row.className = 'msg-row assistant';
        row.dataset.completedTraceTurnId = m._completedExecutionTrace.turnId;
        row.appendChild(createExecutionTrace(m._completedExecutionTrace));
        appendRow(row);
        continue;
      }
      if (m?._liveTurnAnchor) {
        const { stream } = m._liveTurnAnchor;
        const row = buildLiveStreamRow(m._liveTurnAnchor);
        appendRow(row);
        pushRoomAgentRailEntry(row, stream.displayName || stream.hostId || 'Agent', stream.text, liveTurnStatus(stream));
        continue;
      }
      if (m.hidden === true) continue;
      const isUser = m.role === 'user';
      if (m.role === 'system' && m.compactMeta) {
        const divider = document.createElement('div');
        divider.className = 'context-compact-divider';
        divider.setAttribute('role', 'status');
        divider.textContent = m.content;
        appendRow(divider);
        continue;
      }
      if (m._collabRuns) {
        appendRow(buildSuperMasterRunCard(m._collabRuns));
        continue;
      }
      const rawContentTrimmed = typeof m.content === 'string' ? m.content.trim() : '';
      const isSmVerificationNotice = Boolean(
        m.superMasterVerificationMeta
        || (m.role === 'system' && (
          rawContentTrimmed.startsWith('[工单交付待验收]')
          || /^工单「.+」已交付/.test(rawContentTrimmed)
        )),
      );
      if (isSmVerificationNotice) {
        appendRow(buildSmVerificationNoticeRow(m));
        continue;
      }
      const workOrderMeta = m.workOrderMeta || m.dispatchMeta;
      const isWorkOrderCard = m.role === 'system' && workOrderMeta && workOrderMeta.workOrderId;
      if (isWorkOrderCard) {
        const meta = workOrderMeta;
        if (inRoomRender && !m.workOrderMeta) {
          if (isSuperMasterRoomDispatchNoise(m)) {
            continue;
          }
          if (latestRoomWorkOrderMsgIndex.get(meta.workOrderId) !== msgIdx) {
            continue;
          }
        }
        const liveWo = findRoomWorkOrder(state.activeSessionId, meta.workOrderId);
        const presentation = getWorkOrderNoticePresentation(meta, liveWo);
        const statusVal = presentation.status;
        const noticeRow = document.createElement('div');
        noticeRow.className = 'dispatch-notice-row';
        noticeRow._dispatchPresentation = presentation;
        if (m.messageId) noticeRow.dataset.messageId = m.messageId;
        const card = document.createElement('div');
        card.className = 'dispatch-notice-card';

        const badges = document.createElement('div');
        badges.className = 'dispatch-notice-statuses';
        const statusBadge = document.createElement('span');
        statusBadge.className = `wo-status-pill is-${statusVal}`;
        statusBadge.textContent = formatWorkOrderStatusText(statusVal);
        badges.appendChild(statusBadge);
        const ownershipBadge = document.createElement('span');
        applyWorkOrderNoticeOwnership(ownershipBadge, presentation.ownership);
        badges.appendChild(ownershipBadge);
        const text = document.createElement('span');
        text.className = 'dispatch-notice-text';
        text.textContent = presentation.text;
        card.append(text, badges);

        const jumpBtn = document.createElement('button');
        jumpBtn.type = 'button';
        jumpBtn.className = 'dispatch-notice-btn';
        jumpBtn.textContent = '查看派单详情 →';
        jumpBtn.addEventListener('click', () => {
          openWorkOrderDetail(meta.workOrderId);
        });
        card.appendChild(buildDispatchNoticeActions(jumpBtn, m, activeRoomForOrder));
        noticeRow.appendChild(card);
        noticeRow.dataset.workOrderId = meta.workOrderId;
        appendRow(noticeRow);
        continue;
      }
      const isSystemDispatch = m.role === 'system' && m.dispatchMeta && m.dispatchMeta.sessionId;
      if (isSystemDispatch) {
        const noticeRow = document.createElement('div');
        noticeRow.className = 'dispatch-notice-row';
        if (m.messageId) noticeRow.dataset.messageId = m.messageId;
        const card = document.createElement('div');
        card.className = 'dispatch-notice-card';
        const text = document.createElement('span');
        text.className = 'dispatch-notice-text';
        const meta = m.dispatchMeta;
        const modeTag = meta.executionMode === 'autopilot'
          ? 'Autopilot'
          : (meta.executionMode === 'hitl' ? '改前确认' : '');
        const summaryParts = [
          `已派单给「${meta.hostName || meta.hostId || 'Agent'}」`,
          `工作区：${meta.workspaceTitle || '默认隔离目录'}`,
          ...(modeTag ? [modeTag] : []),
        ];
        text.textContent = summaryParts.join(' · ');
        const jumpBtn = document.createElement('button');
        jumpBtn.type = 'button';
        jumpBtn.className = 'dispatch-notice-btn';
        jumpBtn.textContent = '打开执行会话 ↗';
        jumpBtn.addEventListener('click', () => {
          selectSession(meta.sessionId).catch((err) => {
            alert(`无法打开执行会话：${(err && err.message) || err}`);
          });
        });
        card.appendChild(text);
        card.appendChild(buildDispatchNoticeActions(jumpBtn, m, activeRoomForOrder));
        noticeRow.appendChild(card);
        appendRow(noticeRow);
        continue;
      }
      if (m.role === 'system') {
        if (!String(m.content || '').trim() && !(m.status === 'failed' && m.turnId)) continue;
        appendRow(buildSystemEventStripRow(m));
        continue;
      }
      if (m.role === 'peer_agent') {
        const peerRow = document.createElement('div');
        const dir = String(m.peerDirection || 'incoming');
        const isOutgoing = dir === 'outgoing' || dir === 'reply_outgoing';
        const isReplyDir = dir === 'reply_incoming' || dir === 'reply_outgoing';
        peerRow.className = `msg-row peer-agent${isOutgoing ? ' peer-outgoing' : ' peer-incoming'}`;

        const metaRow = document.createElement('div');
        metaRow.className = 'peer-msg-meta';

        const dirBadge = document.createElement('span');
        dirBadge.className = 'peer-msg-badge';
        if (dir === 'reply_incoming') {
          dirBadge.textContent = '跨会话回复';
        } else if (dir === 'reply_outgoing') {
          dirBadge.textContent = '已回复对方会话';
        } else if (dir === 'outgoing') {
          dirBadge.textContent = '发往其他会话';
        } else {
          dirBadge.textContent = '来自其他会话';
        }
        metaRow.appendChild(dirBadge);

        const peerTitle = isOutgoing
          ? (m.toSessionTitle || m.toSessionId || '目标会话')
          : (m.fromSessionTitle || m.fromSessionId || '来源会话');
        const peerId = isOutgoing ? (m.toSessionId || '') : (m.fromSessionId || '');
        const targetSpan = document.createElement('span');
        targetSpan.className = 'peer-msg-target';
        targetSpan.textContent = peerId && peerTitle !== peerId ? `${peerTitle} (${peerId})` : (peerTitle || peerId);
        metaRow.appendChild(targetSpan);

        const statusRaw = String(m.deliveryStatus || (isReplyDir ? 'delivered' : 'queued')).toLowerCase();
        const statusLabels = {
          queued: '已入队',
          delivered: '已送达',
          processed: '已处理',
          rejected: '已拒收',
          offline: '对方离线',
          not_found: '未找到',
        };
        const statusPill = document.createElement('span');
        statusPill.className = `peer-status-pill is-${statusRaw.replace(/[^a-z0-9_-]/g, '')}`;
        statusPill.textContent = statusLabels[statusRaw] || statusRaw;
        if (m.peerReason) {
          statusPill.title = String(m.peerReason);
        }
        metaRow.appendChild(statusPill);
        peerRow.appendChild(metaRow);

        const peerBubble = document.createElement('div');
        peerBubble.className = 'msg-bubble md-body peer-msg-bubble';
        renderMarkdownToElement(peerBubble, m.content || '', m.attachments || []);
        peerRow.appendChild(peerBubble);
        appendRow(peerRow);
        continue;
      }
      let cleanedUserText = '';
      if (isUser) {
        cleanedUserText = stripSystemInjections(m.content || '');
        const hasAtt = Array.isArray(m.attachments) && m.attachments.length > 0;
        if (!cleanedUserText && !hasAtt) continue;
      } else {
        const hasAssistantText = Boolean(String(m.content || '').trim());
        const hasAtt = Array.isArray(m.attachments) && m.attachments.length > 0;
        if (!hasAssistantText && !hasAtt) continue;
      }
      const row = document.createElement('div');
      row.className = `msg-row ${isUser ? 'user' : 'assistant'}${m._optimistic ? ' optimistic' : ''}`;
      row.dataset.messageId = m.messageId || '';
      if (m.turnId) row.dataset.turnId = m.turnId;
      if (isUser) {
        currentTurnNum += 1;
        const previewLine = cleanedUserText.replace(/\s+/g, ' ').trim() || '[附件消息]';
        userTurnEntries.push({
          kind: 'turn',
          turnNum: currentTurnNum,
          badge: `#${currentTurnNum}`,
          el: row,
          preview: previewLine.length > 48 ? `${previewLine.slice(0, 48)}…` : previewLine,
        });
      } else if (inRoomRender) {
        pushRoomAgentRailEntry(row, m.senderName || m.senderId || 'Agent', m.content || '', '[附件回复]');
      }
      const activeRoom = getActiveSession();
      if (isRoomSession(activeRoom) && (m.senderName || !isUser)) {
        const sRow = document.createElement('div');
        sRow.className = 'msg-sender-row';
        appendRoomSenderAvatar(sRow, { isUser, senderKey: m.senderId || m.senderName, adapterType: m.senderAdapterType || '' });
        const sName = document.createElement('span');
        sName.className = 'msg-sender-name';
        sName.textContent = isUser
          ? formatThemedUserSenderName(m.senderName, m.senderId)
          : (m.senderName || 'Agent');
        sRow.appendChild(sName);
        if (!isUser && activeRoom.leadHostId && m.senderId === activeRoom.leadHostId) {
          const leadBadge = document.createElement('span');
          leadBadge.className = 'msg-lead-badge';
          leadBadge.textContent = '群主';
          sRow.appendChild(leadBadge);
        }
        if (!isUser && m.senderId) {
          const senderMeta = resolveRoomParticipantMeta(activeRoom, m.senderId);
          if (senderMeta && senderMeta.sameHostShared) {
            const sameBadge = document.createElement('span');
            sameBadge.className = 'msg-same-host-badge';
            sameBadge.textContent = '同机';
            sameBadge.title = `同一台宿主机：${senderMeta.hostDisplayName}`;
            sRow.appendChild(sameBadge);
          }
        }
        if (!isUser && m.senderAdapterType) {
          const sBadge = document.createElement('span');
          sBadge.className = 'msg-sender-badge';
          sBadge.textContent = String(m.senderAdapterType).toUpperCase();
          sRow.appendChild(sBadge);
        }
        if (!isUser) {
          const modelStr = m.effectiveModel || m.requestedModel || resolveRoomParticipantModel(activeRoom, m.senderId);
          if (modelStr) {
            const unconfirmed = (m.modelConfirmed === false) || !m.effectiveModel;
            appendModelBadge(sRow, unconfirmed ? `${modelStr} · 未确认` : modelStr, unconfirmed);
          }
        }
        if (!isUser && Number(m.hopDepth || 0) > 0) {
          const hopBadge = document.createElement('span');
          hopBadge.className = 'msg-sender-badge';
          hopBadge.textContent = `接力 #${m.hopDepth}`;
          sRow.appendChild(hopBadge);
        }
        if (!isUser && m.senderId) {
          const jumpBtn = document.createElement('button');
          jumpBtn.type = 'button';
          jumpBtn.className = 'msg-session-jump-btn';
          const hasExtSid = Boolean(m.externalSessionId);
          jumpBtn.textContent = hasExtSid ? '查看会话 ↗' : '定位节点 ↗';
          jumpBtn.title = hasExtSid
            ? `跳转到 ${m.senderName || m.senderId} 处理该回复的本地会话`
            : `在侧边栏定位 ${m.senderName || m.senderId}（节点升级后将支持直达底层会话）`;
          jumpBtn.addEventListener('click', () => {
            openRoomAgentSession({
              hostId: m.senderId,
              externalSessionId: m.externalSessionId || '',
              senderName: m.senderName || m.senderId,
              roomTitle: activeRoom.title || 'Group Chat',
            }).catch(() => {});
          });
          sRow.appendChild(jumpBtn);
        }
        row.appendChild(sRow);
      }
      const bubble = document.createElement('div');
      bubble.className = isUser ? 'msg-bubble' : 'msg-bubble md-body';
      if (isUser) {
        renderUserMessageContent(bubble, m.content || '');
      } else {
        renderMarkdownToElement(bubble, m.content || '', m.attachments, { hostId: m.senderId || '' });
      }
      const inlineQuote = resolveInlineQuoteDisplay(m, activeRoom);
      if (inlineQuote) {
        const quoteBtn = document.createElement('button');
        quoteBtn.type = 'button';
        quoteBtn.className = 'msg-inline-quote';
        quoteBtn.title = '点击跳回原消息';
        const qHead = document.createElement('span');
        qHead.className = 'msg-inline-quote-head';
        qHead.appendChild(createActionSvg('reply', 12));
        const qHeadText = document.createElement('span');
        qHeadText.className = 'msg-inline-quote-head-text';
        qHeadText.textContent = inlineQuote.senderName;
        qHead.appendChild(qHeadText);
        const qSnippet = document.createElement('span');
        qSnippet.className = 'msg-inline-quote-snippet';
        qSnippet.textContent = inlineQuote.snippet || '（原消息）';
        quoteBtn.appendChild(qHead);
        quoteBtn.appendChild(qSnippet);
        quoteBtn.addEventListener('click', () => {
          jumpToMessageById(inlineQuote.messageId);
        });
        bubble.prepend(quoteBtn);
      }
      row.appendChild(bubble);
      const attNodes = buildAttachmentNodes(m.attachments);
      if (attNodes) row.appendChild(attNodes);
      const hasAttachments = Array.isArray(m.attachments) && m.attachments.length > 0;
      const canReplyQuote = m.role !== 'system'
        && Boolean(m.messageId)
        && (Boolean(m.content) || hasAttachments)
        && !getActiveDesktopWatchMeta();
      if (m.content || !isUser || canReplyQuote) {
        const actions = document.createElement('div');
        actions.className = 'msg-actions';

        let copyBtn = null;
        if (m.content) {
          copyBtn = createMessageCopyButton(() => m.content, '复制此条消息');
          actions.appendChild(copyBtn);
        }

        if (canReplyQuote) {
          const replyQuoteBtn = createMsgIconActionBtn({
            icon: 'reply',
            label: '引用',
            title: '在当前会话中引用此条消息并回复',
            ariaLabel: '引用回复',
            extraClass: 'msg-action-reply',
          });
          replyQuoteBtn.addEventListener('click', () => {
            setPendingReplyTo(buildReplyQuoteTarget(m, activeRoom));
          });
          actions.appendChild(replyQuoteBtn);
        }

        const turnBundle = msgToTurnBundle.get(m);
        const showCopyTurn = Boolean(
          m.content
          && turnBundle
          && turnBundle.replies.length > 0
          && (isUser || turnBundle.replies.at(-1) === m),
        );
        const canDispatch = Boolean(
          m.content
          && m.role !== 'system'
          && state.hosts.length > 0
          && activeRoom,
        );

        const secondaryItems = [];
        if (!isUser) {
          secondaryItems.push({
            key: 'cross-quote',
            icon: 'link',
            title: '跨会话引用',
            desc: '复制定位链接到其他会话或发给 Agent',
            onSelect: async () => {
              const refUrl = buildMessageReferenceUrl(m, activeRoom);
              const ok = await copyRawText(refUrl);
              if (ok) showMsgActionToast('已复制跨会话引用链接');
            },
          });
        }
        if (showCopyTurn) {
          secondaryItems.push({
            key: 'copy-turn',
            icon: 'layers',
            title: '复制本轮对话',
            desc: '打包本轮提问与全部回复',
            onSelect: async () => {
              const text = formatTurnBundleForCopy(turnBundle, activeRoom);
              const ok = await copyRawText(text);
              if (ok) showMsgActionToast('已复制本轮完整对话');
            },
          });
        }
        if (canDispatch) {
          secondaryItems.push({
            key: 'dispatch',
            icon: 'send',
            title: '转为派单',
            desc: '指定节点与模式生成正式工单',
            onSelect: () => {
              openDispatchModal({ message: m, sourceSession: activeRoom });
            },
          });
        }

        if (secondaryItems.length > 0) {
          for (const item of secondaryItems) {
            const secondaryBtn = createMsgIconActionBtn({
              icon: item.icon,
              label: item.key === 'copy-turn' ? '复制本轮' : item.title,
              title: item.desc,
              ariaLabel: item.title,
              extraClass: 'msg-action-secondary',
            });
            secondaryBtn.addEventListener('click', item.onSelect);
            actions.appendChild(secondaryBtn);
          }
          const moreBtn = createMsgIconActionBtn({
            icon: 'more',
            label: '',
            title: '更多操作',
            ariaLabel: '更多操作',
            extraClass: 'msg-action-more',
          });
          moreBtn.setAttribute('aria-haspopup', 'menu');
          moreBtn.setAttribute('aria-expanded', 'false');

          const primaryItems = [];
          if (canReplyQuote) {
            primaryItems.push({
              key: 'reply-quote',
              icon: 'reply',
              title: '引用回复',
              desc: '在当前会话中引用此条消息并回复',
              onSelect: () => {
                setPendingReplyTo(buildReplyQuoteTarget(m, activeRoom));
              },
            });
          }
          if (m.content) {
            primaryItems.push({
              key: 'copy-msg',
              icon: 'copy',
              title: '复制消息',
              desc: '复制此条消息完整正文',
              onSelect: async () => {
                const ok = await copyRawText(m.content || '');
                if (ok) {
                  if (copyBtn) flashMsgActionBtnCopied(copyBtn, '复制', '已复制');
                  showMsgActionToast('已复制消息');
                }
              },
            });
          }

          const senderLabel = isUser
            ? (m.senderName || '我')
            : (m.senderName || (m.role === 'system' ? '系统' : 'Agent'));
          const rawPreview = String(m.content || '').replace(/\s+/g, ' ').trim();
          const previewText = rawPreview
            ? `${senderLabel}：${rawPreview.slice(0, 60)}${rawPreview.length > 60 ? '…' : ''}`
            : `${senderLabel} 的消息`;

          moreBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            openMsgMoreMenu({
              anchorBtn: moreBtn,
              msgRow: row,
              previewText,
              primaryItems,
              secondaryItems,
            });
          });
          actions.appendChild(moreBtn);
        }

        if (!isUser) {
          const activeForMeta = getActiveSession();
          const showReasoningBadge = Boolean(
            activeForMeta
            && !isRoomSession(activeForMeta)
            && m.reasoningMeta
            && (activeForMeta.isSuperMaster
              || m.reasoningMeta.effortFallback === true
              || m.reasoningMeta.isOneTurnOverride === true
              || (m.reasoningMeta.effectiveEffort && m.reasoningMeta.effectiveEffort !== 'auto')),
          );
          if (showReasoningBadge) {
            const badge = formatReasoningBadge(m.reasoningMeta);
            if (badge) {
              const badgeEl = document.createElement('span');
              badgeEl.className = 'msg-reasoning-meta';
              badgeEl.textContent = badge.text;
              if (badge.showAdaptiveIcon) badgeEl.prepend(createActionSvg('sliders', 12));
              badgeEl.title = badge.title;
              actions.appendChild(badgeEl);
            }
          }
          const durationMs = resolveMessageDurationMs(m, prompts.get(inRoomRender ? m.replyToTurnId : m.turnId));
          if (durationMs !== null) {
            const durText = formatTurnDuration(durationMs, { live: false });
            const durEl = document.createElement('span');
            durEl.className = 'turn-duration-meta';
            durEl.textContent = durText;
            durEl.title = `本轮执行耗时 ${durText}`;
            actions.appendChild(durEl);
          }
        }
        row.appendChild(actions);
      }
      // Copy-turn actions close over the whole bundle, not just this message.
      appendRow(row);
      row._renderSignature = computeMessagesRenderSignature([m, msgToTurnBundle.get(m)]);
    }

    renderingMessage = null;
    if (!liveStreams.length && state.syncingSessionState) {
      const syncRow = document.createElement('div');
      syncRow.className = 'msg-row assistant';
      const statusWrap = document.createElement('div');
      statusWrap.className = 'activity-status';
      statusWrap.setAttribute('role', 'status');
      const pulse = document.createElement('span');
      pulse.className = 'activity-pulse';
      const label = document.createElement('span');
      label.textContent = state.syncingSessionLabel || '正在同步宿主机最新进度…';
      statusWrap.append(pulse, label);
      syncRow.appendChild(statusWrap);
      appendRow(syncRow);
    }

    {
      const cards = document.createDocumentFragment();
      if (!inRoomRender) renderMcpInlineCardsTo(cards);
      githubAuth?.renderTo(cards, state.activeSessionId);
      for (const card of Array.from(cards.children)) {
        appendRow(card);
      }
    }

    if (state.messagePaging.hasNewer) {
      renderingMessage = null;
      const latest = document.createElement('button');
      latest.type = 'button';
      latest.className = 'message-page-control';
      latest.dataset.messagePage = 'latest';
      latest.textContent = '回到最新消息';
      latest.addEventListener('click', () => {
        const pendingRuns = mergePagedMessages(state.messagePaging.pendingRuns || [],
          state.messages.filter((message) => message.superMasterRun?.runId));
        state.messagePaging = { hasMore: false, nextBeforeCursor: null, loading: false, hasNewer: false, viewingOlder: false, pendingRuns };
        state.messages = [];
        state.autoScrollPinned = true;
        loadMessages(state.activeSessionId).catch((error) => showTurnRailPreview('加载失败', formatSyncNetworkError(error, '加载消息失败，请重试'), 5000, { tone: 'error' }));
      });
      appendRow(latest);
    }
    const reused = reconcileTimelineActivities(els.messages, output);
    for (const entry of userTurnEntries) entry.el = reused.get(entry.el) || entry.el;
    state.isProgrammaticScroll = true;
    const jumpedToTarget = maybeScrollToPendingTurn();
    if (!jumpedToTarget) {
      if (shouldStick) {
        els.messages.scrollTop = els.messages.scrollHeight;
        state.autoScrollPinned = true;
      } else {
        els.messages.scrollTop = prevScrollTop;
      }
    }
    renderTurnRail(userTurnEntries);
    ensureLiveTurnTimerTicker();
    requestAnimationFrame(() => {
      state.isProgrammaticScroll = false;
      syncActiveTurnRailTick();
    });
  }

  function renderPendingAttachments() {
    els.pendingAttachments.textContent = '';
    if (state.pendingAttachments.length === 0) {
      els.pendingAttachments.classList.add('hidden');
      syncComposerActionButtons();
      return;
    }
    els.pendingAttachments.classList.remove('hidden');
    state.pendingAttachments.forEach((att, idx) => {
      const chip = document.createElement('span');
      chip.className = 'pending-chip';
      const label = att.relativePath || att.filename;
      chip.textContent = att.uploading ? `⏳ ${label}` : label;
      if (!att.uploading) {
        const rm = document.createElement('button');
        rm.type = 'button';
        rm.className = 'btn-ghost';
        rm.textContent = '×';
        rm.addEventListener('click', () => {
          state.pendingAttachments.splice(idx, 1);
          renderPendingAttachments();
        });
        chip.appendChild(rm);
      }
      els.pendingAttachments.appendChild(chip);
    });
    syncComposerActionButtons();
  }

  function getActiveDesktopWatchMeta() {
    const sess = state.sessions.find((s) => s.sessionId === state.activeSessionId);
    if (!sess || !sess.dshSessionId) return null;
    const host = state.hosts.find((h) => h.hostId === sess.hostId);
    if (!host || host.adapterType !== 'copilot-cli') return null;
    for (const ws of (host.workspaceTree || [])) {
      for (const ds of (ws.sessions || [])) {
        if (ds.sessionId === sess.dshSessionId) {
          return {
            host,
            workspace: ws,
            session: sess,
            desktopSession: ds,
            busy: Boolean(ds.busy),
            source: ds.source || 'desktop',
          };
        }
      }
    }
    return null;
  }

  function renderReadonlyWatchBanner() {
    if (!els.readonlyWatchBanner) return;
    if (state.gameRoom && state.gameRoom.active) {
      els.readonlyWatchBanner.classList.add('hidden');
      els.readonlyWatchBanner.classList.remove('expanded');
      if (els.composerWrap) els.composerWrap.classList.add('hidden');
      if (els.composer) els.composer.classList.add('hidden');
      return;
    }
    const meta = getActiveDesktopWatchMeta();
    if (!meta) {
      els.readonlyWatchBanner.classList.add('hidden');
      els.readonlyWatchBanner.classList.remove('expanded');
      if (els.composerWrap) els.composerWrap.classList.remove('hidden');
      els.sendBtn.disabled = false;
      els.promptInput.disabled = false;
      return;
    }
    const activeSession = getActiveSession();
    if (meta.desktopSession && meta.desktopSession.title && !(activeSession && activeSession.titleCustom && activeSession.title)) {
      els.chatTitle.textContent = meta.desktopSession.title;
    }
    els.readonlyWatchBanner.classList.remove('hidden');
    if (els.composerWrap) els.composerWrap.classList.add('hidden');
    if (meta.busy) {
      els.readonlyWatchTitle.textContent = '🔒 Copilot Desktop App 运行中（实时只读观战）';
      if (els.readonlyWatchShort) els.readonlyWatchShort.textContent = '🔒 实时只读观战';
      els.readonlyWatchDesc.textContent = '实时同步桌面端新回复；App 会话不可直接写入，点右侧「引用到新网页对话」即可带上下文发起新任务。';
    } else {
      els.readonlyWatchTitle.textContent = '🖥️ Copilot Desktop App 会话（只读查看）';
      if (els.readonlyWatchShort) els.readonlyWatchShort.textContent = '🖥️ 桌面只读';
      els.readonlyWatchDesc.textContent = '桌面 App 会话由桌面端进程独占，网页端仅支持查看与实时观战；点右侧「引用到新网页对话」即可继续操作。';
    }
    els.sendBtn.disabled = true;
    els.promptInput.disabled = true;
  }

  const EXECUTION_MODE_META = {
    autopilot: { label: 'Autopilot', desc: '自动执行命令与修改' },
    hitl: { label: '改前确认', desc: '高风险操作先审批' },
    readonly: { label: '只读聊天', desc: '仅问答不修改文件' },
  };

  function closeComposerMenu(button, menu, restoreFocus = false) {
    menu.classList.add('hidden');
    button.setAttribute('aria-expanded', 'false');
    if (restoreFocus) button.focus();
  }

  function bindComposerMenu(button, menu) {
    const items = () => [...menu.querySelectorAll('[role^="menuitem"]')].filter((item) => item.getClientRects().length);
    const open = (last = false) => {
      if (button.getAttribute('aria-disabled') === 'true') return;
      menu.classList.remove('hidden');
      button.setAttribute('aria-expanded', 'true');
      const visible = items();
      visible.at(last ? -1 : 0)?.focus();
    };
    button.addEventListener('click', () => {
      if (menu.classList.contains('hidden')) open();
      else closeComposerMenu(button, menu, true);
    });
    button.addEventListener('keydown', (event) => {
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      event.preventDefault();
      open(event.key === 'ArrowUp');
    });
    menu.addEventListener('keydown', (event) => {
      if (event.key === 'Tab' && event.shiftKey) {
        event.preventDefault();
        event.stopPropagation();
        closeComposerMenu(button, menu, true);
        return;
      }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const visible = items();
      const i = visible.indexOf(document.activeElement);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? visible.length - 1
        : (i + (event.key === 'ArrowUp' ? -1 : 1) + visible.length) % visible.length;
      visible[next]?.focus();
    });
    menu.addEventListener('focusout', (event) => {
      if (event.relatedTarget && !menu.contains(event.relatedTarget) && event.relatedTarget !== button) {
        closeComposerMenu(button, menu);
      }
    });
    document.addEventListener('click', (event) => {
      if (!button.contains(event.target) && !menu.contains(event.target)) closeComposerMenu(button, menu);
    });
  }

  function renderExecutionModes() {
    const mode = state.executionMode || state.defaultExecutionMode || 'autopilot';
    const meta = EXECUTION_MODE_META[mode] || EXECUTION_MODE_META.autopilot;
    const label = `执行模式：${meta.label}`;
    els.composerMoreBtn.dataset.mode = mode;
    els.composerMoreBtn.setAttribute('aria-label', `更多 · ${label}`);
    els.composerMoreBtn.title = `更多 · ${label}`;
    els.composerModeStatus.textContent = label;
    for (const opt of els.composerMoreMenu.querySelectorAll('[data-mode]')) {
      opt.setAttribute('aria-checked', String(opt.dataset.mode === mode));
    }
  }

  function buildDispatchNoticeActions(jumpBtn, message, activeSession) {
    const actions = document.createElement('div');
    actions.className = 'dispatch-notice-actions';
    actions.appendChild(jumpBtn);
    if (message.messageId) {
      const quoteBtn = document.createElement('button');
      quoteBtn.type = 'button';
      quoteBtn.className = 'dispatch-notice-btn dispatch-notice-quote-btn';
      quoteBtn.textContent = '引用';
      quoteBtn.setAttribute('aria-label', '引用该派单');
      quoteBtn.addEventListener('click', () => {
        setPendingReplyTo(buildReplyQuoteTarget(message, activeSession));
      });
      actions.appendChild(quoteBtn);
    }
    return actions;
  }

  function buildReplyQuoteTarget(message, activeSession = null) {
    if (!message || !message.messageId) return null;
    const meta = message.workOrderMeta || message.dispatchMeta;
    if (meta && typeof meta === 'object') {
      const live = meta.workOrderId && activeSession
        ? findRoomWorkOrder(activeSession.sessionId, meta.workOrderId) : null;
      const fields = live || { ...meta, ...(meta.summary || {}) };
      const compact = (value, limit) => String(value || '').replace(/\s+/g, ' ').trim().slice(0, limit);
      const nodes = fields.nodes ? Object.values(fields.nodes).filter(Boolean) : [];
      const hosts = Array.isArray(fields.targetHostIds) ? fields.targetHostIds : (meta.targetHostIds || []);
      const executor = hosts.length ? hosts.join('、')
        : nodes.map((n) => n.displayName || n.hostId).join('、') || meta.hostName || meta.hostId || '未指定';
      const rawError = fields.error || nodes.find((n) => n.error)?.error || '';
      const error = compact(rawError, 2048)
        .replace(/(?:Bearer\s+)[^\s"',;]+/gi, 'Bearer [redacted]')
        .replace(/((?:token|password|secret|api[_-]?key|authorization|cookie|sig)\s*["']?\s*[:=]\s*["']?)[^\s"',;&}]+/gi, '$1[redacted]')
        .replace(/https?:\/\/[^\s"'<>]+/gi, (url) => url.split('?')[0])
        .replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, '[email]');
      const prefix = `[${compact(formatWorkOrderStatusText(fields.status || meta.status || 'running'), 16)}] `;
      const suffix = ` · 执行人：${compact(executor, 40)}${meta.workOrderId ? ` · ${compact(meta.workOrderId, 64)}` : ''}${error ? ` · ${compact(error, 32)}` : ''}`;
      const title = compact(fields.title || meta.title || meta.workspaceTitle || '派单任务',
        Math.max(8, 180 - prefix.length - suffix.length));
      return { messageId: message.messageId, role: message.role || 'system', senderName: '派单',
        snippet: `${prefix}${title}${suffix}` };
    }
    const isUser = message.role === 'user';
    let senderName = '';
    if (isUser) {
      senderName = formatThemedUserSenderName(
        message.senderName || (state.member && state.member.displayName) || '我',
        message.senderId || (state.member && state.member.memberId) || '',
      );
    } else if (message.role === 'system') {
      senderName = message.senderName || '系统';
    } else {
      const pid = message.senderId || '';
      const pMeta = (activeSession && isRoomSession(activeSession) && pid)
        ? resolveRoomParticipantMeta(activeSession, pid)
        : null;
      senderName = message.senderName || (pMeta && pMeta.displayName) || pid || '助手';
    }
    let snippet = stripSystemInjections(message.content || '').replace(/\s+/g, ' ').trim();
    if (!snippet && Array.isArray(message.attachments) && message.attachments.length > 0) {
      const names = message.attachments
        .map((a) => (a && (a.name || a.filename)) || '文件')
        .slice(0, 3)
        .join('、');
      snippet = `[附件] ${names}`;
    }
    if (snippet.length > 180) {
      snippet = `${snippet.slice(0, 179)}…`;
    }
    return {
      messageId: message.messageId,
      role: message.role || 'assistant',
      senderName: String(senderName || (isUser ? '我' : '助手')).slice(0, 80),
      snippet,
    };
  }

  function resolveInlineQuoteDisplay(message, activeSession = null) {
    if (!message) return null;
    const meta = (message.replyToMeta && typeof message.replyToMeta === 'object') ? message.replyToMeta : null;
    const quoteId = String(message.replyToMessageId || (meta && meta.messageId) || '').trim();
    if (!quoteId) return null;
    const liveOrig = state.messages.find((item) => item && item.messageId === quoteId) || null;
    if (liveOrig) {
      return buildReplyQuoteTarget(liveOrig, activeSession);
    }
    if (meta) {
      const fallbackRole = meta.role || 'assistant';
      const fallbackName = meta.senderName || (fallbackRole === 'user' ? '用户' : '助手');
      return {
        messageId: quoteId,
        role: fallbackRole,
        senderName: String(fallbackName).slice(0, 80),
        snippet: String(meta.snippet || '').trim(),
      };
    }
    return null;
  }

  function jumpToMessageById(messageId) {
    const safeId = String(messageId || '').trim();
    if (!safeId || !els.messages) return false;
    let targetEl = null;
    const rows = els.messages.querySelectorAll('.msg-row[data-message-id], .dispatch-notice-row[data-message-id]');
    for (const r of rows) {
      if (r.dataset.messageId === safeId) {
        targetEl = r;
        break;
      }
    }
    if (!targetEl) return false;
    const activity = targetEl.closest('.sm-collab-card');
    if (activity) activity.open = true;
    state.autoScrollPinned = false;
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    targetEl.scrollIntoView({ behavior: reducedMotion ? 'instant' : 'smooth', block: 'center' });
    if (targetEl._jumpHighlightTimer) {
      clearTimeout(targetEl._jumpHighlightTimer);
      targetEl._jumpHighlightTimer = null;
    }
    targetEl.classList.remove('is-jump-highlight');
    void targetEl.offsetWidth;
    targetEl.classList.add('is-jump-highlight');
    targetEl._jumpHighlightTimer = setTimeout(() => {
      targetEl.classList.remove('is-jump-highlight');
      targetEl._jumpHighlightTimer = null;
    }, 1600);
    return true;
  }

  function renderReplyQuoteBanner() {
    if (!els.replyQuoteBanner) return;
    els.replyQuoteBanner.textContent = '';
    const target = state.pendingReplyTo;
    if (!target || !target.messageId) {
      els.replyQuoteBanner.classList.add('hidden');
      return;
    }
    els.replyQuoteBanner.classList.remove('hidden');

    const mainBtn = document.createElement('button');
    mainBtn.type = 'button';
    mainBtn.className = 'reply-quote-main';
    mainBtn.title = '点击滚动定位原消息';
    const head = document.createElement('span');
    head.className = 'reply-quote-head';
    head.appendChild(createActionSvg('reply', 12));
    const headText = document.createElement('span');
    headText.className = 'reply-quote-head-text';
    headText.textContent = `引用回复 · ${target.senderName || '消息'}`;
    head.appendChild(headText);
    const snippet = document.createElement('span');
    snippet.className = 'reply-quote-snippet';
    snippet.textContent = target.snippet || '（无文字内容）';
    mainBtn.appendChild(head);
    mainBtn.appendChild(snippet);
    mainBtn.addEventListener('click', () => {
      jumpToMessageById(target.messageId);
    });

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'reply-quote-close';
    closeBtn.appendChild(createActionSvg('close', 14));
    closeBtn.title = '取消引用回复';
    closeBtn.setAttribute('aria-label', '取消引用回复');
    closeBtn.addEventListener('click', () => {
      clearPendingReplyTo();
    });

    els.replyQuoteBanner.appendChild(mainBtn);
    els.replyQuoteBanner.appendChild(closeBtn);
  }

  function setPendingReplyTo(target) {
    if (!target || !target.messageId) return;
    state.pendingReplyTo = target;
    renderReplyQuoteBanner();
    if (els.promptInput && !els.promptInput.disabled) {
      els.promptInput.focus();
    }
  }

  function clearPendingReplyTo() {
    state.pendingReplyTo = null;
    renderReplyQuoteBanner();
  }

  let draggedQueueItem = null;
  let queueEdit = null;
  let queueEditAcquiring = false;
  const queueDrafts = new Map();
  const serverQueue = QueueManager.createServerQueue({ api, onSnapshot: applyQueueSnapshot });

  function applyQueueSnapshot(snapshot) {
    const runner = snapshot.activeRunner;
    if (Number.isSafeInteger(runner?.runnerEpoch)) {
      const index = state.sessions.findIndex((item) => item?.sessionId === snapshot.sessionId && item.isSuperMaster);
      const session = state.sessions[index];
      if (session && runner.hostId === session.hostId && runner.runnerEpoch > Number(session.runnerEpoch || 1)) {
        state.sessions[index] = { ...session, activeRunner: runner, runnerEpoch: runner.runnerEpoch };
      }
    }
    state.queueLocks ||= new Map();
    state.queuePausedMap ||= new Map();
    state.queueRecoveredMap ||= new Map();
    state.queueRecoveryResolutions ||= new Map();
    const prevPaused = state.queuePausedMap.get(snapshot.sessionId) || null;
    const nextPaused = snapshot.queuePaused || null;
    const prevRecovered = state.queueRecoveredMap.get(snapshot.sessionId) || null;
    const hasRecoveredList = Array.isArray(snapshot.recoveredTurnIds);
    const nextRecovered = hasRecoveredList ? new Set(snapshot.recoveredTurnIds) : (prevRecovered || new Set());
    const recoveredChanged = hasRecoveredList && (!prevRecovered || prevRecovered.size !== nextRecovered.size
      || snapshot.recoveredTurnIds.some((id) => !prevRecovered.has(id)));
    const prevResolutions = state.queueRecoveryResolutions.get(snapshot.sessionId);
    const resolutionsChanged = Array.isArray(snapshot.recoveryResolutions)
      && JSON.stringify(prevResolutions) !== JSON.stringify(snapshot.recoveryResolutions);
    if (resolutionsChanged) state.queueRecoveryResolutions.set(snapshot.sessionId, snapshot.recoveryResolutions);
    if (!nextPaused || prevPaused?.interruptedTurnId !== nextPaused.interruptedTurnId
      || prevPaused?.pausedAt !== nextPaused.pausedAt) state.queueRecoveryErrors?.delete(snapshot.sessionId);
    state.queueLocks.set(snapshot.sessionId, snapshot.editLock);
    state.queuePausedMap.set(snapshot.sessionId, nextPaused);
    state.queueRecoveredMap.set(snapshot.sessionId, nextRecovered);
    state.queuedTurns = state.queuedTurns.filter((item) => item.sessionId !== snapshot.sessionId)
      .concat(snapshot.queuedTurns.map((item) => ({ ...item, sessionId: snapshot.sessionId })));
    if (snapshot.sessionId !== state.activeSessionId) return;
    const handoff = snapshot.recoveryHandoff;
    const recoveryStarted = handoff?.turnId && !state.sessionStreams.has(snapshot.sessionId)
      && !state.retiredTraceTurns.has(JSON.stringify([snapshot.sessionId, handoff.turnId]))
      && !state.messages.some((msg) => msg.turnId === handoff.turnId && isTurnTerminalMessage(msg));
    if (recoveryStarted) {
      upsertSessionStream(snapshot.sessionId, () => ({
        turnId: handoff.turnId, hostId: handoff.hostId, awaiting: true,
        startedAt: Date.parse(handoff.createdAt), text: '', tool: '', tools: [],
      }));
      state.pendingReplyPollUntil = Math.max(state.pendingReplyPollUntil, Date.now() + 90000);
      startFallbackPolling();
      renderStreamingControls();
    }
    state.queueCollapsed = Boolean(snapshot.queueCollapsed);
    if (queueEdit?.sessionId === snapshot.sessionId && !queueEdit.saving) {
      const lock = snapshot.editLock;
      if (!lock || lock.itemId !== queueEdit.itemId || lock.lockToken !== serverQueue.lockToken
        || new Date(lock.expiresAt).getTime() <= Date.now()) {
        queueEdit.lost = true;
        queueEditError('编辑锁已失效，草稿已保留；保存时将尝试重新获取锁。');
      }
    }
    renderQueueBanner();
    if ((JSON.stringify(prevPaused) !== JSON.stringify(nextPaused) || recoveredChanged || resolutionsChanged || recoveryStarted)
      && typeof renderMessages === 'function') {
      renderMessages();
    }
    if (snapshot.queueError) queueEditError(`队列暂停：${typeof snapshot.queueError === 'string'
      ? snapshot.queueError : snapshot.queueError.message || '宿主机暂不可用，请稍后重试。'}`);
  }

  function queueRecoveryFeedback(result, turnId, active) {
    const receipt = result.recoveryResult;
    if (!receipt) return turnId ? '这条消息的恢复状态已变更，请查看当前队列。' : '队列状态已更新。';
    if (receipt.alreadyResolved) {
      return `这条消息${receipt.resolvedAction === 'skipped' ? '已跳过' : '已续跑'}，无需再次操作。`;
    }
    if (receipt.resolvedAction === 'skipped') return '已跳过这条消息，后续队列可继续。';
    if (result.queuedTurns.some((item) => item.recoverOfTurnId === receipt.turnId)) {
      return active ? '续跑已加入队列，等待当前回合结束。' : '续跑已加入队列，等待宿主机接手。';
    }
    return '续跑请求已提交，留意消息区的新进展。';
  }

  async function recoverSessionQueue(sessionId, action, turnId = '') {
    if (!sessionId) return;
    const session = state.sessions.find((item) => item.sessionId === sessionId);
    if (isReadonlyWatchSession(session)) {
      queueEditError('只读观战会话不能恢复或修改队列。');
      return;
    }
    state.queueRecovering ||= new Set();
    if (state.queueRecovering.has(sessionId)) return;
    const pause = state.queuePausedMap?.get(sessionId);
    state.queueRecoveryErrors ||= new Map();
    state.queueRecoveryErrors.delete(sessionId);
    state.queueRecovering.add(sessionId);
    renderQueueBanner();
    renderMessages();
    try {
      const result = await serverQueue.recover(sessionId, action, { turnId });
      if (state.activeSessionId === sessionId) {
        const active = state.sessionStreams.has(sessionId) || countLiveRoomStreams(sessionId) > 0;
        showMsgActionToast(queueRecoveryFeedback(result, turnId, active), 4500);
        await loadMessages(sessionId, { isPoll: true });
      }
    } catch (err) {
      const current = state.queuePausedMap?.get(sessionId);
      const resolved = state.queueRecoveryResolutions?.get(sessionId)?.find((item) => item.turnId === (turnId || pause?.interruptedTurnId));
      if (resolved) {
        if (state.activeSessionId === sessionId) {
          showMsgActionToast(`这条消息${resolved.resolvedAction === 'skipped' ? '已跳过' : '已续跑'}；进展同步失败，请稍后刷新。`, 4500);
        }
      } else if (current?.interruptedTurnId === pause?.interruptedTurnId && current?.pausedAt === pause?.pausedAt) {
        state.queueRecoveryErrors.set(sessionId, `恢复队列失败：${err?.message || '请稍后重试'}`);
      }
    } finally {
      state.queueRecovering.delete(sessionId);
      if (state.activeSessionId === sessionId) {
        renderQueueBanner();
        renderMessages();
      }
    }
  }

  const QUEUE_SYNC_RETRY_DELAYS_MS = [1500, 3000, 6000];
  const queueSyncRetry = { sessionId: '', attempt: 0, timer: null, failed: false };

  function clearQueueSyncRetry(sessionId = '') {
    if (sessionId && queueSyncRetry.sessionId && queueSyncRetry.sessionId !== sessionId) return;
    if (queueSyncRetry.timer) {
      clearTimeout(queueSyncRetry.timer);
      queueSyncRetry.timer = null;
    }
    queueSyncRetry.attempt = 0;
    queueSyncRetry.failed = false;
    if (!sessionId || queueSyncRetry.sessionId === sessionId) queueSyncRetry.sessionId = '';
  }

  function clearQueueSyncError() {
    if (!els.queueBanner) return;
    const status = els.queueBanner.querySelector('#queue-sync-error');
    if (status) status.remove();
    if (!els.queueBanner.children.length) els.queueBanner.classList.add('hidden');
  }

  function queueEditError(message, { retrySessionId = '' } = {}) {
    const error = els.queueBanner?.querySelector('#queue-edit-error');
    if (error) error.textContent = message;
    else if (els.queueBanner) {
      let status = els.queueBanner.querySelector('#queue-sync-error');
      if (!status) {
        status = document.createElement('div');
        status.id = 'queue-sync-error';
        status.className = 'queue-edit-error queue-sync-error-row';
        status.setAttribute('role', 'alert');
        els.queueBanner.appendChild(status);
      }
      status.textContent = '';
      const text = document.createElement('span');
      text.className = 'queue-sync-error-text';
      text.textContent = message;
      status.appendChild(text);
      if (retrySessionId) {
        const retryBtn = document.createElement('button');
        retryBtn.id = 'queue-sync-retry-btn';
        retryBtn.type = 'button';
        retryBtn.className = 'queue-mini-btn';
        retryBtn.textContent = '重试';
        retryBtn.addEventListener('click', () => {
          retryBtn.disabled = true;
          refreshQueue(retrySessionId, { resetRetry: true });
        });
        status.appendChild(retryBtn);
      }
      els.queueBanner.classList.remove('hidden');
    }
  }

  async function queueRequest(sessionId, method = 'GET', itemId = '', body, action = '') {
    const session = state.sessions.find((item) => item.sessionId === sessionId);
    if (method !== 'GET' && isReadonlyWatchSession(session)) throw new Error('只读观战会话不能修改队列。');
    return serverQueue.request(sessionId, method, itemId, body, action);
  }

  function isReadonlyWatchSession(session) {
    if (!session) return false;
    const host = state.hosts.find((item) => item.hostId === session.hostId);
    return host?.adapterType === 'copilot-cli' && Boolean(session.dshSessionId)
      && (host.workspaceTree || []).some((workspace) =>
        (workspace.sessions || []).some((item) => item.sessionId === session.dshSessionId));
  }

  async function refreshQueue(sessionId, { resetRetry = false } = {}) {
    if (!sessionId) return;
    if (resetRetry || queueSyncRetry.sessionId !== sessionId) {
      if (queueSyncRetry.timer) {
        clearTimeout(queueSyncRetry.timer);
        queueSyncRetry.timer = null;
      }
      queueSyncRetry.sessionId = sessionId;
      queueSyncRetry.attempt = 0;
    }
    try {
      await queueRequest(sessionId);
      clearQueueSyncRetry(sessionId);
      if (state.activeSessionId === sessionId) clearQueueSyncError();
    } catch (err) {
      if (state.activeSessionId !== sessionId) {
        clearQueueSyncRetry(sessionId);
        return;
      }
      queueSyncRetry.sessionId = sessionId;
      queueSyncRetry.failed = true;
      const friendly = formatSyncNetworkError(err, '请稍后重试');
      queueEditError(`同步队列失败：${friendly}`, { retrySessionId: sessionId });
      const canRetry = isTransientNetworkError(err)
        && queueSyncRetry.attempt < QUEUE_SYNC_RETRY_DELAYS_MS.length
        && (typeof document === 'undefined' || document.visibilityState !== 'hidden')
        && (typeof navigator === 'undefined' || navigator.onLine !== false);
      if (canRetry) {
        const delayMs = QUEUE_SYNC_RETRY_DELAYS_MS[queueSyncRetry.attempt];
        queueSyncRetry.attempt += 1;
        if (queueSyncRetry.timer) clearTimeout(queueSyncRetry.timer);
        queueSyncRetry.timer = setTimeout(() => {
          queueSyncRetry.timer = null;
          if (state.activeSessionId === sessionId && queueSyncRetry.failed) {
            refreshQueue(sessionId);
          }
        }, delayMs);
      }
    }
  }

  async function beginQueueEdit(item) {
    if (queueEdit || queueEditAcquiring) return;
    queueEditAcquiring = true;
    const sessionId = item.sessionId;
    try {
      await queueRequest(sessionId, 'PATCH', item.id, { editLock: 'acquire', lockToken: serverQueue.lockToken });
      if (state.activeSessionId !== sessionId) {
        await queueRequest(sessionId, 'PATCH', item.id, { editLock: 'release', lockToken: serverQueue.lockToken });
        return;
      }
      queueEdit = { sessionId, itemId: item.id, item, lost: false, timer: null };
      state.editingQueueItemId = item.id;
      state.queueEditDraft = queueDrafts.get(`${sessionId}:${item.id}`) ?? item.prompt ?? '';
      queueEdit.timer = setInterval(async () => {
        const edit = queueEdit;
        if (!edit || edit.lost) return;
        try {
          await queueRequest(edit.sessionId, 'PATCH', edit.itemId, { editLock: 'refresh', lockToken: serverQueue.lockToken });
        } catch (err) {
          edit.lost = true;
          if (queueEdit === edit) queueEditError(`续期编辑锁失败，草稿已保留：${err.message}`);
        }
      }, 15000);
      renderQueueBanner({ focusEditor: true });
    } catch (err) { queueEditError(`无法编辑排队消息：${err.message}`); }
    finally { queueEditAcquiring = false; }
  }

  async function finishQueueEdit({ saved = false } = {}) {
    const edit = queueEdit;
    if (!edit) return;
    queueDrafts.set(`${edit.sessionId}:${edit.itemId}`, state.queueEditDraft);
    clearInterval(edit.timer);
    queueEdit = null;
    state.editingQueueItemId = null;
    state.queueEditDraft = '';
    renderQueueBanner();
    if (saved) {
      queueDrafts.delete(`${edit.sessionId}:${edit.itemId}`);
      return;
    }
    try {
      await queueRequest(edit.sessionId, 'PATCH', edit.itemId, { editLock: 'release', lockToken: serverQueue.lockToken });
    } catch (err) { alert(`释放编辑锁失败，草稿已保留；锁将在 45 秒内过期：${err.message}`); }
  }

  async function reacquireQueueEdit(edit) {
    await queueRequest(edit.sessionId, 'PATCH', edit.itemId, {
      editLock: 'acquire', lockToken: serverQueue.lockToken,
    });
    if (queueEdit !== edit || state.activeSessionId !== edit.sessionId) {
      await queueRequest(edit.sessionId, 'PATCH', edit.itemId, {
        editLock: 'release', lockToken: serverQueue.lockToken,
      });
      return false;
    }
    edit.lost = false;
    return true;
  }

  async function moveQueueItem(item, targetIndex) {
    try { await queueRequest(item.sessionId, 'PATCH', item.id, { targetIndex }); }
    catch (err) { alert(`队列排序失败：${err.message}`); }
    const row = Array.from(els.queueBanner.querySelectorAll('.queue-item'))
      .find((entry) => entry.dataset.queueId === item.id);
    if (row) row.focus();
  }

  function renderQueueBanner({ focusEditor = false } = {}) {
    if (!els.queueBanner) return;
    if (draggedQueueItem?.sessionId === state.activeSessionId) return;
    draggedQueueItem = null;
    const list = state.queuedTurns.filter((q) => q.sessionId === state.activeSessionId);
    const readonly = isReadonlyWatchSession(getActiveSession());
    const queuePaused = state.queuePausedMap?.get(state.activeSessionId) || null;
    const recoveryError = state.queueRecoveryErrors?.get(state.activeSessionId);
    const recovering = Boolean(state.queueRecovering?.has(state.activeSessionId));
    const lock = state.queueLocks?.get(state.activeSessionId);
    const remotelyEditing = lock && lock.lockToken !== serverQueue.lockToken
      && new Date(lock.expiresAt).getTime() > Date.now() && !queueEdit;
    if (queueEdit?.sessionId === state.activeSessionId && !list.some((item) => item.id === queueEdit.itemId)) {
      list.push(queueEdit.item);
    }
    const singleItem = list.length === 1;
    const oldEditor = els.queueBanner.querySelector('.queue-edit-input');
    const restoreFocus = oldEditor && document.activeElement === oldEditor;
    const selection = restoreFocus ? [oldEditor.selectionStart, oldEditor.selectionEnd] : null;
    const scrollTop = els.queueBanner.querySelector('.queue-list')?.scrollTop || 0;
    const editing = QueueManager.isQueueEditing(list, state.activeSessionId, state.editingQueueItemId);
    const collapsed = state.queueCollapsed && !editing && !queuePaused;
    const editingIndex = list.findIndex((item) => item.id === state.editingQueueItemId);
    const oldRow = oldEditor?.closest('.queue-item');
    const preservedRow = editing && oldRow?.dataset.queueId === state.editingQueueItemId ? oldRow : null;
    const oldContainer = preservedRow?.parentElement;
    if (preservedRow) {
      // Keep the live editor attached so polling cannot interrupt IME composition or undo.
      els.queueBanner.querySelector('.queue-header')?.remove();
      els.queueBanner.querySelector('.queue-paused-bar')?.remove();
      Array.from(oldContainer.children).forEach((row) => { if (row !== preservedRow) row.remove(); });
    } else {
      els.queueBanner.textContent = '';
    }
    els.queueBanner.classList.toggle('queue-collapsed', collapsed);
    els.queueBanner.classList.toggle('queue-paused', editing || Boolean(queuePaused));
    if (list.length === 0) {
      els.queueBanner.classList.add('hidden');
      if (recoveryError) queueEditError(recoveryError);
      return;
    }
    els.queueBanner.classList.remove('hidden');

    function button(label, title, action) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'queue-mini-btn';
      btn.textContent = label;
      btn.title = title;
      btn.setAttribute('aria-label', title);
      btn.addEventListener('click', action);
      btn.disabled = readonly || remotelyEditing;
      return btn;
    }

    function steerButton(item, idx, label) {
      const btn = button(label, `立即插队第 ${idx + 1} 条`, async () => {
        try {
          const result = await queueRequest(item.sessionId, 'POST', item.id, {}, 'steer');
          if (result.queued && state.activeSessionId === item.sessionId) {
            showTurnRailPreview('Super Master', '消息保留在原队列位置，将按顺序执行。', 4000);
          }
          await refreshQueue(item.sessionId);
          if (state.activeSessionId === item.sessionId) await loadMessages(item.sessionId, { isPoll: true });
        } catch (err) { alert(`插队发送失败：${err.message}`); }
      });
      btn.classList.add('queue-mini-btn-accent');
      btn.prepend(createActionSvg('steer'));
      btn.disabled ||= editing;
      return btn;
    }

    const header = document.createElement('div');
    header.className = 'queue-header';
    const heading = document.createElement('span');
    heading.className = 'queue-heading';
    heading.textContent = `待发送队列 · ${list.length} 条`;
    const preview = document.createElement('span');
    preview.className = 'queue-preview';
    preview.textContent = editing ? '编辑中已暂停自动发送'
      : queuePaused ? QueueManager.formatQueuePausedReason(queuePaused)
      : remotelyEditing ? '其他窗口正在编辑，已暂停自动发送' : `#1 ${QueueManager.summarizeQueuedTurn(list[0])}`;
    preview.title = preview.textContent;
    preview.setAttribute('role', 'status');
    header.append(heading, preview);
    if (collapsed) {
      header.appendChild(steerButton(list[0], 0, '插队'));
    } else if (list.length >= 2) {
      header.appendChild(button('清空', '清空当前会话队列', async () => {
        if (!confirm(`清空当前会话的 ${list.length} 条排队消息？`)) return;
        const sessionId = state.activeSessionId;
        const edit = queueEdit;
        try {
          if (edit) edit.saving = true;
          await queueRequest(sessionId, 'DELETE', '', editing ? { lockToken: serverQueue.lockToken } : undefined);
          if (edit && queueEdit === edit) await finishQueueEdit({ saved: true });
        } catch (err) {
          if (edit) edit.saving = false;
          alert(`清空队列失败：${err.message}`);
        }
      }));
    }
    const toggle = button(collapsed ? '展开' : '收起', collapsed ? '展开队列' : '收起队列', async () => {
      const sessionId = state.activeSessionId;
      try { await queueRequest(sessionId, 'PATCH', '', { queueCollapsed: !state.queueCollapsed }); }
      catch (err) { alert(`更新队列折叠状态失败：${err.message}`); }
    });
    toggle.classList.add('queue-toggle-btn');
    toggle.prepend(createActionSvg(collapsed ? 'chevron-down' : 'chevron-up', 14));
    toggle.disabled = editing || readonly || remotelyEditing;
    toggle.setAttribute('aria-expanded', String(!collapsed));
    toggle.setAttribute('aria-controls', 'queue-list');
    header.appendChild(toggle);
    els.queueBanner.insertBefore(header, els.queueBanner.firstChild);
    if (queuePaused) {
      const pausedBar = document.createElement('div');
      pausedBar.className = 'queue-paused-bar';
      pausedBar.setAttribute('role', 'status');
      const info = document.createElement('span');
      info.className = 'queue-paused-info';
      const baseReason = QueueManager.formatQueuePausedReason(queuePaused);
      if (recoveryError) info.setAttribute('role', 'alert');
      info.textContent = recoveryError || (queuePaused.errorSummary
        ? `${baseReason}（${queuePaused.errorSummary.slice(0, 90)}）`
        : baseReason);
      pausedBar.appendChild(info);
      if (!readonly) {
        const actions = document.createElement('div');
        actions.className = 'queue-paused-actions';
        const resumeBtn = document.createElement('button');
        resumeBtn.type = 'button';
        resumeBtn.className = 'queue-recover-btn queue-recover-btn-primary';
        resumeBtn.dataset.queueRecover = 'resume_interrupted';
        resumeBtn.textContent = recovering ? '正在恢复…' : '继续刚才那条';
        resumeBtn.disabled = recovering || editing || remotelyEditing;
        resumeBtn.addEventListener('click', () => {
          recoverSessionQueue(state.activeSessionId, 'resume_interrupted', queuePaused.interruptedTurnId || '');
        });
        const skipBtn = document.createElement('button');
        skipBtn.type = 'button';
        skipBtn.className = 'queue-recover-btn';
        skipBtn.dataset.queueRecover = 'skip_and_continue';
        skipBtn.textContent = '跳过并继续后续队列';
        skipBtn.disabled = recovering || editing || remotelyEditing;
        skipBtn.addEventListener('click', () => {
          recoverSessionQueue(state.activeSessionId, 'skip_and_continue', queuePaused.interruptedTurnId || '');
        });
        if (queuePaused.canResume !== false) actions.appendChild(resumeBtn);
        actions.appendChild(skipBtn);
        pausedBar.appendChild(actions);
      }
      header.after(pausedBar);
    } else if (recoveryError) {
      queueEditError(recoveryError);
    }
    const container = oldContainer || document.createElement('div');
    container.id = 'queue-list';
    container.className = 'queue-list';
    container.hidden = collapsed;
    if (!oldContainer) els.queueBanner.appendChild(container);

    function addQueueSorting(row, actions, item, idx) {
      const handle = document.createElement('span');
      handle.className = 'queue-drag-handle';
      handle.textContent = '⋮⋮';
      handle.title = editing ? '编辑时暂停拖拽' : '拖拽排序；也可使用上移和下移按钮';
      handle.draggable = !editing && !readonly && !remotelyEditing;
      handle.setAttribute('aria-hidden', 'true');
      row.prepend(handle);
      const sortButtons = [
        button('↑', `上移第 ${idx + 1} 条`, () => moveQueueItem(item, idx - 1)),
        button('↓', `下移第 ${idx + 1} 条`, () => moveQueueItem(item, idx + 1)),
        button('⇡', `置顶第 ${idx + 1} 条`, () => moveQueueItem(item, 0)),
      ];
      sortButtons.forEach((btn, index) => {
        btn.classList.add('queue-sort-btn');
        btn.disabled ||= editing || (index === 1 ? idx === list.length - 1 : idx === 0);
      });
      actions.prepend(...sortButtons);
      if (!handle.draggable) return;
      handle.addEventListener('dragstart', (event) => {
        if (editing || readonly || remotelyEditing) { event.preventDefault(); return; }
        draggedQueueItem = { id: item.id, sessionId: item.sessionId };
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData('text/plain', item.id);
        row.classList.add('dragging');
      });
      function clearDropIndicators() {
        container.querySelectorAll('.queue-item').forEach((entry) =>
          entry.classList.remove('queue-drop-before', 'queue-drop-after'));
      }
      handle.addEventListener('dragend', () => {
        draggedQueueItem = null;
        row.classList.remove('dragging');
        clearDropIndicators();
        renderQueueBanner();
      });
      row.addEventListener('dragover', (event) => {
        if (editing || !draggedQueueItem || draggedQueueItem.sessionId !== state.activeSessionId) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'move';
        clearDropIndicators();
        const bounds = row.getBoundingClientRect();
        row.classList.add(event.clientY > bounds.top + bounds.height / 2 ? 'queue-drop-after' : 'queue-drop-before');
      });
      row.addEventListener('dragleave', (event) => {
        if (!row.contains(event.relatedTarget)) row.classList.remove('queue-drop-before', 'queue-drop-after');
      });
      row.addEventListener('drop', (event) => {
        event.preventDefault();
        if (editing || !draggedQueueItem || draggedQueueItem.sessionId !== state.activeSessionId) return;
        const source = list.findIndex((entry) => entry.id === draggedQueueItem.id);
        if (source < 0) return;
        const bounds = row.getBoundingClientRect();
        const insertion = idx + (event.clientY > bounds.top + bounds.height / 2 ? 1 : 0);
        const target = insertion - (source < insertion ? 1 : 0);
        const moved = list[source];
        draggedQueueItem = null;
        moveQueueItem(moved, target);
      });
    }

    list.forEach((item, idx) => {
      if (preservedRow && item.id === state.editingQueueItemId) {
        if (preservedRow.classList.toggle('queue-item-single', singleItem)) {
          preservedRow.querySelectorAll('.queue-drag-handle, .queue-sort-btn').forEach((el) => el.remove());
        } else if (!preservedRow.querySelector('.queue-drag-handle')) {
          addQueueSorting(preservedRow, preservedRow.querySelector('.queue-item-actions'), item, idx);
        }
        preservedRow.querySelector('.queue-item-badge').textContent = `#${idx + 1}`;
        oldEditor.setAttribute('aria-label', `编辑排队消息 #${idx + 1}`);
        preservedRow.querySelectorAll('.queue-item-actions button').forEach((btn) => {
          btn.title = btn.title.replace(/第 \d+ 条/, `第 ${idx + 1} 条`);
          btn.setAttribute('aria-label', btn.title);
        });
        return;
      }
      const row = document.createElement('div');
      row.className = 'queue-item';
      row.classList.toggle('queue-item-single', singleItem);
      row.dataset.queueId = item.id;
      row.tabIndex = -1;
      const isEditing = state.editingQueueItemId === item.id;

      const badge = document.createElement('span');
      badge.className = 'queue-item-badge';
      badge.textContent = `#${idx + 1}`;

      const text = document.createElement('div');
      text.className = 'queue-item-text';
      text.textContent = QueueManager.summarizeQueuedTurn(item);
      text.title = text.textContent;

      const actions = document.createElement('div');
      actions.className = 'queue-item-actions';
      const edit = button('编辑', `编辑第 ${idx + 1} 条`, () => beginQueueEdit(item));
      edit.disabled = editing || readonly || remotelyEditing;
      const cancelBtn = button('×', `移出队列第 ${idx + 1} 条`, async () => {
        const edit = queueEdit;
        try {
          if (isEditing && edit) edit.saving = true;
          await queueRequest(item.sessionId, 'DELETE', item.id, isEditing ? { lockToken: serverQueue.lockToken } : undefined);
          if (isEditing && queueEdit === edit) await finishQueueEdit({ saved: true });
        } catch (err) {
          if (isEditing && edit) edit.saving = false;
          alert(`移出队列失败：${err.message}`);
        }
      });

      actions.append(edit, steerButton(item, idx, '立即插队'), cancelBtn);
      row.append(badge, text, actions);
      if (!singleItem) addQueueSorting(row, actions, item, idx);
      if (isEditing) {
        row.classList.add('queue-item-editing');
        text.textContent = '';
        text.removeAttribute('title');
        const input = document.createElement('textarea');
        input.className = 'queue-edit-input';
        input.rows = 2;
        input.value = state.queueEditDraft;
        input.setAttribute('aria-label', `编辑排队消息 #${idx + 1}`);
        const context = document.createElement('small');
        context.className = 'queue-edit-context';
        context.textContent = [
          item.replyTo ? `↩ ${item.replyTo.senderName || item.replyTo.snippet || '引用消息'}` : '',
          `${item.attachments?.length || 0} 个附件（保持不变）`,
        ].filter(Boolean).join(' · ');
        const error = document.createElement('small');
        error.id = 'queue-edit-error';
        error.className = 'queue-edit-error';
        error.setAttribute('role', 'alert');
        input.setAttribute('aria-describedby', error.id);
        input.addEventListener('input', () => {
          state.queueEditDraft = input.value;
          queueDrafts.set(`${item.sessionId}:${item.id}`, input.value);
        });
        async function save() {
          if (!input.value.trim() && !item.attachments?.length) {
            error.textContent = '内容不能为空；如不再需要，请移出队列。';
            input.setAttribute('aria-invalid', 'true');
            input.focus();
            return;
          }
          state.queueEditDraft = input.value;
          const edit = queueEdit;
          const submittedPrompt = input.value;
          if (!edit) {
            error.textContent = '编辑锁已失效，草稿已保留。';
            return;
          }
          if (edit.saving) return;
          edit.saving = true;
          try {
            if (edit.lost && !await reacquireQueueEdit(edit)) return;
            await queueRequest(item.sessionId, 'PATCH', item.id, {
              prompt: submittedPrompt, editLock: 'release', lockToken: serverQueue.lockToken,
            });
            if (queueEdit === edit) {
              if (input.value !== submittedPrompt) {
                edit.saving = false;
                edit.lost = true;
                state.queueEditDraft = input.value;
                error.textContent = '已保存；保存期间的新草稿仍保留，请再次保存。';
              } else await finishQueueEdit({ saved: true });
            }
          } catch (err) {
            edit.saving = false;
            if (err.status === 409 || err.status === 423) edit.lost = true;
            error.textContent = `${edit.lost ? '编辑锁已失效，保存失败' : '保存失败'}，草稿已保留：${err.message}`;
          }
        }
        input.addEventListener('keydown', (event) => {
          if (event.isComposing || event.keyCode === 229) return;
          if (event.key === 'Escape') {
            event.preventDefault();
            finishQueueEdit();
          } else if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault();
            save();
          }
        });
        const editActions = document.createElement('div');
        editActions.className = 'queue-edit-actions';
        editActions.append(button('保存', '保存排队消息', save), button('取消', '取消编辑', finishQueueEdit));
        text.append(input, context, error, editActions);
      }
      if (preservedRow && idx < editingIndex) container.insertBefore(row, preservedRow);
      else container.appendChild(row);
    });
    container.scrollTop = scrollTop;
    const editor = container.querySelector('.queue-edit-input');
    if (editor && (focusEditor || (restoreFocus && !preservedRow))) {
      editor.focus({ preventScroll: true });
      if (selection) editor.setSelectionRange(...selection);
      if (focusEditor) editor.scrollIntoView({ block: 'nearest' });
    }
  }

  function renderBackToSourceButton(session) {
    if (!els.backToSourceBtn) return;
    const srcId = session && session.sourceSessionId ? String(session.sourceSessionId) : '';
    if (!srcId) {
      els.backToSourceBtn.classList.add('hidden');
      return;
    }
    const srcTitle = String(session.sourceSessionTitle || '').trim();
    els.backToSourceBtn.title = srcTitle ? `返回原讨论：${srcTitle}` : '返回原讨论位置';
    if (els.backToSourceLabel) {
      els.backToSourceLabel.textContent = srcTitle ? `返回 ${srcTitle.slice(0, 10)}` : '原讨论';
    }
    els.backToSourceBtn.classList.remove('hidden');
  }

  function buildMessageReferenceUrl(message, session) {
    const url = new URL('/', window.location.origin);
    const sid = (session && session.sessionId) || state.activeSessionId || '';
    if (sid) url.searchParams.set('session', sid);
    if (message && message.messageId) url.searchParams.set('msg', String(message.messageId));
    if (message && message.turnId) url.searchParams.set('turn', String(message.turnId));
    const hostId = (message && message.senderId) || (session && session.hostId) || '';
    if (hostId) url.searchParams.set('host', String(hostId));
    const extSid = (message && message.externalSessionId) || (session && session.dshSessionId) || '';
    if (extSid) url.searchParams.set('ext', String(extSid));
    return url.toString();
  }

  function maybeScrollToPendingTurn() {
    const targetMsgId = state.pendingScrollMessageId;
    const targetTurnId = state.pendingScrollTurnId;
    if ((!targetMsgId && !targetTurnId) || !els.messages) return false;
    let targetEl = null;
    if (targetMsgId) {
      const rows = els.messages.querySelectorAll('.msg-row[data-message-id]');
      for (const r of rows) {
        if (r.dataset.messageId === targetMsgId) {
          targetEl = r;
          break;
        }
      }
    }
    if (!targetEl && targetTurnId) {
      const assistantRows = els.messages.querySelectorAll('.msg-row.assistant[data-turn-id]');
      for (const r of assistantRows) {
        if (r.dataset.turnId === targetTurnId) {
          targetEl = r;
          break;
        }
      }
      if (!targetEl) {
        const rows = els.messages.querySelectorAll('.msg-row[data-turn-id]');
        for (const r of rows) {
          if (r.dataset.turnId === targetTurnId) {
            targetEl = r;
            break;
          }
        }
      }
    }
    if (!targetEl) return false;
    state.pendingScrollMessageId = '';
    state.pendingScrollTurnId = '';
    state.autoScrollPinned = false;
    targetEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
    targetEl.classList.remove('turn-jump-flash');
    void targetEl.offsetWidth;
    targetEl.classList.add('turn-jump-flash');
    return true;
  }

  function hasComposerDraft() {
    const hasText = Boolean(els.promptInput && els.promptInput.value.trim());
    const hasFiles = state.pendingAttachments.some((a) => !a.uploading);
    return hasText || hasFiles;
  }

  function syncComposerActionButtons() {
    const inRoom = isRoomSession(getActiveSession());
    const busy = inRoom ? countLiveRoomStreams(state.activeSessionId) > 0 : Boolean(state.streamingTurnId);
    const hasDraft = hasComposerDraft();
    const showSend = !busy || hasDraft;
    const showSteer = busy && !inRoom && hasDraft;
    els.sendBtn.classList.toggle('hidden', !showSend);
    els.sendBtn.title = busy ? (inRoom ? '发送 (Enter)' : '排队 (Enter)') : '发送 (Enter)';
    els.sendBtn.setAttribute('aria-label', busy && !inRoom ? '排队' : '发送');
    if (els.steerBtn) els.steerBtn.classList.toggle('hidden', !showSteer);
    els.stopBtn.classList.toggle('hidden', !busy);
  }

  function renderStreamingControls() {
    syncComposerActionButtons();
    renderExecutionModes();
    renderReadonlyWatchBanner();
    renderQueueBanner();
    renderMcpNoticeBar();
  }

  // ── Inline MCP OAuth & Live Settings ─────────────────────────────
  function getMcpSessionMap(sessionId, create = false) {
    const sid = String(sessionId || '');
    if (!sid) return null;
    let map = state.mcpStatusBySession.get(sid);
    if (!map && create) {
      map = new Map();
      state.mcpStatusBySession.set(sid, map);
    }
    return map || null;
  }

  function getMcpTargetHostId() {
    const sess = getActiveSession();
    if (isRoomSession(sess)) return '';
    return String((sess && sess.hostId) || state.selectedHostId || '').trim();
  }

  function formatMcpName(serverId, displayName) {
    if (displayName && String(displayName).trim()) return String(displayName).trim();
    const raw = String(serverId || '').trim();
    if (!raw) return 'MCP Server';
    if (raw.toLowerCase() === 'workiq') return 'Work IQ';
    return raw.replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
  }

  function normalizeMcpServerKey(serverId) {
    return String(serverId || '').trim().toLowerCase().replace(/[\s_-]+/g, '');
  }

  function createMcpIconSvg(size = 16) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.9');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    const paths = [
      'M12 22v-5',
      'M9 8V2',
      'M15 8V2',
      'M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z',
    ];
    for (const d of paths) {
      const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      p.setAttribute('d', d);
      svg.appendChild(p);
    }
    return svg;
  }

  async function sendHostMcpCommand(type, payload = {}) {
    const hostId = getMcpTargetHostId();
    const sid = state.activeSessionId || '';
    if (!hostId || !sid) throw new Error('请先选择宿主机对话。');
    await sendHostCommand({ hostId, sessionId: sid, type, payload });
  }

  function openMcpAuthUrl(url) {
    if (!url || !/^https?:\/\//i.test(url)) return false;
    try {
      const w = window.open(url, '_blank', 'noopener,noreferrer');
      return Boolean(w);
    } catch {
      return false;
    }
  }

  function isLoopbackMcpOAuth(entry) {
    if (!entry || !entry.authUrl) return false;
    if (entry.authorizationId) return false;
    if (entry.callbackMode === 'cloud') return false;
    if (entry.callbackMode === 'loopback') return true;
    try {
      const u = new URL(entry.authUrl);
      const redir = u.searchParams.get('redirect_uri') || '';
      if (/^http:\/\/(127\.0\.0\.1|localhost):\d+/i.test(redir)) return true;
    } catch {
      // ignore malformed URL
    }
    return !entry.authorizationId;
  }

  function validateLoopbackCallbackInput(rawUrl) {
    const trimmed = String(rawUrl || '').trim();
    if (!trimmed) {
      return { ok: false, error: '请先粘贴跳转后的 127.0.0.1 回调链接' };
    }
    if (/[\s\x00-\x1f\x7f]/.test(trimmed)) {
      return { ok: false, error: '回调链接包含非法空白字符，请完整复制地址栏链接' };
    }
    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch {
      return { ok: false, error: '链接格式无效，请粘贴以 http://127.0.0.1:端口/ 开头的完整链接' };
    }
    const host = parsed.hostname.toLowerCase();
    const port = Number(parsed.port);
    if (parsed.protocol !== 'http:' || parsed.username || parsed.password || (host !== '127.0.0.1' && host !== 'localhost') || !parsed.port || !Number.isInteger(port) || port < 1 || port > 65535) {
      return { ok: false, error: '仅支持 http://127.0.0.1:<端口>/... 或 http://localhost:<端口>/... 回调链接' };
    }
    return { ok: true, url: parsed.toString() };
  }

  async function submitMcpLoopbackCallback(serverId, rawUrl) {
    const sid = state.activeSessionId || '';
    const hostId = getMcpTargetHostId();
    if (!sid || !hostId || !serverId) return;
    const draftKey = `${sid}|${serverId}`;
    const check = validateLoopbackCallbackInput(rawUrl);
    if (!check.ok) {
      state.mcpLoopbackErrorByKey.set(draftKey, check.error);
      renderMessages();
      return;
    }

    state.mcpLoopbackErrorByKey.delete(draftKey);
    state.mcpLoopbackDraftByKey.delete(draftKey);

    const map = getMcpSessionMap(sid, true);
    const existing = map.get(serverId) || {};
    upsertMcpServerStatus(sid, {
      ...existing,
      serverId,
      status: 'connecting',
      blocking: true,
      inlinePromoted: true,
      error: '',
      message: '正在转发回调链接至宿主机完成认证…',
    }, hostId);

    try {
      await api(`/api/sessions/${encodeURIComponent(sid)}/mcp/oauth/relay`, {
        method: 'POST',
        body: JSON.stringify({ serverId, hostId, callbackUrl: check.url }),
      });
    } catch (err) {
      upsertMcpServerStatus(sid, {
        ...existing, serverId, status: 'error', blocking: true,
        error: err.message || '提交回调链接失败，请重试',
      }, hostId);
    }
  }

  const MCP_CONNECTED_AUTO_CLEAR_MS = 10000;

  function clearMcpConnectedAutoClearTimer(sessionId, serverKey) {
    const key = `${String(sessionId || '').trim()}|${String(serverKey || '').trim()}`;
    const timer = state.mcpConnectedAutoClearTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      state.mcpConnectedAutoClearTimers.delete(key);
    }
  }

  function scheduleMcpConnectedAutoClear(sessionId, serverId, normKey) {
    const sid = String(sessionId || '').trim();
    const timerKey = `${sid}|${normKey || serverId}`;
    clearMcpConnectedAutoClearTimer(sid, normKey || serverId);
    const timer = setTimeout(() => {
      state.mcpConnectedAutoClearTimers.delete(timerKey);
      const map = getMcpSessionMap(sid, false);
      if (!map) return;
      let changed = false;
      for (const [k, v] of map.entries()) {
        if (!v || v.status !== 'connected') continue;
        if (k === serverId || (normKey && normalizeMcpServerKey(k || v.displayName) === normKey)) {
          if (v.inlinePromoted || v.blocking) {
            v.inlinePromoted = false;
            v.blocking = false;
            changed = true;
          }
        }
      }
      if (changed && sid === state.activeSessionId) {
        renderMcpNoticeBar();
        renderMessages();
      }
    }, MCP_CONNECTED_AUTO_CLEAR_MS);
    state.mcpConnectedAutoClearTimers.set(timerKey, timer);
  }

  function upsertMcpServerStatus(sessionId, rawEntry = {}, fallbackHostId = '') {
    const sid = String(sessionId || state.activeSessionId || '').trim();
    const rawServerId = String(rawEntry.serverId || rawEntry.name || '').trim();
    if (!sid || !rawServerId) return;

    const map = getMcpSessionMap(sid, true);
    const normKey = normalizeMcpServerKey(rawServerId);
    let existingKey = '';
    if (map.has(rawServerId)) {
      existingKey = rawServerId;
    } else if (normKey) {
      for (const k of map.keys()) {
        if (normalizeMcpServerKey(k) === normKey) {
          existingKey = k;
          break;
        }
      }
    }
    const prev = existingKey ? (map.get(existingKey) || {}) : {};
    // Prefer canonical slug serverId (without spaces) when merging e.g. "workiq" vs "Work IQ"
    const serverId = existingKey && !/\s/.test(existingKey) && /\s/.test(rawServerId)
      ? existingKey
      : rawServerId;
    if (existingKey && existingKey !== serverId) {
      map.delete(existingKey);
    }

    const status = String(rawEntry.status || prev.status || 'auth_required').trim();
    const blocking = typeof rawEntry.blocking === 'boolean'
      ? rawEntry.blocking
      : (status === 'connected' ? false : Boolean(prev.blocking));
    const authUrl = rawEntry.authUrl !== undefined
      ? String(rawEntry.authUrl || '').trim()
      : String(prev.authUrl || '').trim();
    const shouldPromoteInline = Boolean(rawEntry.inlinePromoted)
      || Boolean(prev.inlinePromoted)
      || blocking;

    const next = {
      serverId,
      displayName: formatMcpName(serverId, rawEntry.displayName || prev.displayName),
      status,
      authUrl,
      authorizationId: rawEntry.authorizationId !== undefined
        ? String(rawEntry.authorizationId || '').trim()
        : String(prev.authorizationId || '').trim(),
      authMode: rawEntry.authMode || prev.authMode || '',
      callbackMode: rawEntry.callbackMode || prev.callbackMode || '',
      blocking,
      error: rawEntry.error !== undefined ? String(rawEntry.error || '') : (status === 'connected' ? '' : String(prev.error || '')),
      message: rawEntry.message !== undefined ? String(rawEntry.message || '') : String(prev.message || ''),
      toolsCount: typeof rawEntry.toolsCount === 'number' ? rawEntry.toolsCount : prev.toolsCount,
      needsRetry: typeof rawEntry.needsRetry === 'boolean' ? rawEntry.needsRetry : Boolean(prev.needsRetry),
      inlinePromoted: shouldPromoteInline,
      hostId: rawEntry.hostId || fallbackHostId || prev.hostId || getMcpTargetHostId(),
      updatedAt: Number(rawEntry.ts || Date.now()),
    };
    const changed = existingKey !== serverId
      || computeMessagesRenderSignature([{ ...prev, updatedAt: 0 }]) !== computeMessagesRenderSignature([{ ...next, updatedAt: 0 }]);

    map.set(serverId, next);

    if (status === 'connected') {
      if ((next.inlinePromoted || next.blocking) && changed) {
        scheduleMcpConnectedAutoClear(sid, serverId, normKey);
      } else if (!next.inlinePromoted && !next.blocking) {
        clearMcpConnectedAutoClearTimer(sid, normKey || serverId);
      }
    } else {
      clearMcpConnectedAutoClearTimer(sid, normKey || serverId);
    }

    // Clear dismiss flag only when a previously connected server loses auth
    if (status === 'auth_required' && prev.status === 'connected') {
      const dismissed = state.mcpDismissedBySession.get(sid);
      if (dismissed) {
        dismissed.delete(serverId);
        if (normKey) dismissed.delete(normKey);
      }
    }

    // If user clicked "Sign in" and host just returned an authUrl, open it once
    const launchKey = `${sid}|${serverId}`;
    const pendingLaunch = state.mcpPendingOAuthLaunch.get(launchKey);
    if (pendingLaunch && next.authUrl && pendingLaunch.openedUrl !== next.authUrl) {
      pendingLaunch.openedUrl = next.authUrl;
      openMcpAuthUrl(next.authUrl);
    }
    if (status === 'connected' || status === 'error') {
      state.mcpPendingOAuthLaunch.delete(launchKey);
    }
    if (status === 'connected') {
      state.mcpLoopbackDraftByKey.delete(launchKey);
      state.mcpLoopbackErrorByKey.delete(launchKey);
    }

    // Also reflect status inside open MCP Settings modal list
    if (state.mcpSettingsData && Array.isArray(state.mcpSettingsData.servers)) {
      const found = state.mcpSettingsData.servers.find((s) => s.serverId === serverId);
      if (found) {
        found.status = status;
        if (next.error) found.error = next.error;
        else if (status === 'connected') found.error = '';
      }
      if (state.mcpSettingsModalOpen) renderMcpSettingsList();
    }

    if (changed && sid === state.activeSessionId) {
      renderMcpNoticeBar();
      renderMessages();
    }
  }

  async function triggerMcpOAuthStart(serverId, { blocking = true, callbackMode = '' } = {}) {
    const sid = state.activeSessionId || '';
    const hostId = getMcpTargetHostId();
    if (!sid || !hostId || !serverId) return;

    const dismissed = state.mcpDismissedBySession.get(sid);
    if (dismissed) {
      dismissed.delete(serverId);
      const normKey = normalizeMcpServerKey(serverId);
      if (normKey) dismissed.delete(normKey);
    }

    const map = getMcpSessionMap(sid, true);
    const existing = map.get(serverId) || {};
    const launchKey = `${sid}|${serverId}`;
    state.mcpPendingOAuthLaunch.set(launchKey, { requestedAt: Date.now(), openedUrl: '' });

    // If an authUrl is already known, open immediately inside the click gesture
    if (existing.authUrl) {
      state.mcpPendingOAuthLaunch.get(launchKey).openedUrl = existing.authUrl;
      openMcpAuthUrl(existing.authUrl);
    }

    upsertMcpServerStatus(sid, {
      ...existing,
      serverId,
      status: 'connecting',
      blocking: blocking || Boolean(existing.blocking),
      inlinePromoted: true,
      error: '',
      message: 'Opening browser sign-in…',
    }, hostId);

    try {
      await api(`/api/sessions/${encodeURIComponent(sid)}/mcp/oauth/start`, {
        method: 'POST',
        body: JSON.stringify({ serverId, hostId, ...(callbackMode ? { callbackMode } : {}) }),
      });
    } catch (err) {
      upsertMcpServerStatus(sid, {
        serverId, status: 'error', blocking: true,
        error: err.message || 'Failed to start OAuth sign-in',
      }, hostId);
    }
  }

  async function sendMcpReconnect(serverId) {
    const sid = state.activeSessionId || '';
    const hostId = getMcpTargetHostId();
    if (!sid || !hostId || !serverId) return;
    const dismissed = state.mcpDismissedBySession.get(sid);
    if (dismissed) {
      dismissed.delete(serverId);
      const normKey = normalizeMcpServerKey(serverId);
      if (normKey) dismissed.delete(normKey);
    }
    upsertMcpServerStatus(sid, {
      serverId,
      status: 'connecting',
      blocking: true,
      error: '',
      message: 'Reconnecting MCP server…',
    }, hostId);
    try {
      await sendHostMcpCommand('mcp.reconnect', { serverId });
    } catch (error) {
      upsertMcpServerStatus(sid, {
        serverId,
        status: 'error',
        blocking: true,
        error: error.message,
      }, hostId);
    }
  }

  function retryLastUserMessageForMcp(serverId) {
    const sid = state.activeSessionId || '';
    if (!sid || state.streamingTurnId || state.sendingTurn) return;
    const lastUser = [...state.messages].reverse().find((m) => m && m.role === 'user' && String(m.text || '').trim());
    if (!lastUser) return;
    const map = getMcpSessionMap(sid, false);
    clearMcpConnectedAutoClearTimer(sid, normalizeMcpServerKey(serverId) || serverId);
    if (map && map.has(serverId)) {
      const entry = map.get(serverId);
      entry.needsRetry = false;
      map.delete(serverId);
    }
    renderMcpNoticeBar();
    renderMessages();
    dispatchTurn({
      prompt: lastUser.text,
      attachments: [],
      deliveryMode: 'normal',
    }).catch((err) => alert(`重试发送失败：${err.message}`));
  }

  function dismissMcpInlineEntry(sessionId, entry) {
    const sid = String(sessionId || state.activeSessionId || '').trim();
    if (!sid || !entry) return;
    const serverId = String(entry.serverId || '').trim();
    const normKey = normalizeMcpServerKey(serverId || entry.displayName);
    clearMcpConnectedAutoClearTimer(sid, normKey || serverId);
    let set = state.mcpDismissedBySession.get(sid);
    if (!set) {
      set = new Set();
      state.mcpDismissedBySession.set(sid, set);
    }
    if (serverId) set.add(serverId);
    if (normKey) set.add(normKey);

    const map = getMcpSessionMap(sid, false);
    if (map) {
      for (const [k, v] of Array.from(map.entries())) {
        if (k === serverId || (normKey && normalizeMcpServerKey(k || v?.displayName) === normKey)) {
          map.delete(k);
        }
      }
    }
    if (serverId) state.mcpPendingOAuthLaunch.delete(`${sid}|${serverId}`);
    renderMessages();
    renderMcpNoticeBar();
  }

  function renderMcpNoticeBar() {
    if (!els.mcpNoticeBar) return;
    const sess = getActiveSession();
    const inRoom = isRoomSession(sess);
    const hasHost = Boolean(getMcpTargetHostId());

    if (els.mcpSettingsBtn) {
      els.mcpSettingsBtn.classList.toggle('hidden', inRoom || !hasHost);
    }

    els.mcpNoticeBar.textContent = '';
    if (inRoom || !state.activeSessionId) {
      els.mcpNoticeBar.classList.add('hidden');
      return;
    }

    const map = getMcpSessionMap(state.activeSessionId, false);
    const dismissed = state.mcpDismissedBySession.get(state.activeSessionId) || new Set();
    const noticeEntries = [];
    if (map) {
      for (const entry of map.values()) {
        const normKey = normalizeMcpServerKey(entry.serverId || entry.displayName);
        if (dismissed.has(entry.serverId) || (normKey && dismissed.has(normKey))) continue;
        // Non-blocking auth_required servers show in the lightweight notice bar
        if (!entry.blocking && !entry.inlinePromoted && entry.status === 'auth_required') {
          noticeEntries.push(entry);
        }
      }
    }

    if (noticeEntries.length === 0) {
      els.mcpNoticeBar.classList.add('hidden');
      return;
    }

    els.mcpNoticeBar.classList.remove('hidden');
    for (const entry of noticeEntries) {
      const item = document.createElement('div');
      item.className = 'mcp-notice-row';

      const lead = document.createElement('div');
      lead.className = 'mcp-notice-lead';
      lead.appendChild(createMcpIconSvg(15));

      const text = document.createElement('span');
      text.textContent = `MCP server "${entry.displayName}" requires sign-in.`;
      lead.appendChild(text);

      const actions = document.createElement('span');
      actions.className = 'mcp-notice-actions';

      const signInBtn = document.createElement('button');
      signInBtn.type = 'button';
      signInBtn.className = 'mcp-inline-link-btn';
      signInBtn.textContent = 'Sign in';
      signInBtn.addEventListener('click', () => {
        triggerMcpOAuthStart(entry.serverId, { blocking: false });
      });

      const dot = document.createElement('span');
      dot.className = 'mcp-notice-sep';
      dot.textContent = '·';

      const settingsBtn = document.createElement('button');
      settingsBtn.type = 'button';
      settingsBtn.className = 'mcp-inline-link-btn';
      settingsBtn.textContent = 'Open MCP settings';
      settingsBtn.addEventListener('click', () => {
        openMcpSettingsModal();
      });

      const dismissBtn = document.createElement('button');
      dismissBtn.type = 'button';
      dismissBtn.className = 'mcp-notice-dismiss';
      dismissBtn.textContent = '×';
      dismissBtn.title = '忽略此提示';
      dismissBtn.setAttribute('aria-label', 'Dismiss notice');
      dismissBtn.addEventListener('click', () => {
        let set = state.mcpDismissedBySession.get(state.activeSessionId);
        if (!set) {
          set = new Set();
          state.mcpDismissedBySession.set(state.activeSessionId, set);
        }
        set.add(entry.serverId);
        renderMcpNoticeBar();
      });

      actions.append(signInBtn, dot, settingsBtn, dismissBtn);
      item.append(lead, actions);
      els.mcpNoticeBar.appendChild(item);
    }
  }

  function renderMcpInlineCardsTo(container) {
    if (!container || !state.activeSessionId) return;
    const map = getMcpSessionMap(state.activeSessionId, false);
    if (!map || map.size === 0) return;

    const dismissed = state.mcpDismissedBySession.get(state.activeSessionId) || new Set();
    const inlineEntries = [];
    const seenKeys = new Set();
    for (const entry of map.values()) {
      if (!entry.blocking && !entry.inlinePromoted) continue;
      const dedupKey = normalizeMcpServerKey(entry.serverId || entry.displayName);
      if (dismissed.has(entry.serverId) || (dedupKey && dismissed.has(dedupKey))) continue;
      if (dedupKey && seenKeys.has(dedupKey)) continue;
      if (dedupKey) seenKeys.add(dedupKey);
      inlineEntries.push(entry);
    }
    if (inlineEntries.length === 0) return;

    for (const entry of inlineEntries) {
      const row = document.createElement('div');
      row.className = 'msg-row assistant mcp-auth-row';
      row.dataset.mcpServerId = entry.serverId;

      const card = document.createElement('div');
      card.className = 'mcp-auth-card';
      card.dataset.status = entry.status;

      const head = document.createElement('div');
      head.className = 'mcp-auth-card-head';

      const identity = document.createElement('div');
      identity.className = 'mcp-auth-card-identity';

      const iconBox = document.createElement('span');
      iconBox.className = 'mcp-auth-card-icon';
      iconBox.appendChild(createMcpIconSvg(18));

      const meta = document.createElement('div');
      meta.className = 'mcp-auth-card-text';

      const title = document.createElement('div');
      title.className = 'mcp-auth-card-title';
      if (entry.status === 'connected') {
        title.textContent = `${entry.displayName} is connected`;
      } else if (entry.status === 'connecting') {
        title.textContent = `Connecting to ${entry.displayName}…`;
      } else if (entry.status === 'error') {
        title.textContent = `${entry.displayName} sign-in failed`;
      } else {
        title.textContent = `${entry.displayName} needs you to sign in again`;
      }

      const subtitle = document.createElement('div');
      subtitle.className = 'mcp-auth-card-subtitle';
      if (entry.status === 'connected') {
        const toolsSuffix = typeof entry.toolsCount === 'number' ? ` (${entry.toolsCount} tools loaded)` : '';
        subtitle.textContent = entry.message || `Tools refreshed in this session${toolsSuffix}.`;
      } else if (entry.status === 'connecting') {
        subtitle.textContent = entry.message || 'Finish connecting in your browser.';
      } else if (entry.status === 'error') {
        subtitle.textContent = entry.error || entry.message || 'Authentication failed. Try signing in again.';
      } else {
        subtitle.textContent = entry.message || 'Finish connecting in your browser.';
      }

      meta.append(title, subtitle);
      identity.append(iconBox, meta);

      const pill = document.createElement('span');
      pill.className = 'mcp-status-pill';
      pill.dataset.status = entry.status;
      if (entry.status === 'connected') pill.textContent = 'Connected';
      else if (entry.status === 'connecting') pill.textContent = 'Connecting…';
      else if (entry.status === 'error') pill.textContent = 'Failed';
      else pill.textContent = 'Sign-in required';

      head.append(identity, pill);
      card.appendChild(head);

      const actions = document.createElement('div');
      actions.className = 'mcp-auth-card-actions';

      if (entry.status === 'auth_required' || entry.status === 'error') {
        const signInBtn = document.createElement('button');
        signInBtn.type = 'button';
        signInBtn.className = 'btn-primary';
        signInBtn.textContent = 'Sign in again';
        signInBtn.addEventListener('click', () => {
          triggerMcpOAuthStart(entry.serverId, { blocking: true });
        });
        actions.appendChild(signInBtn);

        if (entry.status === 'error') {
          const reconnectBtn = document.createElement('button');
          reconnectBtn.type = 'button';
          reconnectBtn.className = 'btn-secondary';
          reconnectBtn.textContent = 'Reconnect';
          reconnectBtn.addEventListener('click', () => {
            sendMcpReconnect(entry.serverId);
          });
          actions.appendChild(reconnectBtn);
        }
      } else if (entry.status === 'connecting') {
        if (entry.authUrl) {
          const openLink = document.createElement('a');
          openLink.className = 'btn-primary';
          openLink.href = entry.authUrl;
          openLink.target = '_blank';
          openLink.rel = 'noopener noreferrer';
          openLink.textContent = 'Open browser sign-in ↗';
          actions.appendChild(openLink);
        }
        const reconnectBtn = document.createElement('button');
        reconnectBtn.type = 'button';
        reconnectBtn.className = 'btn-secondary';
        reconnectBtn.textContent = 'Check / Reconnect';
        reconnectBtn.addEventListener('click', () => {
          sendMcpReconnect(entry.serverId);
        });
        actions.appendChild(reconnectBtn);
      } else if (entry.status === 'connected') {
        const hasUserMsg = state.messages.some((m) => m && m.role === 'user' && String(m.content || m.text || '').trim());
        if (hasUserMsg && !state.streamingTurnId) {
          const retryBtn = document.createElement('button');
          retryBtn.type = 'button';
          retryBtn.className = 'btn-primary';
          retryBtn.textContent = 'Retry last message';
          retryBtn.addEventListener('click', () => {
            retryLastUserMessageForMcp(entry.serverId);
          });
          actions.appendChild(retryBtn);
        }
      }

      const settingsBtn = document.createElement('button');
      settingsBtn.type = 'button';
      settingsBtn.className = 'btn-secondary';
      settingsBtn.textContent = 'Open MCP settings';
      settingsBtn.addEventListener('click', () => {
        openMcpSettingsModal();
      });
      actions.appendChild(settingsBtn);

      const closeCardBtn = document.createElement('button');
      closeCardBtn.type = 'button';
      closeCardBtn.className = 'btn-secondary';
      closeCardBtn.textContent = 'Dismiss';
      closeCardBtn.addEventListener('click', () => {
        dismissMcpInlineEntry(state.activeSessionId, entry);
      });
      actions.appendChild(closeCardBtn);

      card.appendChild(actions);

      if (entry.status === 'connecting' && isLoopbackMcpOAuth(entry)) {
        const draftKey = `${state.activeSessionId}|${entry.serverId}`;
        const relayBox = document.createElement('div');
        relayBox.className = 'mcp-loopback-box';

        const steps = document.createElement('div');
        steps.className = 'mcp-loopback-steps';
        steps.textContent = '1. 打开登录页 → 2. 复制跳转后的 127.0.0.1 地址栏链接 → 3. 粘贴提交完成认证';
        relayBox.appendChild(steps);

        const inputRow = document.createElement('div');
        inputRow.className = 'mcp-loopback-row';

        const urlInput = document.createElement('input');
        urlInput.type = 'url';
        urlInput.className = 'mcp-loopback-input';
        urlInput.placeholder = '粘贴 http://127.0.0.1:xxxx/?code=... 回调链接';
        urlInput.autocomplete = 'off';
        urlInput.spellcheck = false;
        urlInput.setAttribute('aria-label', 'Loopback OAuth 回调链接');
        urlInput.value = state.mcpLoopbackDraftByKey.get(draftKey) || '';
        urlInput.addEventListener('input', () => {
          state.mcpLoopbackDraftByKey.set(draftKey, urlInput.value);
          if (state.mcpLoopbackErrorByKey.has(draftKey)) {
            state.mcpLoopbackErrorByKey.delete(draftKey);
          }
        });
        urlInput.addEventListener('keydown', (ev) => {
          if (ev.key === 'Enter') {
            ev.preventDefault();
            submitMcpLoopbackCallback(entry.serverId, urlInput.value);
          }
        });

        const submitBtn = document.createElement('button');
        submitBtn.type = 'button';
        submitBtn.className = 'btn-primary mcp-loopback-submit';
        submitBtn.textContent = '提交完成认证';
        submitBtn.addEventListener('click', () => {
          submitMcpLoopbackCallback(entry.serverId, urlInput.value);
        });

        inputRow.append(urlInput, submitBtn);
        relayBox.appendChild(inputRow);

        const validationErr = state.mcpLoopbackErrorByKey.get(draftKey);
        if (validationErr) {
          const errEl = document.createElement('p');
          errEl.className = 'mcp-auth-card-error';
          errEl.textContent = validationErr;
          relayBox.appendChild(errEl);
        }

        card.appendChild(relayBox);
      }

      row.appendChild(card);
      container.appendChild(row);
    }
  }

  let mcpSettingsReturnFocus = null;

  function openMcpSettingsModal(returnFocus = document.activeElement) {
    if (!els.mcpSettingsModal) return;
    const hostId = getMcpTargetHostId();
    mcpSettingsReturnFocus = returnFocus;
    state.mcpSettingsModalOpen = true;
    state.mcpSettingsError = '';
    els.mcpSettingsModal.classList.remove('hidden');
    if (els.mcpSettingsHostBadge) {
      const host = state.hosts.find((h) => h.hostId === hostId);
      els.mcpSettingsHostBadge.textContent = host ? (host.displayName || host.hostId) : (hostId || '未连接宿主机');
      els.mcpSettingsHostBadge.title = host ? hostTooltip(host) : hostId || '';
      els.mcpSettingsHostBadge.classList.remove('hidden');
    }
    els.mcpSettingsClose?.focus();
    refreshMcpSettings();
  }

  function closeMcpSettingsModal() {
    if (!els.mcpSettingsModal) return;
    state.mcpSettingsModalOpen = false;
    els.mcpSettingsModal.classList.add('hidden');
    mcpSettingsReturnFocus?.focus();
    mcpSettingsReturnFocus = null;
  }

  async function refreshMcpSettings() {
    const hostId = getMcpTargetHostId();
    if (!hostId) {
      state.mcpSettingsLoading = false;
      state.mcpSettingsError = '请先选择一个非群聊的宿主机对话。';
      renderMcpSettingsList();
      return;
    }
    state.mcpSettingsLoading = true;
    state.mcpSettingsError = '';
    renderMcpSettingsList();

    try {
      await sendHostMcpCommand('mcp.list', {});
    } catch (error) {
      state.mcpSettingsLoading = false;
      state.mcpSettingsError = error.message;
      renderMcpSettingsList();
    }
  }

  async function toggleMcpServer(serverId, enabled) {
    const sid = state.activeSessionId || '';
    const hostId = getMcpTargetHostId();
    if (!hostId || !sid || !serverId) return;

    state.mcpSettingsPendingToggle.add(serverId);
    state.mcpSettingsError = '';
    renderMcpSettingsList();

    try {
      await api(`/api/sessions/${encodeURIComponent(sid)}/mcp/toggle`, {
        method: 'POST',
        body: JSON.stringify({ serverId, enabled, hostId }),
      });
    } catch (err) {
      state.mcpSettingsPendingToggle.delete(serverId);
      state.mcpSettingsError = err.message || '切换 MCP 开关失败';
      renderMcpSettingsList();
    }
  }

  function renderMcpSettingsList() {
    if (!els.mcpSettingsList) return;
    if (els.mcpSettingsError) {
      els.mcpSettingsError.textContent = state.mcpSettingsError || '';
      els.mcpSettingsError.classList.toggle('hidden', !state.mcpSettingsError);
    }

    els.mcpSettingsList.textContent = '';

    if (state.mcpSettingsLoading && !state.mcpSettingsData) {
      const loading = document.createElement('div');
      loading.className = 'mcp-settings-empty';
      loading.textContent = '正在从宿主机读取 MCP Server 列表…';
      els.mcpSettingsList.appendChild(loading);
      return;
    }

    const data = state.mcpSettingsData;
    if (!data) {
      const empty = document.createElement('div');
      empty.className = 'mcp-settings-empty';
      empty.textContent = '暂无 MCP Server 数据，点击“刷新”重试。';
      els.mcpSettingsList.appendChild(empty);
      return;
    }

    if (els.mcpSettingsHint) {
      if (data.supported === false && data.reason) {
        els.mcpSettingsHint.textContent = data.reason;
      } else if (data.settingsPath) {
        els.mcpSettingsHint.textContent = `切换开关将写入 ${data.settingsPath} 的 disabledMcpServers 并热重载当前会话。`;
      }
    }

    const servers = Array.isArray(data.servers) ? data.servers : [];
    if (servers.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'mcp-settings-empty';
      empty.textContent = data.supported === false
        ? (data.reason || '当前宿主机适配器不支持远程 MCP 管理。')
        : '当前会话未配置任何 MCP Server。';
      els.mcpSettingsList.appendChild(empty);
      return;
    }

    for (const srv of servers) {
      const row = document.createElement('div');
      row.className = 'mcp-server-row';

      const info = document.createElement('div');
      info.className = 'mcp-server-info';

      const nameLine = document.createElement('div');
      nameLine.className = 'mcp-server-name-line';

      const nameEl = document.createElement('span');
      nameEl.className = 'mcp-server-name';
      nameEl.textContent = formatMcpName(srv.serverId, srv.displayName);

      const pill = document.createElement('span');
      const st = String(srv.status || 'disabled');
      pill.className = 'mcp-status-pill';
      pill.dataset.status = st;
      if (st === 'connected') pill.textContent = 'Connected';
      else if (st === 'auth_required') pill.textContent = 'Sign-in required';
      else if (st === 'connecting') pill.textContent = 'Connecting…';
      else if (st === 'error') pill.textContent = 'Error';
      else pill.textContent = 'Disabled';
      nameLine.append(nameEl, pill);

      const sub = document.createElement('div');
      sub.className = 'mcp-server-meta';
      const subParts = [srv.serverId];
      if (srv.source) subParts.push(srv.source);
      if (srv.error) subParts.push(srv.error);
      sub.textContent = subParts.join(' · ');

      info.append(nameLine, sub);

      const controls = document.createElement('div');
      controls.className = 'mcp-server-controls';

      if (st === 'auth_required' || st === 'error') {
        const signInBtn = document.createElement('button');
        signInBtn.type = 'button';
        signInBtn.className = 'btn-primary';
        signInBtn.textContent = 'Sign in';
        signInBtn.addEventListener('click', () => {
          closeMcpSettingsModal();
          triggerMcpOAuthStart(srv.serverId, { blocking: true });
        });
        controls.appendChild(signInBtn);
      } else if (srv.enabled) {
        const reconnectBtn = document.createElement('button');
        reconnectBtn.type = 'button';
        reconnectBtn.className = 'btn-secondary';
        reconnectBtn.textContent = 'Reconnect';
        reconnectBtn.addEventListener('click', () => {
          sendMcpReconnect(srv.serverId);
        });
        controls.appendChild(reconnectBtn);
      }

      const switchLabel = document.createElement('label');
      switchLabel.className = 'mcp-switch';
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.checked = Boolean(srv.enabled);
      checkbox.disabled = state.mcpSettingsPendingToggle.has(srv.serverId) || data.supported === false;
      checkbox.setAttribute('aria-label', `Toggle ${srv.serverId}`);
      checkbox.addEventListener('change', () => {
        toggleMcpServer(srv.serverId, checkbox.checked);
      });
      const slider = document.createElement('span');
      slider.className = 'mcp-switch-track';
      switchLabel.append(checkbox, slider);
      controls.appendChild(switchLabel);

      row.append(info, controls);
      els.mcpSettingsList.appendChild(row);
    }
  }

  function renderApproval() {
    if (!state.pendingApproval) {
      els.approvalBanner.classList.add('hidden');
      return;
    }
    els.approvalTitle.textContent = state.pendingApproval.title || '家里电脑请求确认操作';
    els.approvalDesc.textContent = state.pendingApproval.summary || '';
    els.approvalBanner.classList.remove('hidden');
  }

  function renderQuestion() {
    if (!els.questionBanner || !els.questionItems) return;
    const pq = state.pendingQuestion;
    if (!pq || !Array.isArray(pq.questions) || pq.questions.length === 0) {
      els.questionBanner.classList.add('hidden');
      els.questionItems.textContent = '';
      return;
    }
    els.questionItems.textContent = '';
    for (const q of pq.questions) {
      const draft = pq.drafts[q.id] || { selected: [], custom: '' };
      pq.drafts[q.id] = draft;

      const wrap = document.createElement('div');
      wrap.className = 'question-item';

      const title = document.createElement('div');
      title.className = 'question-item-title';
      title.textContent = q.header ? `${q.header}：${q.question}` : q.question;
      wrap.appendChild(title);

      if (q.detail) {
        const detail = document.createElement('p');
        detail.className = 'question-item-detail';
        detail.textContent = q.detail;
        wrap.appendChild(detail);
      }

      if (Array.isArray(q.options) && q.options.length > 0) {
        const optRow = document.createElement('div');
        optRow.className = 'question-options';
        for (const opt of q.options) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'question-opt-btn';
          if (draft.selected.includes(opt.label)) btn.classList.add('selected');
          btn.textContent = opt.description ? `${opt.label} · ${opt.description}` : opt.label;
          btn.addEventListener('click', () => {
            if (q.multiSelect) {
              const idx = draft.selected.indexOf(opt.label);
              if (idx >= 0) draft.selected.splice(idx, 1);
              else draft.selected.push(opt.label);
            } else {
              draft.selected = [opt.label];
            }
            renderQuestion();
          });
          optRow.appendChild(btn);
        }
        wrap.appendChild(optRow);
      }

      if (q.allowCustom !== false) {
        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'question-custom-input';
        input.value = draft.custom || '';
        input.placeholder = Array.isArray(q.options) && q.options.length > 0
          ? '补充说明或其他回答（可选）'
          : '请输入你的回答…';
        input.addEventListener('input', () => {
          draft.custom = input.value;
        });
        wrap.appendChild(input);
      }

      els.questionItems.appendChild(wrap);
    }
    els.questionBanner.classList.remove('hidden');
  }

  function stopFallbackPolling() {
    if (state.fallbackPollTimer) {
      clearInterval(state.fallbackPollTimer);
      state.fallbackPollTimer = null;
    }
  }

  function stopWsLivenessWatchdog() {
    if (state.wsLivenessTimer) {
      clearInterval(state.wsLivenessTimer);
      state.wsLivenessTimer = null;
    }
    state.wsProbeAckId = null;
    state.wsProbeDeadline = 0;
  }

  function stopActiveTurnReconcile() {
    if (state.activeTurnReconcileTimer) {
      clearInterval(state.activeTurnReconcileTimer);
      state.activeTurnReconcileTimer = null;
    }
  }

  function ensureActiveTurnReconcile() {
    if (state.activeTurnReconcileTimer || typeof setInterval !== 'function') return;
    state.activeTurnReconcileTimer = setInterval(() => {
      if (!state.member || (typeof document !== 'undefined' && document.visibilityState !== 'visible') || !state.activeSessionId) return;
      if (state.fallbackPollTimer) return;
      const activeSess = getActiveSession();
      const awaitingReply = Boolean(state.streamingTurnId)
        || countLiveRoomStreams(state.activeSessionId) > 0
        || isRoomSessionBusyOnServer(activeSess)
        || Date.now() < state.pendingReplyPollUntil;
      if (awaitingReply) {
        loadMessages(state.activeSessionId, { isPoll: true }).catch(() => {});
      }
    }, 12000);
  }

  function closeWebSocket({ keepFallbackPolling = false } = {}) {
    if (state.wsReconnectTimer) {
      clearTimeout(state.wsReconnectTimer);
      state.wsReconnectTimer = null;
    }
    if (state.wsStableTimer) {
      clearTimeout(state.wsStableTimer);
      state.wsStableTimer = null;
    }
    stopWsLivenessWatchdog();
    state.wsLastActivityAt = 0;
    if (!keepFallbackPolling) {
      stopFallbackPolling();
      stopActiveTurnReconcile();
    }
    if (state.ws) {
      try { state.ws.close(); } catch {}
      state.ws = null;
    }
    state.wsConnected = false;
  }

  function markRealtimeHealthy() {
    state.wsQuotaDegraded = false;
    state.wsFastCloseCount = 0;
    state.wsBackoffStep = 0;
    els.transportPill.textContent = '实时连接';
    els.transportPill.title = '已连接实时 WebSocket 推送';
    stopFallbackPolling();
    ensureActiveTurnReconcile();
  }

  function sendWsCommand(obj) {
    if (!state.ws || state.ws.readyState !== WebSocket.OPEN) return false;
    try {
      state.ws.send(JSON.stringify(obj));
      return true;
    } catch {
      return false;
    }
  }

  async function sendHostCommand(command) {
    return api('/api/pubsub/command', { method: 'POST', body: JSON.stringify(command), timeoutMs: 12000 });
  }

  function joinSessionGroup(sessionId) {
    if (!sessionId || !state.wsConnected) return false;
    const sent = sendWsCommand({
      type: 'joinGroup',
      group: `session:${sessionId}`,
      ackId: state.ackSeq++,
    });
    if (sent === false) startFallbackPolling();
    return sent;
  }

  async function connectRealtime({ preservePolling = false } = {}) {
    closeWebSocket({ keepFallbackPolling: preservePolling || state.wsQuotaDegraded || state.wsFastCloseCount >= 2 });
    const joinAckTimeoutMs = 5000;
    const livenessCheckMs = 15000;
    const silentProbeAfterMs = 45000;
    const probeAckTimeoutMs = 10000;
    const isAckSuccess = (frame) => Boolean(
      frame
      && frame.type === 'ack'
      && (frame.success !== false || (frame.error && frame.error.name === 'Duplicate')),
    );
    const clearWatchdog = () => {
      if (state.wsLivenessTimer) {
        if (typeof clearInterval === 'function') clearInterval(state.wsLivenessTimer);
        state.wsLivenessTimer = null;
      }
      state.wsProbeAckId = null;
      state.wsProbeDeadline = 0;
    };
    try {
      const data = await api('/api/pubsub/negotiate', {
        method: 'POST',
        body: JSON.stringify({ sessionId: state.activeSessionId || '' }),
      });
      if (data.mode !== 'webpubsub' || !data.url) {
        els.transportPill.textContent = '轮询模式';
        els.transportPill.title = '服务端未启用实时推送，当前使用 HTTP 轮询';
        startFallbackPolling();
        return;
      }
      const ws = new WebSocket(data.url, 'json.webpubsub.azure.v1');
      state.ws = ws;

      let joinAckId = null;
      let queueSessionId = '';
      let memberJoinAckId = null;
      let wsOpenedAt = 0;
      let sawQuotaDisconnect = false;
      let sawJoinFailure = false;
      let resolveReady;
      const readyPromise = new Promise((resolve) => {
        resolveReady = resolve;
      });
      const readyTimer = setTimeout(() => resolveReady(), 2500);
      const finishReady = () => {
        clearTimeout(readyTimer);
        resolveReady();
      };

      const startWsLivenessWatchdog = () => {
        clearWatchdog();
        if (typeof setInterval !== 'function') return;
        state.wsLivenessTimer = setInterval(() => {
          if (state.ws !== ws || !state.wsConnected) {
            clearWatchdog();
            return;
          }
          if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
          const now = Date.now();
          if (state.wsProbeAckId !== null) {
            if (now >= state.wsProbeDeadline) {
              clearWatchdog();
              startFallbackPolling();
              try { ws.close(); } catch {}
            }
            return;
          }
          if (state.wsLastActivityAt > 0 && (now - state.wsLastActivityAt) >= silentProbeAfterMs) {
            const probeGroup = state.activeSessionId
              ? `session:${state.activeSessionId}`
              : (data.memberGroup || '');
            if (!probeGroup) return;
            const probeAckId = state.ackSeq++;
            const sent = sendWsCommand({ type: 'joinGroup', group: probeGroup, ackId: probeAckId });
            if (sent === false) {
              clearWatchdog();
              startFallbackPolling();
              try { ws.close(); } catch {}
              return;
            }
            state.wsProbeAckId = probeAckId;
            state.wsProbeDeadline = now + probeAckTimeoutMs;
          }
        }, livenessCheckMs);
      };

      ws.addEventListener('open', () => {
        if (state.ws !== ws) return;
        wsOpenedAt = Date.now();
        state.wsLastActivityAt = wsOpenedAt;
        state.wsConnected = true;
        const wasDegraded = state.wsQuotaDegraded || state.wsFastCloseCount >= 2;
        if (!wasDegraded) {
          els.transportPill.textContent = '实时连接';
          els.transportPill.title = '已连接实时 WebSocket 推送';
        }
        let sendFailed = false;
        if (data.memberGroup) {
          memberJoinAckId = state.ackSeq++;
          if (sendWsCommand({ type: 'joinGroup', group: data.memberGroup, ackId: memberJoinAckId }) === false) {
            sendFailed = true;
          }
        }
        if (!sendFailed && state.activeSessionId) {
          queueSessionId = state.activeSessionId;
          joinAckId = state.ackSeq++;
          if (sendWsCommand({
            type: 'joinGroup',
            group: `session:${state.activeSessionId}`,
            ackId: joinAckId,
          }) === false) {
            sendFailed = true;
          }
        } else if (!sendFailed) {
          finishReady();
        }
        if (sendFailed) {
          finishReady();
          startFallbackPolling();
          try { ws.close(); } catch {}
          return;
        }
        startWsLivenessWatchdog();
        if (state.wsStableTimer) clearTimeout(state.wsStableTimer);
        if (joinAckId === null && memberJoinAckId === null) {
          state.wsStableTimer = setTimeout(() => {
            state.wsStableTimer = null;
            if (state.ws === ws && state.wsConnected && !sawQuotaDisconnect) {
              markRealtimeHealthy();
            }
          }, 2000);
        } else {
          // Never mark healthy blindly while joinGroup ACKs are still unconfirmed;
          // if the server fails to acknowledge joins within joinAckTimeoutMs, recycle the socket.
          state.wsStableTimer = setTimeout(() => {
            state.wsStableTimer = null;
            if (state.ws === ws && state.wsConnected && (joinAckId !== null || memberJoinAckId !== null)) {
              startFallbackPolling();
              finishReady();
              try { ws.close(); } catch {}
            }
          }, joinAckTimeoutMs);
        }
      });

      ws.addEventListener('message', (event) => {
        if (state.ws !== ws) return;
        state.wsLastActivityAt = Date.now();
        let frame;
        try { frame = JSON.parse(event.data); } catch { return; }
        if (state.wsProbeAckId !== null) {
          const isProbeAck = frame.type === 'ack' && frame.ackId === state.wsProbeAckId;
          state.wsProbeAckId = null;
          state.wsProbeDeadline = 0;
          if (isProbeAck && !isAckSuccess(frame)) {
            startFallbackPolling();
          }
          if (isProbeAck) return;
        }
        if (frame.type === 'system' && frame.event === 'disconnected') {
          const reason = String(frame.message || '').trim();
          if (/message count|quota|limit/i.test(reason)) {
            sawQuotaDisconnect = true;
            state.wsQuotaDegraded = true;
          }
          return;
        }
        if (frame.type === 'ack') {
          const matchedJoin = joinAckId !== null && frame.ackId === joinAckId;
          const matchedMember = memberJoinAckId !== null && frame.ackId === memberJoinAckId;
          if (!matchedJoin && !matchedMember) return;
          if (isAckSuccess(frame)) {
            if (matchedJoin) {
              joinAckId = null;
              refreshQueue(queueSessionId);
              finishReady();
            }
            if (matchedMember) {
              memberJoinAckId = null;
            }
            if (joinAckId === null && memberJoinAckId === null && !sawQuotaDisconnect && !sawJoinFailure) {
              if (state.wsStableTimer) {
                clearTimeout(state.wsStableTimer);
                state.wsStableTimer = null;
              }
              markRealtimeHealthy();
            }
          } else {
            sawJoinFailure = true;
            if (matchedJoin) {
              joinAckId = null;
              finishReady();
            }
            if (matchedMember) {
              memberJoinAckId = null;
            }
            if (state.wsStableTimer) {
              clearTimeout(state.wsStableTimer);
              state.wsStableTimer = null;
            }
            startFallbackPolling();
          }
          return;
        }
        if (frame.type !== 'message' || !frame.data) return;
        handleHubEvent(frame.data);
      });

      ws.addEventListener('error', () => {
        if (state.ws !== ws) return;
        startFallbackPolling();
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          try { ws.close(); } catch {}
        }
      });

      ws.addEventListener('close', () => {
        finishReady();
        if (state.wsStableTimer) {
          clearTimeout(state.wsStableTimer);
          state.wsStableTimer = null;
        }
        if (state.ws !== ws) return;
        clearWatchdog();
        state.ws = null;
        state.wsConnected = false;
        // Always keep HTTP fallback polling running while WS is down so replies never stay stuck in "排队"
        startFallbackPolling();
        const livedMs = wsOpenedAt > 0 ? Math.max(0, Date.now() - wsOpenedAt) : 0;
        let delayMs = 3000;
        if (sawQuotaDisconnect || state.wsQuotaDegraded) {
          state.wsQuotaDegraded = true;
          const quotaDelays = [60000, 120000, 300000];
          delayMs = quotaDelays[Math.min(state.wsBackoffStep, quotaDelays.length - 1)];
          state.wsBackoffStep += 1;
          els.transportPill.textContent = '轮询模式';
          els.transportPill.title = '实时推送达到每日配额，已自动降级为 HTTP 轮询，额度恢复后将自动升回实时连接';
        } else if (wsOpenedAt > 0 && livedMs < 10000) {
          state.wsFastCloseCount += 1;
          if (state.wsFastCloseCount >= 2) {
            const fastDelays = [15000, 30000, 60000];
            delayMs = fastDelays[Math.min(state.wsBackoffStep, fastDelays.length - 1)];
            state.wsBackoffStep += 1;
            els.transportPill.textContent = '轮询模式';
            els.transportPill.title = '实时连接连续闪断，已自动降级为 HTTP 轮询并在后台尝试恢复';
          } else {
            els.transportPill.textContent = '重连中…';
            els.transportPill.title = '正在重连实时推送，期间已启用 HTTP 轮询兜底';
          }
        } else {
          state.wsFastCloseCount = 0;
          state.wsBackoffStep = 0;
          els.transportPill.textContent = '重连中…';
          els.transportPill.title = '正在重连实时推送，期间已启用 HTTP 轮询兜底';
        }
        state.wsReconnectTimer = setTimeout(() => {
          state.wsReconnectTimer = null;
          if (state.member) connectRealtime({ preservePolling: true });
        }, delayMs);
      });

      await readyPromise;
      if (state.ws === ws && state.wsConnected) await syncSuperMasterAndSessionState({ force: true });
    } catch {
      els.transportPill.textContent = '轮询模式';
      els.transportPill.title = '实时推送暂不可用，当前使用 HTTP 轮询';
      startFallbackPolling();
    }
  }

  function activeSessionStorageKey() {
    const mid = state.member && state.member.memberId;
    return mid ? `web_agent_hub_active_session:${mid}` : '';
  }

  function saveActiveSessionId(sessionId) {
    const key = activeSessionStorageKey();
    if (!key) return;
    try {
      if (sessionId) localStorage.setItem(key, sessionId);
      else localStorage.removeItem(key);
    } catch {}
  }

  function loadSavedActiveSessionId() {
    const key = activeSessionStorageKey();
    if (!key) return '';
    try {
      return localStorage.getItem(key) || '';
    } catch {
      return '';
    }
  }

  function draftStorageKey(sessionId) {
    const mid = (state.member && state.member.memberId) || 'guest';
    return `web_agent_hub_draft:${mid}:${sessionId || 'new'}`;
  }

  function readDraft(sessionId) {
    try {
      return localStorage.getItem(draftStorageKey(sessionId)) || '';
    } catch {
      return '';
    }
  }

  function saveDraft(sessionId, text) {
    try {
      const key = draftStorageKey(sessionId);
      if (text && text.trim()) localStorage.setItem(key, text);
      else localStorage.removeItem(key);
    } catch {}
  }

  function restoreDraft(sessionId, { replace = false } = {}) {
    if (!els.promptInput) return;
    const saved = readDraft(sessionId);
    if (replace) {
      els.promptInput.value = saved;
      autoResizePrompt();
      syncComposerActionButtons();
    } else if (saved && !els.promptInput.value) {
      els.promptInput.value = saved;
      autoResizePrompt();
      syncComposerActionButtons();
    }
  }

  function normalizeAssistantTextForMatch(text) {
    return String(text || '')
      .replace(/\r\n?/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function isSameMessage(a, b) {
    if (!a || !b) return false;
    if (a.superMasterRun || b.superMasterRun) {
      if (a.sessionId && b.sessionId && a.sessionId !== b.sessionId) return false;
      return Boolean(a.superMasterRun?.runId && a.superMasterRun.runId === b.superMasterRun?.runId);
    }
    if (a.messageId && b.messageId && a.messageId === b.messageId) return true;
    if (a.turnId && b.turnId && a.turnId === b.turnId && a.role === b.role) return true;
    if (a.role === b.role) {
      if ((a.content || '') === (b.content || '')) return true;
      if (a.role === 'user') {
        const normA = normalizeUserTextForMatch(a.content || '');
        const normB = normalizeUserTextForMatch(b.content || '');
        if (normA && normA === normB) return true;
      } else if (a.role === 'assistant') {
        const normA = normalizeAssistantTextForMatch(a.content || '');
        const normB = normalizeAssistantTextForMatch(b.content || '');
        if (normA && normA === normB) return true;
      }
    }
    return false;
  }

  // Detect overlap between a combined Hub assistant message and split host history
  // assistant messages within the same turn (walking backward until the last user message).
  function findTailAssistantOverlap(messages, candidate, { windowSize = 24 } = {}) {
    if (!Array.isArray(messages) || messages.length === 0 || !candidate || candidate.role !== 'assistant') {
      return { covered: false, replaceIndex: -1 };
    }
    const normCand = normalizeAssistantTextForMatch(candidate.content || '');
    if (!normCand) return { covered: false, replaceIndex: -1 };
    const tailEntries = [];
    for (let i = messages.length - 1; i >= 0 && tailEntries.length < windowSize; i -= 1) {
      const m = messages[i];
      if (!m) continue;
      if (m.role === 'user') break;
      if (m.role !== 'assistant') continue;
      if (candidate.senderId && m.senderId && candidate.senderId !== m.senderId) continue;
      tailEntries.unshift({ index: i, msg: m, norm: normalizeAssistantTextForMatch(m.content || '') });
    }
    if (tailEntries.length === 0) return { covered: false, replaceIndex: -1 };

    // Case 1: Candidate matches or is already contained inside an existing tail assistant bubble
    for (let i = tailEntries.length - 1; i >= 0; i -= 1) {
      const entry = tailEntries[i];
      if (!entry.norm) continue;
      if (entry.norm === normCand) return { covered: true, replaceIndex: -1 };
      if (normCand.length >= 16 && entry.norm.includes(normCand)) {
        return { covered: true, replaceIndex: -1 };
      }
    }

    // Case 2: Combined Hub message already covered by multiple split tail assistant bubbles
    if (tailEntries.length >= 2) {
      const joined = normalizeAssistantTextForMatch(tailEntries.map((e) => e.norm).filter(Boolean).join('\n\n'));
      if (joined === normCand) return { covered: true, replaceIndex: -1 };
      const allPartsContained = tailEntries.every((e) => !e.norm || normCand.includes(e.norm));
      if (allPartsContained && normCand.length <= joined.length + 120) {
        return { covered: true, replaceIndex: -1 };
      }
    }

    // Case 3: Candidate is a strictly fuller superset of the single trailing assistant bubble
    if (tailEntries.length === 1 && tailEntries[0].norm.length >= 16 && normCand.includes(tailEntries[0].norm)) {
      return { covered: true, replaceIndex: tailEntries[0].index };
    }

    return { covered: false, replaceIndex: -1 };
  }

  function preferSuperMasterRun(previous, incoming) {
    if (!previous) return incoming;
    const running = (run) => ['pending', 'running'].includes(run.status)
      || run.results?.some((result) => result.status === 'pending');
    if (!running(previous) && running(incoming)) return previous;
    const version = (run) => Math.max(0, ...[run.completedAt, run.updatedAt,
      ...(run.results || []).map((result) => result.checkedAt),
      ...(run.unavailableSources || []).map((result) => result.checkedAt)].map((date) => Date.parse(date) || 0));
    const previousVersion = version(previous);
    const incomingVersion = version(incoming);
    if (previousVersion && incomingVersion && incomingVersion !== previousVersion) {
      return incomingVersion > previousVersion ? incoming : previous;
    }
    const progress = (run) => [
      Number(!running(run)), run.okCount ?? run.results?.filter((result) => result.status === 'ok').length ?? 0,
      -(run.results?.filter((result) => result.status === 'pending').length || 0),
      Number(run.status === 'completed'), version(run),
    ];
    const before = progress(previous);
    const after = progress(incoming);
    const difference = after.findIndex((value, index) => value !== before[index]);
    return difference >= 0 && after[difference] > before[difference] ? incoming : previous;
  }

  function mergeSuperMasterRunMessage(previous, incoming) {
    const turnId = previous.turnId || incoming.turnId;
    const merged = {
      ...previous, ...incoming,
      ...(turnId ? { turnId } : {}),
      superMasterRun: preferSuperMasterRun(previous.superMasterRun, incoming.superMasterRun),
    };
    if (incoming._provisionalCollab && previous.messageId && !previous._provisionalCollab) {
      merged.messageId = previous.messageId;
      merged.createdAt = previous.createdAt;
    }
    if ((previous.messageId && !previous._provisionalCollab) || (incoming.messageId && !incoming._provisionalCollab)) {
      delete merged._provisionalCollab;
      delete merged._unplacedCollab;
    }
    return merged;
  }

  function mergeAttachmentFields(target, source) {
    if (!target || typeof target !== 'object') return target;
    if (!source || typeof source !== 'object') return target;
    let next = null;
    const ensureNext = () => {
      if (!next) next = { ...target };
      return next;
    };
    const tAtt = Array.isArray(target.attachments) ? target.attachments : [];
    const sAtt = Array.isArray(source.attachments) ? source.attachments : [];
    if (tAtt.length === 0 && sAtt.length > 0) {
      ensureNext().attachments = sAtt;
    }
    for (const key of ['superMasterVerificationMeta', 'dispatchMeta', 'superMasterRun']) {
      if (!target[key] && source[key] && typeof source[key] === 'object') {
        ensureNext()[key] = source[key];
      }
    }
    if (
      target.superMasterVerificationMeta && source.superMasterVerificationMeta
      && typeof target.superMasterVerificationMeta === 'object'
      && typeof source.superMasterVerificationMeta === 'object'
    ) {
      const tMeta = target.superMasterVerificationMeta;
      const sMeta = source.superMasterVerificationMeta;
      if ((!tMeta.deliverySummary && sMeta.deliverySummary) || (!tMeta.targetHostName && sMeta.targetHostName) || (!tMeta.roomTitle && sMeta.roomTitle)) {
        ensureNext().superMasterVerificationMeta = {
          ...sMeta,
          ...tMeta,
          ...(tMeta.deliverySummary ? {} : (sMeta.deliverySummary ? { deliverySummary: sMeta.deliverySummary } : {})),
          ...(tMeta.targetHostName ? {} : (sMeta.targetHostName ? { targetHostName: sMeta.targetHostName } : {})),
          ...(tMeta.roomTitle ? {} : (sMeta.roomTitle ? { roomTitle: sMeta.roomTitle } : {})),
        };
      }
    }
    if (!target.senderName && source.senderName) {
      ensureNext().senderName = source.senderName;
    }
    if (!target.senderType && source.senderType) {
      ensureNext().senderType = source.senderType;
    }
    if (!target.replyToMessageId && source.replyToMessageId) {
      ensureNext().replyToMessageId = source.replyToMessageId;
    }
    if (!target.replyToMeta && source.replyToMeta && typeof source.replyToMeta === 'object') {
      ensureNext().replyToMeta = source.replyToMeta;
    }
    if (target.role !== 'system' && source.role === 'system') {
      ensureNext().role = 'system';
    }
    if (!target.messageId && source.messageId) {
      ensureNext().messageId = source.messageId;
    }
    if (!target.status && source.status) {
      ensureNext().status = source.status;
    }
    if (!target.failurePhase && source.failurePhase) {
      ensureNext().failurePhase = source.failurePhase;
    }
    if (typeof target.zeroSideEffect !== 'boolean' && typeof source.zeroSideEffect === 'boolean') {
      ensureNext().zeroSideEffect = source.zeroSideEffect;
    }
    if ((!target.recoveryMeta || !target.recoveryMeta.resolvedAction && source.recoveryMeta?.resolvedAction)
      && source.recoveryMeta && typeof source.recoveryMeta === 'object') {
      ensureNext().recoveryMeta = source.recoveryMeta;
    }
    return next || target;
  }

  function getMessageTimestampMs(msg) {
    if (!msg) return 0;
    const raw = msg.createdAt || msg.timestamp || '';
    const parsed = raw ? Date.parse(raw) : NaN;
    return Number.isFinite(parsed) ? parsed : 0;
  }

  function mergeMessages(existing, incoming, { preferExistingWhenShorter = false } = {}) {
    const prev = Array.isArray(existing) ? existing : [];
    const next = Array.isArray(incoming) ? incoming : [];

    // If a synced workspace session already has full history loaded and the hub
    // table only holds a shorter subset while waiting for `session.history`,
    // keep the existing history and append only newer hub messages instead of wiping
    // or re-appending older unmatched messages at the bottom.
    if (preferExistingWhenShorter && prev.length > next.length) {
      const merged = prev.slice();
      const latestPrevTs = merged.reduce((max, item) => Math.max(max, getMessageTimestampMs(item)), 0);
      for (const m of next) {
        const idx = merged.findIndex((p) => isSameMessage(p, m));
        if (idx >= 0) {
          if (merged[idx]._optimistic) merged[idx] = m;
          else merged[idx] = mergeAttachmentFields(merged[idx], m);
        } else {
          const msgTs = getMessageTimestampMs(m);
          if (!latestPrevTs || !msgTs || msgTs >= latestPrevTs - 5000) {
            const overlap = findTailAssistantOverlap(merged, m);
            if (overlap.covered) {
              if (overlap.replaceIndex >= 0) {
                merged[overlap.replaceIndex] = mergeAttachmentFields(m, merged[overlap.replaceIndex]);
              }
            } else {
              merged.push(m);
            }
          }
        }
      }
      return merged;
    }

    const merged = next.map((n) => {
      const matchPrev = prev.find((p) => isSameMessage(p, n));
      return matchPrev ? mergeAttachmentFields(n, matchPrev) : n;
    });
    // Preserve only genuinely recent (< 2 min) in-flight optimistic or local user messages not yet in `next`
    const now = Date.now();
    for (const m of prev) {
      const isOptimistic = Boolean(m._optimistic);
      const isRecentLocal = Boolean(m._localSent) && (now - (m._localSentAt || 0) < 120000);
      if (!isOptimistic && !isRecentLocal) continue;
      const exists = merged.some((n) => isSameMessage(n, m));
      if (!exists) {
        merged.push(m);
      }
    }
    return merged;
  }

  function isRoomSessionBusyOnServer(sess) {
    if (!sess || sess.kind !== 'room') return false;
    return Boolean(
      sess.busy
      || Number(sess.activeTurnCount || 0) > 0
      || sess.chainPhase === 'lead_summary'
      || (sess.activeBatch && Number(sess.activeBatch.pending || 0) > 0),
    );
  }

  function startFallbackPolling() {
    if (state.fallbackPollTimer) return;
    let pollTick = 0;
    state.fallbackPollTimer = setInterval(() => {
      pollTick += 1;
      if (document.visibilityState !== 'visible' || !state.activeSessionId) return;
      const activeSess = getActiveSession();
      const awaitingReply = Boolean(state.streamingTurnId)
        || countLiveRoomStreams(state.activeSessionId) > 0
        || isRoomSessionBusyOnServer(activeSess)
        || Date.now() < state.pendingReplyPollUntil;
      // In polling mode (!wsConnected), still refresh the active session every 5s even when idle
      // so messages persisted slightly late or from other devices never stay blank.
      if (awaitingReply || (!state.wsConnected && pollTick % 2 === 0)) {
        loadMessages(state.activeSessionId, { isPoll: true }).catch(() => {});
      }
    }, 2500);
  }

  function applyActiveStreamSnapshot(sessionId) {
    const snap = sessionId ? state.sessionStreams.get(sessionId) : null;
    if (snap && snap.turnId) {
      state.streamingTurnId = snap.turnId;
      state.streamingText = snap.text || '';
      state.streamingTool = snap.tool || '';
      state.streamingTools = Array.isArray(snap.tools) ? snap.tools.slice() : [];
      state.streamingToolTotalCount = traceCount({ ...snap, tools: state.streamingTools });
    } else {
      state.streamingTurnId = null;
      state.streamingText = '';
      state.streamingTool = '';
      state.streamingTools = [];
      state.streamingToolTotalCount = 0;
    }
  }

  let liveTurnTimerInterval = null;

  function formatTurnDuration(ms, { live = false } = {}) {
    const safeMs = Math.max(0, Number(ms) || 0);
    const totalSec = Math.floor(safeMs / 1000);
    const hrs = Math.floor(totalSec / 3600);
    const mins = Math.floor((totalSec % 3600) / 60);
    const secs = totalSec % 60;
    const pad2 = (n) => String(n).padStart(2, '0');
    if (live) {
      if (hrs > 0) return `${hrs}:${pad2(mins)}:${pad2(secs)}`;
      return `${mins}:${pad2(secs)}`;
    }
    if (safeMs < 1000) return '<1s';
    if (hrs > 0) return `${hrs}h ${pad2(mins)}m`;
    if (mins > 0) return `${mins}m ${pad2(secs)}s`;
    return `${secs}s`;
  }

  function createLiveTurnTimerEl(startedAtMs) {
    const start = Number(startedAtMs) > 0 ? Number(startedAtMs) : Date.now();
    const el = document.createElement('span');
    el.className = 'turn-elapsed is-live';
    el.dataset.turnStartedAt = String(start);
    el.textContent = formatTurnDuration(Date.now() - start, { live: true });
    el.title = '当前回合已运行时间';
    return el;
  }

  function refreshLiveTurnTimers() {
    const nodes = els.messages ? els.messages.querySelectorAll('[data-turn-started-at]') : [];
    const statuses = els.messages ? els.messages.querySelectorAll('[data-live-wait-clock]') : [];
    if (nodes.length === 0 && statuses.length === 0) {
      if (liveTurnTimerInterval) {
        clearInterval(liveTurnTimerInterval);
        liveTurnTimerInterval = null;
      }
      return;
    }
    const now = Date.now();
    for (const status of statuses) updateLiveTurnStatus(status, now);
    for (const node of nodes) {
      const start = Number(node.dataset.turnStartedAt || 0);
      if (start > 0) {
        node.textContent = formatTurnDuration(now - start, { live: true });
      }
    }
  }

  function ensureLiveTurnTimerTicker() {
    refreshLiveTurnTimers();
    const hasLive = Boolean(els.messages && els.messages.querySelector('[data-turn-started-at], [data-live-wait-clock]'));
    if (hasLive && !liveTurnTimerInterval) {
      liveTurnTimerInterval = setInterval(refreshLiveTurnTimers, 1000);
    }
  }

  function resolveMessageDurationMs(msg, prompt) {
    if (!isTurnTerminalMessage(msg)) return null;
    const direct = msg.durationMs;
    if (Number.isFinite(direct) && direct >= 0 && direct <= 86400000) {
      return direct;
    }
    if (prompt) {
      const startMs = getMessageTimestampMs(prompt);
      const endMs = getMessageTimestampMs(msg);
      if (startMs > 0 && endMs >= startMs) {
        const diff = endMs - startMs;
        if (diff <= 6 * 3600 * 1000) return diff;
      }
    }
    return null;
  }

  function upsertSessionStream(sessionId, updater, expectedTurnId = '') {
    if (!sessionId) return null;
    const maxTextChars = 256 * 1024;
    const maxTrackedStreams = 30;
    const truncationPrefix = '…[早期流式输出已折叠，完整内容将在本轮结束后显示]\n';
    const prev = state.sessionStreams.get(sessionId) || { turnId: null, text: '', tool: '', tools: [], startedAt: 0 };
    let source = expectedTurnId && prev.turnId !== expectedTurnId
      ? { turnId: null, text: '', tool: '', tools: [], totalCount: 0, startedAt: 0 } : prev;
    if (expectedTurnId && !source.turnId) {
      const saved = restoreExecutionTraceSnapshot(sessionId, expectedTurnId);
      if (saved) source = { ...source, ...saved };
    }
    const next = updater({ ...source, tools: Array.isArray(source.tools) ? source.tools.slice() : [] });
    if (next && next.turnId) {
      if (typeof next.text === 'string' && next.text.length > maxTextChars) {
        const keepLen = Math.max(0, maxTextChars - truncationPrefix.length);
        next.text = truncationPrefix + next.text.slice(next.text.length - keepLen);
      }
      next.tools = Array.isArray(next.tools) ? next.tools.map(normalizeExecutionStep) : [];
      next.totalCount = traceCount({ ...next, tools: next.tools || [] });
      const sameTurn = prev.turnId === next.turnId;
      if (!sameTurn && next.startedAt === prev.startedAt) {
        next.startedAt = 0;
      }
      const prevStart = Number(prev.startedAt);
      const nextStart = Number(next.startedAt);
      next.startedAt = (Number.isSafeInteger(next.traceStartedAt) && next.traceStartedAt > 0 && next.traceStartedAt)
        || (sameTurn && !(prev.awaiting && !next.awaiting) && Number.isFinite(prevStart) && prevStart > 0 && prevStart)
        || (Number.isFinite(nextStart) && nextStart > 0 && nextStart) || Date.now();
      if (computeMessagesRenderSignature([prev]) === computeMessagesRenderSignature([next])) {
        if (sessionId === state.activeSessionId) applyActiveStreamSnapshot(sessionId);
        return prev;
      }
      state.sessionStreams.delete(sessionId);
      state.sessionStreams.set(sessionId, next);
      if (state.sessionStreams.size > maxTrackedStreams) {
        for (const staleKey of state.sessionStreams.keys()) {
          if (state.sessionStreams.size <= maxTrackedStreams) break;
          if (staleKey === sessionId || staleKey === state.activeSessionId) continue;
          state.sessionStreams.delete(staleKey);
        }
      }
      if (JSON.stringify([prev.turnId, prev.tools, prev.totalCount, prev.traceRevision, prev.traceStartedAt, prev.steeredTurnIds])
        !== JSON.stringify([next.turnId, next.tools, next.totalCount, next.traceRevision, next.traceStartedAt, next.steeredTurnIds])) {
        persistExecutionTraceSnapshot(sessionId, next);
      }
    } else {
      state.sessionStreams.delete(sessionId);
      persistExecutionTraceSnapshot(sessionId, null);
    }
    if (sessionId === state.activeSessionId) {
      applyActiveStreamSnapshot(sessionId);
    }
    return next;
  }

  const SESSION_READ_STORAGE_KEY = 'hub_session_read_v1';
  const SESSION_STATUS_PRIORITY = { attention: 3, active: 2, unread: 1, idle: 0 };

  function loadSessionReadMap() {
    try {
      const raw = localStorage.getItem(SESSION_READ_STORAGE_KEY);
      if (!raw) return { map: {}, seeded: false };
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { map: parsed, seeded: true };
      }
    } catch {}
    return { map: {}, seeded: false };
  }

  function persistSessionReadMap() {
    try {
      const entries = Object.entries(state.sessionReadAt || {});
      if (entries.length > 400) {
        entries.sort((a, b) => Number(b[1] || 0) - Number(a[1] || 0));
        state.sessionReadAt = Object.fromEntries(entries.slice(0, 300));
      }
      localStorage.setItem(SESSION_READ_STORAGE_KEY, JSON.stringify(state.sessionReadAt));
    } catch {}
  }

  (() => {
    const loaded = loadSessionReadMap();
    state.sessionReadAt = loaded.map;
    state.sessionReadBaselineSeeded = loaded.seeded;
    state.sessionReadSeededSources = new Set(loaded.seeded ? ['sessions', 'hosts'] : []);
  })();

  function collectSessionKeys(sessionId, dshSessionId = '') {
    const keys = [];
    if (sessionId) keys.push(String(sessionId));
    if (dshSessionId) keys.push(`dsh:${String(dshSessionId)}`);
    return keys;
  }

  function getSessionReadMs(sessionId, dshSessionId = '') {
    let best = 0;
    for (const k of collectSessionKeys(sessionId, dshSessionId)) {
      const ts = Number(state.sessionReadAt[k] || 0);
      if (Number.isFinite(ts) && ts > best) best = ts;
    }
    return best;
  }

  function markSessionRead(sessionId, { dshSessionId = '', updatedAt = '', clearErrorAttention = true } = {}) {
    const keys = collectSessionKeys(sessionId, dshSessionId);
    if (keys.length === 0) return;
    const updMs = updatedAt ? Date.parse(updatedAt) : NaN;
    const ts = Math.max(Date.now(), Number.isFinite(updMs) ? updMs : 0);
    for (const k of keys) {
      state.sessionReadAt[k] = Math.max(Number(state.sessionReadAt[k] || 0), ts);
      state.sessionUnread.delete(k);
    }
    if (clearErrorAttention && sessionId) {
      const att = state.sessionAttention.get(sessionId);
      if (att && att.kind === 'error') {
        state.sessionAttention.delete(sessionId);
      }
    }
    persistSessionReadMap();
  }

  function seedSessionReadBaseline(items = [], source = 'sessions') {
    if (state.sessionReadBaselineSeeded) return;
    if (state.sessionReadSeededSources && state.sessionReadSeededSources.has(source)) return;
    const now = Date.now();
    for (const item of Array.isArray(items) ? items : []) {
      if (!item) continue;
      const updMs = item.updatedAt ? Date.parse(item.updatedAt) : NaN;
      const ts = Number.isFinite(updMs) ? updMs : now;
      for (const k of collectSessionKeys(item.sessionId, item.dshSessionId)) {
        if (!state.sessionReadAt[k]) state.sessionReadAt[k] = ts;
      }
    }
    if (state.sessionReadSeededSources) {
      state.sessionReadSeededSources.add(source);
      if (state.sessionReadSeededSources.has('sessions') && state.sessionReadSeededSources.has('hosts')) {
        state.sessionReadBaselineSeeded = true;
      }
    }
    persistSessionReadMap();
  }

  function markSessionUnread(sessionId, { dshSessionId = '' } = {}) {
    if (!sessionId && !dshSessionId) return;
    if (sessionId && sessionId === state.activeSessionId) return;
    for (const k of collectSessionKeys(sessionId, dshSessionId)) {
      state.sessionUnread.add(k);
    }
  }

  function resolveUnifiedSessionStatus({
    sessionId = '',
    dshSessionId = '',
    updatedAt = '',
    isActive = false,
    isBusy = false,
    busyCount = 0,
    leadOffline = false,
    leadOfflineLabel = '',
  } = {}) {
    // 1. Attention (highest priority): pending approval / question / background error / lead offline
    const hasActiveApproval = Boolean(isActive && state.pendingApproval);
    const hasActiveQuestion = Boolean(isActive && state.pendingQuestion);
    const bgAtt = sessionId ? state.sessionAttention.get(sessionId) : null;
    if (hasActiveApproval) {
      return { state: 'attention', label: nav('approval') };
    }
    if (hasActiveQuestion) {
      return { state: 'attention', label: nav('question') };
    }
    if (bgAtt) {
      return { state: 'attention', label: nav(['approval', 'question', 'error'].includes(bgAtt.kind) ? bgAtt.kind : 'attention') };
    }
    if (leadOffline) {
      return { state: 'attention', label: leadOfflineLabel || nav('leadOffline') };
    }

    // 2. Active (running / streaming)
    const liveStream = Boolean(sessionId && state.sessionStreams.has(sessionId));
    const effectiveBusyCount = Number(busyCount || 0);
    if (liveStream || isBusy || effectiveBusyCount > 0) {
      return {
        state: 'active',
        label: effectiveBusyCount > 1 ? `${nav('running')} (${effectiveBusyCount})` : nav('running'),
        count: effectiveBusyCount > 1 ? effectiveBusyCount : 0,
      };
    }

    // 3. Unread (new message / updated since last viewed, only for non-active sessions)
    if (!isActive) {
      const keys = collectSessionKeys(sessionId, dshSessionId);
      const flaggedUnread = keys.some((k) => state.sessionUnread.has(k));
      const updMs = updatedAt ? Date.parse(updatedAt) : NaN;
      const readMs = getSessionReadMs(sessionId, dshSessionId);
      const hasNewerTimestamp = Number.isFinite(updMs) && state.sessionReadBaselineSeeded && (updMs > readMs + 1500);
      if (flaggedUnread || hasNewerTimestamp) {
        return { state: 'unread', label: nav('unread') };
      }
    }

    // 4. Idle
    return { state: 'idle', label: nav('idle') };
  }

  function ensureRoomStream(targetSid, roomSession, turnId, hostId, participantId = '') {
    const pid = participantId || hostId || '';
    const key = turnId || `room_${pid || 'agent'}`;
    let entry = state.roomStreams.get(key);
    if (!entry) {
      const meta = pid ? resolveRoomParticipantMeta(roomSession, pid) : null;
      const info = getHostInfo(hostId || (meta && meta.hostId) || '');
      entry = {
        sessionId: targetSid, participantId: pid, hostId: hostId || (meta && meta.hostId) || '',
        replyToTurnId: roomSession?.turnRoots?.[turnId] || '',
        displayName: (meta && meta.displayName) || (info && info.displayName) || pid || 'Agent',
        adapterType: (meta && meta.adapterType) || (info && info.adapterType) || 'dsh',
        sameHostShared: Boolean(meta && meta.sameHostShared),
        queued: false, text: '', tools: [], tool: '正在思考…', startedAt: Date.now(),
      };
      state.roomStreams.set(key, entry);
    }
    return entry;
  }

  function observeLiveTurn(stream, env) {
    const p = env.payload || {};
    const startedAt = Number(p.traceStartedAt || (env.type === 'turn.state' ? p.startedAt : 0));
    const eventAt = executionStepAt(env.ts);
    const progressAt = env.type === 'turn.delta' || env.type === 'turn.tool'
      ? eventAt : Array.isArray(p.tools) && p.tools.reduce((latest, step) => Math.max(latest, executionStepAt(step.at) || 0), 0);
    return {
      ...(stream.awaiting ? { awaiting: false, startedAt: Date.now() } : {}),
      ...(stream.queued ? { queued: false } : {}),
      ...(stream.unsynced ? { unsynced: false } : {}),
      ...(eventAt !== null ? { eventAt: Math.max(stream.eventAt || 0, eventAt) } : {}),
      ...(progressAt > 0 ? { lastProgressAt: Math.max(stream.lastProgressAt || 0, progressAt) } : {}),
      ...(Number.isSafeInteger(startedAt) && startedAt > 0 && !stream.traceStartedAt
        ? { traceStartedAt: startedAt, startedAt } : {}),
    };
  }

  function handleRoomStreamText(env, targetSid, roomSession, isActive) {
    if (isRoomSession(roomSession)) {
      const p = env.payload || {};
      const turnId = p.turnId || env.turnId;
      const key = turnId || `room_${p.participantId || env.hostId || 'agent'}`;
      const existed = state.roomStreams.has(key);
      const rs = ensureRoomStream(targetSid, roomSession, turnId, env.hostId, p.participantId);
      const wasUnsynced = rs.unsynced;
      const eventAt = executionStepAt(env.ts);
      if (wasUnsynced && eventAt !== null && eventAt < rs.eventAt) return true;
      rs.queued = false;
      if (p.replyToTurnId) rs.replyToTurnId = p.replyToTurnId;
      Object.assign(rs, observeLiveTurn(rs, env), mergeStreamText(rs, p, env.type === 'turn.state'), { observedAt: Date.now() });
      if (env.type === 'turn.state') {
        rs.tool = p.tool || rs.tool;
        Object.assign(rs, restoreExecutionTrace({ ...rs, tools: rs.tools || [] }, p));
      }
      if (isActive) {
        setSessionSyncing(false);
        if (!existed || wasUnsynced) renderStreamingControls();
        scheduleLiveStreamRender({ isRoom: true, turnId: key });
      }
      if (!existed || wasUnsynced) renderSessions();
      return true;
    }
    return false;
  }

  function hostActivityLabel(host, translate) {
    if (!host.online) return translate ? translate('offline') : '离线';
    const active = Math.max(0, Math.floor(Number(host.activeTurnsCount) || 0));
    if (!active) return translate ? translate('online') : '在线';
    return translate ? translate('runningCount', active) : `运行 ${active}`;
  }

  function pickHighestSessionStatus(statusList = []) {
    let best = { state: 'idle', label: nav('idle'), count: 0 };
    for (const st of statusList) {
      if (!st) continue;
      if ((SESSION_STATUS_PRIORITY[st.state] || 0) > (SESSION_STATUS_PRIORITY[best.state] || 0)) {
        best = st;
      }
    }
    return best;
  }

  function createSessionStatusIndicator(status, { compact = false } = {}) {
    const st = status || { state: 'idle', label: nav('idle') };
    const pill = document.createElement('span');
    pill.className = `session-status-badge state-${st.state}${compact ? ' compact' : ''}`;
    pill.title = st.label || '';
    pill.setAttribute('aria-label', st.label || '');
    const dot = document.createElement('span');
    dot.className = `session-status-dot state-${st.state}`;
    dot.setAttribute('aria-hidden', 'true');
    pill.appendChild(dot);
    if (!compact && st.state === 'active' && st.count > 1) {
      const countEl = document.createElement('span');
      countEl.className = 'session-status-count';
      countEl.textContent = String(st.count);
      pill.appendChild(countEl);
    }
    return pill;
  }

  function retireTraceTurn(sessionId, turnId) {
    if (!sessionId || !turnId) return;
    state.retiredTraceTurns.add(JSON.stringify([sessionId, turnId]));
    if (state.retiredTraceTurns.size > EXECUTION_TRACE_LIMIT) {
      state.retiredTraceTurns.delete(state.retiredTraceTurns.values().next().value);
    }
  }

  function rememberCompletedTrace(sessionId, turnId, stream, terminal) {
    if (!turnId) return;
    const key = JSON.stringify([sessionId, turnId]);
    const previous = state.completedExecutionTraces.get(key);
    const source = { tools: [], ...(stream || previous) };
    const trace = terminal ? restoreExecutionTrace(source, terminal) : source;
    if (trace.tools.length <= (trace.traceRevision === undefined ? 1 : 0) && !trace.totalCount) return;
    state.completedExecutionTraces.set(key, {
      sessionId, turnId,
      tools: trace.tools.map((step) => step?.status === 'running' ? { ...step, status: 'unknown' } : step),
      totalCount: traceCount(trace),
      traceRevision: trace.traceRevision,
      traceIncomplete: trace.traceIncomplete || !(terminal || (previous && !previous.traceIncomplete)),
      steeredTurnIds: (source.steeredTurnIds || []).slice(),
      replyToTurnId: source.replyToTurnId,
    });
    if (state.completedExecutionTraces.size > EXECUTION_TRACE_LIMIT) {
      state.completedExecutionTraces.delete(state.completedExecutionTraces.keys().next().value);
    }
  }

  function isDesktopMirrorTurn(session, turnId) {
    if (!session || isRoomSession(session)) return false;
    if (session.dshSessionId) return turnId === `app_${session.dshSessionId}`;
    // The DSH bridge can bind a web-created session before the session has a desktop ID.
    return /^app_hub-[a-f0-9]{32}$/.test(turnId || '');
  }

  function clearSessionStream(sessionId, { preserveTrace = false, expectedTurnId = '', terminal = null } = {}) {
    if (!sessionId) return;
    const stream = state.sessionStreams.get(sessionId);
    const turnId = expectedTurnId || stream?.turnId;
    if (!isDesktopMirrorTurn(state.sessions?.find((session) => session.sessionId === sessionId), turnId)) {
      retireTraceTurn(sessionId, turnId);
      if (preserveTrace) rememberCompletedTrace(sessionId, turnId, stream?.turnId === turnId ? stream : null, terminal);
    }
    if (expectedTurnId && stream && stream.turnId !== expectedTurnId) return;
    state.sessionStreams.delete(sessionId);
    persistExecutionTraceSnapshot(sessionId, null);
    if (sessionId === state.activeSessionId) {
      applyActiveStreamSnapshot(sessionId);
    }
  }

  function handleHubEvent(env) {
    if (!env || typeof env !== 'object') return;
    if (env.type === 'game.changed') {
      if (!embedMode) queueGameViewRefresh(env.payload);
      return;
    }
    if (embedMode && env.sessionId && !state.sessions.some((session) => session.sessionId === env.sessionId)) return;
    if (env.type === 'github.auth_status') {
      getGithubAuth().handleEvent(env);
      return;
    }
    if (env.type === 'session.queue.updated') {
      serverQueue.accept(env.payload, env.sessionId);
      return;
    }
    const targetSid = env.sessionId || state.activeSessionId;
    const isActive = !env.sessionId || env.sessionId === state.activeSessionId;
    const roomSession = state.sessions.find((s) => s.sessionId === targetSid);
    const directHistory = !isRoomSession(roomSession) && !roomSession?.isSuperMaster;
    const incomingTurn = env.turnId || env.payload?.turnId;
    if (['turn.delta', 'turn.tool', 'turn.approval_request', 'turn.question_request'].includes(env.type)
      || (env.type === 'turn.state' && env.payload?.active)) {
      if (incomingTurn && (state.retiredTraceTurns.has(JSON.stringify([targetSid, incomingTurn]))
        || (isActive && state.messages.some((msg) => msg.turnId === incomingTurn && isTurnTerminalMessage(msg))))) return;
      const current = !isRoomSession(roomSession) && state.sessionStreams.get(targetSid);
      if (current && incomingTurn && current.turnId !== incomingTurn) {
        if (isActive) {
          const currentPrompt = state.messages.findIndex((msg) => msg.role === 'user' && msg.turnId === current.turnId);
          const incomingPrompt = state.messages.findIndex((msg) => msg.role === 'user' && msg.turnId === incomingTurn);
          if (incomingPrompt >= 0 && incomingPrompt < currentPrompt) return;
        }
        const incomingAt = executionStepAt(env.payload?.traceStartedAt)
          ?? (env.type === 'turn.state' ? executionStepAt(env.payload?.startedAt) : null)
          ?? executionStepAt(env.ts);
        const currentAt = current.traceStartedAt || current.eventAt;
        if (incomingAt !== null && currentAt && incomingAt < currentAt) return;
      }
    }
    const superMaster = state.sessions.find((session) => session.sessionId === targetSid && session.isSuperMaster);
    if (superMaster && (String(env.type || '').startsWith('turn.') || env.type === 'session.history')
      && (superMaster.archivedAt || (env.hostId && env.hostId !== superMaster.hostId)
        || (/^sm_epoch_\d+$/.test(env.payload?.participantId || '')
          && Number(env.payload.participantId.slice(9)) !== Number(superMaster.runnerEpoch || 1))
        || superMaster.superMasterRetiredTurns?.some((turn) => turn.turnId === env.turnId
          && turn.hostId === (env.hostId || superMaster.hostId)))) return;
    const checkpointRecovery = env.type === 'turn.error' && superMaster && !isRoomSession(superMaster)
      && !superMaster.hidden && !superMaster.workOrderId
      && (!superMaster.sessionRole || superMaster.sessionRole === 'super_master')
      && env.payload?.failurePhase === 'native_context' && env.payload.zeroSideEffect === true;

    if (env.type === 'room.work_order') {
      const p = env.payload || {};
      if (p.workOrder && p.workOrder.workOrderId) {
        const changed = upsertRoomWorkOrder(targetSid, p.workOrder);
        upsertSuperMasterWorkOrder(targetSid, p.workOrder);
        scheduleSuperMasterLedgerRefresh();
        if (changed && isActive) {
          syncRoomSubviewUI();
          refreshRenderedWorkOrderCards();
        }
      }
      return;
    }

    if ((env.type === 'turn.delta' || (env.type === 'turn.state' && env.payload?.active))
      && handleRoomStreamText(env, targetSid, roomSession, isActive)) return;
    if (env.type === 'turn.tool') {
      const p = env.payload || {};
      if (isRoomSession(roomSession)) {
        const key = env.turnId || `room_${p.participantId || env.hostId || 'agent'}`;
        const existed = state.roomStreams.has(key);
        const rs = ensureRoomStream(targetSid, roomSession, env.turnId, env.hostId, p.participantId);
        const wasUnsynced = rs.unsynced;
        const eventAt = executionStepAt(env.ts);
        if (wasUnsynced && eventAt !== null && eventAt < rs.eventAt) return;
        if (p.queued && existed && !rs.queued && !rs.awaiting && rs.observedAt) return;
        if (p.replyToTurnId) rs.replyToTurnId = p.replyToTurnId;
        rs.tool = String(p.label || '正在处理…');
        if (!p.queued) Object.assign(rs, observeLiveTurn(rs, env), { observedAt: Date.now() });
        Object.assign(rs, appendExecutionStep({ ...rs, tools: rs.tools || [] }, rs.tool, p));
        rs.queued = Boolean(p.queued);
        if (isActive) {
          setSessionSyncing(false);
          if (!existed || wasUnsynced) renderStreamingControls();
          scheduleLiveStreamRender({ isRoom: true, turnId: key });
        }
        if (!existed || wasUnsynced) renderSessions();
        return;
      }
      if (p.queued) {
        const current = state.sessionStreams.get(targetSid);
        if (current?.turnId === incomingTurn && current.awaiting && !current.queued) {
          upsertSessionStream(targetSid, (stream) => ({ ...stream, queued: true }), incomingTurn);
          if (isActive) scheduleLiveStreamRender();
        }
        return;
      }
    }
    const terminalTrace = env.type === 'turn.done' && Number.isSafeInteger(env.payload?.traceRevision)
      ? env.payload : null;
    if (!isActive) {
      // Keep background session streaming, unread, and attention states alive so the sidebar reflects them immediately.
      let sidebarDirty = false;
      if (env.type === 'turn.delta') {
        const had = state.sessionStreams.has(targetSid);
        upsertSessionStream(targetSid, (s) => ({
          ...s,
          turnId: env.turnId || s.turnId || 'active',
          ...mergeStreamText(s, env.payload), ...observeLiveTurn(s, env),
        }), env.turnId);
        if (!had) sidebarDirty = true;
      } else if (env.type === 'turn.tool') {
        const had = state.sessionStreams.has(targetSid);
        const label = String((env.payload && env.payload.label) || '正在处理…');
        upsertSessionStream(targetSid, (s) => {
          return { ...s, turnId: env.turnId || s.turnId || 'active', tool: label,
            ...observeLiveTurn(s, env), ...appendExecutionStep(s, label, env.payload) };
        }, env.turnId);
        if (!had) sidebarDirty = true;
      } else if (env.type === 'turn.state' && env.payload && env.payload.active) {
        const had = state.sessionStreams.has(targetSid);
        const p = env.payload;
        upsertSessionStream(targetSid, (s) => ({
          ...s, turnId: p.turnId || env.turnId || s.turnId || 'active',
          ...mergeStreamText(s, p, true),
          tool: String(p.tool || s.tool || ''),
          ...observeLiveTurn(s, env),
          ...restoreExecutionTrace({ ...s, traceStartedAt: s.traceStartedAt || p.traceStartedAt || p.startedAt }, p),
        }), p.turnId || env.turnId);
        if (!had) sidebarDirty = true;
      } else if (env.type === 'turn.approval_request') {
        if (targetSid) {
          state.sessionAttention.set(targetSid, { kind: 'approval', label: '待确认审批' });
          sidebarDirty = true;
        }
      } else if (env.type === 'turn.question_request') {
        if (targetSid) {
          state.sessionAttention.set(targetSid, { kind: 'question', label: '待回答问题' });
          sidebarDirty = true;
        }
      } else if (env.type === 'session.message') {
        const msg = env.payload && env.payload.message;
        if (msg && msg.role !== 'user' && targetSid) {
          markSessionUnread(targetSid);
          sidebarDirty = true;
        }
      } else if (env.type === 'turn.done') {
        const hasSilentEmptyReply = Boolean(
          env.payload
          && env.payload.length === 0
          && !(Array.isArray(env.payload.attachments) && env.payload.attachments.length > 0),
        );
        if (isRoomSession(roomSession)) {
          retireTraceTurn(targetSid, env.turnId);
          if (!hasSilentEmptyReply) {
            rememberCompletedTrace(targetSid, env.turnId, state.roomStreams.get(env.turnId), terminalTrace);
          }
        } else {
          clearSessionStream(targetSid, { preserveTrace: directHistory || !hasSilentEmptyReply, expectedTurnId: env.turnId, terminal: terminalTrace });
        }
        if (isRoomSession(roomSession)) removeRoomStream(targetSid, env.turnId, env.hostId, env.payload?.participantId);
        if (targetSid) {
          state.sessionAttention.delete(targetSid);
          markSessionUnread(targetSid);
        }
        sidebarDirty = true;
      } else if (env.type === 'turn.error') {
        if (isRoomSession(roomSession)) {
          retireTraceTurn(targetSid, env.turnId);
          rememberCompletedTrace(targetSid, env.turnId, state.roomStreams.get(env.turnId), null);
        } else clearSessionStream(targetSid, { preserveTrace: true, expectedTurnId: env.turnId });
        if (isRoomSession(roomSession)) removeRoomStream(targetSid, env.turnId, env.hostId, env.payload?.participantId);
        if (targetSid && !checkpointRecovery) {
          state.sessionAttention.set(targetSid, { kind: 'error', label: '执行出错，需关注' });
          markSessionUnread(targetSid);
        }
        sidebarDirty = true;
      }
      if (sidebarDirty) renderSessions();
      return;
    }

    if (env.type === 'file.ready') {
      const requestId = env.payload && env.payload.requestId;
      const pending = requestId ? pendingFileFetches.get(requestId) : null;
      if (pending) {
        clearTimeout(pending.timer);
        pendingFileFetches.delete(requestId);
        if (env.payload && env.payload.error) {
          pending.reject(new Error(env.payload.error));
        } else if (env.payload && env.payload.attachment && env.payload.attachment.url) {
          pending.resolve(env.payload.attachment);
        } else {
          pending.reject(new Error('未收到有效的文件下载链接。'));
        }
      }
      return;
    }

    if (env.type === 'session.history') {
      const synced = reconcileNativeHistory((env.payload && Array.isArray(env.payload.messages))
        ? env.payload.messages.map((message) => cleanNativeUserMessage(message)).filter(Boolean) : [], directHistory);
      const previous = computeMessagesRenderSignature(state.messages);
      const hadNewer = state.messagePaging.hasNewer;
      const wasLoading = state.loadingSession;
      const wasSyncing = state.syncingSessionState;
      setSessionLoading(false);
      setSessionSyncing(false);
      if (synced.length > 0) {
        state.messages = mergeVisibleMessages(synced, { directHistory });
      }
      if (previous !== computeMessagesRenderSignature(state.messages) || hadNewer !== state.messagePaging.hasNewer || wasLoading || wasSyncing) renderMessages();
      return;
    }

    if (env.type === 'peer.message') {
      const msg = env.payload && env.payload.message;
      if (msg && msg.content) {
        const previous = computeMessagesRenderSignature(state.messages);
        const dupIdx = state.messages.findIndex((m) => msg.messageId && m.messageId === msg.messageId);
        if (dupIdx >= 0) {
          state.messages[dupIdx] = msg;
        } else if (state.messagePaging.viewingOlder) {
          state.messagePaging.hasNewer = true;
          renderMessages();
        } else {
          state.messages.push(msg);
        }
        if (previous !== computeMessagesRenderSignature(state.messages)) renderMessages();
      }
      return;
    }

    if (env.type === 'session.message') {
      const raw = env.payload?.message;
      const native = raw && (raw._nativeHistory || (!raw.turnId && !raw.seq));
      const msg = cleanNativeUserMessage(raw, native);
      if (msg && (msg.content || msg.superMasterRun || msg.attachments?.length
        || (msg.role === 'assistant' && (msg.turnId || msg.toolCallCount)))) {
        const previous = computeMessagesRenderSignature(state.messages);
        const hadNewer = state.messagePaging.hasNewer;
        const hadStream = state.sessionStreams.has(targetSid);
        if (directHistory && (msg.role === 'user' || msg.role === 'assistant')) {
          state.messages = mergeVisibleMessages([native ? { ...msg, _nativeHistory: true } : msg], { directHistory: true });
        } else {
          const dupIdx = state.messages.findIndex(
            (m, idx) => m.superMasterRun || msg.superMasterRun ? isSameMessage(m, msg)
              : (msg.messageId && m.messageId === msg.messageId)
                || (msg.role === 'system' && msg.turnId && m.role === 'system' && m.turnId === msg.turnId)
                || (msg.role !== 'assistant' && idx >= state.messages.length - 3 && isSameMessage(m, msg)),
          );
          if (dupIdx >= 0) {
            const before = state.messages[dupIdx];
            state.messages[dupIdx] = msg.superMasterRun ? mergeSuperMasterRunMessage(before, msg)
              : msg.messageId && !before.messageId ? mergeAttachmentFields(msg, before) : mergeAttachmentFields(before, msg);
          } else if (state.messagePaging.viewingOlder) {
            state.messagePaging.hasNewer = true;
          } else {
            state.messages.push(msg);
          }
        }
        const current = state.sessionStreams.get(targetSid);
        const closesMirrorPreview = !msg.turnId && msg.role === 'assistant' && !msg.superMasterRun
          && !msg.dispatchMeta && env.hostId === roomSession?.hostId
          && isDesktopMirrorTurn(roomSession, current?.turnId)
          && (executionStepAt(env.ts) ?? 0) >= (current.eventAt || 0);
        if (closesMirrorPreview) {
          clearSessionStream(targetSid, { expectedTurnId: current.turnId });
          renderStreamingControls();
        } else if (isTurnTerminalMessage(msg)) {
          if (isRoomSession(roomSession)) {
            retireTraceTurn(targetSid, msg.turnId);
            pruneCompletedRoomStreams(targetSid, [msg]);
          } else {
            clearSessionStream(targetSid, { preserveTrace: true, expectedTurnId: msg.turnId });
          }
          renderStreamingControls();
        }
        if (previous !== computeMessagesRenderSignature(state.messages) || hadNewer !== state.messagePaging.hasNewer
          || (hadStream && !state.sessionStreams.has(targetSid))) {
          renderMessages();
        }
      }
      return;
    }

    if (env.type === 'turn.state') {
      const p = env.payload || {};
      const wasSyncing = state.syncingSessionState;
      setSessionSyncing(false);
      if (p.active) {
        const previous = state.sessionStreams.get(targetSid);
        const next = upsertSessionStream(targetSid, (s) => ({
          ...s,
          turnId: p.turnId || env.turnId || s.turnId || 'active',
          ...mergeStreamText(s, p, true),
          tool: String(p.tool || s.tool || '宿主机正在执行…'),
          ...observeLiveTurn(s, env),
          ...restoreExecutionTrace({ ...s, traceStartedAt: s.traceStartedAt || p.traceStartedAt || p.startedAt }, p),
        }), p.turnId || env.turnId);
        if (next !== previous || wasSyncing) scheduleLiveStreamRender({ isRoom: false });
        renderStreamingControls();
      } else {
        const room = isRoomSession(roomSession);
        const current = room ? state.roomStreams.get(incomingTurn) : state.sessionStreams.get(targetSid);
        const at = executionStepAt(env.ts);
        if ((room && !incomingTurn) || (current && ((incomingTurn && current.turnId && incomingTurn !== current.turnId)
          || (at !== null && at < (current.eventAt || current.startedAt || 0))))) return;
        const hadStream = Boolean(current);
        if (hadStream) {
          if (room) {
            retireTraceTurn(targetSid, incomingTurn);
            rememberCompletedTrace(targetSid, incomingTurn, current, null);
            removeRoomStream(targetSid, incomingTurn);
          } else {
            clearSessionStream(targetSid, { preserveTrace: true });
          }
          renderStreamingControls();
        }
        if (wasSyncing || hadStream) {
          renderMessages();
        }
        if (targetSid === state.activeSessionId) {
          refreshQueue(state.activeSessionId);
        }
      }
      return;
    }

    if (env.type === 'mcp.status') {
      const p = env.payload || {};
      upsertMcpServerStatus(targetSid || state.activeSessionId, p, env.hostId || '');
      return;
    }

    if (env.type === 'mcp.servers') {
      const p = env.payload || {};
      state.mcpSettingsLoading = false;
      state.mcpSettingsPendingToggle.clear();
      if (p.error && !Array.isArray(p.servers)) {
        state.mcpSettingsError = String(p.error);
      } else {
        state.mcpSettingsError = p.error ? String(p.error) : '';
        state.mcpSettingsData = p;
      }
      // Sync any auth_required servers into session notice/card map
      const sid = targetSid || state.activeSessionId;
      if (sid && Array.isArray(p.servers)) {
        for (const srv of p.servers) {
          if (srv && srv.status === 'auth_required' && srv.enabled) {
            upsertMcpServerStatus(sid, {
              serverId: srv.serverId,
              displayName: srv.displayName,
              status: 'auth_required',
              blocking: false,
              error: srv.error || '',
            }, env.hostId || '');
          }
        }
      }
      if (state.mcpSettingsModalOpen) {
        renderMcpSettingsList();
      }
      return;
    }

    if (env.type === 'repo.init_result') {
      const p = env.payload || {};
      const key = `${env.hostId || ''}|${String(p.repo || '').toLowerCase()}`;
      if (p.ok) {
        state.roomRepoInitPending.delete(key);
        loadHosts().then(() => {
          rerenderAllRoomModalCards();
        }).catch(() => {});
      } else {
        state.roomRepoInitPending.set(key, {
          status: 'error',
          error: String(p.error || '克隆失败'),
        });
        rerenderAllRoomModalCards();
      }
      return;
    }

    if (env.type === 'super_master.run') {
      const run = env.payload?.run;
      if (run?.runId && targetSid === state.activeSessionId) {
        const index = state.messages.findIndex((m) => m?.superMasterRun?.runId === run.runId);
        const existing = state.messages[index];
        const turnId = env.turnId;
        const receipt = { superMasterRun: run, ...(turnId ? { turnId } : {}) };
        if (existing) {
          const update = mergeSuperMasterRunMessage(existing, receipt);
          if (computeMessagesRenderSignature([existing]) === computeMessagesRenderSignature([update])) return;
          state.messages[index] = update;
          const row = Array.from(els.messages.children).find((el) => el._collabRuns?.some((batch) => batch.runId === run.runId));
          const reparent = existing.turnId !== update.turnId || existing.superMasterRun.turnId !== update.superMasterRun.turnId;
          if (row && !row._hasActivityDispatches && !reparent && !hasActiveSelectionInMessages()) {
            const runs = row._collabRuns.map((batch) => batch.runId === run.runId ? update.superMasterRun : batch);
            const candidate = buildSuperMasterRunCard(runs);
            candidate.firstElementChild.open = row.firstElementChild.open;
            candidate._renderSignature = computeMessagesRenderSignature(runs);
            patchSuperMasterRunCard(row, candidate);
          } else {
            renderMessages();
          }
        } else {
          const paging = state.messagePaging;
          const pendingIndex = paging.pendingRuns?.findIndex((message) => message.superMasterRun.runId === run.runId) ?? -1;
          if (pendingIndex >= 0) {
            paging.pendingRuns[pendingIndex] = mergeSuperMasterRunMessage(paging.pendingRuns[pendingIndex], receipt);
            return;
          }
          const message = {
            messageId: `smrun_${run.runId}`,
            sessionId: targetSid,
            role: 'system',
            senderType: 'system',
            senderName: 'Super Master 协作核查',
            content: '',
            ...receipt,
            createdAt: run.createdAt || run.completedAt || new Date().toISOString(),
            _provisionalCollab: env.ts || run.completedAt || new Date().toISOString(),
          };
          const firstTime = getMessageTimestampMs(state.messages[0]);
          const beforeWindow = paging.hasMore && firstTime && Date.parse(message._provisionalCollab) < firstTime;
          if (paging.hasMore && firstTime && Date.parse(run.createdAt) < firstTime) message._unplacedCollab = true;
          if (paging.viewingOlder || beforeWindow) {
            paging.pendingRuns = mergePagedMessages(paging.pendingRuns || [], [message]);
            if (beforeWindow || paging.hasNewer) return;
            paging.hasNewer = true;
          } else {
            // Live receipts have no stored sequence yet; append in publication order.
            state.messages.push(message);
          }
          renderMessages();
        }
      }
      return;
    }

    if (env.type === 'room.batch') {
      const p = env.payload || {};
      const roomSess = state.sessions.find((s) => s.sessionId === targetSid);
      if (roomSess) {
        if (p.batch) roomSess.activeBatch = p.batch;
        if (p.phase) roomSess.chainPhase = p.phase;
        const pruned = pruneCompletedRoomStreams(targetSid, state.messages, {
          session: roomSess,
          batch: p.batch || roomSess.activeBatch,
          phase: p.phase || roomSess.chainPhase,
          stopped: Boolean(p.stopped),
        });
        if (p.stopped || p.phase === 'done') {
          const remaining = countLiveRoomStreams(targetSid);
          roomSess.busy = remaining > 0;
          roomSess.activeTurnCount = remaining;
          renderSessions();
        }
        if (targetSid === state.activeSessionId) {
          renderRoomBatchBanner(roomSess);
          if (pruned) renderMessages();
          renderStreamingControls();
        }
      }
      return;
    }

    if (env.type === 'room.handoff') {
      const p = env.payload || {};
      if (p.nextTurnId && !state.retiredTraceTurns.has(JSON.stringify([targetSid, p.nextTurnId]))) {
        const toPid = p.toParticipantId || p.toHostId || '';
        const existing = state.roomStreams.get(p.nextTurnId);
        state.roomStreams.set(p.nextTurnId, {
          sessionId: targetSid,
          participantId: toPid,
          hostId: p.toHostId || toPid,
          displayName: p.toDisplayName || toPid || 'Agent',
          adapterType: p.toAdapterType || 'dsh',
          sameHostShared: Boolean(p.sameHostShared),
          queued: false,
          text: '',
          tool: `↪ 由 ${p.fromDisplayName || p.fromParticipantId || p.fromHostId || 'Agent'} 移交（第 ${p.hopDepth || 1}/${p.maxHops || 3} 跳）…`,
          awaiting: true,
          startedAt: Date.now(),
          ...existing,
          replyToTurnId: p.replyToTurnId || existing?.replyToTurnId || '',
          automaticRoomSummary: (p.fromHostId === 'system' && p.phase === 'lead_summary') || Boolean(existing?.automaticRoomSummary),
        });
        const roomSess = state.sessions.find((s) => s.sessionId === targetSid);
        if (roomSess) {
          const liveCount = countLiveRoomStreams(targetSid);
          if (roomSess.chainPhase === 'done') roomSess.chainPhase = '';
          roomSess.updatedAt = new Date().toISOString();
          roomSess.busy = true;
          roomSess.activeTurnCount = Math.max(1, liveCount);
          renderSessions();
        }
        renderMessages();
        renderStreamingControls();
      }
      return;
    }

    const activeIsRoom = isRoomSession(getActiveSession());

    if (env.type === 'turn.delta') {
      setSessionSyncing(false);
      const hadStream = Boolean(state.streamingTurnId);
      upsertSessionStream(targetSid, (s) => ({
        ...s,
        turnId: env.turnId || s.turnId || 'active',
        ...mergeStreamText(s, env.payload), ...observeLiveTurn(s, env),
      }), env.turnId);
      if (!hadStream) renderStreamingControls();
      scheduleLiveStreamRender({ isRoom: false });
    } else if (env.type === 'turn.tool') {
      setSessionSyncing(false);
      const p = env.payload || {};
      const label = String(p.label || '正在处理…');
      const hadStream = Boolean(state.streamingTurnId);
      const steeredTurnId = String(p.steeredTurnId || '').trim();
      upsertSessionStream(targetSid, (s) => {
        const steeredTurnIds = Array.isArray(s.steeredTurnIds) ? s.steeredTurnIds.slice() : [];
        if (steeredTurnId && !steeredTurnIds.includes(steeredTurnId)) {
          steeredTurnIds.push(steeredTurnId);
        }
        return { ...s, turnId: env.turnId || s.turnId || 'active', tool: label, ...observeLiveTurn(s, env),
          ...appendExecutionStep(s, label, p), steeredTurnIds };
      }, env.turnId);
      if (!hadStream) renderStreamingControls();
      scheduleLiveStreamRender({ isRoom: false });
    } else if (env.type === 'turn.approval_request') {
      const reqHostId = env.hostId || state.selectedHostId;
      const reqHost = getHostInfo(reqHostId);
      const prefix = activeIsRoom && reqHost ? `[${reqHost.displayName || reqHostId}] ` : '';
      state.pendingApproval = {
        approvalId: env.payload && env.payload.approvalId,
        turnId: env.turnId,
        hostId: reqHostId,
        title: `${prefix}${(env.payload && env.payload.title) || '请求确认操作'}`,
        summary: env.payload && env.payload.summary,
      };
      if (targetSid) state.sessionAttention.set(targetSid, { kind: 'approval', label: '待确认审批' });
      renderApproval();
      renderSessions();
      scheduleLiveStreamRender({ isRoom: activeIsRoom, turnId: env.turnId });
    } else if (env.type === 'turn.question_request') {
      state.pendingQuestion = {
        questionId: env.payload && env.payload.questionId,
        turnId: env.turnId,
        hostId: env.hostId || state.selectedHostId,
        questions: Array.isArray(env.payload && env.payload.questions) ? env.payload.questions : [],
        drafts: {},
      };
      if (targetSid) state.sessionAttention.set(targetSid, { kind: 'question', label: '待回答问题' });
      renderQuestion();
      renderSessions();
      scheduleLiveStreamRender({ isRoom: activeIsRoom, turnId: env.turnId });
    } else if (env.type === 'turn.done') {
      setSessionSyncing(false);
      const hasSilentEmptyReply = Boolean(
        env.payload
        && env.payload.length === 0
        && !(Array.isArray(env.payload.attachments) && env.payload.attachments.length > 0),
      );
      if (activeIsRoom) {
        retireTraceTurn(targetSid, env.turnId);
        if (!hasSilentEmptyReply) {
          rememberCompletedTrace(targetSid, env.turnId, state.roomStreams.get(env.turnId), terminalTrace);
        }
        removeRoomStream(targetSid, env.turnId, env.hostId, env.payload?.participantId);
      } else {
        clearSessionStream(targetSid, { preserveTrace: directHistory || !hasSilentEmptyReply, expectedTurnId: env.turnId, terminal: terminalTrace });
      }
      if (state.pendingApproval?.turnId === env.turnId) state.pendingApproval = null;
      if (state.pendingQuestion?.turnId === env.turnId) state.pendingQuestion = null;
      if (targetSid && !state.pendingApproval && !state.pendingQuestion
        && (activeIsRoom || !state.sessionStreams.has(targetSid))) state.sessionAttention.delete(targetSid);
      renderApproval();
      renderQuestion();
      renderStreamingControls();
      renderSessions();
      renderMessages();
      if (state.activeSessionId) {
        loadMessages(state.activeSessionId, { isPoll: true })
          .catch(() => {})
          .finally(() => refreshQueue(state.activeSessionId));
        if (isActiveSuperMasterSession()) {
          loadSuperMasterPanelState().catch(() => {});
        }
      }
    } else if (env.type === 'turn.error') {
      setSessionSyncing(false);
      const errStream = activeIsRoom
        ? state.roomStreams.get(env.turnId || '')
        : null;
      if (activeIsRoom) {
        retireTraceTurn(targetSid, env.turnId);
        rememberCompletedTrace(targetSid, env.turnId, errStream, null);
        removeRoomStream(targetSid, env.turnId, env.hostId, env.payload?.participantId);
      } else {
        clearSessionStream(targetSid, { preserveTrace: true, expectedTurnId: env.turnId });
      }
      if (state.pendingApproval?.turnId === env.turnId) state.pendingApproval = null;
      if (state.pendingQuestion?.turnId === env.turnId) state.pendingQuestion = null;
      renderApproval();
      renderQuestion();
      if (checkpointRecovery) {
        // The hub publishes the queue outcome and persists only failures that need attention.
        renderStreamingControls();
        renderMessages();
        loadMessages(targetSid, { isPoll: true }).catch(() => {}).finally(() => refreshQueue(targetSid));
        return;
      }
      const errHostId = env.hostId || (errStream && errStream.hostId) || state.selectedHostId || '';
      const errHost = state.hosts.find((h) => h && h.hostId === errHostId) || null;
      const baseName = (errHost && errHost.displayName) || (errStream && errStream.displayName) || errHostId || 'Agent';
      const machineTag = errHost && errHost.machine ? ` · ${errHost.machine}` : '';
      const errAdapter = (errHost && errHost.adapterType) || (errStream && errStream.adapterType) || '';
      state.messages = QueueManager.upsertTurnErrorMessage(state.messages, {
        role: 'system',
        status: 'failed',
        turnId: env.turnId || '',
        ...(errHostId ? { senderId: errHostId } : {}),
        senderName: `${baseName}${machineTag}`,
        ...(errAdapter ? { senderAdapterType: errAdapter } : {}),
        ...(errStream && errStream.replyToTurnId ? { replyToTurnId: errStream.replyToTurnId } : {}),
        ...(env.payload && env.payload.failurePhase ? { failurePhase: env.payload.failurePhase } : {}),
        ...(env.payload && typeof env.payload.zeroSideEffect === 'boolean' ? { zeroSideEffect: env.payload.zeroSideEffect } : {}),
        content: `⚠️ ${(env.payload && env.payload.message) || '执行出错，请稍后重试。'}`,
      });
      renderMessages();
      renderStreamingControls();
      refreshQueue(state.activeSessionId);
    }
  }

  async function loadHosts() {
    if (embedMode) {
      await loadEmbedConfig();
      renderHosts();
      renderReadonlyWatchBanner();
      return;
    }
    const data = await api('/api/hosts');
    state.hosts = data.hosts || [];
    if (!state.sessionReadBaselineSeeded) {
      const hostItems = [];
      for (const h of state.hosts) {
        for (const ws of (Array.isArray(h && h.workspaceTree) ? h.workspaceTree : [])) {
          for (const s of (Array.isArray(ws && ws.sessions) ? ws.sessions : [])) {
            if (s && s.dshSessionId) {
              hostItems.push({ dshSessionId: s.dshSessionId, updatedAt: s.updatedAt });
            }
          }
        }
      }
      if (hostItems.length > 0) seedSessionReadBaseline(hostItems, 'hosts');
    }
    renderHosts();
    renderReadonlyWatchBanner();
  }

  async function refreshSessionsStatus() {
    if (embedMode) {
      await loadHosts();
      return;
    }
    const data = await fetchSidebarSessions();
    if (!data) return;
    const incoming = Array.isArray(data.sessions) ? data.sessions : [];
    state.sessions = mergeSessionList(incoming);
    if (state.activeSessionId) {
      const active = state.sessions.find((s) => s.sessionId === state.activeSessionId);
      if (active) {
        markSessionRead(active.sessionId, { dshSessionId: active.dshSessionId || '', updatedAt: active.updatedAt, clearErrorAttention: false });
      }
    }
    renderSessions();
  }

  async function loadSessions(preferredSessionId = '', { skipAutoSelect = false } = {}) {
    const requestStartedAt = Date.now();
    const data = embedMode ? await loadEmbedConfig() : await fetchSidebarSessions();
    if (!data) return;
    state.sessions = mergeSessionList(data.sessions || []);
    for (const s of state.sessions) {
      if (isRoomSession(s)) {
        pruneCompletedRoomStreams(s.sessionId, s.sessionId === state.activeSessionId ? state.messages : [], {
          session: s,
          authoritative: true,
          serverSnapshotAt: requestStartedAt,
        });
      }
    }
    if (!state.sessionReadBaselineSeeded) {
      seedSessionReadBaseline(state.sessions, 'sessions');
    }
    renderSessions();
    renderSuperMasterReasoningPicker();
    if (!embedMode && state.gameRoom && !state.gameRoom.gamesLoaded) {
      loadGameRoomList({ silent: true }).catch(() => {});
    }
    if (skipAutoSelect) return;
    if (preferredSessionId) {
      try {
        await selectSession(preferredSessionId);
        return;
      } catch (err) {
        clearSessionQuery();
        state.activeSessionId = null;
        alert(`无法打开分享的会话：${err.message || '无权访问或会话不存在'}`);
      }
    }
    if (!state.activeSessionId && state.sessions.length > 0) {
      const savedId = loadSavedActiveSessionId();
      const target = (savedId && state.sessions.find((s) => s.sessionId === savedId))
        ? savedId
        : state.sessions[0].sessionId;
      await selectSession(target);
    }
  }

  function clearSessionQuery() {
    if (window.location.search.includes('session=')) {
      const url = new URL(window.location.href);
      url.searchParams.delete('session');
      window.history.replaceState({}, '', url.pathname + url.search + url.hash);
    }
  }

  function syncSessionQuery(sessionId) {
    if (!sessionId) return;
    try {
      const url = new URL(window.location.href);
      if (url.searchParams.get('session') !== sessionId || url.searchParams.has('game')) {
        url.searchParams.set('session', sessionId);
        url.searchParams.delete('game');
        url.searchParams.delete('msg');
        url.searchParams.delete('turn');
        url.searchParams.delete('host');
        url.searchParams.delete('ext');
        window.history.replaceState({}, '', url.pathname + url.search + url.hash);
      }
    } catch {}
  }

  function syncGameQuery(gameKey) {
    const key = String(gameKey || '').trim();
    if (!key) return;
    try {
      const url = new URL(window.location.href);
      if (url.searchParams.get('game') !== key || url.searchParams.has('session')) {
        url.searchParams.set('game', key);
        url.searchParams.delete('session');
        url.searchParams.delete('msg');
        url.searchParams.delete('turn');
        url.searchParams.delete('host');
        url.searchParams.delete('ext');
        window.history.replaceState({}, '', url.pathname + url.search + url.hash);
      }
    } catch {}
  }

  async function selectSession(sessionId, { expandTree = true, favoriteSource = '' } = {}) {
    if (!embedMode) {
      const view = currentFavorites();
      view.selectedKey = favoriteSource;
      view.locatedSessionId = '';
      view.openIntent = null;
    }
    closeComposerMenu(els.composerMoreBtn, els.composerMoreMenu);
    closeComposerMenu(els.smReasoningBtn, els.smReasoningMenu);
    if (els.smReasoningOnceToggle) {
      const nextSession = state.sessions.find((s) => s.sessionId === sessionId);
      els.smReasoningOnceToggle.setAttribute('aria-checked', String(Boolean(getActiveTurnReasoningOverride(nextSession))));
    }
    if (embedMode && !state.sessions.some((session) => session.sessionId === sessionId)) {
      throw new Error('此会话不属于当前站点仓库。');
    }
    exitGameRoomView();
    const prevSessionId = state.activeSessionId;
    const changed = prevSessionId !== sessionId;
    if (changed && prevSessionId) githubAuth?.leaveSession(prevSessionId);
    if (changed && queueEdit) finishQueueEdit();
    if (changed && els.promptInput && (prevSessionId || els.promptInput.value)) {
      saveDraft(prevSessionId, els.promptInput.value);
    }
    state.activeSessionId = sessionId;
    saveActiveSessionId(sessionId);
    if (changed) {
      state.loadMessagesSeq += 1;
      hideMentionPopover();
      clearPendingReplyTo();
      state.messages = [];
      state.messagePaging = { hasMore: false, nextBeforeCursor: null, loading: false, hasNewer: false, viewingOlder: false };
      state.deferredRenderMessages = false;
      if (state.liveStreamRenderTimer) {
        clearTimeout(state.liveStreamRenderTimer);
        state.liveStreamRenderTimer = null;
      }
      state.liveStreamPendingTargets.clear();
      applyActiveStreamSnapshot(sessionId);
      setSessionSyncing(false);
      state.pendingApproval = null;
      state.pendingQuestion = null;
      state.pendingReplyPollUntil = 0;
      state.roomActiveTab = 'discussion';
      state.activeWorkOrderId = '';
    }
    setSessionLoading(true, { timeoutMs: 6000 });
    const known = state.sessions.find((s) => s.sessionId === sessionId);
    markSessionRead(sessionId, {
      dshSessionId: (known && known.dshSessionId) || '',
      updatedAt: (known && known.updatedAt) || '',
    });
    if (known && known.title) {
      els.chatTitle.textContent = known.title;
    }
    const prevHostId = state.selectedHostId;
    if (known && known.hostId) {
      state.selectedHostId = known.hostId;
      if (known.hostId !== prevHostId) {
        state.selectedModel = '';
      }
    }
    // Always sync topbar host status, update banner, model list, and sidebar selection
    renderHosts();
    state.autoScrollPinned = true;
    renderApproval();
    renderQuestion();
    renderStreamingControls();
    renderMessages({ forceScroll: true });
    renderBackToSourceButton(known || null);
    syncPeerControls(known || null);
    if (els.locateSessionBtn) {
      els.locateSessionBtn.classList.toggle('hidden', !sessionId || Boolean(known && known.isSuperMaster));
    }
    if (els.shareSessionBtn) {
      els.shareSessionBtn.classList.toggle('hidden', !sessionId);
    }
    if (expandTree && changed && sessionId) {
      const loc = findActiveSessionLocation();
      if (loc && !loc.isRoom) {
        uncollapseMachineForHost(loc.hostId);
        if (!loc.isOffline && loc.wsKey) {
          state.collapsedAgents.delete(loc.hostId);
          setWorkspaceExpanded(loc.wsKey, true);
          renderSessions();
        }
      }
    }
    syncSessionQuery(sessionId);
    if (embedMode) {
      document.getElementById('embed-open-main').href = `/?session=${encodeURIComponent(sessionId)}`;
      toggleSidebar(false);
    }
    restoreDraft(sessionId, { replace: changed });
    // Connect & join `session:<id>` BEFORE requesting `/messages` (which dispatches `session.sync`)
    // so the host's `session.history` response is never dropped before subscription completes.
    syncRoomSubviewUI();
    if (isRoomSession(known)) {
      loadRoomWorkOrders(sessionId).catch(() => {});
    } else if (known && known.isSuperMaster) {
      loadSuperMasterPanelState().catch(() => {});
      loadSuperMasterPolicy().catch(() => {});
    }
    await connectRealtime();
    const activeAfterConnect = state.sessions.find((s) => s.sessionId === sessionId);
    if (isRoomSession(activeAfterConnect) && !state.roomWorkOrders.has(sessionId)) {
      loadRoomWorkOrders(sessionId).catch(() => {});
    }
    await loadMessages(sessionId);
    syncRoomSubviewUI();
  }

  function boundMessageWindow() {
    const maxMessages = 180;
    if (state.messages.length <= maxMessages) return;
    const paging = state.messagePaging;
    if (paging.viewingOlder || !state.autoScrollPinned) {
      cacheHiddenSuperMasterRuns(paging, state.messages.slice(maxMessages));
      state.messages = state.messages.slice(0, maxMessages);
      paging.viewingOlder = true;
      paging.hasNewer = true;
    } else {
      cacheHiddenSuperMasterRuns(paging, state.messages.slice(0, -maxMessages));
      state.messages = state.messages.slice(-maxMessages);
      paging.hasMore = true;
      paging.nextBeforeCursor = state.messages[0].messageId;
    }
  }

  function cacheHiddenSuperMasterRuns(paging, messages) {
    const receipts = messages.filter((message) => message.superMasterRun?.runId);
    if (receipts.length) paging.pendingRuns = mergePagedMessages(paging.pendingRuns || [], receipts);
  }

  // Session-local identity evidence, not display data. Carry it across API refreshes
  // without changing render signatures or mutating the received message objects.
  const confirmedNativeMessageIds = new WeakMap();

  function sameDirectUserId(a, b) {
    return (a.messageId && a.messageId === b.messageId) || (a.turnId && a.turnId === b.turnId)
      || (a._nativeHistory && confirmedNativeMessageIds.get(b)?.has(a.messageId))
      || (b._nativeHistory && confirmedNativeMessageIds.get(a)?.has(b.messageId));
  }

  function matchDirectUserMessages(existing, incoming) {
    const available = new Set(existing.keys());
    const matches = new Map();
    const match = (i, j) => {
      if (j === -1) return;
      available.delete(j);
      matches.set(i, j);
    };
    const userIndexes = Array.from(incoming.keys()).filter((i) => incoming[i].role === 'user');
    for (const i of userIndexes) {
      // Multiple proven aliases in one snapshot may legitimately address one row.
      match(i, existing.findIndex((previous) => previous.role === 'user' && sameDirectUserId(previous, incoming[i])));
    }

    // Reserve proven IDs first, then align legacy rows in conversation order.
    // A later same-text native turn must not claim an earlier echo's Hub row.
    const attachmentKey = (file) => file.url || file.relativePath || file.filename || file.name;
    for (const i of userIndexes) {
      if (matches.has(i)) continue;
      const current = incoming[i];
      const content = normalizeUserTextForMatch(current.content);
      let best = -1;
      let bestDistance = Infinity;
      for (let j = 0; j < existing.length; j++) {
        const previous = existing[j];
        if (!available.has(j) || previous.role !== 'user'
          || (previous.turnId && current.turnId && previous.turnId !== current.turnId)) continue;
        if (Boolean(previous._nativeHistory) === Boolean(current._nativeHistory)
          && !previous._optimistic) continue;
        const a = previous.attachments || [];
        const b = current.attachments || [];
        if (a.length && b.length && (a.length !== b.length
          || a.some((file, index) => attachmentKey(file) !== attachmentKey(b[index])))) continue;
        if ((!content && !a.length && !b.length) || content !== normalizeUserTextForMatch(previous.content)) continue;
        const hub = previous._nativeHistory ? current : previous;
        const native = previous._nativeHistory ? previous : current;
        // Text and proximity can pair an unbound row once, never replace its
        // known native identity with an unrelated same-text event from the next WS frame.
        if (native._nativeHistory && confirmedNativeMessageIds.has(hub)) continue;
        const hubAt = getMessageTimestampMs(hub);
        const nativeAt = getMessageTimestampMs(native);
        const replyAt = hub.turnId ? getMessageTimestampMs((previous._nativeHistory ? incoming : existing)
          .find((message) => message.role === 'assistant' && message.turnId === hub.turnId)) : 0;
        if (hubAt && nativeAt && (nativeAt < hubAt - 5000 || (replyAt && nativeAt > replyAt + 5000))) continue;
        const distance = hubAt && nativeAt ? Math.abs(hubAt - nativeAt) : Number.MAX_SAFE_INTEGER;
        if (distance < bestDistance) {
          best = j;
          bestDistance = distance;
        }
      }
      match(i, best);
    }
    return matches;
  }

  function matchDirectAssistantMessage(existing, candidate, userTimes) {
    const content = normalizeAssistantTextForMatch(candidate.content);
    if (!content) return -1;
    const at = getMessageTimestampMs(candidate);
    let best = -1;
    let bestDistance = Infinity;
    for (const [index, previous] of existing.entries()) {
      if (previous.role !== 'assistant' || previous.superMasterRun
        || Boolean(previous._nativeHistory) === Boolean(candidate._nativeHistory)) continue;
      const hub = candidate._nativeHistory ? previous : candidate;
      const native = candidate._nativeHistory ? candidate : previous;
      if (hub.turnId && native.turnId && hub.turnId !== native.turnId) continue;
      const aliases = confirmedNativeMessageIds.get(hub);
      if (aliases?.has(native.messageId)) return index;
      if (normalizeAssistantTextForMatch(previous.content) !== content) continue;
      if (hub.turnId && hub.turnId === native.turnId) return index;
      if (aliases) continue;
      const previousAt = getMessageTimestampMs(previous);
      const distance = Math.abs(previousAt - at);
      // Unkeyed native timestamps can be slightly ahead of or behind Hub persistence,
      // but an intervening prompt is evidence of a different turn.
      if (!at || !previousAt || distance > 5000 || userTimes.some((time) =>
        Math.min(at, previousAt) < time && time <= Math.max(at, previousAt))) continue;
      if (distance < bestDistance) {
        best = index;
        bestDistance = distance;
      } else if (distance === bestDistance) {
        best = -1;
      }
    }
    return best;
  }

  function mergePagedMessages(existing, incoming, { directHistory = false } = {}) {
    const merged = existing.slice();
    const userMatches = directHistory ? matchDirectUserMessages(existing, incoming) : null;
    const userTimes = directHistory ? [...existing, ...incoming]
      .filter((message) => message.role === 'user').map(getMessageTimestampMs) : [];
    for (const [i, message] of incoming.entries()) {
      const directUser = directHistory && message.role === 'user';
      const directAssistant = directHistory && message.role === 'assistant' && !message.superMasterRun;
      let index;
      if (directUser) {
        index = userMatches.get(i) ?? merged.findIndex((previous) => previous.role === 'user' && sameDirectUserId(previous, message));
      } else if (directAssistant) {
        index = merged.findIndex((previous) => previous.role === 'assistant' && !previous.superMasterRun
          && (previous.messageId && message.messageId ? previous.messageId === message.messageId
            : !previous._nativeHistory && !message._nativeHistory && previous.turnId && previous.turnId === message.turnId));
        if (index < 0) index = matchDirectAssistantMessage(merged, message, userTimes);
      } else {
        index = merged.findIndex((previous) => previous.superMasterRun || message.superMasterRun
          ? isSameMessage(previous, message)
          : previous.messageId && message.messageId && !previous._optimistic && !previous._localSent
            && (!previous._nativeHistory || previous.role === 'assistant')
            ? previous.messageId === message.messageId : isSameMessage(previous, message));
      }
      const previous = merged[index];
      if (index < 0) merged.push(message);
      else if (message.superMasterRun) merged[index] = mergeSuperMasterRunMessage(merged[index], message);
      else if ((directUser || directAssistant) && Boolean(message._nativeHistory) !== Boolean(previous._nativeHistory)) {
        const hub = message._nativeHistory ? previous : message;
        const native = message._nativeHistory ? message : previous;
        merged[index] = mergeAttachmentFields(hub, native);
      } else {
        merged[index] = mergeAttachmentFields(message, previous);
      }
      if (previous && (directUser || directAssistant) && !merged[index]._nativeHistory) {
        const ids = new Set(confirmedNativeMessageIds.get(previous));
        for (const id of confirmedNativeMessageIds.get(message) || []) ids.add(id);
        if (previous._nativeHistory && previous.messageId) ids.add(previous.messageId);
        if (message._nativeHistory && message.messageId) ids.add(message.messageId);
        if (ids.size) confirmedNativeMessageIds.set(merged[index], ids);
      }
    }
    const position = (message) => Date.parse(message._provisionalCollab) || getMessageTimestampMs(message);
    return merged.sort((a, b) => a.seq > 0 && b.seq > 0 ? a.seq - b.seq : position(a) - position(b));
  }

  function reconcileNativeHistory(incoming, directHistory) {
    const available = state.messages.slice().reverse();
    return incoming.slice().reverse().map((message) => {
      if (message.superMasterRun) return message;
      if (directHistory && message.role === 'user') return { ...message, _nativeHistory: true };
      let index = message.messageId ? available.findIndex((previous) => previous.messageId === message.messageId) : -1;
      if (index >= 0) {
        const previous = available.splice(index, 1)[0];
        if (directHistory && message.role === 'assistant' && previous.role === 'assistant' && !previous._nativeHistory) {
          return mergeAttachmentFields({ ...previous, content: message.content }, message);
        }
        return mergeAttachmentFields({ ...previous, ...message }, previous);
      }
      if (directHistory && message.role === 'assistant') return { ...message, _nativeHistory: true };
      if (message.role === 'user') index = available.findIndex((previous) => isSameMessage(previous, message));
      if (message.role === 'assistant' && !state.streamingTurnId && !isRoomSession(getActiveSession())
        && !message.turnId && !getMessageTimestampMs(message)) {
        index = available.findIndex((previous) => !previous.turnId && !getMessageTimestampMs(previous)
          && isSameMessage(previous, message));
      }
      if (index < 0) return { ...message, _nativeHistory: true };
      return mergeAttachmentFields(available.splice(index, 1)[0], message);
    }).reverse();
  }

  function mergeVisibleMessages(incoming, { latestPage = false, directHistory = false } = {}) {
    const paging = state.messagePaging;
    if (!paging.viewingOlder) {
      incoming = latestPage
        ? mergePendingSuperMasterRuns(paging, incoming, incoming[0], null, !paging.hasMore)
        : mergePendingSuperMasterRuns(paging, incoming);
      return mergePagedMessages(state.messages, incoming, { directHistory });
    }
    const ids = new Set(state.messages.map((message) => message.messageId).filter(Boolean));
    const runIds = new Set(state.messages.map((message) => message.superMasterRun?.runId).filter(Boolean));
    const visible = (message) => ids.has(message.messageId) || runIds.has(message.superMasterRun?.runId)
      || (directHistory && message._nativeHistory && state.messages.some((row) =>
        row.role === message.role && confirmedNativeMessageIds.get(row)?.has(message.messageId)));
    const offscreen = incoming.filter((message) => !visible(message));
    if (offscreen.length) paging.hasNewer = true;
    cacheHiddenSuperMasterRuns(paging, offscreen);
    return mergePagedMessages(state.messages, mergePendingSuperMasterRuns(paging, incoming.filter(visible)), { directHistory });
  }

  function mergePendingSuperMasterRuns(paging, incoming, firstMessage, lastMessage, reachedStart = false) {
    if (!paging.pendingRuns?.length) return incoming;
    const runIds = new Set(incoming.map((message) => message.superMasterRun?.runId).filter(Boolean));
    const firstTime = getMessageTimestampMs(firstMessage);
    const lastTime = lastMessage ? getMessageTimestampMs(lastMessage) : Infinity;
    const pending = [];
    paging.pendingRuns = paging.pendingRuns.filter((message) => {
      if (runIds.has(message.superMasterRun.runId)) {
        pending.push(message);
        return false;
      }
      const time = Date.parse(message._provisionalCollab);
      if ((!firstMessage && !lastMessage && !reachedStart) || !Number.isFinite(time)
          || (!reachedStart && (!firstTime || time < firstTime)) || time > lastTime) return true;
      // A page range can make a receipt visible without proving its adjacency.
      pending.push({ ...message, _unplacedCollab: true });
      return false;
    });
    return pending.length ? mergePagedMessages(pending, incoming) : incoming;
  }

  async function loadEarlierMessages() {
    const sessionId = state.activeSessionId;
    const paging = state.messagePaging;
    if (!sessionId || !paging.hasMore || !paging.nextBeforeCursor || paging.loading) return;
    paging.loading = true;
    state.autoScrollPinned = false;
    renderMessages();
    try {
      const data = await api(`/api/sessions/${encodeURIComponent(sessionId)}/messages?limit=60&before=${encodeURIComponent(paging.nextBeforeCursor)}`);
      if (state.activeSessionId !== sessionId || state.messagePaging !== paging) return;
      // Capture after the fetch: the reader may have scrolled while it was in flight.
      const top = els.messages.getBoundingClientRect().top;
      const anchor = Array.from(els.messages.children).find((row) => row.dataset.renderKey?.includes(':message:')
        && row.getBoundingClientRect().bottom > top);
      const anchorEntry = anchor?.firstElementChild?.open && Array.from(anchor.firstElementChild.children).slice(2)
        .find((entry) => {
          const bounds = entry.getBoundingClientRect();
          return bounds.top <= top && bounds.bottom > top;
        });
      const activityKey = anchorEntry || anchor?.matches('.dispatch-notice-row')
        ? activityEntryKey(anchorEntry || anchor) : null;
      const offset = (anchorEntry || anchor)?.getBoundingClientRect().top;
      const previousTop = els.messages.scrollTop;
      const previousHeight = els.messages.scrollHeight;
      const incoming = data.messages || [];
      const active = getActiveSession();
      state.messages = mergePagedMessages(state.messages,
        mergePendingSuperMasterRuns(paging, incoming, incoming[0], state.messages[0] || incoming.at(-1), !data.hasMore),
        { directHistory: !isRoomSession(active) && !active?.isSuperMaster });
      paging.hasMore = Boolean(data.hasMore);
      paging.nextBeforeCursor = data.nextBeforeCursor;
      paging.viewingOlder = true;
      paging.loading = false;
      state.autoScrollPinned = false;
      renderMessages();
      const restored = anchor?.isConnected ? anchor : anchor && Array.from(els.messages.children)
        .find((row) => row.dataset.renderKey === anchor.dataset.renderKey);
      const restoredEntry = activityKey && Array.from(els.messages.querySelectorAll('.sm-collab-body, .dispatch-notice-row'))
        .find((entry) => activityEntryKey(entry) === activityKey);
      const group = restoredEntry && restoredEntry.closest('.sm-collab-card');
      const target = (group && !group.open ? group : restoredEntry) || (anchorEntry ? null : restored);
      els.messages.scrollTop = target
        ? els.messages.scrollTop + target.getBoundingClientRect().top - offset
        : previousTop + els.messages.scrollHeight - previousHeight;
    } catch (error) {
      if (state.activeSessionId === sessionId && state.messagePaging === paging) {
        showTurnRailPreview('加载失败', formatSyncNetworkError(error, '无法加载更早消息，请重试。'), 5000, { tone: 'error' });
      }
    } finally {
      paging.loading = false;
      if (state.activeSessionId === sessionId && state.messagePaging === paging) {
        const button = els.messages.querySelector('[data-message-page="earlier"]');
        if (button) { button.disabled = false; button.textContent = '加载更早消息'; }
      }
    }
  }

  async function loadMessages(sessionId, { isPoll = false } = {}) {
    const paging = state.messagePaging;
    const requestSeq = ++state.loadMessagesSeq;
    await refreshQueue(sessionId);
    if (
      requestSeq !== state.loadMessagesSeq
      || (state.activeSessionId && state.activeSessionId !== sessionId)
      || state.messagePaging !== paging
    ) {
      return;
    }
    const requestStartedAt = Date.now();
    const prevSignature = computeMessagesRenderSignature(state.messages);
    const prevSyncing = state.syncingSessionState;
    const prevLoading = state.loadingSession;
    const prevHasMore = paging.hasMore;
    const prevHasNewer = paging.hasNewer;
    const requestId = paging.requestId = (paging.requestId || 0) + 1;
    const data = await api(`/api/sessions/${encodeURIComponent(sessionId)}/messages?limit=60`);
    if (data.queueSnapshot) serverQueue.accept(data.queueSnapshot, sessionId);
    if (data.session?.queuedTurns) serverQueue.accept({
      sessionId, queuedTurns: data.session.queuedTurns, editLock: data.session.queueEditLock,
      queueVersion: data.session.queueVersion, queueCollapsed: data.session.queueCollapsed,
      queueError: data.session.queueError, queuePaused: data.session.queuePaused || null,
      recoveredTurnIds: data.session.recoveredTurnIds || data.session.queueRecoveredTurns || [],
      recoveryResolutions: data.session.recoveryResolutions || data.session.queueRecoveryResolutions,
      recoveryHandoff: data.session.recoveryHandoff,
    }, sessionId);
    if (
      requestSeq !== state.loadMessagesSeq
      || (state.activeSessionId && state.activeSessionId !== sessionId)
      || state.messagePaging !== paging
      || paging.requestId !== requestId
    ) {
      return;
    }
    let incoming = Array.isArray(data.messages) ? data.messages : [];
    const persisted = state.messages.filter((message) =>
      message.messageId && !message._nativeHistory && !message._optimistic && !message._localSent);
    const known = new Set(persisted.map((message) => message.messageId));
    const oldestIncoming = incoming[0];
    const olderKnown = oldestIncoming && persisted.filter((message) => message.seq > 0 && oldestIncoming.seq > 0
      ? message.seq < oldestIncoming.seq : getMessageTimestampMs(message) < getMessageTimestampMs(oldestIncoming));
    if (!paging.viewingOlder && olderKnown?.length && !known.has(oldestIncoming.messageId)) {
      const anchors = new Set(olderKnown.map((message) => message.messageId));
      let page = data;
      while (page.hasMore && page.nextBeforeCursor && incoming.length < 180
        && !incoming.some((message) => anchors.has(message.messageId))) {
        page = await api(`/api/sessions/${encodeURIComponent(sessionId)}/messages?limit=60&before=${encodeURIComponent(page.nextBeforeCursor)}`);
        if (
          requestSeq !== state.loadMessagesSeq
          || state.activeSessionId !== sessionId
          || state.messagePaging !== paging
          || paging.requestId !== requestId
        ) return;
        incoming = mergePagedMessages(page.messages || [], incoming);
      }
      if (!paging.viewingOlder && !incoming.some((message) => anchors.has(message.messageId))) {
        // A long disconnection opens a contiguous latest window; older rows remain pageable.
        paging.pendingRuns = mergePagedMessages(paging.pendingRuns || [],
          state.messages.filter((message) => message.superMasterRun?.runId));
        state.messages = state.messages.filter((message) => message._optimistic || message._localSent);
        paging.hasMore = Boolean(page.hasMore);
        paging.nextBeforeCursor = page.nextBeforeCursor;
      }
    }
    if (!paging.nextBeforeCursor) {
      paging.hasMore = Boolean(data.hasMore);
      paging.nextBeforeCursor = data.nextBeforeCursor;
    }
    const active = data.session || state.sessions.find((session) => session.sessionId === sessionId);
    state.messages = mergeVisibleMessages(incoming, { latestPage: true, directHistory: active?.kind !== 'room' && !active?.isSuperMaster });
    boundMessageWindow();
    if (data.session) {
      if (state.member?.role === 'owner' && data.session.githubAuthStatuses?.length) getGithubAuth().restoreSession(data.session);
      markSessionRead(data.session.sessionId, {
        dshSessionId: data.session.dshSessionId || '',
        updatedAt: data.session.updatedAt || '',
      });
      renderBackToSourceButton(data.session);
      syncPeerControls(data.session);
      const existing = state.sessions.find((s) => s.sessionId === data.session.sessionId);
      if (existing?.isSuperMaster && String(data.session.updatedAt || '') >= String(existing.updatedAt || '')) {
        rememberSuperMasterTransition(data.session);
      }
      if (!existing) {
        state.sessions.unshift(data.session);
        renderSessions();
      } else {
        if (Array.isArray(data.session.blockedPeerSessionIds)) {
          existing.blockedPeerSessionIds = data.session.blockedPeerSessionIds;
        }
        if (data.session.sourceSessionId) {
          existing.sourceSessionId = data.session.sourceSessionId;
          existing.sourceSessionTitle = data.session.sourceSessionTitle || '';
          existing.sourceTurnId = data.session.sourceTurnId || '';
        }
        let metaChanged = false;
        if (data.session.title && existing.title !== data.session.title) {
          existing.title = data.session.title;
          metaChanged = true;
        }
        if (data.session.updatedAt && existing.updatedAt !== data.session.updatedAt) {
          existing.updatedAt = data.session.updatedAt;
          metaChanged = true;
        }
        if (typeof data.session.busy === 'boolean' && existing.busy !== data.session.busy) {
          existing.busy = data.session.busy;
          metaChanged = true;
        }
        if (typeof data.session.activeTurnCount === 'number' && Number(existing.activeTurnCount || 0) !== data.session.activeTurnCount) {
          existing.activeTurnCount = data.session.activeTurnCount;
          metaChanged = true;
        }
        if (data.session.leadHostId !== undefined) existing.leadHostId = data.session.leadHostId;
        if (data.session.autoSummarizeAll !== undefined) existing.autoSummarizeAll = data.session.autoSummarizeAll;
        existing.activeBatch = data.session.activeBatch || null;
        existing.chainPhase = data.session.chainPhase || '';
        if (data.session.turnRoots) existing.turnRoots = data.session.turnRoots;
        if (metaChanged) {
          renderSessions();
        }
        if (existing.sessionId === state.activeSessionId) {
          renderRoomBatchBanner(existing);
        }
      }
      els.chatTitle.textContent = data.session.title || '新对话';
      if (data.session.hostId && data.session.hostId !== state.selectedHostId) {
        state.selectedHostId = data.session.hostId;
        state.selectedModel = '';
        renderHosts();
      }
    }
    if (state.messages.length > 0 || !data.syncRequested) {
      setSessionLoading(false);
    } else if (!state.wsConnected) {
      // In polling mode, Web PubSub `session.history` frames cannot arrive; stop spinner and retry realtime.
      setSessionLoading(false);
      startFallbackPolling();
      if (!state.wsReconnectTimer && !state.wsQuotaDegraded && state.member) {
        state.wsReconnectTimer = setTimeout(() => {
          state.wsReconnectTimer = null;
          if (state.member && !state.wsConnected) connectRealtime({ preservePolling: true }).catch(() => {});
        }, 2000);
      }
    } else {
      // Waiting briefly for host `session.history` frame over Web PubSub
      setSessionLoading(true, { timeoutMs: 4000 });
    }
    const prunedRoom = pruneCompletedRoomStreams(sessionId, state.messages, {
      session: data.session || state.sessions.find((s) => s.sessionId === sessionId) || null,
      authoritative: Boolean(data.session),
      serverSnapshotAt: requestStartedAt,
    });
    if (prunedRoom) {
      renderStreamingControls();
    }
    let clearedSingleStream = false;
    let recentUserTurnWaiting = false;
    if (state.streamingTurnId) {
      const done = incoming.some(
        (m) => m.turnId === state.streamingTurnId && isTurnTerminalMessage(m),
      );
      if (done) {
        clearSessionStream(sessionId, { preserveTrace: true });
        state.pendingReplyPollUntil = 0;
        clearedSingleStream = true;
        renderStreamingControls();
        if (sessionId === state.activeSessionId) {
          refreshQueue(sessionId);
        }
      }
    } else if (data.session && isRoomSessionBusyOnServer(data.session)) {
      // After a page refresh during a Group Chat batch or lead_summary, state.roomStreams is empty
      // and the last persisted message is a worker's assistant reply — keep polling until server reports idle!
      state.pendingReplyPollUntil = Math.max(state.pendingReplyPollUntil, Date.now() + 90 * 1000);
      startFallbackPolling();
    } else if (data.session && data.session.kind === 'room') {
      state.pendingReplyPollUntil = 0;
    } else if (state.messages.length > 0) {
      // If user returned after a mobile reload/background while the host is still
      // answering their latest message, briefly poll and show a lightweight syncing indicator.
      const last = state.messages[state.messages.length - 1];
      const lastTs = last && last.createdAt ? Date.parse(last.createdAt) : 0;
      const recentUserTurn = Boolean(
        last && last.role === 'user' && Number.isFinite(lastTs) && (Date.now() - lastTs) < 10 * 60 * 1000,
      );
      recentUserTurnWaiting = recentUserTurn;
      if (recentUserTurn) {
        state.pendingReplyPollUntil = Math.max(state.pendingReplyPollUntil, Date.now() + 90 * 1000);
        startFallbackPolling();
        if (data.liveSyncRequested) {
          setSessionSyncing(true, { timeoutMs: 12000, label: '正在同步宿主机最新进度…' });
        }
      } else {
        if (last && last.role === 'assistant') {
          state.pendingReplyPollUntil = 0;
        }
        if (!isPoll && data.liveSyncRequested && state.wsConnected) {
          setSessionSyncing(true, { timeoutMs: 4500, label: '正在同步最新消息…' });
        } else if (!isPoll) {
          setSessionSyncing(false);
        }
      }
    } else {
      setSessionSyncing(false);
    }
    const nextSignature = computeMessagesRenderSignature(state.messages);
    if (
      isPoll
      && nextSignature === prevSignature
      && paging.hasMore === prevHasMore && paging.hasNewer === prevHasNewer
      && !prunedRoom
      && !clearedSingleStream
      && state.syncingSessionState === prevSyncing
      && state.loadingSession === prevLoading
    ) {
      return;
    }
    renderMessages();
  }

  async function createNewSession({ hostId, workspaceId = '', workspaceTitle = '', title = '新对话' } = {}) {
    const targetHostId = hostId || state.selectedHostId;
    if (embedMode) {
      const host = state.hosts.find((entry) => entry.hostId === targetHostId && entry.online);
      if (!host) throw new Error(embedState.emptyReason || '当前仓库没有在线节点。');
      workspaceId = workspaceId || host.workspaceId;
      const workspace = host.workspaceTree.find((entry) => entry.workspaceId === workspaceId);
      if (!workspace) throw new Error('工作区不属于当前站点仓库。');
      workspaceTitle = workspace.title || host.workspaceTitle;
    }
    const data = await api('/api/sessions', {
      method: 'POST',
      body: JSON.stringify({
        hostId: targetHostId,
        title,
        workspaceId,
        workspaceTitle,
      }),
    });
    if (!state.sessions.some((s) => s.sessionId === data.session.sessionId)) {
      state.sessions.unshift(data.session);
    }
    if (workspaceId) {
      setWorkspaceExpanded(`${targetHostId}:${workspaceId}`, true);
    } else {
      setWorkspaceExpanded(`${targetHostId}:__web_loose__`, true);
    }
    await selectSession(data.session.sessionId);
  }

  async function openRoomAgentSession({ hostId, externalSessionId = '', senderName = '', roomTitle = 'Group Chat' }) {
    if (!hostId) return;
    if (!externalSessionId) {
      uncollapseMachineForHost(hostId);
      state.collapsedAgents.delete(hostId);
      state.selectedHostId = hostId;
      renderSessions();
      if (window.innerWidth <= 768) {
        toggleSidebar(true);
      }
      return;
    }
    const host = state.hosts.find((h) => h.hostId === hostId) || null;
    let workspaceId = '';
    let workspaceTitle = '';
    let workspacePath = '';
    if (host && Array.isArray(host.workspaceTree)) {
      for (const ws of host.workspaceTree) {
        const hit = (ws.sessions || []).find((s) => s && s.sessionId === externalSessionId);
        if (hit) {
          workspaceId = ws.workspaceId || '';
          workspaceTitle = ws.title || '';
          workspacePath = ws.path || '';
          break;
        }
      }
    }
    state.selectedHostId = hostId;
    uncollapseMachineForHost(hostId);
    state.collapsedAgents.delete(hostId);
    await openWorkspaceSession({
      hostId,
      workspaceId,
      workspaceTitle,
      workspacePath,
      dshSessionId: externalSessionId,
      title: `${roomTitle} · ${senderName || hostId}`,
    });
  }

  async function openWorkspaceSession({ hostId, workspaceId, workspaceTitle, dshSessionId, title }) {
    if (embedMode && !state.hosts.some((host) => host.hostId === hostId
      && host.workspaceTree.some((workspace) => workspace.workspaceId === workspaceId))) {
      throw new Error('工作区不属于当前站点仓库。');
    }
    state.messages = [];
    els.chatTitle.textContent = title || '未命名';
    setSessionLoading(true, { timeoutMs: 6000 });
    renderMessages();
    const data = await api('/api/sessions', {
      method: 'POST',
      body: JSON.stringify({
        hostId,
        workspaceId,
        workspaceTitle,
        dshSessionId,
        title: title || '未命名',
      }),
    });
    if (!state.sessions.some((s) => s.sessionId === data.session.sessionId)) {
      state.sessions.unshift(data.session);
    }
    if (workspaceId) {
      setWorkspaceExpanded(`${hostId}:${workspaceId}`, true);
    }
    await selectSession(data.session.sessionId);
  }

  const SKIP_FOLDER_SEGMENTS = new Set(['.git', 'node_modules', '__pycache__', '.DS_Store', 'Thumbs.db']);
  const MAX_TURN_ATTACHMENTS = 50;

  function shouldSkipFolderFile(file) {
    const rel = String(file.webkitRelativePath || file.name || '').replace(/\\/g, '/');
    const parts = rel.split('/');
    return parts.some((p) => SKIP_FOLDER_SEGMENTS.has(p));
  }

  function allocateUniqueAttachmentFile(file, usedLowerSet) {
    const originalPath = String(file.webkitRelativePath || file.name).replace(/\\/g, '/');
    const slash = originalPath.lastIndexOf('/');
    const directory = originalPath.slice(0, slash + 1);
    const basename = originalPath.slice(slash + 1);
    const dot = basename.lastIndexOf('.');
    const stem = dot > 0 ? basename.slice(0, dot) : basename;
    const ext = dot > 0 ? basename.slice(dot) : '';
    let candidate = originalPath;
    for (let suffix = 2; usedLowerSet.has(candidate.toLowerCase()); suffix += 1) {
      candidate = `${directory}${stem}-${suffix}${ext}`;
    }
    usedLowerSet.add(candidate.toLowerCase());
    return {
      file: candidate === originalPath ? file : new File([file], candidate.slice(directory.length), {
        type: file.type,
        lastModified: file.lastModified,
      }),
      relativePath: file.webkitRelativePath ? candidate : '',
    };
  }

  async function uploadFile(file, relativePath = file.webkitRelativePath || '') {
    const presign = await api('/api/attachments/presign', {
      method: 'POST',
      body: JSON.stringify({
        filename: file.name,
        mime: file.type || '',
        size: file.size,
        relativePath,
      }),
    });

    if (presign && presign.mode === 'sas' && presign.uploadUrl) {
      const putRes = await fetch(presign.uploadUrl, {
        method: 'PUT',
        headers: presign.headers || {
          'x-ms-blob-type': 'BlockBlob',
          'Content-Type': presign.mime || file.type || 'application/octet-stream',
        },
        body: file,
      });
      if (!putRes.ok) {
        throw new Error(`直传存储失败（HTTP ${putRes.status}），请确认 Blob CORS 已配置。`);
      }
      return {
        attachmentId: presign.attachmentId,
        blobKey: presign.blobKey,
        filename: presign.filename,
        relativePath: presign.relativePath || '',
        mime: presign.mime,
        size: presign.size,
        url: presign.url,
      };
    }

    const buf = await file.arrayBuffer();
    const bytes = new Uint8Array(buf);
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    const dataBase64 = btoa(binary);
    return api('/api/attachments', {
      method: 'POST',
      body: JSON.stringify({
        filename: file.name,
        mime: file.type || 'application/octet-stream',
        relativePath,
        dataBase64,
      }),
    });
  }

  async function handleSelectedFiles(rawFiles, { isFolder = false } = {}) {
    const filtered = isFolder
      ? rawFiles.filter((f) => f && f.size > 0 && !shouldSkipFolderFile(f))
      : rawFiles.filter((f) => f && f.size > 0);
    const availableSlots = Math.max(0, MAX_TURN_ATTACHMENTS - state.pendingAttachments.length);
    const batch = filtered.slice(0, availableSlots);
    const skippedCount = filtered.length - batch.length;
    const errors = [];
    const usedLowerSet = new Set(state.pendingAttachments.map((att) => (
      String(att.relativePath || att.filename).replace(/\\/g, '/').toLowerCase()
    )));
    // Reserve the entire batch before awaiting uploads, including concurrent paste events.
    const staged = batch.map((originalFile) => {
      const { file, relativePath } = allocateUniqueAttachmentFile(originalFile, usedLowerSet);
      const placeholder = {
        filename: file.name,
        relativePath,
        uploading: true,
      };
      state.pendingAttachments.push(placeholder);
      return { file, relativePath, placeholder };
    });
    renderPendingAttachments();

    for (const { file, relativePath, placeholder } of staged) {
      try {
        const uploaded = await uploadFile(file, relativePath);
        const idx = state.pendingAttachments.indexOf(placeholder);
        if (idx >= 0) state.pendingAttachments[idx] = uploaded;
      } catch (err) {
        const idx = state.pendingAttachments.indexOf(placeholder);
        if (idx >= 0) state.pendingAttachments.splice(idx, 1);
        errors.push(`${relativePath || file.name}: ${err.message}`);
      }
      renderPendingAttachments();
    }

    if (skippedCount > 0) {
      errors.push(`单次最多附加 ${MAX_TURN_ATTACHMENTS} 个文件，已跳过其余 ${skippedCount} 个（建议打包为 .zip 上传）。`);
    }
    if (errors.length > 0) {
      alert(`部分文件未上传：\n${errors.slice(0, 5).join('\n')}${errors.length > 5 ? `\n…等共 ${errors.length} 条` : ''}`);
    }
  }

  async function bootstrap() {
    showBootLoading('正在连接 Agent Hub…');
    if (embedMode) return bootstrapEmbed();
    const params = new URLSearchParams(window.location.search);
    const sessionParam = params.get('session') || '';
    const gameParam = (params.get('game') || '').trim();
    const msgParam = params.get('msg') || '';
    const turnParam = params.get('turn') || '';
    const inviteParam = params.get('invite');
    const qrLoginParam = params.get('qrlogin');
    let me;
    try {
      me = await api('/api/auth/me', { timeoutMs: 12000 });
    } catch (firstErr) {
      const retryable = firstErr && (
        firstErr.code === 'TIMEOUT'
        || !firstErr.status
        || firstErr.status >= 500
      );
      if (!retryable) throw firstErr;
      showBootLoading('服务正在冷启动，正在自动重试…');
      await new Promise((r) => setTimeout(r, 1500));
      me = await api('/api/auth/me', { timeoutMs: 15000 });
    }
    if (me.authConfig) {
      state.authConfig = me.authConfig;
    }
    if (me.systemDefaults) applyDefaultExecutionMode(me.systemDefaults.executionMode);
    if (inviteParam) {
      await initInviteFlow(inviteParam);
      return;
    }
    if (!me.authenticated || !me.member) {
      if (qrLoginParam && els.githubLoginBtn) {
        els.githubLoginBtn.href = `/.auth/login/github?post_login_redirect_uri=${encodeURIComponent(`/?qrlogin=${qrLoginParam}`)}`;
      } else if (gameParam && els.githubLoginBtn) {
        const redirParams = new URLSearchParams({ game: gameParam });
        els.githubLoginBtn.href = `/.auth/login/github?post_login_redirect_uri=${encodeURIComponent(`/?${redirParams.toString()}`)}`;
      } else if (sessionParam && els.githubLoginBtn) {
        const redirParams = new URLSearchParams({ session: sessionParam });
        if (msgParam) redirParams.set('msg', msgParam);
        if (turnParam) redirParams.set('turn', turnParam);
        els.githubLoginBtn.href = `/.auth/login/github?post_login_redirect_uri=${encodeURIComponent(`/?${redirParams.toString()}`)}`;
      }
      showLogin(false);
      if (qrLoginParam) {
        els.loginError.textContent = '请先用本机 Passkey 登录手机端，登录后将自动弹出电脑扫码确认页。';
        els.loginError.classList.remove('hidden');
      }
      return;
    }
    state.member = me.member;
    state.authMethod = me.authMethod || 'cookie';
    loadMemberTheme(me.member);
    renderThemeCopy();
    if (qrLoginParam) {
      await initQrApproveFlow(qrLoginParam, me.member);
      return;
    }
    els.devicesBtn.classList.remove('hidden');
    renderExecutionModes();
    showApp();
    if (msgParam || turnParam) {
      state.pendingScrollMessageId = msgParam;
      state.pendingScrollTurnId = turnParam;
    }
    await loadHosts();
    if (gameParam) {
      await loadSessions('', { skipAutoSelect: true });
      if (gameParam === 'lobby') {
        await openGameRoomLobby();
      } else {
        await openGameMatch(gameParam);
      }
    } else {
      await loadSessions(sessionParam);
    }
    if (!state.ws) {
      await connectRealtime();
    }
    if (!state.hostPollTimer) {
      state.hostPollTimer = setInterval(() => {
        if (document.visibilityState === 'visible' && state.member) {
          loadHosts().catch(() => {});
          refreshSessionsStatus().catch(() => {});
        }
      }, 15000);
    }
    if (state.hostRefreshTimer) {
      clearInterval(state.hostRefreshTimer);
      state.hostRefreshTimer = null;
    }
  }

  if (els.themeSelect) {
    els.themeSelect.addEventListener('change', () => {
      applyTheme(els.themeSelect.value, true);
    });
  }

  // Event listeners
  els.passkeyLoginBtn.addEventListener('click', async () => {
    els.loginError.classList.add('hidden');
    els.passkeyLoginBtn.disabled = true;
    try {
      await loginWithPasskey({ onStage: setPasskeyStage });
      setPasskeyStage('success', '验证通过，正在进入…');
      await new Promise((r) => setTimeout(r, 420));
      if (els.loginCard) els.loginCard.classList.add('auth-leaving');
      await new Promise((r) => setTimeout(r, 220));
      await bootstrap();
    } catch (err) {
      setPasskeyStage('error', '未完成验证');
      const rawMsg = (err && err.message) || 'Passkey 登录失败，请重试。';
      const isUnsupported = /Resident credentials|allowCredentials|not supported|NotSupportedError/i.test(rawMsg);
      els.loginError.textContent = isUnsupported
        ? '当前电脑/浏览器暂不支持本机 Passkey，请直接点击下方「手机扫码登录」用手机授权进入。'
        : rawMsg;
      els.loginError.classList.remove('hidden');
    } finally {
      els.passkeyLoginBtn.disabled = false;
    }
  });

  if (els.qrLoginBtn) {
    els.qrLoginBtn.addEventListener('click', () => startQrLoginFlow());
  }
  if (els.qrLoginRefreshBtn) {
    els.qrLoginRefreshBtn.addEventListener('click', () => startQrLoginFlow());
  }
  if (els.qrLoginBackBtn) {
    els.qrLoginBackBtn.addEventListener('click', () => showLogin('standard'));
  }

  async function submitQrDecision(approve) {
    if (!activeQrApproveToken) return;
    els.qrApproveError.classList.add('hidden');
    els.qrApproveConfirmBtn.disabled = true;
    els.qrApproveRejectBtn.disabled = true;
    try {
      await api('/api/auth/qr-login/approve', {
        method: 'POST',
        body: JSON.stringify({ token: activeQrApproveToken, approve }),
      });
      els.qrApproveActions.classList.add('hidden');
      els.qrApproveSubtitle.textContent = approve
        ? '已授权电脑登录！电脑将在 2 秒内自动进入。'
        : '已拒绝本次电脑登录请求。';
      clearQrLoginQuery();
    } catch (err) {
      els.qrApproveError.textContent = err.message || '操作失败，请重试。';
      els.qrApproveError.classList.remove('hidden');
    } finally {
      els.qrApproveConfirmBtn.disabled = false;
      els.qrApproveRejectBtn.disabled = false;
    }
  }

  if (els.qrApproveConfirmBtn) {
    els.qrApproveConfirmBtn.addEventListener('click', () => submitQrDecision(true));
  }
  if (els.qrApproveRejectBtn) {
    els.qrApproveRejectBtn.addEventListener('click', () => submitQrDecision(false));
  }
  if (els.qrApproveDoneBtn) {
    els.qrApproveDoneBtn.addEventListener('click', () => {
      clearQrLoginQuery();
      bootstrap();
    });
  }

  els.inviteBindBtn.addEventListener('click', async () => {
    if (!state.inviteToken) return;
    els.inviteError.classList.add('hidden');
    els.inviteBindBtn.disabled = true;
    try {
      await registerPasskey({
        inviteToken: state.inviteToken,
        deviceLabel: els.inviteDeviceInput.value.trim(),
        onStage: setPasskeyStage,
      });
      setPasskeyStage('success', '绑定成功，正在进入…');
      await new Promise((r) => setTimeout(r, 460));
      if (els.loginCard) els.loginCard.classList.add('auth-leaving');
      await new Promise((r) => setTimeout(r, 220));
      clearInviteQuery();
      await bootstrap();
    } catch (err) {
      setPasskeyStage('error', '绑定未完成');
      els.inviteError.textContent = err.message || '绑定失败，请重试。';
      els.inviteError.classList.remove('hidden');
    } finally {
      els.inviteBindBtn.disabled = false;
    }
  });

  els.inviteBackBtn.addEventListener('click', () => {
    clearInviteQuery();
    showLogin(false);
  });

  if (els.backToSourceBtn) {
    els.backToSourceBtn.addEventListener('click', async () => {
      const active = getActiveSession();
      if (!active || !active.sourceSessionId) return;
      state.pendingScrollTurnId = active.sourceTurnId || '';
      if (!state.sessions.some((s) => s.sessionId === active.sourceSessionId)) {
        await loadSessions().catch(() => {});
      }
      await selectSession(active.sourceSessionId);
      maybeScrollToPendingTurn();
    });
  }

  if (els.locateSessionBtn) {
    els.locateSessionBtn.addEventListener('click', () => {
      revealActiveSession({ openMobileSidebar: true, flash: true });
    });
  }

  function syncPeerControls(session) {
    const active = session || getActiveSession();
    const sid = (active && active.sessionId) || state.activeSessionId || '';
    const hasSession = Boolean(sid);
    const isSm = Boolean(active && active.isSuperMaster);
    if (els.copySessionIdBtn) {
      els.copySessionIdBtn.classList.toggle('hidden', !hasSession || isSm);
    }
    if (els.locateSessionBtn) {
      els.locateSessionBtn.classList.toggle('hidden', !hasSession || isSm);
    }
    if (els.roomRenameBtn && isSm) {
      els.roomRenameBtn.classList.add('hidden');
    }
  }

  if (els.copySessionIdBtn) {
    els.copySessionIdBtn.addEventListener('click', async () => {
      const sid = state.activeSessionId;
      if (!sid) return;
      let copied = false;
      try {
        await navigator.clipboard.writeText(sid);
        copied = true;
      } catch {}
      if (copied) {
        els.copySessionIdBtn.classList.add('copied');
        if (els.copySessionIdLabel) els.copySessionIdLabel.textContent = '已复制';
        setTimeout(() => {
          els.copySessionIdBtn.classList.remove('copied');
          if (els.copySessionIdLabel) els.copySessionIdLabel.textContent = '复制 ID';
        }, 2000);
      } else {
        window.prompt('复制当前会话 Session ID（在另一会话中使用 /peer <ID> <消息> 发送）：', sid);
      }
    });
  }

  if (els.shareSessionBtn) {
    els.shareSessionBtn.addEventListener('click', async () => {
      if (!state.activeSessionId) return;
      els.shareSessionBtn.disabled = true;
      try {
        const res = await api(`/api/sessions/${encodeURIComponent(state.activeSessionId)}/share`, {
          method: 'POST',
          body: JSON.stringify({}),
        });
        const shareUrl = res.shareUrl || `${window.location.origin}/?session=${encodeURIComponent(state.activeSessionId)}`;
        let copied = false;
        try {
          await navigator.clipboard.writeText(shareUrl);
          copied = true;
        } catch {}
        if (copied) {
          els.shareSessionBtn.classList.add('copied');
          if (els.shareBtnLabel) els.shareBtnLabel.textContent = '已复制';
          setTimeout(() => {
            els.shareSessionBtn.classList.remove('copied');
            if (els.shareBtnLabel) els.shareBtnLabel.textContent = '分享';
          }, 2200);
        } else {
          window.prompt('复制会话链接（仅限有权限的已登录成员打开）：', shareUrl);
        }
      } catch (err) {
        alert(`生成会话链接失败：${err.message}`);
      } finally {
        els.shareSessionBtn.disabled = false;
      }
    });
  }

  if (els.hostUpdateRemoteBtn) {
    els.hostUpdateRemoteBtn.addEventListener('click', async () => {
      const targetId = els.hostUpdateRemoteBtn.dataset.targetHostId;
      if (!targetId) return;
      els.hostUpdateRemoteBtn.disabled = true;
      els.hostUpdateRemoteBtn.textContent = '下发中…';
      try {
        const res = await api(`/api/hosts/${encodeURIComponent(targetId)}/update`, { method: 'POST' });
        els.hostUpdateRemoteBtn.textContent = res && res.dispatched ? '已下发，等待重启' : '已请求';
        setTimeout(() => { loadHosts().catch(() => {}); }, 4000);
      } catch (err) {
        els.hostUpdateRemoteBtn.textContent = '立即远程升级';
        els.hostUpdateRemoteBtn.disabled = false;
        alert(`远程升级下发失败：${err.message}`);
      }
    });
  }
  if (els.hostUpdatePeerBtn) {
    els.hostUpdatePeerBtn.addEventListener('click', async () => {
      const targetId = els.hostUpdatePeerBtn.dataset.targetHostId;
      const helperId = els.hostUpdatePeerBtn.dataset.helperHostId;
      const targetHost = state.hosts.find((h) => h.hostId === targetId);
      const helperHost = state.hosts.find((h) => h.hostId === helperId);
      if (!targetHost || !helperHost) return;
      els.hostUpdatePeerBtn.disabled = true;
      try {
        state.selectedHostId = helperHost.hostId;
        renderHosts();
        await createNewSession({
          hostId: helperHost.hostId,
          title: `升级「${targetHost.displayName || targetHost.hostId}」`,
        });
        await dispatchTurn({
          prompt: buildPeerUpgradePrompt(targetHost),
          attachments: [],
          deliveryMode: 'normal',
        });
      } catch (err) {
        alert(`发起同机互助升级失败：${err.message}`);
      } finally {
        els.hostUpdatePeerBtn.disabled = false;
      }
    });
  }
  if (els.hostUpdateGuideBtn) {
    els.hostUpdateGuideBtn.addEventListener('click', () => {
      const hostId = els.hostUpdateGuideBtn.dataset.hostId || state.selectedHostId;
      const targetHost = state.hosts.find((h) => h.hostId === hostId) || state.hosts.find((h) => h.updateAvailable);
      if (targetHost) {
        openHostUpdateModal(targetHost);
      } else {
        switchAdminTab('agents');
        openAdminModal();
      }
    });
  }
  if (els.hostUpdateModalClose) {
    els.hostUpdateModalClose.addEventListener('click', () => closeHostUpdateModal());
  }
  if (els.hostUpdateModal) {
    els.hostUpdateModal.addEventListener('click', (e) => {
      if (e.target === els.hostUpdateModal) closeHostUpdateModal();
    });
  }
  const bindHostUpdateCopy = (btn, defaultLabel) => {
    if (!btn) return;
    btn.addEventListener('click', async () => {
      const text = btn.dataset.copyText || '';
      if (!text) return;
      try {
        await navigator.clipboard.writeText(text);
        btn.textContent = '已复制 ✓';
        setTimeout(() => { btn.textContent = defaultLabel; }, 1800);
      } catch {
        window.prompt('复制以下内容：', text);
      }
    });
  };
  bindHostUpdateCopy(els.hostUpdateCopyCmdBtn, '复制升级命令');
  bindHostUpdateCopy(els.hostUpdateCopyPromptBtn, '复制给该机 Agent 的指令');
  if (els.hostUpdateDismissBtn) {
    els.hostUpdateDismissBtn.addEventListener('click', () => {
      const key = els.hostUpdateBanner && els.hostUpdateBanner.dataset.dismissKey;
      if (key) state.dismissedHostUpdates.add(key);
      if (els.hostUpdateBanner) els.hostUpdateBanner.classList.add('hidden');
    });
  }

  els.devicesBtn.addEventListener('click', () => openAdminModal());
  els.adminModalClose.addEventListener('click', () => closeAdminModal());
  els.adminModal.addEventListener('click', (e) => {
    if (e.target === els.adminModal) closeAdminModal();
  });
  if (els.tabBtnAppearance) {
    els.tabBtnAppearance.addEventListener('click', () => switchAdminTab('appearance'));
  }
  els.tabBtnAgents.addEventListener('click', () => switchAdminTab('agents'));
  els.tabBtnPasskeys.addEventListener('click', () => switchAdminTab('passkeys'));
  els.adminAgentShortcuts.addEventListener('click', (event) => {
    const link = event.target.closest('a');
    if (!link) return;
    event.preventDefault();
    const target = document.getElementById(link.hash.slice(1));
    if (state.member?.role !== 'owner' || !target || target.classList.contains('hidden')) return;
    target.focus({ preventScroll: true });
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    target.scrollIntoView({ behavior: reducedMotion ? 'instant' : 'smooth', block: 'start' });
  });

  els.agentCreateBtn.addEventListener('click', async () => {
    els.adminError.classList.add('hidden');
    const displayName = els.agentNameInput.value.trim();
    if (!displayName) {
      els.adminError.textContent = '请填写 Agent 名称（例如：家里 DSH 助手）。';
      els.adminError.classList.remove('hidden');
      return;
    }
    const checkedMembers = Array.from(
      els.agentMembersChecks.querySelectorAll('input[type="checkbox"]:checked'),
    ).map((el) => el.value);
    const allowedMembers = ['owner', ...checkedMembers];

    els.agentCreateBtn.disabled = true;
    try {
      const res = await api('/api/agents/manage', {
        method: 'POST',
        body: JSON.stringify({
          displayName,
          agentId: els.agentIdInput.value.trim(),
          adapterType: els.agentTypeSelect.value,
          allowedMembers,
        }),
      });
      els.agentNameInput.value = '';
      els.agentIdInput.value = '';
      showAgentTokenBox(`已创建「${res.agent.displayName}」（直接复制发给新机器 Agent）`, res.setupCommand, res.agentPrompt);
      await Promise.all([loadAdminAgents(), loadHosts()]);
    } catch (err) {
      els.adminError.textContent = err.message;
      els.adminError.classList.remove('hidden');
    } finally {
      els.agentCreateBtn.disabled = false;
    }
  });

  if (els.agentCopyPromptBtn) {
    els.agentCopyPromptBtn.addEventListener('click', async () => {
      const text = (els.agentPromptCmd && els.agentPromptCmd.textContent) || '';
      if (!text) return;
      try {
        await navigator.clipboard.writeText(text);
        els.agentCopyPromptBtn.textContent = '已复制 ✓';
        setTimeout(() => {
          els.agentCopyPromptBtn.textContent = '复制给 Agent';
        }, 2000);
      } catch {
        els.adminError.textContent = '复制失败，请手动选中上方指令复制。';
        els.adminError.classList.remove('hidden');
      }
    });
  }

  els.agentCopyCmdBtn.addEventListener('click', async () => {
    const cmd = els.agentSetupCmd.textContent || '';
    if (!cmd) return;
    try {
      await navigator.clipboard.writeText(cmd);
      els.agentCopyCmdBtn.textContent = '已复制 ✓';
      setTimeout(() => {
        els.agentCopyCmdBtn.textContent = '复制命令';
      }, 2000);
    } catch {
      els.adminError.textContent = '复制失败，请手动选中上方命令复制。';
      els.adminError.classList.remove('hidden');
    }
  });

  els.adminGenQrBtn.addEventListener('click', async () => {
    els.adminError.classList.add('hidden');
    els.adminGenQrBtn.disabled = true;
    try {
      const res = await api('/api/auth/invites', {
        method: 'POST',
        body: JSON.stringify({
          memberId: els.adminMemberSelect.value,
          deviceLabel: els.adminDeviceLabel.value.trim(),
        }),
      });
      state.lastInviteUrl = res.inviteUrl;
      els.adminQrBox.textContent = '';
      if (window.HubQR && typeof window.HubQR.renderQrSvg === 'function') {
        els.adminQrBox.appendChild(window.HubQR.renderQrSvg(res.inviteUrl, { pixelSize: 220 }));
      }
      els.adminQrResult.classList.remove('hidden');
      startQrCountdown(res.expiresAt, res.displayName);
    } catch (err) {
      els.adminError.textContent = err.message;
      els.adminError.classList.remove('hidden');
    } finally {
      els.adminGenQrBtn.disabled = false;
    }
  });

  els.adminCopyLinkBtn.addEventListener('click', async () => {
    if (!state.lastInviteUrl) return;
    try {
      await navigator.clipboard.writeText(state.lastInviteUrl);
      els.adminCopyLinkBtn.textContent = '已复制链接 ✓';
      setTimeout(() => {
        els.adminCopyLinkBtn.textContent = '复制绑定链接';
      }, 2000);
    } catch {
      els.adminError.textContent = `请手动复制：${state.lastInviteUrl}`;
      els.adminError.classList.remove('hidden');
    }
  });

  els.bindSelfPasskeyBtn.addEventListener('click', async () => {
    els.adminError.classList.add('hidden');
    els.bindSelfPasskeyBtn.disabled = true;
    try {
      await registerPasskey({ deviceLabel: `${state.member.displayName}的当前设备` });
      await loadAdminOverview();
    } catch (err) {
      els.adminError.textContent = err.message;
      els.adminError.classList.remove('hidden');
    } finally {
      els.bindSelfPasskeyBtn.disabled = false;
    }
  });

  els.loginForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    els.loginError.classList.add('hidden');
    try {
      await api('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ passcode: els.passcodeInput.value }),
      });
      els.passcodeInput.value = '';
      await bootstrap();
    } catch (err) {
      els.loginError.textContent = err.message;
      els.loginError.classList.remove('hidden');
    }
  });

  els.logoutBtn.addEventListener('click', async () => {
    const wasGithub = state.authMethod === 'github';
    await api('/api/auth/logout', { method: 'POST' }).catch(() => {});
    state.member = null;
    currentFavorites();
    els.sessionList.replaceChildren();
    state.authMethod = null;
    state.sessions = [];
    state.activeSessionId = null;
    state.messages = [];
    if (els.promptInput) {
      els.promptInput.value = '';
      autoResizePrompt();
      syncComposerActionButtons();
    }
    if (wasGithub) {
      window.location.href = '/.auth/logout?post_logout_redirect_uri=/';
      return;
    }
    showLogin(false);
  });

  window.addEventListener('offline', () => {
    if (embedMode || !state.member) return;
    invalidateFavoriteAccess(currentFavorites(), '');
    renderSessions();
  });
  window.addEventListener('online', () => { if (!embedMode && state.member) refreshSessionsStatus().catch(() => {}); });

  renderSidebarChrome();
  document.getElementById('sidebar-language-btn').addEventListener('click', () => {
    const locale = window.SidebarI18n.getLanguage() === 'en' ? 'zh-CN' : 'en';
    window.SidebarI18n.setLanguage(locale);
    renderSidebarChrome();
    renderSessions();
  });
  els.menuBtn.addEventListener('click', () => toggleSidebar(!els.sidebar.classList.contains('open')));
  els.sidebarBackdrop.addEventListener('click', () => toggleSidebar(false));
  if (els.sidebarCloseBtn) {
    els.sidebarCloseBtn.addEventListener('click', () => toggleSidebar(false));
  }
  if (els.sidebarReorderBtn) {
    els.sidebarReorderBtn.addEventListener('click', () => toggleSidebarReorderMode());
  }
  if (els.sidebarFoldAllBtn) {
    els.sidebarFoldAllBtn.addEventListener('click', () => toggleAllWorkspaces());
  }

  els.modelSelect.addEventListener('change', () => {
    state.selectedModel = els.modelSelect.value;
    updateModelSelectLabel();
    try {
      localStorage.setItem(`web_agent_hub_model:${state.selectedHostId}`, state.selectedModel);
    } catch {}
  });

  els.attachBtn.addEventListener('click', () => els.fileInput.click());
  els.fileInput.addEventListener('change', async () => {
    const files = Array.from(els.fileInput.files || []);
    els.fileInput.value = '';
    await handleSelectedFiles(files, { isFolder: false });
  });

  if (els.folderBtn && els.folderInput) {
    els.folderBtn.addEventListener('click', () => {
      closeComposerMenu(els.composerMoreBtn, els.composerMoreMenu, true);
      els.folderInput.click();
    });
    els.folderInput.addEventListener('change', async () => {
      const files = Array.from(els.folderInput.files || []);
      els.folderInput.value = '';
      await handleSelectedFiles(files, { isFolder: true });
    });
  }

  if (els.mcpSettingsBtn) {
    els.mcpSettingsBtn.addEventListener('click', () => {
      closeComposerMenu(els.composerMoreBtn, els.composerMoreMenu);
      openMcpSettingsModal(els.composerMoreBtn);
    });
  }
  if (els.mcpSettingsClose) {
    els.mcpSettingsClose.addEventListener('click', closeMcpSettingsModal);
  }
  if (els.mcpSettingsRefreshBtn) {
    els.mcpSettingsRefreshBtn.addEventListener('click', refreshMcpSettings);
  }
  if (els.mcpSettingsModal) {
    els.mcpSettingsModal.addEventListener('click', (e) => {
      if (e.target === els.mcpSettingsModal) closeMcpSettingsModal();
    });
  }
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && state.mcpSettingsModalOpen) {
      e.preventDefault();
      closeMcpSettingsModal();
    }
  });

  const isCoarsePointer = () => Boolean(window.matchMedia && window.matchMedia('(pointer: coarse)').matches);

  function syncPromptPlaceholder() {
    if (!els.promptInput) return;
    const compact = isCoarsePointer() || window.innerWidth <= 768;
    els.promptInput.placeholder = compact
      ? '输入消息…'
      : '输入消息，支持拖拽或 Ctrl+V 粘贴文件/截图…（Enter 发送 · Shift+Enter 换行）';
  }
  syncPromptPlaceholder();
  window.addEventListener('resize', syncPromptPlaceholder, { passive: true });

  // Desktop resizable sidebar drawer (persisted to localStorage; double-click to reset)
  (() => {
    const STORAGE_KEY = 'web_agent_hub_sidebar_width';
    const DEFAULT_W = 288;
    const MIN_W = 220;
    const MAX_W = 520;
    const clampW = (val) => {
      const maxByViewport = Math.max(MIN_W, Math.min(MAX_W, Math.floor(window.innerWidth * 0.5)));
      return Math.max(MIN_W, Math.min(maxByViewport, Math.round(val)));
    };
    const applyWidth = (w, persist = false) => {
      const clamped = clampW(w);
      document.documentElement.style.setProperty('--sidebar-width', `${clamped}px`);
      if (persist) {
        try { localStorage.setItem(STORAGE_KEY, String(clamped)); } catch {}
      }
    };
    try {
      const saved = Number(localStorage.getItem(STORAGE_KEY));
      if (Number.isFinite(saved) && saved >= MIN_W) {
        applyWidth(saved, false);
      }
    } catch {}

    const resizer = els.sidebarResizer;
    if (!resizer) return;
    let dragging = false;
    let lastW = DEFAULT_W;

    resizer.addEventListener('pointerdown', (e) => {
      if (window.innerWidth <= 768 || e.button !== 0) return;
      dragging = true;
      document.body.classList.add('is-resizing-sidebar');
      try { resizer.setPointerCapture(e.pointerId); } catch {}
      e.preventDefault();
    });

    resizer.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      lastW = clampW(e.clientX);
      applyWidth(lastW, false);
    });

    const endDrag = (e) => {
      if (!dragging) return;
      dragging = false;
      document.body.classList.remove('is-resizing-sidebar');
      try { resizer.releasePointerCapture(e.pointerId); } catch {}
      applyWidth(lastW, true);
    };
    resizer.addEventListener('pointerup', endDrag);
    resizer.addEventListener('pointercancel', endDrag);

    resizer.addEventListener('dblclick', () => {
      applyWidth(DEFAULT_W, true);
    });
  })();

  if (els.messages) {
    els.messages.addEventListener('scroll', () => {
      if (!turnRailScrollRaf) {
        turnRailScrollRaf = requestAnimationFrame(() => {
          turnRailScrollRaf = 0;
          syncActiveTurnRailTick();
        });
      }
      if (state.isProgrammaticScroll) return;
      state.autoScrollPinned = isNearMessageBottom(64);
    }, { passive: true });
  }

  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', () => {
      if (!els.messages) return;
      const distFromBottom = els.messages.scrollHeight - els.messages.scrollTop - els.messages.clientHeight;
      if (distFromBottom < 120) {
        els.messages.scrollTop = els.messages.scrollHeight;
      }
    });
  }

  function autoResizePrompt() {
    const maxH = window.innerWidth <= 768 ? 132 : 160;
    els.promptInput.style.height = 'auto';
    const nextHeight = Math.min(els.promptInput.scrollHeight, maxH);
    els.promptInput.style.height = `${nextHeight}px`;
    els.promptInput.style.overflowY = els.promptInput.scrollHeight > maxH ? 'auto' : 'hidden';
  }

  els.promptInput.addEventListener('input', () => {
    if (state.pendingComposerSteer?.sessionId === state.activeSessionId) state.pendingComposerSteer = null;
    autoResizePrompt();
    saveDraft(state.activeSessionId, els.promptInput.value);
    syncComposerActionButtons();
    renderMentionPopover();
  });
  els.promptInput.addEventListener('keydown', (e) => {
    if (e.key === 'Tab' && els.mentionPopover && !els.mentionPopover.classList.contains('hidden')) {
      const firstBtn = els.mentionPopover.querySelector('.mention-item');
      if (firstBtn) {
        e.preventDefault();
        firstBtn.click();
      }
    }
  });
  els.promptInput.addEventListener('keyup', renderMentionPopover);
  els.promptInput.addEventListener('click', renderMentionPopover);

  if (els.roomRenameBtn) {
    els.roomRenameBtn.addEventListener('click', () => {
      const active = getActiveSession();
      if (!active) return;
      if (isRoomSession(active)) openRoomModal(active, { focusTitle: true });
      else openSessionRenameModal(active);
    });
  }
  if (els.sessionRenameClose) els.sessionRenameClose.addEventListener('click', closeSessionRenameModal);
  if (els.sessionRenameCancel) els.sessionRenameCancel.addEventListener('click', closeSessionRenameModal);
  if (els.sessionRenameSave) els.sessionRenameSave.addEventListener('click', () => { saveSessionRename().catch(() => {}); });
  if (els.sessionRenameModal) {
    els.sessionRenameModal.addEventListener('click', (e) => {
      if (e.target === els.sessionRenameModal) closeSessionRenameModal();
    });
  }
  if (els.sessionRenameInput) {
    els.sessionRenameInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && els.sessionRenameSave && !els.sessionRenameSave.disabled) {
        e.preventDefault();
        saveSessionRename().catch(() => {});
      } else if (e.key === 'Escape') {
        e.preventDefault();
        closeSessionRenameModal();
      }
    });
  }
  if (els.roomTitleInput) {
    els.roomTitleInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && els.roomSaveBtn && !els.roomSaveBtn.disabled) {
        e.preventDefault();
        els.roomSaveBtn.click();
      }
    });
  }
  if (els.roomMembersBtn) {
    els.roomMembersBtn.addEventListener('click', () => {
      const active = getActiveSession();
      if (isRoomSession(active)) openRoomModal(active);
    });
  }
  if (els.roomModalClose) els.roomModalClose.addEventListener('click', closeRoomModal);
  function randomizeRoomMemberModels() {
    if (!els.roomAgentsChecks) return;
    const checkedIds = Array.from(els.roomAgentsChecks.querySelectorAll('input[type="checkbox"]:checked'))
      .map((cb) => cb.value)
      .filter(Boolean);
    if (checkedIds.length === 0) return;

    const usedModels = new Set();
    for (const pid of checkedIds) {
      const hostId = getDraftParticipantHostId(pid);
      const host = getHostInfo(hostId);
      const rawModels = (host && Array.isArray(host.models))
        ? host.models.map((m) => String(m || '').trim()).filter(Boolean)
        : [];
      if (rawModels.length === 0) continue;
      const concreteModels = rawModels.filter((m) => m.toLowerCase() !== 'auto');
      const basePool = concreteModels.length > 0 ? concreteModels : rawModels;
      const unused = basePool.filter((m) => !usedModels.has(m));
      const pool = unused.length > 0 ? unused : basePool;
      const picked = pool[Math.floor(Math.random() * pool.length)];
      if (!picked) continue;
      usedModels.add(picked);
      if (!state.roomDraftConfigs[pid]) state.roomDraftConfigs[pid] = {};
      if (hostId !== pid) state.roomDraftConfigs[pid].hostId = hostId;
      state.roomDraftConfigs[pid].model = picked;
    }
    rerenderAllRoomModalCards();
    syncRoomLeadSelectOptions();
  }

  if (els.roomRandomizeModelsBtn) {
    els.roomRandomizeModelsBtn.addEventListener('click', randomizeRoomMemberModels);
  }
  if (els.roomAgentsSelectAll) {
    els.roomAgentsSelectAll.addEventListener('change', () => {
      if (!els.roomAgentsChecks) return;
      const checked = els.roomAgentsSelectAll.checked;
      for (const box of els.roomAgentsChecks.querySelectorAll('input[type="checkbox"]')) {
        box.checked = checked;
      }
      syncRoomAgentsSelectAll();
    });
  }
  if (els.roomModal) {
    els.roomModal.addEventListener('click', (e) => { if (e.target === els.roomModal) closeRoomModal(); });
  }
  if (els.roomMemberModalBack) els.roomMemberModalBack.addEventListener('click', closeRoomMemberModal);
  if (els.roomMemberModalClose) els.roomMemberModalClose.addEventListener('click', closeRoomMemberModal);
  if (els.roomMemberCancelBtn) els.roomMemberCancelBtn.addEventListener('click', closeRoomMemberModal);
  if (els.roomMemberApplyBtn) els.roomMemberApplyBtn.addEventListener('click', applyRoomMemberDraft);
  if (els.roomMemberClearRoleBtn) {
    els.roomMemberClearRoleBtn.addEventListener('click', () => {
      if (els.roomMemberRoleInput) {
        els.roomMemberRoleInput.value = '';
        updateRoomMemberRoleCount();
        els.roomMemberRoleInput.focus();
      }
    });
  }
  if (els.roomMemberRoleInput) {
    els.roomMemberRoleInput.addEventListener('input', updateRoomMemberRoleCount);
  }
  if (els.roomMemberModal) {
    els.roomMemberModal.addEventListener('click', (e) => {
      if (e.target === els.roomMemberModal) closeRoomMemberModal();
    });
  }
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (els.imagePreviewModal && !els.imagePreviewModal.classList.contains('hidden')) {
      e.preventDefault();
      closeImagePreview();
    } else if (els.roomMemberModal && !els.roomMemberModal.classList.contains('hidden')) {
      e.preventDefault();
      closeRoomMemberModal();
    } else if (els.roomModal && !els.roomModal.classList.contains('hidden')) {
      e.preventDefault();
      closeRoomModal();
    }
  });
  if (els.roomSaveBtn) {
    els.roomSaveBtn.addEventListener('click', async () => {
      if (!els.roomAgentsChecks) return;
      const participants = Array.from(els.roomAgentsChecks.querySelectorAll('input[type="checkbox"]:checked'))
        .map((el) => el.value).filter(Boolean);
      if (participants.length === 0) {
        if (els.roomModalError) {
          els.roomModalError.textContent = '请至少选择 1 个 Agent 节点加入 Group Chat。';
          els.roomModalError.classList.remove('hidden');
        }
        return;
      }
      const participantConfigs = {};
      for (const pid of participants) {
        const draft = (state.roomDraftConfigs && state.roomDraftConfigs[pid]) || {};
        const hostId = (draft.hostId && String(draft.hostId).trim()) || pid;
        const displayName = String(draft.displayName || '').replace(/[\r\n]+/g, ' ').trim();
        const model = String(draft.model || '').trim();
        const workspaceId = String(draft.workspaceId || '').trim();
        const rolePrompt = String(draft.rolePrompt || '').replace(/\r\n?/g, '\n').trim();
        if (hostId !== pid || displayName || model || workspaceId || rolePrompt) {
          participantConfigs[pid] = {
            ...(hostId !== pid ? { hostId } : {}),
            ...(displayName ? { displayName } : {}),
            ...(model ? { model } : {}),
            ...(workspaceId ? { workspaceId } : {}),
            ...(rolePrompt ? { rolePrompt } : {}),
          };
        }
      }
      const title = els.roomTitleInput ? els.roomTitleInput.value.trim() : '';
      const rawMaxHops = els.roomMaxHopsInput ? els.roomMaxHopsInput.value.trim() : '';
      const maxHops = rawMaxHops !== '' && Number.isFinite(Number(rawMaxHops))
        ? Math.max(0, Math.min(20, Math.floor(Number(rawMaxHops))))
        : 5;
      const rawMaxParallel = els.roomMaxParallelInput ? els.roomMaxParallelInput.value.trim() : '';
      const maxParallelWorkers = rawMaxParallel !== '' && Number.isFinite(Number(rawMaxParallel))
        ? Math.max(1, Math.min(8, Math.floor(Number(rawMaxParallel))))
        : 5;
      const leadHostId = els.roomLeadSelect ? (els.roomLeadSelect.value || '') : '';
      const draftRepo = getDraftRoomProjectRepo();
      if (draftRepo && draftRepo.error) {
        if (els.roomModalError) {
          els.roomModalError.textContent = draftRepo.error;
          els.roomModalError.classList.remove('hidden');
        }
        return;
      }
      const projectRepo = draftRepo ? { url: draftRepo.url, repo: draftRepo.repo, ...(draftRepo.ref ? { ref: draftRepo.ref } : {}) } : null;
      const toolkits = getDraftRoomToolkits({ forSave: true });
      els.roomSaveBtn.disabled = true;
      try {
        if (state.editingRoomId) {
          const data = await api(`/api/sessions/${encodeURIComponent(state.editingRoomId)}`, {
            method: 'PATCH',
            body: JSON.stringify({
              title: title || undefined,
              participants,
              participantConfigs,
              leadHostId,
              maxHops,
              maxParallelWorkers,
              projectRepo,
              toolkits,
            }),
          });
          const idx = state.sessions.findIndex((s) => s.sessionId === state.editingRoomId);
          if (idx >= 0 && data.session) state.sessions[idx] = data.session;
          if (data.session && data.session.sessionId === state.activeSessionId) {
            els.chatTitle.textContent = data.session.title || 'Group Chat';
          }
          closeRoomModal();
          renderHosts();
        } else {
          const data = await api('/api/sessions', {
            method: 'POST',
            body: JSON.stringify({
              kind: 'room',
              title,
              participants,
              participantConfigs,
              leadHostId,
              maxHops,
              maxParallelWorkers,
              ...(projectRepo ? { projectRepo } : {}),
              ...(toolkits.length > 0 ? { toolkits } : {}),
            }),
          });
          if (data.session) {
            state.sessions.unshift(data.session);
            closeRoomModal();
            await selectSession(data.session.sessionId);
          }
        }
      } catch (err) {
        if (els.roomModalError) {
          els.roomModalError.textContent = err.message || '保存失败，请重试。';
          els.roomModalError.classList.remove('hidden');
        }
      } finally {
        els.roomSaveBtn.disabled = false;
      }
    });
  }

  els.promptInput.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter') {
      if (isCoarsePointer() && !e.ctrlKey && !e.metaKey) return;
      if (!e.shiftKey || e.ctrlKey || e.metaKey) {
        e.preventDefault();
        if (typeof els.composerForm.requestSubmit === 'function') {
          els.composerForm.requestSubmit();
        } else {
          els.composerForm.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
        }
      }
    }
  });

  els.promptInput.addEventListener('paste', async (e) => {
    const items = Array.from((e.clipboardData && e.clipboardData.items) || []);
    let pastedFiles = items
      .filter((item) => item.kind === 'file')
      .map((item) => item.getAsFile())
      .filter(Boolean);
    if (pastedFiles.length === 0 && e.clipboardData && e.clipboardData.files) {
      pastedFiles = Array.from(e.clipboardData.files).filter(Boolean);
    }
    if (pastedFiles.length === 0) return;
    e.preventDefault();
    const normalized = pastedFiles.map((file) => {
      if (file.name) return file;
      const ext = file.type && file.type.startsWith('image/')
        ? (file.type.split('/')[1] || 'png').replace(/[^a-z0-9]/gi, '') || 'png'
        : 'txt';
      return new File([file], `paste-${Date.now()}.${ext}`, { type: file.type || 'application/octet-stream' });
    });
    await handleSelectedFiles(normalized, { isFolder: false });
  });

  const composerDropZone = els.composerWrap || els.composerForm;
  const composerBoxEl = composerDropZone ? composerDropZone.querySelector('.composer-box') : null;
  if (composerDropZone) {
    let composerDragDepth = 0;
    const hasDraggedFiles = (e) => {
      const types = e.dataTransfer && e.dataTransfer.types;
      return Boolean(types && Array.from(types).includes('Files'));
    };
    const setDragOver = (active) => {
      if (composerBoxEl) composerBoxEl.classList.toggle('drag-over', active);
    };
    composerDropZone.addEventListener('dragenter', (e) => {
      if (!hasDraggedFiles(e)) return;
      e.preventDefault();
      composerDragDepth += 1;
      setDragOver(true);
    });
    composerDropZone.addEventListener('dragover', (e) => {
      if (!hasDraggedFiles(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
      setDragOver(true);
    });
    composerDropZone.addEventListener('dragleave', (e) => {
      if (!hasDraggedFiles(e)) return;
      composerDragDepth = Math.max(0, composerDragDepth - 1);
      if (composerDragDepth === 0) setDragOver(false);
    });
    composerDropZone.addEventListener('drop', async (e) => {
      if (!hasDraggedFiles(e)) return;
      e.preventDefault();
      composerDragDepth = 0;
      setDragOver(false);
      const droppedFiles = Array.from((e.dataTransfer && e.dataTransfer.files) || []).filter(Boolean);
      if (droppedFiles.length > 0) {
        await handleSelectedFiles(droppedFiles, { isFolder: false });
      }
    });
  }

  document.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || e.key !== 'Escape' || document.querySelector('.azure-auth-dialog[open]')) return;
    if (!els.adminModal.classList.contains('hidden')) {
      closeAdminModal();
      return;
    }
    if (state.streamingTurnId && !e.repeat) {
      els.stopBtn.click();
    }
  });

  let pendingDispatchContext = null;

  const WORK_ORDER_STATUS_LABELS = {
    pending: '待执行',
    running: '进行中',
    completed: '已完成',
    blocked: '环境阻塞',
    partial: '部分完成',
    failed: '失败',
    timed_out: '超时',
    offline: '离线',
  };

  function formatWorkOrderStatusText(status) {
    return WORK_ORDER_STATUS_LABELS[status] || status || '未知';
  }

  function formatExecutionModeLabel(mode) {
    if (mode === 'readonly') return '只读分析';
    if (mode === 'autopilot') return 'Autopilot';
    if (mode === 'hitl') return '允许修改（改前确认）';
    return '';
  }

  function getRoomWorkOrders(roomId) {
    if (!roomId) return [];
    return state.roomWorkOrders.get(roomId) || [];
  }

  function findRoomWorkOrder(roomId, workOrderId) {
    if (!roomId || !workOrderId) return null;
    return getRoomWorkOrders(roomId).find((w) => w && w.workOrderId === workOrderId) || null;
  }

  function upsertRoomWorkOrder(roomId, workOrder) {
    if (!roomId || !workOrder || !workOrder.workOrderId) return;
    const list = getRoomWorkOrders(roomId).slice();
    const idx = list.findIndex((w) => w && w.workOrderId === workOrder.workOrderId);
    if (idx >= 0) {
      const merged = mergeWorkOrderSnapshot(list[idx], workOrder);
      if (computeMessagesRenderSignature([list[idx]]) === computeMessagesRenderSignature([merged])) return false;
      list[idx] = merged;
    } else {
      list.unshift(workOrder);
    }
    list.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    state.roomWorkOrders.set(roomId, list);
    return true;
  }

  async function loadRoomWorkOrders(roomId) {
    if (!roomId) return;
    state.workOrdersLoading = true;
    const requestStartedAt = new Date().toISOString();
    try {
      const data = await api(`/api/sessions/${encodeURIComponent(roomId)}/work-orders`);
      const list = Array.isArray(data && data.workOrders) ? data.workOrders : [];
      const merged = list.map((order) => mergeWorkOrderSnapshot(findCachedWorkOrderById(order.workOrderId), order));
      for (const order of getRoomWorkOrders(roomId)) {
        if (String(order.updatedAt || order.createdAt || '') > requestStartedAt
          && !merged.some((item) => item.workOrderId === order.workOrderId)) merged.push(order);
      }
      state.roomWorkOrders.set(roomId, merged);
      for (const order of merged) upsertSuperMasterWorkOrder(roomId, order, { refresh: false });
      refreshSuperMasterWorkOrderViews();
      if (state.activeSessionId === roomId) {
        syncRoomSubviewUI();
        refreshRenderedWorkOrderCards();
      }
    } finally {
      state.workOrdersLoading = false;
    }
  }

  function formatWoTime(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  }

  function syncRoomSubviewUI() {
    if (state.gameRoom && state.gameRoom.active) {
      if (els.roomSubviewTabs) els.roomSubviewTabs.classList.add('hidden');
      if (els.roomWorkordersView) els.roomWorkordersView.classList.add('hidden');
      if (els.composerWrap) els.composerWrap.classList.add('hidden');
      if (els.composer) els.composer.classList.add('hidden');
      return;
    }
    const active = getActiveSession();
    const inRoom = isRoomSession(active);
    renderSuperMasterReasoningPicker();
    if (els.roomSubviewTabs) {
      els.roomSubviewTabs.classList.toggle('hidden', !inRoom);
    }
    if (!inRoom) {
      if (els.roomWorkordersView) els.roomWorkordersView.classList.add('hidden');
      if (els.messagesStage) els.messagesStage.classList.remove('hidden');
      if (els.composer) els.composer.classList.remove('hidden');
      return;
    }

    const orders = getRoomWorkOrders(active.sessionId);
    const runningCount = orders.filter((w) => w && w.status === 'running').length;
    if (els.roomTabWorkordersCount) {
      els.roomTabWorkordersCount.textContent = String(orders.length);
      els.roomTabWorkordersCount.classList.toggle('hidden', orders.length === 0);
    }
    if (els.roomTabWorkordersDot) {
      els.roomTabWorkordersDot.classList.toggle('hidden', runningCount === 0);
    }

    const isWorkOrdersTab = state.roomActiveTab === 'workorders';
    if (els.roomTabDiscussion) {
      els.roomTabDiscussion.classList.toggle('active', !isWorkOrdersTab);
      els.roomTabDiscussion.setAttribute('aria-selected', String(!isWorkOrdersTab));
    }
    if (els.roomTabWorkorders) {
      els.roomTabWorkorders.classList.toggle('active', isWorkOrdersTab);
      els.roomTabWorkorders.setAttribute('aria-selected', String(isWorkOrdersTab));
    }
    if (els.messagesStage) els.messagesStage.classList.toggle('hidden', isWorkOrdersTab);
    if (els.composer) els.composer.classList.toggle('hidden', isWorkOrdersTab);
    if (els.roomWorkordersView) els.roomWorkordersView.classList.toggle('hidden', !isWorkOrdersTab);

    if (isWorkOrdersTab) {
      if (state.activeWorkOrderId) {
        renderWorkOrderDetail(active.sessionId, state.activeWorkOrderId);
      } else {
        renderWorkOrdersList(active.sessionId);
      }
    }
  }

  function setRoomActiveTab(tab, { workOrderId = '' } = {}) {
    state.roomActiveTab = tab === 'workorders' ? 'workorders' : 'discussion';
    state.activeWorkOrderId = state.roomActiveTab === 'workorders' ? workOrderId : '';
    syncRoomSubviewUI();
  }

  function openWorkOrderDetail(workOrderId) {
    if (!workOrderId) return;
    const active = getActiveSession();
    if (!isRoomSession(active)) {
      return openSuperMasterLedgerModal(workOrderId);
    }
    setRoomActiveTab('workorders', { workOrderId });
    if (active && isRoomSession(active) && !findRoomWorkOrder(active.sessionId, workOrderId)) {
      loadRoomWorkOrders(active.sessionId).catch(() => {});
    }
  }

  function jumpToWorkOrderSource(wo) {
    setRoomActiveTab('discussion');
    if (!wo || !els.messages) return;
    requestAnimationFrame(() => {
      let targetEl = null;
      if (wo.sourceMessageId) {
        targetEl = els.messages.querySelector(`[data-message-id="${CSS.escape(wo.sourceMessageId)}"]`);
      }
      if (!targetEl && wo.sourceTurnId) {
        targetEl = els.messages.querySelector(`[data-turn-id="${CSS.escape(wo.sourceTurnId)}"]`);
      }
      if (targetEl) {
        targetEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
        targetEl.classList.add('source-highlight');
        setTimeout(() => targetEl.classList.remove('source-highlight'), 2200);
      }
    });
  }

  async function retryWorkOrderNodes(roomId, workOrderId, hostIds = []) {
    const res = await api(`/api/sessions/${encodeURIComponent(roomId)}/work-orders/${encodeURIComponent(workOrderId)}/retry`, {
      method: 'POST',
      body: JSON.stringify(hostIds.length > 0 ? { hostIds } : {}),
    });
    if (res && res.workOrder) {
      upsertRoomWorkOrder(roomId, res.workOrder);
      syncRoomSubviewUI();
      renderMessages();
    }
  }

  function formatAppendStatusText(status) {
    if (status === 'queued') return '排队中';
    if (status === 'running') return '执行中';
    if (status === 'completed') return '已完成';
    if (status === 'failed') return '失败';
    return status || '未知';
  }

  function matchHostProjectWorkspace(host, repoName) {
    const target = String(repoName || '').trim().toLowerCase();
    if (!host || !target) return null;
    const tree = Array.isArray(host.workspaceTree) ? host.workspaceTree : [];
    return tree.find((w) => w && w.git && w.git.repo && String(w.git.repo).trim().toLowerCase() === target) || null;
  }

  async function appendWorkOrderItem(roomId, workOrderId, content) {
    const res = await api(`/api/sessions/${encodeURIComponent(roomId)}/work-orders/${encodeURIComponent(workOrderId)}/append`, {
      method: 'POST',
      body: JSON.stringify({ content: String(content || '').trim() }),
    });
    if (res && res.workOrder) {
      upsertRoomWorkOrder(roomId, res.workOrder);
      syncRoomSubviewUI();
      renderMessages();
    }
    return res;
  }

  async function stopWorkOrderItem(roomId, workOrderId) {
    const res = await api(`/api/sessions/${encodeURIComponent(roomId)}/work-orders/${encodeURIComponent(workOrderId)}/stop`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
    if (res && res.workOrder) {
      upsertRoomWorkOrder(roomId, res.workOrder);
      syncRoomSubviewUI();
      renderMessages();
    }
    return res;
  }

  function renderWorkOrdersList(roomId) {
    if (!els.workordersListPane || !els.workordersDetailPane || !els.workordersList) return;
    els.workordersListPane.classList.remove('hidden');
    els.workordersDetailPane.classList.add('hidden');
    els.workordersList.textContent = '';

    const orders = getRoomWorkOrders(roomId);
    const runningCount = orders.filter((w) => w && w.status === 'running').length;
    if (els.workordersSummaryMeta) {
      els.workordersSummaryMeta.textContent = orders.length === 0
        ? '暂无派单记录'
        : `共 ${orders.length} 条${runningCount > 0 ? ` · ${runningCount} 条进行中` : ''}`;
    }

    if (orders.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'workorders-empty';
      const title = document.createElement('strong');
      title.textContent = '本群还没有正式派单';
      const hint = document.createElement('span');
      hint.textContent = '在「讨论」页任意消息下方点击「转为派单」，指定执行人与执行模式后即可在此集中跟踪进度与重试。';
      empty.appendChild(title);
      empty.appendChild(hint);
      els.workordersList.appendChild(empty);
      return;
    }

    for (const wo of orders) {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'wo-card';
      card.setAttribute('role', 'listitem');
      card.addEventListener('click', () => openWorkOrderDetail(wo.workOrderId));

      const head = document.createElement('div');
      head.className = 'wo-card-head';
      const titleEl = document.createElement('span');
      titleEl.className = 'wo-card-title';
      titleEl.textContent = wo.title || '派单任务';
      const statusEl = document.createElement('span');
      statusEl.className = `wo-status-pill is-${wo.status || 'running'}`;
      statusEl.textContent = formatWorkOrderStatusText(wo.status);
      head.appendChild(titleEl);
      head.appendChild(statusEl);
      card.appendChild(head);

      const meta = document.createElement('div');
      meta.className = 'wo-card-meta';
      const snap = wo.configSnapshot || {};
      const modePill = document.createElement('span');
      modePill.className = 'wo-pill';
      modePill.textContent = formatExecutionModeLabel(snap.executionMode) || '允许修改';
      meta.appendChild(modePill);

      if (snap.projectRepo && snap.projectRepo.repo) {
        const repoPill = document.createElement('span');
        repoPill.className = 'wo-pill';
        const refPart = snap.baselineRef ? ` @ ${snap.baselineRef}` : '';
        const commitPart = snap.baselineCommit ? ` (${snap.baselineCommit.slice(0, 7)})` : '';
        repoPill.textContent = `${snap.projectRepo.repo}${refPart}${commitPart}`;
        meta.appendChild(repoPill);
      }

      const timeSpan = document.createElement('span');
      timeSpan.textContent = formatWoTime(wo.createdAt);
      meta.appendChild(timeSpan);

      const appends = Array.isArray(wo.appends) ? wo.appends : [];
      if (appends.length > 0) {
        const activeAppends = appends.filter((a) => a && (a.status === 'queued' || a.status === 'running')).length;
        const appendPill = document.createElement('span');
        appendPill.className = activeAppends > 0 ? 'wo-status-pill is-running' : 'wo-pill';
        appendPill.textContent = activeAppends > 0
          ? `追加 ${appends.length} 条 · ${activeAppends} 条进行中`
          : `追加 ${appends.length} 条`;
        meta.appendChild(appendPill);
      }
      card.appendChild(meta);

      const nodeChips = document.createElement('div');
      nodeChips.className = 'wo-node-chips';
      const targetIds = Array.isArray(wo.targetHostIds) ? wo.targetHostIds : Object.keys(wo.nodes || {});
      if (targetIds.length === 1) {
        const hid = targetIds[0];
        const node = wo.nodes && wo.nodes[hid];
        if (node) {
          const chip = document.createElement('span');
          chip.className = 'wo-node-chip';
          const nameSpan = document.createElement('span');
          nameSpan.textContent = `执行人：${node.displayName || hid}`;
          chip.appendChild(nameSpan);
          nodeChips.appendChild(chip);
        }
      } else {
        for (const hid of targetIds) {
          const node = wo.nodes && wo.nodes[hid];
          if (!node) continue;
          const chip = document.createElement('span');
          chip.className = 'wo-node-chip';
          const nameSpan = document.createElement('span');
          nameSpan.textContent = node.displayName || hid;
          const stSpan = document.createElement('span');
          stSpan.className = `wo-status-pill is-${node.status || 'pending'}`;
          stSpan.textContent = formatWorkOrderStatusText(node.status);
          chip.appendChild(nameSpan);
          chip.appendChild(stSpan);
          nodeChips.appendChild(chip);
        }
      }
      card.appendChild(nodeChips);
      els.workordersList.appendChild(card);
    }
  }

  function renderWorkOrderDetail(roomId, workOrderId) {
    if (!els.workordersListPane || !els.workordersDetailPane || !els.workordersDetailBody) return;
    const wo = findRoomWorkOrder(roomId, workOrderId);
    if (!wo) {
      state.activeWorkOrderId = '';
      renderWorkOrdersList(roomId);
      return;
    }

    els.workordersListPane.classList.add('hidden');
    els.workordersDetailPane.classList.remove('hidden');
    els.workordersDetailBody.textContent = '';

    if (els.workordersJumpSourceBtn) {
      const hasSource = Boolean(wo.sourceMessageId || wo.sourceTurnId);
      els.workordersJumpSourceBtn.classList.toggle('hidden', !hasSource);
      els.workordersJumpSourceBtn.onclick = () => jumpToWorkOrderSource(wo);
    }

    const snap = wo.configSnapshot || {};

    // 1. Header & frozen config snapshot
    const headSec = document.createElement('div');
    headSec.className = 'wo-detail-section';
    const headRow = document.createElement('div');
    headRow.className = 'wo-detail-head';
    const h3 = document.createElement('h3');
    h3.className = 'wo-detail-title';
    h3.textContent = wo.title || '派单任务';
    const stPill = document.createElement('span');
    stPill.className = `wo-status-pill is-${wo.status || 'running'}`;
    stPill.textContent = formatWorkOrderStatusText(wo.status);
    headRow.appendChild(h3);
    headRow.appendChild(stPill);
    headSec.appendChild(headRow);

    const topTargetIds = Array.isArray(wo.targetHostIds) ? wo.targetHostIds : Object.keys(wo.nodes || {});
    const isSingleTarget = topTargetIds.length === 1;
    const singleHid = isSingleTarget ? topTargetIds[0] : '';
    const singleNode = isSingleTarget && wo.nodes ? wo.nodes[singleHid] : null;
    const isNodeRetryable = (n) => Boolean(n && (n.status === 'failed' || n.status === 'blocked' || n.status === 'timed_out' || n.status === 'offline'));

    const jumpableNodes = topTargetIds
      .map((hid) => (wo.nodes && wo.nodes[hid] ? { hid, node: wo.nodes[hid] } : null))
      .filter((entry) => entry && entry.node.execSessionId);

    const appendsList = Array.isArray(wo.appends) ? wo.appends : [];
    const hasActiveExecution = wo.status === 'running'
      || appendsList.some((a) => a && (a.status === 'queued' || a.status === 'running'));

    if (isSingleTarget && singleNode) {
      if (singleNode.execSessionId || isNodeRetryable(singleNode) || hasActiveExecution) {
        const quickJumpRow = document.createElement('div');
        quickJumpRow.className = 'wo-quick-jump-row';
        if (singleNode.execSessionId) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'btn-primary wo-quick-jump-btn';
          btn.textContent = '打开执行会话 ↗';
          btn.addEventListener('click', () => {
            selectSession(singleNode.execSessionId).catch((err) => {
              alert(`无法打开执行会话：${(err && err.message) || err}`);
            });
          });
          quickJumpRow.appendChild(btn);
        }
        if (hasActiveExecution) {
          const stopBtn = document.createElement('button');
          stopBtn.type = 'button';
          stopBtn.className = 'btn-danger-outline wo-quick-jump-btn';
          stopBtn.textContent = '停止';
          stopBtn.addEventListener('click', async () => {
            stopBtn.disabled = true;
            try {
              await stopWorkOrderItem(roomId, wo.workOrderId);
            } catch (err) {
              alert(`停止失败：${(err && err.message) || err}`);
              stopBtn.disabled = false;
            }
          });
          quickJumpRow.appendChild(stopBtn);
        }
        if (isNodeRetryable(singleNode)) {
          const retryBtn = document.createElement('button');
          retryBtn.type = 'button';
          retryBtn.className = singleNode.execSessionId ? 'btn-secondary wo-quick-jump-btn' : 'btn-primary wo-quick-jump-btn';
          retryBtn.textContent = '重试';
          retryBtn.addEventListener('click', async () => {
            retryBtn.disabled = true;
            try {
              await retryWorkOrderNodes(roomId, wo.workOrderId, [singleHid]);
            } catch (err) {
              alert(`重试失败：${(err && err.message) || err}`);
              retryBtn.disabled = false;
            }
          });
          quickJumpRow.appendChild(retryBtn);
        }
        headSec.appendChild(quickJumpRow);
      }
    } else if (jumpableNodes.length > 0) {
      const quickJumpRow = document.createElement('div');
      quickJumpRow.className = 'wo-quick-jump-row';
      for (const { hid, node } of jumpableNodes) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn-primary wo-quick-jump-btn';
        btn.textContent = jumpableNodes.length === 1
          ? '打开执行会话 ↗'
          : `打开「${node.displayName || hid}」执行会话 ↗`;
        btn.addEventListener('click', () => {
          selectSession(node.execSessionId).catch((err) => {
            alert(`无法打开执行会话：${(err && err.message) || err}`);
          });
        });
        quickJumpRow.appendChild(btn);
      }
      headSec.appendChild(quickJumpRow);
    }

    const grid = document.createElement('div');
    grid.className = 'wo-snapshot-grid';
    const addSnapItem = (label, val) => {
      const item = document.createElement('div');
      item.className = 'wo-snapshot-item';
      const l = document.createElement('span');
      l.className = 'wo-snapshot-label';
      l.textContent = label;
      const v = document.createElement('span');
      v.className = 'wo-snapshot-val';
      v.textContent = val;
      item.appendChild(l);
      item.appendChild(v);
      grid.appendChild(item);
    };
    if (isSingleTarget && singleNode) {
      addSnapItem('执行人', singleNode.displayName || singleHid);
    }
    addSnapItem('执行模式（已冻结）', formatExecutionModeLabel(snap.executionMode) || '允许修改');
    if (snap.projectRepo && snap.projectRepo.repo) {
      const refText = snap.baselineRef ? ` @ ${snap.baselineRef}` : '';
      addSnapItem('项目仓库 / 分支', `${snap.projectRepo.repo}${refText}`);
    }
    if (snap.baselineCommit) {
      addSnapItem('基准 Commit', snap.baselineCommit.slice(0, 12));
    }
    addSnapItem('发起人 / 冻结时间', `${wo.createdByName || '成员'} · ${formatWoTime(snap.frozenAt || wo.createdAt)}`);
    headSec.appendChild(grid);

    const promptPre = document.createElement('pre');
    promptPre.className = 'wo-prompt-pre';
    promptPre.textContent = wo.prompt || '';
    headSec.appendChild(promptPre);
    els.workordersDetailBody.appendChild(headSec);

    // 2. Partial retry banner (legacy multi-node work orders only)
    const targetIds = topTargetIds;
    const retryableIds = targetIds.filter((hid) => isNodeRetryable(wo.nodes && wo.nodes[hid]));
    if (!isSingleTarget && retryableIds.length > 0) {
      const bar = document.createElement('div');
      bar.className = 'wo-retry-bar';
      const msg = document.createElement('span');
      msg.textContent = `有 ${retryableIds.length} 个节点未成功完成，可仅重试失败节点（已完成结果将被完整保留）。`;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn-primary';
      btn.textContent = `重试失败节点 (${retryableIds.length})`;
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        try {
          await retryWorkOrderNodes(roomId, wo.workOrderId, retryableIds);
        } catch (err) {
          alert(`重试失败：${(err && err.message) || err}`);
          btn.disabled = false;
        }
      });
      bar.appendChild(msg);
      bar.appendChild(btn);
      els.workordersDetailBody.appendChild(bar);
    }

    // 3. Per-node execution receipts
    const nodesSec = document.createElement('div');
    nodesSec.className = 'wo-detail-section';
    const nodesTitle = document.createElement('strong');
    nodesTitle.textContent = isSingleTarget ? '执行回执' : `节点执行回执（${targetIds.length} 个节点）`;
    nodesSec.appendChild(nodesTitle);

    for (const hid of targetIds) {
      const node = wo.nodes && wo.nodes[hid];
      if (!node) continue;
      const snapNode = (snap.nodes && snap.nodes[hid]) || {};
      const card = document.createElement('div');
      card.className = 'wo-node-card';

      const head = document.createElement('div');
      head.className = 'wo-node-card-head';
      const nameWrap = document.createElement('div');
      nameWrap.className = 'wo-node-card-name';
      const nameTxt = document.createElement('span');
      nameTxt.textContent = node.displayName || hid;
      nameWrap.appendChild(nameTxt);
      if (node.adapterType) {
        const adp = document.createElement('span');
        adp.className = 'wo-pill';
        adp.textContent = String(node.adapterType).toUpperCase();
        nameWrap.appendChild(adp);
      }
      if (Number(node.attempt || 0) > 1) {
        const att = document.createElement('span');
        att.className = 'wo-pill';
        att.textContent = `第 ${node.attempt} 次尝试`;
        nameWrap.appendChild(att);
      }
      const headRight = document.createElement('div');
      headRight.className = 'wo-node-card-head-right';
      if (!isSingleTarget && node.execSessionId) {
        const openBtn = document.createElement('button');
        openBtn.type = 'button';
        openBtn.className = 'btn-ghost-sm';
        openBtn.textContent = '打开执行会话 ↗';
        openBtn.addEventListener('click', () => {
          selectSession(node.execSessionId).catch((err) => {
            alert(`无法打开执行会话：${(err && err.message) || err}`);
          });
        });
        headRight.appendChild(openBtn);
      }
      if (!isSingleTarget && isNodeRetryable(node)) {
        const retryOneBtn = document.createElement('button');
        retryOneBtn.type = 'button';
        retryOneBtn.className = 'btn-secondary';
        retryOneBtn.textContent = '重试此节点';
        retryOneBtn.addEventListener('click', async () => {
          retryOneBtn.disabled = true;
          try {
            await retryWorkOrderNodes(roomId, wo.workOrderId, [hid]);
          } catch (err) {
            alert(`重试失败：${(err && err.message) || err}`);
            retryOneBtn.disabled = false;
          }
        });
        headRight.appendChild(retryOneBtn);
      }
      const nStatus = document.createElement('span');
      nStatus.className = `wo-status-pill is-${node.status || 'pending'}`;
      nStatus.textContent = formatWorkOrderStatusText(node.status);
      headRight.appendChild(nStatus);
      head.appendChild(nameWrap);
      head.appendChild(headRight);
      card.appendChild(head);

      const metaParts = [];
      if (node.effectiveModel || snapNode.model) {
        metaParts.push(`模型：${node.effectiveModel || snapNode.model}`);
      }
      if (snapNode.workspacePath || snapNode.workspaceTitle) {
        metaParts.push(`工作区：${snapNode.workspacePath || snapNode.workspaceTitle}`);
      }
      if (metaParts.length > 0) {
        const metaEl = document.createElement('div');
        metaEl.className = 'wo-node-card-meta';
        metaEl.textContent = metaParts.join(' · ');
        card.appendChild(metaEl);
      }

      if (node.error) {
        const errEl = document.createElement('div');
        errEl.className = 'wo-node-error';
        errEl.textContent = `失败原因：${node.error}`;
        card.appendChild(errEl);
      }

      if (node.resultPreview) {
        const resEl = document.createElement('div');
        resEl.className = 'wo-node-result';
        resEl.textContent = node.resultPreview;
        card.appendChild(resEl);
      }

      nodesSec.appendChild(card);
    }
    els.workordersDetailBody.appendChild(nodesSec);

    // 4. Appends history & lightweight manual append entry
    const canManualAppend = Boolean(
      isSingleTarget
      && singleNode
      && singleNode.execSessionId
      && (singleNode.status === 'running' || singleNode.status === 'completed' || wo.status === 'running' || wo.status === 'completed'),
    );
    if (appendsList.length > 0 || canManualAppend) {
      const appendSec = document.createElement('div');
      appendSec.className = 'wo-detail-section wo-appends-section';
      const appendTitle = document.createElement('strong');
      appendTitle.textContent = appendsList.length > 0
        ? `追加需求记录（${appendsList.length} 条）`
        : '追加需求';
      appendSec.appendChild(appendTitle);

      for (let i = 0; i < appendsList.length; i += 1) {
        const item = appendsList[i];
        if (!item) continue;
        const aCard = document.createElement('div');
        aCard.className = 'wo-append-card';

        const aHead = document.createElement('div');
        aHead.className = 'wo-append-card-head';
        const aLabel = document.createElement('span');
        aLabel.className = 'wo-append-card-label';
        aLabel.textContent = `追加 #${i + 1} · ${formatWoTime(item.createdAt)}`;
        const aStatus = document.createElement('span');
        aStatus.className = `wo-status-pill is-${item.status || 'queued'}`;
        aStatus.textContent = formatAppendStatusText(item.status);
        aHead.appendChild(aLabel);
        aHead.appendChild(aStatus);
        aCard.appendChild(aHead);

        const aContent = document.createElement('div');
        aContent.className = 'wo-append-content';
        aContent.textContent = item.content || '';
        aCard.appendChild(aContent);

        if (item.error) {
          const aErr = document.createElement('div');
          aErr.className = 'wo-node-error';
          aErr.textContent = `状态说明：${item.error}`;
          aCard.appendChild(aErr);
        }
        if (item.resultPreview) {
          const aRes = document.createElement('div');
          aRes.className = 'wo-node-result';
          aRes.textContent = item.resultPreview;
          aCard.appendChild(aRes);
        }
        appendSec.appendChild(aCard);
      }

      if (canManualAppend) {
        const form = document.createElement('div');
        form.className = 'wo-append-form';
        const textarea = document.createElement('textarea');
        textarea.className = 'wo-append-textarea';
        textarea.rows = 2;
        textarea.placeholder = hasActiveExecution
          ? '输入要追加的需求（当前运行中，将自动排队执行，不打断当前进度）…'
          : '输入要追加的需求（将续跑原执行会话并保留历史摘要）…';
        const actions = document.createElement('div');
        actions.className = 'wo-append-actions';
        const errHint = document.createElement('span');
        errHint.className = 'wo-append-error hidden';
        const submitBtn = document.createElement('button');
        submitBtn.type = 'button';
        submitBtn.className = 'btn-secondary wo-quick-jump-btn';
        submitBtn.textContent = hasActiveExecution ? '排队追加需求' : '追加并续跑';
        submitBtn.addEventListener('click', async () => {
          const text = String(textarea.value || '').trim();
          if (!text) return;
          errHint.classList.add('hidden');
          submitBtn.disabled = true;
          try {
            await appendWorkOrderItem(roomId, wo.workOrderId, text);
            textarea.value = '';
          } catch (err) {
            errHint.textContent = `追加失败：${(err && err.message) || err}`;
            errHint.classList.remove('hidden');
            submitBtn.disabled = false;
          }
        });
        actions.appendChild(errHint);
        actions.appendChild(submitBtn);
        form.appendChild(textarea);
        form.appendChild(actions);
        appendSec.appendChild(form);
      }

      els.workordersDetailBody.appendChild(appendSec);
    }
  }

  if (els.roomTabDiscussion) {
    els.roomTabDiscussion.addEventListener('click', () => setRoomActiveTab('discussion'));
  }
  if (els.roomTabWorkorders) {
    els.roomTabWorkorders.addEventListener('click', () => {
      setRoomActiveTab('workorders');
      const active = getActiveSession();
      if (active && isRoomSession(active)) {
        loadRoomWorkOrders(active.sessionId).catch(() => {});
      }
    });
  }
  if (els.workordersRefreshBtn) {
    els.workordersRefreshBtn.addEventListener('click', () => {
      const active = getActiveSession();
      if (active && isRoomSession(active)) {
        loadRoomWorkOrders(active.sessionId).catch(() => {});
      }
    });
  }
  if (els.workordersBackListBtn) {
    els.workordersBackListBtn.addEventListener('click', () => {
      state.activeWorkOrderId = '';
      syncRoomSubviewUI();
    });
  }

  function updateDispatchModeHint(mode) {
    if (!els.dispatchModeHint) return;
    if (mode === 'readonly') {
      els.dispatchModeHint.textContent = '只读分析：仅允许阅读代码、运行只读检查与给出方案，不修改文件或推送提交。';
    } else if (mode === 'autopilot') {
      els.dispatchModeHint.textContent = 'Autopilot：在宿主机已有权限边界内自动执行修改与验证，不突破宿主机工作区校验。';
    } else {
      els.dispatchModeHint.textContent = '允许修改（改前确认）：写文件或执行变更命令前在执行会话中发起审批，安全可控。';
    }
  }

  function closeDispatchModal() {
    pendingDispatchContext = null;
    if (els.dispatchModal) els.dispatchModal.classList.add('hidden');
    if (els.dispatchModalError) els.dispatchModalError.classList.add('hidden');
  }

  function extractDispatchTaskSummary(rawText, maxLen = 18) {
    const lines = String(rawText || '').replace(/\r\n/g, '\n').split('\n');
    for (const rawLine of lines) {
      let line = rawLine.trim();
      if (!line) continue;
      if (/^请按以下方案\/共识落地实现/.test(line)) continue;
      if (/^[-*_`#>|:\s]{3,}$/.test(line)) continue;
      line = line
        .replace(/^#{1,6}\s+/, '')
        .replace(/^(?:[-*+]|\d+[.)、])\s+/, '')
        .replace(/\*\*|__|~~|`/g, '')
        .replace(/^(?:结论|总结|建议落地|建议|方案|共识|核心目标|任务|需求)[：:]\s*/, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (line.length < 2) continue;
      return line.length > maxLen ? `${line.slice(0, maxLen)}…` : line;
    }
    return '';
  }

  function buildDispatchSessionTitle(rawText, sourceTitle) {
    const taskPart = extractDispatchTaskSummary(rawText, 18);
    const src = String(sourceTitle || '').trim().slice(0, 20);
    if (taskPart && src) return `${taskPart}-${src}`.slice(0, 60);
    if (taskPart) return taskPart.slice(0, 60);
    if (src) return `任务-${src}`.slice(0, 60);
    return '派单任务';
  }

  function openDispatchModal({ message, sourceSession }) {
    if (!els.dispatchModal || !els.dispatchTargetsList || !sourceSession) return;
    const isFromRoom = isRoomSession(sourceSession);

    const participants = isFromRoom && Array.isArray(sourceSession.participants)
      ? sourceSession.participants
      : (sourceSession.hostId ? [sourceSession.hostId] : []);
    const participantSet = new Set(participants);
    const candidateHosts = [];
    for (const hid of participants) {
      const h = state.hosts.find((item) => item && item.hostId === hid);
      candidateHosts.push(h || { hostId: hid, displayName: hid, online: false, adapterType: 'dsh' });
    }
    for (const h of state.hosts) {
      if (h && h.online && !participantSet.has(h.hostId)) {
        candidateHosts.push(h);
      }
    }

    const repo = (sourceSession.projectRepo && sourceSession.projectRepo.repo) ? sourceSession.projectRepo : null;
    const repoName = repo && repo.repo ? String(repo.repo).trim() : '';

    // Sort candidate hosts: when projectRepo is bound, online + workspace-matched nodes float to top
    const hostMatchMap = new Map();
    for (const h of candidateHosts) {
      hostMatchMap.set(h.hostId, repoName ? matchHostProjectWorkspace(h, repoName) : null);
    }
    if (repoName) {
      candidateHosts.sort((a, b) => {
        const aReady = a.online && hostMatchMap.get(a.hostId) ? 2 : (a.online ? 1 : 0);
        const bReady = b.online && hostMatchMap.get(b.hostId) ? 2 : (b.online ? 1 : 0);
        if (aReady !== bReady) return bReady - aReady;
        const aIn = participantSet.has(a.hostId) ? 1 : 0;
        const bIn = participantSet.has(b.hostId) ? 1 : 0;
        return bIn - aIn;
      });
    }

    const matchedOnlineHosts = repoName
      ? candidateHosts.filter((h) => h.online && hostMatchMap.get(h.hostId))
      : [];
    const preferredHostId = (message && message.senderId) || (!isFromRoom ? sourceSession.hostId : '') || '';
    const preferredCandidate = repoName
      ? matchedOnlineHosts.find((h) => h.hostId === preferredHostId)
      : candidateHosts.find((h) => h.hostId === preferredHostId && h.online);
    const firstMatchedOnline = matchedOnlineHosts[0] || null;
    const firstOnline = candidateHosts.find((h) => h.online);
    const preselectedHostId = (preferredCandidate && preferredCandidate.hostId)
      || (firstMatchedOnline && firstMatchedOnline.hostId)
      || (firstOnline && firstOnline.hostId)
      || (candidateHosts[0] && candidateHosts[0].hostId)
      || '';

    const rawContent = String((message && message.content) || '').trim();
    const sourceSnippet = rawContent.replace(/\s+/g, ' ').slice(0, 140);
    let inferredCommit = '';
    let sourceGitRepo = repoName;
    if (!sourceGitRepo && !isFromRoom && sourceSession.hostId && sourceSession.workspaceId) {
      const srcHost = state.hosts.find((h) => h && h.hostId === sourceSession.hostId);
      const srcTree = (srcHost && Array.isArray(srcHost.workspaceTree)) ? srcHost.workspaceTree : [];
      const srcWs = srcTree.find((w) => w && w.workspaceId === sourceSession.workspaceId);
      if (srcWs && srcWs.git && srcWs.git.repo) {
        sourceGitRepo = String(srcWs.git.repo);
      }
    }
    if (repoName) {
      for (const h of candidateHosts) {
        const matched = hostMatchMap.get(h.hostId);
        if (matched && matched.git && matched.git.commit) {
          inferredCommit = matched.git.commit;
          break;
        }
      }
    }

    pendingDispatchContext = {
      sourceSession,
      isFromRoom,
      sourceMessageId: (message && message.messageId) || '',
      sourceTurnId: (message && (message.turnId || message.replyToTurnId)) || '',
      sourceSnippet,
      baselineRef: (repo && repo.ref) || '',
      baselineCommit: inferredCommit,
    };

    if (els.dispatchContextSummary) {
      els.dispatchContextSummary.textContent = '';
      const line1 = document.createElement('div');
      const strong1 = document.createElement('strong');
      strong1.textContent = isFromRoom
        ? `来源群聊：${sourceSession.title || 'Group Chat'}`
        : `来源会话：${sourceSession.title || '新对话'}`;
      line1.appendChild(strong1);
      els.dispatchContextSummary.appendChild(line1);

      if (repo && repo.repo) {
        const line2 = document.createElement('div');
        const refPart = repo.ref ? ` @ ${repo.ref}` : '';
        const commitPart = inferredCommit ? ` · 基准 Commit ${inferredCommit.slice(0, 7)}` : '';
        line2.textContent = `项目仓库：${repo.repo}${refPart}${commitPart}`;
        els.dispatchContextSummary.appendChild(line2);
      } else if (!isFromRoom && sourceSession.workspaceTitle) {
        const line2 = document.createElement('div');
        line2.textContent = `当前工作区：${sourceSession.workspaceTitle}${sourceGitRepo ? `（${sourceGitRepo}）` : ''}`;
        els.dispatchContextSummary.appendChild(line2);
      }
      if (sourceSnippet) {
        const line3 = document.createElement('div');
        line3.textContent = `引用摘录：${sourceSnippet}${rawContent.length > 140 ? '…' : ''}`;
        els.dispatchContextSummary.appendChild(line3);
      }
    }

    els.dispatchTargetsList.textContent = '';
    if (repoName && matchedOnlineHosts.length === 0) {
      const blockBanner = document.createElement('div');
      blockBanner.className = 'wo-blocking-banner';
      blockBanner.setAttribute('role', 'alert');
      blockBanner.textContent = `阻塞提示：当前没有在线节点匹配项目仓库 ${repoName} 的本地工作目录，无法发起派单。请先在目标机器初始化仓库后重试。`;
      els.dispatchTargetsList.appendChild(blockBanner);
    }

    const targetRowControls = [];
    const syncDispatchTargetSelection = (activeHostId) => {
      for (const item of targetRowControls) {
        const active = item.hostId === activeHostId;
        item.radio.checked = active;
        item.row.classList.toggle('is-selected', active);
        item.modelRow.classList.toggle('hidden', !active);
        if (item.wsRow) item.wsRow.classList.toggle('hidden', !active);
      }
      if (els.dispatchConfirmBtn) {
        if (repoName) {
          const activeHost = candidateHosts.find((h) => h.hostId === activeHostId);
          const ready = Boolean(activeHost && activeHost.online && hostMatchMap.get(activeHost.hostId));
          els.dispatchConfirmBtn.disabled = !ready;
        } else {
          els.dispatchConfirmBtn.disabled = false;
        }
      }
    };
    for (const h of candidateHosts) {
      const isSelected = h.hostId === preselectedHostId;
      const matchedWs = hostMatchMap.get(h.hostId);
      const row = document.createElement('div');
      row.className = `dispatch-target-row${isSelected ? ' is-selected' : ''}`;
      row.title = hostTooltip(h);

      const head = document.createElement('label');
      head.className = 'dispatch-target-head';
      const radio = document.createElement('input');
      radio.type = 'radio';
      radio.name = 'dispatch-target-host';
      radio.value = h.hostId;
      radio.checked = isSelected;

      const info = document.createElement('div');
      info.className = 'dispatch-target-info';
      const top = document.createElement('div');
      top.className = 'dispatch-target-top';
      const dot = document.createElement('span');
      dot.className = `dot ${h.online ? 'online' : 'offline'}`;
      const name = document.createElement('span');
      name.className = 'dispatch-target-name';
      name.textContent = h.displayName || h.hostId;
      const adp = document.createElement('span');
      adp.className = 'wo-pill';
      adp.textContent = String(h.adapterType || 'dsh').toUpperCase();
      top.appendChild(dot);
      top.appendChild(name);
      top.appendChild(adp);
      if (repoName) {
        const matchPill = document.createElement('span');
        matchPill.className = matchedWs ? 'wo-match-pill is-matched' : 'wo-match-pill is-unmatched';
        matchPill.textContent = matchedWs ? '已匹配项目' : '无匹配工作目录';
        top.appendChild(matchPill);
      }
      if (!h.online) {
        const off = document.createElement('span');
        off.className = 'wo-status-pill is-offline';
        off.textContent = '离线';
        top.appendChild(off);
      }
      if (!participantSet.has(h.hostId)) {
        const ext = document.createElement('span');
        ext.className = 'wo-pill';
        ext.textContent = isFromRoom ? '群外在线节点' : '其他在线节点';
        top.appendChild(ext);
      }
      info.appendChild(top);

      const pCfg = (isFromRoom && sourceSession.participantConfigs && sourceSession.participantConfigs[h.hostId]) || {};
      const subParts = [];
      if (h.machine) subParts.push(h.machine);
      if (pCfg.rolePrompt) subParts.push(`角色：${String(pCfg.rolePrompt).slice(0, 24)}`);
      if (subParts.length > 0) {
        const sub = document.createElement('div');
        sub.className = 'dispatch-target-sub';
        sub.textContent = subParts.join(' · ');
        info.appendChild(sub);
      }

      head.appendChild(radio);
      head.appendChild(info);
      row.appendChild(head);

      let wsRow = null;
      if (!isFromRoom) {
        const workspaces = (Array.isArray(h.workspaceTree) ? h.workspaceTree : [])
          .filter((w) => w && w.workspaceId && w.workspaceId !== '__ungrouped__');
        wsRow = document.createElement('div');
        wsRow.className = `dispatch-target-model-row${isSelected ? '' : ' hidden'}`;
        const wsLabel = document.createElement('span');
        wsLabel.className = 'dispatch-target-model-label';
        wsLabel.textContent = '工作区';
        const wsSelect = document.createElement('select');
        wsSelect.className = 'host-select dispatch-target-model-select dispatch-target-workspace-select';
        wsSelect.dataset.hostId = h.hostId;
        wsSelect.setAttribute('aria-label', `${h.displayName || h.hostId} 执行工作区`);

        const defaultWsOpt = document.createElement('option');
        defaultWsOpt.value = '';
        defaultWsOpt.textContent = '默认隔离目录';
        wsSelect.appendChild(defaultWsOpt);

        let defaultWsId = '';
        for (const w of workspaces) {
          const opt = document.createElement('option');
          opt.value = w.workspaceId;
          opt.textContent = w.title || w.workspaceId;
          wsSelect.appendChild(opt);
          if (!defaultWsId && h.hostId === sourceSession.hostId && sourceSession.workspaceId && w.workspaceId === sourceSession.workspaceId) {
            defaultWsId = w.workspaceId;
          } else if (!defaultWsId && sourceGitRepo && w.git && w.git.repo && String(w.git.repo).toLowerCase() === sourceGitRepo.toLowerCase()) {
            defaultWsId = w.workspaceId;
          }
        }
        wsSelect.value = defaultWsId;
        wsRow.appendChild(wsLabel);
        wsRow.appendChild(wsSelect);
        row.appendChild(wsRow);
      }

      const modelRow = document.createElement('div');
      modelRow.className = `dispatch-target-model-row${isSelected ? '' : ' hidden'}`;
      const modelLabel = document.createElement('span');
      modelLabel.className = 'dispatch-target-model-label';
      modelLabel.textContent = '模型';
      const modelSelect = document.createElement('select');
      modelSelect.className = 'host-select dispatch-target-model-select';
      modelSelect.dataset.hostId = h.hostId;
      modelSelect.setAttribute('aria-label', `${h.displayName || h.hostId} 执行模型`);

      const availableModels = Array.isArray(h.models)
        ? h.models.map((m) => String(m || '').trim()).filter(Boolean)
        : [];
      const fallbackDefaultModel = h.defaultModel || availableModels[0] || '';
      const defaultOpt = document.createElement('option');
      defaultOpt.value = '';
      defaultOpt.textContent = fallbackDefaultModel ? `默认模型（${fallbackDefaultModel}）` : '默认模型';
      modelSelect.appendChild(defaultOpt);

      const optionSet = new Set(availableModels);
      if (pCfg.model && !optionSet.has(pCfg.model)) {
        optionSet.add(pCfg.model);
      }
      for (const mName of optionSet) {
        const opt = document.createElement('option');
        opt.value = mName;
        opt.textContent = mName;
        modelSelect.appendChild(opt);
      }
      modelSelect.value = pCfg.model || (!isFromRoom && h.hostId === sourceSession.hostId ? (state.selectedModel || '') : '');

      modelRow.appendChild(modelLabel);
      modelRow.appendChild(modelSelect);
      row.appendChild(modelRow);

      targetRowControls.push({ hostId: h.hostId, row, radio, modelRow, wsRow });
      radio.addEventListener('change', () => {
        if (radio.checked) {
          syncDispatchTargetSelection(h.hostId);
        }
      });

      els.dispatchTargetsList.appendChild(row);
    }

    if (els.dispatchModeSelect) {
      const isKid = Boolean(state.member && state.member.role === 'kid');
      const autopilotOpt = els.dispatchModeSelect.querySelector('option[value="autopilot"]');
      if (autopilotOpt) autopilotOpt.disabled = isKid;
      const defaultMode = isKid ? 'hitl' : (state.defaultExecutionMode === 'hitl' ? 'hitl' : 'autopilot');
      els.dispatchModeSelect.value = defaultMode;
      updateDispatchModeHint(defaultMode);
    }
    if (els.dispatchPromptInput) {
      els.dispatchPromptInput.value = [
        '请按以下方案/共识落地实现并完成必要验证：',
        '',
        rawContent,
      ].join('\n');
    }
    if (els.dispatchTitleInput) {
      els.dispatchTitleInput.value = buildDispatchSessionTitle(rawContent, sourceSession.title || '');
    }
    if (els.dispatchModalError) els.dispatchModalError.classList.add('hidden');
    syncDispatchTargetSelection(preselectedHostId);
    els.dispatchModal.classList.remove('hidden');
  }

  if (els.dispatchModeSelect) {
    els.dispatchModeSelect.addEventListener('change', () => {
      updateDispatchModeHint(els.dispatchModeSelect.value);
    });
  }
  if (els.dispatchModalClose) {
    els.dispatchModalClose.addEventListener('click', () => closeDispatchModal());
  }
  if (els.dispatchCancelBtn) {
    els.dispatchCancelBtn.addEventListener('click', () => closeDispatchModal());
  }
  if (els.dispatchModal) {
    els.dispatchModal.addEventListener('click', (e) => {
      if (e.target === els.dispatchModal) closeDispatchModal();
    });
  }
  if (els.dispatchSubmitBtn) {
    els.dispatchSubmitBtn.addEventListener('click', async () => {
      const ctx = pendingDispatchContext || {};
      const roomId = ctx.sourceSession && ctx.sourceSession.sessionId;
      if (!roomId) return;

      const selectedRadio = els.dispatchTargetsList
        ? els.dispatchTargetsList.querySelector('input[type="radio"][name="dispatch-target-host"]:checked')
        : null;
      const targetHostId = selectedRadio ? String(selectedRadio.value || '').trim() : '';
      const modelOverrides = {};
      const workspaceOverrides = {};
      if (els.dispatchTargetsList && targetHostId) {
        const sel = Array.from(els.dispatchTargetsList.querySelectorAll('.dispatch-target-model-select:not(.dispatch-target-workspace-select)'))
          .find((el) => el.dataset.hostId === targetHostId);
        if (sel && sel.value) {
          modelOverrides[targetHostId] = sel.value;
        }
        const wsSel = Array.from(els.dispatchTargetsList.querySelectorAll('.dispatch-target-workspace-select'))
          .find((el) => el.dataset.hostId === targetHostId);
        if (wsSel && wsSel.value) {
          const opt = wsSel.options[wsSel.selectedIndex];
          workspaceOverrides[targetHostId] = {
            workspaceId: wsSel.value,
            workspaceTitle: opt ? opt.textContent : '',
          };
        }
      }
      const isKid = Boolean(state.member && state.member.role === 'kid');
      const executionMode = (els.dispatchModeSelect && els.dispatchModeSelect.value)
        || (isKid ? 'hitl' : (state.defaultExecutionMode === 'hitl' ? 'hitl' : 'autopilot'));
      const prompt = els.dispatchPromptInput ? els.dispatchPromptInput.value.trim() : '';

      if (!targetHostId) {
        if (els.dispatchModalError) {
          els.dispatchModalError.textContent = '请选择 1 位执行人。';
          els.dispatchModalError.classList.remove('hidden');
        }
        return;
      }
      if (!prompt) {
        if (els.dispatchModalError) {
          els.dispatchModalError.textContent = '任务指令不能为空。';
          els.dispatchModalError.classList.remove('hidden');
        }
        return;
      }

      const customTitle = els.dispatchTitleInput ? els.dispatchTitleInput.value.trim() : '';
      const title = (customTitle || buildDispatchSessionTitle(prompt, ctx.sourceSession.title || '')).slice(0, 80);

      els.dispatchSubmitBtn.disabled = true;
      if (els.dispatchModalError) els.dispatchModalError.classList.add('hidden');
      try {
        if (ctx.isFromRoom) {
          const res = await api(`/api/sessions/${encodeURIComponent(roomId)}/work-orders`, {
            method: 'POST',
            body: JSON.stringify({
              title,
              prompt,
              targetHostId,
              targetHostIds: [targetHostId],
              modelOverrides,
              executionMode,
              sourceMessageId: ctx.sourceMessageId || '',
              sourceTurnId: ctx.sourceTurnId || '',
              sourceSnippet: ctx.sourceSnippet || '',
              baselineRef: ctx.baselineRef || '',
              baselineCommit: ctx.baselineCommit || '',
            }),
          });
          const workOrder = res && res.workOrder;
          if (!workOrder || !workOrder.workOrderId) {
            throw new Error('创建派单失败，请重试。');
          }
          upsertRoomWorkOrder(roomId, workOrder);
          closeDispatchModal();
          loadMessages(roomId).catch(() => {});
          openWorkOrderDetail(workOrder.workOrderId);
        } else {
          const wsPick = workspaceOverrides[targetHostId] || {};
          const res = await api('/api/sessions', {
            method: 'POST',
            body: JSON.stringify({
              hostId: targetHostId,
              title,
              workspaceId: wsPick.workspaceId || '',
              workspaceTitle: wsPick.workspaceTitle || '',
              executionMode,
              sourceSessionId: roomId,
              sourceTurnId: ctx.sourceTurnId || '',
              replyToTurnId: ctx.sourceTurnId || '',
              appendDispatchNotice: true,
            }),
          });
          const newSession = res && res.session;
          if (!newSession || !newSession.sessionId) {
            throw new Error('创建执行会话失败，请重试。');
          }
          if (!state.sessions.some((s) => s.sessionId === newSession.sessionId)) {
            state.sessions.unshift(newSession);
          }
          const pickedModel = modelOverrides[targetHostId] || '';
          closeDispatchModal();
          renderSessions();
          state.selectedHostId = targetHostId;
          await selectSession(newSession.sessionId);
          if (pickedModel) {
            state.selectedModel = pickedModel;
            els.modelSelect.value = pickedModel;
            updateModelSelectLabel();
          }
          await dispatchTurn({
            prompt,
            attachments: [],
            deliveryMode: 'normal',
            executionModeOverride: executionMode,
          });
        }
      } catch (err) {
        if (els.dispatchModalError) {
          els.dispatchModalError.textContent = (err && err.message) || '派单失败，请重试。';
          els.dispatchModalError.classList.remove('hidden');
        }
      } finally {
        els.dispatchSubmitBtn.disabled = false;
      }
    });
  }

  async function dispatchTurn({
    prompt,
    pageContext,
    attachments = [],
    deliveryMode = 'normal',
    executionModeOverride = '',
    replyTo = null,
    retrySteerBody = null,
  }) {
    if (state.sendingTurn) return;
    state.sendingTurn = true;
    const replyToMessageId = (replyTo && replyTo.messageId) ? String(replyTo.messageId) : '';
    const replyToMeta = replyToMessageId
      ? {
          messageId: replyToMessageId,
          role: replyTo.role || '',
          senderName: replyTo.senderName || '',
          snippet: replyTo.snippet || '',
        }
      : null;
    const optimisticId = `opt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const optimisticMsg = {
      messageId: optimisticId,
      role: 'user',
      content: deliveryMode === 'steer' ? `⚡ ${prompt}` : prompt,
      attachments,
      ...(replyToMessageId ? { replyToMessageId, replyToMeta } : {}),
      createdAt: new Date().toISOString(),
      _optimistic: true,
    };

    els.sendBtn.disabled = true;
    if (els.steerBtn) els.steerBtn.disabled = true;
    let createdFreshSessionId = '';
    let targetSessionId = '';
    let queuedSteerBody = null;
    try {
      if (!state.activeSessionId) {
        await createNewSession();
        createdFreshSessionId = state.activeSessionId || '';
      }
      targetSessionId = state.activeSessionId;

      state.messages.push(optimisticMsg);
      state.autoScrollPinned = true;
      renderMessages({ forceScroll: true });

      const activeForTurn = state.sessions.find((s) => s.sessionId === targetSessionId);
      const handoff = activeForTurn?.isSuperMaster && Boolean(activeForTurn.lastSuperMasterHostId
        && activeForTurn.lastSuperMasterHostId !== activeForTurn.hostId);
      const handoffLabel = '正在准备交接上下文…';
      const turnReasoningOverride = typeof getActiveTurnReasoningOverride === 'function'
        ? getActiveTurnReasoningOverride(activeForTurn)
        : ((activeForTurn && activeForTurn.isSuperMaster && typeof smPanelState !== 'undefined' && smPanelState.turnReasoningOverride)
          ? smPanelState.turnReasoningOverride
          : '');
      const body = retrySteerBody || {
        prompt,
        ...(pageContext ? { pageContext } : {}),
        attachments,
        ...(replyToMessageId ? { replyToMessageId } : {}),
        model: state.selectedModel || undefined,
        executionMode: executionModeOverride || state.executionMode || state.defaultExecutionMode || 'autopilot',
        deliveryMode,
        ...(turnReasoningOverride ? { reasoningEffort: turnReasoningOverride } : {}),
      };
      if (retrySteerBody || (deliveryMode === 'steer' && activeForTurn?.isSuperMaster
        && !isRoomSession(activeForTurn) && !activeForTurn.hidden && !activeForTurn.archivedAt
        && !activeForTurn.rolloverTargetId && !activeForTurn.workOrderId && !activeForTurn.targetWorkOrderId
        && (!activeForTurn.sessionRole || activeForTurn.sessionRole === 'super_master'))) {
        queuedSteerBody = body;
      }
      const send = async (payload) => {
        if (handoff && state.activeSessionId === targetSessionId) {
          setSessionSyncing(true, { timeoutMs: 0, label: handoffLabel });
          renderMessages();
        }
        let result;
        try {
          result = await api(`/api/sessions/${encodeURIComponent(targetSessionId)}/turns`, {
            method: 'POST',
            body: JSON.stringify(payload),
          });
        } finally {
          if (handoff && state.activeSessionId === targetSessionId && state.syncingSessionLabel === handoffLabel) {
            setSessionSyncing(false);
            renderMessages();
          }
        }
        if (queuedSteerBody) {
          const acknowledged = result?.queued
            ? result.queued === true && QueueManager.isQueueSnapshot(result, targetSessionId)
            : typeof result?.turnId === 'string' && result.turnId
              && typeof result.message?.messageId === 'string' && result.message.messageId;
          if (!acknowledged) throw new Error('未收到有效的提交回执，请用原草稿重试。');
        }
        return result;
      };
      const data = await (queuedSteerBody
        ? serverQueue.append(targetSessionId, queuedSteerBody, send)
        : send(body));
      if (queuedSteerBody && state.pendingComposerSteer?.sessionId === targetSessionId) {
        state.pendingComposerSteer = null;
      }
      if (body.reasoningEffort) {
        if (activeForTurn?.isSuperMaster && typeof smPanelState !== 'undefined' && smPanelState.turnReasoningOverride === body.reasoningEffort) {
          smPanelState.turnReasoningOverride = '';
          if (state.activeSessionId === targetSessionId && els.smReasoningOnceToggle) {
            els.smReasoningOnceToggle.setAttribute('aria-checked', 'false');
          }
          if (typeof renderSuperMasterReasoningPicker === 'function') renderSuperMasterReasoningPicker();
        } else if (!activeForTurn?.isSuperMaster && typeof directTurnReasoningOverrides !== 'undefined' && directTurnReasoningOverrides.get(targetSessionId) === body.reasoningEffort) {
          directTurnReasoningOverrides.delete(targetSessionId);
          if (state.activeSessionId === targetSessionId && els.smReasoningOnceToggle) {
            els.smReasoningOnceToggle.setAttribute('aria-checked', 'false');
          }
          if (typeof renderSuperMasterReasoningPicker === 'function') renderSuperMasterReasoningPicker();
        }
      }
      if (data.queued) {
        serverQueue.accept(data, targetSessionId);
        if (state.activeSessionId === targetSessionId) {
          state.messages = state.messages.filter((message) => message.messageId !== optimisticId);
          renderMessages();
          showTurnRailPreview('Super Master', '消息已加入队列，将按顺序执行。', 4000);
        }
        return;
      }
      if (data.session && data.session.isSuperMaster) {
        rememberSuperMasterTransition(data.session, data.previousSession);
        if (data.session.sessionId !== targetSessionId) {
          const previousSessionId = targetSessionId;
          const wasOnTarget = state.activeSessionId === previousSessionId;
          const nextDraft = wasOnTarget ? els.promptInput.value : '';
          targetSessionId = data.session.sessionId;
          if (wasOnTarget) {
            if (nextDraft) saveDraft(targetSessionId, nextDraft);
            await selectSession(targetSessionId);
            saveDraft(previousSessionId, '');
            showTurnRailPreview('Super Master', '已自动开启新阶段，携带近期摘要与待办接力。', 4000);
          }
        } else if (state.activeSessionId === targetSessionId) {
          state.selectedHostId = data.session.hostId;
        }
        if (state.activeSessionId === targetSessionId) {
          for (const message of data.systemMessages || []) {
            if (!state.messages.some((m) => m.messageId === message.messageId)) state.messages.push(message);
          }
        }
      }

      const isTargetActive = state.activeSessionId === targetSessionId;
      if (isTargetActive) {
        const persistedMsg = mergeAttachmentFields(
          { ...data.message, _localSent: true, _localSentAt: Date.now() },
          optimisticMsg,
        );
        const optIdx = state.messages.findIndex((m) => m.messageId === optimisticId);
        if (optIdx >= 0) {
          const nativeIds = confirmedNativeMessageIds.get(state.messages[optIdx]);
          if (nativeIds) confirmedNativeMessageIds.set(persistedMsg, nativeIds);
          state.messages[optIdx] = persistedMsg;
        } else if (!state.messages.some((m) => isSameMessage(m, persistedMsg))) {
          state.messages.push(persistedMsg);
        }
        saveDraft(targetSessionId, els.promptInput.value);
      }

      const sess = state.sessions.find((s) => s.sessionId === targetSessionId);
      if (sess) {
        sess.updatedAt = new Date().toISOString();
        if (sess.title === '新对话' && prompt) {
          sess.title = prompt.replace(/\s+/g, ' ').slice(0, 28);
          if (isTargetActive) els.chatTitle.textContent = sess.title;
        }
        renderSessions();
      }

      if (Array.isArray(data.turns)) {
        const roomSessForTurn = state.sessions.find((s) => s.sessionId === targetSessionId);
        const dispatchedBatchId = (data.activeBatch && data.activeBatch.batchId) || '';
        for (const t of data.turns) {
          if (state.retiredTraceTurns.has(JSON.stringify([targetSessionId, t.turnId]))) continue;
          const pid = t.participantId || t.hostId;
          const pMeta = roomSessForTurn ? resolveRoomParticipantMeta(roomSessForTurn, pid) : null;
          const existing = state.roomStreams.get(t.turnId);
          state.roomStreams.set(t.turnId, {
            sessionId: targetSessionId,
            participantId: pid,
            hostId: t.hostId,
            displayName: t.displayName || (pMeta && pMeta.displayName) || pid,
            adapterType: t.adapterType || (pMeta && pMeta.adapterType) || 'dsh',
            sameHostShared: Boolean(pMeta && pMeta.sameHostShared),
            queued: false,
            text: '',
            tool: '已派发，等待响应…',
            startedAt: Date.now(),
            ...existing,
            awaiting: existing ? Boolean(existing.awaiting) : true,
            replyToTurnId: t.replyToTurnId || data.turnId || existing?.replyToTurnId || '',
            batchId: dispatchedBatchId || existing?.batchId || '',
          });
        }
        const roomSess = state.sessions.find((s) => s.sessionId === targetSessionId);
        if (roomSess) {
          roomSess.updatedAt = new Date().toISOString();
          roomSess.activeTurnCount = countLiveRoomStreams(targetSessionId);
          roomSess.busy = roomSess.activeTurnCount > 0;
          roomSess.activeBatch = data.activeBatch || null;
          roomSess.chainPhase = data.activeBatch ? 'worker_batch' : '';
          renderSessions();
          if (isTargetActive) renderRoomBatchBanner(roomSess);
        }
      } else if (deliveryMode !== 'steer' || !state.sessionStreams.has(targetSessionId)) {
        const existing = state.sessionStreams.get(targetSessionId);
        if (!state.retiredTraceTurns.has(JSON.stringify([targetSessionId, data.turnId]))
          && (!existing || (existing.turnId !== data.turnId && existing.startedAt < getMessageTimestampMs(optimisticMsg)))) {
          upsertSessionStream(targetSessionId, () => ({
            turnId: data.turnId,
            awaiting: true,
            handoff,
            text: '',
            tool: '已发送到宿主机，等待响应…',
            tools: [],
          }));
        }
      } else {
        upsertSessionStream(targetSessionId, (s) => {
          const label = '⚡ 已插队注入新指令，正在转向…';
          return { ...s, tool: label, ...appendExecutionStep(s, label) };
        });
      }
      if (isTargetActive) {
        renderMessages();
        renderStreamingControls();
      } else {
        renderSessions();
      }
    } catch (err) {
      const isTargetActive = !targetSessionId || state.activeSessionId === targetSessionId;
      if (queuedSteerBody) {
        const clientItemId = serverQueue.pendingAppendId(targetSessionId, queuedSteerBody);
        state.pendingComposerSteer = clientItemId
          ? { sessionId: targetSessionId, body: { ...queuedSteerBody, clientItemId } }
          : null;
      }
      if (isTargetActive) {
        const optIdx = state.messages.findIndex((m) => m.messageId === optimisticId);
        if (optIdx >= 0) state.messages.splice(optIdx, 1);
      }
      // Roll back an empty shell session created solely for this failed first turn
      if (createdFreshSessionId && (!isTargetActive || state.messages.length === 0)) {
        api(`/api/sessions/${encodeURIComponent(createdFreshSessionId)}`, { method: 'DELETE' }).catch(() => {});
        state.sessions = state.sessions.filter((s) => s.sessionId !== createdFreshSessionId);
        if (state.activeSessionId === createdFreshSessionId) {
          state.activeSessionId = null;
          saveActiveSessionId('');
          syncSessionQuery('');
        }
        renderSessions();
      }
      if (isTargetActive) {
        if (!els.promptInput.value.trim()) {
          els.promptInput.value = prompt;
          autoResizePrompt();
        }
        if (attachments.length > 0 && state.pendingAttachments.length === 0) {
          state.pendingAttachments = attachments;
          renderPendingAttachments();
        }
        if (replyTo && replyTo.messageId && !state.pendingReplyTo) {
          state.pendingReplyTo = replyTo;
          renderReplyQuoteBanner();
        }
        saveDraft(state.activeSessionId, els.promptInput.value);
        renderMessages();
        alert(`发送失败，消息已保留在输入框：${(err && err.message) || '网络异常，请重试'}`);
      } else {
        if (targetSessionId && prompt && !readDraft(targetSessionId)) {
          saveDraft(targetSessionId, prompt);
        }
        alert(`发送失败，消息已保存为原会话草稿：${(err && err.message) || '网络异常，请重试'}`);
      }
    } finally {
      state.sendingTurn = false;
      els.sendBtn.disabled = false;
      if (els.steerBtn) els.steerBtn.disabled = false;
      renderStreamingControls();
      if (!state.streamingTurnId && state.activeSessionId) {
        refreshQueue(state.activeSessionId);
      }
    }
  }

  function consumeComposerDraft() {
    const prompt = els.promptInput.value.trim();
    if (state.pendingAttachments.some((a) => a && a.uploading)) {
      alert('仍有文件正在上传中，请稍候片刻再发送。');
      return null;
    }
    if (!prompt && state.pendingAttachments.length === 0) return null;
    const attachments = state.pendingAttachments.slice();
    const replyTo = state.pendingReplyTo ? { ...state.pendingReplyTo } : null;
    state.pendingAttachments = [];
    state.pendingReplyTo = null;
    els.promptInput.value = '';
    autoResizePrompt();
    renderPendingAttachments();
    renderReplyQuoteBanner();
    saveDraft(state.activeSessionId, '');
    return { prompt, attachments, replyTo, pageContext: snapshotPageContext() };
  }

  async function enqueueComposerDraft() {
    const sessionId = state.activeSessionId;
    if (!sessionId || isReadonlyWatchSession(getActiveSession())) return;
    const raw = els.promptInput.value;
    const attachments = state.pendingAttachments.slice();
    const replyTo = state.pendingReplyTo;
    if (attachments.some((item) => item.uploading)) {
      alert('仍有文件正在上传中，请稍候片刻再发送。');
      return;
    }
    if (!raw.trim() && !attachments.length) return;
    const activeSession = getActiveSession();
    const turnReasoningOverride = typeof getActiveTurnReasoningOverride === 'function'
      ? getActiveTurnReasoningOverride(activeSession)
      : '';
    try {
      await serverQueue.append(sessionId, {
        prompt: raw.trim(), attachments, replyTo: replyTo || null,
        pageContext: snapshotPageContext(),
        model: state.selectedModel || null,
        executionMode: state.executionMode || state.defaultExecutionMode || 'autopilot',
        ...(turnReasoningOverride ? { reasoningEffort: turnReasoningOverride } : {}),
      });
      if (turnReasoningOverride) {
        if (activeSession?.isSuperMaster && typeof smPanelState !== 'undefined' && smPanelState.turnReasoningOverride === turnReasoningOverride) {
          smPanelState.turnReasoningOverride = '';
        } else if (!activeSession?.isSuperMaster && typeof directTurnReasoningOverrides !== 'undefined' && directTurnReasoningOverrides.get(sessionId) === turnReasoningOverride) {
          directTurnReasoningOverrides.delete(sessionId);
        }
        if (state.activeSessionId === sessionId && els.smReasoningOnceToggle) {
          els.smReasoningOnceToggle.setAttribute('aria-checked', 'false');
        }
        if (typeof renderSuperMasterReasoningPicker === 'function') renderSuperMasterReasoningPicker();
      }
      if (state.activeSessionId === sessionId && els.promptInput.value === raw
        && state.pendingReplyTo === replyTo && state.pendingAttachments.length === attachments.length
        && attachments.every((item, index) => state.pendingAttachments[index] === item)) {
        consumeComposerDraft();
      }
    } catch (err) { alert(`加入队列失败，输入内容已保留，请重试：${err.message}`); }
  }

  async function submitComposerDraft(deliveryMode) {
    let retrySteerBody = null;
    const retry = state.pendingComposerSteer;
    if (retry && retry.sessionId === state.activeSessionId) {
      const body = retry.body;
      if (body.prompt === els.promptInput.value.trim()
        && (body.replyToMessageId || '') === (state.pendingReplyTo?.messageId || '')
        && JSON.stringify(body.attachments) === JSON.stringify(state.pendingAttachments)) {
        if (state.sendingTurn || isReadonlyWatchSession(getActiveSession())) return;
        retrySteerBody = body;
      } else {
        state.pendingComposerSteer = null;
      }
    }
    if (!retrySteerBody && deliveryMode === 'normal' && state.activeSessionId && (state.streamingTurnId || state.sendingTurn
      || state.queuedTurns.some((item) => item.sessionId === state.activeSessionId))) {
      await enqueueComposerDraft();
      return;
    }
    const draft = consumeComposerDraft();
    if (!draft) return;

    await dispatchTurn({ ...draft, deliveryMode: retrySteerBody ? 'steer' : deliveryMode, retrySteerBody });
  }

  els.composerForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    await submitComposerDraft('normal');
  });

  if (els.steerBtn) {
    els.steerBtn.addEventListener('click', () => submitComposerDraft('steer'));
  }

  els.stopBtn.addEventListener('click', async () => {
    const activeSess = getActiveSession();
    if (state.stoppingTurn) return;
    state.stoppingTurn = true;
    try {
      if (isRoomSession(activeSess)) {
        const turns = getActiveRoomStreams().filter((rs) => !rs.unsynced).map((rs) => ({ hostId: rs.hostId, turnId: rs.turnId }));
        await api(`/api/sessions/${encodeURIComponent(activeSess.sessionId)}/stop`, {
          method: 'POST', body: JSON.stringify({ turns }),
        });
        for (const turn of turns) state.roomStreams.delete(turn.turnId);
        activeSess.busy = false;
        activeSess.activeTurnCount = 0;
        renderSessions();
        renderMessages();
        renderStreamingControls();
        return;
      }
      if (!state.streamingTurnId) return;
      await sendHostCommand({
        hostId: state.selectedHostId, sessionId: state.activeSessionId,
        type: 'turn.cancel', turnId: state.streamingTurnId, payload: {},
      });
    } catch (error) { alert(`停止失败：${error.message}`); }
    finally { state.stoppingTurn = false; }
  });

  async function sendApprovalDecision(decision) {
    const pending = state.pendingApproval;
    if (!pending || state.approvalSubmitting) return;
    state.approvalSubmitting = true;
    els.approvalAllowBtn.disabled = els.approvalRejectBtn.disabled = true;
    try {
      await sendHostCommand({
        hostId: pending.hostId || state.selectedHostId, sessionId: state.activeSessionId,
        type: 'turn.approval_decision', turnId: pending.turnId,
        payload: { approvalId: pending.approvalId, decision },
      });
      if (state.pendingApproval === pending) state.pendingApproval = null;
      renderApproval();
      scheduleLiveStreamRender({ isRoom: isRoomSession(getActiveSession()), turnId: pending.turnId });
    } catch (error) { alert(`审批发送失败：${error.message}`); }
    finally {
      state.approvalSubmitting = false;
      els.approvalAllowBtn.disabled = els.approvalRejectBtn.disabled = false;
    }
  }

  bindComposerMenu(els.composerMoreBtn, els.composerMoreMenu);
  els.composerMoreMenu.addEventListener('click', (e) => {
    const opt = e.target.closest('[data-mode]');
    if (!opt) return;
    state.executionMode = opt.dataset.mode;
    try { localStorage.setItem('hub_exec_mode_v2', state.executionMode); } catch {}
    renderExecutionModes();
    closeComposerMenu(els.composerMoreBtn, els.composerMoreMenu, true);
  });

  els.approvalAllowBtn.addEventListener('click', () => sendApprovalDecision('allowed-once'));
  els.approvalRejectBtn.addEventListener('click', () => sendApprovalDecision('rejected'));

  if (els.readonlyWatchContent) {
    els.readonlyWatchContent.addEventListener('click', () => {
      if (window.matchMedia && window.matchMedia('(max-width: 768px)').matches) {
        els.readonlyWatchBanner.classList.toggle('expanded');
      }
    });
  }

  if (els.readonlyCopyIdBtn) {
    els.readonlyCopyIdBtn.addEventListener('click', async () => {
      const meta = getActiveDesktopWatchMeta();
      if (!meta || !meta.desktopSession || !meta.desktopSession.sessionId) return;
      const sid = meta.desktopSession.sessionId;
      try {
        await navigator.clipboard.writeText(sid);
        els.readonlyCopyIdBtn.classList.add('is-copied');
        setTimeout(() => {
          els.readonlyCopyIdBtn.classList.remove('is-copied');
        }, 1800);
      } catch {
        alert(`Session ID: ${sid}`);
      }
    });
  }

  if (els.readonlyQuoteBtn) {
    els.readonlyQuoteBtn.addEventListener('click', async () => {
      const meta = getActiveDesktopWatchMeta();
      if (!meta || !meta.desktopSession) return;
      const sid = meta.desktopSession.sessionId;
      const name = meta.desktopSession.title || sid.slice(0, 8);
      const quotePrefix = `[参考桌面 App 会话「${name}」 session_id=${sid}] `;
      try {
        await createNewSession({
          hostId: meta.host.hostId,
          workspaceId: meta.workspace.workspaceId,
          workspaceTitle: meta.workspace.title,
          workspacePath: meta.workspace.path || '',
        });
        if (els.composerWrap) els.composerWrap.classList.remove('hidden');
        els.promptInput.disabled = false;
        els.sendBtn.disabled = false;
        const cur = els.promptInput.value || '';
        if (!cur.includes(sid)) {
          els.promptInput.value = cur.trim() ? `${quotePrefix}\n${cur}` : quotePrefix;
          syncComposerActionButtons();
        }
        els.promptInput.focus();
      } catch (err) {
        alert(`创建网页对话失败：${err.message}`);
      }
    });
  }

  async function sendQuestionAnswer({ cancelled = false } = {}) {
    const pq = state.pendingQuestion;
    if (!pq || state.questionSubmitting) return;
    const answers = cancelled
      ? []
      : pq.questions.map((q) => {
        const draft = pq.drafts[q.id] || { selected: [], custom: '' };
        const custom = String(draft.custom || '').trim();
        return {
          id: q.id,
          selected: Array.isArray(draft.selected) ? draft.selected : [],
          ...(custom ? { custom } : {}),
        };
      });
    state.questionSubmitting = true;
    els.questionSubmitBtn.disabled = els.questionCancelBtn.disabled = true;
    try {
      await sendHostCommand({
        hostId: pq.hostId || state.selectedHostId, sessionId: state.activeSessionId,
        type: 'turn.question_answer', turnId: pq.turnId,
        payload: { questionId: pq.questionId, cancelled, answers },
      });
      if (state.pendingQuestion === pq) state.pendingQuestion = null;
      renderQuestion();
      scheduleLiveStreamRender({ isRoom: isRoomSession(getActiveSession()), turnId: pq.turnId });
    } catch (error) { alert(`回答发送失败：${error.message}`); }
    finally {
      state.questionSubmitting = false;
      els.questionSubmitBtn.disabled = els.questionCancelBtn.disabled = false;
    }
  }

  if (els.questionSubmitBtn) {
    els.questionSubmitBtn.addEventListener('click', () => sendQuestionAnswer({ cancelled: false }));
  }
  if (els.questionCancelBtn) {
    els.questionCancelBtn.addEventListener('click', () => sendQuestionAnswer({ cancelled: true }));
  }

  // Catch up cleanly whenever mobile browser returns from background or wakes from bfcache
  async function resumeFromBackground({ forceReconnect = false } = {}) {
    if (!state.member || state.resumingVisibility) return;
    state.resumingVisibility = true;
    try {
      const hiddenMs = state.hiddenAt ? (Date.now() - state.hiddenAt) : 0;
      state.hiddenAt = 0;
      const wsHealthy = Boolean(
        state.wsConnected
        && state.ws
        && state.ws.readyState === WebSocket.OPEN
        && state.wsProbeAckId === null
        && (!state.wsLastActivityAt || (Date.now() - state.wsLastActivityAt) < 60000),
      );
      const shouldReconnect = forceReconnect || !wsHealthy || hiddenMs > 8000;
      loadHosts().catch(() => {});
      if (shouldReconnect) {
        // Reconnect & re-join `session:<id>` BEFORE requesting `/messages`
        // so half-open mobile TCP sockets are replaced and `session.history` is never dropped.
        await connectRealtime().catch(() => {});
      }
      await syncSuperMasterAndSessionState();
      if (queueSyncRetry.failed && state.activeSessionId && queueSyncRetry.sessionId === state.activeSessionId) {
        refreshQueue(state.activeSessionId, { resetRetry: true });
      }
    } finally {
      state.resumingVisibility = false;
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      state.hiddenAt = Date.now();
      pauseGameAutoPlay();
      return;
    }
    if (document.visibilityState === 'visible') {
      ensureLiveTurnTimerTicker();
      if (state.member) resumeFromBackground().catch(() => {});
      else if (queueSyncRetry.failed && state.activeSessionId && queueSyncRetry.sessionId === state.activeSessionId) {
        refreshQueue(state.activeSessionId, { resetRetry: true });
      }
    }
  });

  window.addEventListener('pageshow', (e) => {
    if (e.persisted && state.member) {
      resumeFromBackground({ forceReconnect: true }).catch(() => {});
    }
  });

  window.addEventListener('online', () => {
    if (state.member) {
      resumeFromBackground({ forceReconnect: true }).catch(() => {});
    } else if (queueSyncRetry.failed && state.activeSessionId && queueSyncRetry.sessionId === state.activeSessionId) {
      refreshQueue(state.activeSessionId, { resetRetry: true });
    }
  });

  try {
    const lastTheme = localStorage.getItem('hub_last_theme_v1');
    if (['tech', 'business', 'playful'].includes(lastTheme)) {
      document.documentElement.setAttribute('data-theme', lastTheme);
      if (els.metaThemeColor && THEME_META_COLOR[lastTheme]) {
        els.metaThemeColor.setAttribute('content', THEME_META_COLOR[lastTheme]);
      }
    }
  } catch {}

  if (els.bootRetryBtn) {
    els.bootRetryBtn.addEventListener('click', () => {
      bootstrap().catch((err) => showBootError(err && err.message));
    });
  }
  if (els.bootLoginBtn) {
    els.bootLoginBtn.addEventListener('click', () => showLogin(false));
  }

  window.addEventListener('error', (event) => {
    if (els.bootView && !els.bootView.classList.contains('hidden')) {
      showBootError((event && event.message) || '页面初始化发生异常，请刷新重试。');
    }
  });
  window.addEventListener('unhandledrejection', (event) => {
    if (els.bootView && !els.bootView.classList.contains('hidden')) {
      const reason = event && event.reason;
      showBootError((reason && reason.message) || '页面初始化请求异常，请点击重试。');
    }
  });

  /* ===== Agent Game Room Controller & Mobile-First Renderer ===== */
  function queueGameViewRefresh(payload) {
    const gr = state.gameRoom;
    if (!gr?.active || gr.view !== 'match' || !['werewolf', 'sandbox_rpg'].includes(gr.activeGame?.gameType)
      || payload?.gameId !== gr.activeGame.gameId
      || !Number.isFinite(payload.revision) || payload.revision <= gr.activeGame.revision) return;
    gr.pendingGameRefresh = {
      gameId: payload.gameId,
      revision: Math.max(payload.revision,
        gr.pendingGameRefresh?.gameId === payload.gameId ? gr.pendingGameRefresh.revision : 0),
    };
    if (gr.gameRefreshTimer || gr.gameRealtimeRefreshing) return;
    const refresh = async () => {
      gr.gameRefreshTimer = null;
      const pending = gr.pendingGameRefresh;
      if (!pending) return;
      if (!gr.active || gr.view !== 'match' || gr.activeGame?.gameId !== pending.gameId
        || pending.revision <= gr.activeGame.revision) {
        gr.pendingGameRefresh = null;
        return;
      }
      if (gr.stepping || gr.loading || gr.sandboxActions || gr.ttsPlaying || gr.wwRevealGame
        || (gr.voiceEnabled && gr.experienceMode === 'voice' && gr.wwAudioPaused)) {
        gr.gameRefreshTimer = setTimeout(refresh, 200);
        return;
      }
      const mode = gr.spectatorViewMode || 'blind';
      const epoch = gr.wwAudioEpoch || 0;
      const view = gr.activeGame.playMode === 'play' ? 'auto' : mode;
      gr.gameRealtimeRefreshing = true;
      try {
        const data = await api(`/api/games/${encodeURIComponent(pending.gameId)}?view=${encodeURIComponent(view)}`);
        if (gr.active && gr.view === 'match' && gr.activeGame?.gameId === pending.gameId
          && !gr.stepping && !(gr.voiceEnabled && gr.experienceMode === 'voice' && gr.wwAudioPaused)
          && (gr.wwAudioEpoch || 0) === epoch
          && (gr.spectatorViewMode || 'blind') === mode
          && data.game?.revision >= gr.activeGame.revision) {
          if (data.game.gameType === 'sandbox_rpg') {
            acceptSandboxGame(data.game, pending.gameId);
          } else if (gr.voiceEnabled && gr.experienceMode === 'voice') {
            window.WerewolfAudio.accept(gr, data.game, werewolfAudioHooks());
          } else {
            gr.activeGame = data.game;
            enqueueGameTtsForDiff(data.game);
          }
          renderGameRoom();
          scheduleGameAutoPlay();
        }
      } catch {
        gr.pendingGameRefresh = null;
      } finally {
        gr.gameRealtimeRefreshing = false;
        if (gr.pendingGameRefresh) gr.gameRefreshTimer = setTimeout(refresh, 200);
      }
    };
    gr.gameRefreshTimer = setTimeout(refresh, 150);
  }

  function clearGameAutoPlayTimer() {
    if (!state.gameRoom) return;
    if (state.gameRoom.autoPlayTimer) {
      clearTimeout(state.gameRoom.autoPlayTimer);
      state.gameRoom.autoPlayTimer = null;
    }
  }

  function pauseGameAutoPlay() {
    if (!state.gameRoom) return;
    state.gameRoom.autoPlay = false;
    clearGameAutoPlayTimer();
    if (['werewolf', 'sandbox_rpg'].includes(state.gameRoom.activeGame?.gameType)) {
      window.WerewolfAudio.stop(state.gameRoom, { retain: true });
    }
  }

  function werewolfAudioHooks() {
    return { audio: ensureGameAudioEl, render: renderGameRoom,
      schedule: scheduleGameAutoPlay, step: triggerGameAiStep };
  }

  function stopGameTts({ clearCache = false } = {}) {
    const gr = state.gameRoom;
    if (!gr) return;
    if (['werewolf', 'sandbox_rpg'].includes(gr.activeGame?.gameType)) {
      window.WerewolfAudio.stop(gr, { clearCache });
      return;
    }
    gr.ttsPlaybackEpoch = (gr.ttsPlaybackEpoch || 0) + 1;
    gr.ttsPlaybackCancel?.();
    gr.ttsPlaybackCancel = null;
    gr.ttsQueue = [];
    gr.ttsPlaying = false;
    gr.ttsManualPlaying = false;
    gr.ttsSpeakingSeatId = '';
    gr.ttsSpeakingKey = '';
    gr.ttsSpeakingText = '';
    gr.ttsSpeakingAuthor = '';
    gr.ttsSpeakingPersona = '';
    gr.ttsSpeakingKind = '';
    gr.ttsSpeakingSeatNumber = 0;
    if (gr.ttsAudioEl) {
      try {
        gr.ttsAudioEl.pause();
        gr.ttsAudioEl.removeAttribute('src');
        gr.ttsAudioEl.load();
      } catch {}
    }
    try {
      if (window.speechSynthesis && typeof window.speechSynthesis.cancel === 'function') {
        window.speechSynthesis.cancel();
      }
    } catch {}
    if (clearCache && gr.ttsAudioCache) {
      for (const blobUrl of gr.ttsAudioCache.values()) {
        try { URL.revokeObjectURL(blobUrl); } catch {}
      }
      gr.ttsAudioCache.clear();
    }
  }

  function ensureGameAudioEl() {
    const gr = state.gameRoom;
    if (!gr.ttsAudioEl) {
      gr.ttsAudioEl = new Audio();
      gr.ttsAudioEl.preload = 'auto';
    }
    return gr.ttsAudioEl;
  }

  function setGameExperienceMode(mode) {
    const gr = state.gameRoom;
    if (!gr) return;
    const next = mode === 'text' ? 'text' : 'voice';
    if (gr.experienceMode === next) return;
    gr.experienceMode = next;
    gr.voiceEnabled = next === 'voice';
    gr.ttsNeedsGesture = false;
    try {
      localStorage.setItem('hub_game_mode_v1', next);
      localStorage.setItem('hub_game_voice_v1', gr.voiceEnabled ? '1' : '0');
    } catch {}
    if (next === 'text') {
      stopGameTts();
    } else {
      ensureGameAudioEl();
      if (['werewolf', 'sandbox_rpg'].includes(gr.activeGame?.gameType)) window.WerewolfAudio.unlock(gr, werewolfAudioHooks());
      gr.voiceLogExpanded = false;
    }
    renderGameRoom();
    scheduleGameAutoPlay();
  }

  function seedGameTtsHistory(game, { fresh = false } = {}) {
    const gr = state.gameRoom;
    gr.ttsSpokenKeys = new Set();
    if (!game) return;
    if (['werewolf', 'sandbox_rpg'].includes(game.gameType)) {
      window.WerewolfAudio.seed(gr, game, { fresh });
      return;
    }
    for (const sp of (game.speeches || [])) {
      if (sp && sp.id) gr.ttsSpokenKeys.add(`sp:${sp.id}`);
    }
    for (const rr of (game.roundResults || [])) {
      if (rr && rr.round) gr.ttsSpokenKeys.add(`rr:${rr.round}`);
    }
    if (game.phase === 'finished') {
      gr.ttsSpokenKeys.add(`fin:${game.gameId}`);
    }
  }

  function enqueueGameTtsForDiff(game) {
    const gr = state.gameRoom;
    if (gr?.active && ['werewolf', 'sandbox_rpg'].includes(game?.gameType)) {
      window.WerewolfAudio.enqueue(gr, game, werewolfAudioHooks());
      return;
    }
    if (!gr || !gr.active || gr.experienceMode !== 'voice' || !gr.voiceEnabled || !game || !game.gameId) return;
    const seatById = new Map((game.seats || []).map((s) => [s.seatId, s]));
    let added = false;
    for (const sp of (game.speeches || [])) {
      if (!sp || !sp.id || !sp.text) continue;
      const key = `sp:${sp.id}`;
      if (gr.ttsSpokenKeys.has(key)) continue;
      gr.ttsSpokenKeys.add(key);
      const seat = seatById.get(sp.seatId) || null;
      gr.ttsQueue.push({
        key,
        gameId: game.gameId,
        seatId: sp.seatId || '',
        voice: sp.voice || '',
        text: sp.text,
        author: seat
          ? formatGameSeatPrimaryName(seat, { includeSeatNumber: true })
          : (sp.seatLabel || `${sp.seatNumber || ''}号`),
        persona: seat ? (seat.persona || '') : '',
        kind: seat ? (seat.kind || 'ai') : 'ai',
        seatNumber: sp.seatNumber || (seat ? seat.seatNumber : 0),
        manual: false,
      });
      added = true;
    }
    for (const rr of (game.roundResults || [])) {
      if (!rr || !rr.round || !rr.summary) continue;
      const key = `rr:${rr.round}`;
      if (gr.ttsSpokenKeys.has(key)) continue;
      gr.ttsSpokenKeys.add(key);
      gr.ttsQueue.push({
        key,
        gameId: game.gameId,
        seatId: '',
        voice: '',
        text: `第 ${rr.round} 轮唱票结束。${rr.summary}`,
        author: '法官主持',
        persona: '唱票播报',
        kind: 'moderator',
        seatNumber: 0,
        manual: false,
      });
      added = true;
    }
    if (game.phase === 'finished') {
      const key = `fin:${game.gameId}`;
      if (!gr.ttsSpokenKeys.has(key)) {
        gr.ttsSpokenKeys.add(key);
        const winLine = game.gameType === 'werewolf'
          ? (game.winner === 'wolf' ? '游戏结束，狼人获胜！' : '游戏结束，好人获胜！')
          : (game.winner === 'undercover' ? '游戏结束，卧底获胜！' : '游戏结束，平民获胜！');
        gr.ttsQueue.push({
          key,
          gameId: game.gameId,
          seatId: '',
          voice: '',
          text: `${winLine}${game.winReason || ''}`,
          author: '法官主持',
          persona: '终局揭晓',
          kind: 'moderator',
          seatNumber: 0,
          manual: false,
        });
        added = true;
      }
    }
    if (added && !gr.ttsPlaying) {
      drainGameTtsQueue();
    }
  }

  function speakFallbackBrowserTts(text) {
    return new Promise((resolve) => {
      try {
        if (!window.speechSynthesis || typeof SpeechSynthesisUtterance === 'undefined') {
          resolve();
          return;
        }
        const utter = new SpeechSynthesisUtterance(String(text || ''));
        utter.lang = 'zh-CN';
        utter.rate = 1.08;
        utter.onend = () => resolve();
        utter.onerror = () => resolve();
        window.speechSynthesis.speak(utter);
      } catch {
        resolve();
      }
    });
  }

  async function playSingleGameTtsItem(item) {
    const gr = state.gameRoom;
    if (!item || !item.text || !gr.active || (!gr.voiceEnabled && !item.manual)) return;
    const epoch = gr.ttsPlaybackEpoch || 0;
    const valid = () => (gr.ttsPlaybackEpoch || 0) === epoch
      && gr.active && (gr.voiceEnabled || item.manual);
    let blobUrl = gr.ttsAudioCache.get(item.key) || '';
    if (!blobUrl && gr.ttsEnabledServer !== false) {
      try {
        const res = await fetch(`/api/games/${encodeURIComponent(item.gameId)}/tts`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            text: item.text,
            seatId: item.seatId || '',
            voice: item.voice || '',
          }),
        });
        if (res.status === 503) {
          gr.ttsEnabledServer = false;
        } else if (res.ok) {
          const blob = await res.blob();
          if (!valid()) return;
          blobUrl = URL.createObjectURL(blob);
          gr.ttsAudioCache.set(item.key, blobUrl);
        }
      } catch {}
    }

    if (!valid()) return;

    if (!blobUrl) {
      await speakFallbackBrowserTts(item.text);
      return;
    }

    const audio = ensureGameAudioEl();
    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        gr.ttsPlaybackCancel = null;
        audio.onended = null;
        audio.onerror = null;
        resolve();
      };
      gr.ttsPlaybackCancel = done;
      audio.onended = done;
      audio.onerror = done;
      audio.src = blobUrl;
      const playPromise = audio.play();
      if (playPromise && typeof playPromise.catch === 'function') {
        playPromise.then(() => {
          if (valid()) gr.ttsNeedsGesture = false;
        }).catch(() => {
          if (valid()) gr.ttsNeedsGesture = true;
          done();
        });
      }
    });
  }

  async function drainGameTtsQueue() {
    const gr = state.gameRoom;
    if (!gr || gr.ttsPlaying) return;
    if (!gr.active || gr.ttsQueue.length === 0) return;
    if (!gr.voiceEnabled && !gr.ttsQueue[0].manual) return;
    const epoch = gr.ttsPlaybackEpoch || 0;
    gr.ttsPlaying = true;
    try {
      while (gr.active && (gr.ttsPlaybackEpoch || 0) === epoch && gr.ttsQueue.length > 0) {
        const nextItem = gr.ttsQueue[0];
        if (!gr.voiceEnabled && !nextItem.manual) break;
        const item = gr.ttsQueue.shift();
        gr.ttsManualPlaying = Boolean(item.manual);
        gr.ttsSpeakingSeatId = item.seatId || '';
        gr.ttsSpeakingKey = item.key || '';
        gr.ttsSpeakingText = item.text || '';
        gr.ttsSpeakingAuthor = item.author || '';
        gr.ttsSpeakingPersona = item.persona || '';
        gr.ttsSpeakingKind = item.kind || '';
        gr.ttsSpeakingSeatNumber = item.seatNumber || 0;
        renderGameRoom();
        await playSingleGameTtsItem(item);
      }
    } finally {
      if ((gr.ttsPlaybackEpoch || 0) === epoch) {
        gr.ttsPlaying = false;
        gr.ttsManualPlaying = false;
        gr.ttsSpeakingSeatId = '';
        gr.ttsSpeakingKey = '';
        gr.ttsSpeakingText = '';
        gr.ttsSpeakingAuthor = '';
        gr.ttsSpeakingPersona = '';
        gr.ttsSpeakingKind = '';
        gr.ttsSpeakingSeatNumber = 0;
        if (gr.active) {
          renderGameRoom();
          scheduleGameAutoPlay();
        }
      }
    }
  }

  function replayGameSpeechTts(gameId, sp) {
    const gr = state.gameRoom;
    if (!gr || !sp || !sp.text) return;
    if (['werewolf', 'sandbox_rpg'].includes(gr.activeGame?.gameType)) {
      window.WerewolfAudio.replay(gr, gameId, sp, werewolfAudioHooks());
      return;
    }
    gr.ttsNeedsGesture = false;
    stopGameTts();
    const seats = (gr.activeGame && Array.isArray(gr.activeGame.seats)) ? gr.activeGame.seats : [];
    const seat = seats.find((s) => s.seatId === sp.seatId) || null;
    gr.ttsQueue.push({
      key: `sp:${sp.id}`,
      gameId,
      seatId: sp.seatId || '',
      voice: sp.voice || '',
      text: sp.text,
      author: seat
        ? formatGameSeatPrimaryName(seat, { includeSeatNumber: true })
        : (sp.seatLabel || `${sp.seatNumber || ''}号`),
      persona: seat ? (seat.persona || '') : '',
      kind: seat ? (seat.kind || 'ai') : 'ai',
      seatNumber: sp.seatNumber || (seat ? seat.seatNumber : 0),
      manual: true,
    });
    drainGameTtsQueue();
  }

  function enterGameRoomChrome(titleText, subtitleText = 'Agent 游戏房 · 谁是卧底') {
    if (!embedMode) currentFavorites().openIntent = null;
    if (els.chatTitle && titleText) els.chatTitle.textContent = titleText;
    if (els.hostStatusDot) els.hostStatusDot.className = 'status-dot online';
    if (els.hostStatusText) els.hostStatusText.textContent = subtitleText;
    if (els.hostUpdateBanner) els.hostUpdateBanner.classList.add('hidden');
    if (els.roomSubviewTabs) els.roomSubviewTabs.classList.add('hidden');
    if (els.roomWorkordersView) els.roomWorkordersView.classList.add('hidden');
    if (els.roomBatchBanner) els.roomBatchBanner.classList.add('hidden');
    if (els.roomContextBanner) els.roomContextBanner.classList.add('hidden');
    if (els.smLedgerBtn) els.smLedgerBtn.classList.add('hidden');
    if (els.smPolicyBtn) els.smPolicyBtn.classList.add('hidden');
    if (els.roomRenameBtn) els.roomRenameBtn.classList.add('hidden');
    if (els.roomMembersBtn) els.roomMembersBtn.classList.add('hidden');
    if (els.modelSelect) els.modelSelect.classList.add('hidden');
    if (els.readonlyWatchBanner) els.readonlyWatchBanner.classList.add('hidden');
    if (els.messagesStage) els.messagesStage.classList.add('hidden');
    if (els.composerWrap) els.composerWrap.classList.add('hidden');
    if (els.composer) els.composer.classList.add('hidden');
    if (els.gameRoomView) els.gameRoomView.classList.remove('hidden');
  }

  function exitGameRoomView() {
    if (!state.gameRoom || !state.gameRoom.active) return;
    window.WerewolfStage.cleanup(state.gameRoom, { reset: true });
    pauseGameAutoPlay();
    stopGameTts({ clearCache: true });
    state.gameRoom.active = false;
    if (els.gameRoomView) els.gameRoomView.classList.add('hidden');
    if (els.messagesStage) els.messagesStage.classList.remove('hidden');
    if (els.composerWrap) els.composerWrap.classList.remove('hidden');
    if (els.composer) els.composer.classList.remove('hidden');
  }

  function extractGameAgentModels(agent) {
    if (!agent) return [];
    let rawList = Array.isArray(agent.availableModels) && agent.availableModels.length > 0
      ? agent.availableModels
      : (Array.isArray(agent.models) && agent.models.length > 0 ? agent.models : []);
    let def = String(agent.defaultModel || '').trim();
    if (rawList.length === 0 && agent.hostId && Array.isArray(state.hosts)) {
      const matchedHost = state.hosts.find((h) => h && (h.hostId === agent.hostId || h.agentId === agent.hostId));
      if (matchedHost) {
        if (Array.isArray(matchedHost.models) && matchedHost.models.length > 0) {
          rawList = matchedHost.models;
        } else if (Array.isArray(matchedHost.availableModels) && matchedHost.availableModels.length > 0) {
          rawList = matchedHost.availableModels;
        }
        if (!def && matchedHost.defaultModel) {
          def = String(matchedHost.defaultModel || '').trim();
        }
      }
    }
    const seen = new Set();
    const out = [];
    for (const item of rawList) {
      const id = String(item && typeof item === 'object' ? (item.id || item.name || '') : (item || '')).trim();
      if (id && !seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }
    if (def && !seen.has(def)) {
      out.unshift(def);
    }
    return out;
  }

  function formatGameAdapterLabel(seat) {
    if (!seat) return 'AI';
    if (seat.kind === 'human') return '人类玩家';
    const at = String(seat.adapterType || '').trim().toLowerCase();
    const hid = String(seat.hostId || '').trim().toLowerCase();
    const model = String(seat.model || '').trim().toLowerCase();
    if (hid === 'rule-bot' || at === 'rule-bot' || model === 'rule-bot') return '规则机器人';
    if (at.includes('dsh')) return 'DSH';
    if (at.includes('copilot')) return 'Copilot';
    return at ? at.toUpperCase() : 'AI';
  }

  function formatGameSeatModel(seat) {
    if (!seat || seat.kind === 'human') return '';
    const agentLabel = formatGameAdapterLabel(seat);
    if (agentLabel === '规则机器人') return '';
    return String(seat.model || '').trim();
  }

  function formatGameSeatPrimaryName(seat, { includeSeatNumber = false } = {}) {
    if (!seat) return '';
    const agentLabel = formatGameAdapterLabel(seat);
    const model = formatGameSeatModel(seat);
    const base = model ? `${agentLabel} · ${model}` : agentLabel;
    return includeSeatNumber && seat.seatNumber ? `#${seat.seatNumber} ${base}` : base;
  }

  function formatGameSeatTooltip(seat) {
    if (!seat) return '';
    if (seat.kind === 'human') {
      return seat.hostDisplayName ? `玩家：${seat.hostDisplayName}` : '人类玩家';
    }
    if (formatGameAdapterLabel(seat) === '规则机器人') return '内置规则机器人';
    return seat.hostDisplayName ? `宿主机：${seat.hostDisplayName}` : '';
  }

  function formatGameTopTitle(game) {
    if (!game) return '谁是卧底';
    const name = game.gameType === 'sandbox_rpg' ? '角色扮演沙盒' : game.gameType === 'werewolf' ? '九人狼人杀' : '谁是卧底';
    const raw = String(game.title || '').trim();
    if (raw) {
      if (game.gameType === 'werewolf' && raw.startsWith('狼人杀')) return `九人${raw}`;
      return raw.startsWith(name) ? raw : `${name} · ${raw}`;
    }
    return `${name} · 第 ${Math.max(1, Number(game.gameNumber) || 1)} 局`;
  }

  function randomizeGameSeats() {
    const gr = state.gameRoom;
    const aiCount = gr.setupPlayMode === 'play' ? Math.max(1, gr.setupSeatCount - 1) : gr.setupSeatCount;
    const pool = (gr.agents || []).filter((a) => a && a.online);
    const personas = gr.personas || [];
    const shuffledPersonas = personas.slice().sort(() => Math.random() - 0.5);
    const shuffledHosts = pool.slice().sort(() => Math.random() - 0.5);
    const usedCombos = new Set();
    const nextSeats = [];

    for (let i = 0; i < aiCount; i += 1) {
      const persona = shuffledPersonas.length > 0 ? shuffledPersonas[i % shuffledPersonas.length].name : '';
      if (shuffledHosts.length === 0) {
        nextSeats.push({ hostId: '', model: '', persona });
        continue;
      }
      const agent = shuffledHosts[i % shuffledHosts.length];
      const models = extractGameAgentModels(agent);
      let pickedModel = agent.defaultModel || '';
      if (models.length > 0) {
        const fresh = models.filter((m) => !usedCombos.has(`${agent.hostId}:${m}`));
        const candidates = fresh.length > 0 ? fresh : models;
        pickedModel = candidates[Math.floor(Math.random() * candidates.length)];
        usedCombos.add(`${agent.hostId}:${pickedModel}`);
      }
      nextSeats.push({
        hostId: agent.hostId,
        model: pickedModel,
        persona,
      });
    }
    gr.setupCustomSeats = nextSeats;
  }

  function syncGameCustomSeats({ forceRemix = false } = {}) {
    const gr = state.gameRoom;
    gr.setupSeatCount = Math.max(3, Math.min(8, Number(gr.setupSeatCount) || 4));
    if (gr.setupSeatCount < 6) {
      gr.setupUndercoverCount = 1;
    } else if (gr.setupUndercoverCount !== 1 && gr.setupUndercoverCount !== 2) {
      gr.setupUndercoverCount = 2;
    }
    if (forceRemix) {
      randomizeGameSeats();
      return;
    }
    const aiCount = gr.setupPlayMode === 'play' ? Math.max(1, gr.setupSeatCount - 1) : gr.setupSeatCount;
    const pool = (gr.agents || []).filter((a) => a && a.online && a.hostId && a.hostId !== 'rule-bot');
    const onlineIds = new Set(pool.map((a) => a.hostId));
    const personas = gr.personas || [];
    const usedCombos = new Set(
      gr.setupCustomSeats
        .filter((s) => s && s.hostId && onlineIds.has(s.hostId) && s.model && s.model !== 'rule-bot')
        .map((s) => `${s.hostId}:${s.model}`),
    );
    while (gr.setupCustomSeats.length < aiCount) {
      const idx = gr.setupCustomSeats.length;
      const pick = pool.length > 0 ? pool[idx % pool.length] : null;
      const models = pick ? extractGameAgentModels(pick) : [];
      let pickedModel = '';
      if (pick) {
        const fresh = models.filter((m) => !usedCombos.has(`${pick.hostId}:${m}`));
        pickedModel = fresh[0] || models[idx % Math.max(1, models.length)] || pick.defaultModel || '';
        if (pickedModel) usedCombos.add(`${pick.hostId}:${pickedModel}`);
      }
      gr.setupCustomSeats.push({
        hostId: pick ? pick.hostId : '',
        model: pick ? pickedModel : '',
        persona: personas.length > 0 ? personas[idx % personas.length].name : '',
      });
    }
    if (gr.setupCustomSeats.length > aiCount) {
      gr.setupCustomSeats.length = aiCount;
    }
    // Always upgrade any stale rule-bot or offline placeholder seats to real online Agents + real models
    if (pool.length > 0) {
      for (let i = 0; i < gr.setupCustomSeats.length; i += 1) {
        const seat = gr.setupCustomSeats[i];
        if (!seat) continue;
        if (!seat.hostId || seat.hostId === 'rule-bot' || !onlineIds.has(seat.hostId)) {
          const pick = pool[i % pool.length];
          const models = extractGameAgentModels(pick);
          const fresh = models.filter((m) => !usedCombos.has(`${pick.hostId}:${m}`));
          const picked = fresh[0] || models[i % Math.max(1, models.length)] || pick.defaultModel || '';
          seat.hostId = pick.hostId;
          seat.model = picked;
          if (picked) usedCombos.add(`${pick.hostId}:${picked}`);
          continue;
        }
        if (!seat.model || seat.model === 'rule-bot') {
          const matched = pool.find((a) => a.hostId === seat.hostId);
          if (!matched) continue;
          const models = extractGameAgentModels(matched);
          if (models.length > 0) {
            const fresh = models.filter((m) => !usedCombos.has(`${matched.hostId}:${m}`));
            const picked = fresh[0] || models[i % models.length];
            seat.model = picked;
            usedCombos.add(`${matched.hostId}:${picked}`);
          } else if (matched.defaultModel) {
            seat.model = matched.defaultModel;
          }
        }
      }
    }
  }

  async function openGameRoomLobby() {
    clearPendingReplyTo();
    pauseGameAutoPlay();
    stopGameTts({ clearCache: true });
    state.gameRoom.active = true;
    state.gameRoom.view = 'lobby';
    state.gameRoom.error = '';
    syncGameQuery('lobby');
    enterGameRoomChrome('Agent 游戏房', 'Agent 游戏房 · 大厅');
    renderSessions();
    renderGameRoom();
    await loadGameRoomList();
  }

  async function loadGameRoomList({ silent = false } = {}) {
    if (!silent) {
      state.gameRoom.loading = true;
      renderGameRoom();
    }
    try {
      const data = await api('/api/games');
      state.gameRoom.games = Array.isArray(data.games) ? data.games : [];
      state.gameRoom.agents = Array.isArray(data.agents) ? data.agents : [];
      state.gameRoom.personas = Array.isArray(data.personas) ? data.personas : [];
      state.gameRoom.sandboxTemplates = Array.isArray(data.sandboxTemplates) ? data.sandboxTemplates : [];
      if (Array.isArray(data.catalog) && data.catalog.length > 0) {
        state.gameRoom.catalog = data.catalog;
      }
      if (!state.gameRoom.catalog.some((item) => item.gameType === 'werewolf')) {
        state.gameRoom.catalog.push({ gameType: 'werewolf', name: '九人狼人杀', available: true });
      }
      if (!state.gameRoom.catalog.some((item) => item.gameType === 'sandbox_rpg')) {
        state.gameRoom.catalog.push({ gameType: 'sandbox_rpg', name: '角色扮演沙盒', available: true });
      }
      state.gameRoom.gamesLoaded = true;
      syncGameCustomSeats();
      if (!silent) state.gameRoom.error = '';
    } catch (err) {
      if (!silent) state.gameRoom.error = (err && err.message) || '加载游戏房列表失败';
    } finally {
      if (!silent) state.gameRoom.loading = false;
      renderSessions();
      if (state.gameRoom.active) renderGameRoom();
    }
  }

  async function deleteGameMatch(gameId) {
    const id = String(gameId || '').trim();
    if (!id) return false;
    const wasActive = Boolean(
      state.gameRoom.active
      && state.gameRoom.view === 'match'
      && state.gameRoom.activeGame
      && state.gameRoom.activeGame.gameId === id,
    );
    if (wasActive) { pauseGameAutoPlay(); stopGameTts({ clearCache: true }); }
    try {
      await api(`/api/games/${encodeURIComponent(id)}`, { method: 'DELETE' });
    } catch (err) {
      state.gameRoom.error = (err && err.message) || '删除对局失败';
      if (state.gameRoom.active) renderGameRoom();
      return false;
    }
    state.gameRoom.games = (state.gameRoom.games || []).filter((g) => g && g.gameId !== id);
    if (state.gameRoom.activeGame && state.gameRoom.activeGame.gameId === id) {
      state.gameRoom.activeGame = null;
    }
    if (wasActive) {
      await openGameRoomLobby();
    } else {
      await loadGameRoomList({ silent: !state.gameRoom.active });
    }
    return true;
  }

  async function clearFinishedGameMatches(gameType = 'undercover') {
    const gType = String(gameType || '').trim().toLowerCase();
    const qs = new URLSearchParams({ scope: 'finished' });
    if (gType) qs.set('gameType', gType);
    try {
      const res = await api(`/api/games?${qs.toString()}`, { method: 'DELETE' });
      const deletedSet = new Set(Array.isArray(res && res.deletedIds) ? res.deletedIds : []);
      if (state.gameRoom.activeGame && deletedSet.has(state.gameRoom.activeGame.gameId)) {
        state.gameRoom.activeGame = null;
        if (state.gameRoom.active && state.gameRoom.view === 'match') {
          await openGameRoomLobby();
          return true;
        }
      }
      await loadGameRoomList();
      return true;
    } catch (err) {
      state.gameRoom.error = (err && err.message) || '清空已结束对局失败';
      if (state.gameRoom.active) renderGameRoom();
      return false;
    }
  }

  async function openGameMatch(gameId, { viewMode = '' } = {}) {
    clearGameAutoPlayTimer();
    stopGameTts({ clearCache: true });
    state.gameRoom.active = true;
    state.gameRoom.view = 'match';
    state.gameRoom.autoPlay = true;
    state.gameRoom.wordVisible = false;
    state.gameRoom.voiceLogExpanded = false;
    state.gameRoom.selectedVoteTargetId = '';
    state.gameRoom.error = '';
    if (viewMode === 'blind' || viewMode === 'god') {
      state.gameRoom.spectatorViewMode = viewMode;
    } else {
      state.gameRoom.spectatorViewMode = 'blind';
    }
    if (gameId) syncGameQuery(gameId);
    enterGameRoomChrome('Agent 游戏房', 'Agent 游戏房 · 谁是卧底');
    renderSessions();
    renderGameRoom();
    if (gameId) {
      await fetchGameById(gameId);
    }
  }

  async function fetchGameById(gameId) {
    const gr = state.gameRoom;
    const epoch = gr.wwAudioEpoch || 0;
    const mode = gr.spectatorViewMode || 'blind';
    const controller = new AbortController();
    gr.wwViewAbort?.abort();
    gr.wwViewAbort = controller;
    const valid = () => gr.active && gr.view === 'match'
      && (gr.wwAudioEpoch || 0) === epoch && (gr.spectatorViewMode || 'blind') === mode
      && gr.wwViewAbort === controller;
    state.gameRoom.loading = true;
    renderGameRoom();
    try {
      const viewQ = encodeURIComponent(state.gameRoom.spectatorViewMode || 'blind');
      const data = await api(`/api/games/${encodeURIComponent(gameId)}?view=${viewQ}`, { signal: controller.signal });
      if (!valid()) return;
      if (typeof data.ttsEnabled === 'boolean') {
        state.gameRoom.ttsEnabledServer = data.ttsEnabled;
      }
      state.gameRoom.activeGame = data.game || null;
      if (data.game) state.gameRoom.activeGameType = data.game.gameType || 'undercover';
      seedGameTtsHistory(state.gameRoom.activeGame);
      if (state.gameRoom.activeGame) {
        if (state.gameRoom.activeGame.gameId) {
          syncGameQuery(state.gameRoom.activeGame.gameId);
        }
        if (els.chatTitle) {
          els.chatTitle.textContent = formatGameTopTitle(state.gameRoom.activeGame);
        }
        if (state.gameRoom.activeGame.gameType === 'werewolf' && els.hostStatusText) {
          els.hostStatusText.textContent = 'Agent 游戏房 · 九人狼人杀 · 9人局';
        }
        if (state.gameRoom.activeGame.gameType === 'sandbox_rpg' && els.hostStatusText) {
          els.hostStatusText.textContent = 'Agent 游戏房 · 角色扮演沙盒 · 导演视角';
        }
        if (state.gameRoom.activeGame.phase === 'finished' || state.gameRoom.activeGame.paused) {
          state.gameRoom.autoPlay = false;
        }
      }
      state.gameRoom.error = '';
    } catch (err) {
      if (!valid()) return;
      state.gameRoom.error = (err && err.message) || '加载对局失败';
      state.gameRoom.autoPlay = false;
    } finally {
      if (gr.wwViewAbort === controller) {
        gr.wwViewAbort = null;
        state.gameRoom.loading = false;
      }
      renderSessions();
      renderGameRoom();
      scheduleGameAutoPlay();
    }
  }

  async function createAndOpenGame({ rematchFromGameId = '' } = {}) {
    const gr = state.gameRoom;
    const isWerewolf = !rematchFromGameId && gr.activeGameType === 'werewolf';
    const isSandbox = !rematchFromGameId && gr.activeGameType === 'sandbox_rpg';
    const onlineAgents = (gr.agents || []).filter((a) => a && a.online && a.hostId && a.hostId !== 'rule-bot');
    if (!rematchFromGameId && onlineAgents.length === 0) {
      gr.error = '暂无在线 Agent，无法开全 Agent 局，请先连接至少 1 台宿主机。';
      renderGameRoom();
      return;
    }
    const useCustomWords = !isWerewolf && !isSandbox && !rematchFromGameId
      && gr.setupPlayMode === 'spectate'
      && gr.setupWordMode === 'custom';
    let customCivWord = '';
    let customSpyWord = '';
    if (useCustomWords) {
      customCivWord = String(gr.setupCivilianWord || '').trim();
      customSpyWord = String(gr.setupUndercoverWord || '').trim();
      const normCiv = customCivWord.replace(/\s+/g, '').toLowerCase();
      const normSpy = customSpyWord.replace(/\s+/g, '').toLowerCase();
      if (
        !customCivWord
        || !customSpyWord
        || customCivWord.length > 24
        || customSpyWord.length > 24
        || normCiv === normSpy
      ) {
        gr.error = '请输入 1~24 字的平民词与卧底词，且两个词不能相同。';
        renderGameRoom();
        return;
      }
    }
    clearGameAutoPlayTimer();
    gr.loading = true;
    gr.error = '';
    renderGameRoom();
    try {
      if (!isWerewolf && !isSandbox) syncGameCustomSeats();
      const body = rematchFromGameId
        ? { rematchFromGameId }
        : isSandbox ? window.SandboxRpg.creationBody(gr)
          : isWerewolf ? window.WerewolfGame.creationBody(gr) : {
          gameType: 'undercover',
          playMode: gr.setupPlayMode,
          seatCount: gr.setupSeatCount,
          undercoverCount: gr.setupSeatCount >= 6 ? gr.setupUndercoverCount : 1,
          lineupMode: 'custom',
          customSeats: gr.setupCustomSeats,
          ...(useCustomWords
            ? {
              wordMode: 'custom',
              customWordPair: {
                civilianWord: customCivWord,
                undercoverWord: customSpyWord,
              },
            }
            : { wordMode: 'random' }),
        };
      const data = await api('/api/games', {
        method: 'POST',
        body: JSON.stringify(body),
      });
      if (data && data.game) {
        stopGameTts({ clearCache: true });
        gr.activeGame = data.game;
        gr.activeGameType = data.game.gameType || 'undercover';
        seedGameTtsHistory(data.game, { fresh: true });
        gr.view = 'match';
        if (['werewolf', 'sandbox_rpg'].includes(data.game.gameType)) enqueueGameTtsForDiff(data.game);
        gr.wordVisible = false;
        gr.voiceLogExpanded = false;
        gr.selectedVoteTargetId = '';
        gr.spectatorViewMode = 'blind';
        if (data.game.gameId) syncGameQuery(data.game.gameId);
        enterGameRoomChrome(
          formatGameTopTitle(data.game),
          `Agent 游戏房 · ${data.game.seatCount || gr.setupSeatCount}人局`,
        );
        gr.autoPlay = data.game.phase !== 'finished' && !data.game.paused;
        loadGameRoomList({ silent: true }).catch(() => {});
      }
    } catch (err) {
      gr.error = (err && err.message) || '创建对局失败';
    } finally {
      gr.loading = false;
      renderSessions();
      renderGameRoom();
      scheduleGameAutoPlay();
    }
  }

  async function submitGameAction(payload) {
    const g = state.gameRoom.activeGame;
    if (!g || !g.gameId || state.gameRoom.stepping) return;
    if (payload && payload.type === 'take_over_seat') {
      pauseGameAutoPlay();
      stopGameTts({ clearCache: false });
      state.gameRoom.wordVisible = false;
    }
    const gr = state.gameRoom;
    const epoch = gr.wwAudioEpoch || 0;
    const valid = () => g.gameType !== 'werewolf' || (gr.active && gr.view === 'match'
      && gr.activeGame?.gameId === g.gameId && (gr.wwAudioEpoch || 0) === epoch);
    const flight = g.gameType === 'werewolf' ? {} : null;
    const controller = flight && typeof AbortController !== 'undefined' ? new AbortController() : null;
    if (flight) {
      gr.wwActionFlight = flight;
      gr.wwActionAbort = controller;
    }
    state.gameRoom.stepping = true;
    state.gameRoom.error = '';
    state.gameRoom.failedTurn = null;
    renderGameRoom();
    try {
      const data = await api(`/api/games/${encodeURIComponent(g.gameId)}/action`, {
        method: 'POST',
        ...(controller ? { signal: controller.signal } : {}),
        body: JSON.stringify({
          ...payload,
          viewMode: state.gameRoom.spectatorViewMode || 'blind',
        }),
      });
      if (!valid()) return;
      if (data && data.game) {
        if (g.gameType === 'werewolf') window.WerewolfAudio.accept(gr, data.game, werewolfAudioHooks());
        else state.gameRoom.activeGame = data.game;
        if (payload.type === 'vote') state.gameRoom.selectedVoteTargetId = '';
        if (payload.type === 'take_over_seat') {
          state.gameRoom.autoPlay = false;
          state.gameRoom.wordVisible = false;
        } else if (payload.type === 'switch_to_spectate' && data.game.phase !== 'finished') {
          state.gameRoom.autoPlay = true;
        }
        if (g.gameType !== 'werewolf') enqueueGameTtsForDiff(data.game);
      }
    } catch (err) {
      if (!valid()) return;
      state.gameRoom.error = (err && err.message) || '提交操作失败';
    } finally {
      if (flight && gr.wwActionFlight === flight) {
        gr.wwActionFlight = null;
        gr.wwActionAbort = null;
      }
      state.gameRoom.stepping = false;
      renderGameRoom();
      scheduleGameAutoPlay();
    }
  }

  function acceptSandboxGame(game, gameId) {
    const gr = state.gameRoom;
    if (!gr.active || gr.view !== 'match' || gr.activeGame?.gameId !== gameId
      || game?.gameId !== gameId || game.gameType !== 'sandbox_rpg'
      || !Number.isFinite(game.revision) || game.revision < gr.activeGame.revision) return false;
    gr.activeGame = game;
    enqueueGameTtsForDiff(game);
    return true;
  }

  async function submitSandboxAction(payload) {
    const gr = state.gameRoom;
    const game = gr.activeGame;
    if (!gr.active || gr.view !== 'match' || game?.gameType !== 'sandbox_rpg') return false;
    clearGameAutoPlayTimer();
    gr.sandboxActions = (gr.sandboxActions || 0) + 1;
    gr.error = '';
    gr.failedTurn = null;
    try {
      const data = await api(`/api/games/${encodeURIComponent(game.gameId)}/action`, {
        method: 'POST', body: JSON.stringify(payload),
      });
      return acceptSandboxGame(data?.game, game.gameId);
    } catch (err) {
      if (gr.active && gr.view === 'match' && gr.activeGame?.gameId === game.gameId) {
        if (err?.data?.game) acceptSandboxGame(err.data.game, game.gameId);
        gr.error = err?.message || '导演操作失败，已暂停推进';
        pauseGameAutoPlay();
      }
      return false;
    } finally {
      gr.sandboxActions = Math.max(0, (gr.sandboxActions || 1) - 1);
      renderGameRoom();
      scheduleGameAutoPlay();
    }
  }

  async function triggerGameAiStep({ lookahead = false } = {}) {
    const gr = state.gameRoom;
    const g = gr.wwRevealBatches?.at(-1)?.game || gr.activeGame;
    if (!gr.active || gr.view !== 'match' || !g || !g.gameId || gr.stepping
      || gr.wwStepFlight || (gr.wwRevealBatches?.length || 0) >= 2
      || (!lookahead && gr.wwRevealGame)) return;
    if (g.phase === 'finished' && !gr.wwNeedsSync) {
      pauseGameAutoPlay();
      return;
    }
    if (g.gameType === 'werewolf' && !gr.wwNeedsSync && (g.isHumanTurn || g.paused)) return;
    if (lookahead && (!gr.autoPlay || !gr.wwAudioStarted || gr.wwAudioPaused)) return;
    const epoch = gr.wwAudioEpoch || 0;
    const mode = gr.spectatorViewMode || 'blind';
    const valid = () => gr.active && gr.view === 'match' && gr.activeGame?.gameId === g.gameId
      && (gr.wwAudioEpoch || 0) === epoch && (gr.spectatorViewMode || 'blind') === mode;
    const flight = {};
    const controller = g.gameType === 'werewolf' ? new AbortController() : null;
    gr.wwStepFlight = flight;
    gr.wwStepAbort = controller;
    gr.stepping = true;
    gr.error = '';
    gr.failedTurn = null;
    renderGameRoom();
    try {
      const syncing = g.gameType === 'werewolf' && gr.wwNeedsSync;
      const data = await api(`/api/games/${encodeURIComponent(g.gameId)}${syncing
        ? `?view=${encodeURIComponent(mode)}` : '/step'}`, {
        ...(syncing ? {} : {
          method: 'POST',
          body: JSON.stringify({
            viewMode: mode,
            ...(g.gameType === 'sandbox_rpg' ? { continuous: Boolean(gr.autoPlay) } : {}),
          }),
        }),
        ...(controller ? { signal: controller.signal } : {}),
      });
      if (g.gameType === 'sandbox_rpg') {
        acceptSandboxGame(data?.game, g.gameId);
        return;
      }
      if (!valid()) return;
      if (syncing) gr.wwNeedsSync = false;
      if (data && data.game) {
        if (g.gameType === 'werewolf') window.WerewolfAudio.accept(gr, data.game, werewolfAudioHooks());
        else { gr.activeGame = data.game; enqueueGameTtsForDiff(data.game); }
      }
      if (data && data.waitingForHuman) {
        if (g.gameType === 'werewolf') clearGameAutoPlayTimer();
        else pauseGameAutoPlay();
      }
    } catch (err) {
      const errData = (err && err.data && typeof err.data === 'object') ? err.data : null;
      if (g.gameType === 'sandbox_rpg') {
        if (!gr.active || gr.view !== 'match' || gr.activeGame?.gameId !== g.gameId) return;
        if (errData?.game && errData.game.revision < gr.activeGame.revision) return;
        if (!errData?.game && gr.activeGame.revision > g.revision) return;
        if (errData?.game) acceptSandboxGame(errData.game, g.gameId);
        gr.error = err?.message || '演员回合失败，已暂停推进';
        pauseGameAutoPlay();
        return;
      }
      if (!valid()) return;
      if (errData && errData.game) {
        if (g.gameType === 'werewolf') window.WerewolfAudio.accept(gr, errData.game, werewolfAudioHooks());
        else gr.activeGame = errData.game;
      }
      if (err && err.code === 'AGENT_TURN_FAILED') {
        gr.failedTurn = {
          seatId: (errData && errData.seatId) || '',
          seatLabel: (errData && errData.seatLabel) || '',
          error: (err && err.message) || 'Agent 响应失败，已暂停对局',
        };
      }
      gr.error = (err && err.message) || '推进 AI 回合失败';
      pauseGameAutoPlay();
    } finally {
      if (gr.wwStepFlight === flight) {
        gr.wwStepFlight = null;
        gr.wwStepAbort = null;
        gr.stepping = false;
      }
      renderGameRoom();
      scheduleGameAutoPlay();
    }
  }

  function scheduleGameAutoPlay() {
    const gr = state.gameRoom;
    clearGameAutoPlayTimer();
    if (!gr.active || gr.view !== 'match' || gr.stepping || gr.sandboxActions || !gr.activeGame) return;
    if (gr.activeGame.gameType === 'werewolf' && gr.wwNeedsSync
      && gr.autoPlay && (!gr.voiceEnabled || gr.experienceMode !== 'voice' || !gr.wwAudioPaused)) {
      gr.autoPlayTimer = setTimeout(() => {
        gr.autoPlayTimer = null;
        triggerGameAiStep();
      }, 0);
      return;
    }
    if (gr.failedTurn || gr.activeGame.paused) return;
    if (document.visibilityState === 'hidden') {
      return;
    }
    // Wait until current voice line finishes so speakers never talk over each other
    if (gr.voiceEnabled && (gr.ttsPlaying || (gr.ttsQueue && gr.ttsQueue.length > 0))) {
      if (gr.activeGame.gameType === 'werewolf') window.WerewolfAudio.lookahead(gr, werewolfAudioHooks());
      return;
    }
    const g = gr.activeGame;
    if (g.phase === 'finished') {
      pauseGameAutoPlay();
      return;
    }
    if (g.gameType === 'werewolf' && (!gr.autoPlay || g.isHumanTurn)) return;
    const shouldAutoAdvancePlay = g.playMode === 'play'
      && g.phase !== 'reveal_vote'
      && !g.isHumanTurn;
    const shouldAutoAdvanceSpectate = g.playMode === 'spectate' && gr.autoPlay;
    if (!shouldAutoAdvancePlay && !shouldAutoAdvanceSpectate) return;

    const delay = gr.voiceEnabled
      ? 450
      : (g.playMode === 'play' ? 700 : Math.max(800, Number(gr.speedMs || 1800)));
    gr.autoPlayTimer = setTimeout(() => {
      gr.autoPlayTimer = null;
      triggerGameAiStep();
    }, delay);
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && state.gameRoom && state.gameRoom.active && state.gameRoom.view === 'match') {
      scheduleGameAutoPlay();
    }
  });

  function renderGameRoom() {
    const sandboxFocus = window.SandboxRpg.captureFocus();
    if (state.gameRoom) window.WerewolfStage.cleanup(state.gameRoom, {
      reset: state.gameRoom.view !== 'match' || !['werewolf', 'sandbox_rpg'].includes(state.gameRoom.activeGame?.gameType),
    });
    if (!els.gameRoomView || !state.gameRoom || !state.gameRoom.active) return;
    els.gameRoomView.textContent = '';
    const shell = document.createElement('div');
    shell.className = 'game-shell';
    if (state.gameRoom.error) {
      const errBox = document.createElement('div');
      errBox.className = 'game-error-box';
      const errText = document.createElement('span');
      errText.className = 'game-error-text';
      errText.textContent = state.gameRoom.error;
      errBox.appendChild(errText);
      if (state.gameRoom.view === 'match' && state.gameRoom.activeGame && state.gameRoom.failedTurn) {
        const retryBtn = document.createElement('button');
        retryBtn.type = 'button';
        retryBtn.className = 'btn-secondary game-error-retry-btn';
        retryBtn.textContent = state.gameRoom.stepping ? '重试中…' : '🔄 重试当前回合';
        retryBtn.disabled = state.gameRoom.stepping;
        retryBtn.addEventListener('click', () => {
          state.gameRoom.failedTurn = null;
          state.gameRoom.error = '';
          triggerGameAiStep();
        });
        errBox.appendChild(retryBtn);
      }
      shell.appendChild(errBox);
    }
    if (state.gameRoom.view === 'match' && state.gameRoom.activeGame) {
      if (state.gameRoom.activeGame.gameType === 'sandbox_rpg') {
        window.SandboxRpg.renderMatch(shell, state.gameRoom.activeGame, werewolfGameContext());
      } else if (state.gameRoom.activeGame.gameType === 'werewolf') {
        window.WerewolfGame.renderMatch(shell, state.gameRoom.activeGame, werewolfGameContext());
      } else {
        renderGameMatchInto(shell, state.gameRoom.activeGame);
      }
    } else {
      window.SandboxRpg.renderSwitcher(shell, werewolfGameContext());
      if (state.gameRoom.activeGameType === 'sandbox_rpg') {
        window.SandboxRpg.renderLobby(shell, werewolfGameContext());
      } else if (state.gameRoom.activeGameType === 'werewolf') {
        window.WerewolfGame.renderLobby(shell, werewolfGameContext());
      } else {
        renderGameLobbyInto(shell);
      }
    }
    els.gameRoomView.appendChild(shell);
    window.SandboxRpg.restoreFocus(shell, sandboxFocus);
  }

  function werewolfGameContext() {
    return {
      gr: state.gameRoom,
      render: renderGameRoom,
      models: extractGameAgentModels,
      adapterLabel: formatGameAdapterLabel,
      seatName: formatGameSeatPrimaryName,
      title: formatGameTopTitle,
      refresh: loadGameRoomList,
      create: createAndOpenGame,
      open: openGameMatch,
      remove: deleteGameMatch,
      clearFinished: clearFinishedGameMatches,
      lobby: openGameRoomLobby,
      setMode: setGameExperienceMode,
      replay: replayGameSpeechTts,
      step: triggerGameAiStep,
      action: state.gameRoom.activeGame?.gameType === 'sandbox_rpg' ? submitSandboxAction : submitGameAction,
      schedule: scheduleGameAutoPlay,
      pause: pauseGameAutoPlay,
      stopVoice: stopGameTts,
      unlockVoice: () => {
        state.gameRoom.ttsNeedsGesture = false;
        ensureGameAudioEl();
        window.WerewolfAudio.unlock(state.gameRoom, werewolfAudioHooks());
      },
      setView: async (view) => {
        const gr = state.gameRoom;
        if (gr.loading || !gr.activeGame?.canToggleGodView) return;
        stopGameTts({ clearCache: true });
        gr.spectatorViewMode = view;
        await fetchGameById(gr.activeGame.gameId);
      },
      humanAction: submitWerewolfHumanAction,
    };
  }

  async function submitWerewolfHumanAction(payload) {
    const gr = state.gameRoom;
    const game = gr.activeGame;
    if (!game || game.gameType !== 'werewolf' || gr.stepping || gr.loading || gr.wwNeedsSync
      || !game.isHumanTurn || game.revision !== payload.revision) return;
    const epoch = gr.wwAudioEpoch || 0;
    const valid = () => gr.activeGame === game && (gr.wwAudioEpoch || 0) === epoch;
    const flight = {};
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    gr.wwActionFlight = flight;
    gr.wwActionAbort = controller;
    clearGameAutoPlayTimer();
    gr.stepping = true;
    gr.error = '';
    renderGameRoom();
    try {
      const data = await api(`/api/games/${encodeURIComponent(game.gameId)}/human-action`, {
        method: 'POST',
        ...(controller ? { signal: controller.signal } : {}),
        body: JSON.stringify(payload),
      });
      if (!valid()) return;
      if (data?.game) {
        if (gr.voiceEnabled && gr.experienceMode === 'voice') {
          window.WerewolfAudio.accept(gr, data.game, werewolfAudioHooks());
        } else {
          gr.activeGame = data.game;
          enqueueGameTtsForDiff(data.game);
        }
      }
    } catch (err) {
      if (!valid()) return;
      // Refresh the projection after stale submissions without automatically resending an action.
      try {
        const data = await api(`/api/games/${encodeURIComponent(game.gameId)}?view=auto`,
          controller ? { signal: controller.signal } : {});
        if (!valid()) return;
        if (data?.game) {
          if (gr.voiceEnabled && gr.experienceMode === 'voice') {
            window.WerewolfAudio.accept(gr, data.game, werewolfAudioHooks());
          } else gr.activeGame = data.game;
        }
      } catch (refreshError) {
        console.warn('[Werewolf] Failed to refresh after human action.', refreshError?.name || 'Error');
      }
      if (!valid()) return;
      gr.error = (err && err.message) || '操作提交失败，请确认最新阶段后重试。';
    } finally {
      if (gr.wwActionFlight === flight) {
        gr.wwActionFlight = null;
        gr.wwActionAbort = null;
      }
      gr.stepping = false;
      renderGameRoom();
      scheduleGameAutoPlay();
    }
  }

  const GAME_CUSTOM_WORD_PRESETS = [
    ['奶茶', '果茶'],
    ['微信', 'QQ'],
    ['咖啡', '奶茶'],
    ['猫', '狗'],
    ['苹果', '华为'],
    ['火锅', '麻辣烫'],
    ['高铁', '飞机'],
    ['篮球', '足球'],
    ['春节', '中秋'],
    ['可乐', '雪碧'],
    ['耳机', '音箱'],
    ['电影', '电视剧'],
  ];

  function renderGameLobbyInto(shell) {
    const gr = state.gameRoom;
    const historyGames = (gr.games || []).filter((game) => (game.gameType || 'undercover') === 'undercover');
    const onlineCount = (gr.agents || []).filter((a) => a && a.online).length;

    const header = document.createElement('div');
    header.className = 'game-header-bar';
    const crumb = document.createElement('div');
    crumb.className = 'game-breadcrumb';
    const titleStrong = document.createElement('strong');
    titleStrong.textContent = 'Agent 游戏房';
    const sep = document.createElement('span');
    sep.textContent = '›';
    const gameName = document.createElement('span');
    gameName.textContent = '谁是卧底';
    crumb.appendChild(titleStrong);
    crumb.appendChild(sep);
    crumb.appendChild(gameName);
    const refreshBtn = document.createElement('button');
    refreshBtn.type = 'button';
    refreshBtn.className = 'btn-ghost-sm';
    refreshBtn.textContent = gr.loading ? '刷新中…' : '刷新';
    refreshBtn.disabled = gr.loading;
    refreshBtn.addEventListener('click', () => loadGameRoomList());
    header.appendChild(crumb);
    header.appendChild(refreshBtn);
    shell.appendChild(header);

    const setupCard = document.createElement('div');
    setupCard.className = 'game-card';
    const head = document.createElement('div');
    head.className = 'game-card-head';
    const h3 = document.createElement('h3');
    h3.className = 'game-card-title';
    h3.textContent = '开一局《谁是卧底》';
    const onlinePill = document.createElement('span');
    onlinePill.className = `game-pill${onlineCount > 0 ? ' is-win' : ''}`;
    onlinePill.textContent = onlineCount > 0
      ? `在线 Agent ${onlineCount} 位（每席独立隔离上下文）`
      : '暂无在线 Agent，无法开全 Agent 局';
    head.appendChild(h3);
    head.appendChild(onlinePill);
    setupCard.appendChild(head);

    const sub = document.createElement('p');
    sub.className = 'game-card-sub';
    sub.textContent = '程序裁判严格按席位隔离底牌与视角，AI 仅能发言与投票（无文件/无终端/无仓库权限）。';
    setupCard.appendChild(sub);

    const modeRow = document.createElement('div');
    modeRow.className = 'game-setup-row';
    const modeLabel = document.createElement('span');
    modeLabel.className = 'game-setup-label';
    modeLabel.textContent = '模式';
    const modeSeg = document.createElement('div');
    modeSeg.className = 'game-seg';
    for (const [val, label] of [['spectate', '全 Agent 竞赛（观战）'], ['play', '我来玩（1 人 + Agent）']]) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `game-seg-btn${gr.setupPlayMode === val ? ' active' : ''}`;
      b.textContent = label;
      b.addEventListener('click', () => {
        gr.setupPlayMode = val;
        if (val === 'play') {
          gr.setupWordMode = 'random';
        }
        syncGameCustomSeats();
        renderGameRoom();
      });
      modeSeg.appendChild(b);
    }
    modeRow.appendChild(modeLabel);
    modeRow.appendChild(modeSeg);
    setupCard.appendChild(modeRow);

    const countRow = document.createElement('div');
    countRow.className = 'game-setup-row';
    const countLabel = document.createElement('span');
    countLabel.className = 'game-setup-label';
    countLabel.textContent = '人数';
    const countSeg = document.createElement('div');
    countSeg.className = 'game-seg game-seg-wrap';
    for (const n of [3, 4, 5, 6, 7, 8]) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `game-seg-btn${gr.setupSeatCount === n ? ' active' : ''}`;
      b.textContent = `${n} 人`;
      b.addEventListener('click', () => {
        const prevCount = gr.setupSeatCount;
        gr.setupSeatCount = n;
        if (n >= 6 && prevCount < 6) {
          gr.setupUndercoverCount = 2;
        } else if (n < 6) {
          gr.setupUndercoverCount = 1;
        }
        syncGameCustomSeats();
        renderGameRoom();
      });
      countSeg.appendChild(b);
    }
    countRow.appendChild(countLabel);
    countRow.appendChild(countSeg);
    setupCard.appendChild(countRow);

    if (gr.setupSeatCount >= 6) {
      const spyRow = document.createElement('div');
      spyRow.className = 'game-setup-row';
      const spyLabel = document.createElement('span');
      spyLabel.className = 'game-setup-label';
      spyLabel.textContent = '卧底数';
      const spySeg = document.createElement('div');
      spySeg.className = 'game-seg';
      for (const n of [1, 2]) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = `game-seg-btn${gr.setupUndercoverCount === n ? ' active' : ''}`;
        b.textContent = `${n} 名卧底`;
        b.addEventListener('click', () => {
          gr.setupUndercoverCount = n;
          renderGameRoom();
        });
        spySeg.appendChild(b);
      }
      spyRow.appendChild(spyLabel);
      spyRow.appendChild(spySeg);
      setupCard.appendChild(spyRow);
    }

    if (gr.setupPlayMode === 'spectate') {
      const wordRow = document.createElement('div');
      wordRow.className = 'game-setup-row';
      const wordLabel = document.createElement('span');
      wordLabel.className = 'game-setup-label';
      wordLabel.textContent = '词对';
      const wordSeg = document.createElement('div');
      wordSeg.className = 'game-seg';
      for (const [val, label] of [['random', '随机词库'], ['custom', '自定义词']]) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = `game-seg-btn${gr.setupWordMode === val ? ' active' : ''}`;
        b.textContent = label;
        b.addEventListener('click', () => {
          gr.setupWordMode = val;
          gr.error = '';
          renderGameRoom();
        });
        wordSeg.appendChild(b);
      }
      wordRow.appendChild(wordLabel);
      wordRow.appendChild(wordSeg);
      setupCard.appendChild(wordRow);

      if (gr.setupWordMode === 'custom') {
        const box = document.createElement('div');
        box.className = 'game-custom-words-box';

        const grid = document.createElement('div');
        grid.className = 'game-custom-words-grid';

        const civField = document.createElement('label');
        civField.className = 'game-custom-word-field';
        const civLbl = document.createElement('span');
        civLbl.className = 'game-custom-word-label';
        civLbl.textContent = '平民词';
        const civInput = document.createElement('input');
        civInput.type = 'text';
        civInput.className = 'game-custom-word-input';
        civInput.maxLength = 24;
        civInput.placeholder = '例如：奶茶';
        civInput.value = gr.setupCivilianWord || '';
        civInput.setAttribute('aria-label', '平民词');
        civInput.addEventListener('input', (e) => {
          gr.setupCivilianWord = e.target.value;
        });
        civField.appendChild(civLbl);
        civField.appendChild(civInput);

        const spyField = document.createElement('label');
        spyField.className = 'game-custom-word-field';
        const spyLbl = document.createElement('span');
        spyLbl.className = 'game-custom-word-label';
        spyLbl.textContent = '卧底词';
        const spyInput = document.createElement('input');
        spyInput.type = 'text';
        spyInput.className = 'game-custom-word-input';
        spyInput.maxLength = 24;
        spyInput.placeholder = '例如：果茶';
        spyInput.value = gr.setupUndercoverWord || '';
        spyInput.setAttribute('aria-label', '卧底词');
        spyInput.addEventListener('input', (e) => {
          gr.setupUndercoverWord = e.target.value;
        });
        spyField.appendChild(spyLbl);
        spyField.appendChild(spyInput);

        grid.appendChild(civField);
        grid.appendChild(spyField);
        box.appendChild(grid);

        const tools = document.createElement('div');
        tools.className = 'game-custom-words-tools';

        const swapBtn = document.createElement('button');
        swapBtn.type = 'button';
        swapBtn.className = 'btn-ghost-sm';
        swapBtn.textContent = '⇄ 互换';
        swapBtn.addEventListener('click', () => {
          const tmp = gr.setupCivilianWord;
          gr.setupCivilianWord = gr.setupUndercoverWord;
          gr.setupUndercoverWord = tmp;
          renderGameRoom();
        });

        const presetBtn = document.createElement('button');
        presetBtn.type = 'button';
        presetBtn.className = 'btn-ghost-sm';
        presetBtn.textContent = '🎲 灵感词对';
        presetBtn.addEventListener('click', () => {
          const total = GAME_CUSTOM_WORD_PRESETS.length;
          let idx = Math.floor(Math.random() * total);
          if (total > 1 && idx === gr.lastPresetWordPairIdx) {
            idx = (idx + 1 + Math.floor(Math.random() * (total - 1))) % total;
          }
          gr.lastPresetWordPairIdx = idx;
          const [cWord, uWord] = GAME_CUSTOM_WORD_PRESETS[idx];
          gr.setupCivilianWord = cWord;
          gr.setupUndercoverWord = uWord;
          gr.error = '';
          renderGameRoom();
        });

        tools.appendChild(swapBtn);
        tools.appendChild(presetBtn);
        box.appendChild(tools);

        const hint = document.createElement('p');
        hint.className = 'game-custom-words-hint';
        hint.textContent = '由你出题，全员 Agent 盲演推理；开局后不知道谁拿卧底词，仍可盲猜或切上帝视角。';
        box.appendChild(hint);

        setupCard.appendChild(box);
      }
    }

    const lineupRow = document.createElement('div');
    lineupRow.className = 'game-setup-row';
    const lineupLabel = document.createElement('span');
    lineupLabel.className = 'game-setup-label';
    lineupLabel.textContent = '阵容';
    const lineupControls = document.createElement('div');
    lineupControls.className = 'game-lineup-controls';
    const lineupSeg = document.createElement('div');
    lineupSeg.className = 'game-seg';
    for (const [val, label] of [['random', '随机混搭'], ['custom', '自选阵容']]) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `game-seg-btn${gr.setupLineupMode === val ? ' active' : ''}`;
      b.textContent = label;
      b.addEventListener('click', () => {
        gr.setupLineupMode = val;
        syncGameCustomSeats({ forceRemix: val === 'random' });
        renderGameRoom();
      });
      lineupSeg.appendChild(b);
    }
    const remixBtn = document.createElement('button');
    remixBtn.type = 'button';
    remixBtn.className = 'btn-ghost-sm';
    remixBtn.textContent = '🎲 随机换模型';
    remixBtn.title = '一键为各 AI 席位随机混搭不同模型';
    remixBtn.disabled = onlineCount === 0;
    remixBtn.addEventListener('click', () => {
      gr.setupLineupMode = 'random';
      syncGameCustomSeats({ forceRemix: true });
      renderGameRoom();
    });
    lineupControls.appendChild(lineupSeg);
    lineupControls.appendChild(remixBtn);
    lineupRow.appendChild(lineupLabel);
    lineupRow.appendChild(lineupControls);
    setupCard.appendChild(lineupRow);

    // Always display seat lineup (Agent + Model + Persona) so both random & custom modes are transparent and editable
    syncGameCustomSeats();
    const customWrap = document.createElement('div');
    customWrap.className = 'game-custom-list';
    const onlineAgents = (gr.agents || []).filter((a) => a && a.online && a.hostId && a.hostId !== 'rule-bot');
    const personas = gr.personas || [];
    if (gr.setupPlayMode === 'play') {
      const humanRow = document.createElement('div');
      humanRow.className = 'game-custom-seat-row is-human-seat';
      const hTag = document.createElement('span');
      hTag.className = 'game-custom-seat-tag';
      hTag.textContent = '#1 人类';
      const hNote = document.createElement('span');
      hNote.className = 'game-custom-human-note';
      hNote.textContent = '由你亲自参战（发言与投票）';
      const toSpectateBtn = document.createElement('button');
      toSpectateBtn.type = 'button';
      toSpectateBtn.className = 'btn-ghost-sm';
      toSpectateBtn.textContent = '切为全 Agent';
      toSpectateBtn.addEventListener('click', () => {
        gr.setupPlayMode = 'spectate';
        syncGameCustomSeats();
        renderGameRoom();
      });
      humanRow.appendChild(hTag);
      humanRow.appendChild(hNote);
      humanRow.appendChild(toSpectateBtn);
      customWrap.appendChild(humanRow);
    }
    gr.setupCustomSeats.forEach((seatCfg, idx) => {
      const row = document.createElement('div');
      row.className = 'game-custom-seat-row';
      const tag = document.createElement('span');
      tag.className = 'game-custom-seat-tag';
      const displaySeatNum = gr.setupPlayMode === 'play' ? idx + 2 : idx + 1;
      tag.textContent = `#${displaySeatNum} AI`;

      const hostSel = document.createElement('select');
      hostSel.className = 'game-custom-select game-custom-host-select';
      hostSel.setAttribute('aria-label', `第 ${displaySeatNum} 席 Agent`);
      if (onlineAgents.length === 0) {
        const emptyOpt = document.createElement('option');
        emptyOpt.value = '';
        emptyOpt.textContent = '暂无在线 Agent';
        hostSel.appendChild(emptyOpt);
        hostSel.value = '';
        hostSel.disabled = true;
      } else {
        for (const a of onlineAgents) {
          const opt = document.createElement('option');
          opt.value = a.hostId;
          const typeLbl = formatGameAdapterLabel({ adapterType: a.adapterType, hostId: a.hostId, kind: 'ai' });
          opt.textContent = a.displayName && a.displayName !== typeLbl
            ? `${typeLbl} · ${a.displayName}`
            : typeLbl;
          hostSel.appendChild(opt);
        }
        if (!onlineAgents.some((a) => a.hostId === seatCfg.hostId)) {
          seatCfg.hostId = onlineAgents[idx % onlineAgents.length].hostId;
        }
        hostSel.value = seatCfg.hostId;
        hostSel.disabled = false;
      }

      const modelSel = document.createElement('select');
      modelSel.className = 'game-custom-select game-custom-model-select';
      modelSel.setAttribute('aria-label', `第 ${displaySeatNum} 席模型`);
      const pickedAgent = onlineAgents.find((a) => a.hostId === seatCfg.hostId);
      const models = pickedAgent ? extractGameAgentModels(pickedAgent) : [];
      if (!pickedAgent) {
        const emptyModelOpt = document.createElement('option');
        emptyModelOpt.value = '';
        emptyModelOpt.textContent = '无可用模型';
        modelSel.appendChild(emptyModelOpt);
        modelSel.value = '';
        modelSel.disabled = true;
      } else {
        if (models.length === 0) {
          const defOpt = document.createElement('option');
          defOpt.value = pickedAgent.defaultModel || '';
          defOpt.textContent = pickedAgent.defaultModel || '自动分配模型';
          modelSel.appendChild(defOpt);
        } else {
          for (const m of models) {
            const opt = document.createElement('option');
            opt.value = m;
            opt.textContent = m;
            modelSel.appendChild(opt);
          }
        }
        if (seatCfg.model && models.length > 0 && !models.includes(seatCfg.model)) {
          const extraOpt = document.createElement('option');
          extraOpt.value = seatCfg.model;
          extraOpt.textContent = seatCfg.model;
          modelSel.appendChild(extraOpt);
        }
        if (!seatCfg.model && models.length > 0) {
          seatCfg.model = models[idx % models.length];
        }
        modelSel.value = seatCfg.model || (models[0] || '');
        modelSel.disabled = false;
      }

      const personaSel = document.createElement('select');
      personaSel.className = 'game-custom-select game-custom-persona-select';
      personaSel.setAttribute('aria-label', `第 ${displaySeatNum} 席人设`);
      for (const p of personas) {
        const opt = document.createElement('option');
        opt.value = p.name;
        opt.textContent = p.name;
        personaSel.appendChild(opt);
      }
      personaSel.value = seatCfg.persona || (personas[0] ? personas[0].name : '');

      hostSel.addEventListener('change', () => {
        gr.setupLineupMode = 'custom';
        seatCfg.hostId = hostSel.value;
        const nextA = onlineAgents.find((a) => a.hostId === seatCfg.hostId);
        const nextModels = nextA ? extractGameAgentModels(nextA) : [];
        seatCfg.model = nextA ? (nextModels[0] || nextA.defaultModel || '') : '';
        renderGameRoom();
      });
      modelSel.addEventListener('change', () => {
        gr.setupLineupMode = 'custom';
        seatCfg.model = modelSel.value;
      });
      personaSel.addEventListener('change', () => {
        gr.setupLineupMode = 'custom';
        seatCfg.persona = personaSel.value;
      });

      row.appendChild(tag);
      row.appendChild(hostSel);
      row.appendChild(modelSel);
      row.appendChild(personaSel);
      customWrap.appendChild(row);
    });
    setupCard.appendChild(customWrap);

    const startRow = document.createElement('div');
    startRow.className = 'game-action-row';
    const startBtn = document.createElement('button');
    startBtn.type = 'button';
    startBtn.className = 'btn-primary';
    startBtn.textContent = gr.loading
      ? '发牌中…'
      : (onlineAgents.length === 0 ? '暂无在线 Agent，无法开全 Agent 局' : '立即开局');
    startBtn.disabled = gr.loading || onlineAgents.length === 0;
    startBtn.addEventListener('click', () => createAndOpenGame());
    startRow.appendChild(startBtn);
    setupCard.appendChild(startRow);
    shell.appendChild(setupCard);

    const histCard = document.createElement('div');
    histCard.className = 'game-card';
    const histHead = document.createElement('div');
    histHead.className = 'game-card-head';
    const histTitle = document.createElement('h3');
    histTitle.className = 'game-card-title';
    histTitle.textContent = `历史局次（${historyGames.length}）`;
    histHead.appendChild(histTitle);
    const finishedGames = historyGames.filter((g) => g && g.phase === 'finished');
    if (finishedGames.length > 0) {
      const clearFinishedBtn = document.createElement('button');
      clearFinishedBtn.type = 'button';
      clearFinishedBtn.className = 'btn-ghost-sm game-clear-finished-btn';
      clearFinishedBtn.textContent = `清空已结束（${finishedGames.length}）`;
      clearFinishedBtn.title = '清空所有已结束的历史对局（保留进行中对局）';
      clearFinishedBtn.addEventListener('click', async () => {
        const ok = window.confirm(`确认清空 ${finishedGames.length} 局已结束对局？（不会删除进行中的对局）`);
        if (!ok) return;
        clearFinishedBtn.disabled = true;
        await clearFinishedGameMatches(gr.activeGameType || 'undercover');
      });
      histHead.appendChild(clearFinishedBtn);
    }
    histCard.appendChild(histHead);

    const histList = document.createElement('div');
    histList.className = 'game-history-list';
    if (historyGames.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'game-card-sub';
      empty.textContent = '还没有开过局，点上方「立即开局」来第一局吧！';
      histList.appendChild(empty);
    } else {
      for (const item of historyGames) {
        const row = document.createElement('div');
        row.className = 'game-history-item';
        const main = document.createElement('div');
        main.className = 'game-history-main';
        const t = document.createElement('div');
        t.className = 'game-history-title';
        const spyPart = Number(item.undercoverCount) > 1 ? ` · ${item.undercoverCount}卧底` : '';
        t.textContent = `${formatGameTopTitle(item)} · ${item.playMode === 'play' ? '我来玩' : '观战竞赛'} · ${item.seatCount}人${spyPart}`;
        const meta = document.createElement('div');
        meta.className = 'game-history-meta';
        const phaseTxt = item.phase === 'finished'
          ? (item.winner === 'undercover' ? '已结束 · 卧底胜' : '已结束 · 平民胜')
          : `进行中 · 第 ${item.round} 轮`;
        const lineupTxt = Array.isArray(item.seatLabels)
          ? item.seatLabels.map((s) => formatGameSeatPrimaryName(s)).filter(Boolean).join(' / ')
          : '';
        meta.textContent = `${phaseTxt}${lineupTxt ? ` · ${lineupTxt}` : ''}`;
        main.appendChild(t);
        main.appendChild(meta);
        main.addEventListener('click', () => {
          gr.activeGame = null;
          openGameMatch(item.gameId);
        });

        const acts = document.createElement('div');
        acts.className = 'game-history-actions';
        const openBtn = document.createElement('button');
        openBtn.type = 'button';
        openBtn.className = 'btn-secondary';
        openBtn.textContent = item.phase === 'finished' ? '复盘' : '进入';
        openBtn.addEventListener('click', () => {
          gr.activeGame = null;
          openGameMatch(item.gameId);
        });
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'btn-ghost-sm';
        delBtn.textContent = '删除';
        delBtn.addEventListener('click', async () => {
          delBtn.disabled = true;
          await deleteGameMatch(item.gameId);
        });
        acts.appendChild(openBtn);
        acts.appendChild(delBtn);
        row.appendChild(main);
        row.appendChild(acts);
        histList.appendChild(row);
      }
    }
    histCard.appendChild(histList);
    shell.appendChild(histCard);
  }

  const GAME_PERSONA_ORDER = ['logic', 'direct', 'actor', 'cautious', 'counter'];

  function resolveGamePersonaKey(seat) {
    if (!seat) return 'logic';
    if (seat.kind === 'moderator') return 'moderator';
    if (seat.kind === 'human') return 'human';
    const raw = String(seat.persona || '').trim().toLowerCase();
    if (raw.includes('逻辑') || raw === 'logic') return 'logic';
    if (raw.includes('直球') || raw === 'direct') return 'direct';
    if (raw.includes('演戏') || raw === 'actor') return 'actor';
    if (raw.includes('谨慎') || raw === 'cautious') return 'cautious';
    if (raw.includes('反咬') || raw === 'counter') return 'counter';
    const num = Math.max(1, Number(seat.seatNumber) || 1);
    return GAME_PERSONA_ORDER[(num - 1) % GAME_PERSONA_ORDER.length];
  }

  function formatGameSeatSubtitle(s) {
    if (!s) return '';
    if (s.kind === 'human') return s.hostDisplayName || '人类玩家';
    const agentLabel = formatGameAdapterLabel(s);
    if (agentLabel === '规则机器人') return s.persona || '内置替补';
    return s.model || '待同步模型';
  }

  function svgEl(tag, attrs = {}) {
    const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [k, v] of Object.entries(attrs)) {
      el.setAttribute(k, String(v));
    }
    return el;
  }

  function createGamePersonaAvatarSvg(personaKey) {
    const svg = svgEl('svg', {
      viewBox: '0 0 48 48',
      fill: 'none',
      class: 'game-persona-svg',
      'aria-hidden': 'true',
    });
    // Soft geometric backdrop badge
    svg.appendChild(svgEl('circle', { cx: 24, cy: 24, r: 22, class: 'gp-bg' }));

    if (personaKey === 'logic') {
      // 逻辑派: crisp head + geometric glasses + analytical brow
      svg.appendChild(svgEl('path', { d: 'M12 40c1.5-6.5 6.2-10 12-10s10.5 3.5 12 10', class: 'gp-body' }));
      svg.appendChild(svgEl('circle', { cx: 24, cy: 20, r: 9.5, class: 'gp-head' }));
      svg.appendChild(svgEl('rect', { x: 15.5, y: 17.5, width: 7, height: 5, rx: 1.8, class: 'gp-stroke', 'stroke-width': 1.8 }));
      svg.appendChild(svgEl('rect', { x: 25.5, y: 17.5, width: 7, height: 5, rx: 1.8, class: 'gp-stroke', 'stroke-width': 1.8 }));
      svg.appendChild(svgEl('line', { x1: 22.5, y1: 20, x2: 25.5, y2: 20, class: 'gp-stroke', 'stroke-width': 1.6 }));
      svg.appendChild(svgEl('circle', { cx: 19, cy: 20, r: 1.2, class: 'gp-eye' }));
      svg.appendChild(svgEl('circle', { cx: 29, cy: 20, r: 1.2, class: 'gp-eye' }));
      svg.appendChild(svgEl('line', { x1: 20.5, y1: 25.3, x2: 27.5, y2: 25.3, class: 'gp-stroke', 'stroke-width': 1.6, 'stroke-linecap': 'round' }));
    } else if (personaKey === 'direct') {
      // 直球派: dynamic spiky crest + bright eyes + confident open smile
      svg.appendChild(svgEl('path', { d: 'M12 40c1.5-6.5 6.2-10 12-10s10.5 3.5 12 10', class: 'gp-body' }));
      svg.appendChild(svgEl('path', { d: 'M15 16l4-6 5 4 5-4 4 6', class: 'gp-accent-fill' }));
      svg.appendChild(svgEl('circle', { cx: 24, cy: 21, r: 9, class: 'gp-head' }));
      svg.appendChild(svgEl('circle', { cx: 20.5, cy: 20, r: 1.7, class: 'gp-eye' }));
      svg.appendChild(svgEl('circle', { cx: 27.5, cy: 20, r: 1.7, class: 'gp-eye' }));
      svg.appendChild(svgEl('path', { d: 'M19.5 24.5c1.3 2.2 7.7 2.2 9 0', class: 'gp-stroke', 'stroke-width': 1.9, 'stroke-linecap': 'round' }));
    } else if (personaKey === 'actor') {
      // 爱演戏: theatrical half-mask + playful wink + star glint
      svg.appendChild(svgEl('path', { d: 'M12 40c1.5-6.5 6.2-10 12-10s10.5 3.5 12 10', class: 'gp-body' }));
      svg.appendChild(svgEl('circle', { cx: 24, cy: 21, r: 9.2, class: 'gp-head' }));
      svg.appendChild(svgEl('path', { d: 'M14.5 18.5c2.5-2.8 6.5-2.6 9.5-.8 3-1.8 7-2 9.5.8-.7 3.4-3.4 4.6-6.2 4.2-1.4-.2-2.4-.9-3.3-1.8-.9.9-1.9 1.6-3.3 1.8-2.8.4-5.5-.8-6.2-4.2z', class: 'gp-accent-fill' }));
      svg.appendChild(svgEl('circle', { cx: 20, cy: 19.6, r: 1.3, class: 'gp-head' }));
      svg.appendChild(svgEl('path', { d: 'M26.5 19.8c1-.9 2.2-.9 3.2 0', class: 'gp-head-stroke', 'stroke-width': 1.6, 'stroke-linecap': 'round' }));
      svg.appendChild(svgEl('path', { d: 'M20.5 25.5c1.8 1.5 5.2 1.5 7 0', class: 'gp-stroke', 'stroke-width': 1.7, 'stroke-linecap': 'round' }));
      svg.appendChild(svgEl('path', { d: 'M36 10l1 2.2 2.2 1-2.2 1-1 2.2-1-2.2-2.2-1 2.2-1z', class: 'gp-accent-fill' }));
    } else if (personaKey === 'cautious') {
      // 谨慎派: hooded silhouette + observant eyes + steady expression
      svg.appendChild(svgEl('path', { d: 'M11 40c1-8.5 5.5-25 13-25s12 16.5 13 25', class: 'gp-body' }));
      svg.appendChild(svgEl('circle', { cx: 24, cy: 21.5, r: 8.2, class: 'gp-head' }));
      svg.appendChild(svgEl('path', { d: 'M16.5 18.5h15', class: 'gp-stroke', 'stroke-width': 1.5, 'stroke-linecap': 'round' }));
      svg.appendChild(svgEl('circle', { cx: 20.8, cy: 21.5, r: 1.4, class: 'gp-eye' }));
      svg.appendChild(svgEl('circle', { cx: 27.2, cy: 21.5, r: 1.4, class: 'gp-eye' }));
      svg.appendChild(svgEl('path', { d: 'M21.5 25.8h5', class: 'gp-stroke', 'stroke-width': 1.6, 'stroke-linecap': 'round' }));
    } else if (personaKey === 'counter') {
      // 反咬派: sharp fox-like geometric ears + keen angled eyes + sly grin
      svg.appendChild(svgEl('path', { d: 'M12 40c1.5-6.5 6.2-10 12-10s10.5 3.5 12 10', class: 'gp-body' }));
      svg.appendChild(svgEl('polygon', { points: '15,18 14,9 21,14', class: 'gp-accent-fill' }));
      svg.appendChild(svgEl('polygon', { points: '33,18 34,9 27,14', class: 'gp-accent-fill' }));
      svg.appendChild(svgEl('circle', { cx: 24, cy: 21, r: 9, class: 'gp-head' }));
      svg.appendChild(svgEl('path', { d: 'M18 18.2l4 1.3M30 18.2l-4 1.3', class: 'gp-stroke', 'stroke-width': 1.7, 'stroke-linecap': 'round' }));
      svg.appendChild(svgEl('circle', { cx: 20.5, cy: 20.6, r: 1.4, class: 'gp-eye' }));
      svg.appendChild(svgEl('circle', { cx: 27.5, cy: 20.6, r: 1.4, class: 'gp-eye' }));
      svg.appendChild(svgEl('path', { d: 'M20 25.5c2.2 1.2 5.4.8 7.5-1', class: 'gp-stroke', 'stroke-width': 1.8, 'stroke-linecap': 'round' }));
    } else if (personaKey === 'human') {
      // 人类玩家: warm crown crest + friendly eyes + bright smile
      svg.appendChild(svgEl('path', { d: 'M12 40c1.5-6.5 6.2-10 12-10s10.5 3.5 12 10', class: 'gp-body' }));
      svg.appendChild(svgEl('path', { d: 'M17 13.5l2.5-4 4.5 3 4.5-3 2.5 4z', class: 'gp-accent-fill' }));
      svg.appendChild(svgEl('circle', { cx: 24, cy: 21, r: 9, class: 'gp-head' }));
      svg.appendChild(svgEl('circle', { cx: 20.5, cy: 20.2, r: 1.5, class: 'gp-eye' }));
      svg.appendChild(svgEl('circle', { cx: 27.5, cy: 20.2, r: 1.5, class: 'gp-eye' }));
      svg.appendChild(svgEl('path', { d: 'M19.8 24.4c1.4 2 7 2 8.4 0', class: 'gp-stroke', 'stroke-width': 1.8, 'stroke-linecap': 'round' }));
    } else {
      // moderator / host mic icon
      svg.appendChild(svgEl('rect', { x: 19, y: 11, width: 10, height: 15, rx: 5, class: 'gp-accent-fill' }));
      svg.appendChild(svgEl('path', { d: 'M15 22a9 9 0 0 0 18 0M24 31v5M19 36h10', class: 'gp-stroke', 'stroke-width': 2.2, 'stroke-linecap': 'round' }));
    }
    return svg;
  }

  function createGameWaveBars() {
    const wrap = document.createElement('span');
    wrap.className = 'game-wave-bars';
    wrap.setAttribute('aria-hidden', 'true');
    for (let i = 0; i < 4; i += 1) {
      const bar = document.createElement('i');
      wrap.appendChild(bar);
    }
    return wrap;
  }

  function createGameThinkingDots() {
    const wrap = document.createElement('span');
    wrap.className = 'game-thinking-dots';
    wrap.setAttribute('aria-hidden', 'true');
    for (let i = 0; i < 3; i += 1) {
      const dot = document.createElement('i');
      wrap.appendChild(dot);
    }
    return wrap;
  }

  function renderGameMatchInto(shell, g) {
    const gr = state.gameRoom;
    const isFinished = g.phase === 'finished';
    const isVoiceMode = gr.experienceMode !== 'text';
    const canToggleGod = g.canToggleGodView && !isFinished;
    const seatById = new Map((g.seats || []).map((s) => [s.seatId, s]));

    // Determine which seat is currently thinking (AI turn in flight)
    let thinkingSeatId = '';
    if (!isFinished && gr.stepping && !g.isHumanTurn) {
      if ((g.phase === 'speaking' || g.phase === 'pk_speaking') && g.currentSpeakerSeatId) {
        thinkingSeatId = g.currentSpeakerSeatId;
      } else if (g.phase === 'voting' || g.phase === 'pk_voting') {
        thinkingSeatId = g.nextVoterSeatId || g.nextActionableSeatId || '';
      }
    }
    const pkCandidateSet = new Set(Array.isArray(g.pkCandidates) ? g.pkCandidates : []);

    const header = document.createElement('div');
    header.className = 'game-header-bar';
    const leftGroup = document.createElement('div');
    leftGroup.className = 'game-breadcrumb';
    const backBtn = document.createElement('button');
    backBtn.type = 'button';
    backBtn.className = 'btn-ghost-sm';
    backBtn.textContent = '← 大厅';
    backBtn.addEventListener('click', () => {
      gr.failedTurn = null;
      gr.error = '';
      openGameRoomLobby();
    });
    const strong = document.createElement('strong');
    strong.textContent = formatGameTopTitle(g);
    const phasePill = document.createElement('span');
    phasePill.className = `game-pill${isFinished ? ' is-win' : (g.phase === 'pk_speaking' || g.phase === 'pk_voting' ? ' is-pk' : ' is-live')}`;
    const phaseMap = {
      speaking: `第 ${g.round} 轮 · 轮流描述`,
      voting: `第 ${g.round} 轮 · 投票`,
      pk_speaking: `第 ${g.round} 轮 · 平票 PK 辩解`,
      pk_voting: `第 ${g.round} 轮 · 平票 PK 重投`,
      reveal_vote: `第 ${g.round} 轮 · 唱票结果`,
      finished: g.winner === 'undercover' ? '终局 · 卧底获胜' : '终局 · 平民获胜',
    };
    phasePill.textContent = phaseMap[g.phase] || g.phase;
    leftGroup.appendChild(backBtn);
    leftGroup.appendChild(strong);
    leftGroup.appendChild(phasePill);
    if (g.isCustomWord) {
      const customWordPill = document.createElement('span');
      customWordPill.className = 'game-pill game-pill-custom-word';
      customWordPill.textContent = '🎯 自定义词';
      leftGroup.appendChild(customWordPill);
    }

    const rightGroup = document.createElement('div');
    rightGroup.className = 'game-playback-group';

    // Dual-mode segmented switcher: Voice Stage vs Text Timeline
    const modeSeg = document.createElement('div');
    modeSeg.className = 'game-seg game-mode-seg';
    modeSeg.setAttribute('role', 'tablist');
    modeSeg.setAttribute('aria-label', '游戏房体验模式');
    for (const [mKey, mLbl] of [['voice', '🎙 语音版'], ['text', '📝 文字版']]) {
      const b = document.createElement('button');
      b.type = 'button';
      b.role = 'tab';
      const active = (isVoiceMode && mKey === 'voice') || (!isVoiceMode && mKey === 'text');
      b.setAttribute('aria-selected', String(active));
      b.className = `game-seg-btn${active ? ' active' : ''}`;
      b.textContent = mLbl;
      b.addEventListener('click', () => setGameExperienceMode(mKey));
      modeSeg.appendChild(b);
    }
    rightGroup.appendChild(modeSeg);

    if (canToggleGod) {
      const seg = document.createElement('div');
      seg.className = 'game-seg';
      for (const [mode, lbl] of [['blind', '盲猜视角'], ['god', '上帝视角']]) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = `game-seg-btn${gr.spectatorViewMode === mode ? ' active' : ''}`;
        b.textContent = lbl;
        b.addEventListener('click', () => {
          if (gr.spectatorViewMode === mode) return;
          gr.spectatorViewMode = mode;
          fetchGameById(g.gameId);
        });
        seg.appendChild(b);
      }
      rightGroup.appendChild(seg);
    }
    if (g.playMode === 'play' && !isFinished) {
      const leaveBtn = document.createElement('button');
      leaveBtn.type = 'button';
      leaveBtn.className = 'btn-ghost-sm';
      leaveBtn.textContent = '切为观战';
      leaveBtn.addEventListener('click', () => submitGameAction({ type: 'switch_to_spectate' }));
      rightGroup.appendChild(leaveBtn);
    } else if (g.playMode === 'spectate' && !isFinished) {
      const firstAliveAi = (g.seats || []).find((s) => s && s.kind === 'ai' && s.alive);
      if (firstAliveAi) {
        const joinBtn = document.createElement('button');
        joinBtn.type = 'button';
        joinBtn.className = 'btn-ghost-sm';
        joinBtn.textContent = '🙋 切为人类';
        joinBtn.title = `接管 ${firstAliveAi.seatNumber} 号存活 AI 席位亲自参战（也可点下方任意存活席位卡片上的「接管」）`;
        joinBtn.disabled = gr.stepping;
        joinBtn.addEventListener('click', () => submitGameAction({
          type: 'take_over_seat',
          seatId: firstAliveAi.seatId,
        }));
        rightGroup.appendChild(joinBtn);
      }
    }
    rightGroup.appendChild(window.GameAudioControls.stopButton(gr, () => {
      pauseGameAutoPlay();
      stopGameTts();
      renderGameRoom();
    }));
    header.appendChild(leftGroup);
    header.appendChild(rightGroup);
    shell.appendChild(header);

    // Prominent audio unlock banner when mobile browser blocks autoplay in voice mode
    if (isVoiceMode && gr.ttsNeedsGesture) {
      const unlockBanner = document.createElement('button');
      unlockBanner.type = 'button';
      unlockBanner.className = 'game-audio-unlock-banner';
      const unlockIcon = document.createElement('span');
      unlockIcon.className = 'game-audio-unlock-icon';
      unlockIcon.textContent = '🔊';
      const unlockText = document.createElement('span');
      unlockText.textContent = '浏览器拦截了自动播音 — 点击此处一键开启声音';
      unlockBanner.appendChild(unlockIcon);
      unlockBanner.appendChild(unlockText);
      unlockBanner.addEventListener('click', () => {
        gr.ttsNeedsGesture = false;
        ensureGameAudioEl();
        const lastSpeech = g.speeches && g.speeches.length > 0 ? g.speeches[g.speeches.length - 1] : null;
        if (lastSpeech) {
          replayGameSpeechTts(g.gameId, lastSpeech);
        } else {
          renderGameRoom();
          scheduleGameAutoPlay();
        }
      });
      shell.appendChild(unlockBanner);
    }

    if (g.myWord && !isFinished) {
      const wordCard = document.createElement('div');
      wordCard.className = 'game-word-card';
      const left = document.createElement('div');
      const lbl = document.createElement('span');
      lbl.className = 'game-card-sub';
      lbl.textContent = '你的词语（防偷看，点击切换）： ';
      const secret = document.createElement('span');
      secret.className = 'game-word-secret';
      secret.textContent = gr.wordVisible ? g.myWord : '●●●●';
      left.appendChild(lbl);
      left.appendChild(secret);
      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = 'btn-secondary';
      toggleBtn.textContent = gr.wordVisible ? '隐藏词语' : '查看词语';
      toggleBtn.addEventListener('click', () => {
        gr.wordVisible = !gr.wordVisible;
        renderGameRoom();
      });
      wordCard.appendChild(left);
      wordCard.appendChild(toggleBtn);
      shell.appendChild(wordCard);
    }

    if (g.wordPair && (g.viewMode === 'god' || isFinished)) {
      const banner = document.createElement('div');
      banner.className = 'game-round-banner';
      banner.textContent = `底牌揭晓：平民词「${g.wordPair.civilianWord}」 vs 卧底词「${g.wordPair.undercoverWord}」${g.winReason ? ` · ${g.winReason}` : ''}`;
      shell.appendChild(banner);
    }

    if (g.playMode === 'spectate' && !isFinished) {
      const pb = document.createElement('div');
      pb.className = `game-playback-bar${isVoiceMode ? ' is-voice-bar' : ''}`;
      const g1 = document.createElement('div');
      g1.className = 'game-playback-group';
      const playPauseBtn = document.createElement('button');
      playPauseBtn.type = 'button';
      playPauseBtn.className = 'btn-primary';
      playPauseBtn.textContent = gr.autoPlay ? '⏸ 暂停' : '▶ 自动播放';
      playPauseBtn.addEventListener('click', () => {
        if (gr.autoPlay) {
          pauseGameAutoPlay();
          renderGameRoom();
        } else {
          gr.autoPlay = true;
          if (isVoiceMode) {
            ensureGameAudioEl();
            gr.ttsNeedsGesture = false;
          }
          renderGameRoom();
          triggerGameAiStep();
        }
      });
      const stepBtn = document.createElement('button');
      stepBtn.type = 'button';
      stepBtn.className = 'btn-secondary';
      stepBtn.textContent = gr.stepping ? 'AI 思考中…' : '⏭ 单步推进';
      stepBtn.disabled = gr.stepping;
      stepBtn.addEventListener('click', () => {
        pauseGameAutoPlay();
        if (isVoiceMode) {
          ensureGameAudioEl();
          gr.ttsNeedsGesture = false;
        }
        triggerGameAiStep();
      });
      g1.appendChild(playPauseBtn);
      g1.appendChild(stepBtn);

      const g2 = document.createElement('div');
      g2.className = 'game-playback-group';
      if (isVoiceMode) {
        const paceHint = document.createElement('span');
        paceHint.className = 'game-pill is-live';
        paceHint.textContent = gr.ttsPlaying ? '🎙 正在播报中' : '🎙 语音驱动节奏';
        g2.appendChild(paceHint);
      } else {
        const spdSeg = document.createElement('div');
        spdSeg.className = 'game-seg';
        for (const [ms, lbl] of [[2800, '慢'], [1800, '中'], [900, '快']]) {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = `game-seg-btn${gr.speedMs === ms ? ' active' : ''}`;
          b.textContent = lbl;
          b.addEventListener('click', () => {
            gr.speedMs = ms;
            renderGameRoom();
          });
          spdSeg.appendChild(b);
        }
        g2.appendChild(spdSeg);
      }
      pb.appendChild(g1);
      pb.appendChild(g2);
      shell.appendChild(pb);
    }

    // Voice Stage Mode: Spotlight Live Subtitle Card
    if (isVoiceMode) {
      const lastSpeech = g.speeches && g.speeches.length > 0 ? g.speeches[g.speeches.length - 1] : null;
      const lastRoundResult = g.roundResults && g.roundResults.length > 0 ? g.roundResults[g.roundResults.length - 1] : null;
      const thinkingSeat = thinkingSeatId ? seatById.get(thinkingSeatId) : null;
      const speakingSeat = gr.ttsPlaying && gr.ttsSpeakingSeatId ? seatById.get(gr.ttsSpeakingSeatId) : null;

      let spotPersonaKey = 'moderator';
      let spotAuthor = '游戏舞台';
      let spotMeta = `第 ${g.round} 轮`;
      let spotText = g.playMode === 'spectate'
        ? '点击上方「▶ 自动播放」或「⏭ 单步推进」，开启沉浸语音舞台。'
        : '对局已就绪，等待首位玩家发言…';
      let spotState = 'idle'; // 'speaking' | 'thinking' | 'idle'
      let spotReplaySpeech = lastSpeech;

      if (gr.ttsPlaying && gr.ttsSpeakingText) {
        spotState = 'speaking';
        spotPersonaKey = speakingSeat
          ? resolveGamePersonaKey(speakingSeat)
          : resolveGamePersonaKey({ kind: gr.ttsSpeakingKind || 'moderator', persona: gr.ttsSpeakingPersona, seatNumber: gr.ttsSpeakingSeatNumber });
        spotAuthor = speakingSeat
          ? formatGameSeatPrimaryName(speakingSeat, { includeSeatNumber: true })
          : (gr.ttsSpeakingAuthor || '法官主持');
        spotMeta = gr.ttsSpeakingPersona || (speakingSeat ? (speakingSeat.persona || '发言中') : '语音播报');
        spotText = gr.ttsSpeakingText;
      } else if (thinkingSeat) {
        spotState = 'thinking';
        spotPersonaKey = resolveGamePersonaKey(thinkingSeat);
        spotAuthor = formatGameSeatPrimaryName(thinkingSeat, { includeSeatNumber: true });
        spotMeta = thinkingSeat.persona || (g.phase === 'voting' || g.phase === 'pk_voting' ? '准备投票' : '组织措辞');
        spotText = g.phase === 'pk_voting'
          ? '正在结合平票 PK 辩解进行重投…'
          : (g.phase === 'pk_speaking'
            ? '正在准备平票 PK 辩解拉票…'
            : (g.phase === 'voting' ? '正在权衡场上线索，准备投出关键一票…' : '正在组织本轮描述…'));
      } else if (isFinished) {
        spotPersonaKey = 'moderator';
        spotAuthor = g.winner === 'undercover' ? '🏆 卧底阵营获胜' : '🏆 平民阵营获胜';
        spotMeta = '终局播报';
        spotText = g.winReason || '本局已结束，可查看下方复盘或原阵容再来一局。';
      } else if (g.phase === 'reveal_vote' && lastRoundResult) {
        spotPersonaKey = 'moderator';
        spotAuthor = '法官唱票';
        spotMeta = `第 ${lastRoundResult.round} 轮`;
        spotText = lastRoundResult.summary;
      } else if (lastSpeech) {
        const lsSeat = seatById.get(lastSpeech.seatId) || null;
        spotPersonaKey = lsSeat ? resolveGamePersonaKey(lsSeat) : resolveGamePersonaKey({ seatNumber: lastSpeech.seatNumber });
        spotAuthor = lsSeat
          ? formatGameSeatPrimaryName(lsSeat, { includeSeatNumber: true })
          : (lastSpeech.seatLabel || `${lastSpeech.seatNumber}号`);
        spotMeta = `${lsSeat && lsSeat.persona ? `${lsSeat.persona} · ` : ''}第 ${lastSpeech.round} 轮`;
        spotText = lastSpeech.text;
      }

      const spotlight = document.createElement('div');
      spotlight.className = `game-stage-spotlight persona-${spotPersonaKey}${spotState === 'speaking' ? ' is-speaking' : ''}${spotState === 'thinking' ? ' is-thinking' : ''}`;

      const spHead = document.createElement('div');
      spHead.className = 'game-spotlight-head';

      const spAvatarWrap = document.createElement('div');
      spAvatarWrap.className = 'game-avatar-wrap is-spotlight';
      if (spotState === 'speaking') {
        const ring = document.createElement('span');
        ring.className = 'game-avatar-ring';
        spAvatarWrap.appendChild(ring);
      }
      spAvatarWrap.appendChild(createGamePersonaAvatarSvg(spotPersonaKey));

      const spWho = document.createElement('div');
      spWho.className = 'game-spotlight-who';
      const spNameRow = document.createElement('div');
      spNameRow.className = 'game-spotlight-name-row';
      const spName = document.createElement('strong');
      spName.className = 'game-spotlight-author';
      spName.textContent = spotAuthor;
      spNameRow.appendChild(spName);
      if (spotState === 'speaking') {
        spNameRow.appendChild(createGameWaveBars());
      } else if (spotState === 'thinking') {
        spNameRow.appendChild(createGameThinkingDots());
      }
      const spMetaEl = document.createElement('span');
      spMetaEl.className = 'game-spotlight-meta';
      spMetaEl.textContent = spotMeta;
      spWho.appendChild(spNameRow);
      spWho.appendChild(spMetaEl);

      spHead.appendChild(spAvatarWrap);
      spHead.appendChild(spWho);

      if (spotReplaySpeech) {
        const spReplayBtn = document.createElement('button');
        spReplayBtn.type = 'button';
        spReplayBtn.className = 'game-speech-play-btn game-spotlight-replay';
        spReplayBtn.textContent = spotState === 'speaking' ? '🔊 播报中' : '🔊 重听';
        spReplayBtn.addEventListener('click', () => replayGameSpeechTts(g.gameId, spotReplaySpeech));
        spHead.appendChild(spReplayBtn);
      }

      const spBubble = document.createElement('div');
      spBubble.className = 'game-spotlight-text';
      spBubble.textContent = spotText;

      spotlight.appendChild(spHead);
      spotlight.appendChild(spBubble);
      shell.appendChild(spotlight);
    }

    // Roundtable Stage Grid (Voice) OR Compact Status Strip (Text)
    const grid = document.createElement('div');
    grid.className = `game-table-grid${isVoiceMode ? ' is-stage' : ' is-compact'}`;
    const isHumanVoting = (g.phase === 'voting' || g.phase === 'pk_voting') && g.isHumanTurn;
    const validVoteTargetSet = new Set((g.validVoteTargets || []).map((t) => t.seatId));
    for (const s of g.seats) {
      const pKey = resolveGamePersonaKey(s);
      const isCurrentSpeaker = (g.phase === 'speaking' || g.phase === 'pk_speaking') && g.currentSpeakerSeatId === s.seatId;
      const isPkCandidate = pkCandidateSet.has(s.seatId);
      const isVoiceSpeaking = Boolean(gr.ttsPlaying && gr.ttsSpeakingSeatId === s.seatId);
      const isThinking = Boolean(thinkingSeatId && thinkingSeatId === s.seatId);
      const isWinner = Boolean(
        isFinished && s.role && (
          (g.winner === 'undercover' && s.role === 'undercover')
          || (g.winner === 'civilian' && s.role !== 'undercover')
        ),
      );
      const canVoteClick = isHumanVoting && s.alive && validVoteTargetSet.has(s.seatId);

      const card = document.createElement('div');
      card.className = `game-seat-card persona-${pKey}`
        + `${isCurrentSpeaker ? ' is-active' : ''}`
        + `${isPkCandidate ? ' is-pk-candidate' : ''}`
        + `${isVoiceSpeaking ? ' is-speaking' : ''}`
        + `${isThinking ? ' is-thinking' : ''}`
        + `${!s.alive ? ' is-eliminated' : ''}`
        + `${isWinner ? ' is-winner' : ''}`
        + `${canVoteClick ? ' is-clickable' : ''}`
        + `${gr.selectedVoteTargetId === s.seatId ? ' is-selected' : ''}`;
      if (canVoteClick) {
        card.addEventListener('click', () => {
          gr.selectedVoteTargetId = s.seatId;
          renderGameRoom();
        });
      }

      const seatTooltip = formatGameSeatTooltip(s);
      if (seatTooltip) card.title = seatTooltip;

      const top = document.createElement('div');
      top.className = 'game-seat-top';

      const avatarWrap = document.createElement('div');
      avatarWrap.className = `game-avatar-wrap${isVoiceMode ? ' is-stage-avatar' : ' is-compact-avatar'}`;
      if (isVoiceSpeaking) {
        const ring = document.createElement('span');
        ring.className = 'game-avatar-ring';
        avatarWrap.appendChild(ring);
      }
      avatarWrap.appendChild(createGamePersonaAvatarSvg(pKey));
      const seatNum = document.createElement('span');
      seatNum.className = 'game-seat-num-badge';
      seatNum.textContent = String(s.seatNumber);
      avatarWrap.appendChild(seatNum);

      const info = document.createElement('div');
      info.className = 'game-seat-info';
      const headLine = document.createElement('div');
      headLine.className = 'game-seat-head-line';
      const name = document.createElement('div');
      name.className = 'game-seat-name';
      name.textContent = formatGameAdapterLabel(s);
      headLine.appendChild(name);
      if (s.persona && s.kind !== 'human') {
        const pTag = document.createElement('span');
        pTag.className = 'game-seat-persona-tag';
        pTag.textContent = s.persona;
        headLine.appendChild(pTag);
      }
      const modelLine = document.createElement('div');
      modelLine.className = `game-seat-model${formatGameSeatModel(s) ? '' : ' is-muted'}`;
      modelLine.textContent = formatGameSeatSubtitle(s);
      info.appendChild(headLine);
      info.appendChild(modelLine);

      top.appendChild(avatarWrap);
      top.appendChild(info);
      card.appendChild(top);

      const badges = document.createElement('div');
      badges.className = 'game-seat-badges';
      if (!s.alive) {
        const stamp = document.createElement('span');
        stamp.className = 'game-eliminated-stamp';
        stamp.textContent = s.eliminatedRound ? `已出局 · R${s.eliminatedRound}` : '已出局';
        badges.appendChild(stamp);
      }
      if (isVoiceSpeaking) {
        const spBadge = document.createElement('span');
        spBadge.className = 'game-pill is-speaking-pill';
        spBadge.appendChild(createGameWaveBars());
        const spTxt = document.createElement('span');
        spTxt.textContent = '发言中';
        spBadge.appendChild(spTxt);
        badges.appendChild(spBadge);
      } else if (isThinking) {
        const thBadge = document.createElement('span');
        thBadge.className = 'game-pill is-thinking-pill';
        const thTxt = document.createElement('span');
        thTxt.textContent = '思考中';
        thBadge.appendChild(thTxt);
        thBadge.appendChild(createGameThinkingDots());
        badges.appendChild(thBadge);
      } else if (s.alive && isCurrentSpeaker) {
        const b = document.createElement('span');
        b.className = 'game-pill is-live';
        b.textContent = g.phase === 'pk_speaking' ? 'PK 辩解中' : '轮到发言';
        badges.appendChild(b);
      }
      if (s.alive && isPkCandidate) {
        const pkBadge = document.createElement('span');
        pkBadge.className = 'game-pill is-pk';
        pkBadge.textContent = '⚡ PK 候选';
        badges.appendChild(pkBadge);
      }

      if (s.alive && s.hasVotedThisRound && (g.phase === 'voting' || g.phase === 'pk_voting')) {
        const vBadge = document.createElement('span');
        vBadge.className = 'game-pill is-voted';
        vBadge.textContent = '✓ 已投票';
        badges.appendChild(vBadge);
      }
      if (isWinner) {
        const wBadge = document.createElement('span');
        wBadge.className = 'game-pill is-winner-pill';
        wBadge.textContent = '🏆 胜方';
        badges.appendChild(wBadge);
      }
      if (s.role) {
        const r = document.createElement('span');
        r.className = `game-pill${s.role === 'undercover' ? ' is-spy' : ' is-win'}`;
        r.textContent = `${s.role === 'undercover' ? '卧底' : '平民'} · ${s.word || ''}`;
        badges.appendChild(r);
      }
      if (g.playMode === 'spectate' && !isFinished && s.alive && s.kind === 'ai') {
        const takeBtn = document.createElement('button');
        takeBtn.type = 'button';
        takeBtn.className = 'game-seat-takeover-btn';
        takeBtn.textContent = '🙋 接管';
        takeBtn.title = `切为人类，接管 #${s.seatNumber} 席位继续本局`;
        takeBtn.disabled = gr.stepping;
        takeBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          submitGameAction({ type: 'take_over_seat', seatId: s.seatId });
        });
        badges.appendChild(takeBtn);
      }
      if (badges.childNodes.length > 0) card.appendChild(badges);
      grid.appendChild(card);
    }
    shell.appendChild(grid);

    if (g.playMode === 'spectate' && !isFinished) {
      const guessBar = document.createElement('div');
      guessBar.className = 'game-guess-bar';
      const guessedSeat = g.spectatorGuess ? seatById.get(g.spectatorGuess.targetSeatId) : null;
      const guessedLabel = guessedSeat
        ? formatGameSeatPrimaryName(guessedSeat, { includeSeatNumber: true })
        : (g.spectatorGuess ? (g.spectatorGuess.targetSeatLabel || g.spectatorGuess.targetSeatId) : '');
      const lbl = document.createElement('span');
      lbl.textContent = g.spectatorGuess
        ? `我的竞猜（仅自己可见，AI 不可见）：已押 ${guessedLabel}`
        : '我来猜：在翻牌前点一个你怀疑是卧底的席位（AI 不可见）';
      const chips = document.createElement('div');
      chips.className = 'game-guess-chips';
      for (const s of g.seats) {
        if (!s.alive) continue;
        const c = document.createElement('button');
        c.type = 'button';
        c.className = `game-chip-btn${g.spectatorGuess && g.spectatorGuess.targetSeatId === s.seatId ? ' active' : ''}`;
        c.textContent = formatGameSeatPrimaryName(s, { includeSeatNumber: true });
        const tip = formatGameSeatTooltip(s);
        if (tip) c.title = tip;
        c.addEventListener('click', () => submitGameAction({ type: 'guess', targetSeatId: s.seatId }));
        chips.appendChild(c);
      }
      guessBar.appendChild(lbl);
      guessBar.appendChild(chips);
      shell.appendChild(guessBar);
    }

    if (!isFinished) {
      if ((g.phase === 'speaking' || g.phase === 'pk_speaking') && g.isHumanTurn) {
        const isPkSpeak = g.phase === 'pk_speaking';
        const footer = document.createElement('div');
        footer.className = 'game-action-footer';
        const tip = document.createElement('div');
        tip.className = 'game-setup-label';
        tip.textContent = isPkSpeak
          ? '⚡ 平票 PK 辩解：请用全新的差异化线索拉票自证（严禁复读之前发言或泄词）'
          : '轮到你发言：用 1~2 句话从全新角度描述你的词语（不要复读已有发言，也不要说出原词）';
        const input = document.createElement('textarea');
        input.className = 'game-speech-input';
        input.rows = 2;
        input.maxLength = 120;
        input.placeholder = isPkSpeak ? '给出一个全新维度的线索或反驳另一位候选人…' : '例如：夏天很常见，甜甜的…';
        const row = document.createElement('div');
        row.className = 'game-action-row';
        const sendBtn = document.createElement('button');
        sendBtn.type = 'button';
        sendBtn.className = 'btn-primary';
        sendBtn.textContent = gr.stepping ? '提交中…' : (isPkSpeak ? '提交 PK 辩解' : '提交发言');
        sendBtn.disabled = gr.stepping;
        sendBtn.addEventListener('click', () => {
          const txt = input.value.trim();
          if (!txt) return;
          submitGameAction({ type: 'speak', text: txt });
        });
        row.appendChild(sendBtn);
        footer.appendChild(tip);
        footer.appendChild(input);
        footer.appendChild(row);
        shell.appendChild(footer);
      } else if (isHumanVoting) {
        const isPkVote = g.phase === 'pk_voting';
        const footer = document.createElement('div');
        footer.className = 'game-action-footer';
        const tip = document.createElement('div');
        tip.className = 'game-setup-label';
        const validSelected = gr.selectedVoteTargetId && validVoteTargetSet.has(gr.selectedVoteTargetId)
          ? gr.selectedVoteTargetId
          : '';
        if (gr.selectedVoteTargetId && !validSelected) {
          gr.selectedVoteTargetId = '';
        }
        const selectedSeat = validSelected ? seatById.get(validSelected) : null;
        const selectedName = selectedSeat
          ? formatGameSeatPrimaryName(selectedSeat, { includeSeatNumber: true })
          : validSelected;
        tip.textContent = validSelected
          ? `已选择投给 ${selectedName}，点击下方确认${isPkVote ? ' PK ' : ''}投票`
          : (isPkVote
            ? '⚡ 平票 PK 重投：请从下方或上方标注「⚡ PK 候选」的平票玩家中选 1 位投出'
            : '轮到你投票：请点击上方任意存活玩家卡片选择你怀疑的卧底');
        const row = document.createElement('div');
        row.className = 'game-action-row';
        if (isPkVote && Array.isArray(g.validVoteTargets) && g.validVoteTargets.length > 0) {
          const pkChips = document.createElement('div');
          pkChips.className = 'game-guess-chips';
          for (const t of g.validVoteTargets) {
            const tSeat = seatById.get(t.seatId);
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = `game-chip-btn${gr.selectedVoteTargetId === t.seatId ? ' active' : ''}`;
            btn.textContent = tSeat ? formatGameSeatPrimaryName(tSeat, { includeSeatNumber: true }) : t.label;
            btn.addEventListener('click', () => {
              gr.selectedVoteTargetId = t.seatId;
              renderGameRoom();
            });
            pkChips.appendChild(btn);
          }
          footer.appendChild(tip);
          footer.appendChild(pkChips);
        } else {
          footer.appendChild(tip);
        }
        const voteBtn = document.createElement('button');
        voteBtn.type = 'button';
        voteBtn.className = 'btn-primary';
        voteBtn.textContent = gr.stepping ? '投票中…' : (isPkVote ? '确认 PK 投票' : '确认投票');
        voteBtn.disabled = gr.stepping || !gr.selectedVoteTargetId;
        voteBtn.addEventListener('click', () => {
          submitGameAction({ type: 'vote', targetSeatId: gr.selectedVoteTargetId });
        });
        row.appendChild(voteBtn);
        footer.appendChild(row);
        shell.appendChild(footer);
      } else if (g.phase === 'reveal_vote') {
        const lastRound = g.roundResults && g.roundResults[g.roundResults.length - 1];
        const footer = document.createElement('div');
        footer.className = 'game-action-footer';
        const tip = document.createElement('div');
        tip.className = 'game-setup-label';
        tip.textContent = lastRound ? lastRound.summary : '本轮投票已结束';
        const row = document.createElement('div');
        row.className = 'game-action-row';
        const nextBtn = document.createElement('button');
        nextBtn.type = 'button';
        nextBtn.className = 'btn-primary';
        nextBtn.textContent = '进入下一轮';
        nextBtn.disabled = gr.stepping;
        nextBtn.addEventListener('click', () => submitGameAction({ type: 'next_round' }));
        row.appendChild(nextBtn);
        footer.appendChild(tip);
        footer.appendChild(row);
        shell.appendChild(footer);
      } else if (g.playMode === 'play') {
        const waitBar = document.createElement('div');
        waitBar.className = 'game-round-banner';
        waitBar.textContent = gr.stepping ? '⏳ 正在等待 AI 玩家行动…' : '正在轮转到下一位 AI 玩家…';
        shell.appendChild(waitBar);
      }
    }

    // Speech timeline: collapsible drawer in Voice Mode, always-open full timeline in Text Mode
    const feedCard = document.createElement('div');
    feedCard.className = `game-card${isVoiceMode ? ' game-drawer-card' : ' game-timeline-card'}`;
    const showFeedBody = !isVoiceMode || Boolean(gr.voiceLogExpanded);

    if (isVoiceMode) {
      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = 'game-drawer-toggle';
      toggleBtn.setAttribute('aria-expanded', String(showFeedBody));
      const leftLbl = document.createElement('span');
      leftLbl.className = 'game-card-title';
      leftLbl.textContent = `💬 全部发言记录（${g.speeches.length}）`;
      const rightChev = document.createElement('span');
      rightChev.className = 'game-drawer-chev';
      rightChev.textContent = showFeedBody ? '收起 ▴' : '展开 ▾';
      toggleBtn.appendChild(leftLbl);
      toggleBtn.appendChild(rightChev);
      toggleBtn.addEventListener('click', () => {
        gr.voiceLogExpanded = !gr.voiceLogExpanded;
        renderGameRoom();
      });
      feedCard.appendChild(toggleBtn);
    } else {
      const feedHead = document.createElement('div');
      feedHead.className = 'game-card-head';
      const feedTitle = document.createElement('h3');
      feedTitle.className = 'game-card-title';
      feedTitle.textContent = `桌上发言记录（${g.speeches.length}）`;
      const muteNote = document.createElement('span');
      muteNote.className = 'game-card-sub';
      muteNote.textContent = '文字模式默认静音 · 点右侧 🔊 可单条点听';
      feedHead.appendChild(feedTitle);
      feedHead.appendChild(muteNote);
      feedCard.appendChild(feedHead);
    }

    if (showFeedBody) {
      const feed = document.createElement('div');
      feed.className = 'game-feed';
      if (g.speeches.length === 0) {
        const p = document.createElement('p');
        p.className = 'game-card-sub';
        p.textContent = g.playMode === 'spectate'
          ? '点击上方「▶ 自动播放」或「⏭ 单步推进」开始观看 AI 竞赛。'
          : '对局刚开始，等待首位玩家发言…';
        feed.appendChild(p);
      } else {
        for (const sp of g.speeches) {
          const spSeat = seatById.get(sp.seatId) || null;
          const spPersonaKey = spSeat
            ? resolveGamePersonaKey(spSeat)
            : resolveGamePersonaKey({ seatNumber: sp.seatNumber });
          const isThisPlaying = Boolean(gr.ttsPlaying && gr.ttsSpeakingKey === `sp:${sp.id}`);

          const item = document.createElement('div');
          item.className = `game-speech-item persona-${spPersonaKey}${isThisPlaying ? ' is-speaking' : ''}`;
          const sh = document.createElement('div');
          sh.className = 'game-speech-head';

          const authorWrap = document.createElement('span');
          authorWrap.className = 'game-speech-author-wrap';
          const miniAva = document.createElement('span');
          miniAva.className = 'game-avatar-wrap is-mini-avatar';
          miniAva.appendChild(createGamePersonaAvatarSvg(spPersonaKey));
          const author = document.createElement('span');
          author.className = 'game-speech-author';
          author.textContent = spSeat
            ? formatGameSeatPrimaryName(spSeat, { includeSeatNumber: true })
            : (sp.seatLabel || `${sp.seatNumber}号`);
          const spTip = spSeat ? formatGameSeatTooltip(spSeat) : '';
          if (spTip) author.title = spTip;
          authorWrap.appendChild(miniAva);
          authorWrap.appendChild(author);

          const meta = document.createElement('span');
          meta.textContent = `第 ${sp.round} 轮${sp.isPk ? ' · 平票 PK' : ''}${sp.source === 'rule-bot' || sp.source === 'rule_bot' ? ' · 规则替补' : ''}`;
          const replayBtn = document.createElement('button');
          replayBtn.type = 'button';
          replayBtn.className = `game-speech-play-btn${isThisPlaying ? ' is-playing' : ''}`;
          replayBtn.title = '朗读这段发言';
          replayBtn.textContent = isThisPlaying ? '🔊 播报中' : '🔊';
          replayBtn.addEventListener('click', () => replayGameSpeechTts(g.gameId, sp));
          sh.appendChild(authorWrap);
          const metaWrap = document.createElement('span');
          metaWrap.className = 'game-speech-meta-wrap';
          metaWrap.appendChild(meta);
          metaWrap.appendChild(replayBtn);
          sh.appendChild(metaWrap);
          const body = document.createElement('div');
          body.className = 'game-speech-text';
          body.textContent = sp.text;
          item.appendChild(sh);
          item.appendChild(body);
          if (sp.thought) {
            const th = document.createElement('div');
            th.className = 'game-thought';
            th.textContent = `内心独白：${sp.thought}`;
            item.appendChild(th);
          }
          feed.appendChild(item);
        }
      }
      for (const rr of (g.roundResults || [])) {
        const b = document.createElement('div');
        b.className = 'game-round-banner';
        b.textContent = `第 ${rr.round} 轮唱票：${rr.summary}`;
        feed.appendChild(b);
      }
      feedCard.appendChild(feed);
    }
    shell.appendChild(feedCard);

    if (isFinished && Array.isArray(g.replayBySeat)) {
      const repCard = document.createElement('div');
      repCard.className = 'game-card';
      const rh = document.createElement('div');
      rh.className = 'game-card-head';
      const rt = document.createElement('h3');
      rt.className = 'game-card-title';
      rt.textContent = '终局并排复盘（底牌 × 原话）';
      const replayActions = document.createElement('div');
      replayActions.className = 'game-replay-actions';
      const rematchBtn = document.createElement('button');
      rematchBtn.type = 'button';
      rematchBtn.className = 'btn-primary';
      rematchBtn.textContent = '原阵容换词再来一局';
      rematchBtn.addEventListener('click', () => createAndOpenGame({ rematchFromGameId: g.gameId }));
      const customNewBtn = document.createElement('button');
      customNewBtn.type = 'button';
      customNewBtn.className = 'btn-secondary';
      customNewBtn.textContent = '✏️ 自定义词开新局';
      customNewBtn.addEventListener('click', () => {
        gr.setupPlayMode = 'spectate';
        gr.setupWordMode = 'custom';
        gr.setupCivilianWord = '';
        gr.setupUndercoverWord = '';
        gr.error = '';
        gr.failedTurn = null;
        openGameRoomLobby();
      });
      replayActions.appendChild(rematchBtn);
      replayActions.appendChild(customNewBtn);
      rh.appendChild(rt);
      rh.appendChild(replayActions);
      repCard.appendChild(rh);

      if (g.guessResult) {
        const gb = document.createElement('div');
        gb.className = 'game-round-banner';
        gb.textContent = g.guessResult.correct
          ? `🎉 你的观众竞猜猜中了！卧底正是 ${g.guessResult.actualUndercoverLabel || g.guessResult.targetSeatId}`
          : `😄 你的观众竞猜押了 ${g.guessResult.targetSeatLabel || g.guessResult.targetSeatId}，实际卧底是 ${g.guessResult.actualUndercoverLabel || g.guessResult.actualUndercoverSeatId}`;
        repCard.appendChild(gb);
      }

      const rGrid = document.createElement('div');
      rGrid.className = 'game-replay-grid';
      for (const rs of g.replayBySeat) {
        const rpKey = resolveGamePersonaKey(rs);
        const rc = document.createElement('div');
        rc.className = `game-replay-seat persona-${rpKey}`;
        const rTip = formatGameSeatTooltip(rs);
        if (rTip) rc.title = rTip;
        const rHead = document.createElement('div');
        rHead.className = 'game-speech-head';
        const rNameWrap = document.createElement('span');
        rNameWrap.className = 'game-speech-author-wrap';
        const rAva = document.createElement('span');
        rAva.className = 'game-avatar-wrap is-mini-avatar';
        rAva.appendChild(createGamePersonaAvatarSvg(rpKey));
        const rName = document.createElement('span');
        rName.className = 'game-speech-author';
        rName.textContent = formatGameSeatPrimaryName(rs, { includeSeatNumber: true });
        rNameWrap.appendChild(rAva);
        rNameWrap.appendChild(rName);
        const rPill = document.createElement('span');
        rPill.className = `game-pill${rs.role === 'undercover' ? ' is-spy' : ' is-win'}`;
        rPill.textContent = `${rs.role === 'undercover' ? '卧底' : '平民'}「${rs.word}」`;
        rHead.appendChild(rNameWrap);
        rHead.appendChild(rPill);
        rc.appendChild(rHead);
        for (const sp of rs.speeches) {
          const line = document.createElement('div');
          line.className = 'game-card-sub';
          line.textContent = `R${sp.round}：${sp.text}`;
          rc.appendChild(line);
        }
        rGrid.appendChild(rc);
      }
      repCard.appendChild(rGrid);
      shell.appendChild(repCard);
    }
  }

  bindComposerMenu(els.smReasoningBtn, els.smReasoningMenu);
  els.smReasoningMenu.addEventListener('click', (e) => {
    const nextEffort = e.target.closest('[data-effort]')?.dataset.effort;
    if (!Object.hasOwn(SM_REASONING_LABELS, nextEffort)) return;
    const active = getActiveSession();
    const cap = resolveSessionReasoningCapability(active);
    if (!cap.editable) return;
    const onceOnly = els.smReasoningOnceToggle.getAttribute('aria-checked') === 'true';
    closeComposerMenu(els.smReasoningBtn, els.smReasoningMenu, true);
    if (cap.kind === 'super_master') {
      if (onceOnly) {
        smPanelState.turnReasoningOverride = nextEffort;
        renderSuperMasterReasoningPicker();
      } else {
        persistSuperMasterReasoningEffort(nextEffort).catch(() => {});
      }
    } else if (cap.kind === 'direct' && DIRECT_REASONING_EFFORTS.has(nextEffort)) {
      if (onceOnly) {
        directTurnReasoningOverrides.set(active.sessionId, nextEffort);
        renderSuperMasterReasoningPicker();
      } else {
        persistDirectChatReasoningEffort(active.sessionId, nextEffort).catch(() => {});
      }
    }
  });
  els.smReasoningOnceToggle.addEventListener('click', () => {
    const active = getActiveSession();
    const cap = resolveSessionReasoningCapability(active);
    if (!cap.editable) return;
    const checked = els.smReasoningOnceToggle.getAttribute('aria-checked') !== 'true';
    els.smReasoningOnceToggle.setAttribute('aria-checked', String(checked));
    if (!checked) {
      if (cap.kind === 'super_master') smPanelState.turnReasoningOverride = '';
      else if (cap.kind === 'direct') directTurnReasoningOverrides.delete(active.sessionId);
      renderSuperMasterReasoningPicker();
    }
  });

  startFrontendVersionChecks();
  bootstrap().catch((err) => showBootError(err && err.message));
})();

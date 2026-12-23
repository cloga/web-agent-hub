import { createHash } from 'node:crypto';
import { nativeContextReceiptFields } from './transport.mjs';

const VALID_WORKSPACE_MODES = new Set(['local', 'cloud', 'none']);
const MAX_RELAY_SESSIONS = 50;
const MAX_RELAY_MESSAGES_PER_SESSION = 200;
const MAX_RELAY_QUEUE_PER_SESSION = 50;
const RELAY_EDIT_LOCK_TTL_MS = 60_000;
const TRUTHY_ENV_VALUES = new Set(['1', 'true', 'yes', 'on']);
const FALSY_ENV_VALUES = new Set(['0', 'false', 'no', 'off']);

export function parseBooleanEnvFlag(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (value === 1) return true;
    if (value === 0) return false;
    return null;
  }
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return null;
  if (TRUTHY_ENV_VALUES.has(normalized)) return true;
  if (FALSY_ENV_VALUES.has(normalized)) return false;
  return null;
}

export function resolveAdapterRelayOnly({ explicit, configValue, env, specificKey } = {}) {
  const fromExplicit = parseBooleanEnvFlag(explicit);
  if (fromExplicit !== null) return fromExplicit;
  const fromConfig = parseBooleanEnvFlag(configValue);
  if (fromConfig !== null) return fromConfig;
  if (specificKey && env && typeof env === 'object') {
    const fromSpecific = parseBooleanEnvFlag(env[specificKey]);
    if (fromSpecific !== null) return fromSpecific;
  }
  if (env && typeof env === 'object') {
    const fromGlobal = parseBooleanEnvFlag(env.WEB_AGENT_HUB_RELAY_ONLY);
    if (fromGlobal !== null) return fromGlobal;
  }
  return false;
}

export function normalizeWorkspaceMode(raw) {
  const value = String(raw || '').trim().toLowerCase();
  return VALID_WORKSPACE_MODES.has(value) ? value : 'local';
}

export function sanitizeRelayAdapterLabel(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 48);
}

export function sanitizeRelayHttpUrl(raw, maxLen = 2048) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > maxLen) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.href.length <= maxLen ? parsed.href : '';
  } catch {
    return '';
  }
}

export function sanitizeBridgeCitations(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (out.length >= 50) break;
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const title = typeof item.title === 'string' ? item.title.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 200) : '';
    const url = sanitizeRelayHttpUrl(item.url);
    if (!title && !url) continue;
    const source = typeof item.source === 'string' ? item.source.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 80) : '';
    const snippet = typeof item.snippet === 'string' ? item.snippet.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' ').trim().slice(0, 400) : '';
    const label = typeof item.label === 'string' ? item.label.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 80) : '';
    out.push({
      ...(title ? { title } : {}),
      ...(url ? { url } : {}),
      ...(source ? { source } : {}),
      ...(snippet ? { snippet } : {}),
      ...(label ? { label } : {}),
    });
  }
  return out;
}

export function sanitizeBridgeExternalArtifacts(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (out.length >= 20) break;
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const title = typeof item.title === 'string' ? item.title.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 200) : '';
    const url = sanitizeRelayHttpUrl(item.url);
    if (!title || !url) continue;
    const kind = typeof item.kind === 'string' ? item.kind.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 40) : '';
    const subtitle = typeof item.subtitle === 'string' ? item.subtitle.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 160) : '';
    const badge = typeof item.badge === 'string' ? item.badge.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 40) : '';
    out.push({
      title,
      url,
      ...(kind ? { kind } : {}),
      ...(subtitle ? { subtitle } : {}),
      ...(badge ? { badge } : {}),
    });
  }
  return out;
}

export function extractBridgeTurnOptions(payload) {
  if (!payload || typeof payload !== 'object') return {};
  const out = {};
  if (typeof payload.subMode === 'string') {
    const subMode = payload.subMode.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 64);
    if (subMode) out.subMode = subMode;
  }
  if (typeof payload.namedAgentId === 'string') {
    const namedAgentId = payload.namedAgentId.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 128);
    if (namedAgentId) out.namedAgentId = namedAgentId;
  }
  if (typeof payload.timeZone === 'string') {
    const timeZone = payload.timeZone.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 64);
    if (timeZone) out.timeZone = timeZone;
  }
  if (Array.isArray(payload.contextFileUrls)) {
    const urls = [];
    const seen = new Set();
    for (const rawUrl of payload.contextFileUrls) {
      if (urls.length >= 10) break;
      const safe = sanitizeRelayHttpUrl(rawUrl);
      if (safe && !seen.has(safe)) {
        seen.add(safe);
        urls.push(safe);
      }
    }
    if (urls.length > 0) out.contextFileUrls = urls;
  }
  return out;
}

function lruSet(map, key, value, maxEntries) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > maxEntries) {
    const oldestKey = map.keys().next().value;
    map.delete(oldestKey);
  }
}

export const relayMethods = {
  _initCloudAndRelayOptions({ workspaceMode, relayOnly = false, adapterLabel = '', capabilities = null, fetchFile = null } = {}) {
    this._explicitWorkspaceMode = workspaceMode !== undefined && workspaceMode !== null && String(workspaceMode).trim() !== '';
    this.workspaceMode = normalizeWorkspaceMode(workspaceMode);
    this.relayOnly = relayOnly === true;
    this.adapterLabel = sanitizeRelayAdapterLabel(adapterLabel);
    this.capabilities = capabilities && typeof capabilities === 'object' && !Array.isArray(capabilities)
      ? { ...capabilities }
      : null;
    this.fetchFile = typeof fetchFile === 'function' ? fetchFile : null;
    this._relaySessions = new Map();
    this._relaySessionIds = new Map();
    this._relayHistory = new Map();
    this._relayQueues = new Map();
    this._relayQueueClientIds = new Map();
  },

  _markRelaySession(sessionId) {
    const sid = String(sessionId || '').trim();
    if (!sid || !this._relaySessions) return;
    lruSet(this._relaySessions, sid, true, MAX_RELAY_SESSIONS);
  },

  _isRelaySession(sessionId, payload) {
    if (this.relayOnly || (payload && payload.relayOnly === true)) return true;
    const sid = String(sessionId || '').trim();
    if (!sid) return false;
    return Boolean(this._relaySessions?.has(sid) || this._relayHistory?.has(sid));
  },

  _buildHeartbeatFields(baseCapabilities = {}) {
    return {
      ...(this.adapterLabel ? { adapterLabel: this.adapterLabel } : {}),
      capabilities: this._buildHeartbeatCapabilities(baseCapabilities),
    };
  },

  _buildHeartbeatCapabilities(baseCapabilities = {}) {
    const merged = {
      ...baseCapabilities,
      ...(this.capabilities || {}),
    };
    if ((this.workspaceMode !== 'local' || this._explicitWorkspaceMode)
      && !Object.hasOwn(this.capabilities || {}, 'workspaceMode')) {
      merged.workspaceMode = this.workspaceMode;
    }
    if (this.relayOnly) {
      merged.relayOnly = true;
    }
    return merged;
  },

  _isRelayOnlyTurn(payload, sessionId = '') {
    const isRelay = this._isRelaySession(sessionId, payload);
    if (isRelay && sessionId) this._markRelaySession(sessionId);
    return isRelay;
  },

  _extractTurnOptions(payload) {
    return extractBridgeTurnOptions(payload);
  },

  _getRelayExternalSessionId(sessionId, payload) {
    const fromPayload = String(payload?.externalSessionId || payload?.dshSessionId || '').trim();
    if (fromPayload) return fromPayload;
    if (sessionId && this._relaySessionIds?.has(sessionId)) {
      return this._relaySessionIds.get(sessionId) || '';
    }
    return '';
  },

  _setRelayExternalSessionId(sessionId, externalSessionId) {
    const sid = String(sessionId || '').trim();
    const ext = String(externalSessionId || '').trim().slice(0, 200);
    if (!sid || !ext || !this._relaySessionIds) return;
    lruSet(this._relaySessionIds, sid, ext, MAX_RELAY_SESSIONS);
  },

  _recordRelayMessage(sessionId, entry) {
    const sid = String(sessionId || '').trim();
    if (!sid || !this._relayHistory) return;
    this._markRelaySession(sid);
    const existing = this._relayHistory.get(sid) || [];
    const next = [...existing, { ...entry, relayOnly: true }];
    const bounded = next.length > MAX_RELAY_MESSAGES_PER_SESSION
      ? next.slice(-MAX_RELAY_MESSAGES_PER_SESSION)
      : next;
    lruSet(this._relayHistory, sid, bounded, MAX_RELAY_SESSIONS);
  },

  _recordRelayUserPrompt(sessionId, turnId, payload) {
    if (!this._isRelayOnlyTurn(payload, sessionId)) return;
    const existing = this._relayHistory?.get(sessionId);
    if (turnId && Array.isArray(existing) && existing.some((m) => m && m.role === 'user' && m.turnId === turnId)) {
      return;
    }
    const prompt = String(payload?.prompt || '');
    const model = String(payload?.model || '').trim().slice(0, 80);
    this._recordRelayMessage(sessionId, {
      messageId: `m_${turnId}`,
      turnId,
      role: 'user',
      content: prompt,
      createdAt: new Date().toISOString(),
      ...(model ? { model } : {}),
    });
  },

  _relayQueuedTurnCount() {
    if (!this._relayQueues) return 0;
    let total = 0;
    for (const entry of this._relayQueues.values()) {
      total += Array.isArray(entry?.items) ? entry.items.length : 0;
    }
    return total;
  },

  _getRelayQueueState(sessionId, { create = false } = {}) {
    const sid = String(sessionId || '').trim();
    if (!sid || !this._relayQueues) return null;
    let state = this._relayQueues.get(sid) || null;
    if (!state && create) {
      state = { version: 0, items: [], editLock: null };
      lruSet(this._relayQueues, sid, state, MAX_RELAY_SESSIONS);
    }
    if (state && state.editLock) {
      const expiresAt = Date.parse(state.editLock.expiresAt || '');
      if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
        state.editLock = null;
      }
    }
    return state;
  },

  _buildRelayQueueSnapshot(sessionId) {
    const sid = String(sessionId || '').trim();
    const state = this._getRelayQueueState(sid, { create: false });
    const items = Array.isArray(state?.items) ? state.items : [];
    return {
      sessionId: sid,
      queuedTurns: items.map((item) => ({
        id: item.id,
        sessionId: sid,
        prompt: item.prompt,
        createdAt: item.createdAt,
        ...(item.model ? { model: item.model } : {}),
        ...(item.subMode ? { subMode: item.subMode } : {}),
        ...(item.executionMode ? { executionMode: item.executionMode } : {}),
        ...(item.replyTo ? { replyTo: item.replyTo } : {}),
        ...(item.clientItemId ? { clientItemId: item.clientItemId } : {}),
      })),
      queueVersion: state ? state.version : 0,
      queueEditLock: state?.editLock ? { ...state.editLock } : null,
      queuePaused: null,
      relayOnly: true,
    };
  },

  _publishRelayQueueSnapshot(sessionId, { bumpVersion = true } = {}) {
    const sid = String(sessionId || '').trim();
    if (!sid) return null;
    const state = this._getRelayQueueState(sid, { create: true });
    if (bumpVersion) state.version = Number(state.version || 0) + 1;
    lruSet(this._relayQueues, sid, state, MAX_RELAY_SESSIONS);
    const snapshot = this._buildRelayQueueSnapshot(sid);
    this.publishToSession(sid, 'session.queue.updated', '', snapshot);
    return snapshot;
  },

  _buildRelayTurnEnvelopeFromQueueItem(sessionId, item, { deliveryMode = 'normal' } = {}) {
    const turnId = item.turnId || `t_${item.id}`;
    const externalSessionId = this._getRelayExternalSessionId(sessionId, item) || item.externalSessionId || '';
    return {
      v: '1.0',
      type: 'turn.start',
      ts: new Date().toISOString(),
      sessionId,
      turnId,
      hostId: this.hostId,
      ...(item.sessionGroup ? { sessionGroup: item.sessionGroup } : {}),
      payload: {
        prompt: item.prompt,
        ...(item.model ? { model: item.model } : {}),
        ...(item.subMode ? { subMode: item.subMode } : {}),
        ...(item.namedAgentId ? { namedAgentId: item.namedAgentId } : {}),
        ...(item.timeZone ? { timeZone: item.timeZone } : {}),
        ...(Array.isArray(item.contextFileUrls) && item.contextFileUrls.length > 0 ? { contextFileUrls: item.contextFileUrls } : {}),
        ...(item.reasoningEffort ? { reasoningEffort: item.reasoningEffort } : {}),
        ...(externalSessionId ? { externalSessionId, dshSessionId: externalSessionId } : {}),
        ...(item.replyTo ? { replyTo: item.replyTo } : {}),
        workspacePath: item.workspacePath || '',
        executionMode: item.executionMode || 'autopilot',
        deliveryMode,
        autoApprove: item.autoApprove === true,
        reportFailureToHub: false,
        ...(item.member ? { member: item.member } : {}),
        ...(item.sessionGroup ? { sessionGroup: item.sessionGroup } : {}),
        relayOnly: true,
      },
    };
  },

  _drainRelayQueue(sessionId) {
    const sid = String(sessionId || '').trim();
    if (!sid || this.stopped || this.shuttingDown || this.draining) return false;
    const state = this._getRelayQueueState(sid, { create: false });
    if (!state || state.items.length === 0) return false;
    if (this.activeSessionTurns?.has(sid) || this._reapingSessionLocks?.has(sid)) return false;
    if (this.sessionQueues?.has(sid) && (this.sessionQueues.get(sid)?.length || 0) > 0) return false;
    const head = state.items[0];
    if (!head) return false;
    // Pause auto-drain while the head item is actively locked for editing.
    if (state.editLock && state.editLock.itemId === head.id) return false;
    const turnEnv = this._buildRelayTurnEnvelopeFromQueueItem(sid, head, { deliveryMode: 'normal' });
    if (typeof this._canAdmitTurn === 'function' && !this._canAdmitTurn(turnEnv)) return false;
    state.items.shift();
    if (state.editLock && state.editLock.itemId === head.id) state.editLock = null;
    this._publishRelayQueueSnapshot(sid, { bumpVersion: true });
    const userMsg = {
      messageId: `m_${turnEnv.turnId}`,
      turnId: turnEnv.turnId,
      role: 'user',
      content: head.prompt,
      createdAt: new Date().toISOString(),
      ...(head.model ? { model: head.model } : {}),
      ...(head.replyTo ? { replyTo: head.replyTo } : {}),
      relayOnly: true,
    };
    this._recordRelayUserPrompt(sid, turnEnv.turnId, turnEnv.payload);
    this.publishToSession(sid, 'session.message', turnEnv.turnId, {
      message: userMsg,
      relayOnly: true,
    });
    this._runTurn(turnEnv).catch((err) => {
      this.logger?.error?.('[web-agent-hub] relay queued turn error:', err);
    });
    return true;
  },

  _drainAllRelayQueues() {
    if (!this._relayQueues || this.stopped || this.shuttingDown || this.draining) return;
    for (const sid of [...this._relayQueues.keys()]) {
      this._drainRelayQueue(sid);
    }
  },

  async _handleRelayQueueCommand(env, { fromHub = false } = {}) {
    if (env.type === 'session.queue.command') {
      if (!fromHub || env.hostId !== this.hostId) return;
    } else {
      return;
    }
    const sid = String(env.sessionId || '').trim();
    const p = env.payload && typeof env.payload === 'object' ? env.payload : {};
    if (!sid || !this._isRelayOnlyTurn(p, sid)) return;
    this._markRelaySession(sid);
    const op = String(p.operation || '').trim().toUpperCase();

    if (op === 'GET') {
      const state = this._getRelayQueueState(sid, { create: true });
      this.publishToSession(sid, 'session.queue.updated', '', this._buildRelayQueueSnapshot(sid));
      if (state.items.length > 0) this._drainRelayQueue(sid);
      return;
    }

    const state = this._getRelayQueueState(sid, { create: true });

    if (op === 'POST') {
      const prompt = String(p.prompt || '').trim();
      if (!prompt) return;
      const clientItemId = typeof p.clientItemId === 'string' ? p.clientItemId.trim().slice(0, 128) : '';
      let clientMap = this._relayQueueClientIds.get(sid);
      if (!clientMap) {
        clientMap = new Map();
        lruSet(this._relayQueueClientIds, sid, clientMap, MAX_RELAY_SESSIONS);
      }
      if (clientItemId && clientMap.has(clientItemId)) {
        this._publishRelayQueueSnapshot(sid, { bumpVersion: false });
        return;
      }
      if (state.items.length >= MAX_RELAY_QUEUE_PER_SESSION) {
        this._publishRelayQueueSnapshot(sid, { bumpVersion: false });
        return;
      }
      const itemId = String(p.itemId || `q_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`).trim().slice(0, 80);
      const turnId = String(p.turnId || env.turnId || `t_${itemId}`).trim().slice(0, 96);
      const item = {
        id: itemId,
        turnId,
        clientItemId,
        prompt,
        createdAt: new Date().toISOString(),
        model: typeof p.model === 'string' ? p.model.trim().slice(0, 120) : '',
        subMode: typeof p.subMode === 'string' ? p.subMode.trim().slice(0, 64) : '',
        namedAgentId: typeof p.namedAgentId === 'string' ? p.namedAgentId.trim().slice(0, 128) : '',
        timeZone: typeof p.timeZone === 'string' ? p.timeZone.trim().slice(0, 64) : '',
        contextFileUrls: Array.isArray(p.contextFileUrls) ? p.contextFileUrls.slice(0, 10) : [],
        reasoningEffort: typeof p.reasoningEffort === 'string' ? p.reasoningEffort.trim().slice(0, 32) : '',
        externalSessionId: typeof p.externalSessionId === 'string' ? p.externalSessionId.trim().slice(0, 128) : '',
        replyTo: p.replyTo && typeof p.replyTo === 'object' ? p.replyTo : null,
        workspacePath: typeof p.workspacePath === 'string' ? p.workspacePath : '',
        executionMode: typeof p.executionMode === 'string' ? p.executionMode : 'autopilot',
        autoApprove: p.autoApprove === true,
        member: p.member && typeof p.member === 'object' ? p.member : null,
        sessionGroup: typeof p.sessionGroup === 'string' ? p.sessionGroup : '',
      };
      state.items.push(item);
      if (clientItemId) {
        clientMap.set(clientItemId, itemId);
        while (clientMap.size > 100) {
          const oldest = clientMap.keys().next().value;
          if (oldest === undefined) break;
          clientMap.delete(oldest);
        }
      }
      this._publishRelayQueueSnapshot(sid, { bumpVersion: true });
      this._notifyActiveSessions?.();
      this._drainRelayQueue(sid);
      return;
    }

    if (op === 'PATCH') {
      const itemId = String(p.itemId || '').trim();
      const lockToken = typeof p.lockToken === 'string' ? p.lockToken.trim().slice(0, 128) : '';
      let changed = false;

      if (p.editLock === 'acquire' || p.editLock === 'refresh') {
        if (itemId && lockToken && state.items.some((it) => it.id === itemId)) {
          if (!state.editLock || state.editLock.lockToken === lockToken) {
            state.editLock = {
              itemId,
              lockToken,
              expiresAt: new Date(Date.now() + RELAY_EDIT_LOCK_TTL_MS).toISOString(),
            };
            changed = true;
          }
        }
      }

      if (itemId && typeof p.prompt === 'string') {
        const idx = state.items.findIndex((it) => it.id === itemId);
        const trimmed = p.prompt.trim();
        if (idx >= 0 && trimmed && (!state.editLock || !lockToken || state.editLock.lockToken === lockToken)) {
          state.items[idx] = { ...state.items[idx], prompt: trimmed };
          changed = true;
        }
      }

      if (itemId && Number.isInteger(p.targetIndex)) {
        const idx = state.items.findIndex((it) => it.id === itemId);
        if (idx >= 0 && p.targetIndex >= 0 && p.targetIndex < state.items.length && idx !== p.targetIndex) {
          const [moved] = state.items.splice(idx, 1);
          state.items.splice(p.targetIndex, 0, moved);
          changed = true;
        }
      } else if (Array.isArray(p.order) && p.order.length > 0) {
        const byId = new Map(state.items.map((it) => [it.id, it]));
        const nextItems = [];
        for (const id of p.order) {
          const found = byId.get(id);
          if (found) {
            nextItems.push(found);
            byId.delete(id);
          }
        }
        for (const rest of byId.values()) nextItems.push(rest);
        state.items = nextItems;
        changed = true;
      }

      if (p.editLock === 'release') {
        if (state.editLock && (!lockToken || state.editLock.lockToken === lockToken)) {
          state.editLock = null;
          changed = true;
        }
      }

      if (changed) {
        this._publishRelayQueueSnapshot(sid, { bumpVersion: true });
      }
      this._drainRelayQueue(sid);
      return;
    }

    if (op === 'DELETE') {
      const itemId = String(p.itemId || '').trim();
      if (itemId) {
        const before = state.items.length;
        state.items = state.items.filter((it) => it.id !== itemId);
        if (state.editLock && state.editLock.itemId === itemId) state.editLock = null;
        if (state.items.length !== before) {
          this._publishRelayQueueSnapshot(sid, { bumpVersion: true });
          this._notifyActiveSessions?.();
        }
      } else if (state.items.length > 0 || state.editLock) {
        state.items = [];
        state.editLock = null;
        this._publishRelayQueueSnapshot(sid, { bumpVersion: true });
        this._notifyActiveSessions?.();
      }
      return;
    }

    if (op === 'STEER') {
      const itemId = String(p.itemId || '').trim();
      if (!itemId) return;
      const idx = state.items.findIndex((it) => it.id === itemId);
      if (idx < 0) return;
      const [item] = state.items.splice(idx, 1);
      if (state.editLock && state.editLock.itemId === itemId) state.editLock = null;
      this._publishRelayQueueSnapshot(sid, { bumpVersion: true });
      this._notifyActiveSessions?.();
      const turnEnv = this._buildRelayTurnEnvelopeFromQueueItem(sid, item, { deliveryMode: 'steer' });
      const userMsg = {
        messageId: `m_${turnEnv.turnId}`,
        turnId: turnEnv.turnId,
        role: 'user',
        content: item.prompt,
        createdAt: new Date().toISOString(),
        ...(item.model ? { model: item.model } : {}),
        ...(item.replyTo ? { replyTo: item.replyTo } : {}),
        relayOnly: true,
      };
      this._recordRelayUserPrompt(sid, turnEnv.turnId, turnEnv.payload);
      this.publishToSession(sid, 'session.message', turnEnv.turnId, {
        message: userMsg,
        relayOnly: true,
      });
      await this.handleEnvelope(turnEnv, { fromHub: true });
    }
  },

  _mergeRelayAndNativeHistory(nativeHistory, relayMessages) {
    const native = Array.isArray(nativeHistory) ? nativeHistory : [];
    const relay = Array.isArray(relayMessages) ? relayMessages : [];
    if (native.length === 0) return relay.slice(-MAX_RELAY_MESSAGES_PER_SESSION);
    if (relay.length === 0) {
      return native.slice(-MAX_RELAY_MESSAGES_PER_SESSION).map((entry) => ({ ...entry, relayOnly: true }));
    }

    const normContent = (text) => String(text || '').replace(/\r\n?/g, '\n').trim();
    const usedRelay = new Set();
    const merged = new Array(native.length);

    // Match right-to-left so post-restart relay entries pair with the newest matching native entries
    // (e.g. repeated short prompts like "继续").
    for (let i = native.length - 1; i >= 0; i -= 1) {
      const nat = native[i];
      if (!nat || typeof nat !== 'object') continue;
      const natRole = nat.role || 'assistant';
      const natNorm = normContent(nat.content);
      let matchIdx = -1;
      for (let j = relay.length - 1; j >= 0; j -= 1) {
        if (usedRelay.has(j)) continue;
        const rel = relay[j];
        if (!rel || typeof rel !== 'object') continue;
        const sameId = Boolean(nat.messageId && rel.messageId && nat.messageId === rel.messageId);
        const sameTurn = Boolean(nat.turnId && rel.turnId && nat.turnId === rel.turnId && natRole === (rel.role || 'assistant'));
        const sameText = natRole === (rel.role || 'assistant') && natNorm && natNorm === normContent(rel.content);
        if (sameId || sameTurn || sameText) {
          matchIdx = j;
          break;
        }
      }
      if (matchIdx >= 0) {
        usedRelay.add(matchIdx);
        const rel = relay[matchIdx];
        const enriched = { ...nat, relayOnly: true };
        for (const key of [
          'turnId', 'durationMs', 'toolEvents', 'citations', 'externalArtifacts',
          'effectiveModel', 'requestedModel', 'modelConfirmed', 'model',
          'externalSessionId', 'attachments', 'replyTo',
        ]) {
          const val = rel[key];
          if (val !== undefined && val !== null && val !== '' && (!Array.isArray(val) || val.length > 0)) {
            enriched[key] = val;
          }
        }
        if (nat.contentTruncated && typeof rel.content === 'string' && rel.content.length > String(nat.content || '').length) {
          enriched.content = rel.content;
          delete enriched.contentTruncated;
        }
        merged[i] = enriched;
      } else {
        merged[i] = { ...nat, relayOnly: true };
      }
    }

    const result = merged.filter(Boolean);
    for (let j = 0; j < relay.length; j += 1) {
      if (!usedRelay.has(j) && relay[j]) {
        result.push({ ...relay[j], relayOnly: true });
      }
    }
    return result.slice(-MAX_RELAY_MESSAGES_PER_SESSION);
  },

  async _syncRelaySession(sessionId, payload) {
    if (!sessionId) return false;
    const isRelay = this._isRelaySession(sessionId, payload);
    if (!isRelay) return false;
    this._markRelaySession(sessionId);
    const relayMessages = this._relayHistory?.get(sessionId) || [];
    let messages = relayMessages;
    const dshSessionId = this._relaySessionIds?.get(sessionId) || String(payload?.dshSessionId || '');
    if (this.workspaceMode === 'local' && typeof this.readSessionHistory === 'function') {
      const nativeHistory = await Promise.resolve(this.readSessionHistory(dshSessionId, String(sessionId))).catch(() => null);
      if (Array.isArray(nativeHistory) && nativeHistory.length > 0) {
        messages = this._mergeRelayAndNativeHistory(nativeHistory, relayMessages);
      }
    }
    const historyRevision = createHash('sha256')
      .update(JSON.stringify([dshSessionId, messages, true]))
      .digest('hex');
    if (historyRevision !== payload?.knownHistoryRevision) {
      this.publishToSession(sessionId, 'session.history', '', {
        dshSessionId,
        messages,
        historyRevision,
        relayOnly: true,
      });
    }
    const relayQueueState = this._getRelayQueueState(sessionId, { create: false });
    if (relayQueueState && (relayQueueState.items.length > 0 || relayQueueState.version > 0)) {
      this.publishToSession(sessionId, 'session.queue.updated', '', this._buildRelayQueueSnapshot(sessionId));
    }
    return true;
  },

  _publishRelayAssistantSummary(sessionId, turnId, summary) {
    const messageId = `m_${turnId}_a`;
    this._recordRelayMessage(sessionId, {
      messageId,
      turnId,
      role: 'assistant',
      content: summary,
      createdAt: new Date().toISOString(),
    });
    this.publishToSession(sessionId, 'turn.done', turnId, {
      text: summary,
      messageId,
      length: summary.length,
      relayOnly: true,
    });
  },

  async _completeTurnOutput({
    sessionId,
    turnId,
    payload,
    result,
    completionText,
    outputAttachments,
    durationMs,
    toolTrace,
    turnTelemetry,
    steeredTurnIds,
    participantId,
    effectiveExternalSessionId,
    confirmedModel,
    requestedModel,
    modelConfirmed,
    directToolOnly,
    activeState,
    deliveryBinding,
    deliveryEvidence,
    deliveryFields,
    waiting,
    waitPersistOptions,
    recordedTriageDecision,
    confirmedReadMessageIds,
    nativeContextEligible,
    directChat,
    watchBatchReport,
    isSuperMasterMainTurn,
    mainWorkOrderReceiptFields,
    turnTrace,
  }) {
    const citations = sanitizeBridgeCitations(result?.citations);
    const externalArtifacts = sanitizeBridgeExternalArtifacts(result?.externalArtifacts);
    const enrichmentFields = {
      ...(citations.length > 0 ? { citations } : {}),
      ...(externalArtifacts.length > 0 ? { externalArtifacts } : {}),
    };

    if (this._isRelayOnlyTurn(payload, sessionId)) {
      if (effectiveExternalSessionId) {
        this._setRelayExternalSessionId(sessionId, effectiveExternalSessionId);
      }
      const messageId = `m_${turnId}_a`;
      const toolEvents = activeState?.trace ? activeState.trace.snapshot().tools : [];
      this._recordRelayMessage(sessionId, {
        messageId,
        turnId,
        role: 'assistant',
        content: completionText,
        createdAt: new Date().toISOString(),
        durationMs,
        ...enrichmentFields,
        ...(toolEvents.length > 0 ? { toolEvents } : {}),
        ...(effectiveExternalSessionId ? { externalSessionId: effectiveExternalSessionId } : {}),
        ...(confirmedModel ? { effectiveModel: confirmedModel } : {}),
        ...(requestedModel ? { requestedModel } : {}),
        modelConfirmed,
        ...(confirmedModel || requestedModel ? { model: confirmedModel || requestedModel } : {}),
      });
      const doneTurnTelemetry = { ...turnTelemetry, persistMs: 0 };
      turnTrace.finish({
        status: 'completed',
        durationMs,
        persistMs: 0,
        outputLength: completionText.length,
        effectiveModel: confirmedModel,
        modelConfirmed,
        effortFallback: turnTelemetry.effortFallback,
        agentModeFallback: turnTelemetry.agentModeFallback,
        toolCalls: turnTelemetry.toolCalls,
        toolFailures: turnTelemetry.toolFailures,
      });
      this.publishToSession(sessionId, 'turn.done', turnId, {
        text: completionText,
        messageId,
        length: completionText.length,
        durationMs,
        ...toolTrace,
        turnTelemetry: doneTurnTelemetry,
        ...enrichmentFields,
        ...(steeredTurnIds.length > 0 ? { steeredTurnIds } : {}),
        ...(participantId ? { participantId } : {}),
        ...(effectiveExternalSessionId ? { externalSessionId: effectiveExternalSessionId } : {}),
        ...(confirmedModel ? { effectiveModel: confirmedModel } : {}),
        ...(requestedModel ? { requestedModel } : {}),
        modelConfirmed,
        relayOnly: true,
      });
      return;
    }

    const persistStartedAt = Date.now();
    const persisted = await this._persistMessageWithRetry(sessionId, {
      ...(!waiting ? mainWorkOrderReceiptFields(deliveryBinding, turnId) : {}),
      turnId,
      role: 'assistant',
      ...(!waiting
        ? { status: deliveryFields.deliveryState === 'has_result' ? 'completed' : 'failed' } : {}),
      content: completionText,
      ...(deliveryEvidence && deliveryFields.deliveryState === 'has_result' && !/\[WORK_ORDER_BLOCKED\]/i.test(completionText)
        ? { deliveryEvidence } : {}),
      attachments: outputAttachments,
      ...enrichmentFields,
      durationMs,
      ...(recordedTriageDecision ? { triageDecision: recordedTriageDecision } : {}),
      ...(toolTrace.traceIncomplete ? {} : { toolCallCount: toolTrace.totalCount }),
      // Snapshot rows contain only bounded display metadata, never tool inputs or outputs.
      ...(directToolOnly ? { toolEvents: activeState.trace.snapshot().tools } : {}),
      turnTelemetry,
      ...(confirmedReadMessageIds.length > 0 ? { readMessageIds: confirmedReadMessageIds } : {}),
      ...(steeredTurnIds.length > 0 ? { steeredTurnIds } : {}),
      ...(participantId ? { participantId } : {}),
      ...(effectiveExternalSessionId ? { externalSessionId: effectiveExternalSessionId } : {}),
      ...nativeContextReceiptFields(nativeContextEligible, result),
      ...(confirmedModel ? { effectiveModel: confirmedModel } : {}),
      ...(requestedModel ? { requestedModel } : {}),
      modelConfirmed,
      ...deliveryFields,
    }, waiting ? waitPersistOptions : { maxAttempts: 5, baseDelayMs: 1000 });
    const persistMs = Math.max(0, Date.now() - persistStartedAt);
    const doneTurnTelemetry = { ...turnTelemetry, persistMs };
    turnTrace.finish({
      status: waiting ? 'in_flight' : 'completed',
      durationMs,
      persistMs,
      outputLength: completionText.length,
      effectiveModel: confirmedModel,
      modelConfirmed,
      effortFallback: turnTelemetry.effortFallback,
      agentModeFallback: turnTelemetry.agentModeFallback,
      toolCalls: turnTelemetry.toolCalls,
      toolFailures: turnTelemetry.toolFailures,
    });

    if (waiting) {
      this.publishToSession(sessionId, 'turn.state', turnId, { active: false, deliveryState: 'in_flight' });
      return;
    }
    this.publishToSession(sessionId, 'turn.done', turnId, {
      length: completionText.length,
      attachments: outputAttachments,
      ...enrichmentFields,
      durationMs,
      ...toolTrace,
      turnTelemetry: doneTurnTelemetry,
      ...(this.adapterType === 'copilot-cli' && (directChat || isSuperMasterMainTurn) && !watchBatchReport && result?.copilotUsage
        ? { copilotUsage: result.copilotUsage } : {}),
      ...(steeredTurnIds.length > 0 ? { steeredTurnIds } : {}),
      ...(participantId ? { participantId } : {}),
      ...(effectiveExternalSessionId ? { externalSessionId: effectiveExternalSessionId } : {}),
      ...(confirmedModel ? { effectiveModel: confirmedModel } : {}),
      ...(requestedModel ? { requestedModel } : {}),
      modelConfirmed,
      ...await this._readPersistedReplyProvenance(persisted, turnId, payload.isRoom),
    });
  },
};

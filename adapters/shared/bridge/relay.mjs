import { createHash } from 'node:crypto';
import {
  buildRelayQueuedUserMessage,
  filterInlineImageAttachments,
  withAttachmentSummary,
} from '../relay-inline-images.mjs';
import { nativeContextReceiptFields } from './transport.mjs';
import {
  buildRelayReasoningMeta,
  mergeRelayAndNativeHistory,
  sanitizeBroadcastTurnTelemetry,
  sanitizeBridgeCitations,
  sanitizeBridgeExternalArtifacts,
  sanitizeRelayAdapterLabel,
  sanitizeRelayHttpUrl,
} from './relayHistory.mjs';
import { emitTurnTelemetryBeacon, extractSessionUsage, telemetryModelId } from './telemetry.mjs';
import { observeTurnInput, preparedFootprint } from '../contextFootprint.mjs';

export {
  buildRelayReasoningMeta, sanitizeBridgeCitations, sanitizeBridgeExternalArtifacts,
  sanitizeRelayAdapterLabel, sanitizeRelayHttpUrl,
};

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
  if (typeof payload.contextTier === 'string') {
    const contextTier = payload.contextTier.trim().toLowerCase();
    if (contextTier === 'default' || contextTier === 'long_context') out.contextTier = contextTier;
  }
  if (payload.disableSkills === true) out.disableSkills = true;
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
    observeTurnInput(this.activeTurns?.get(turnId), payload);
    if (!this._isRelayOnlyTurn(payload, sessionId)) return;
    const existing = this._relayHistory?.get(sessionId);
    if (turnId && Array.isArray(existing) && existing.some((m) => m && m.role === 'user' && m.turnId === turnId)) {
      return;
    }
    const prompt = String(payload?.prompt || '');
    const model = String(payload?.model || '').trim().slice(0, 80);
    this._recordRelayMessage(sessionId, withAttachmentSummary({
      messageId: `m_${turnId}`,
      turnId,
      role: 'user',
      content: prompt,
      createdAt: new Date().toISOString(),
      ...(model ? { model } : {}),
    }, payload?.attachments));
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
      state = { version: 0, items: [], editLock: null, collapsed: false };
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

  _getRelayQueueEpoch() {
    if (!this._relayQueueEpoch) {
      this._relayQueueEpoch = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    }
    return this._relayQueueEpoch;
  },

  _buildRelayQueueSnapshot(sessionId, { resync = false, acknowledgedClientItemId = '', resyncRequestId = '' } = {}) {
    const sid = String(sessionId || '').trim();
    const state = this._getRelayQueueState(sid, { create: false });
    const items = Array.isArray(state?.items) ? state.items : [];
    const ackId = String(acknowledgedClientItemId || '').trim();
    const reqId = String(resyncRequestId || '').trim().slice(0, 128);
    return {
      sessionId: sid,
      queuedTurns: items.map((item) => withAttachmentSummary({
        id: item.id,
        sessionId: sid,
        prompt: item.prompt,
        createdAt: item.createdAt,
        ...(item.model ? { model: item.model } : {}),
        ...(item.subMode ? { subMode: item.subMode } : {}),
        ...(item.executionMode ? { executionMode: item.executionMode } : {}),
        ...(item.replyTo ? { replyTo: item.replyTo } : {}),
        ...(item.clientItemId ? { clientItemId: item.clientItemId } : {}),
      }, item.attachments)),
      queueVersion: state ? state.version : 0,
      queueEpoch: this._getRelayQueueEpoch(),
      ...(resync ? { resync: true } : {}),
      ...(ackId ? { acknowledgedClientItemId: ackId } : {}),
      ...(reqId ? { resyncRequestId: reqId } : {}),
      editLock: state?.editLock ? { ...state.editLock } : null,
      queueEditLock: state?.editLock ? { ...state.editLock } : null,
      queueCollapsed: Boolean(state?.collapsed),
      queuePaused: null,
      relayOnly: true,
    };
  },

  _publishRelayQueueSnapshot(sessionId, { bumpVersion = true, resync = false, acknowledgedClientItemId = '', resyncRequestId = '' } = {}) {
    const sid = String(sessionId || '').trim();
    if (!sid) return null;
    const state = this._getRelayQueueState(sid, { create: true });
    if (bumpVersion) {
      state.version = Math.max(Number(state.version || 0) + 1, Date.now());
    } else if (!state.version) {
      state.version = Date.now();
    }
    lruSet(this._relayQueues, sid, state, MAX_RELAY_SESSIONS);
    const snapshot = this._buildRelayQueueSnapshot(sid, { resync, acknowledgedClientItemId, resyncRequestId });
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
        ...(Array.isArray(item.attachments) && item.attachments.length > 0 ? { attachments: item.attachments } : {}),
        ...(item.model ? { model: item.model } : {}),
        ...(item.useHostDefaultModel === true ? { useHostDefaultModel: true } : {}),
        ...(item.subMode ? { subMode: item.subMode } : {}),
        ...(item.namedAgentId ? { namedAgentId: item.namedAgentId } : {}),
        ...(item.timeZone ? { timeZone: item.timeZone } : {}),
        ...(Array.isArray(item.contextFileUrls) && item.contextFileUrls.length > 0 ? { contextFileUrls: item.contextFileUrls } : {}),
        ...(item.reasoningEffort ? { reasoningEffort: item.reasoningEffort } : {}),
        ...(item.contextTier ? { contextTier: item.contextTier } : {}),
        ...(item.disableSkills === true ? { disableSkills: true } : {}),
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
    this._publishRelayQueueSnapshot(sid, { bumpVersion: true, acknowledgedClientItemId: head.clientItemId || '' });
    const userMsg = buildRelayQueuedUserMessage(turnEnv.turnId, head);
    this._recordRelayUserPrompt(sid, turnEnv.turnId, turnEnv.payload);
    this.publishToSession(sid, 'session.message', turnEnv.turnId, { message: userMsg, relayOnly: true });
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
      const resyncRequestId = typeof p.resyncRequestId === 'string' ? p.resyncRequestId.trim().slice(0, 128) : '';
      this._publishRelayQueueSnapshot(sid, { bumpVersion: false, resync: true, resyncRequestId });
      if (state.items.length > 0) this._drainRelayQueue(sid);
      return;
    }

    const state = this._getRelayQueueState(sid, { create: true });

    if (op === 'POST') {
      const prompt = String(p.prompt || '').trim();
      const inlineAttachments = filterInlineImageAttachments(p.attachments);
      if (!prompt && inlineAttachments.length === 0) return;
      const clientItemId = typeof p.clientItemId === 'string' ? p.clientItemId.trim().slice(0, 128) : '';
      let clientMap = this._relayQueueClientIds.get(sid);
      if (!clientMap) {
        clientMap = new Map();
        lruSet(this._relayQueueClientIds, sid, clientMap, MAX_RELAY_SESSIONS);
      }
      if (clientItemId && clientMap.has(clientItemId)) {
        this._publishRelayQueueSnapshot(sid, { bumpVersion: false, resync: true, acknowledgedClientItemId: clientItemId });
        return;
      }
      if (state.items.length >= MAX_RELAY_QUEUE_PER_SESSION) {
        this._publishRelayQueueSnapshot(sid, { bumpVersion: false, resync: true, acknowledgedClientItemId: clientItemId });
        return;
      }
      const itemId = String(p.itemId || `q_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`).trim().slice(0, 80);
      const turnId = String(p.turnId || env.turnId || `t_${itemId}`).trim().slice(0, 96);
      const item = {
        id: itemId,
        turnId,
        clientItemId,
        prompt,
        attachments: inlineAttachments,
        createdAt: new Date().toISOString(),
        model: typeof p.model === 'string' ? p.model.trim().slice(0, 120) : '',
        useHostDefaultModel: p.useHostDefaultModel === true,
        subMode: typeof p.subMode === 'string' ? p.subMode.trim().slice(0, 64) : '',
        namedAgentId: typeof p.namedAgentId === 'string' ? p.namedAgentId.trim().slice(0, 128) : '',
        timeZone: typeof p.timeZone === 'string' ? p.timeZone.trim().slice(0, 64) : '',
        contextFileUrls: Array.isArray(p.contextFileUrls) ? p.contextFileUrls.slice(0, 10) : [],
        reasoningEffort: typeof p.reasoningEffort === 'string' ? p.reasoningEffort.trim().slice(0, 32) : '',
        contextTier: p.contextTier === 'default' || p.contextTier === 'long_context' ? p.contextTier : '',
        disableSkills: p.disableSkills === true,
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

      if (p.editLock === 'release' && state.editLock && (!lockToken || state.editLock.lockToken === lockToken)) {
        state.editLock = null;
        changed = true;
      }
      if (typeof p.queueCollapsed === 'boolean' && Boolean(state.collapsed) !== p.queueCollapsed) {
        state.collapsed = p.queueCollapsed;
        changed = true;
      }
      if (changed) this._publishRelayQueueSnapshot(sid, { bumpVersion: true });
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
      const userMsg = buildRelayQueuedUserMessage(turnEnv.turnId, item);
      this._recordRelayUserPrompt(sid, turnEnv.turnId, turnEnv.payload);
      this.publishToSession(sid, 'session.message', turnEnv.turnId, { message: userMsg, relayOnly: true });
      await this.handleEnvelope(turnEnv, { fromHub: true });
    }
  },

  _mergeRelayAndNativeHistory(nativeHistory, relayMessages) {
    return mergeRelayAndNativeHistory(nativeHistory, relayMessages, MAX_RELAY_MESSAGES_PER_SESSION);
  },

  async _syncRelaySession(sessionId, payload) {
    if (!sessionId || !this._isRelaySession(sessionId, payload)) return false;
    this._markRelaySession(sessionId);
    let dshSessionId = this._relaySessionIds?.get(sessionId) || String(payload?.dshSessionId || '');
    let nativeHistory = null;
    if (this.workspaceMode === 'local' && typeof this.readSessionHistory === 'function') {
      const key = `${sessionId}\0${dshSessionId}`;
      const req = this._syncHistoryInFlight?.get(key) || Promise.resolve()
        .then(() => this.readSessionHistory(dshSessionId, String(sessionId)))
        .finally(() => { if (this._syncHistoryInFlight?.get(key) === req) this._syncHistoryInFlight.delete(key); });
      this._syncHistoryInFlight?.set(key, req);
      nativeHistory = await req.catch(() => null);
      if (this.stopped || (this.draining && !this._hasSessionWork(sessionId))) return true;
      dshSessionId = this._relaySessionIds?.get(sessionId) || dshSessionId;
    }
    const relayMessages = this._relayHistory?.get(sessionId) || [];
    const messages = Array.isArray(nativeHistory) && nativeHistory.length > 0
      ? this._mergeRelayAndNativeHistory(nativeHistory, relayMessages) : relayMessages;
    const historyRevision = createHash('sha256')
      .update(JSON.stringify([dshSessionId, messages, true]))
      .digest('hex');
    if (historyRevision !== payload?.knownHistoryRevision) {
      this.publishToSession(sessionId, 'session.history', '', { dshSessionId, messages, historyRevision, relayOnly: true });
    }
    const relayQueueState = this._getRelayQueueState(sessionId, { create: false });
    if (relayQueueState && (relayQueueState.items.length > 0 || relayQueueState.version > 0)) {
      this._publishRelayQueueSnapshot(sessionId, { bumpVersion: false, resync: true });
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
    turnTelemetry.contextFootprint ??= preparedFootprint(activeState?.signal);
    const citations = sanitizeBridgeCitations(result?.citations);
    const externalArtifacts = sanitizeBridgeExternalArtifacts(result?.externalArtifacts);
    const enrichmentFields = {
      ...(citations.length > 0 ? { citations } : {}),
      ...(externalArtifacts.length > 0 ? { externalArtifacts } : {}),
    };
    const usageEligible = (this.adapterType === 'copilot-cli' || this.adapterType === 'dsh')
      && (directChat || isSuperMasterMainTurn)
      && !watchBatchReport;
    const sessionUsage = usageEligible
      ? extractSessionUsage(result?.copilotUsage || result?.telemetry?.tokenUsage || result?.tokenUsage)
      : null;
    const usageBroadcastFields = {
      ...(sessionUsage ? { sessionUsage } : {}),
      ...(usageEligible && this.adapterType === 'copilot-cli' && result?.copilotUsage
        ? { copilotUsage: result.copilotUsage } : {}),
    };
    const terminalMark = waiting ? '?' : (deliveryFields?.deliveryState === 'has_result' ? '✓' : '!');
    // Display fields are shortened to 80 characters before this call; use the source IDs for telemetry.
    const modelRequested = telemetryModelId(payload.model ?? requestedModel);
    const modelObserved = telemetryModelId(result?.effectiveModel ?? confirmedModel);
    if (this._isRelayOnlyTurn(payload, sessionId)) {
      if (effectiveExternalSessionId) {
        this._setRelayExternalSessionId(sessionId, effectiveExternalSessionId);
      }
      const messageId = `m_${turnId}_a`;
      const toolEvents = activeState?.trace ? activeState.trace.snapshot().tools : [];
      const doneTurnTelemetry = { ...turnTelemetry, persistMs: 0 };
      const relayReasoningMeta = buildRelayReasoningMeta({
        sessionId,
        hostId: this.hostId,
        displayName: this.displayName,
        adapterType: this.adapterType,
        turnTelemetry: doneTurnTelemetry,
        durationMs,
        isRoom: Boolean(payload?.isRoom),
        isSuperMaster: Boolean(payload?.isSuperMaster),
      });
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
        ...(relayReasoningMeta ? { reasoningMeta: relayReasoningMeta } : {}),
      });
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
        turnTelemetry: sanitizeBroadcastTurnTelemetry(doneTurnTelemetry),
        ...enrichmentFields,
        ...usageBroadcastFields,
        ...(steeredTurnIds.length > 0 ? { steeredTurnIds } : {}),
        ...(participantId ? { participantId } : {}),
        ...(effectiveExternalSessionId ? { externalSessionId: effectiveExternalSessionId } : {}),
        ...(confirmedModel ? { effectiveModel: confirmedModel } : {}),
        ...(requestedModel ? { requestedModel } : {}),
        modelConfirmed,
        ...(relayReasoningMeta ? { reasoningMeta: relayReasoningMeta } : {}),
        relayOnly: true,
      });
      void emitTurnTelemetryBeacon(this, { sessionId, turnId, storageMode: 'relay', modelRequested, modelObserved, finishReason: 'completed', durationMs, turnTelemetry: doneTurnTelemetry, toolTrace });
      activeState?.rearviewChain?.close(terminalMark);
      return;
    }

    const persistStartedAt = Date.now();
    let persisted;
    try {
      persisted = await this._persistMessageWithRetry(sessionId, {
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
        ...(sessionUsage ? { sessionUsage } : {}),
        ...(confirmedReadMessageIds.length > 0 ? { readMessageIds: confirmedReadMessageIds } : {}),
        ...(steeredTurnIds.length > 0 ? { steeredTurnIds } : {}),
        ...(participantId ? { participantId } : {}),
        ...(effectiveExternalSessionId ? { externalSessionId: effectiveExternalSessionId } : {}),
        ...nativeContextReceiptFields(nativeContextEligible, result),
        ...(modelObserved ? { effectiveModel: modelObserved } : {}),
        ...(modelRequested ? { requestedModel: modelRequested } : {}),
        modelConfirmed,
        ...deliveryFields,
      }, waiting ? waitPersistOptions : { maxAttempts: 5, baseDelayMs: 1000 });
      activeState?.rearviewChain?.markWaypoint('persist', '✓');
    } catch (persistErr) {
      activeState?.rearviewChain?.markWaypoint('persist', '!');
      throw persistErr;
    }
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
    activeState?.rearviewChain?.close(terminalMark);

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
      turnTelemetry: sanitizeBroadcastTurnTelemetry(doneTurnTelemetry),
      ...usageBroadcastFields,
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

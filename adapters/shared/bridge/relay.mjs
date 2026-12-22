import { createHash } from 'node:crypto';
import { nativeContextReceiptFields } from './transport.mjs';

const VALID_WORKSPACE_MODES = new Set(['local', 'cloud', 'none']);
const MAX_RELAY_SESSIONS = 50;
const MAX_RELAY_MESSAGES_PER_SESSION = 200;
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

  async _syncRelaySession(sessionId, payload) {
    if (!sessionId) return false;
    const isRelay = this._isRelaySession(sessionId, payload);
    if (!isRelay) return false;
    this._markRelaySession(sessionId);
    let messages = this._relayHistory?.get(sessionId) || [];
    const dshSessionId = this._relaySessionIds?.get(sessionId) || String(payload?.dshSessionId || '');
    if (messages.length === 0 && this.workspaceMode === 'local' && typeof this.readSessionHistory === 'function') {
      const nativeHistory = await Promise.resolve(this.readSessionHistory(dshSessionId, String(sessionId))).catch(() => null);
      if (Array.isArray(nativeHistory) && nativeHistory.length > 0) {
        messages = nativeHistory.slice(-60).map((entry) => ({ ...entry, relayOnly: true }));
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

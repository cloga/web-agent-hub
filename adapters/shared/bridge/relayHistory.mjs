import { createHash } from 'node:crypto';

const DIRECT_REASONING_ADAPTERS = new Set(['copilot-cli', 'dsh']);
const CONCRETE_REASONING_EFFORTS = new Set(['none', 'low', 'medium', 'high', 'xhigh', 'max']);

export function buildRelayReasoningMeta({
  sessionId = '',
  hostId = '',
  displayName = '',
  adapterType = '',
  turnTelemetry = null,
  durationMs = null,
  isRoom = false,
  isSuperMaster = false,
} = {}) {
  if (isRoom) return null;
  const tel = (turnTelemetry && typeof turnTelemetry === 'object' && !Array.isArray(turnTelemetry))
    ? turnTelemetry
    : {};
  const meta = {};
  const normEffort = (val) => {
    const s = typeof val === 'string' ? val.trim().toLowerCase() : '';
    return CONCRETE_REASONING_EFFORTS.has(s) ? s : '';
  };
  const normModel = (val) => {
    const s = typeof val === 'string' ? val.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 120) : '';
    return s && s.toLowerCase() !== 'auto' ? s : '';
  };

  const requestedEffort = normEffort(tel.requestedEffort);
  const directAdapter = String(adapterType || '').trim().toLowerCase();
  if (requestedEffort) {
    meta.requestedEffort = requestedEffort;
  } else if (!isSuperMaster && tel.effortFallback !== true && DIRECT_REASONING_ADAPTERS.has(directAdapter)) {
    meta.selectedMode = 'auto';
    meta.requestedEffort = 'auto';
  }
  if (tel.effortFallback === true) meta.effortFallback = true;

  const rawDuration = tel.durationMs ?? durationMs;
  if (Number.isFinite(rawDuration) && rawDuration >= 0 && rawDuration <= 86400000) {
    meta.durationMs = Math.round(rawDuration);
  }

  const alias = String(displayName || '').replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 80)
    || (hostId ? `Node ${createHash('sha256').update(JSON.stringify([String(sessionId || ''), String(hostId)])).digest('hex').slice(0, 8)}` : '');
  if (alias) meta.replyNodeAlias = alias;

  const configuredEffort = normEffort(tel.configuredEffort);
  if (configuredEffort) meta.configuredEffort = configuredEffort;
  const configuredModel = normModel(tel.configuredModel);
  if (configuredModel) meta.configuredModel = configuredModel;

  if (tel.responseEvidence && typeof tel.responseEvidence === 'object' && !Array.isArray(tel.responseEvidence)
    && tel.responseEvidence.source === 'primary-assistant-response') {
    const evModel = normModel(tel.responseEvidence.model);
    const evEffort = normEffort(tel.responseEvidence.effort);
    if (evModel || evEffort) {
      meta.responseEvidence = {
        source: 'primary-assistant-response',
        ...(evModel ? { model: evModel } : {}),
        ...(evEffort ? { effort: evEffort } : {}),
      };
    }
  }

  // Pure Relay broadcasts turn.done and session.history to the whole session group without
  // per-recipient filtering, so never attach owner-only copilotAccount here.
  for (const key of ['toolCalls', 'toolFailures', 'toolBreakdown', 'failureKinds', 'actionableToolFailures',
    'toolBreakdownTruncated', 'subagentToolBreakdown', 'subagentToolBreakdownTruncated', 'stepStats']) {
    if (tel[key] !== undefined) meta[key] = tel[key];
  }

  return Object.keys(meta).length > 0 ? meta : null;
}

export function sanitizeBroadcastTurnTelemetry(turnTelemetry) {
  if (!turnTelemetry || typeof turnTelemetry !== 'object' || Array.isArray(turnTelemetry)) {
    return turnTelemetry;
  }
  const { copilotAccount: _omitAccount, ...safe } = turnTelemetry;
  return safe;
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

const RELAY_ENRICH_KEYS = [
  'turnId',
  'durationMs',
  'toolEvents',
  'citations',
  'externalArtifacts',
  'effectiveModel',
  'requestedModel',
  'modelConfirmed',
  'model',
  'reasoningMeta',
  'externalSessionId',
  'attachments',
  'replyTo',
];

function normalizeHistoryContent(text) {
  return String(text || '').replace(/\r\n?/g, '\n').trim();
}

function isMatchingHistoryContent(role, aText, bText, { truncated = false } = {}) {
  const a = normalizeHistoryContent(aText);
  const b = normalizeHistoryContent(bText);
  if (!a || !b) return false;
  if (a === b) return true;
  const shorter = a.length <= b.length ? a : b;
  const longer = a.length <= b.length ? b : a;
  if (role === 'user') {
    return (truncated || shorter.length >= 200) && shorter.length >= 40 && longer.startsWith(shorter);
  }
  if (role === 'assistant') {
    if (shorter.length >= 40 && (longer.endsWith(shorter) || longer.startsWith(shorter))) {
      return true;
    }
    if (shorter.length >= 200 && longer.includes(shorter)) {
      return true;
    }
    if (a.includes('[REDACTED]') !== b.includes('[REDACTED]')) {
      const redacted = a.includes('[REDACTED]') ? a : b;
      const plain = redacted === a ? b : a;
      const parts = redacted.split('[REDACTED]').filter((p) => p.length > 0);
      if (parts.length >= 1) {
        let cursor = 0;
        let allMatched = true;
        for (const part of parts) {
          const pos = plain.indexOf(part, cursor);
          if (pos < 0) {
            allMatched = false;
            break;
          }
          cursor = pos + part.length;
        }
        if (allMatched && parts.reduce((sum, p) => sum + p.length, 0) >= 32) {
          return true;
        }
      }
    }
  }
  return false;
}

function insertByCreatedAt(list, entry) {
  const entryTs = Date.parse(entry?.createdAt || '');
  if (!Number.isFinite(entryTs)) {
    list.push(entry);
    return;
  }
  let insertAt = list.length;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const ts = Date.parse(list[i]?.createdAt || '');
    if (!Number.isFinite(ts)) continue;
    if (ts > entryTs) {
      insertAt = i;
    } else {
      break;
    }
  }
  list.splice(insertAt, 0, entry);
}

export function mergeRelayAndNativeHistory(nativeHistory, relayMessages, maxMessages = 200) {
  const native = Array.isArray(nativeHistory) ? nativeHistory : [];
  const relay = Array.isArray(relayMessages) ? relayMessages : [];
  if (native.length === 0) return relay.slice(-maxMessages);
  if (relay.length === 0) {
    return native.slice(-maxMessages).map((entry) => ({ ...entry, relayOnly: true }));
  }

  const usedRelay = new Set();
  const merged = new Array(native.length);

  // Match right-to-left so post-restart relay entries pair with the newest matching native entries
  // (e.g. repeated short prompts like "继续").
  for (let i = native.length - 1; i >= 0; i -= 1) {
    const nat = native[i];
    if (!nat || typeof nat !== 'object') continue;
    const natRole = nat.role || 'assistant';
    let matchIdx = -1;
    for (let j = relay.length - 1; j >= 0; j -= 1) {
      if (usedRelay.has(j)) continue;
      const rel = relay[j];
      if (!rel || typeof rel !== 'object') continue;
      const relRole = rel.role || 'assistant';
      const sameId = Boolean(nat.messageId && rel.messageId && nat.messageId === rel.messageId);
      const sameTurn = Boolean(nat.turnId && rel.turnId && nat.turnId === rel.turnId && natRole === relRole);
      const sameText = natRole === relRole
        && isMatchingHistoryContent(natRole, nat.content, rel.content, {
          truncated: Boolean(nat.contentTruncated || rel.contentTruncated),
        });
      if (sameId || sameTurn || sameText) {
        matchIdx = j;
        break;
      }
    }
    if (matchIdx >= 0) {
      usedRelay.add(matchIdx);
      const rel = relay[matchIdx];
      const enriched = { ...nat, relayOnly: true };
      for (const key of RELAY_ENRICH_KEYS) {
        const val = rel[key];
        if (val !== undefined && val !== null && val !== '' && (!Array.isArray(val) || val.length > 0)) {
          enriched[key] = val;
        }
      }
      const relLen = typeof rel.content === 'string' ? rel.content.length : 0;
      const natLen = typeof nat.content === 'string' ? nat.content.length : 0;
      if ((nat.contentTruncated || relLen > natLen) && relLen > 0) {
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
      insertByCreatedAt(result, { ...relay[j], relayOnly: true });
    }
  }
  return result.slice(-maxMessages);
}

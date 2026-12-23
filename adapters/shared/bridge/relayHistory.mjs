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
  'externalSessionId',
  'attachments',
  'replyTo',
];

function normalizeHistoryContent(text) {
  return String(text || '').replace(/\r\n?/g, '\n').trim();
}

function isMatchingHistoryContent(role, aText, bText) {
  const a = normalizeHistoryContent(aText);
  const b = normalizeHistoryContent(bText);
  if (!a || !b) return false;
  if (a === b) return true;
  if (role === 'assistant') {
    const shorter = a.length <= b.length ? a : b;
    const longer = a.length <= b.length ? b : a;
    if (shorter.length >= 40 && longer.endsWith(shorter)) {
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
      const sameText = natRole === relRole && isMatchingHistoryContent(natRole, nat.content, rel.content);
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
      result.push({ ...relay[j], relayOnly: true });
    }
  }
  return result.slice(-maxMessages);
}

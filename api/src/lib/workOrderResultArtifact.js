'use strict';

const crypto = require('node:crypto');
const { sanitizeId } = require('./protocol');

const DEFAULT_PREVIEW_CHARS = 2400;
const DEFAULT_DELIVERY_MAX_CHARS = 12000;
const DEFAULT_PAGE_LIMIT = 16000;
const MAX_PAGE_LIMIT = 32000;

function sha256Short(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex').slice(0, 16);
}

function buildResultArtifactRef({
  sessionId = '',
  messageId = '',
  createdAt = '',
  content = '',
  previewLength = DEFAULT_PREVIEW_CHARS,
} = {}) {
  const sid = sanitizeId(sessionId);
  const mid = sanitizeId(messageId);
  const trimmed = String(content || '').trim();
  if (!sid || !mid || !trimmed) return null;
  const limit = Number.isSafeInteger(previewLength) && previewLength > 0 ? previewLength : DEFAULT_PREVIEW_CHARS;
  return {
    kind: 'session_message',
    sessionId: sid,
    messageId: mid,
    ...(createdAt ? { createdAt: String(createdAt).slice(0, 40) } : {}),
    chars: trimmed.length,
    bytes: Buffer.byteLength(trimmed, 'utf8'),
    sha256: sha256Short(trimmed),
    truncated: trimmed.length > limit,
  };
}

function normalizeResultArtifactRef(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const sessionId = sanitizeId(raw.sessionId);
  const messageId = sanitizeId(raw.messageId);
  if (!sessionId || !messageId) return null;
  const chars = Number.isSafeInteger(Number(raw.chars)) && Number(raw.chars) >= 0 ? Number(raw.chars) : undefined;
  const bytes = Number.isSafeInteger(Number(raw.bytes)) && Number(raw.bytes) >= 0 ? Number(raw.bytes) : undefined;
  return {
    kind: 'session_message',
    sessionId,
    messageId,
    ...(raw.createdAt ? { createdAt: String(raw.createdAt).slice(0, 40) } : {}),
    ...(chars !== undefined ? { chars } : {}),
    ...(bytes !== undefined ? { bytes } : {}),
    ...(typeof raw.sha256 === 'string' && /^[a-f0-9]{8,64}$/i.test(raw.sha256) ? { sha256: raw.sha256.toLowerCase() } : {}),
    truncated: raw.truncated === true,
  };
}

const FAILED_RECEIPT_STATUSES = new Set(['failed', 'timed_out', 'cancelled', 'stopped']);

function boundExecutionSessionIds(workOrder) {
  const ids = new Set();
  if (!workOrder || typeof workOrder !== 'object') return ids;
  for (const node of Object.values(workOrder.nodes || {})) {
    const sid = sanitizeId(node?.execSessionId);
    if (sid) ids.add(sid);
  }
  for (const append of Array.isArray(workOrder.appends) ? workOrder.appends : []) {
    const sid = sanitizeId(append?.execSessionId);
    if (sid) ids.add(sid);
  }
  return ids;
}

function artifactFromAppend(append, nodes) {
  if (!append || typeof append !== 'object' || FAILED_RECEIPT_STATUSES.has(append.status)) return null;
  const explicit = normalizeResultArtifactRef(append.resultArtifact);
  if (explicit) return explicit;
  const hostId = append.hostId || '';
  const fallbackSessionId = append.execSessionId || (hostId && nodes?.[hostId]?.execSessionId) || '';
  if (fallbackSessionId && append.receiptMessageId) {
    return normalizeResultArtifactRef({
      sessionId: fallbackSessionId,
      messageId: append.receiptMessageId,
      createdAt: append.completedAt || '',
      truncated: false,
    });
  }
  return null;
}

function artifactFromNode(node, { preferLatestAppend = true } = {}) {
  if (!node || typeof node !== 'object' || FAILED_RECEIPT_STATUSES.has(node.status)) return null;
  if (preferLatestAppend) {
    const appendRef = normalizeResultArtifactRef(node.latestAppendArtifact);
    if (appendRef) return appendRef;
  }
  const explicit = normalizeResultArtifactRef(node.resultArtifact);
  if (explicit) return explicit;
  if (node.execSessionId && node.receiptMessageId) {
    return normalizeResultArtifactRef({
      sessionId: node.execSessionId,
      messageId: node.receiptMessageId,
      createdAt: node.completedAt || '',
      truncated: false,
    });
  }
  return null;
}

function latestDeliveryAppendOf(appends) {
  if (!Array.isArray(appends)) return null;
  for (let i = appends.length - 1; i >= 0; i -= 1) {
    const item = appends[i];
    if (item && item.status !== 'queued' && item.status !== 'running' && !item.isolatedFailure) {
      return item;
    }
  }
  return null;
}

function selectLatestResultArtifact(workOrder, { hostId = '', appendId = '' } = {}) {
  if (!workOrder || typeof workOrder !== 'object') return null;
  const nodes = workOrder.nodes && typeof workOrder.nodes === 'object' ? workOrder.nodes : {};
  const appends = Array.isArray(workOrder.appends) ? workOrder.appends.filter(Boolean) : [];

  if (appendId) {
    const targetAppend = appends.find((item) => item.appendId === appendId);
    return targetAppend ? artifactFromAppend(targetAppend, nodes) : null;
  }

  if (hostId) {
    const node = nodes[hostId];
    return node ? artifactFromNode(node, { preferLatestAppend: false }) : null;
  }

  const latestAppend = latestDeliveryAppendOf(appends);
  if (latestAppend) {
    const ref = artifactFromAppend(latestAppend, nodes);
    if (ref) return ref;
  }

  const targetIds = Array.isArray(workOrder.targetHostIds) && workOrder.targetHostIds.length
    ? workOrder.targetHostIds
    : Object.keys(nodes);
  for (const id of targetIds) {
    const ref = artifactFromNode(nodes[id], { preferLatestAppend: true });
    if (ref) return ref;
  }

  return normalizeResultArtifactRef(workOrder.resultArtifact);
}

function formatBoundedDeliveryText(fullText, maxChars = DEFAULT_DELIVERY_MAX_CHARS, artifact = null) {
  const text = String(fullText || '').trim();
  const limit = Number.isSafeInteger(maxChars) && maxChars > 200 ? maxChars : DEFAULT_DELIVERY_MAX_CHARS;
  if (text.length <= limit) {
    return { text, truncated: false };
  }
  const refHint = artifact
    ? `sessionId=${artifact.sessionId}, messageId=${artifact.messageId}`
    : 'externalized receipt';
  const markerTemplate = (omitted) =>
    `\n\n...[omitted ${omitted} chars of ${text.length} total; full artifact: ${refHint}]...\n\n`;
  const roughMarkerLen = markerTemplate(text.length).length;
  const available = Math.max(40, limit - roughMarkerLen);
  const headLen = Math.floor(available * 0.7);
  const tailLen = Math.max(0, available - headLen);
  const omitted = Math.max(0, text.length - headLen - tailLen);
  const marker = markerTemplate(omitted);
  const bounded = `${text.slice(0, headLen)}${marker}${tailLen > 0 ? text.slice(text.length - tailLen) : ''}`;
  return {
    text: bounded.length <= limit ? bounded : bounded.slice(0, limit),
    truncated: true,
  };
}

async function loadArtifactMessageContent(store, workOrder, artifact) {
  if (!store || typeof store.getMessage !== 'function' || !artifact) return null;
  const allowedSessions = boundExecutionSessionIds(workOrder);
  if (allowedSessions.size > 0 && !allowedSessions.has(artifact.sessionId)) return null;
  try {
    let message = await store.getMessage(
      artifact.sessionId,
      artifact.messageId,
      artifact.createdAt ? { createdAt: artifact.createdAt } : {},
    );
    if (!message && artifact.createdAt) {
      message = await store.getMessage(artifact.sessionId, artifact.messageId);
    }
    if (!message || typeof message.content !== 'string') return null;
    const content = message.content.trim();
    return content ? { content, message } : null;
  } catch {
    return null;
  }
}

async function resolveWorkOrderDeliveryText(store, workOrder, {
  maxChars = DEFAULT_DELIVERY_MAX_CHARS,
  fallbackText = '',
} = {}) {
  const nodes = workOrder?.nodes && typeof workOrder.nodes === 'object' ? workOrder.nodes : {};
  const appends = Array.isArray(workOrder?.appends) ? workOrder.appends.filter(Boolean) : [];
  const latestAppend = latestDeliveryAppendOf(appends);
  const targetIds = Array.isArray(workOrder?.targetHostIds) && workOrder.targetHostIds.length
    ? workOrder.targetHostIds
    : Object.keys(nodes);

  // Multi-node work order without a single overriding delivery append: preserve all nodes' outputs.
  if (!latestAppend && targetIds.length > 1) {
    const parts = [];
    let anyLoaded = false;
    let anyTruncated = false;
    let primaryArtifact = null;
    const perNodeBudget = Math.max(400, Math.floor(maxChars / targetIds.length));
    for (const id of targetIds) {
      const node = nodes[id];
      if (!node) continue;
      const ref = artifactFromNode(node, { preferLatestAppend: true });
      const loaded = ref ? await loadArtifactMessageContent(store, workOrder, ref) : null;
      if (loaded) {
        anyLoaded = true;
        const formatted = formatBoundedDeliveryText(loaded.content, perNodeBudget, ref);
        if (formatted.truncated) anyTruncated = true;
        parts.push(formatted.text);
        if (!primaryArtifact) {
          primaryArtifact = {
            ...ref,
            chars: loaded.content.length,
            bytes: Buffer.byteLength(loaded.content, 'utf8'),
            sha256: ref.sha256 || sha256Short(loaded.content),
            loadedFromArtifact: true,
            summaryTruncated: formatted.truncated,
          };
        }
      } else {
        const preview = String(node.latestAppendPreview || node.resultPreview || node.error || '').trim();
        if (preview) parts.push(preview.slice(0, perNodeBudget));
      }
    }
    const combined = parts.join('\n');
    const finalFormatted = formatBoundedDeliveryText(combined || fallbackText, maxChars, primaryArtifact);
    return {
      text: finalFormatted.text,
      loadedFromArtifact: anyLoaded,
      summaryTruncated: Boolean(anyTruncated || finalFormatted.truncated),
      artifact: primaryArtifact,
    };
  }

  const artifact = selectLatestResultArtifact(workOrder);
  const loaded = artifact ? await loadArtifactMessageContent(store, workOrder, artifact) : null;
  if (loaded) {
    const formatted = formatBoundedDeliveryText(loaded.content, maxChars, artifact);
    return {
      text: formatted.text,
      loadedFromArtifact: true,
      summaryTruncated: formatted.truncated,
      artifact: {
        ...artifact,
        chars: loaded.content.length,
        bytes: Buffer.byteLength(loaded.content, 'utf8'),
        sha256: artifact.sha256 || sha256Short(loaded.content),
        loadedFromArtifact: true,
        summaryTruncated: formatted.truncated,
      },
    };
  }
  const fallback = String(fallbackText || '').trim();
  const formatted = formatBoundedDeliveryText(fallback, maxChars, artifact);
  return {
    text: formatted.text,
    loadedFromArtifact: false,
    summaryTruncated: Boolean(artifact?.truncated || formatted.truncated),
    artifact: artifact ? { ...artifact, loadedFromArtifact: false } : null,
  };
}

function selectFallbackPreview(workOrder, { hostId = '', appendId = '' } = {}) {
  const nodes = workOrder?.nodes && typeof workOrder.nodes === 'object' ? workOrder.nodes : {};
  const appends = Array.isArray(workOrder?.appends) ? workOrder.appends.filter(Boolean) : [];
  if (appendId) {
    const target = appends.find((item) => item.appendId === appendId);
    return String(target?.resultPreview || target?.error || '').trim();
  }
  if (hostId) {
    const node = nodes[hostId];
    return String(node?.resultPreview || node?.error || '').trim();
  }
  const latestAppend = latestDeliveryAppendOf(appends);
  if (latestAppend && (latestAppend.resultPreview || latestAppend.error)) {
    return String(latestAppend.resultPreview || latestAppend.error).trim();
  }
  const targetIds = Array.isArray(workOrder?.targetHostIds) && workOrder.targetHostIds.length
    ? workOrder.targetHostIds
    : Object.keys(nodes);
  const nodeTexts = [];
  for (const id of targetIds) {
    const node = nodes[id];
    const candidate = String(node?.latestAppendPreview || node?.resultPreview || node?.error || '').trim();
    if (candidate) nodeTexts.push(candidate);
  }
  if (nodeTexts.length > 0) return nodeTexts.join('\n');
  return String(workOrder?.resultPreview || workOrder?.summary || '').trim();
}

async function readWorkOrderResultArtifactPage(store, workOrder, {
  hostId = '',
  appendId = '',
  offset = 0,
  limit = DEFAULT_PAGE_LIMIT,
} = {}) {
  const safeOffset = Number.isSafeInteger(Number(offset)) && Number(offset) >= 0 ? Number(offset) : 0;
  const parsedLimit = Number.isSafeInteger(Number(limit)) && Number(limit) > 0 ? Number(limit) : DEFAULT_PAGE_LIMIT;
  const safeLimit = Math.min(parsedLimit, MAX_PAGE_LIMIT);

  const artifact = selectLatestResultArtifact(workOrder, { hostId, appendId });
  const loaded = artifact ? await loadArtifactMessageContent(store, workOrder, artifact) : null;
  if (loaded) {
    const full = loaded.content;
    const slice = full.slice(safeOffset, safeOffset + safeLimit);
    const nextOffset = safeOffset + slice.length;
    return {
      ok: true,
      source: 'artifact',
      artifact: {
        ...artifact,
        chars: full.length,
        bytes: Buffer.byteLength(full, 'utf8'),
        sha256: artifact.sha256 || sha256Short(full),
      },
      totalChars: full.length,
      offset: safeOffset,
      limit: safeLimit,
      hasMore: nextOffset < full.length,
      nextOffset: nextOffset < full.length ? nextOffset : null,
      content: slice,
    };
  }

  const preview = selectFallbackPreview(workOrder, { hostId, appendId });
  if (!preview) {
    return { ok: false, status: 404, error: '未找到该工单的交付产物或摘要。', code: 'RESULT_NOT_FOUND' };
  }
  const slice = preview.slice(safeOffset, safeOffset + safeLimit);
  const nextOffset = safeOffset + slice.length;
  return {
    ok: true,
    source: 'preview_fallback',
    artifact: artifact || null,
    totalChars: preview.length,
    offset: safeOffset,
    limit: safeLimit,
    hasMore: nextOffset < preview.length,
    nextOffset: nextOffset < preview.length ? nextOffset : null,
    content: slice,
  };
}

function buildPacketDeliveryArtifact(workOrder, deliveryArtifact = null) {
  const artifactRef = deliveryArtifact || selectLatestResultArtifact(workOrder);
  if (!artifactRef) return null;
  return {
    ...artifactRef,
    readEndpoint: `/api/sessions/${encodeURIComponent(workOrder.roomId)}/work-orders/${encodeURIComponent(workOrder.workOrderId)}/result`,
  };
}

function formatArtifactWakeHint(workOrder, roomId) {
  const ref = selectLatestResultArtifact(workOrder);
  if (!ref?.truncated) return '';
  return `- 完整产物引用：sessionId=${ref.sessionId}, messageId=${ref.messageId}, chars=${ref.chars || 'unknown'}（摘要已截断，可调用 GET /api/sessions/${encodeURIComponent(roomId)}/work-orders/${encodeURIComponent(workOrder.workOrderId)}/result 按需分页读取完整回执）`;
}

module.exports = {
  DEFAULT_PREVIEW_CHARS,
  DEFAULT_DELIVERY_MAX_CHARS,
  DEFAULT_PAGE_LIMIT,
  MAX_PAGE_LIMIT,
  buildResultArtifactRef,
  normalizeResultArtifactRef,
  selectLatestResultArtifact,
  selectFallbackPreview,
  buildPacketDeliveryArtifact,
  formatArtifactWakeHint,
  formatBoundedDeliveryText,
  resolveWorkOrderDeliveryText,
  readWorkOrderResultArtifactPage,
};

const { sanitizeId } = require('./protocol');
const { isReservedCallbackMessageId } = require('./callbackReceipts');
const { sanitizeModelId } = require('./modelPolicy');
const { QUEUED_INPUT } = require('./adaptiveModelEscalation');

const HOST_WORKSPACE_MODES = new Set(['local', 'cloud', 'none']);
const ADAPTER_TYPE_SLUG_RE = /^[a-z][a-z0-9-]{1,31}$/;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/g;
const HOST_CAPABILITY_BOOLEAN_FLAGS = [
  'adoReadonlyPrReview',
  'pendingTurnWakeup',
  'hubMemoryRecall',
  'unifiedPremerge',
  'sdkAvailable',
  'relayOnly',
  'sessionPrune',
  'supportsFileFetch',
  'supportsFiles',
  'supportsAttachments',
  'supportsModelSwitch',
  'allowQueue',
  'supportsRepoInit',
  'supportsMcp',
  'supportsSteer',
  'supportsApprovals',
  'supportsQuestions',
  'supportsCitations',
  'supportsExternalArtifacts',
  'supportsNamedAgents',
  'supportsContextFileUrls',
];
const ADMIN_ONLY_AGENT_NODE_CAPABILITY_FLAGS = ['speechGateway', 'speechToken'];

const RELAY_ONLY_NO_CLOUD_STORAGE_ERROR = Object.freeze({
  status: 403,
  jsonBody: Object.freeze({
    error: 'Relay-only sessions do not persist messages to cloud storage.',
    code: 'RELAY_ONLY_NO_CLOUD_STORAGE',
  }),
});

const RELAY_ONLY_NO_CLOUD_QUEUE_ERROR = Object.freeze({
  status: 400,
  jsonBody: Object.freeze({
    error: 'Cloud turn queuing is disabled in relay-only mode.',
    code: 'RELAY_ONLY_NO_CLOUD_QUEUE',
  }),
});

const RELAY_INLINE_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const MAX_RELAY_INLINE_ATTACHMENTS = 4;
const MAX_RELAY_INLINE_IMAGE_BASE64_CHARS = 680_000;
const MAX_RELAY_INLINE_TOTAL_BASE64_CHARS = 700_000;
const RELAY_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

function sanitizeRelayInlineAttachments(rawAttachments) {
  if (rawAttachments === undefined || rawAttachments === null) return { attachments: [] };
  if (!Array.isArray(rawAttachments)) {
    return {
      error: {
        status: 400,
        jsonBody: {
          error: 'Attachments must be an array.',
          code: 'RELAY_INLINE_ATTACHMENT_INVALID',
        },
      },
    };
  }
  if (rawAttachments.length === 0) return { attachments: [] };
  if (rawAttachments.length > MAX_RELAY_INLINE_ATTACHMENTS) {
    return {
      error: {
        status: 400,
        jsonBody: {
          error: `Relay-only mode supports at most ${MAX_RELAY_INLINE_ATTACHMENTS} inline images per turn.`,
          code: 'RELAY_INLINE_ATTACHMENT_LIMIT',
        },
      },
    };
  }

  const sanitized = [];
  let totalBase64Chars = 0;
  for (const item of rawAttachments) {
    if (!item || typeof item !== 'object' || Array.isArray(item)
      || item.inline !== true
      || item.url
      || item.blobKey
      || item.attachmentId) {
      return {
        error: {
          status: 400,
          jsonBody: {
            error: 'Cloud file attachments are disabled in relay-only mode. Use inline images or external URLs instead.',
            code: 'RELAY_ONLY_NO_CLOUD_ATTACHMENTS',
          },
        },
      };
    }
    const mime = typeof item.mime === 'string' ? item.mime.trim().toLowerCase() : '';
    if (!RELAY_INLINE_IMAGE_MIMES.has(mime)) {
      return {
        error: {
          status: 400,
          jsonBody: {
            error: 'Relay-only mode only supports inline image attachments (PNG, JPEG, WebP, GIF).',
            code: 'RELAY_ONLY_IMAGE_ONLY',
          },
        },
      };
    }
    const dataBase64 = typeof item.dataBase64 === 'string' ? item.dataBase64.replace(/\s+/g, '') : '';
    if (!dataBase64 || dataBase64.length % 4 !== 0 || !RELAY_BASE64_RE.test(dataBase64)) {
      return {
        error: {
          status: 400,
          jsonBody: {
            error: 'Invalid inline image attachment payload.',
            code: 'RELAY_INLINE_ATTACHMENT_INVALID',
          },
        },
      };
    }
    if (dataBase64.length > MAX_RELAY_INLINE_IMAGE_BASE64_CHARS
      || totalBase64Chars + dataBase64.length > MAX_RELAY_INLINE_TOTAL_BASE64_CHARS) {
      return {
        error: {
          status: 400,
          jsonBody: {
            error: 'Inline relay images exceed the realtime relay size limit.',
            code: 'RELAY_INLINE_ATTACHMENT_TOO_LARGE',
          },
        },
      };
    }
    const size = Buffer.byteLength(dataBase64, 'base64');
    if (size <= 0) {
      return {
        error: {
          status: 400,
          jsonBody: {
            error: 'Inline image attachment is empty.',
            code: 'RELAY_INLINE_ATTACHMENT_INVALID',
          },
        },
      };
    }
    totalBase64Chars += dataBase64.length;
    const filename = cleanSingleLineText(item.filename || 'image', 120) || 'image';
    sanitized.push({
      inline: true,
      filename,
      mime,
      size,
      dataBase64,
    });
  }
  return { attachments: sanitized };
}

function stripRelayInlineAttachmentData(attachments) {
  if (!Array.isArray(attachments) || attachments.length === 0) return [];
  return attachments.map((att) => ({
    inline: true,
    filename: att.filename || 'image',
    mime: att.mime || 'image/png',
    size: Number(att.size || 0),
  }));
}

function cleanSingleLineText(raw, maxLen) {
  if (typeof raw !== 'string') return '';
  return raw.replace(CONTROL_CHARS_RE, ' ').trim().slice(0, maxLen);
}

function sanitizeHttpUrl(raw, maxLen = 2048) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > maxLen || CONTROL_CHARS_RE.test(trimmed)) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    if (!parsed.hostname) return '';
    return trimmed;
  } catch {
    return '';
  }
}

function sanitizeAdapterType(raw, fallback = 'other') {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (value === 'dsh' || value === 'copilot-cli' || value === 'other' || ADAPTER_TYPE_SLUG_RE.test(value)) {
    return value;
  }
  return fallback;
}

function resolveAdapterTypeInput(body, fallback) {
  if (!body || typeof body !== 'object') return fallback;
  if (!Object.hasOwn(body, 'adapterType') || body.adapterType === '' || body.adapterType === undefined) {
    return fallback;
  }
  return sanitizeAdapterType(body.adapterType, 'other');
}

function sanitizeAdapterLabel(raw) {
  return cleanSingleLineText(raw, 48);
}

function sanitizeHostSubModes(raw) {
  if (!Array.isArray(raw)) return undefined;
  const out = [];
  const seen = new Set();
  for (const item of raw.slice(0, 100)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const id = cleanSingleLineText(item.id, 64);
    const label = cleanSingleLineText(item.label, 80);
    if (!id || !label || seen.has(id)) continue;
    seen.add(id);
    const group = cleanSingleLineText(item.group, 64);
    const hasSupportsModelSwitch = typeof item.supportsModelSwitch === 'boolean';
    out.push({
      id,
      label,
      ...(group ? { group } : {}),
      ...(hasSupportsModelSwitch ? { supportsModelSwitch: item.supportsModelSwitch } : {}),
    });
    if (out.length >= 20) break;
  }
  return out;
}

function sanitizeHostModels(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw.slice(0, 50)) {
    if (typeof item === 'string') {
      const clean = cleanSingleLineText(item, 120);
      if (clean) out.push(clean);
      continue;
    }
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const hasId = typeof item.id === 'string' && item.id.trim() !== '';
    const hasName = typeof item.name === 'string' && item.name.trim() !== '';
    if (!hasId && !hasName) continue;
    const next = { ...item };
    if (hasId) next.id = cleanSingleLineText(item.id, 120);
    if (hasName) next.name = cleanSingleLineText(item.name, 120);
    if (Object.hasOwn(item, 'group')) {
      const group = cleanSingleLineText(item.group, 64);
      if (group) next.group = group;
      else delete next.group;
    }
    if (Object.hasOwn(item, 'subModes')) {
      if (Array.isArray(item.subModes)) {
        const cleanedSubModes = [];
        const seenModes = new Set();
        for (const modeId of item.subModes.slice(0, 20)) {
          const clean = cleanSingleLineText(modeId, 64);
          if (!clean || seenModes.has(clean)) continue;
          seenModes.add(clean);
          cleanedSubModes.push(clean);
        }
        if (cleanedSubModes.length) next.subModes = cleanedSubModes;
        else delete next.subModes;
      } else {
        delete next.subModes;
      }
    }
    out.push(next);
  }
  return out;
}

function sanitizeMessageCitations(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw.slice(0, 200)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const title = cleanSingleLineText(item.title, 200);
    const hasRawUrl = item.url !== undefined && item.url !== null && String(item.url).trim() !== '';
    const url = hasRawUrl ? sanitizeHttpUrl(item.url, 2048) : '';
    if (!title && !url) continue;
    const source = cleanSingleLineText(item.source, 80);
    const snippet = cleanSingleLineText(item.snippet, 400);
    const label = cleanSingleLineText(item.label, 80);
    out.push({
      ...(title ? { title } : {}),
      ...(url ? { url } : {}),
      ...(source ? { source } : {}),
      ...(snippet ? { snippet } : {}),
      ...(label ? { label } : {}),
    });
    if (out.length >= 50) break;
  }
  return out;
}

function sanitizeExternalArtifacts(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw.slice(0, 100)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const title = cleanSingleLineText(item.title, 200);
    const url = sanitizeHttpUrl(item.url, 2048);
    if (!title || !url) continue;
    const kind = cleanSingleLineText(item.kind, 40);
    const subtitle = cleanSingleLineText(item.subtitle, 160);
    const badge = cleanSingleLineText(item.badge, 40);
    out.push({
      title,
      url,
      ...(kind ? { kind } : {}),
      ...(subtitle ? { subtitle } : {}),
      ...(badge ? { badge } : {}),
    });
    if (out.length >= 20) break;
  }
  return out;
}

function sanitizeTurnOptions(raw, { dispatch = false } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const subMode = cleanSingleLineText(raw.subMode, 64);
  const namedAgentId = cleanSingleLineText(raw.namedAgentId, 128);
  const timeZone = cleanSingleLineText(raw.timeZone, 64);
  const contextFileUrls = [];
  if (Array.isArray(raw.contextFileUrls)) {
    const seen = new Set();
    for (const entry of raw.contextFileUrls.slice(0, 50)) {
      const safeUrl = sanitizeHttpUrl(entry, 2048);
      if (!safeUrl || seen.has(safeUrl)) continue;
      seen.add(safeUrl);
      contextFileUrls.push(safeUrl);
      if (contextFileUrls.length >= 10) break;
    }
  }
  return {
    // sessionQueue.mutate keeps only admitted features, never a second copy of speech.
    ...(!dispatch && raw[QUEUED_INPUT] ? { adaptiveInput: raw[QUEUED_INPUT] } : {}),
    ...(subMode ? { subMode } : {}),
    ...(namedAgentId ? { namedAgentId } : {}),
    ...(timeZone ? { timeZone } : {}),
    ...(contextFileUrls.length > 0 ? { contextFileUrls } : {}),
    ...(raw.disableSkills === true ? { disableSkills: true } : {}),
  };
}

function sanitizeExternalSessionId(raw) {
  return cleanSingleLineText(raw, 128);
}

function sanitizeHostCapabilities(raw, { allowAdminFlags = false } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const { unifiedPremergeContractVersion, adoPrLifecycleContractVersion } = raw;
  const workspaceMode = typeof raw.workspaceMode === 'string' && HOST_WORKSPACE_MODES.has(raw.workspaceMode.trim())
    ? raw.workspaceMode.trim()
    : '';
  const subModes = Object.hasOwn(raw, 'subModes') ? sanitizeHostSubModes(raw.subModes) : undefined;
  const next = {};
  for (const flag of HOST_CAPABILITY_BOOLEAN_FLAGS) {
    if (typeof raw[flag] === 'boolean') next[flag] = raw[flag];
  }
  if (allowAdminFlags) {
    for (const flag of ADMIN_ONLY_AGENT_NODE_CAPABILITY_FLAGS) {
      if (typeof raw[flag] === 'boolean') next[flag] = raw[flag];
    }
  }
  if (Number.isSafeInteger(adoPrLifecycleContractVersion) && adoPrLifecycleContractVersion >= 1) {
    next.adoPrLifecycleContractVersion = adoPrLifecycleContractVersion;
  }
  if (Number.isSafeInteger(unifiedPremergeContractVersion) && unifiedPremergeContractVersion >= 1) {
    next.unifiedPremergeContractVersion = unifiedPremergeContractVersion;
  }
  if (workspaceMode) next.workspaceMode = workspaceMode;
  if (subModes !== undefined) next.subModes = subModes;
  return next;
}

const CLIENT_MESSAGE_ID_RE = /^[a-zA-Z0-9._:-]+$/;

function sanitizeClientMessageId(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 80 || !CLIENT_MESSAGE_ID_RE.test(trimmed)) return '';
  return trimmed;
}

function hostMessageIdentityError({ role, messageId }) {
  if (role && role !== 'assistant' && role !== 'system') {
    return { error: 'Host adapters may only persist assistant or system messages.' };
  }
  if (messageId != null && typeof messageId !== 'string') {
    return { error: 'Message ID must be a string.', code: 'INVALID_MESSAGE_ID' };
  }
  if (isReservedCallbackMessageId(messageId)) {
    return { error: 'Callback message IDs are reserved for the Hub.', code: 'RESERVED_MESSAGE_ID' };
  }
  return null;
}

function messageRichFields(raw) {
  const citations = sanitizeMessageCitations(raw?.citations);
  const externalArtifacts = sanitizeExternalArtifacts(raw?.externalArtifacts);
  const clientMessageId = sanitizeClientMessageId(raw?.clientMessageId || raw?.optimisticId);
  const dispatchSourceMessageId = sanitizeId(raw?.dispatchSourceMessageId);
  const dispatchDecisionId = sanitizeId(raw?.dispatchDecisionId);
  return {
    ...(clientMessageId ? { clientMessageId, optimisticId: clientMessageId } : {}),
    ...(citations.length > 0 ? { citations } : {}),
    ...(externalArtifacts.length > 0 ? { externalArtifacts } : {}),
    ...(dispatchSourceMessageId ? { dispatchSourceMessageId } : {}),
    ...(dispatchDecisionId ? { dispatchDecisionId } : {}),
    ...(Array.isArray(raw?.dispatchedSessions) && raw.dispatchedSessions.length
      ? { dispatchedSessions: raw.dispatchedSessions.slice(0, 16) } : {}),
  };
}

function sessionCloudFields({ adapterLabel, relayOnly, isRoom, isSuperMaster }) {
  const cleanAdapterLabel = sanitizeAdapterLabel(adapterLabel);
  return {
    ...(cleanAdapterLabel ? { adapterLabel: cleanAdapterLabel } : {}),
    ...(!isRoom && !isSuperMaster && relayOnly === true ? { relayOnly: true } : {}),
  };
}

function agentNodeCloudFields({ adapterType, adapterLabel, capabilities }, prev = null) {
  const cleanAdapterLabel = adapterLabel !== undefined
    ? sanitizeAdapterLabel(adapterLabel)
    : sanitizeAdapterLabel(prev && prev.adapterLabel);
  const cleanCapabilities = capabilities !== undefined
    ? sanitizeHostCapabilities(capabilities, { allowAdminFlags: true })
    : sanitizeHostCapabilities(prev && prev.capabilities, { allowAdminFlags: true });
  return {
    adapterType: sanitizeAdapterType(adapterType, 'dsh'),
    ...(cleanAdapterLabel ? { adapterLabel: cleanAdapterLabel } : {}),
    ...(cleanCapabilities && Object.keys(cleanCapabilities).length > 0 ? { capabilities: cleanCapabilities } : {}),
  };
}

function agentNodeInputCloudFields(body) {
  if (!body || typeof body !== 'object') return {};
  return {
    ...(Object.hasOwn(body, 'adapterLabel') ? { adapterLabel: sanitizeAdapterLabel(body.adapterLabel) } : {}),
    ...(Object.hasOwn(body, 'capabilities') ? { capabilities: sanitizeHostCapabilities(body.capabilities, { allowAdminFlags: true }) } : {}),
  };
}

function hostUpsertCloudFields(host, prev = null) {
  const adapterType = sanitizeAdapterType(host?.adapterType || prev?.adapterType || 'dsh', 'dsh');
  const adapterLabel = host && Object.hasOwn(host, 'adapterLabel')
    ? sanitizeAdapterLabel(host.adapterLabel)
    : sanitizeAdapterLabel(prev?.adapterLabel);
  const hasIncomingModels = Array.isArray(host?.models);
  const models = hasIncomingModels
    ? sanitizeHostModels(host.models)
    : (Array.isArray(prev?.models) ? sanitizeHostModels(prev.models) : []);
  const rawModelsSource = Object.hasOwn(host || {}, 'modelsSource')
    ? host.modelsSource
    : (hasIncomingModels ? '' : prev?.modelsSource);
  const modelsSource = typeof rawModelsSource === 'string' ? rawModelsSource.trim().slice(0, 24) : '';
  const rawDefaultModel = Object.hasOwn(host || {}, 'defaultModel')
    ? host.defaultModel
    : (hasIncomingModels ? '' : prev?.defaultModel);
  const defaultModel = sanitizeModelId(rawDefaultModel, { rejectAuto: true });
  const modelsTruncated = Object.hasOwn(host || {}, 'modelsTruncated')
    ? host.modelsTruncated === true
    : (hasIncomingModels ? false : prev?.modelsTruncated === true);
  const modelCatalogFields = {
    models,
    ...(modelsSource ? { modelsSource } : {}),
    ...(defaultModel ? { defaultModel } : {}),
    ...(modelsTruncated ? { modelsTruncated: true } : {}),
  };
  return {
    adapterType,
    adapterLabel,
    ...(adapterLabel ? { adapterLabelField: { adapterLabel } } : { adapterLabelField: {} }),
    modelCatalogFields,
    memoryPatch: {
      adapterType,
      adapterLabel: adapterLabel || undefined,
      models,
      modelsSource: modelsSource || undefined,
      defaultModel: defaultModel || undefined,
      modelsTruncated: modelsTruncated ? true : undefined,
    },
  };
}

function isRelayOnlySnapshot(session, host, node) {
  if (session && session.relayOnly === true) return true;
  if (session && session.kind === 'room') return false;
  return host?.capabilities?.relayOnly === true || node?.capabilities?.relayOnly === true;
}

function mergeCapabilitiesMonotonic(hb, node) {
  const hbCaps = (hb && hb.capabilities && typeof hb.capabilities === 'object' && !Array.isArray(hb.capabilities)) ? hb.capabilities : {};
  const nodeCaps = (node && node.capabilities && typeof node.capabilities === 'object' && !Array.isArray(node.capabilities)) ? node.capabilities : {};
  const merged = { ...hbCaps, ...nodeCaps };
  if (hbCaps.relayOnly === true || nodeCaps.relayOnly === true) merged.relayOnly = true;
  return merged;
}

function assertSessionAllowsCloudMessage(session) {
  if (session && session.relayOnly === true) {
    throw Object.assign(
      new Error('Relay-only sessions do not persist messages to cloud storage.'),
      { code: 'RELAY_ONLY_NO_CLOUD_STORAGE', status: 403 },
    );
  }
}

async function isRelayOnlyTarget(store, session, hostMap = null, nodeMap = null) {
  if (!session) return false;
  if (session.relayOnly === true) return true;
  if (session.kind === 'room' || !session.hostId) return false;
  const host = hostMap ? hostMap.get(session.hostId) : (store && typeof store.getHost === 'function' ? await store.getHost(session.hostId) : null);
  const node = nodeMap ? nodeMap.get(session.hostId) : (store && typeof store.getAgentNode === 'function' ? await store.getAgentNode(session.hostId) : null);
  return isRelayOnlySnapshot(session, host, node);
}

function isAnyRelayOnly(sessions, hostMap, nodeMap) {
  return sessions.some((s) => s && isRelayOnlySnapshot(s, hostMap.get(s.hostId), nodeMap.get(s.hostId)));
}

const RELAY_ONLY_DIRECT_ONLY_RESPONSE = Object.freeze({
  status: 400,
  jsonBody: { error: 'Relay-only mode is only supported for direct sessions.', code: 'RELAY_ONLY_DIRECT_ONLY' },
});

function isSessionBusyOrNonEmptyForRelay(session) {
  return Boolean(
    session.archivedAt
    || session.busy
    || session.dshSessionId
    || session.queueDispatch
    || (session.queuedTurns || []).length > 0
    || Object.keys(session.queueActiveTurns || {}).length > 0,
  );
}

async function hasExistingSessionMessages(store, sessionId) {
  if (typeof store.listMessagePage === 'function') {
    const page = await store.listMessagePage(sessionId, { limit: 1, readOnly: true, includeLegacy: true });
    if (!page?.unavailable) {
      return Array.isArray(page?.messages) && page.messages.length > 0;
    }
  }
  const existingMessages = await store.listMessages(sessionId, 1);
  return Array.isArray(existingMessages) && existingMessages.length > 0;
}

async function resolveSessionRelayOnlyPatch(store, session, body, hostMap, nodeMap) {
  if (!Object.hasOwn(body || {}, 'relayOnly')) return { upgrade: false };
  if (typeof body.relayOnly !== 'boolean') {
    return { response: { status: 400, jsonBody: { error: 'relayOnly must be a boolean.' } } };
  }
  if (session.kind === 'room' || session.isSuperMaster) {
    return { response: RELAY_ONLY_DIRECT_ONLY_RESPONSE };
  }
  const sessionHostCaps = mergeCapabilitiesMonotonic(hostMap.get(session.hostId), nodeMap.get(session.hostId));
  if (body.relayOnly === false) {
    if (session.relayOnly === true || sessionHostCaps.relayOnly === true) {
      return {
        response: {
          status: 400,
          jsonBody: {
            error: 'Relay-only mode cannot be disabled once enabled on a session or host.',
            code: 'RELAY_ONLY_IMMUTABLE',
          },
        },
      };
    }
    return { upgrade: false };
  }
  if (session.relayOnly === true) return { upgrade: false };
  if (isSessionBusyOrNonEmptyForRelay(session) || await hasExistingSessionMessages(store, session.sessionId)) {
    return {
      response: {
        status: 409,
        jsonBody: {
          error: 'Pure Relay can only be enabled before the first message is sent.',
          code: 'RELAY_ONLY_SESSION_NOT_EMPTY',
        },
      },
    };
  }
  return { upgrade: true };
}

async function applySessionPatchWithRelayGuard(store, sessionId, patch, requireEmptyForRelayUpgrade) {
  if (!requireEmptyForRelayUpgrade) {
    return { session: await store.updateSession(sessionId, patch) };
  }
  const mutation = await store.mutateSession(sessionId, async (latest) => {
    if (latest.relayOnly === true && Object.keys(patch).every((k) => k === 'relayOnly')) {
      return { abort: true, result: { conflict: false } };
    }
    if (isSessionBusyOrNonEmptyForRelay(latest) || await hasExistingSessionMessages(store, sessionId)) {
      return { abort: true, result: { conflict: true } };
    }
    return { patch, result: { conflict: false } };
  });
  if (mutation?.result?.conflict) {
    return {
      response: {
        status: 409,
        jsonBody: {
          error: 'Pure Relay can only be enabled before the first message is sent.',
          code: 'RELAY_ONLY_SESSION_NOT_EMPTY',
        },
      },
    };
  }
  return { session: mutation?.session || null };
}

module.exports = {
  RELAY_ONLY_NO_CLOUD_STORAGE_ERROR,
  RELAY_ONLY_NO_CLOUD_QUEUE_ERROR,
  RELAY_INLINE_IMAGE_MIMES,
  MAX_RELAY_INLINE_ATTACHMENTS,
  MAX_RELAY_INLINE_IMAGE_BASE64_CHARS,
  MAX_RELAY_INLINE_TOTAL_BASE64_CHARS,
  sanitizeRelayInlineAttachments,
  stripRelayInlineAttachmentData,
  sanitizeHttpUrl,
  sanitizeAdapterType,
  resolveAdapterTypeInput,
  sanitizeAdapterLabel,
  sanitizeHostModels,
  sanitizeMessageCitations,
  sanitizeExternalArtifacts,
  sanitizeTurnOptions,
  sanitizeExternalSessionId,
  sanitizeClientMessageId,
  sanitizeHostCapabilities,
  hostMessageIdentityError,
  messageRichFields,
  sessionCloudFields,
  agentNodeCloudFields,
  agentNodeInputCloudFields,
  hostUpsertCloudFields,
  isRelayOnlySnapshot,
  mergeCapabilitiesMonotonic,
  assertSessionAllowsCloudMessage,
  isRelayOnlyTarget,
  isAnyRelayOnly,
  RELAY_ONLY_DIRECT_ONLY_RESPONSE,
  resolveSessionRelayOnlyPatch,
  applySessionPatchWithRelayGuard,
};

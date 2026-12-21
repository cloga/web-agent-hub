'use strict';

const crypto = require('node:crypto');
const { sanitizeId, ROUTED_FOLLOWUP_ROLE } = require('./protocol');
const { sanitizeAzureAuth } = require('./azureAuth');
const { sanitizeGithubAuth } = require('./githubAuth');
const { sanitizeCopilotQuota, sanitizeCopilotAccounts } = require('./copilotQuota');
const { HOST_ONLINE_TTL_MS } = require('./hostCapacity');
const { hasBlockedHumanDecision } = require('./humanBoundaryGate');
const anomalyInbox = require('./anomalyInbox');
const { askElapsed, TERMINAL_WINDOW_MS } = require('./superMasterSourceAttempt');
const { LEDGER_EVIDENCE_VERSION, ledgerEvidenceFor, ledgerExcerpt } = require('./workOrderLedgerEvidence');

function hasPendingLeaseFence(record) {
  return Number(record?.dispatchLeaseUntil || 0) > 0 || Number(record?.dispatchLeaseSeq || 0) > 0;
}

function pendingTurnDigest(record) {
  return crypto.createHash('sha256').update(JSON.stringify(record)).digest('hex');
}

function precedesRunnerEpoch(record, epoch) {
  // Pending deliveries made before runner epochs were introduced belong to epoch one.
  return record && (record.envelope?.payload?.runnerEpoch ?? 1) < epoch;
}

function canReclaimUnsentTurn(existing, fence) {
  return existing.retiredUnsent === true && fence.dispatchLeaseSeq > existing.dispatchLeaseSeq;
}

// Orders and sessions are in separate Table partitions. Pin the order version
// without changing the ledger payload. The next writer must invalidate the
// reading session's CAS first, or observe that the checkpoint already won.
function wakeCheckpointGuard(session) {
  return {
    checkpointSessionId: session.sessionId,
    checkpointLeaseHash: crypto.createHash('sha256')
      .update(`${session.superMasterLease.token}:${session.runnerEpoch || 1}`).digest('hex'),
  };
}

async function invalidateWakeCheckpoint(store, guard, replacement) {
  if (guard.checkpointLeaseHash === replacement?.checkpointLeaseHash) return;
  await store.mutateSession(guard.checkpointSessionId, (session) => {
    const lease = session.superMasterLease;
    if (!lease?.token || lease.checkpointInvalidated
      || wakeCheckpointGuard(session).checkpointLeaseHash !== guard.checkpointLeaseHash) return { abort: true };
    return { patch: { superMasterLease: { ...lease, checkpointInvalidated: true } } };
  }, { preserveUpdatedAt: true });
}

function pendingLeaseCompare(existing, fence) {
  const exSeq = Number(existing?.dispatchLeaseSeq || 0);
  const fSeq = Number(fence?.dispatchLeaseSeq || 0);
  if (exSeq > 0 || fSeq > 0) {
    if (exSeq !== fSeq) return exSeq > fSeq ? 1 : -1;
  }
  const exUntil = Number(existing?.dispatchLeaseUntil || 0);
  const fUntil = Number(fence?.dispatchLeaseUntil || 0);
  if (exUntil !== fUntil) return exUntil > fUntil ? 1 : -1;
  const exTok = String(existing?.dispatchLeaseToken || '');
  const fTok = String(fence?.dispatchLeaseToken || '');
  if (exTok && fTok && exTok !== fTok) return 1;
  return 0;
}

function omitLegacyHostLimits({ maxRecommendedConcurrency, maxConcurrency, maxConcurrentTurns, loadState, ...host }) {
  return host;
}

function readPersistedHost(host) {
  const record = omitLegacyHostLimits(host);
  normalizeHostCopilotQuota(record);
  // Old rows could synthesize one for busy-only work or zero for drain-only work.
  if (Object.hasOwn(host, 'loadState') && (
    (host.busy === true && host.activeTurnsCount === 1)
    || (host.draining === true && host.activeTurnsCount === 0)
  )) {
    record.activeTurnsCount = null;
  }
  return record;
}

function readHostCordon(host) {
  if (typeof host?.cordoned !== 'boolean') return {};
  const { cordoned, cordonedAt, cordonedReason } = host;
  return { cordoned, cordonedAt, cordonedReason };
}

function nextHostCordon(host, cordoned, reason, nowMs) {
  return {
    cordoned,
    cordonedAt: (host.cordoned === cordoned && host.cordonedAt) || new Date(nowMs).toISOString(),
    cordonedReason: reason,
  };
}

function updateHostLag(record, previous, isUpdateAvailable) {
  if (!isUpdateAvailable) return;
  record.updateAvailableSince = isUpdateAvailable(record)
    ? previous.updateAvailableSince || record.lastSeenAt : null;
}

function normalizeHostCopilotQuota(record) {
  if (Object.hasOwn(record, 'copilotQuota')) {
    const quota = record.adapterType === 'copilot-cli' && sanitizeCopilotQuota(record.copilotQuota);
    if (quota) record.copilotQuota = quota;
    else delete record.copilotQuota;
  }
  if (Object.hasOwn(record, 'copilotAccounts')) {
    const accounts = record.adapterType === 'copilot-cli' && sanitizeCopilotAccounts(record.copilotAccounts);
    if (accounts) record.copilotAccounts = accounts;
    else delete record.copilotAccounts;
  }
}

function sanitizeHostCapabilities(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const { unifiedPremerge, unifiedPremergeContractVersion, adoReadonlyPrReview, adoPrLifecycleContractVersion, pendingTurnWakeup, hubMemoryRecall } = raw;
  return {
    ...(typeof adoReadonlyPrReview === 'boolean' ? { adoReadonlyPrReview } : {}),
    ...(Number.isSafeInteger(adoPrLifecycleContractVersion) && adoPrLifecycleContractVersion >= 1
      ? { adoPrLifecycleContractVersion } : {}),
    ...(typeof pendingTurnWakeup === 'boolean' ? { pendingTurnWakeup } : {}),
    ...(typeof hubMemoryRecall === 'boolean' ? { hubMemoryRecall } : {}),
    ...(typeof unifiedPremerge === 'boolean' ? { unifiedPremerge } : {}),
    ...(Number.isSafeInteger(unifiedPremergeContractVersion) && unifiedPremergeContractVersion >= 1
      ? { unifiedPremergeContractVersion } : {}),
  };
}

const HOST_PROBE_REASONS = {
  spawnPipe: new Set(['spawn_eperm', 'spawn_eacces', 'spawn_etimedout', 'spawn_enoent', 'spawn_invalid_output', 'spawn_failed']),
  playwrightBrowser: new Set(['playwright_unavailable', 'browser_binary_missing', 'browser_probe_failed']),
  githubApi: new Set(['gh_unavailable', 'gh_upgrade_required', 'github_auth_required', 'github_api_failed', 'github_unauthorized', 'github_forbidden',
    'github_dns_failed', 'github_connection_refused', 'github_tls_failed', 'github_eperm', 'github_eacces', 'github_etimedout',
    'github_enoent', 'github_probe_pending']),
};

function sanitizeHostProbes(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const probe = (value, key) => {
    if (!value || typeof value.ok !== 'boolean' || Array.isArray(value)) return undefined;
    const reason = typeof value.reason === 'string' && value.reason.length <= 40 && (value.ok
      ? key === 'githubApi' && value.reason === 'rate_limited' : HOST_PROBE_REASONS[key].has(value.reason))
      ? value.reason : '';
    return { ok: value.ok, ...(reason ? { reason } : {}) };
  };
  const next = {};
  for (const key of Object.keys(HOST_PROBE_REASONS)) {
    const value = probe(raw[key], key);
    if (value) next[key] = value;
  }
  if (!Object.keys(next).length) return undefined;
  const profiles = raw.githubApi?.profiles;
  if (next.githubApi && profiles && typeof profiles === 'object' && !Array.isArray(profiles)) {
    const entries = Object.entries(profiles).slice(0, 32).flatMap(([id, value]) => {
      if (!/^[a-zA-Z0-9._-]{1,48}$/.test(id) || /^(?:gh[pousr]_|github_pat_)/i.test(id)) return [];
      const result = probe(value, 'githubApi');
      return result ? [[id, result]] : [];
    });
    if (entries.length) next.githubApi.profiles = Object.fromEntries(entries);
  }
  const checkedAt = typeof raw.checkedAt === 'string' && raw.checkedAt.length <= 40 ? Date.parse(raw.checkedAt) : NaN;
  if (Number.isFinite(checkedAt)) next.checkedAt = new Date(checkedAt).toISOString();
  return next;
}

function superMasterMemoryPartition(memberId) {
  if (typeof memberId !== 'string' || !memberId) throw new Error('Invalid memberId');
  return `sm_memory:${crypto.createHash('sha256').update(memberId).digest('hex')}`;
}

const TABLES = Object.freeze({
  HOSTS: 'WebAgentHubHosts',
  SESSIONS: 'WebAgentHubSessions',
  MESSAGES: 'WebAgentHubMessages',
  AUTH: 'WebAgentHubAuth',
});

const BLOB_CONTAINER = process.env.HUB_BLOB_CONTAINER || 'web-agent-hub';
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024; // 10 MB inline Function upload
const MAX_DIRECT_ATTACHMENT_BYTES = 100 * 1024 * 1024; // 100 MB direct Blob SAS upload

function messagePage(messages, totalCount, hasMore) {
  return {
    messages, hasMore, oldestMessageId: messages[0]?.messageId || null,
    nextBeforeCursor: messages[0]?.messageId || null,
    nextAfterCursor: messages.at(-1)?.messageId || null, totalCount,
  };
}

function contextPressurePatch(session, message) {
  if (!session.isSuperMaster && session.sessionRole !== 'project_coordinator') return {};
  const meta = message.reasoningMeta;
  const turnApiCalls = Number.isSafeInteger(meta?.apiCalls) && meta.apiCalls > 0 ? meta.apiCalls : 0;
  const turnPeakTokens = Number.isSafeInteger(meta?.peakContextTokens) && meta.peakContextTokens > 0 ? meta.peakContextTokens : 0;
  const usagePatch = {
    ...(turnApiCalls > 0 ? { sessionApiCalls: (Number(session.sessionApiCalls) || 0) + turnApiCalls } : {}),
    ...(turnPeakTokens > 0 && turnPeakTokens > (Number(session.contextPeakTokens) || 0)
      ? { contextPeakTokens: turnPeakTokens } : {}),
  };
  if (message.role === 'assistant' && message.hidden === true) return usagePatch;
  const { formatHandoverMessage } = require('./superMaster');
  const pointer = message.role === 'system' && (message.dispatchMeta?.workOrderId || message.superMasterVerificationMeta?.workOrderId);
  return {
    ...usagePatch,
    contextMessages: (session.contextMessages || 0) + (['user', 'assistant'].includes(message.role) ? 1 : 0),
    contextBytes: (session.contextBytes || 0) + Buffer.byteLength(pointer ? formatHandoverMessage(message) : String(message.content || '')),
  };
}

function messageResetMeta({ role, resetMeta }) {
  const previousSessionId = resetMeta?.previousSessionId;
  if (role !== 'system' || typeof previousSessionId !== 'string' || !previousSessionId
    || sanitizeId(previousSessionId) !== previousSessionId) return {};
  const meta = { previousSessionId };
  if (resetMeta.automatic === true && ['native_checkpoint_recovery', 'legacy_pressure', 'context_hard_cap', 'api_call_hard_cap'].includes(resetMeta.reason)) {
    meta.automatic = true;
    meta.reason = resetMeta.reason;
  }
  for (const key of ['carriedQueueCount', 'cancelledTurnCount']) {
    if (Number.isSafeInteger(resetMeta[key]) && resetMeta[key] >= 0) meta[key] = resetMeta[key];
  }
  return { resetMeta: meta };
}

function sanitizeRecoveryMeta(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const interruptedTurnId = sanitizeId(raw.interruptedTurnId);
  const sourceTurnId = sanitizeId(raw.sourceTurnId);
  const sourceMessageId = sanitizeId(raw.sourceMessageId);
  const reason = ['mid_turn', 'orphan', 'pre_start_retries_exhausted', 'pre_start_auto_retry', 'native_context', 'worker_restart_auto_retry'].includes(raw.reason)
    ? raw.reason : '';
  const failurePhase = ['pre_start', 'mid_turn', 'orphan', 'native_context'].includes(raw.failurePhase) ? raw.failurePhase : '';
  if (!interruptedTurnId && !reason) return null;
  return {
    ...(interruptedTurnId ? { interruptedTurnId } : {}),
    ...(sourceTurnId ? { sourceTurnId } : {}),
    ...(sourceMessageId ? { sourceMessageId } : {}),
    ...(reason ? { reason } : {}),
    ...(failurePhase ? { failurePhase } : {}),
    ...(typeof raw.zeroSideEffect === 'boolean' ? { zeroSideEffect: raw.zeroSideEffect } : {}),
    ...(Number.isInteger(Number(raw.autoRetryCount)) && Number(raw.autoRetryCount) >= 0
      ? { autoRetryCount: Math.min(10, Math.floor(Number(raw.autoRetryCount))) } : {}),
    ...(typeof raw.canResume === 'boolean' ? { canResume: raw.canResume } : {}),
    ...(typeof raw.paused === 'boolean' ? { paused: raw.paused } : {}),
    ...(raw.notBeforeAt ? { notBeforeAt: String(raw.notBeforeAt).slice(0, 40) } : {}),
    ...(raw.pausedAt ? { pausedAt: String(raw.pausedAt).slice(0, 40) } : {}),
    ...(['resumed', 'skipped'].includes(raw.resolvedAction) ? {
      resolvedAction: raw.resolvedAction,
      ...(raw.resolvedAt ? { resolvedAt: String(raw.resolvedAt).slice(0, 40) } : {}),
    } : {}),
  };
}

function messageExecutionMeta(message) {
  const failurePhase = ['pre_start', 'mid_turn', 'orphan', 'native_context'].includes(message.failurePhase)
    ? message.failurePhase : '';
  const recoveryMeta = sanitizeRecoveryMeta(message.recoveryMeta);
  const raw = message.interruption;
  const interrupted = message.status === 'interrupted';
  const interruption = (interrupted || (message.status === 'failed' && failurePhase === 'orphan'))
    && raw?.reason === 'worker_restart'
    && typeof message.turnId === 'string' && sanitizeId(message.turnId) === message.turnId && raw.interruptedTurnId === message.turnId
    ? {
      reason: 'worker_restart',
      interruptedTurnId: message.turnId,
      hadToolExecution: interrupted && typeof raw.hadToolExecution === 'boolean' ? raw.hadToolExecution : null,
      recoverable: interrupted && raw.recoverable === true && raw.hadToolExecution === false,
      externalSessionId: typeof raw.externalSessionId === 'string'
        && /^(?:[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}|hub-[\da-f]{32})$/i.test(raw.externalSessionId)
        ? raw.externalSessionId : '',
      originalPromptPreview: '[redacted]',
    } : null;
  const executionMode = typeof message.executionMode === 'string' && message.executionMode.trim()
    ? message.executionMode.trim().slice(0, 24) : '';
  const steeredTurnIds = Array.isArray(message.steeredTurnIds)
    ? [...new Set(message.steeredTurnIds.slice(0, 10).map(sanitizeId).filter(Boolean))] : [];
  const authRequired = message.authRequired && (message.authRequired.kind === 'copilot' || message.authRequired.kind === 'github')
    ? { kind: message.authRequired.kind } : null;
  return {
    ...(typeof message.durationMs === 'number' && Number.isFinite(message.durationMs)
      && message.durationMs >= 0 && message.durationMs <= 86400000
      ? { durationMs: Math.round(message.durationMs) } : {}),
    ...(typeof message.timedOut === 'boolean' ? { timedOut: message.timedOut } : {}),
    ...(failurePhase ? { failurePhase } : {}),
    ...(typeof message.zeroSideEffect === 'boolean' ? { zeroSideEffect: message.zeroSideEffect } : {}),
    ...(authRequired ? { authRequired } : {}),
    ...(recoveryMeta ? { recoveryMeta } : {}),
    ...(interruption ? { interruption } : {}),
    ...(executionMode ? { executionMode } : {}),
    ...(message.role === 'user' && message.superMasterOrchestrateOnly === true ? { superMasterOrchestrateOnly: true } : {}),
    ...(steeredTurnIds.length > 0 ? { steeredTurnIds } : {}),
    ...(message.workOrderWait === true ? { workOrderWait: true } : {}),
    ...(message.deliveryEvidenceResolved === true
      ? { deliveryEvidenceResolved: true, deliveryEvidence: message.deliveryEvidence ?? null } : {}),
  };
}

const ALLOWED_MIME_TYPES = Object.freeze({
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'application/pdf': 'pdf',
  'text/plain': 'txt',
  'text/markdown': 'md',
  'text/csv': 'csv',
  'text/tab-separated-values': 'tsv',
  'text/html': 'html',
  'text/css': 'css',
  'text/xml': 'xml',
  'application/xml': 'xml',
  'text/yaml': 'yaml',
  'application/yaml': 'yaml',
  'application/x-yaml': 'yaml',
  'application/toml': 'toml',
  'text/x-toml': 'toml',
  'text/javascript': 'js',
  'application/javascript': 'js',
  'application/x-javascript': 'js',
  'text/typescript': 'ts',
  'application/typescript': 'ts',
  'text/x-python': 'py',
  'application/x-python-code': 'py',
  'text/x-sh': 'sh',
  'application/x-sh': 'sh',
  'text/x-powershell': 'ps1',
  'application/sql': 'sql',
  'text/x-sql': 'sql',
  'application/json': 'json',
  'application/zip': 'zip',
  'application/x-zip-compressed': 'zip',
  'application/msword': 'doc',
  'application/vnd.ms-powerpoint': 'ppt',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
});

const EXTENSION_TO_MIME = Object.freeze({
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  pdf: 'application/pdf',
  txt: 'text/plain',
  log: 'text/plain',
  ini: 'text/plain',
  cfg: 'text/plain',
  conf: 'text/plain',
  md: 'text/markdown',
  markdown: 'text/markdown',
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  html: 'text/html',
  htm: 'text/html',
  css: 'text/css',
  xml: 'application/xml',
  yaml: 'text/yaml',
  yml: 'text/yaml',
  toml: 'application/toml',
  json: 'application/json',
  js: 'text/javascript',
  mjs: 'text/javascript',
  cjs: 'text/javascript',
  jsx: 'text/javascript',
  ts: 'text/typescript',
  tsx: 'text/typescript',
  py: 'text/x-python',
  sh: 'text/x-sh',
  bash: 'text/x-sh',
  zsh: 'text/x-sh',
  ps1: 'text/x-powershell',
  bat: 'text/plain',
  cmd: 'text/plain',
  sql: 'application/sql',
  go: 'text/plain',
  rs: 'text/plain',
  java: 'text/plain',
  kt: 'text/plain',
  c: 'text/plain',
  cpp: 'text/plain',
  cc: 'text/plain',
  h: 'text/plain',
  hpp: 'text/plain',
  cs: 'text/plain',
  rb: 'text/plain',
  php: 'text/plain',
  swift: 'text/plain',
  r: 'text/plain',
  tex: 'text/plain',
  diff: 'text/plain',
  patch: 'text/plain',
  zip: 'application/zip',
  doc: 'application/msword',
  ppt: 'application/vnd.ms-powerpoint',
  xls: 'application/vnd.ms-excel',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
});

function sanitizeRelativePath(rawPath) {
  const cleaned = String(rawPath || '')
    .replace(/\\/g, '/')
    .replace(/\0/g, '')
    .trim();
  if (!cleaned) return '';
  const parts = cleaned
    .split('/')
    .map((part) => part.trim())
    .filter((part) => part && part !== '.' && part !== '..' && !part.includes(':'));
  if (parts.length === 0) return '';
  return parts.join('/').slice(0, 200);
}

function resolveAttachmentType(declaredMime, filename = '') {
  let mime = String(declaredMime || '').toLowerCase().split(';')[0].trim();
  if (mime === 'image/svg+xml') {
    throw new Error(`Unsupported attachment MIME type: ${mime}`);
  }
  if (!ALLOWED_MIME_TYPES[mime]) {
    const extMatch = String(filename || '').toLowerCase().match(/\.([a-z0-9]{1,10})$/);
    if (extMatch && EXTENSION_TO_MIME[extMatch[1]]) {
      mime = EXTENSION_TO_MIME[extMatch[1]];
    }
  }
  const ext = ALLOWED_MIME_TYPES[mime];
  if (!ext) {
    throw new Error(`Unsupported attachment MIME type: ${mime || 'unknown'}`);
  }
  return { mime, ext };
}

function validateAttachmentMetadata({ filename = '', mime = '', size = 0, maxBytes = MAX_DIRECT_ATTACHMENT_BYTES }) {
  const numSize = Number(size);
  if (!Number.isFinite(numSize) || numSize <= 0) {
    throw new Error('Attachment size must be a positive number.');
  }
  if (numSize > maxBytes) {
    throw new Error(`Attachment exceeds ${Math.round(maxBytes / (1024 * 1024))} MB limit.`);
  }
  return resolveAttachmentType(mime, filename);
}

function validateAttachmentBuffer(buffer, declaredMime, filename = '') {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new Error('Attachment payload is empty.');
  }
  if (buffer.length > MAX_ATTACHMENT_BYTES) {
    throw new Error(`Attachment exceeds ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MB limit.`);
  }
  const { mime, ext } = resolveAttachmentType(declaredMime, filename);
  if (mime === 'image/png' && !(buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47)) {
    throw new Error('Invalid PNG header.');
  }
  if (mime === 'image/jpeg' && !(buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff)) {
    throw new Error('Invalid JPEG header.');
  }
  if (mime === 'image/webp' && buffer.subarray(0, 4).toString('ascii') !== 'RIFF') {
    throw new Error('Invalid WebP header.');
  }
  if (mime === 'image/gif' && !buffer.subarray(0, 6).toString('ascii').startsWith('GIF8')) {
    throw new Error('Invalid GIF header.');
  }
  if (mime === 'application/pdf' && buffer.subarray(0, 4).toString('ascii') !== '%PDF') {
    throw new Error('Invalid PDF header.');
  }
  if (ext === 'zip' && !(buffer[0] === 0x50 && buffer[1] === 0x4b && (buffer[2] === 0x03 || buffer[2] === 0x05))) {
    throw new Error('Invalid ZIP header.');
  }
  return { mime, ext };
}

function buildContentDisposition(filename, mime, fallbackId = 'download') {
  const raw = String(filename || fallbackId).replace(/[\r\n"]/g, '_');
  const asciiFallback = raw.replace(/[^\x20-\x7e]/g, '_').replace(/^[_\s.]+$/, '') || String(fallbackId || 'download');
  const encoded = encodeURIComponent(raw).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  const type = String(mime || '').startsWith('image/') ? 'inline' : 'attachment';
  return `${type}; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

function normalizeBlobPublicBaseUrl(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return '';
    return parsed.origin;
  } catch {
    return '';
  }
}

function rewriteBlobPublicUrl(rawUrl, publicBaseUrl) {
  const origin = normalizeBlobPublicBaseUrl(publicBaseUrl);
  if (!origin) return rawUrl;
  try {
    const parsed = new URL(rawUrl);
    return `${origin}${parsed.pathname}${parsed.search}`;
  } catch {
    return rawUrl;
  }
}
function parseStorageConnectionString(connectionString) {
  const parts = {};
  for (const segment of String(connectionString || '').split(';')) {
    const idx = segment.indexOf('=');
    if (idx <= 0) continue;
    const key = segment.slice(0, idx).trim();
    const value = segment.slice(idx + 1).trim();
    if (key) parts[key] = value;
  }
  return {
    accountName: parts.AccountName || '',
    accountKey: parts.AccountKey || '',
  };
}

function escapeOdata(value) {
  return String(value || '').replace(/'/g, "''");
}

function hashKey(value) {
  return crypto.createHash('sha256').update(String(value || ''), 'utf8').digest('hex');
}

const MAX_HOST_PAYLOAD_CHARS = 28000;
// Eight concurrent replies each reserve, stage and promote on the same row.
const SUPER_MASTER_RUN_CAS_ATTEMPTS = 32;

function nextAskRuntimeFence(host, existing, now) {
  const saved = existing.askRuntimeFenceAt || (existing.askRuntimeId ? existing.startedAt : '') || '';
  if (!Object.hasOwn(host, 'askRuntimeId') || !Object.hasOwn(host, 'startedAt') || (!host.askRuntimeId && !saved)) return saved;
  const active = existing.startedAt || '';
  const incoming = host.startedAt || '';
  const highWater = active > saved ? active : saved;
  const sameRuntime = incoming === active && (host.askRuntimeId || '') === (existing.askRuntimeId || '');
  const expired = Date.parse(existing.lastSeenAt) + HOST_ONLINE_TTL_MS <= now;
  if (!sameRuntime && !expired && incoming <= highWater) return null;
  // Keep the high-water mark after a skewed takeover or a legacy rollback.
  return incoming > highWater ? incoming : highWater;
}

function materializeAskReplies(run, committedAt) {
  // Use the store's commit time, never an app timestamp taken before a remote write.
  const promotesReply = run?.results?.some((r) => r.pendingReply?.promote);
  if (!promotesReply && !run?.results?.some((r) => r.pendingAnswerDelivery)) return run;
  const committed = Date.parse(committedAt);
  const deadline = Date.parse(run.deadlineAt);
  const accepted = Number.isFinite(committed) && committed < deadline;
  const results = run.results.map(({ pendingAnswerDelivery, ...r }) => {
    if (pendingAnswerDelivery && committed < deadline + TERMINAL_WINDOW_MS) r.answerDelivery = pendingAnswerDelivery;
    if (!r.pendingReply?.promote) return r;
    const { pendingReply, ...target } = r;
    if (!run.askWaitMode) return accepted ? pendingReply.receipt : target;
    const stages = { ...target.stages, reply: accepted ? 'stored' : 'storage_deadline' };
    if (accepted) stages.storedMs = askElapsed(run, committed);
    return accepted ? { ...pendingReply.receipt, stages,
      ...(target.answerDelivery ? { answerDelivery: target.answerDelivery } : {}) } : { ...target, stages };
  });
  if (!promotesReply || !run.async || results.some((r) => r.status === 'pending')) return { ...run, results };
  return {
    ...run, results,
    status: results.every((r) => r.status === 'ok') ? 'completed' : 'partial',
    completedAt: run.completedAt || committedAt,
  };
}

function sourceScopeCanAdvance(run, hostId, next) {
  if (!run || run.sourceMessageId === next.sourceMessageId) return false;
  const source = run.results.find((r) => r.hostId === hostId);
  return Boolean(source && (source.stages?.dispatch === 'not_sent'
    || source.status === 'ok'
    || ((source.status !== 'pending' || Date.now() >= Date.parse(run.deadlineAt))
      && run.sourceAttempts?.some((a) => a.hostId === hostId && a.terminal))));
}

function serializeSuperMasterRunEntity(record) {
  const entity = {
    partitionKey: 'smr', rowKey: record.runId, sessionId: sanitizeId(record.superMasterSessionId || ''),
    updatedAt: record.updatedAt, payloadJson: '',
  };
  // Leave headroom below Azure's 64 KiB string and 1 MiB entity limits,
  // including the second round of JSON escaping on the wire.
  const fits = (value, limit) => Buffer.byteLength(value, 'utf16le') <= limit
    && Buffer.byteLength(value, 'utf8') <= limit;
  const serialize = () => {
    entity.payloadJson = JSON.stringify(record);
    return fits(entity.payloadJson, 56 * 1024) && fits(JSON.stringify(entity), 256 * 1024);
  };
  if (serialize()) return entity;
  const prefix = (value, limit) => {
    const text = value.slice(0, limit);
    return /[\uD800-\uDBFF]$/.test(text) ? text.slice(0, -1) : text;
  };
  for (const [answerLimit, sourceLimit, errorLimit] of [
    [1200, 120, 240], [800, 80, 240], [400, 40, 240], [120, 16, 120], [2, 0, 80],
  ]) {
    const trim = (r) => ({
      ...r,
      ...(typeof r.answer === 'string' ? { answer: prefix(r.answer, answerLimit) } : {}),
      ...(typeof r.error === 'string' ? { error: prefix(r.error, errorLimit) } : {}),
      ...(Array.isArray(r.sources) ? {
        sources: sourceLimit ? r.sources.map((s) => prefix(s, sourceLimit)).filter(Boolean) : [],
      } : {}),
    });
    if (!Array.isArray(record.results)) break;
    record.results = record.results.map((r) => r.pendingReply?.receipt
      ? { ...trim(r), pendingReply: { ...r.pendingReply, receipt: trim(r.pendingReply.receipt) } }
      : trim(r));
    if (serialize()) return entity;
  }
  throw new Error('Super Master run exceeds storage budget.');
}
const MAX_WORK_ORDER_PAYLOAD_CHARS = 28000;

function fitWorkOrderRecordToBudget(record, maxChars = MAX_WORK_ORDER_PAYLOAD_CHARS) {
  if (!record || JSON.stringify(record).length <= maxChars) return record;
  // handoverSnapshot is already hard-capped at 4,096 UTF-8 bytes and preserved atomically.
  const next = JSON.parse(JSON.stringify(record));
  const trimFields = (roleLimit, previewLimit, promptLimit) => {
    if (next.configSnapshot && next.configSnapshot.nodes && typeof next.configSnapshot.nodes === 'object') {
      for (const snap of Object.values(next.configSnapshot.nodes)) {
        if (snap && typeof snap.rolePrompt === 'string' && snap.rolePrompt.length > roleLimit) {
          snap.rolePrompt = `${snap.rolePrompt.slice(0, roleLimit)}…`;
        }
      }
    }
    if (next.nodes && typeof next.nodes === 'object') {
      for (const n of Object.values(next.nodes)) {
        if (n && typeof n.resultPreview === 'string' && n.resultPreview.length > previewLimit) {
          n.resultPreview = `${n.resultPreview.slice(0, previewLimit)}…`;
        }
      }
    }
    if (typeof next.prompt === 'string' && next.prompt.length > promptLimit) {
      next.prompt = `${next.prompt.slice(0, promptLimit)}…`;
    }
  };
  for (const [rLim, pLim, prLim] of [
    [1200, 1200, 4000],
    [400, 600, 2000],
    [120, 240, 1000],
    [0, 120, 400],
  ]) {
    trimFields(rLim, pLim, prLim);
    if (JSON.stringify(next).length <= maxChars) return next;
  }
  return next;
}

function trimGithubEventsToHostBudget(record, maxChars = MAX_HOST_PAYLOAD_CHARS) {
  // Discard the oldest timeline entries before optional profile inventory or live host state.
  for (let count = 10; count > 0 && JSON.stringify(record).length > maxChars; count--) {
    for (const profile of record.githubAuth.profiles) {
      if (profile.recentEvents?.length !== count) continue;
      if (count === 1) delete profile.recentEvents;
      else profile.recentEvents.shift();
      if (JSON.stringify(record).length <= maxChars) return;
    }
  }
}

function fitHostRecordToBudget(record, maxChars = MAX_HOST_PAYLOAD_CHARS) {
  normalizeHostCopilotQuota(record);
  if (record.controlPlane && Object.hasOwn(record.controlPlane, 'probes')) {
    const { probes: raw, ...controlPlane } = record.controlPlane;
    const probes = sanitizeHostProbes(raw);
    record = { ...record, controlPlane: { ...controlPlane, ...(probes ? { probes } : {}) } };
  }
  if (Object.hasOwn(record, 'githubAuth')) {
    record = { ...record, githubAuth: sanitizeGithubAuth(record.githubAuth) };
    if (JSON.stringify(record).length > maxChars && record.githubAuth) {
      const { profiles } = record.githubAuth;
      trimGithubEventsToHostBudget(record, maxChars);
      while (JSON.stringify(record).length > maxChars && profiles.length) profiles.pop();
      if (JSON.stringify(record).length > maxChars) delete record.githubAuth;
    }
  }
  if (Object.hasOwn(record, 'azureAuth')) {
    record = { ...record, azureAuth: sanitizeAzureAuth(record.azureAuth) };
    // Azure inventory is optional; do not displace live workspace/session state for it.
    if (JSON.stringify(record).length > maxChars && record.azureAuth) {
      record.azureAuth = { ...record.azureAuth, profiles: record.azureAuth.profiles.map((profile) => ({ ...profile, subscriptions: [] })) };
      while (JSON.stringify(record).length > maxChars && record.azureAuth.profiles.length) record.azureAuth.profiles.pop();
      if (JSON.stringify(record).length > maxChars) delete record.azureAuth;
    }
  }
  if (JSON.stringify(record).length <= maxChars) return record;
  if (record.copilotQuota) {
    const { copilotQuota, ...withoutQuota } = record;
    if (JSON.stringify(withoutQuota).length <= maxChars) return withoutQuota;
    record = withoutQuota;
  }

  let next = {
    ...record,
    models: Array.isArray(record.models) ? [...record.models] : [],
    workspaces: Array.isArray(record.workspaces) ? [...record.workspaces] : [],
    workspaceTree: Array.isArray(record.workspaceTree)
      ? record.workspaceTree.map((ws) => ({
        ...ws,
        sessions: Array.isArray(ws.sessions) ? ws.sessions.map((s) => ({ ...s })) : [],
      }))
      : [],
  };

  // Pass 1: progressively trim sessions per workspace
  for (const cap of [12, 8, 5, 3, 1, 0]) {
    if (JSON.stringify(next).length <= maxChars) return next;
    next.workspaceTree = next.workspaceTree.map((ws) => ({
      ...ws,
      title: String(ws.title || '').slice(0, 40),
      path: String(ws.path || '').slice(0, 120),
      sessions: ws.sessions.slice(0, cap).map((s) => ({
        ...s,
        title: String(s.title || '').slice(0, 48),
      })),
    }));
  }

  // Pass 2: drop trailing workspaces if still over budget
  while (next.workspaceTree.length > 0 && JSON.stringify(next).length > maxChars) {
    next.workspaceTree.pop();
  }

  // Pass 3: trim models / workspaces / scheduledTasks / mcpServers lists if still over budget
  while (next.models.length > 0 && JSON.stringify(next).length > maxChars) {
    next.models.pop();
  }
  while (next.workspaces.length > 0 && JSON.stringify(next).length > maxChars) {
    next.workspaces.pop();
  }
  if (Array.isArray(next.scheduledTasks)) {
    next.scheduledTasks = [...next.scheduledTasks];
    while (next.scheduledTasks.length > 0 && JSON.stringify(next).length > maxChars) {
      next.scheduledTasks.pop();
    }
  }
  if (Array.isArray(next.mcpServers)) {
    next.mcpServers = [...next.mcpServers];
    while (next.mcpServers.length > 0 && JSON.stringify(next).length > maxChars) {
      next.mcpServers.pop();
    }
  }
  if (Array.isArray(next.turnActivity) && JSON.stringify(next).length > maxChars) {
    next.turnActivity = [...next.turnActivity];
    while (next.turnActivity.length && JSON.stringify(next).length > maxChars) next.turnActivity.pop();
  }
  if (next.turnInventory && JSON.stringify(next).length > maxChars) next.turnInventory = null;

  return next;
}

const MAX_WORK_ORDER_LIST_SUMMARY_CHARS = 12000;
const WORK_ORDER_BLOB_READ_CONCURRENCY = 16;
const WORK_ORDER_INBOX_PR_IDENTITY_VERSION = LEDGER_EVIDENCE_VERSION;

function truncateSummaryText(value, maxChars) {
  if (typeof value !== 'string') return '';
  return value.length <= maxChars ? value : value.slice(0, maxChars);
}

function compactPrIdentity(source) {
  const { repo, prNumber, prUrl } = source || {};
  return {
    ...(repo != null ? { repo: typeof repo === 'string' ? repo.trim().toLowerCase() : repo } : {}),
    ...(prNumber != null ? { prNumber } : {}),
    ...(prUrl != null ? { prUrl } : {}),
  };
}

function buildWorkOrderListSummary(record) {
  if (!record || typeof record !== 'object') return record;
  const nodes = record.nodes && typeof record.nodes === 'object' ? record.nodes : {};
  const compactNodes = {};
  for (const [k, node] of Object.entries(nodes)) {
    if (!node || typeof node !== 'object') continue;
    compactNodes[k] = {
      ...(node.hostId ? { hostId: node.hostId } : {}),
      ...(node.displayName ? { displayName: truncateSummaryText(node.displayName, 80) } : {}),
      ...(node.workspaceTitle ? { workspaceTitle: truncateSummaryText(node.workspaceTitle, 120) } : {}),
      ...(node.workspaceId ? { workspaceId: node.workspaceId } : {}),
      ...(node.execSessionId ? { execSessionId: node.execSessionId } : {}),
      ...(node.status ? { status: node.status } : {}),
      ...(node.timedOut === true ? { timedOut: true } : {}),
      ...(Number.isFinite(Number(node.attempt)) ? { attempt: Number(node.attempt) } : {}),
      ...(node.startedAt ? { startedAt: node.startedAt } : {}),
      ...(node.completedAt ? { completedAt: node.completedAt } : {}),
      ...(node.finishedAt ? { finishedAt: node.finishedAt } : {}),
      ...(node.error ? { error: truncateSummaryText(node.error, 300) } : {}),
      ...(node.resultPreview ? { resultPreview: truncateSummaryText(node.resultPreview, 300) } : {}),
      ...(node.latestAppendPreview ? { latestAppendPreview: truncateSummaryText(node.latestAppendPreview, 300) } : {}),
    };
  }
  const targets = Array.isArray(record.targets) ? record.targets.map((target) => ({
    ...(target?.hostId ? { hostId: target.hostId } : {}),
    ...(target?.workspaceId ? { workspaceId: target.workspaceId } : {}),
    ...(target?.sessionId ? { sessionId: target.sessionId } : {}),
    ...(target?.status ? { status: target.status } : {}),
    ...(target?.summary ? { summary: truncateSummaryText(target.summary, 300) } : {}),
  })) : [];
  const appends = Array.isArray(record.appends) ? record.appends.map((append) => ({
    ...(append?.appendId ? { appendId: append.appendId } : {}),
    ...(append?.status ? { status: append.status } : {}),
    ...(append?.timedOut === true ? { timedOut: true } : {}),
    ...(append?.isolatedFailure ? { isolatedFailure: true } : {}),
    ...(append?.createdAt ? { createdAt: append.createdAt } : {}),
    ...(append?.startedAt ? { startedAt: append.startedAt } : {}),
    ...(append?.completedAt ? { completedAt: append.completedAt } : {}),
    ...(append?.finishedAt ? { finishedAt: append.finishedAt } : {}),
    ...(append?.error ? { error: truncateSummaryText(append.error, 300) } : {}),
    ...(append?.deliveryEvidence && !append.isolatedFailure
      ? { deliveryEvidence: compactPrIdentity(append.deliveryEvidence) } : {}),
  })) : [];
  const cfg = record.configSnapshot && typeof record.configSnapshot === 'object' ? record.configSnapshot : null;
  const compactCfgNodes = cfg && cfg.nodes && typeof cfg.nodes === 'object'
    ? Object.fromEntries(Object.entries(cfg.nodes).map(([k, n]) => [k, {
      ...(n?.hostId ? { hostId: n.hostId } : {}),
      ...(n?.workspaceId ? { workspaceId: n.workspaceId } : {}),
    }]))
    : undefined;
  const compactCfg = cfg ? {
    ...(cfg.projectRepo ? { projectRepo: cfg.projectRepo } : {}),
    ...(cfg.deliveryContract?.state === 'pr_merged'
      ? { deliveryContract: { state: 'pr_merged', ...compactPrIdentity(cfg.deliveryContract) } } : {}),
    ...(cfg.executionMode ? { executionMode: cfg.executionMode } : {}),
    ...(cfg.timeoutMs !== undefined ? { timeoutMs: cfg.timeoutMs } : {}),
    ...(cfg.taskType ? { taskType: cfg.taskType } : {}),
    ...(compactCfgNodes ? { nodes: compactCfgNodes } : {}),
  } : undefined;
  const verificationHistory = Array.isArray(record.verificationHistory)
    ? record.verificationHistory.slice(-5).map((entry) => ({
      ...(entry?.verdict ? { verdict: entry.verdict } : {}),
      ...(entry?.status ? { status: entry.status } : {}),
      ...(entry?.at ? { at: entry.at } : {}),
      ...(entry?.createdAt ? { createdAt: entry.createdAt } : {}),
      ...(entry?.attempt !== undefined ? { attempt: entry.attempt } : {}),
      ...(entry?.verificationRunId ? { verificationRunId: entry.verificationRunId } : {}),
      ...(entry?.reason ? { reason: truncateSummaryText(entry.reason, 200) } : {}),
      ...(entry?.evidence ? { evidence: truncateSummaryText(entry.evidence, 200) } : {}),
    }))
    : [];
  const humanDecisions = Array.isArray(record.humanDecisions)
    ? record.humanDecisions.slice(-10).map((d) => ({
      ...(d?.id ? { id: d.id } : {}),
      ...(d?.action ? { action: d.action } : {}),
      ...(d?.status ? { status: d.status } : {}),
      ...(d?.source ? { source: d.source } : {}),
      ...(d?.memberId ? { memberId: d.memberId } : {}),
      ...(d?.fingerprint ? { fingerprint: d.fingerprint } : {}),
      ...(d?.note ? { note: truncateSummaryText(d.note, 200) } : {}),
      ...(d?.deliveryStatus ? { deliveryStatus: d.deliveryStatus } : {}),
      ...(d?.verificationRunId ? { verificationRunId: d.verificationRunId } : {}),
      ...(d?.headSha ? { headSha: d.headSha } : {}),
      ...(d?.reviewedFailureAt ? { reviewedFailureAt: d.reviewedFailureAt } : {}),
      ...(d?.reviewedUpdatedAt ? { reviewedUpdatedAt: d.reviewedUpdatedAt } : {}),
      ...(d?.reviewedDecisionVersion !== undefined ? { reviewedDecisionVersion: d.reviewedDecisionVersion } : {}),
    }))
    : [];
  const acceptanceCriteria = Array.isArray(record.acceptanceCriteria)
    ? record.acceptanceCriteria.slice(0, 12).map((item) => (
      typeof item === 'string' ? truncateSummaryText(item, 200) : item
    ))
    : [];
  const summary = {
    workOrderId: record.workOrderId,
    roomId: record.roomId,
    ...(record.projectId ? { projectId: record.projectId } : {}),
    inboxPrIdentityVersion: WORK_ORDER_INBOX_PR_IDENTITY_VERSION,
    ledgerEvidence: ledgerEvidenceFor(record),
    ...(record.dependencyState ? { dependencyState: {
      status: record.dependencyState.status, reason: ledgerExcerpt(record.dependencyState.reason),
    } } : {}),
    ...compactPrIdentity(record),
    ...(record.verificationPrecheck?.prReady ? { verificationPrecheck: {
      prReady: compactPrIdentity(record.verificationPrecheck.prReady),
    } } : {}),
    ...(record.acceptedDelivery ? { acceptedDelivery: {
      ...compactPrIdentity(record.acceptedDelivery),
      ...(record.acceptedDelivery.precheck?.prReady
        ? { precheck: { prReady: compactPrIdentity(record.acceptedDelivery.precheck.prReady) } } : {}),
    } } : {}),
    ...(record.ownerKind ? { ownerKind: record.ownerKind } : {}),
    ...(record.createdBy?.memberId ? { createdBy: { memberId: record.createdBy.memberId } } : {}),
    ...(record.title ? { title: truncateSummaryText(record.title, 240) } : {}),
    ...(record.status ? { status: record.status } : {}),
    ...(record.timedOut === true ? { timedOut: true } : {}),
    ...(record.executionMode ? { executionMode: record.executionMode } : {}),
    ...(record.taskType ? { taskType: record.taskType } : {}),
    ...(record.sessionRole ? { sessionRole: record.sessionRole } : {}),
    ...(record.internal === true ? { internal: true } : {}),
    ...(record.recoveredFromSession === true ? { recoveredFromSession: true } : {}),
    ...(record.createdAt ? { createdAt: record.createdAt } : {}),
    ...(record.updatedAt ? { updatedAt: record.updatedAt } : {}),
    ...(record.startedAt ? { startedAt: record.startedAt } : {}),
    ...(record.completedAt ? { completedAt: record.completedAt } : {}),
    ...(record.finishedAt ? { finishedAt: record.finishedAt } : {}),
    ...(record.lastProgressAt ? { lastProgressAt: record.lastProgressAt } : {}),
    ...(record.stoppedAt ? { stoppedAt: record.stoppedAt } : {}),
    ...(record.closed === true ? { closed: true } : {}),
    ...(record.closedAt ? { closedAt: record.closedAt } : {}),
    ...(record.archivedAt ? { archivedAt: record.archivedAt } : {}),
    ...(record.cancelledAt ? { cancelledAt: record.cancelledAt } : {}),
    ...(record.revokedAt ? { revokedAt: record.revokedAt } : {}),
    ...(record.supersededAt ? { supersededAt: record.supersededAt } : {}),
    ...(record.supersededBy ? { supersededBy: record.supersededBy } : {}),
    ...(record.supersededByWorkOrderId ? { supersededByWorkOrderId: record.supersededByWorkOrderId } : {}),
    ...(record.dispatchedBySuperMasterSessionId ? { dispatchedBySuperMasterSessionId: record.dispatchedBySuperMasterSessionId } : {}),
    ...(record.dispatchKey ? { dispatchKey: record.dispatchKey } : {}),
    ...(record.continuationOf ? { continuationOf: record.continuationOf } : {}),
    ...(record.continuationReservation ? { continuationReservation: record.continuationReservation } : {}),
    ...(record.continuationDispatchPending === true ? { continuationDispatchPending: true } : {}),
    ...(record.pivotRoot ? { pivotRoot: record.pivotRoot } : {}),
    ...(record.timeoutMs !== undefined ? { timeoutMs: record.timeoutMs } : {}),
    ...(record.timeoutContinuation ? { timeoutContinuation: record.timeoutContinuation } : {}),
    ...(record.attemptCount !== undefined ? { attemptCount: record.attemptCount } : {}),
    ...(record.batchAttempt !== undefined ? { batchAttempt: record.batchAttempt } : {}),
    ...(record.targetHostId ? { targetHostId: record.targetHostId } : {}),
    ...(record.targetWorkspaceId ? { targetWorkspaceId: record.targetWorkspaceId } : {}),
    ...(Array.isArray(record.targetHostIds) && record.targetHostIds.length ? { targetHostIds: record.targetHostIds } : {}),
    ...(record.targetDisplayName ? { targetDisplayName: truncateSummaryText(record.targetDisplayName, 80) } : {}),
    ...(record.verifierHostId ? { verifierHostId: record.verifierHostId } : {}),
    ...(record.verifierSessionId ? { verifierSessionId: record.verifierSessionId } : {}),
    ...(record.projectRepo ? { projectRepo: record.projectRepo } : {}),
    ...(targets.length ? { targets } : {}),
    ...(Object.keys(compactNodes).length ? { nodes: compactNodes } : {}),
    ...(appends.length ? { appends } : {}),
    ...(compactCfg ? { configSnapshot: compactCfg } : {}),
    ...(record.resultPreview ? { resultPreview: truncateSummaryText(record.resultPreview, 2000) } : {}),
    ...(record.summary ? { summary: truncateSummaryText(record.summary, 2000) } : {}),
    ...(record.error ? { error: truncateSummaryText(record.error, 400) } : {}),
    ...(record.verificationStatus ? { verificationStatus: record.verificationStatus } : {}),
    ...(record.verificationStrategy ? { verificationStrategy: record.verificationStrategy } : {}),
    ...(record.verificationFallbackReason ? { verificationFallbackReason: record.verificationFallbackReason } : {}),
    ...(record.verificationAttempts !== undefined ? { verificationAttempts: record.verificationAttempts } : {}),
    ...(record.verifiedAt ? { verifiedAt: record.verifiedAt } : {}),
    ...(record.verificationRunId ? { verificationRunId: record.verificationRunId } : {}),
    ...(record.verificationDeliveryKey ? { verificationDeliveryKey: record.verificationDeliveryKey } : {}),
    ...(record.verificationReworkPending === true ? { verificationReworkPending: true } : {}),
    ...(record.verificationAlertPending === true ? { verificationAlertPending: true } : {}),
    ...(record.verificationAutoRestartPending === true ? { verificationAutoRestartPending: true } : {}),
    ...(record.verificationStartedAt ? { verificationStartedAt: record.verificationStartedAt } : {}),
    ...(record.verificationDispatchedAt ? { verificationDispatchedAt: record.verificationDispatchedAt } : {}),
    ...(record.verificationLastProgressAt ? { verificationLastProgressAt: record.verificationLastProgressAt } : {}),
    ...(record.verificationEvidence ? { verificationEvidence: truncateSummaryText(record.verificationEvidence, 2000) } : {}),
    ...(record.reviewMetrics ? { reviewMetrics: record.reviewMetrics } : {}),
    ...(verificationHistory.length ? { verificationHistory } : {}),
    ...(record.triageState ? { triageState: record.triageState } : {}),
    ...(record.triageReason ? { triageReason: truncateSummaryText(record.triageReason, 240) } : {}),
    ...(record.lastTriagedAt ? { lastTriagedAt: record.lastTriagedAt } : {}),
    ...(record.triageWakeCount !== undefined ? { triageWakeCount: record.triageWakeCount } : {}),
    ...(record.triageAttempts !== undefined ? { triageAttempts: record.triageAttempts } : {}),
    ...(record.maxTriageAttempts !== undefined ? { maxTriageAttempts: record.maxTriageAttempts } : {}),
    ...(record.triageParentHandbackAttempt !== undefined ? { triageParentHandbackAttempt: record.triageParentHandbackAttempt } : {}),
    ...(record.triageParentDelivery ? { triageParentDelivery: record.triageParentDelivery } : {}),
    ...(record.handoffRecovery ? { handoffRecovery: record.handoffRecovery } : {}),
    ...(Object.hasOwn(record, 'triageParentHandbackLeaseUntil') ? { triageParentHandbackLeaseUntil: record.triageParentHandbackLeaseUntil } : {}),
    ...(Object.hasOwn(record, 'escalationTier') ? { escalationTier: record.escalationTier } : {}),
    ...(record.escalationMeta ? { escalationMeta: record.escalationMeta } : {}),
    ...(record.pendingHumanApproval === true ? { pendingHumanApproval: true } : {}),
    ...(record.pendingApproval === true ? { pendingApproval: true } : {}),
    ...(hasBlockedHumanDecision(record.blockedAsWork) ? { blockedAsWork: { state: 'awaiting_human_decision' } } : {}),
    ...(record.mergeState ? { mergeState: {
      status: record.mergeState.status, code: record.mergeState.code, verificationRunId: record.mergeState.verificationRunId,
      provider: record.mergeState.provider, headSha: record.mergeState.headSha, deliveryKey: record.mergeState.deliveryKey,
      reviewerVerified: record.mergeState.reviewerVerified,
      reviewedHeadSha: record.mergeState.reviewedHeadSha,
      ...compactPrIdentity(record.mergeState),
      mergedAt: record.mergeState.mergedAt,
      ...(record.mergeState.reconciliation?.externalGeneration
        ? { reconciliation: { externalGeneration: record.mergeState.reconciliation.externalGeneration } } : {}),
    } } : {}),
    ...(record.humanAckAt ? { humanAckAt: record.humanAckAt } : {}),
    ...(record.humanAckNote ? { humanAckNote: truncateSummaryText(record.humanAckNote, 200) } : {}),
    ...(record.humanResolvedAt ? { humanResolvedAt: record.humanResolvedAt } : {}),
    ...(record.resolutionNote ? { resolutionNote: truncateSummaryText(record.resolutionNote, 200) } : {}),
    ...(record.humanApprovedAt ? { humanApprovedAt: record.humanApprovedAt } : {}),
    ...(record.approvalNote ? { approvalNote: truncateSummaryText(record.approvalNote, 200) } : {}),
    ...(record.approvedHeadSha ? { approvedHeadSha: record.approvedHeadSha } : {}),
    ...(record.headSha ? { headSha: record.headSha } : {}),
    ...(record.humanDecisionVersion !== undefined ? { humanDecisionVersion: record.humanDecisionVersion } : {}),
    ...(humanDecisions.length ? { humanDecisions } : {}),
    ...(record.failureReferenceAt ? { failureReferenceAt: record.failureReferenceAt } : {}),
    ...(record.autoArchivedReason ? { autoArchivedReason: record.autoArchivedReason } : {}),
    ...(record.automationMeta ? { automationMeta: record.automationMeta } : {}),
    ...(acceptanceCriteria.length ? { acceptanceCriteria } : {}),
    ...(record.releaseStatus ? { releaseStatus: record.releaseStatus } : {}),
    ...(record.releaseEvidence ? { releaseEvidence: record.releaseEvidence } : {}),
    ...(record.deliveryEvidence ? { deliveryEvidence: record.deliveryEvidence } : {}),
    ...(record.handoverSnapshot && typeof record.handoverSnapshot === 'object' ? { handoverSnapshot: record.handoverSnapshot } : {}),
    ...(record.handoverSnapshotLastRejection && typeof record.handoverSnapshotLastRejection === 'object'
      ? { handoverSnapshotLastRejection: record.handoverSnapshotLastRejection } : {}),
    ...(Array.isArray(record.handoverSnapshotSeenEventIds) && record.handoverSnapshotSeenEventIds.length
      ? { handoverSnapshotSeenEventIds: record.handoverSnapshotSeenEventIds.slice(-32) } : {}),
  };
  for (const key of ['releaseEvidence', 'deliveryEvidence']) {
    const evidence = summary[key];
    if (evidence?.repo != null) summary[key] = { ...evidence, ...compactPrIdentity(evidence) };
  }
  const merged = summary.releaseStatus?.merged;
  if (merged?.repo != null) summary.releaseStatus = {
    ...summary.releaseStatus, merged: { ...merged, ...compactPrIdentity(merged) },
  };
  return summary;
}

function serializeWorkOrderListSummary(record) {
  const raw = JSON.stringify(buildWorkOrderListSummary(record));
  return raw.length <= MAX_WORK_ORDER_LIST_SUMMARY_CHARS ? raw : '';
}

async function mapWithConcurrency(items, concurrency, mapper) {
  if (!items.length) return [];
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const results = new Array(items.length);
  let cursor = 0;
  await Promise.all(Array.from({ length: limit }, async () => {
    while (true) {
      const idx = cursor;
      cursor += 1;
      if (idx >= items.length) break;
      results[idx] = await mapper(items[idx], idx);
    }
  }));
  return results;
}

function sanitizeHiddenWorkspaces(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [memberKey, list] of Object.entries(raw)) {
    const mid = sanitizeId(memberKey);
    if (!mid || !Array.isArray(list)) continue;
    const cleaned = Array.from(new Set(list.map((id) => String(id || '').trim().slice(0, 80)).filter(Boolean)));
    if (cleaned.length > 0) out[mid] = cleaned.slice(0, 50);
  }

  return out;
}

function normalizeReplyToMeta(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const messageId = sanitizeId(raw.messageId);
  if (!messageId) return null;
  const roleRaw = String(raw.role || '').trim().toLowerCase();
  const role = ['user', 'assistant', 'system'].includes(roleRaw) ? roleRaw : roleRaw.slice(0, 20);
  const senderName = String(raw.senderName || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  const snippet = String(raw.snippet || '').replace(/\s+/g, ' ').trim().slice(0, 280);
  return {
    messageId,
    role,
    senderName,
    snippet,
  };
}

const NATIVE_COMPACTION_REASON = 'native_sdk_compaction';

function normalizeNativeCompaction(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const stats = {};
  for (const key of ['count', 'failedCount', 'preCompactionTokens', 'postCompactionTokens', 'tokensRemoved', 'messagesRemoved']) {
    if (Number.isSafeInteger(raw[key]) && raw[key] > 0) stats[key] = raw[key];
  }
  return stats.count || stats.failedCount ? stats : null;
}

function normalizeCompactMeta(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const reason = typeof raw.reason === 'string' ? raw.reason.slice(0, 40) : '';
  const stats = raw.native === true && reason === NATIVE_COMPACTION_REASON ? normalizeNativeCompaction(raw) : null;
  return {
    ...(Number.isSafeInteger(raw.runnerEpoch) && raw.runnerEpoch > 0 ? { runnerEpoch: raw.runnerEpoch } : {}),
    ...(reason ? { reason } : {}),
    ...(stats ? { native: true, ...stats, ...(stats.failedCount ? { failed: true } : {}) } : {}),
  };
}

async function rolloverSuperMasterSession(store, sessionId, handoverSummary, options = {}) {
  const { boundHandoverText, HANDOVER_BYTES } = require('./superMasterHandover');
  const { hasSuperMasterPhaseQueueWork } = require('./superMaster');
  const force = Boolean(options && options.force === true);
  const carryQueue = options?.carryQueue === true;
  const sanitizeCarriedTurns = typeof options?.sanitizeCarriedTurns === 'function' ? options.sanitizeCarriedTurns : null;
  const fallbackCarriedTurns = force && Array.isArray(options?.carriedTurns) ? options.carriedTurns : [];
  const { session: previous, result: retiredState } = await store.mutateSession(sessionId, (latest) => {
    if (!latest.isSuperMaster || ['super_master_verifier', 'super_master_lead_triage'].includes(latest.sessionRole)
      || latest.kind === 'room' || latest.workOrderId || latest.targetWorkOrderId) {
      throw new Error('Only a primary Super Master session can roll over.');
    }
    if (latest.nextSessionId || latest.rolloverTargetId) return { abort: true };
    if (!force && (latest.archivedAt || hasSuperMasterPhaseQueueWork(latest)
      || (options.leaseToken && (latest.superMasterLease?.token !== options.leaseToken
        || latest.superMasterLease.expiresAt <= Date.now())))) return { abort: true };
    const targetId = `s_${crypto.randomBytes(8).toString('hex')}`;
    const boundCarried = force
      ? (sanitizeCarriedTurns
        ? (carryQueue ? sanitizeCarriedTurns(latest.queuedTurns || [], targetId) : [])
        : fallbackCarriedTurns.map((item) => ({ ...item, sessionId: targetId })))
      : [];
    const captured = force ? {
      hostId: latest.hostId || '',
      superMasterActiveTurns: latest.superMasterActiveTurns ? { ...latest.superMasterActiveTurns } : {},
      queueActiveTurns: latest.queueActiveTurns ? { ...latest.queueActiveTurns } : {},
      queueOutbox: Array.isArray(latest.queueOutbox) ? [...latest.queueOutbox] : [],
      queueDispatch: latest.queueDispatch ? { ...latest.queueDispatch } : null,
      priorQueueCount: Array.isArray(latest.queuedTurns) ? latest.queuedTurns.length : 0,
    } : null;
    return {
      patch: {
        rolloverTargetId: targetId,
        rolloverSummary: boundHandoverText(handoverSummary, HANDOVER_BYTES),
        rolloverRecentOffset: options.handoverRecentOffset ?? null,
        ...(options.automaticReason ? { automaticRolloverReason: options.automaticReason } : {}),
        ...(force ? {
          rolloverForce: true,
          rolloverCarriedTurns: boundCarried,
          queuedTurns: [],
          queueActiveTurns: {},
          queueOutbox: [],
          queueDispatch: null,
          queuePaused: null,
          queueEditLock: null,
          queueError: '',
          queueVersion: Number(latest.queueVersion || 0) + 1,
          superMasterActiveTurns: {},
          nativeContextSessionId: '',
          nativeContextNeedsCheckpoint: false,
        } : {}),
      },
      result: captured,
    };
  });
  if (!previous) throw new Error('Super Master session not found.');
  const targetId = previous.nextSessionId || previous.rolloverTargetId;
  if (!targetId) return null;
  // The intent lives on the old row so a failed create/archive can resume without a second successor.
  let session = await store.getSession(targetId);
  if (!session) {
    const configKeys = ['memberId', 'hostId', 'title', 'agentType', 'workspaceKey', 'workspaceId',
      'workspaceTitle', 'workspacePath', 'preferredModel', 'allowPeerMessages', 'blockedPeerSessionIds',
      'azureContext', 'chatPreferences'];
    const config = Object.fromEntries(configKeys.filter((key) => previous[key] !== undefined).map((key) => [key, previous[key]]));
    const effectiveCarried = Array.isArray(previous.rolloverCarriedTurns) && previous.rolloverCarriedTurns.length > 0
      ? previous.rolloverCarriedTurns.map((item) => ({ ...item, sessionId: targetId }))
      : [];
    session = await store.createSession({
      ...config, sessionId: targetId, isSuperMaster: true, sessionRole: 'super_master',
      previousSessionId: previous.sessionId, handoverSummary: previous.rolloverSummary || handoverSummary,
      handoverRecentOffset: previous.rolloverRecentOffset,
      ...(effectiveCarried.length > 0 ? { queuedTurns: effectiveCarried } : {}),
      ifNotExists: true,
    });
  }
  if (session.previousSessionId !== previous.sessionId || session.memberId !== previous.memberId) {
    throw new Error('Super Master successor lineage does not match the rollover intent.');
  }
  const reason = previous.automaticRolloverReason;
  if (reason || (options.phaseNotice && !previous.rolloverForce)) {
    await store.appendMessage(targetId, {
      messageId: `m_phase_${targetId}`, role: 'system', senderType: 'system', senderName: '系统提示',
      content: reason ? 'Hub 已自动开启新阶段，携带近期摘要与待办；旧阶段仍可回看。'
        : '已开启新阶段，携带近期摘要与待办；旧阶段仍可回看。',
      resetMeta: { previousSessionId: sessionId, ...(reason ? { automatic: true, reason } : {}) },
    }, { insertOnly: true });
  }
  if (previous.archivedAt && previous.nextSessionId === targetId) {
    return { session, previousSession: previous, ...(retiredState ? { retiredState } : {}) };
  }
  const archived = await store.updateSession(sessionId, {
    archivedAt: previous.archivedAt || new Date().toISOString(), nextSessionId: targetId,
    rolloverSummary: '', rolloverRecentOffset: null, rolloverCarriedTurns: [], rolloverForce: false, superMasterActiveTurns: {},
  });
  return { session, previousSession: archived, ...(retiredState ? { retiredState } : {}) };
}

function buildStoredHandover(previousSessionId, summary, recentOffset) {
  const { boundHandoverText, HANDOVER_BYTES, pendingBrief } = require('./superMasterHandover');
  const handoverSummary = boundHandoverText(summary, HANDOVER_BYTES);
  return {
    handoverSummary,
    ...(sanitizeId(previousSessionId) && Number.isSafeInteger(recentOffset) && recentOffset > 0 && recentOffset < handoverSummary.length
      ? { handoverRecentOffset: recentOffset, handoverBrief: pendingBrief(sanitizeId(previousSessionId)) } : {}),
  };
}

const ROOM_BATCH_SWEEP_ROW = { partitionKey: 'maintenance', rowKey: 'room-batch-sweep' };

function planRoomBatchSweepClaim(cursor, nowMs, { notBefore = 0, retryReady = false, nextScanAt = notBefore,
  baseRetryOnly = false } = {}) {
  if (notBefore > nowMs && (!baseRetryOnly || !retryReady)) return false;
  if (!baseRetryOnly) return { cursor };
  return cursor?.baseRetries?.length ? { cursor, nextScanAt } : false;
}
const QUEUE_OUTBOX_CLEANUP_ROW = { partitionKey: 'maintenance', rowKey: 'queue-outbox-cleanup' };
const POST_MERGE_DEPLOY_ROW = { partitionKey: 'maintenance', rowKey: 'post-merge-deploy' };
const WATCH_BATCH_PARTITION = 'watch-batch';
const MAX_WATCH_BATCH_RECORDS = 8;
const INTERNAL_SUPER_MASTER_ROLES = ['super_master_verifier', 'super_master_lead_triage', ROUTED_FOLLOWUP_ROLE];

function watchBatchProperties(batches) {
  if (batches.length > MAX_WATCH_BATCH_RECORDS) throw new RangeError('Too many WatchBatch records.');
  return Object.fromEntries(batches.map((batch, index) => {
    const json = JSON.stringify(batch);
    if (json.length > 28_000) throw new RangeError('WatchBatch exceeds its storage budget.');
    return [`batch${index}`, json];
  }));
}

function dispatchAddress(roomId, dispatchKey, leaseId) {
  const rid = sanitizeId(roomId);
  const hash = crypto.createHash('sha256').update(JSON.stringify([rid, String(dispatchKey || '')])).digest('hex');
  // Only executor claims need to commit in the order's partition. "!" cannot start a sanitized order ID.
  return leaseId ? { partitionKey: `wo_${rid}`, rowKey: `!${hash}` } : { partitionKey: 'wo_dispatch', rowKey: hash };
}

function currentExecutor(record, orderId, lease) {
  return record?.workOrderId === orderId && record.leaseId === lease.leaseId
    && (lease.release ? record.committed === true : !record.committed && Date.now() <= lease.expiresAt);
}

function sweepMemoryPage(records, idField, afterId, limit) {
  return records.filter((row) => row[idField] > afterId)
    .sort((a, b) => a[idField] < b[idField] ? -1 : a[idField] > b[idField] ? 1 : 0)
    .slice(0, limit);
}

async function* sweepTableRows(table, filter, afterId, limit, abortSignal) {
  const iterator = table.listEntities({
    queryOptions: { filter: `${filter} and RowKey gt '${escapeOdata(afterId)}'` },
    abortSignal,
  }).byPage({ maxPageSize: limit });
  for await (const page of iterator) yield* page;
}

// Observe committed storage operations, shared by both adapters and all API entry points.
function observeCommittedOperations(Store, { skipMutateSuperMasterRun = false } = {}) {
  for (const method of ['createWorkOrder', 'mutateWorkOrder', 'saveSuperMasterRun', 'mutateSuperMasterRun', 'upsertHost']) {
    if (skipMutateSuperMasterRun && method === 'mutateSuperMasterRun') continue;
    const original = Store.prototype[method];
    Store.prototype[method] = async function (...args) {
      let before;
      if (method === 'mutateWorkOrder' || method === 'mutateSuperMasterRun') {
        const index = method === 'mutateWorkOrder' ? 2 : 1;
        const mutate = args[index];
        args[index] = (current) => { before = structuredClone(current); return mutate(current); };
      }
      const result = await original.apply(this, args);
      try {
        if (method === 'createWorkOrder' || method === 'mutateWorkOrder') {
          await anomalyInbox.recordWorkOrder(this, before, method === 'createWorkOrder' ? result : result.workOrder);
        } else if (method === 'upsertHost') {
          const host = args[0];
          const update = host.updateStatus || {};
          if (['failed', 'error', 'rolled-back', 'deferred', 'deferred-busy'].includes(update.lastResult || update.state || update.status)) {
            await anomalyInbox.recordAnomaly(this, {
              category: 'host_upgrade_issue', source: 'heartbeat', hostId: host.hostId,
              message: `Host upgrade ${update.lastResult || update.state || update.status}`,
              sample: update.lastError || update.error || update.reason,
            });
          }
        } else if (result && !result.askWaitMode) {
          const failed = (result.results || []).filter((r) => ['error', 'failed', 'timeout', 'timed_out'].includes(r.status));
          const oldFailures = new Set((before?.results || []).map((r) => `${r.hostId}:${r.status}`));
          this._observedAskFailures ||= new Map();
          const observed = this._observedAskFailures.get(result.runId) || new Set();
          this._observedAskFailures.set(result.runId, observed);
          if (this._observedAskFailures.size > 500) this._observedAskFailures.delete(this._observedAskFailures.keys().next().value);
          for (const failure of failed) {
            const key = `${failure.hostId}:${failure.status}`;
            if (oldFailures.has(key) || observed.has(key)) continue;
            observed.add(key);
            await anomalyInbox.recordAnomaly(this, {
              category: 'ask_agents_error', source: 'ask_agents', memberId: result.memberId,
              hostId: failure.hostId, sessionId: result.superMasterSessionId,
              message: `ask_agents ${failure.status}`,
            });
          }
        }
      } catch {}
      return result;
    };
  }
}

module.exports = {
  hasPendingLeaseFence, pendingTurnDigest, precedesRunnerEpoch, canReclaimUnsentTurn,
  wakeCheckpointGuard, invalidateWakeCheckpoint, pendingLeaseCompare,
  omitLegacyHostLimits, readPersistedHost, readHostCordon, nextHostCordon, updateHostLag, sanitizeHostCapabilities, sanitizeHostProbes,
  superMasterMemoryPartition, TABLES, BLOB_CONTAINER, MAX_ATTACHMENT_BYTES, MAX_DIRECT_ATTACHMENT_BYTES,
  messagePage, contextPressurePatch, messageResetMeta, sanitizeRecoveryMeta, messageExecutionMeta,
  ALLOWED_MIME_TYPES, EXTENSION_TO_MIME, sanitizeRelativePath, resolveAttachmentType,
  validateAttachmentMetadata, validateAttachmentBuffer, buildContentDisposition,
  normalizeBlobPublicBaseUrl, rewriteBlobPublicUrl, parseStorageConnectionString, escapeOdata, hashKey,
  MAX_HOST_PAYLOAD_CHARS, SUPER_MASTER_RUN_CAS_ATTEMPTS,
  nextAskRuntimeFence, materializeAskReplies, sourceScopeCanAdvance, serializeSuperMasterRunEntity,
  fitWorkOrderRecordToBudget, fitHostRecordToBudget, trimGithubEventsToHostBudget, WORK_ORDER_BLOB_READ_CONCURRENCY,
  WORK_ORDER_INBOX_PR_IDENTITY_VERSION, buildWorkOrderListSummary, serializeWorkOrderListSummary, mapWithConcurrency,
  sanitizeHiddenWorkspaces, normalizeReplyToMeta, normalizeCompactMeta, normalizeNativeCompaction, NATIVE_COMPACTION_REASON,
  rolloverSuperMasterSession, buildStoredHandover,
  ROOM_BATCH_SWEEP_ROW, planRoomBatchSweepClaim, QUEUE_OUTBOX_CLEANUP_ROW, POST_MERGE_DEPLOY_ROW,
  WATCH_BATCH_PARTITION, MAX_WATCH_BATCH_RECORDS, INTERNAL_SUPER_MASTER_ROLES, watchBatchProperties,
  dispatchAddress, currentExecutor, sweepMemoryPage, sweepTableRows, observeCommittedOperations,
};

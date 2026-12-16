'use strict';

const { isDeployed, allowDevDefaults } = require('./deploymentEnvironment');
const crypto = require('node:crypto');
const { sanitizeId, ROUTED_FOLLOWUP_ROLE } = require('./protocol');
const { sanitizeAzureAuth, sanitizeAzureConfig } = require('./azureAuth');
const azureOperations = require('./azureOperations');
const { sanitizeGithubAuth, sanitizeGithubConfig, sanitizeStoredGithubConfig, githubConfigForStorage } = require('./githubAuth');
const githubOperations = require('./githubOperations');
const copilotAuthOperations = require('./copilotAuthOperations');
const issueLinks = require('./workOrderIssueLinks');
const { HOST_ONLINE_TTL_MS, normalizeHostCapacity, normalizeStoredHostTelemetry } = require('./hostCapacity');
const anomalyInbox = require('./anomalyInbox');
const { roomSweepSignal, roomSweepStorageOptions } = require('./roomSweepDeadline');
const { askElapsed, TERMINAL_WINDOW_MS } = require('./superMasterSourceAttempt');
const messageIndex = require('./messageTableIndex');
const { compareMessages } = messageIndex;
const { WorkOrderLedgerIndex, writeOrder } = require('./workOrderLedgerIndex');
const { AzureLedgerPageCache } = require('./ledgerSnapshotCache');
const { getRow } = require('./tablePagination');
const { toolTelemetryProjection } = require('./toolTelemetry');
const {
  MESSAGE_TABLE_CHUNK_CHARS, MESSAGE_TABLE_MAX_CHUNKS,
  packMessagePayloadForTable, packSessionPayloadForTable, unpackMessagePayloadFromTable,
} = require('./tablePayload');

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
  // Old rows could synthesize one for busy-only work or zero for drain-only work.
  if (Object.hasOwn(host, 'loadState') && (
    (host.busy === true && host.activeTurnsCount === 1)
    || (host.draining === true && host.activeTurnsCount === 0)
  )) {
    record.activeTurnsCount = null;
  }
  return record;
}

function sanitizeHostCapabilities(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const { unifiedPremerge, unifiedPremergeContractVersion } = raw;
  return {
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
  if (!session.isSuperMaster) return {};
  if (message.role === 'assistant' && message.hidden === true) return {};
  const { formatHandoverMessage } = require('./superMaster');
  const pointer = message.role === 'system' && (message.dispatchMeta?.workOrderId || message.superMasterVerificationMeta?.workOrderId);
  return {
    contextMessages: (session.contextMessages || 0) + (['user', 'assistant'].includes(message.role) ? 1 : 0),
    contextBytes: (session.contextBytes || 0) + Buffer.byteLength(pointer ? formatHandoverMessage(message) : String(message.content || '')),
  };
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

function fitHostRecordToBudget(record, maxChars = MAX_HOST_PAYLOAD_CHARS) {
  if (record.controlPlane && Object.hasOwn(record.controlPlane, 'probes')) {
    const { probes: raw, ...controlPlane } = record.controlPlane;
    const probes = sanitizeHostProbes(raw);
    record = { ...record, controlPlane: { ...controlPlane, ...(probes ? { probes } : {}) } };
  }
  if (Object.hasOwn(record, 'githubAuth')) {
    record = { ...record, githubAuth: sanitizeGithubAuth(record.githubAuth) };
    if (JSON.stringify(record).length > maxChars && record.githubAuth) {
      record.githubAuth = { ...record.githubAuth, profiles: [...record.githubAuth.profiles] };
      while (JSON.stringify(record).length > maxChars && record.githubAuth.profiles.length) record.githubAuth.profiles.pop();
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

  return next;
}

const MAX_WORK_ORDER_LIST_SUMMARY_CHARS = 12000;
const WORK_ORDER_BLOB_READ_CONCURRENCY = 16;
const WORK_ORDER_INBOX_PR_IDENTITY_VERSION = 1;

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
    inboxPrIdentityVersion: WORK_ORDER_INBOX_PR_IDENTITY_VERSION,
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
    ...(record.triageParentHandbackAttempt !== undefined ? { triageParentHandbackAttempt: record.triageParentHandbackAttempt } : {}),
    ...(record.triageParentDelivery ? { triageParentDelivery: record.triageParentDelivery } : {}),
    ...(record.handoffRecovery ? { handoffRecovery: record.handoffRecovery } : {}),
    ...(Object.hasOwn(record, 'triageParentHandbackLeaseUntil') ? { triageParentHandbackLeaseUntil: record.triageParentHandbackLeaseUntil } : {}),
    ...(Object.hasOwn(record, 'escalationTier') ? { escalationTier: record.escalationTier } : {}),
    ...(record.escalationMeta ? { escalationMeta: record.escalationMeta } : {}),
    ...(record.pendingHumanApproval === true ? { pendingHumanApproval: true } : {}),
    ...(record.pendingApproval === true ? { pendingApproval: true } : {}),
    ...(record.mergeState ? { mergeState: {
      status: record.mergeState.status, code: record.mergeState.code, verificationRunId: record.mergeState.verificationRunId,
      ...compactPrIdentity(record.mergeState),
      mergedAt: record.mergeState.mergedAt,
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

function sanitizeAgentLabels(raw) {
  return Array.isArray(raw) ? [...new Set(raw.filter((value) => typeof value === 'string'
    && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,95}$/.test(value)))].slice(0, 16) : [];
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
const QUEUE_OUTBOX_CLEANUP_ROW = { partitionKey: 'maintenance', rowKey: 'queue-outbox-cleanup' };
const POST_MERGE_DEPLOY_ROW = { partitionKey: 'maintenance', rowKey: 'post-merge-deploy' };
const WATCH_BATCH_PARTITION = 'watch-batch';
const MAX_WATCH_BATCH_RECORDS = 8;
const WORK_ORDER_DISPATCH_PARTITION = 'wo_dispatch';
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
  return leaseId ? { partitionKey: `wo_${rid}`, rowKey: `!${hash}` } : { partitionKey: WORK_ORDER_DISPATCH_PARTITION, rowKey: hash };
}

function currentExecutor(record, orderId, lease) {
  return record?.workOrderId === orderId && record.leaseId === lease.leaseId && !record.committed
    && Date.now() <= lease.expiresAt;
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

class MemoryStore {
  #messageToolTelemetry = new WeakMap();

  async getWatchBatchSet(sessionId) {
    return structuredClone(this.watchBatchSets?.get(sessionId) || { batches: [], etag: undefined });
  }

  async saveWatchBatchSet(sessionId, batches, expectedEtag) {
    watchBatchProperties(batches);
    this.watchBatchSets ||= new Map();
    if (this.watchBatchSets.get(sessionId)?.etag !== expectedEtag) return false;
    this.watchBatchSets.set(sessionId, { batches: structuredClone(batches), etag: (expectedEtag || 0) + 1 });
    return true;
  }

  async listActiveWatchBatchSessions({ afterId = '', limit = 3 } = {}) {
    return [...(this.watchBatchSets || [])]
      .filter(([id, set]) => id > afterId && set.batches.some((batch) => batch.status === 'active'))
      .map(([id]) => id).sort().slice(0, limit);
  }

  async getPostMergeDeployBatch() {
    return structuredClone(this.postMergeDeployBatch || null);
  }

  async savePostMergeDeployBatch(expectedEtag, value) {
    if (this.postMergeDeployBatch?.etag !== expectedEtag) return false;
    this.postMergeDeployBatch = { etag: (expectedEtag || 0) + 1, value: structuredClone(value) };
    return true;
  }

  async getProtocolProbe(hostId) {
    return structuredClone(this.protocolProbes.get(hostId) || null);
  }

  async saveProtocolProbe(hostId, expectedEtag, value) {
    const previous = this.protocolProbes.get(hostId);
    if (previous?.etag !== expectedEtag) return false;
    this.protocolProbes.set(hostId, { etag: (expectedEtag || 0) + 1, value: structuredClone(value) });
    return true;
  }

  async claimRoomBatchSweep(nowMs, leaseUntil) {
    if (this.roomBatchSweepNotBefore > nowMs) return false;
    this.roomBatchSweepNotBefore = leaseUntil;
    return { cursor: structuredClone(this.roomBatchSweepCursor ?? null) };
  }

  async finishRoomBatchSweep(leaseUntil, nextAt, cursor = null) {
    if (this.roomBatchSweepNotBefore !== leaseUntil) return false;
    this.roomBatchSweepNotBefore = nextAt;
    this.roomBatchSweepCursor = structuredClone(cursor);
    return true;
  }

  async claimQueueOutboxCleanup(nowMs, leaseUntil) {
    const notBefore = Number(this.queueOutboxCleanupNotBefore || 0);
    if (notBefore > nowMs) return { claimed: false, notBefore };
    this.queueOutboxCleanupNotBefore = leaseUntil;
    return { claimed: true, notBefore: leaseUntil };
  }

  async finishQueueOutboxCleanup(leaseUntil, nextAt) {
    if (this.queueOutboxCleanupNotBefore !== leaseUntil) return false;
    this.queueOutboxCleanupNotBefore = nextAt;
    return true;
  }

  async getSessionFavorites(memberId) {
    return structuredClone(this.sessionFavorites.get(memberId) ?? { revision: 0, refs: [] });
  }

  async saveSessionFavorites(memberId, revision, refs) {
    if ((this.sessionFavorites.get(memberId)?.revision ?? 0) !== revision) return false;
    this.sessionFavorites.set(memberId, structuredClone({ revision: revision + 1, refs }));
    return true;
  }

  async recordAnomaly(input, now = Date.now()) {
    this.anomalies ||= new Map();
    const record = anomalyInbox.normalizeAnomaly(input, now);
    const old = this.anomalies.get(record.anomalyId);
    if (old && (record.category === anomalyInbox.ISSUE_PATROL_CATEGORY || anomalyInbox.isLiveProbeFailure(record))) return structuredClone(old);
    if (old) { record.occurrences += old.occurrences; record.firstSeenAt = old.firstSeenAt; }
    this.anomalies.set(record.anomalyId, record);
    const sorted = [...this.anomalies.values()].sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt));
    for (const r of sorted) {
      if (Date.parse(r.lastSeenAt) < now - anomalyInbox.TTL_MS || sorted.indexOf(r) >= anomalyInbox.MAX_RECORDS) this.anomalies.delete(r.anomalyId);
    }
    return structuredClone(record);
  }

  async listAnomalies() {
    return structuredClone([...(this.anomalies || new Map()).values()]
      .filter((r) => Date.parse(r.lastSeenAt) >= Date.now() - anomalyInbox.TTL_MS));
  }

  async enablePatrolPreset(memberId, task) {
    this.patrolPresets ||= new Map();
    const key = `${memberId}:${task.taskId}`;
    if (!this.patrolPresets.has(key)) this.patrolPresets.set(key, structuredClone(task));
    return structuredClone(this.patrolPresets.get(key));
  }

  async listPatrolPresets(memberId) {
    return structuredClone([...(this.patrolPresets || new Map())]
      .filter(([key]) => key.startsWith(`${memberId}:`)).map(([, task]) => task));
  }
  constructor() {
    this.hosts = new Map();
    this.protocolProbes = new Map();
    this.sessions = new Map();
    this.sessionFavorites = new Map();
    this.messages = new Map();
    this.blobs = new Map();
    this.invites = new Map();
    this.hostPairings = new Map();
    this.challenges = new Map();
    this.qrLogins = new Map();
    this.passkeys = new Map();
    this.agentNodes = new Map();
    this.shares = new Map();
    this.workOrders = new Map();
    this._workOrderVersions = new Map();
    this._wakeCheckpointGuards = new Map();
    this.workOrderIssueLinks = new Map();
    this.workOrderDispatches = new Map();
    this.bulkResolveRequests = new Map();
    this.superMasterRuns = new Map();
    this.superMasterAskScopes = new Map();
    this.superMasterPolicies = new Map();
    this.superMasterMemory = new Map();
    this.azureConfigs = new Map();
    this.azureOperations = new Map();
    this.githubConfigs = new Map();
    this.githubOperations = new Map();
    this.copilotAuthOperations = new Map();
    this.githubStatus = new Map();
    this.pendingTurns = new Map();
    this.queueOutboxes = new Map();
    this.games = new Map();
    this._ledgerRevision = 0;
  }

  getLedgerRevision() {
    return this._ledgerRevision;
  }

  _bumpLedgerRevision() {
    this._ledgerRevision += 1;
  }

  async upsertHost(host) {
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const existing = this.hosts.get(host.hostId) || {};
    const askRuntimeFenceAt = nextAskRuntimeFence(host, existing, nowMs);
    if (askRuntimeFenceAt === null) return null;
    const merged = {
      ...existing,
      ...host,
      ...normalizeHostCapacity(host),
      ...normalizeStoredHostTelemetry(host),
      activeTurnIds: host.activeTurnIds ?? null,
      turnActivity: host.turnActivity ?? null,
      ...(askRuntimeFenceAt ? { askRuntimeFenceAt } : {}),
      workspaceTree: Array.isArray(host.workspaceTree)
        ? host.workspaceTree
        : (Array.isArray(existing.workspaceTree) ? existing.workspaceTree : []),
      mcpServers: Array.isArray(host.mcpServers)
        ? host.mcpServers
        : (Array.isArray(existing.mcpServers) ? existing.mcpServers : []),
      scheduledTasks: Array.isArray(host.scheduledTasks)
        ? host.scheduledTasks
        : (Array.isArray(existing.scheduledTasks) ? existing.scheduledTasks : []),
      updatedAt: now,
      lastSeenAt: now,
    };
    const record = fitHostRecordToBudget(omitLegacyHostLimits(merged));
    this.hosts.set(host.hostId, record);
    return record;
  }

  async getHost(hostId) {
    return this.hosts.get(sanitizeId(hostId)) || null;
  }

  async listHosts() {
    return Array.from(this.hosts.values());
  }

  async deleteHost(hostId) {
    return this.hosts.delete(sanitizeId(hostId));
  }

  async putQueueOutbox(sessionId, outboxId, payload) {
    const key = `${sanitizeId(sessionId)}:${sanitizeId(outboxId)}`;
    if (!this.queueOutboxes.has(key)) {
      this.queueOutboxes.set(key, structuredClone({ ...payload, sessionId, outboxId }));
    }
    return structuredClone(this.queueOutboxes.get(key));
  }

  async getQueueOutbox(sessionId, outboxId) {
    return structuredClone(this.queueOutboxes.get(`${sanitizeId(sessionId)}:${sanitizeId(outboxId)}`) || null);
  }

  async listQueueOutboxes(sessionId) {
    return [...this.queueOutboxes.values()].filter((r) => r.sessionId === sessionId)
      .map(({ outboxId, createdAt }) => ({ outboxId, createdAt }));
  }

  async listAllQueueOutboxes({ limit = 500 } = {}) {
    const out = [];
    const max = Math.max(1, Math.min(1000, Math.floor(Number(limit) || 500)));
    for (const r of this.queueOutboxes.values()) {
      out.push({ sessionId: r.sessionId, outboxId: r.outboxId, createdAt: r.createdAt });
      if (out.length >= max) break;
    }
    return out;
  }

  async deleteQueueOutbox(sessionId, outboxId) {
    this.queueOutboxes.delete(`${sanitizeId(sessionId)}:${sanitizeId(outboxId)}`);
  }

  async cleanupQueueOutboxBlobs() {}

  async enqueuePendingTurn(hostId, turnId, envelope, {
    ttlMs = 15 * 60 * 1000, dispatchLeaseUntil = 0, dispatchLeaseSeq = 0, dispatchLeaseToken = '', reportAcknowledged = false,
  } = {}) {
    const safeHostId = sanitizeId(hostId);
    const safeTurnId = sanitizeId(turnId || (envelope && envelope.turnId));
    if (!safeHostId || !safeTurnId || !envelope || typeof envelope !== 'object') return null;
    envelope = await require('./authRouting').prepareHostEnvelope(this, safeHostId, envelope);
    const now = Date.now();
    const boundedTtl = Math.max(30 * 1000, Math.min(7 * 86400000, Number(ttlMs) || 15 * 60 * 1000));
    const fenced = Number(dispatchLeaseUntil) > 0 || Number(dispatchLeaseSeq) > 0;
    const record = {
      hostId: safeHostId,
      turnId: safeTurnId,
      sessionId: sanitizeId(envelope.sessionId || ''),
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + boundedTtl).toISOString(),
      ...(Number(dispatchLeaseUntil) > 0 ? { dispatchLeaseUntil: Number(dispatchLeaseUntil) } : {}),
      ...(Number(dispatchLeaseSeq) > 0 ? { dispatchLeaseSeq: Number(dispatchLeaseSeq) } : {}),
      ...(dispatchLeaseToken ? { dispatchLeaseToken: String(dispatchLeaseToken) } : {}),
      envelope,
    };
    let bucket = this.pendingTurns.get(safeHostId);
    if (!bucket) {
      bucket = new Map();
      this.pendingTurns.set(safeHostId, bucket);
    }
    if (fenced) {
      const fence = {
        dispatchLeaseUntil: Number(dispatchLeaseUntil) || 0,
        dispatchLeaseSeq: Number(dispatchLeaseSeq) || 0,
        dispatchLeaseToken: String(dispatchLeaseToken || ''),
      };
      if (fence.dispatchLeaseUntil > 0 && now >= fence.dispatchLeaseUntil) return null;
      const current = bucket.get(safeTurnId);
      if (current) {
        const cmp = pendingLeaseCompare(current, fence);
        if (current.ackedAt && !canReclaimUnsentTurn(current, fence)) {
          return reportAcknowledged && cmp === 0 ? { acknowledged: true } : null;
        }
        if (cmp > 0) return null;
        if (cmp === 0 && Date.parse(current.expiresAt) > now) return structuredClone(current);
      }
    }
    bucket.set(safeTurnId, record);
    return { ...record };
  }

  async listPendingTurns(hostId, { limit = 20, now = Date.now(), sessionId = '', metadataOnly = false, deadlineMs = Infinity } = {}) {
    const safeHostId = sanitizeId(hostId);
    if (!safeHostId) return [];
    const bucket = this.pendingTurns.get(safeHostId);
    if (!bucket || bucket.size === 0) return [];
    const out = [];
    for (const [tid, rec] of bucket.entries()) {
      if (Date.now() >= deadlineMs) break;
      const exp = Date.parse(rec.expiresAt || '');
      if (Number.isFinite(exp) && exp <= now) {
        if (!metadataOnly) bucket.delete(tid);
        continue;
      }
      if (rec.ackedAt) continue;
      if (!sessionId || rec.sessionId === sessionId) {
        out.push(metadataOnly ? { turnId: tid, createdAt: rec.createdAt } : { ...rec });
      }
    }
    out.sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
    const cap = Math.max(1, Math.min(50, Number(limit) || 20));
    return out.slice(0, cap);
  }

  async getPendingTurn(hostId, turnId) {
    const bucket = this.pendingTurns.get(sanitizeId(hostId));
    const record = bucket && bucket.get(sanitizeId(turnId));
    return record && !record.ackedAt && Date.parse(record.expiresAt) > Date.now() ? structuredClone(record) : null;
  }

  async ackPendingTurn(hostId, turnId, { expectedDigest, retireUnsent = false } = {}) {
    const safeHostId = sanitizeId(hostId);
    const safeTurnId = sanitizeId(turnId);
    if (!safeHostId || !safeTurnId) return false;
    const bucket = this.pendingTurns.get(safeHostId);
    if (!bucket) return false;
    const existing = bucket.get(safeTurnId);
    if (!existing || existing.ackedAt || (expectedDigest && pendingTurnDigest(existing) !== expectedDigest)) return false;
    if (hasPendingLeaseFence(existing)) {
      bucket.set(safeTurnId, {
        hostId: safeHostId,
        turnId: safeTurnId,
        sessionId: '',
        createdAt: existing.createdAt,
        expiresAt: existing.expiresAt,
        ...(Number(existing.dispatchLeaseUntil || 0) > 0 ? { dispatchLeaseUntil: Number(existing.dispatchLeaseUntil) } : {}),
        ...(Number(existing.dispatchLeaseSeq || 0) > 0 ? { dispatchLeaseSeq: Number(existing.dispatchLeaseSeq) } : {}),
        ...(existing.dispatchLeaseToken ? { dispatchLeaseToken: String(existing.dispatchLeaseToken) } : {}),
        ...(retireUnsent && expectedDigest ? { retiredUnsent: true } : {}),
        ackedAt: new Date().toISOString(),
      });
      return true;
    }
    return bucket.delete(safeTurnId);
  }

  async deletePendingTurnsForSession(hostId, sessionId, { beforeRunnerEpoch } = {}) {
    const safeHostId = sanitizeId(hostId);
    const safeSessionId = sanitizeId(sessionId);
    if (!safeHostId || !safeSessionId) return 0;
    const bucket = this.pendingTurns.get(safeHostId);
    if (!bucket) return 0;
    let removed = 0;
    for (const [tid, rec] of bucket.entries()) {
      if (rec && rec.sessionId === safeSessionId && (!beforeRunnerEpoch || precedesRunnerEpoch(rec, beforeRunnerEpoch))) {
        bucket.delete(tid);
        removed += 1;
      }
    }
    return removed;
  }

  async createSession({
    sessionId,
    memberId,
    hostId,
    title,
    agentType = 'dsh',
    kind = 'direct',
    participants = null,
    participantConfigs = null,
    leadHostId = '',
    autoSummarizeAll = false,
    maxHops = 5,
    maxParallelWorkers = 5,
    projectRepo = null,
    toolkits = null,
    workspaceKey,
    workspaceId = '',
    workspaceTitle = '',
    workspacePath = '',
    dshSessionId = '',
    nativeBindingGeneration = '',
    sourceSessionId = '',
    sourceSessionTitle = '',
    sourceTurnId = '',
    workOrderId = '',
    workOrderRoomId = '',
    isSuperMaster = false,
    sessionRole = '',
    parentSuperMasterSessionId = '',
    targetWorkOrderId = '',
    targetWorkOrderRoomId = '',
    verificationRunId = '',
    preferredModel = '',
    previousSessionId = '',
    handoverSummary = '',
    handoverRecentOffset = null,
    allowPeerMessages = false,
    blockedPeerSessionIds = [],
    azureContext = null,
    chatPreferences = null,
    queuedTurns = [],
    ifNotExists = false,
  }) {
    const id = sanitizeId(sessionId) || `s_${crypto.randomBytes(8).toString('hex')}`;
    if (ifNotExists && this.sessions.has(id)) return this.sessions.get(id);
    const now = new Date().toISOString();
    const isRoom = kind === 'room';
    const superMaster = !isRoom && (Boolean(isSuperMaster) || sessionRole === 'super_master');
    const cleanLead = sanitizeId(leadHostId);
    const cleanBlockedPeers = Array.isArray(blockedPeerSessionIds)
      ? Array.from(new Set(blockedPeerSessionIds.map((sid) => sanitizeId(sid)).filter(Boolean))).slice(0, 50)
      : [];
    const cleanPreferredModel = String(preferredModel || '').trim().slice(0, 100);
    const initialQueuedTurns = Array.isArray(queuedTurns)
      ? queuedTurns.map((item) => ({ ...item, sessionId: id }))
      : [];
    const initialQueueReceipts = initialQueuedTurns
      .filter((item) => item && item.clientItemId && item.id)
      .map((item) => ({ memberId: item.createdBy || memberId, clientItemId: item.clientItemId, itemId: item.id }))
      .slice(-50);
    const session = {
      ...(azureContext ? { azureContext: require('./azureRouting').cleanContext(azureContext) } : {}),
      sessionId: id,
      memberId,
      hostId,
      agentType,
      kind: isRoom ? 'room' : 'direct',
      ...(superMaster ? {
        isSuperMaster: true,
        runnerEpoch: 1,
        activeRunner: { hostId, runnerEpoch: 1 },
        hostWatermarks: {},
        previousSessionId: sanitizeId(previousSessionId),
        ...buildStoredHandover(previousSessionId, handoverSummary, handoverRecentOffset),
        sessionRole: INTERNAL_SUPER_MASTER_ROLES.includes(sessionRole) ? sessionRole : 'super_master',
        ...(INTERNAL_SUPER_MASTER_ROLES.includes(sessionRole) ? {
          hidden: true, localEditPolicy: 'orchestrate_only',
          parentSuperMasterSessionId: sanitizeId(parentSuperMasterSessionId),
          targetWorkOrderId: sanitizeId(targetWorkOrderId),
          targetWorkOrderRoomId: sanitizeId(targetWorkOrderRoomId),
          verificationRunId: sanitizeId(verificationRunId),
        } : {}),
        ...(cleanPreferredModel ? { preferredModel: cleanPreferredModel } : {}),
      } : {}),
      ...(isRoom ? {
        participants: Array.isArray(participants) ? participants.map((p) => sanitizeId(p)).filter(Boolean) : [hostId].filter(Boolean),
        participantConfigs: (participantConfigs && typeof participantConfigs === 'object' && !Array.isArray(participantConfigs)) ? participantConfigs : {},
        ...(cleanLead ? { leadHostId: cleanLead } : {}),
        autoSummarizeAll: Boolean(autoSummarizeAll),
        maxHops: Number.isFinite(Number(maxHops)) ? Math.max(0, Math.min(20, Math.floor(Number(maxHops)))) : 5,
        maxParallelWorkers: Number.isFinite(Number(maxParallelWorkers)) ? Math.max(1, Math.min(8, Math.floor(Number(maxParallelWorkers)))) : 5,
        ...(projectRepo && typeof projectRepo === 'object' ? { projectRepo } : {}),
        ...(Array.isArray(toolkits) && toolkits.length > 0 ? { toolkits } : {}),
      } : {}),
      workspaceKey: workspaceKey || memberId,
      workspaceId: String(workspaceId || '').slice(0, 80),
      workspaceTitle: String(workspaceTitle || '').slice(0, 60),
      workspacePath: String(workspacePath || '').slice(0, 260),
      dshSessionId: String(dshSessionId || '').slice(0, 100),
      ...(nativeBindingGeneration ? { nativeBindingGeneration } : {}),
      allowPeerMessages: Boolean(allowPeerMessages),
      blockedPeerSessionIds: cleanBlockedPeers,
      ...(sourceSessionId ? { sourceSessionId: sanitizeId(sourceSessionId) } : {}),
      ...(sourceSessionTitle ? { sourceSessionTitle: String(sourceSessionTitle).slice(0, 80) } : {}),
      ...(sourceTurnId ? { sourceTurnId: String(sourceTurnId).slice(0, 80) } : {}),
      ...(workOrderId ? { workOrderId: sanitizeId(workOrderId) } : {}),
      ...(workOrderRoomId ? { workOrderRoomId: sanitizeId(workOrderRoomId) } : {}),
      title: String(title || (isRoom ? 'Group Chat' : '新对话')).slice(0, 80),
      createdAt: now,
      updatedAt: now,
      lastMessagePreview: '',
      messageCount: 0,
      ...(chatPreferences && typeof chatPreferences === 'object' ? { chatPreferences } : {}),
      queuedTurns: initialQueuedTurns,
      ...(initialQueueReceipts.length > 0 ? { queueReceipts: initialQueueReceipts } : {}),
      queueEditLock: null,
      queueVersion: initialQueuedTurns.length > 0 ? 1 : 0,
      queueCollapsed: false,
    };
    await require('./azureRouting').initializeSessionAzureContext(this, session);
    if (ifNotExists && this.sessions.has(id)) return this.sessions.get(id);
    this.sessions.set(id, session);
    return session;
  }

  async getSession(sessionId) {
    return this.sessions.get(sessionId) || null;
  }

  async listSessionsForMember(memberId, includeAll = false, { sweepAfterId, limit, abortSignal } = {}) {
    abortSignal?.throwIfAborted();
    const all = Array.from(this.sessions.values());
    const filtered = includeAll ? all : all.filter((s) => s.memberId === memberId);
    if (sweepAfterId !== undefined) return sweepMemoryPage(filtered, 'sessionId', sweepAfterId, limit);
    return filtered.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async mutateSession(sessionId, mutator, { maxRetries = 8, preserveUpdatedAt = false, githubStatusLease } = {}) {
    if (!this._sessionVersions) this._sessionVersions = new Map();
    const id = sanitizeId(sessionId);
    for (let attempt = 0; attempt < maxRetries; attempt += 1) {
      const existing = this.sessions.get(id);
      if (!existing) return { session: null, result: null };
      const ver = this._sessionVersions.get(id) || 0;
      const snapshot = JSON.parse(JSON.stringify(existing));
      const outcome = await mutator(snapshot);
      if (!outcome || outcome.abort) {
        return { session: existing, result: outcome ? outcome.result : null };
      }
      if ((this._sessionVersions.get(id) || 0) !== ver) {
        continue;
      }
      if (githubStatusLease && !githubOperations.ownsStatusLease(this.githubStatus.get(githubStatusLease.rowKey), githubStatusLease)) {
        return { session: existing, result: null };
      }
      const patch = outcome.patch && typeof outcome.patch === 'object' ? outcome.patch : {};
      const updated = { ...existing, ...patch, updatedAt: preserveUpdatedAt ? existing.updatedAt : new Date().toISOString() };
      this.sessions.set(id, updated);
      this._sessionVersions.set(id, ver + 1);
      return { session: updated, result: outcome.result !== undefined ? outcome.result : null };
    }
    throw new Error('Concurrent session update conflict exceeded retries.');
  }

  async updateSession(sessionId, patch) {
    const { session } = await this.mutateSession(sessionId, () => ({ patch }));
    if (session) this._bumpLedgerRevision();
    return session;
  }

  async rolloverSuperMasterSession(sessionId, handoverSummary, options) {
    return rolloverSuperMasterSession(this, sessionId, handoverSummary, options);
  }

  async deleteSession(sessionId) {
    const id = sanitizeId(sessionId);
    const existed = this.sessions.delete(id);
    this.messages.delete(id);
    this.workOrders.delete(id);
    for (const { outboxId } of await this.listQueueOutboxes(id)) await this.deleteQueueOutbox(id, outboxId);
    if (existed) this._bumpLedgerRevision();
    return existed;
  }

  _commitExecutor(roomId, orderId, lease) {
    const id = JSON.stringify([roomId, lease.key]);
    const record = this.workOrderDispatches.get(id);
    if (!currentExecutor(record, orderId, lease)) return false;
    this.workOrderDispatches.set(id, { ...record, committed: !lease.temporary });
    return true;
  }

  async createWorkOrder(roomId, workOrder, { ifAbsent = false, executor } = {}) {
    const rid = sanitizeId(roomId);
    const wid = sanitizeId(workOrder && workOrder.workOrderId) || `wo_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const now = new Date().toISOString();
    const record = {
      ...workOrder,
      workOrderId: wid,
      roomId: rid,
      createdAt: (workOrder && workOrder.createdAt) || now,
      updatedAt: now,
    };
    let roomMap = this.workOrders.get(rid);
    if (!roomMap) {
      roomMap = new Map();
      this.workOrders.set(rid, roomMap);
    }
    const key = `${rid}:${wid}`;
    if (ifAbsent && roomMap.has(wid)) return null;
    const guard = this._wakeCheckpointGuards.get(key);
    if (guard) {
      await invalidateWakeCheckpoint(this, guard);
      if (this._wakeCheckpointGuards.get(key) !== guard) throw new Error('Concurrent work order replacement conflict.');
    }
    if (executor && !this._commitExecutor(rid, wid, executor)) return null;
    roomMap.set(wid, JSON.parse(JSON.stringify(record)));
    this._wakeCheckpointGuards.delete(key);
    this._workOrderVersions.set(key, (this._workOrderVersions.get(key) || 0) + 1);
    this._bumpLedgerRevision();
    return JSON.parse(JSON.stringify(record));
  }

  async getWorkOrder(roomId, workOrderId) {
    const rid = sanitizeId(roomId);
    const wid = sanitizeId(workOrderId);
    const roomMap = this.workOrders.get(rid);
    const rec = roomMap ? roomMap.get(wid) : null;
    return rec ? JSON.parse(JSON.stringify(rec)) : null;
  }

  async listWorkOrders(roomId, limit = 50, { includeAll = false, sweepAfterId, abortSignal, projection = 'full' } = {}) {
    abortSignal?.throwIfAborted();
    const rid = sanitizeId(roomId);
    const roomMap = this.workOrders.get(rid);
    if (!roomMap) return [];
    if (sweepAfterId !== undefined) {
      return structuredClone(sweepMemoryPage([...roomMap.values()], 'workOrderId', sweepAfterId, limit));
    }

    return Array.from(roomMap.values())
      .map((r) => JSON.parse(JSON.stringify(r)))
      .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
      .slice(0, includeAll ? undefined : Math.max(1, Math.min(200, Number(limit) || 50)));
  }

  async getWorkOrderLedgerSources(roomIds) {
    const revision = this.getLedgerRevision();
    return {
      revision,
      load: () => Promise.all(roomIds.map((id) => this.listWorkOrders(id, 200, { includeAll: true, projection: 'summary' }))),
    };
  }

  async listLiveE2eWorkOrderPage(after, limit, signal) {
    const orders = [];
    for (const roomId of [...this.workOrders.keys()].sort()) {
      if (after && roomId < after.roomId) continue;
      signal?.throwIfAborted();
      orders.push(...sweepMemoryPage([...this.workOrders.get(roomId).values()], 'workOrderId',
        after?.roomId === roomId ? after.workOrderId : '', limit - orders.length));
      if (orders.length === limit) break;
    }
    return structuredClone(orders);
  }

  async getWorkOrderIssueLink(repo, roomId, workOrderId) {
    return issueLinks.getMemoryLink(this.workOrderIssueLinks, repo, roomId, workOrderId);
  }

  listWorkOrderIssueLinks(issue) {
    return issueLinks.listMemoryLinks(this.workOrderIssueLinks, issue);
  }

  nextIssuePatrolIssue(repo, after) {
    return issueLinks.nextMemoryPatrolIssue(this.workOrderIssueLinks, repo, after);
  }

  async getIssuePatrolCheckpoint(repo) {
    return structuredClone(this.issuePatrolCheckpoints?.get(repo) || { cursor: null, version: null });
  }

  async saveIssuePatrolCheckpoint(repo, version, cursor) {
    this.issuePatrolCheckpoints ||= new Map();
    if ((this.issuePatrolCheckpoints.get(repo)?.version ?? null) !== version) return false;
    this.issuePatrolCheckpoints.set(repo, { cursor: structuredClone(cursor), version: (version ?? 0) + 1 });
    return true;
  }

  saveWorkOrderIssueLink(input, authorize) {
    return issueLinks.saveMemoryLink(this.workOrderIssueLinks, input, authorize);
  }

  async getBulkResolveRequest(memberId, key) {
    return structuredClone(this.bulkResolveRequests.get(JSON.stringify([memberId, key])) || null);
  }

  async reserveBulkResolveRequest(memberId, key, request) {
    const id = JSON.stringify([memberId, key]);
    if (!this.bulkResolveRequests.has(id)) this.bulkResolveRequests.set(id, structuredClone(request));
    return structuredClone(this.bulkResolveRequests.get(id));
  }

  async reserveWorkOrderDispatch(roomId, dispatchKey, candidate, { allowReplace } = {}) {
    const rid = sanitizeId(roomId);
    const id = JSON.stringify([rid, String(dispatchKey || '')]);
    const existing = this.workOrderDispatches.get(id);
    if (!existing) {
      const record = structuredClone(candidate);
      this.workOrderDispatches.set(id, record);
      return { reserved: true, reservation: structuredClone(record) };
    }
    if (typeof allowReplace === 'function' && await allowReplace(structuredClone(existing))) {
      if (this.workOrderDispatches.get(id) === existing) {
        const record = structuredClone(candidate);
        this.workOrderDispatches.set(id, record);
        return { reserved: true, reservation: structuredClone(record) };
      }
      const current = this.workOrderDispatches.get(id);
      if (!current) {
        const record = structuredClone(candidate);
        this.workOrderDispatches.set(id, record);
        return { reserved: true, reservation: structuredClone(record) };
      }
      return { reserved: false, reservation: structuredClone(current) };
    }
    return { reserved: false, reservation: structuredClone(existing) };
  }

  async releaseWorkOrderDispatch(roomId, dispatchKey, workOrderId, leaseId) {
    const rid = sanitizeId(roomId);
    const id = JSON.stringify([rid, String(dispatchKey || '')]);
    const existing = this.workOrderDispatches.get(id);
    if (!existing || existing.committed || existing.workOrderId !== workOrderId || existing.leaseId !== leaseId) return false;
    this.workOrderDispatches.delete(id);
    return true;
  }

  async saveSuperMasterRun(run) {
    const runId = sanitizeId(run && run.runId) || `smr_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const now = new Date(Date.now()).toISOString();
    const record = {
      ...run,
      runId,
      createdAt: (run && run.createdAt) || now,
      updatedAt: now,
    };
    const snapshot = JSON.parse(JSON.stringify(record));
    this.superMasterRuns.set(runId, snapshot);
    return materializeAskReplies(JSON.parse(JSON.stringify(snapshot)), snapshot.updatedAt);
  }

  async getSuperMasterRun(runId) {
    const id = sanitizeId(runId);
    const rec = this.superMasterRuns.get(id);
    return rec ? materializeAskReplies(JSON.parse(JSON.stringify(rec)), rec.updatedAt) : null;
  }

  async reserveSuperMasterAsk(run, scopes) {
    const existing = this.superMasterRuns.get(run.runId);
    if (existing) return { existing: structuredClone(materializeAskReplies(existing, existing.updatedAt)) };
    const blocked = [];
    for (const { key, hostId } of scopes) {
      const pointer = this.superMasterAskScopes.get(key);
      if (!pointer) continue;
      const previous = this.superMasterRuns.get(pointer);
      const current = previous && materializeAskReplies(previous, previous.updatedAt);
      if (!sourceScopeCanAdvance(current, hostId, run)) blocked.push(pointer);
    }
    if (blocked.length) return { blocked: [...new Set(blocked)] };
    for (const { key } of scopes) this.superMasterAskScopes.set(key, run.runId);
    return { created: await this.saveSuperMasterRun(run) };
  }

  async mutateSuperMasterRun(runId, mutator, { maxRetries = SUPER_MASTER_RUN_CAS_ATTEMPTS } = {}) {
    const id = sanitizeId(runId);
    for (let attempt = 0; attempt < maxRetries; attempt += 1) {
      const existing = this.superMasterRuns.get(id);
      if (!existing) return null;
      const current = materializeAskReplies(JSON.parse(JSON.stringify(existing)), existing.updatedAt);
      const next = await mutator(current);
      if (this.superMasterRuns.get(id) !== existing) continue;
      if (!next) return current;
      return this.saveSuperMasterRun(next);
    }
    throw new Error('Concurrent Super Master run update conflict exceeded retries.');
  }

  async listSuperMasterRuns(sessionId = '', limit = 30) {
    const sid = sanitizeId(sessionId);
    const items = Array.from(this.superMasterRuns.values())
      .filter((r) => !sid || r.superMasterSessionId === sid)
      .map((r) => materializeAskReplies(JSON.parse(JSON.stringify(r)), r.updatedAt))
      .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    return items.slice(0, Math.max(1, Math.min(100, Number(limit) || 30)));
  }

  async getSuperMasterPolicy(memberId) {
    const mid = sanitizeId(memberId);
    if (!mid) return null;
    const rec = this.superMasterPolicies.get(mid);
    return rec ? JSON.parse(JSON.stringify(rec)) : null;
  }

  async listSuperMasterMemory(memberId) {
    const items = this.superMasterMemory.get(superMasterMemoryPartition(memberId)) || [];
    return structuredClone(items);
  }

  async mutateSuperMasterMemory(memberId, mutator) {
    const partition = superMasterMemoryPartition(memberId);
    const items = this.superMasterMemory.get(partition) || [];
    const next = mutator(structuredClone(items));
    this.superMasterMemory.set(partition, [...items.filter((item) => item.id !== next.id), structuredClone(next)]);
    return structuredClone(next);
  }

  async getAzureConfig(memberId) {
    const config = this.azureConfigs.get(sanitizeId(memberId));
    return config ? sanitizeAzureConfig(config) : null;
  }

  async getGithubConfig(memberId) {
    const config = this.githubConfigs.get(sanitizeId(memberId));
    return config ? sanitizeGithubConfig(config) : null;
  }

  async saveGithubConfig(memberId, config) {
    const mid = sanitizeId(memberId);
    if (!mid) throw new Error('Invalid memberId');
    const safe = sanitizeGithubConfig(config);
    this.githubConfigs.set(mid, safe);
    return sanitizeGithubConfig(safe);
  }

  async patchGithubConfig(memberId, patch) {
    const mid = sanitizeId(memberId);
    const current = this.githubConfigs.get(mid) || { bindings: {} };
    const changes = typeof patch === 'function' ? patch(sanitizeGithubConfig(current)) : patch;
    return changes === null ? sanitizeGithubConfig(current) : this.saveGithubConfig(mid, { ...current, ...changes });
  }

  createGithubOperation(record) { return githubOperations.createGithubOperation(this, record); }
  getGithubOperation(id) { return githubOperations.getGithubOperation(this, id); }
  getActiveGithubOperation(hostId, profileId) { return githubOperations.getActiveGithubOperation(this, hostId, profileId); }
  updateGithubOperation(id, mutate) { return githubOperations.updateGithubOperation(this, id, mutate); }
  getGithubStatusRevision(...args) { return githubOperations.getGithubStatusRevision(this, ...args); }
  claimGithubStatus(...args) { return githubOperations.claimGithubStatus(this, ...args); }
  withGithubStatusLease(...args) { return githubOperations.withGithubStatusLease(this, ...args); }
  finishGithubStatus(...args) { return githubOperations.finishGithubStatus(this, ...args); }
  updateGithubProfile(...args) { return githubOperations.updateGithubProfile(this, ...args); }

  createCopilotAuthOperation(record) { return copilotAuthOperations.createCopilotAuthOperation(this, record); }
  getCopilotAuthOperation(id) { return copilotAuthOperations.getCopilotAuthOperation(this, id); }
  getActiveCopilotAuthOperation(hostId) { return copilotAuthOperations.getActiveCopilotAuthOperation(this, hostId); }
  updateCopilotAuthOperation(id, mutate) { return copilotAuthOperations.updateCopilotAuthOperation(this, id, mutate); }

  createAzureOperation(record) { return azureOperations.createAzureOperation(this, record); }
  getAzureOperation(id) { return azureOperations.getAzureOperation(this, id); }
  updateAzureOperation(id, mutate) { return azureOperations.updateAzureOperation(this, id, mutate); }

  async saveAzureConfig(memberId, config) {
    const mid = sanitizeId(memberId);
    if (!mid) throw new Error('Invalid memberId');
    const safe = sanitizeAzureConfig(config);
    this.azureConfigs.set(mid, safe);
    return sanitizeAzureConfig(safe);
  }

  async saveSuperMasterPolicy(memberId, policy) {
    const mid = sanitizeId(memberId);
    if (!mid) throw new Error('Invalid memberId');
    const now = new Date().toISOString();
    const record = {
      ...(policy && typeof policy === 'object' ? policy : {}),
      memberId: mid,
      updatedAt: (policy && policy.updatedAt) || now,
    };
    this.superMasterPolicies.set(mid, JSON.parse(JSON.stringify(record)));
    return JSON.parse(JSON.stringify(record));
  }

  async saveGame(game) {
    const gameId = sanitizeId(game && game.gameId) || `gm_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    if (game.gameType === 'werewolf' || game.gameType === 'sandbox_rpg') {
      this._gameVersions ||= new Map();
      const version = this._gameVersions.get(gameId);
      if (version !== game._storageEtag) {
        throw Object.assign(new Error('Game changed concurrently; reload and retry.'), { code: 'GAME_CONFLICT' });
      }
      this._gameVersions.set(gameId, (version || 0) + 1);
    }
    const now = new Date().toISOString();
    const record = {
      ...game,
      gameId,
      createdAt: (game && game.createdAt) || now,
      updatedAt: now,
    };
    this.games.set(gameId, JSON.parse(JSON.stringify(record)));
    const saved = JSON.parse(JSON.stringify(record));
    if (game.gameType === 'werewolf' || game.gameType === 'sandbox_rpg') Object.defineProperty(saved, '_storageEtag', { value: this._gameVersions.get(gameId) });
    return saved;
  }

  async getGame(gameId) {
    const id = sanitizeId(gameId);
    const rec = this.games.get(id);
    if (!rec) return null;
    const game = JSON.parse(JSON.stringify(rec));
    if (game.gameType === 'werewolf' || game.gameType === 'sandbox_rpg') Object.defineProperty(game, '_storageEtag', { value: this._gameVersions?.get(id) });
    return game;
  }

  async listGamesForMember(memberId = '', { includeAll = false, gameType = '', limit = 40 } = {}) {
    const mid = sanitizeId(memberId);
    const gtype = String(gameType || '').trim().toLowerCase();
    const items = Array.from(this.games.values())
      .filter((g) => {
        if (!includeAll && mid && g.memberId !== mid) return false;
        if (gtype && String(g.gameType || '').toLowerCase() !== gtype) return false;
        return true;
      })
      .map((g) => JSON.parse(JSON.stringify(g)))
      .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    return items.slice(0, Math.max(1, Math.min(100, Number(limit) || 40)));
  }

  async deleteGame(gameId) {
    const id = sanitizeId(gameId);
    if (['werewolf', 'sandbox_rpg'].includes(this.games.get(id)?.gameType)) {
      this._gameVersions.set(id, this._gameVersions.get(id) + 1);
    }
    return this.games.delete(id);
  }

  async mutateWorkOrder(roomId, workOrderId, mutator, { maxRetries = 8, executor } = {}) {
    const rid = sanitizeId(roomId);
    const wid = sanitizeId(workOrderId);
    const key = `${rid}:${wid}`;
    for (let attempt = 0; attempt < maxRetries; attempt += 1) {
      const roomMap = this.workOrders.get(rid);
      const existing = roomMap ? roomMap.get(wid) : null;
      if (!existing) return { workOrder: null, result: null };
      const ver = this._workOrderVersions.get(key) || 0;
      const guard = this._wakeCheckpointGuards.get(key);
      const snapshot = JSON.parse(JSON.stringify(existing));
      const outcome = await mutator(snapshot);
      if (!outcome || outcome.abort) {
        return { workOrder: JSON.parse(JSON.stringify(existing)), result: outcome ? outcome.result : null };
      }
      if (guard) await invalidateWakeCheckpoint(this, guard, outcome.checkpointGuard);
      if ((this._workOrderVersions.get(key) || 0) !== ver) {
        continue;
      }
      if (outcome.checkpointGuard) {
        this._wakeCheckpointGuards.set(key, outcome.checkpointGuard);
        this._workOrderVersions.set(key, ver + 1);
        return { workOrder: snapshot, result: outcome.result };
      }
      const patch = outcome.patch && typeof outcome.patch === 'object' ? outcome.patch : {};
      const updated = { ...existing, ...patch, updatedAt: new Date().toISOString() };
      if (executor && !this._commitExecutor(rid, wid, executor)) {
        return { workOrder: structuredClone(existing), result: { staleExecutor: true } };
      }
      roomMap.set(wid, JSON.parse(JSON.stringify(updated)));
      this._wakeCheckpointGuards.delete(key);
      this._workOrderVersions.set(key, ver + 1);
      this._bumpLedgerRevision();
      return { workOrder: JSON.parse(JSON.stringify(updated)), result: outcome.result !== undefined ? outcome.result : null };
    }
    throw new Error('Concurrent work order update conflict exceeded retries.');
  }

  async appendMessage(sessionId, message, { insertOnly = false } = {}) {
    const list = this.messages.get(sessionId) || [];
    const messageId = sanitizeId(message.messageId) || `m_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const existingIdx = list.findIndex((m) => m.messageId === messageId);
    if (insertOnly && existingIdx >= 0) return { ...list[existingIdx] };
    const existingSeq = existingIdx >= 0 && Number.isInteger(list[existingIdx].seq) && list[existingIdx].seq > 0
      ? list[existingIdx].seq
      : 0;
    const explicitSeq = !insertOnly && Number.isSafeInteger(Number(message.seq)) && Number(message.seq) > 0
      ? Number(message.seq) : 0;
    const maxListSeq = list.reduce((mx, m) => Math.max(mx, Number.isInteger(m && m.seq) ? m.seq : 0), 0);
    const existingSession = this.sessions.get(sessionId);
    const sessionSeq = Number.isInteger(existingSession && existingSession.messageSeq) ? existingSession.messageSeq : 0;
    const seq = existingSeq || explicitSeq || (Math.max(maxListSeq, sessionSeq, list.length) + 1);
    const replyToMeta = normalizeReplyToMeta(message.replyToMeta);
    const entry = {
      messageId,
      seq,
      sessionId,
      turnId: message.turnId || '',
      role: message.role || 'user',
      content: String(message.content || ''),
      ...messageExecutionMeta(message),
      attachments: Array.isArray(message.attachments) ? message.attachments : [],
      ...(Array.isArray(message.artifacts) && message.artifacts.length > 0 ? { artifacts: message.artifacts } : {}),
      toolEvents: Array.isArray(message.toolEvents) ? message.toolEvents : [],
      ...(message.senderType ? { senderType: String(message.senderType).slice(0, 20) } : {}),
      ...(message.senderId ? { senderId: sanitizeId(message.senderId) } : {}),
      ...(message.senderHostId ? { senderHostId: sanitizeId(message.senderHostId) } : {}),
      ...(message.senderName ? { senderName: String(message.senderName).slice(0, 60) } : {}),
      ...(message.senderAdapterType ? { senderAdapterType: String(message.senderAdapterType).slice(0, 24) } : {}),
      ...(message.externalSessionId ? { externalSessionId: String(message.externalSessionId).trim().slice(0, 100) } : {}),
      ...(Number.isFinite(Number(message.hopDepth)) ? { hopDepth: Math.max(0, Math.floor(Number(message.hopDepth))) } : {}),
      ...(message.replyToTurnId ? { replyToTurnId: String(message.replyToTurnId).slice(0, 80) } : {}),
      ...(message.effectiveModel ? { effectiveModel: String(message.effectiveModel).slice(0, 80) } : {}),
      ...(message.requestedModel ? { requestedModel: String(message.requestedModel).slice(0, 80) } : {}),
      ...(typeof message.modelConfirmed === 'boolean' ? { modelConfirmed: message.modelConfirmed } : {}),
      ...(message.status ? { status: String(message.status).slice(0, 20) } : {}),
      ...(message.executionError ? { executionError: String(message.executionError).slice(0, 400) } : {}),
      ...(message.dispatchMeta && typeof message.dispatchMeta === 'object' ? { dispatchMeta: message.dispatchMeta } : {}),
      ...(message.superMasterRun && typeof message.superMasterRun === 'object' ? { superMasterRun: message.superMasterRun } : {}),
      ...(message.compactMeta ? { compactMeta: { runnerEpoch: message.compactMeta.runnerEpoch } } : {}),
      ...(message.fromSessionId ? { fromSessionId: sanitizeId(message.fromSessionId) } : {}),
      ...(message.fromSessionTitle ? { fromSessionTitle: String(message.fromSessionTitle).slice(0, 80) } : {}),
      ...(message.fromHostId ? { fromHostId: sanitizeId(message.fromHostId) } : {}),
      ...(message.toSessionId ? { toSessionId: sanitizeId(message.toSessionId) } : {}),
      ...(message.toSessionTitle ? { toSessionTitle: String(message.toSessionTitle).slice(0, 80) } : {}),
      ...(message.toHostId ? { toHostId: sanitizeId(message.toHostId) } : {}),
      ...(message.peerMessageId ? { peerMessageId: sanitizeId(message.peerMessageId) } : {}),
      ...(message.replyToMessageId ? { replyToMessageId: sanitizeId(message.replyToMessageId) } : {}),
      ...(replyToMeta ? { replyToMeta } : {}),
      ...(message.peerDirection ? { peerDirection: String(message.peerDirection).slice(0, 24) } : {}),
      ...(message.deliveryStatus ? { deliveryStatus: String(message.deliveryStatus).slice(0, 24) } : {}),
      ...(Number.isFinite(Number(message.peerDepth)) ? { peerDepth: Math.max(0, Math.floor(Number(message.peerDepth))) } : {}),
      ...(message.peerReason ? { peerReason: String(message.peerReason).slice(0, 60) } : {}),
      ...(message.superMasterVerificationMeta && typeof message.superMasterVerificationMeta === 'object'
        ? { superMasterVerificationMeta: message.superMasterVerificationMeta }
        : {}),
      ...(message.hidden === true ? { hidden: true } : {}),
      ...(Number.isSafeInteger(message.toolCallCount) ? { toolCallCount: message.toolCallCount } : {}),
      ...(message.reasoningMeta && typeof message.reasoningMeta === 'object' && !Array.isArray(message.reasoningMeta)
        ? { reasoningMeta: message.reasoningMeta }
        : {}),
      createdAt: message.createdAt || new Date().toISOString(),
    };
    if (existingIdx >= 0) {
      list[existingIdx] = entry;
    } else {
      list.push(entry);
    }
    this.messages.set(sessionId, list);
    const toolTelemetry = toolTelemetryProjection(entry, !message.workOrderWait && message.senderHostId);
    if (toolTelemetry) this.#messageToolTelemetry.set(entry, toolTelemetry);
    if (existingIdx >= 0 || (list.length > 1 && compareMessages(list.at(-2), entry) > 0)) list.sort(compareMessages);
    await this.mutateSession(sessionId, (latest) => ({ patch: {
      ...(!entry.hidden ? { lastMessagePreview: entry.content.slice(0, 100) } : {}),
      messageSeq: Math.max(latest.messageSeq || 0, seq),
      messageCount: list.length,
      ...(existingIdx < 0 ? contextPressurePatch(latest, entry) : {}),
    } }));
    return entry;
  }

  async getInsertedMessage(sessionId, messageId) {
    return this.getMessage(sessionId, messageId);
  }

  async updateMessageRecoveryMeta(sessionId, receipt, rawMeta) {
    const recoveryMeta = sanitizeRecoveryMeta(rawMeta);
    if (!recoveryMeta) throw new Error('Invalid message recovery metadata.');
    if (!sessionId || !receipt.messageId || !receipt.createdAt) throw new Error('Recovery receipt identity is missing.');
    const list = this.messages.get(sessionId) || [];
    const index = list.findIndex((entry) => entry.messageId === receipt.messageId && entry.createdAt === receipt.createdAt
      && (receipt.seq == null || entry.seq === receipt.seq));
    if (index < 0) throw new Error('Recovery receipt not found.');
    list[index] = { ...list[index], recoveryMeta };
  }

  async getMessage(sessionId, messageId, { createdAt } = {}) {
    const safeId = sanitizeId(messageId);
    if (!safeId) return null;
    const list = this.messages.get(sessionId) || [];
    return list.find((m) => m && m.messageId === safeId && (!createdAt || m.createdAt === createdAt)) || null;
  }

  async listMessages(sessionId, limit = 100) {
    const list = this.messages.get(sessionId) || [];
    return list.slice(-limit);
  }

  async listToolTelemetrySessions(since, limit) {
    return sweepMemoryPage(Array.from(this.sessions.values()).filter((session) => session.updatedAt >= since),
      'sessionId', '', limit);
  }

  async listToolTelemetryMessages(sessionId, limit) {
    return (this.messages.get(sessionId) || []).slice(-limit).reverse().map((entry) => ({
      createdAt: entry.createdAt, ...this.#messageToolTelemetry.get(entry),
    }));
  }

  async listMessagePage(sessionId, { limit = 60, before = '', after = '' } = {}) {
    const list = this.messages.get(sessionId) || [];
    if (after) {
      const cursor = list.findIndex((m) => m.messageId === after);
      if (cursor < 0) return null;
      const end = cursor + 1 + limit;
      return messagePage(list.slice(cursor + 1, end), list.length, end < list.length);
    }
    const end = before ? list.findIndex((m) => m.messageId === before) : list.length;
    if (end < 0) return null;
    const start = Math.max(0, end - limit);
    return messagePage(list.slice(start, end), list.length, start > 0);
  }

  async saveRoomArtifact(sessionId, {
    artifactId = '',
    kind = 'report',
    filename = 'artifact.txt',
    mime = 'text/plain; charset=utf-8',
    content = '',
    buffer = null,
    createdBy = '',
  } = {}) {
    const safeSid = sanitizeId(sessionId);
    if (!safeSid) throw new Error('Invalid sessionId for artifact.');
    const buf = Buffer.isBuffer(buffer) ? Buffer.from(buffer) : Buffer.from(String(content || ''), 'utf8');
    if (buf.length > MAX_ATTACHMENT_BYTES) {
      throw new Error(`Artifact exceeds ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MB limit.`);
    }
    const id = sanitizeId(artifactId) || `art_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    const safeName = String(filename || `${id}.txt`).replace(/[/\\]/g, '_').slice(0, 120);
    const safeKind = String(kind || 'report').replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 32) || 'report';
    const safeMime = String(mime || 'text/plain; charset=utf-8').slice(0, 100);
    const blobKey = `artifacts/${safeSid}/${id}`;
    const record = {
      artifactId: id,
      sessionId: safeSid,
      blobKey,
      kind: safeKind,
      filename: safeName,
      mime: safeMime,
      version: 1,
      sizeBytes: buf.length,
      sha256,
      createdBy: sanitizeId(createdBy),
      createdAt: new Date().toISOString(),
      buffer: buf,
    };
    this.blobs.set(blobKey, record);
    return {
      artifactId: record.artifactId,
      sessionId: record.sessionId,
      kind: record.kind,
      filename: record.filename,
      mime: record.mime,
      version: record.version,
      sizeBytes: record.sizeBytes,
      sha256: record.sha256,
      createdBy: record.createdBy,
      createdAt: record.createdAt,
    };
  }

  async getRoomArtifact(sessionId, artifactId) {
    const safeSid = sanitizeId(sessionId);
    const safeAid = sanitizeId(artifactId);
    if (!safeSid || !safeAid) return null;
    const blobKey = `artifacts/${safeSid}/${safeAid}`;
    return this.blobs.get(blobKey) || null;
  }

  async saveAttachment({ memberId, filename, mime, buffer, relativePath = '' }) {
    const { mime: safeMime, ext } = validateAttachmentBuffer(buffer, mime, filename);
    const id = `${crypto.randomBytes(12).toString('hex')}.${ext}`;
    const blobKey = `attachments/${sanitizeId(memberId)}/${id}`;
    const safeName = String(filename || id).slice(0, 120);
    const safeRelPath = sanitizeRelativePath(relativePath);
    this.blobs.set(blobKey, {
      blobKey,
      memberId,
      filename: safeName,
      relativePath: safeRelPath,
      mime: safeMime,
      size: buffer.length,
      buffer: Buffer.from(buffer),
      createdAt: new Date().toISOString(),
    });
    return {
      attachmentId: id,
      blobKey,
      filename: safeName,
      relativePath: safeRelPath,
      mime: safeMime,
      size: buffer.length,
    };
  }

  async createAttachmentUploadSas({ memberId, filename, mime, size, relativePath = '' }) {
    const { mime: safeMime } = validateAttachmentMetadata({
      filename,
      mime,
      size,
      maxBytes: MAX_ATTACHMENT_BYTES,
    });
    return {
      mode: 'inline',
      maxBytes: MAX_ATTACHMENT_BYTES,
      memberId: sanitizeId(memberId),
      filename: String(filename || 'upload').slice(0, 120),
      relativePath: sanitizeRelativePath(relativePath),
      mime: safeMime,
      size: Number(size),
    };
  }

  async getAttachmentDownloadSas() {
    return null;
  }

  async getAttachment(memberId, attachmentId) {
    const safeId = sanitizeId(attachmentId);
    const blobKey = `attachments/${sanitizeId(memberId)}/${safeId}`;
    return this.blobs.get(blobKey) || null;
  }

  async createInvite({ tokenHash, memberId, deviceLabel = '', createdBy = 'owner', ttlSec = 600 }) {
    const now = Date.now();
    const record = {
      inviteId: `inv_${crypto.randomBytes(6).toString('hex')}`,
      tokenHash,
      memberId: sanitizeId(memberId),
      deviceLabel: String(deviceLabel || '').slice(0, 60),
      createdBy: sanitizeId(createdBy, 'owner'),
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + ttlSec * 1000).toISOString(),
      consumed: false,
      consumedAt: null,
    };
    this.invites.set(tokenHash, record);
    return { ...record };
  }

  async getInvite(tokenHash) {
    const rec = this.invites.get(tokenHash);
    if (!rec) return null;
    return { ...rec };
  }

  async consumeInvite(tokenHash) {
    const rec = this.invites.get(tokenHash);
    if (!rec || rec.consumed) return false;
    if (Date.now() > Date.parse(rec.expiresAt)) return false;
    rec.consumed = true;
    rec.consumedAt = new Date().toISOString();
    this.invites.set(tokenHash, rec);
    return true;
  }

  async createHostPairingCode({
    codeHash,
    agentId = '',
    displayName = '',
    adapterType = 'copilot-cli',
    allowedMembers = ['owner'],
    createdBy = 'owner',
    ttlSec = 600,
  }) {
    const now = Date.now();
    const record = {
      pairingId: `pair_${crypto.randomBytes(6).toString('hex')}`,
      codeHash: String(codeHash || ''),
      agentId: sanitizeId(agentId),
      displayName: String(displayName || '').trim().slice(0, 60),
      adapterType: ['dsh', 'copilot-cli', 'other'].includes(adapterType) ? adapterType : 'copilot-cli',
      allowedMembers: Array.isArray(allowedMembers) && allowedMembers.length > 0
        ? allowedMembers.map((m) => (m === '*' ? '*' : sanitizeId(m))).filter(Boolean)
        : ['owner'],
      createdBy: sanitizeId(createdBy, 'owner'),
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + ttlSec * 1000).toISOString(),
      consumed: false,
      consumedAt: null,
    };
    this.hostPairings.set(record.codeHash, record);
    return { ...record };
  }

  async getHostPairingCode(codeHash) {
    const rec = this.hostPairings.get(String(codeHash || ''));
    if (!rec) return null;
    return { ...rec };
  }

  async consumeHostPairingCode(codeHash) {
    const rec = this.hostPairings.get(String(codeHash || ''));
    if (!rec || rec.consumed) return null;
    if (Date.now() > Date.parse(rec.expiresAt)) return null;
    rec.consumed = true;
    rec.consumedAt = new Date().toISOString();
    this.hostPairings.set(rec.codeHash, rec);
    return { ...rec };
  }

  async createChallenge({ challenge, type, memberId = '', inviteTokenHash = '', deviceLabel = '', ttlSec = 300 }) {
    const now = Date.now();
    const key = hashKey(challenge);
    const record = {
      challenge,
      type,
      memberId: sanitizeId(memberId),
      inviteTokenHash: String(inviteTokenHash || ''),
      deviceLabel: String(deviceLabel || '').slice(0, 60),
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + ttlSec * 1000).toISOString(),
    };
    this.challenges.set(key, record);
    return { ...record };
  }

  async consumeChallenge(challenge) {
    const key = hashKey(challenge);
    const rec = this.challenges.get(key);
    if (!rec) return null;
    this.challenges.delete(key);
    if (Date.now() > Date.parse(rec.expiresAt)) return null;
    return { ...rec };
  }

  async createQrLogin({ tokenHash, pollSecretHash, deviceHint = '', ttlSec = 120 }) {
    const now = Date.now();
    const record = {
      tokenHash: String(tokenHash),
      pollSecretHash: String(pollSecretHash),
      deviceHint: String(deviceHint || '').slice(0, 80),
      status: 'pending',
      approvedMemberId: '',
      consumed: false,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + ttlSec * 1000).toISOString(),
    };
    this.qrLogins.set(record.tokenHash, record);
    return { ...record };
  }

  async getQrLogin(tokenHash) {
    const rec = this.qrLogins.get(String(tokenHash || ''));
    return rec ? { ...rec } : null;
  }

  async decideQrLogin(tokenHash, { approve, memberId }) {
    const rec = this.qrLogins.get(String(tokenHash || ''));
    if (!rec || rec.status !== 'pending' || rec.consumed) return null;
    if (Date.now() > Date.parse(rec.expiresAt)) return null;
    rec.status = approve ? 'approved' : 'rejected';
    rec.approvedMemberId = approve ? sanitizeId(memberId) : '';
    rec.decidedAt = new Date().toISOString();
    this.qrLogins.set(rec.tokenHash, rec);
    return { ...rec };
  }

  async consumeQrLogin(tokenHash, pollSecretHash) {
    const rec = this.qrLogins.get(String(tokenHash || ''));
    if (!rec || rec.consumed || rec.status !== 'approved') return null;
    if (Date.now() > Date.parse(rec.expiresAt)) return null;
    const a = Buffer.from(String(rec.pollSecretHash || ''), 'utf8');
    const b = Buffer.from(String(pollSecretHash || ''), 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    rec.consumed = true;
    rec.consumedAt = new Date().toISOString();
    this.qrLogins.set(rec.tokenHash, rec);
    return { ...rec };
  }

  async savePasskey({ credentialId, memberId, publicKeyJwk, alg, signCount = 0, deviceLabel = '', transports = [] }) {
    const now = new Date().toISOString();
    const record = {
      credentialId: String(credentialId),
      memberId: sanitizeId(memberId),
      publicKeyJwk,
      alg: Number(alg || -7),
      signCount: Number(signCount || 0),
      deviceLabel: String(deviceLabel || '未命名设备').slice(0, 60),
      transports: Array.isArray(transports) ? transports.map(String) : [],
      createdAt: now,
      lastUsedAt: now,
    };
    this.passkeys.set(hashKey(credentialId), record);
    return { ...record };
  }

  async getPasskey(credentialId) {
    const rec = this.passkeys.get(hashKey(credentialId));
    return rec ? { ...rec } : null;
  }

  async listPasskeys(memberId = null) {
    const all = Array.from(this.passkeys.values()).map((r) => ({ ...r }));
    const filtered = memberId ? all.filter((r) => r.memberId === sanitizeId(memberId)) : all;
    return filtered.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async updatePasskeyUsage(credentialId, signCount) {
    const key = hashKey(credentialId);
    const rec = this.passkeys.get(key);
    if (!rec) return null;
    rec.signCount = Number(signCount || rec.signCount || 0);
    rec.lastUsedAt = new Date().toISOString();
    this.passkeys.set(key, rec);
    return { ...rec };
  }

  async deletePasskey(credentialId) {
    return this.passkeys.delete(hashKey(credentialId));
  }

  async saveAgentNode({ agentId, displayName, adapterType = 'dsh', tokenHash, allowedMembers = [], hiddenWorkspaces, enabled, roles, mutedDefects }) {
    const id = sanitizeId(agentId);
    if (!id) throw new Error('Invalid agentId.');
    const now = new Date().toISOString();
    const prev = this.agentNodes.get(id);
    const record = {
      agentId: id,
      enabled: enabled === undefined ? !(prev && prev.enabled === false) : enabled === true,
      displayName: String(displayName || id).slice(0, 60),
      adapterType: String(adapterType || 'dsh').slice(0, 30),
      tokenHash: tokenHash || (prev && prev.tokenHash) || '',
      allowedMembers: Array.isArray(allowedMembers)
        ? Array.from(new Set(allowedMembers.map((m) => (m === '*' ? '*' : sanitizeId(m))).filter(Boolean)))
        : [],
      hiddenWorkspaces: hiddenWorkspaces !== undefined
        ? sanitizeHiddenWorkspaces(hiddenWorkspaces)
        : sanitizeHiddenWorkspaces(prev && prev.hiddenWorkspaces),
      createdAt: (prev && prev.createdAt) || now,
      updatedAt: now,
      tokenRotatedAt: tokenHash ? now : ((prev && prev.tokenRotatedAt) || now),
      roles: sanitizeAgentLabels(roles === undefined ? prev && prev.roles : roles),
      mutedDefects: sanitizeAgentLabels(mutedDefects === undefined ? prev && prev.mutedDefects : mutedDefects),
    };
    this.agentNodes.set(id, record);
    this._bumpLedgerRevision();
    return { ...record };
  }

  async getAgentNode(agentId) {
    const rec = this.agentNodes.get(sanitizeId(agentId));
    return rec ? { ...rec } : null;
  }

  async listAgentNodes() {
    return Array.from(this.agentNodes.values())
      .map((r) => ({ ...r }))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async deleteAgentNode(agentId) {
    const id = sanitizeId(agentId);
    this.hosts.delete(id);
    const deleted = this.agentNodes.delete(id);
    if (deleted) this._bumpLedgerRevision();
    return deleted;
  }

  async createShare({ tokenHash, sessionId, title, sharedBy, messages = [], ttlSec = 7 * 86400 }) {
    const now = Date.now();
    const record = {
      shareId: `shr_${crypto.randomBytes(6).toString('hex')}`,
      tokenHash,
      sessionId: sanitizeId(sessionId),
      title: String(title || '分享的对话').slice(0, 100),
      sharedBy: String(sharedBy || '管理员').slice(0, 40),
      messages: Array.isArray(messages) ? messages : [],
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + ttlSec * 1000).toISOString(),
    };
    this.shares.set(tokenHash, record);
    return { ...record };
  }

  async getShare(tokenHash) {
    const rec = this.shares.get(tokenHash);
    if (!rec) return null;
    if (Date.now() > Date.parse(rec.expiresAt)) return null;
    return { ...rec };
  }
}

class AzureStorageStore {
  async getWatchBatchSet(sessionId) {
    await this._ensureInit();
    try {
      const row = await this.sessionsTable.getEntity(WATCH_BATCH_PARTITION, sessionId);
      if (!row.etag || row.etag === '*') throw new Error('WatchBatch requires a storage ETag.');
      const batches = [];
      for (let i = 0; i < MAX_WATCH_BATCH_RECORDS && row[`batch${i}`]; i++) {
        batches.push(JSON.parse(row[`batch${i}`]));
      }
      return { batches, etag: row.etag };
    } catch (error) {
      if (error.statusCode === 404) return { batches: [], etag: undefined };
      throw error;
    }
  }

  async saveWatchBatchSet(sessionId, batches, expectedEtag) {
    await this._ensureInit();
    const row = { partitionKey: WATCH_BATCH_PARTITION, rowKey: sessionId,
      active: batches.some((batch) => batch.status === 'active'), ...watchBatchProperties(batches) };
    try {
      if (expectedEtag === undefined) await this.sessionsTable.createEntity(row);
      else await this.sessionsTable.updateEntity(row, 'Replace', { etag: expectedEtag });
      return true;
    } catch (error) {
      if (error.statusCode === (expectedEtag === undefined ? 409 : 412)) return false;
      throw error;
    }
  }

  async listActiveWatchBatchSessions({ afterId = '', limit = 3 } = {}) {
    await this._ensureInit();
    const ids = [];
    for await (const row of sweepTableRows(this.sessionsTable,
      `PartitionKey eq '${WATCH_BATCH_PARTITION}' and active eq true`, afterId, limit, roomSweepSignal())) {
      ids.push(row.rowKey);
      if (ids.length >= limit) break;
    }
    return ids;
  }

  async getPostMergeDeployBatch() {
    await this._ensureInit();
    try {
      const { etag, payloadJson } = await this.sessionsTable.getEntity(POST_MERGE_DEPLOY_ROW.partitionKey, POST_MERGE_DEPLOY_ROW.rowKey);
      if (!etag || etag === '*') throw new Error('Deploy batch requires a storage ETag.');
      return { etag, value: JSON.parse(payloadJson) };
    } catch (error) {
      if (error.statusCode === 404) return null;
      throw error;
    }
  }

  async savePostMergeDeployBatch(expectedEtag, value) {
    await this._ensureInit();
    const row = { ...POST_MERGE_DEPLOY_ROW, payloadJson: JSON.stringify(value) };
    try {
      if (expectedEtag === undefined) await this.sessionsTable.createEntity(row);
      else await this.sessionsTable.updateEntity(row, 'Replace', { etag: expectedEtag });
      return true;
    } catch (error) {
      if (error.statusCode === (expectedEtag === undefined ? 409 : 412)) return false;
      throw error;
    }
  }

  // One overwriteable slot per host, shared by all Function instances. No new resource or business record.
  async getProtocolProbe(hostId) {
    await this._ensureInit();
    try {
      const row = await this.sessionsTable.getEntity('protocol-probe', hostId);
      return { etag: row.etag, value: JSON.parse(row.payloadJson) };
    } catch (error) {
      if (error.statusCode === 404) return null;
      throw error;
    }
  }

  async saveProtocolProbe(hostId, expectedEtag, value) {
    await this._ensureInit();
    const row = { partitionKey: 'protocol-probe', rowKey: hostId, payloadJson: JSON.stringify(value) };
    try {
      if (expectedEtag === undefined) await this.sessionsTable.createEntity(row);
      else await this.sessionsTable.updateEntity(row, 'Replace', { etag: expectedEtag });
      return true;
    } catch (error) {
      if (error.statusCode === 409 || error.statusCode === 412) return false;
      throw error;
    }
  }

  async _getRoomBatchSweepEntity() {
    await this._ensureInit();
    try { return await this.sessionsTable.getEntity(ROOM_BATCH_SWEEP_ROW.partitionKey, ROOM_BATCH_SWEEP_ROW.rowKey); }
    catch (error) {
      if (error.statusCode === 404) return null;
      throw error;
    }
  }

  async claimRoomBatchSweep(nowMs, leaseUntil) {
    const previous = await this._getRoomBatchSweepEntity();
    if (Date.parse(previous?.notBefore) > nowMs) return false;
    const cursorJson = previous?.cursorJson ?? 'null';
    const entity = { ...ROOM_BATCH_SWEEP_ROW, notBefore: new Date(leaseUntil).toISOString(), cursorJson };
    const cursor = JSON.parse(cursorJson);
    try {
      if (previous) await this.sessionsTable.updateEntity(entity, 'Replace', { etag: previous.etag });
      else await this.sessionsTable.createEntity(entity);
      return { cursor };
    } catch (error) {
      if (error.statusCode === (previous ? 412 : 409)) return false;
      throw error;
    }
  }

  async finishRoomBatchSweep(leaseUntil, nextAt, cursor = null) {
    const previous = await this._getRoomBatchSweepEntity();
    if (Date.parse(previous?.notBefore) !== leaseUntil) return false;
    try {
      await this.sessionsTable.updateEntity({
        ...ROOM_BATCH_SWEEP_ROW, notBefore: new Date(nextAt).toISOString(), cursorJson: JSON.stringify(cursor),
      }, 'Replace', { etag: previous.etag });
      return true;
    } catch (error) {
      if (error.statusCode === 412) return false;
      throw error;
    }
  }

  async _getQueueOutboxCleanupEntity() {
    await this._ensureInit();
    try {
      return await this.sessionsTable.getEntity(
        QUEUE_OUTBOX_CLEANUP_ROW.partitionKey,
        QUEUE_OUTBOX_CLEANUP_ROW.rowKey,
      );
    } catch (error) {
      if (error.statusCode === 404) return null;
      throw error;
    }
  }

  async claimQueueOutboxCleanup(nowMs, leaseUntil) {
    const previous = await this._getQueueOutboxCleanupEntity();
    const prevNotBefore = Date.parse(previous?.notBefore || '');
    if (Number.isFinite(prevNotBefore) && prevNotBefore > nowMs) {
      return { claimed: false, notBefore: prevNotBefore };
    }
    const entity = { ...QUEUE_OUTBOX_CLEANUP_ROW, notBefore: new Date(leaseUntil).toISOString() };
    try {
      if (previous) await this.sessionsTable.updateEntity(entity, 'Replace', { etag: previous.etag });
      else await this.sessionsTable.createEntity(entity);
      return { claimed: true, notBefore: leaseUntil };
    } catch (error) {
      if (error.statusCode === (previous ? 412 : 409)) {
        const latest = await this._getQueueOutboxCleanupEntity().catch(() => null);
        const latestNotBefore = Date.parse(latest?.notBefore || '');
        return { claimed: false, notBefore: Number.isFinite(latestNotBefore) ? latestNotBefore : leaseUntil };
      }
      throw error;
    }
  }

  async finishQueueOutboxCleanup(leaseUntil, nextAt) {
    const previous = await this._getQueueOutboxCleanupEntity();
    if (Date.parse(previous?.notBefore || '') !== leaseUntil) return false;
    try {
      await this.sessionsTable.updateEntity({
        ...QUEUE_OUTBOX_CLEANUP_ROW, notBefore: new Date(nextAt).toISOString(),
      }, 'Replace', { etag: previous.etag });
      return true;
    } catch (error) {
      if (error.statusCode === 412) return false;
      throw error;
    }
  }

  async _getSessionFavoritesEntity(memberId) {
    await this._ensureInit();
    try { return await this.sessionsTable.getEntity('session-favorites', memberId); }
    catch (error) {
      if (error.statusCode === 404) return null;
      throw error;
    }
  }

  async getSessionFavorites(memberId) {
    const entity = await this._getSessionFavoritesEntity(memberId);
    return entity ? { revision: entity.revision, refs: JSON.parse(entity.payloadJson) } : { revision: 0, refs: [] };
  }

  async saveSessionFavorites(memberId, revision, refs) {
    const previous = await this._getSessionFavoritesEntity(memberId);
    if ((previous?.revision ?? 0) !== revision) return false;
    const entity = { partitionKey: 'session-favorites', rowKey: memberId, revision: revision + 1, payloadJson: JSON.stringify(refs) };
    try {
      if (previous) await this.sessionsTable.updateEntity(entity, 'Replace', { etag: previous.etag });
      else await this.sessionsTable.createEntity(entity);
      return true;
    } catch (error) {
      if (error.statusCode === (previous ? 412 : 409)) return false;
      throw error;
    }
  }

  async recordAnomaly(input, now = Date.now()) {
    await this._ensureInit();
    const record = anomalyInbox.normalizeAnomaly(input, now);
    for (let attempt = 0; attempt < 8; attempt++) {
      let old;
      try { old = await this.sessionsTable.getEntity('anomaly', record.anomalyId); }
      catch (error) { if (error.statusCode !== 404) throw error; }
      const previous = old ? JSON.parse(old.payloadJson) : null;
      if (previous && (record.category === anomalyInbox.ISSUE_PATROL_CATEGORY || anomalyInbox.isLiveProbeFailure(record))) return previous;
      const next = { ...record, occurrences: (previous?.occurrences || 0) + 1, firstSeenAt: previous?.firstSeenAt || record.firstSeenAt };
      const entity = { partitionKey: 'anomaly', rowKey: record.anomalyId, payloadJson: JSON.stringify(next) };
      try {
        if (old) await this.sessionsTable.updateEntity(entity, 'Replace', { etag: old.etag });
        else await this.sessionsTable.createEntity(entity);
      } catch (error) {
        if ([409, 412].includes(error.statusCode)) continue;
        throw error;
      }
      const records = [];
      for await (const row of this.sessionsTable.listEntities({ queryOptions: { filter: "PartitionKey eq 'anomaly'" } })) {
        records.push({ row, record: JSON.parse(row.payloadJson) });
      }
      records.sort((a, b) => b.record.lastSeenAt.localeCompare(a.record.lastSeenAt));
      for (let i = 0; i < records.length; i++) {
        const { row, record: r } = records[i];
        if (i < anomalyInbox.MAX_RECORDS && Date.parse(r.lastSeenAt) >= now - anomalyInbox.TTL_MS) continue;
        try { await this.sessionsTable.deleteEntity('anomaly', row.rowKey, { etag: row.etag }); }
        catch (error) { if (![404, 412].includes(error.statusCode)) throw error; }
      }
      return next;
    }
    throw new Error('Concurrent anomaly update exceeded retries.');
  }

  async listAnomalies() {
    await this._ensureInit();
    const records = [];
    for await (const row of this.sessionsTable.listEntities({ queryOptions: { filter: "PartitionKey eq 'anomaly'" } })) {
      const record = JSON.parse(row.payloadJson);
      if (Date.parse(record.lastSeenAt) >= Date.now() - anomalyInbox.TTL_MS) records.push(record);
    }
    return records;
  }

  async enablePatrolPreset(memberId, task) {
    await this._ensureInit();
    const partitionKey = `patrol_${sanitizeId(memberId)}`;
    try { await this.sessionsTable.createEntity({ partitionKey, rowKey: task.taskId, payloadJson: JSON.stringify(task) }); }
    catch (error) { if (error.statusCode !== 409) throw error; }
    return JSON.parse((await this.sessionsTable.getEntity(partitionKey, task.taskId)).payloadJson);
  }

  async listPatrolPresets(memberId) {
    await this._ensureInit();
    const tasks = [];
    for await (const row of this.sessionsTable.listEntities({ queryOptions: { filter: `PartitionKey eq 'patrol_${sanitizeId(memberId)}'` } })) tasks.push(JSON.parse(row.payloadJson));
    return tasks;
  }
  createAzureOperation(record) { return azureOperations.createAzureOperation(this, record); }
  getAzureOperation(id) { return azureOperations.getAzureOperation(this, id); }
  updateAzureOperation(id, mutate) { return azureOperations.updateAzureOperation(this, id, mutate); }

  constructor(connectionString, { blobPublicBaseUrl = '' } = {}) {
    const { TableClient } = require('@azure/data-tables');
    const { BlobServiceClient, StorageSharedKeyCredential } = require('@azure/storage-blob');
    this.hostsTable = TableClient.fromConnectionString(connectionString, TABLES.HOSTS, roomSweepStorageOptions);
    this.sessionsTable = TableClient.fromConnectionString(connectionString, TABLES.SESSIONS, roomSweepStorageOptions);
    this.messagesTable = TableClient.fromConnectionString(connectionString, TABLES.MESSAGES, roomSweepStorageOptions);
    this.authTable = TableClient.fromConnectionString(connectionString, TABLES.AUTH, roomSweepStorageOptions);
    this.blobContainer = BlobServiceClient.fromConnectionString(connectionString).getContainerClient(BLOB_CONTAINER);
    const { accountName, accountKey } = parseStorageConnectionString(connectionString);
    this.storageCredential = accountName && accountKey
      ? new StorageSharedKeyCredential(accountName, accountKey)
      : null;
    this.blobPublicBaseUrl = normalizeBlobPublicBaseUrl(blobPublicBaseUrl);
    this._initialized = false;
    this._ledgerRevision = 0;
  }

  getLedgerRevision() {
    return this._ledgerRevision;
  }

  _bumpLedgerRevision() {
    this._ledgerRevision += 1;
  }

  async _ensureInit() {
    if (this._initialized) return;
    const abortSignal = roomSweepSignal();
    await Promise.all([
      this.hostsTable.createTable().catch(() => {}),
      this.sessionsTable.createTable().catch(() => {}),
      this.messagesTable.createTable().catch(() => {}),
      this.authTable.createTable().catch(() => {}),
      this.blobContainer.createIfNotExists({ abortSignal }).catch(() => {}),
    ]);
    abortSignal?.throwIfAborted();
    this._initialized = true;
  }

  async upsertHost(host, { maxRetries = 8 } = {}) {
    await this._ensureInit();
    const safeHostId = sanitizeId(host.hostId);
    const supportsCas = typeof this.hostsTable?.updateEntity === 'function'
      && typeof this.hostsTable?.createEntity === 'function';
    const buildEntity = (existingPayload) => {
      const nowMs = Date.now();
      const now = new Date(nowMs).toISOString();
      const parsed = existingPayload ? readPersistedHost(existingPayload) : {};
      const askRuntimeFenceAt = nextAskRuntimeFence(host, parsed, nowMs);
      if (askRuntimeFenceAt === null) return null;
      const workspaceTree = Array.isArray(host.workspaceTree)
        ? host.workspaceTree
        : (Array.isArray(parsed.workspaceTree) ? parsed.workspaceTree : []);
      const mcpServers = Array.isArray(host.mcpServers)
        ? host.mcpServers
        : (Array.isArray(parsed.mcpServers) ? parsed.mcpServers : []);
      const scheduledTasks = Array.isArray(host.scheduledTasks)
        ? host.scheduledTasks
        : (Array.isArray(parsed.scheduledTasks) ? parsed.scheduledTasks : []);
      const azureAuth = Object.hasOwn(host, 'azureAuth')
        ? sanitizeAzureAuth(host.azureAuth)
        : sanitizeAzureAuth(parsed.azureAuth);
      const githubAuth = Object.hasOwn(host, 'githubAuth')
        ? sanitizeGithubAuth(host.githubAuth)
        : sanitizeGithubAuth(parsed.githubAuth);
      const controlPlane = Object.hasOwn(host, 'controlPlane')
        ? host.controlPlane
        : parsed.controlPlane;
      const capabilities = Object.hasOwn(host, 'capabilities')
        ? sanitizeHostCapabilities(host.capabilities)
        : parsed.capabilities;
      const hasCapacityInput = ['busy', 'activeTurnsCount', 'queuedTurnsCount', 'draining', 'drainingSessionIds',
        'activeSessionIds', 'activeTurnIds']
        .some((field) => Object.hasOwn(host, field) && host[field] !== undefined);
      const capacity = hasCapacityInput ? normalizeHostCapacity(host) : normalizeHostCapacity(parsed);
      const updateStatus = Object.hasOwn(host, 'updateStatus') ? host.updateStatus : parsed.updateStatus;
      const startedAtSource = Object.hasOwn(host, 'startedAt') ? host.startedAt : parsed.startedAt;
      const askRuntimeId = Object.hasOwn(host, 'askRuntimeId') ? host.askRuntimeId : parsed.askRuntimeId;
      const record = fitHostRecordToBudget({
        hostId: safeHostId,
        displayName: String(host.displayName || parsed.displayName || host.hostId).slice(0, 60),
        adapterType: String(host.adapterType || parsed.adapterType || 'dsh'),
        status: String(host.status || parsed.status || 'online'),
        ...capacity,
        ...normalizeStoredHostTelemetry(parsed),
        ...normalizeStoredHostTelemetry(host),
        activeTurnIds: host.activeTurnIds ?? null,
        turnActivity: host.turnActivity ?? null,
        models: Array.isArray(host.models) ? host.models : (Array.isArray(parsed.models) ? parsed.models : []),
        ...(host.modelsSource || parsed.modelsSource ? { modelsSource: String(host.modelsSource || parsed.modelsSource).slice(0, 24) } : {}),
        workspaces: Array.isArray(host.workspaces) ? host.workspaces : (Array.isArray(parsed.workspaces) ? parsed.workspaces : []),
        workspaceTree,
        mcpServers,
        scheduledTasks,
        ...(azureAuth ? { azureAuth } : {}),
        ...(githubAuth ? { githubAuth } : {}),
        ...(controlPlane !== undefined ? { controlPlane } : {}),
        ...(capabilities !== undefined ? { capabilities } : {}),
        version: String(Object.hasOwn(host, 'version') ? (host.version || '') : (parsed.version || '')),
        machine: String(Object.hasOwn(host, 'machine') ? (host.machine || '') : (parsed.machine || '')).trim().slice(0, 64),
        startedAt: startedAtSource ? String(startedAtSource).slice(0, 40) : null,
        ...(askRuntimeId ? { askRuntimeId } : {}),
        ...(askRuntimeFenceAt ? { askRuntimeFenceAt } : {}),
        ...(updateStatus ? { updateStatus } : {}),
        lastSeenAt: now,
        updatedAt: now,
      });
      return {
        record,
        entity: {
          partitionKey: 'host',
          rowKey: record.hostId,
          payloadJson: JSON.stringify(record),
          lastSeenAt: now,
        },
      };
    };

    if (!supportsCas) {
      let existingPayload = null;
      const needsMerge = !Array.isArray(host.workspaceTree)
        || !Array.isArray(host.mcpServers)
        || !Array.isArray(host.scheduledTasks)
        || !Object.hasOwn(host, 'azureAuth')
        || !Object.hasOwn(host, 'githubAuth')
        || !Object.hasOwn(host, 'controlPlane')
        || !Object.hasOwn(host, 'capabilities')
        || !Object.hasOwn(host, 'machineGroupId')
        || !Object.hasOwn(host, 'loadSummary')
        || Object.hasOwn(host, 'askRuntimeId');
      if (needsMerge) {
        try {
          const existing = await this.hostsTable.getEntity('host', safeHostId);
          existingPayload = JSON.parse(existing.payloadJson || '{}');
        } catch (error) {
          if (error.statusCode !== 404) throw error;
        }
      }
      const next = buildEntity(existingPayload);
      if (!next) return null;
      const { record, entity } = next;
      await this.hostsTable.upsertEntity(entity, 'Replace');
      return record;
    }

    for (let attempt = 0; attempt < maxRetries; attempt += 1) {
      let existing = null;
      let existingPayload = null;
      try {
        existing = await this.hostsTable.getEntity('host', safeHostId);
        existingPayload = JSON.parse(existing.payloadJson || '{}');
      } catch (error) {
        if (error.statusCode !== 404) throw error;
      }
      const next = buildEntity(existingPayload);
      if (!next) return null;
      const { record, entity } = next;
      try {
        if (existing && existing.etag) {
          await this.hostsTable.updateEntity(entity, 'Replace', { etag: existing.etag });
        } else if (!existing) {
          await this.hostsTable.createEntity(entity);
        } else {
          await this.hostsTable.upsertEntity(entity, 'Replace');
        }
        return record;
      } catch (error) {
        const isConflict = existing
          ? (error?.statusCode === 412 || error?.code === 'UpdateConditionNotSatisfied' || error?.code === 'PreconditionFailed')
          : (error?.statusCode === 409 || error?.code === 'EntityAlreadyExists');
        if (isConflict && attempt + 1 < maxRetries) continue;
        throw error;
      }
    }
    throw new Error(`Host update concurrency conflict for ${safeHostId}`);
  }

  async getHost(hostId) {
    try {
      const entity = await this.hostsTable.getEntity('host', sanitizeId(hostId));
      return readPersistedHost(JSON.parse(entity.payloadJson));
    } catch (error) {
      if (error.statusCode === 404) return null;
      throw error;
    }
  }

  async listHosts() {
    await this._ensureInit();
    const out = [];
    for await (const entity of this.hostsTable.listEntities({
      queryOptions: { filter: "PartitionKey eq 'host'" },
    })) {
      try {
        out.push(readPersistedHost(JSON.parse(entity.payloadJson)));
      } catch {
        // skip malformed
      }
    }
    return out;
  }

  async deleteHost(hostId) {
    await this._ensureInit();
    try {
      await this.hostsTable.deleteEntity('host', sanitizeId(hostId));
      return true;
    } catch {
      return false;
    }
  }

  async putQueueOutbox(sessionId, outboxId, payload) {
    await this._ensureInit();
    const record = { ...payload, sessionId, outboxId };
    const raw = JSON.stringify(record);
    const packed = packMessagePayloadForTable(raw);
    const entity = {
      partitionKey: `queueOutbox:${sanitizeId(sessionId)}`, rowKey: sanitizeId(outboxId),
      createdAt: record.createdAt, ...packed.fields,
    };
    if (packed.mode === 'blob') {
      // Separate upload keys prevent a losing immutable insert from overwriting the winner's payload.
      entity.payloadBlobKey = `queue-outbox/${sanitizeId(sessionId)}/${sanitizeId(outboxId)}/${crypto.randomUUID()}.json`;
      await this.blobContainer.getBlockBlobClient(entity.payloadBlobKey).uploadData(Buffer.from(raw, 'utf8'), {
        abortSignal: roomSweepSignal(),
        blobHTTPHeaders: { blobContentType: 'application/json; charset=utf-8' },
      });
    }
    try {
      await this.messagesTable.createEntity(entity);
      return record;
    } catch (error) {
      // A transport failure may be an accepted insert; retain its blob until recovery can inspect the row.
      if (error.statusCode !== 409) throw error;
      if (entity.payloadBlobKey) {
        await this.blobContainer.getBlockBlobClient(entity.payloadBlobKey).deleteIfExists({ abortSignal: roomSweepSignal() });
      }
      return this.getQueueOutbox(sessionId, outboxId);
    }
  }

  async getQueueOutbox(sessionId, outboxId) {
    await this._ensureInit();
    let entity;
    try {
      entity = await this.messagesTable.getEntity(`queueOutbox:${sanitizeId(sessionId)}`, sanitizeId(outboxId));
    } catch (error) {
      if (error.statusCode === 404) return null;
      throw error;
    }
    const packed = unpackMessagePayloadFromTable(entity);
    const raw = packed.mode === 'blob'
      ? (await this._downloadJsonBlob(packed.blobKey)).toString('utf8')
      : packed.json;
    return JSON.parse(raw);
  }

  async listQueueOutboxes(sessionId) {
    await this._ensureInit();
    const out = [];
    for await (const entity of this.messagesTable.listEntities({
      queryOptions: {
        filter: `PartitionKey eq 'queueOutbox:${escapeOdata(sanitizeId(sessionId))}'`,
        select: ['rowKey', 'createdAt'],
      },
    })) out.push({ outboxId: entity.rowKey, createdAt: entity.createdAt });
    return out;
  }

  async listAllQueueOutboxes({ limit = 500 } = {}) {
    await this._ensureInit();
    const out = [];
    const max = Math.max(1, Math.min(1000, Math.floor(Number(limit) || 500)));
    for await (const entity of this.messagesTable.listEntities({
      queryOptions: {
        filter: "PartitionKey ge 'queueOutbox:' and PartitionKey lt 'queueOutbox;'",
        select: ['partitionKey', 'rowKey', 'createdAt'],
      },
    })) {
      const pk = String(entity.partitionKey || '');
      if (!pk.startsWith('queueOutbox:')) continue;
      out.push({
        sessionId: pk.slice('queueOutbox:'.length),
        outboxId: entity.rowKey,
        createdAt: entity.createdAt,
      });
      if (out.length >= max) break;
    }
    return out;
  }

  async deleteQueueOutbox(sessionId, outboxId) {
    await this._ensureInit();
    const pk = `queueOutbox:${sanitizeId(sessionId)}`;
    const rk = sanitizeId(outboxId);
    let entity;
    try {
      entity = await this.messagesTable.getEntity(pk, rk);
    } catch (error) {
      if (error.statusCode === 404) return;
      throw error;
    }
    // Delete Blob first: an interrupted delete remains discoverable through its Table row.
    if (entity.payloadBlobKey) {
      await this.blobContainer.getBlockBlobClient(entity.payloadBlobKey).deleteIfExists({ abortSignal: roomSweepSignal() });
    }
    try {
      await this.messagesTable.deleteEntity(pk, rk);
    } catch (error) {
      if (error.statusCode !== 404) throw error;
    }
  }

  async cleanupQueueOutboxBlobs(sessionId, before) {
    await this._ensureInit();
    const prefix = sessionId ? `queue-outbox/${sanitizeId(sessionId)}/` : 'queue-outbox/';
    for await (const blob of this.blobContainer.listBlobsFlat({ prefix })) {
      if (!(Date.parse(blob.properties?.lastModified) < before)) continue;
      const [, sid, outboxId] = blob.name.split('/');
      if (!sid || !outboxId) continue;
      const session = await this.getSession(sid);
      if (session?.queueDispatch?.outboxId === outboxId
        || session?.queueDispatch?.inputOutboxId === outboxId
        || session?.queueOutbox?.some((ref) => ref.outboxId === outboxId)) continue;
      let entity;
      try {
        entity = await this.messagesTable.getEntity(`queueOutbox:${sid}`, outboxId);
      } catch (error) {
        if (error.statusCode !== 404) throw error;
      }
      if (entity?.payloadBlobKey !== blob.name) {
        await this.blobContainer.getBlockBlobClient(blob.name).deleteIfExists();
      }
    }
  }

  async _readPendingTurnEntity(entity) {
    if (!entity || entity.ackedAt || !(Date.parse(entity.expiresAt) > Date.now())) return null;
    const packed = unpackMessagePayloadFromTable(entity);
    let json = packed.json;
    if (packed.mode === 'blob' && packed.blobKey) {
      json = (await this._downloadJsonBlob(packed.blobKey)).toString('utf8');
    }
    if (!json) return null;
    const record = JSON.parse(json);
    return Date.parse(record.expiresAt) > Date.now() ? record : null;
  }

  async enqueuePendingTurn(hostId, turnId, envelope, {
    ttlMs = 15 * 60 * 1000, dispatchLeaseUntil = 0, dispatchLeaseSeq = 0, dispatchLeaseToken = '', reportAcknowledged = false,
  } = {}) {
    await this._ensureInit();
    const safeHostId = sanitizeId(hostId);
    const safeTurnId = sanitizeId(turnId || (envelope && envelope.turnId));
    if (!safeHostId || !safeTurnId || !envelope || typeof envelope !== 'object') return null;
    envelope = await require('./authRouting').prepareHostEnvelope(this, safeHostId, envelope);
    const now = Date.now();
    const boundedTtl = Math.max(30 * 1000, Math.min(7 * 86400000, Number(ttlMs) || 15 * 60 * 1000));
    const fence = {
      dispatchLeaseUntil: Number(dispatchLeaseUntil) || 0,
      dispatchLeaseSeq: Number(dispatchLeaseSeq) || 0,
      dispatchLeaseToken: String(dispatchLeaseToken || ''),
    };
    const fenced = hasPendingLeaseFence(fence);
    const record = {
      hostId: safeHostId,
      turnId: safeTurnId,
      sessionId: sanitizeId(envelope.sessionId || ''),
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + boundedTtl).toISOString(),
      ...(fence.dispatchLeaseUntil > 0 ? { dispatchLeaseUntil: fence.dispatchLeaseUntil } : {}),
      ...(fence.dispatchLeaseSeq > 0 ? { dispatchLeaseSeq: fence.dispatchLeaseSeq } : {}),
      ...(fence.dispatchLeaseToken ? { dispatchLeaseToken: fence.dispatchLeaseToken } : {}),
      envelope,
    };
    const rawJson = JSON.stringify(record);
    const packed = packMessagePayloadForTable(rawJson);
    const entity = {
      partitionKey: `pendingTurn:${safeHostId}`,
      rowKey: safeTurnId,
      sessionId: record.sessionId,
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
      ...(fence.dispatchLeaseUntil > 0 ? { dispatchLeaseUntil: fence.dispatchLeaseUntil } : {}),
      ...(fence.dispatchLeaseSeq > 0 ? { dispatchLeaseSeq: fence.dispatchLeaseSeq } : {}),
      ...(fence.dispatchLeaseToken ? { dispatchLeaseToken: fence.dispatchLeaseToken } : {}),
      ...packed.fields,
    };
    if (packed.mode === 'blob') {
      const suffix = fenced ? `-${fence.dispatchLeaseSeq || fence.dispatchLeaseUntil}-${crypto.randomUUID()}` : '';
      const blobKey = `pending-turns/${safeHostId}/${safeTurnId}${suffix}.json`;
      const blockBlob = this.blobContainer.getBlockBlobClient(blobKey);
      const buf = Buffer.from(rawJson, 'utf8');
      await blockBlob.uploadData(buf, {
        abortSignal: roomSweepSignal(),
        blobHTTPHeaders: { blobContentType: 'application/json; charset=utf-8' },
      });
      entity.payloadBlobKey = blobKey;
    }
    if (!fenced) {
      await this.messagesTable.upsertEntity(entity, 'Replace');
      return record;
    }
    const leaseExpired = () => fence.dispatchLeaseUntil > 0 && Date.now() >= fence.dispatchLeaseUntil;
    let matchedLease = false;
    for (let attempt = 0; attempt < 8 && !leaseExpired(); attempt++) {
      let existing;
      try {
        existing = await this.messagesTable.getEntity(entity.partitionKey, entity.rowKey);
      } catch (error) {
        if (error.statusCode !== 404) throw error;
      }
      if (leaseExpired()) break;
      if (existing) {
        if (existing.ackedAt && !canReclaimUnsentTurn(existing, fence)) break;
        const cmp = pendingLeaseCompare(existing, fence);
        if (cmp > 0) break;
        if (cmp === 0 && Date.parse(existing.expiresAt) > Date.now()) {
          matchedLease = true;
          break;
        }
      }
      try {
        if (existing) await this.messagesTable.updateEntity(entity, 'Replace', { etag: existing.etag });
        else await this.messagesTable.createEntity(entity);
        return record;
      } catch (error) {
        if ([409, 412, 404].includes(error.statusCode)) continue;
        let current = null;
        let readOk = false;
        try {
          current = await this.messagesTable.getEntity(entity.partitionKey, entity.rowKey);
          readOk = true;
        } catch (readErr) {
          if (readErr.statusCode === 404) readOk = true;
        }
        if (readOk && entity.payloadBlobKey && current?.payloadBlobKey !== entity.payloadBlobKey) {
          await this.blobContainer.getBlockBlobClient(entity.payloadBlobKey)
            .deleteIfExists({ abortSignal: roomSweepSignal() }).catch(() => {});
        }
        if (current && pendingLeaseCompare(current, fence) === 0) {
          if (current.ackedAt) return reportAcknowledged ? { acknowledged: true } : null;
          const committed = await this._readPendingTurnEntity(current);
          if (committed) return committed;
        }
        throw error;
      }
    }
    let latestEntity = null;
    let latestReadOk = false;
    try {
      latestEntity = await this.messagesTable.getEntity(entity.partitionKey, entity.rowKey);
      latestReadOk = true;
    } catch (readErr) {
      if (readErr.statusCode === 404) latestReadOk = true;
    }
    if (entity.payloadBlobKey && latestReadOk && latestEntity?.payloadBlobKey !== entity.payloadBlobKey) {
      await this.blobContainer.getBlockBlobClient(entity.payloadBlobKey)
        .deleteIfExists({ abortSignal: roomSweepSignal() }).catch(() => {});
    }
    const latestFence = pendingLeaseCompare(latestEntity, fence);
    if (latestEntity?.ackedAt) return reportAcknowledged && latestFence === 0 ? { acknowledged: true } : null;
    if (leaseExpired() || latestFence > 0) return null;
    if (matchedLease && latestFence === 0) {
      const committed = await this._readPendingTurnEntity(latestEntity);
      if (committed) return committed;
    }
    throw new Error('Concurrent pending turn update conflict exceeded retries.');
  }

  async _listPendingTurnRefs(filter, cap, now, deadlineMs) {
    if (Date.now() >= deadlineMs) return [];
    const out = [];
    const controller = new AbortController();
    const { signal } = controller;
    const stopped = () => signal.aborted || Date.now() >= deadlineMs;
    const scan = async () => {
      await this._ensureInit();
      if (stopped()) return;
      // The queue row is committed after its payload, so the count needs neither Blob reads nor cleanup.
      for await (const entity of this.messagesTable.listEntities({
        queryOptions: { filter, select: ['RowKey', 'createdAt', 'expiresAt', 'ackedAt'] },
        abortSignal: signal,
      })) {
        if (stopped()) break;
        if (entity.ackedAt || !(Date.parse(entity.expiresAt) > now)) continue;
        out.push({ turnId: entity.rowKey, createdAt: entity.createdAt });
        if (out.length >= cap) break;
      }
    };
    let timer;
    try {
      const read = scan().catch((error) => { if (!stopped()) throw error; });
      if (Number.isFinite(deadlineMs)) {
        await Promise.race([read, new Promise((resolve) => {
          timer = setTimeout(() => { controller.abort(); resolve(); }, Math.max(0, deadlineMs - Date.now()));
        })]);
      } else {
        await read;
      }
    } finally {
      clearTimeout(timer);
    }
    return out;
  }

  async listPendingTurns(hostId, { limit = 20, now = Date.now(), sessionId = '', metadataOnly = false, deadlineMs = Infinity } = {}) {
    const safeHostId = sanitizeId(hostId);
    if (!safeHostId) return [];
    const pk = `pendingTurn:${safeHostId}`;
    const filter = `PartitionKey eq '${pk}'${sessionId ? ` and sessionId eq '${escapeOdata(sanitizeId(sessionId))}'` : ''}`;
    const cap = Math.max(1, Math.min(50, Number(limit) || 20));
    if (metadataOnly) return this._listPendingTurnRefs(filter, cap, now, deadlineMs);
    await this._ensureInit();
    const out = [];
    const expiredRows = [];
    for await (const entity of this.messagesTable.listEntities({
      queryOptions: { filter },
    })) {
      const exp = Date.parse(entity.expiresAt || '');
      if (Number.isFinite(exp) && exp <= now) {
        expiredRows.push({ rowKey: entity.rowKey, etag: entity.etag });
        continue;
      }
      if (entity.ackedAt) continue;
      try {
        const unpacked = unpackMessagePayloadFromTable(entity);
        let raw = unpacked.json;
        if (unpacked.mode === 'blob' && unpacked.blobKey) {
          raw = (await this._downloadJsonBlob(unpacked.blobKey)).toString('utf8');
        }
        if (!raw) continue;
        const parsed = JSON.parse(raw);
        const recExp = Date.parse(parsed.expiresAt || '');
        if (Number.isFinite(recExp) && recExp <= now) {
          expiredRows.push({ rowKey: entity.rowKey, etag: entity.etag });
          continue;
        }
        out.push(parsed);
      } catch {
        // skip malformed entry
      }
    }
    for (const { rowKey, etag } of expiredRows) {
      // Don't delete a new fenced reservation that replaced the expired list result.
      await this.messagesTable.deleteEntity(pk, rowKey, { etag }).catch((error) => {
        if (![404, 412].includes(error.statusCode)) console.warn('[pending-turns] Expired row cleanup deferred.', error.statusCode || error.name);
      });
    }
    out.sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
    return out.slice(0, cap);
  }

  async getPendingTurn(hostId, turnId) {
    await this._ensureInit();
    let entity;
    try {
      entity = await this.messagesTable.getEntity(`pendingTurn:${sanitizeId(hostId)}`, sanitizeId(turnId));
    } catch (error) {
      if (error.statusCode === 404) return null;
      throw error;
    }
    return this._readPendingTurnEntity(entity);
  }

  async ackPendingTurn(hostId, turnId, { expectedDigest, retireUnsent = false } = {}) {
    await this._ensureInit();
    const safeHostId = sanitizeId(hostId);
    const safeTurnId = sanitizeId(turnId);
    if (!safeHostId || !safeTurnId) return false;
    const pk = `pendingTurn:${safeHostId}`;
    for (let attempt = 0; attempt < 8; attempt++) {
      let existing;
      try {
        existing = await this.messagesTable.getEntity(pk, safeTurnId);
      } catch (error) {
        if (error.statusCode === 404) return false;
        throw error;
      }
      if (existing.ackedAt) return false;
      if (expectedDigest) {
        const pending = await this._readPendingTurnEntity(existing);
        if (!pending || pendingTurnDigest(pending) !== expectedDigest) return false;
        if (!existing.etag) throw new Error('Missing ETag on pending turn acknowledgement.');
      }
      if (hasPendingLeaseFence(existing)) {
        const tombstone = {
          partitionKey: pk,
          rowKey: safeTurnId,
          sessionId: '',
          createdAt: existing.createdAt || new Date().toISOString(),
          expiresAt: existing.expiresAt || new Date(Date.now() + 15 * 60 * 1000).toISOString(),
          ...(Number(existing.dispatchLeaseUntil || 0) > 0 ? { dispatchLeaseUntil: Number(existing.dispatchLeaseUntil) } : {}),
          ...(Number(existing.dispatchLeaseSeq || 0) > 0 ? { dispatchLeaseSeq: Number(existing.dispatchLeaseSeq) } : {}),
          ...(existing.dispatchLeaseToken ? { dispatchLeaseToken: String(existing.dispatchLeaseToken) } : {}),
          ...(retireUnsent && expectedDigest ? { retiredUnsent: true } : {}),
          ackedAt: new Date().toISOString(),
        };
        try {
          await this.messagesTable.updateEntity(tombstone, 'Replace', { etag: existing.etag });
          if (existing.payloadBlobKey) {
            await this.blobContainer.getBlockBlobClient(existing.payloadBlobKey)
              .deleteIfExists({ abortSignal: roomSweepSignal() }).catch(() => {});
          }
          return true;
        } catch (error) {
          if (error.statusCode === 404) return false;
          if (error.statusCode === 412) continue;
          throw error;
        }
      }
      try {
        await this.messagesTable.deleteEntity(pk, safeTurnId, expectedDigest ? { etag: existing.etag } : undefined);
        return true;
      } catch (error) {
        if (error.statusCode === 404 || (expectedDigest && error.statusCode === 412)) return false;
        throw error;
      }
    }
    throw new Error('Concurrent pending turn ack conflict exceeded retries.');
  }

  async deletePendingTurnsForSession(hostId, sessionId, { beforeRunnerEpoch } = {}) {
    await this._ensureInit();
    const safeHostId = sanitizeId(hostId);
    const safeSessionId = sanitizeId(sessionId);
    if (!safeHostId || !safeSessionId) return 0;
    const pk = `pendingTurn:${safeHostId}`;
    let removed = 0;
    for await (const entity of this.messagesTable.listEntities({
      queryOptions: { filter: `PartitionKey eq '${pk}'` },
    })) {
      if (String(entity.sessionId || '') !== safeSessionId) continue;
      if (beforeRunnerEpoch) {
        if (!precedesRunnerEpoch(await this._readPendingTurnEntity(entity), beforeRunnerEpoch)) continue;
        if (!entity.etag) throw new Error('Missing ETag on old-runner pending turn.');
      }
      try {
        await this.messagesTable.deleteEntity(pk, entity.rowKey, { etag: entity.etag });
        removed += 1;
      } catch (error) {
        if (error.statusCode === 404 || error.statusCode === 412) continue;
        if (beforeRunnerEpoch) throw error;
        // Verifier and work-order cancellation must continue even when a pending row cannot be deleted.
        console.warn('[pending-turns] Session cleanup deferred.', safeSessionId, entity.rowKey, error.statusCode || error.name);
      }
    }
    return removed;
  }

  async createSession({
    sessionId,
    memberId,
    hostId,
    title,
    agentType = 'dsh',
    kind = 'direct',
    participants = null,
    participantConfigs = null,
    leadHostId = '',
    autoSummarizeAll = false,
    maxHops = 5,
    maxParallelWorkers = 5,
    projectRepo = null,
    toolkits = null,
    workspaceKey,
    workspaceId = '',
    workspaceTitle = '',
    workspacePath = '',
    dshSessionId = '',
    nativeBindingGeneration = '',
    sourceSessionId = '',
    sourceSessionTitle = '',
    sourceTurnId = '',
    workOrderId = '',
    workOrderRoomId = '',
    isSuperMaster = false,
    sessionRole = '',
    parentSuperMasterSessionId = '',
    targetWorkOrderId = '',
    targetWorkOrderRoomId = '',
    verificationRunId = '',
    preferredModel = '',
    previousSessionId = '',
    handoverSummary = '',
    handoverRecentOffset = null,
    allowPeerMessages = false,
    blockedPeerSessionIds = [],
    azureContext = null,
    chatPreferences = null,
    queuedTurns = [],
    ifNotExists = false,
  }) {
    await this._ensureInit();
    const id = sanitizeId(sessionId) || `s_${crypto.randomBytes(8).toString('hex')}`;
    const now = new Date().toISOString();
    const isRoom = kind === 'room';
    const superMaster = !isRoom && (Boolean(isSuperMaster) || sessionRole === 'super_master');
    const cleanLead = sanitizeId(leadHostId);
    const cleanBlockedPeers = Array.isArray(blockedPeerSessionIds)
      ? Array.from(new Set(blockedPeerSessionIds.map((sid) => sanitizeId(sid)).filter(Boolean))).slice(0, 50)
      : [];
    const cleanPreferredModel = String(preferredModel || '').trim().slice(0, 100);
    const initialQueuedTurns = Array.isArray(queuedTurns)
      ? queuedTurns.map((item) => ({ ...item, sessionId: id }))
      : [];
    const initialQueueReceipts = initialQueuedTurns
      .filter((item) => item && item.clientItemId && item.id)
      .map((item) => ({ memberId: item.createdBy || memberId, clientItemId: item.clientItemId, itemId: item.id }))
      .slice(-50);
    const session = {
      ...(azureContext ? { azureContext: require('./azureRouting').cleanContext(azureContext) } : {}),
      sessionId: id,
      memberId,
      hostId,
      agentType,
      kind: isRoom ? 'room' : 'direct',
      ...(superMaster ? {
        isSuperMaster: true,
        runnerEpoch: 1,
        activeRunner: { hostId, runnerEpoch: 1 },
        hostWatermarks: {},
        previousSessionId: sanitizeId(previousSessionId),
        ...buildStoredHandover(previousSessionId, handoverSummary, handoverRecentOffset),
        sessionRole: INTERNAL_SUPER_MASTER_ROLES.includes(sessionRole) ? sessionRole : 'super_master',
        ...(INTERNAL_SUPER_MASTER_ROLES.includes(sessionRole) ? {
          hidden: true, localEditPolicy: 'orchestrate_only',
          parentSuperMasterSessionId: sanitizeId(parentSuperMasterSessionId),
          targetWorkOrderId: sanitizeId(targetWorkOrderId),
          targetWorkOrderRoomId: sanitizeId(targetWorkOrderRoomId),
          verificationRunId: sanitizeId(verificationRunId),
        } : {}),
        ...(cleanPreferredModel ? { preferredModel: cleanPreferredModel } : {}),
      } : {}),
      ...(isRoom ? {
        participants: Array.isArray(participants) ? participants.map((p) => sanitizeId(p)).filter(Boolean) : [hostId].filter(Boolean),
        participantConfigs: (participantConfigs && typeof participantConfigs === 'object' && !Array.isArray(participantConfigs)) ? participantConfigs : {},
        ...(cleanLead ? { leadHostId: cleanLead } : {}),
        autoSummarizeAll: Boolean(autoSummarizeAll),
        maxHops: Number.isFinite(Number(maxHops)) ? Math.max(0, Math.min(20, Math.floor(Number(maxHops)))) : 5,
        maxParallelWorkers: Number.isFinite(Number(maxParallelWorkers)) ? Math.max(1, Math.min(8, Math.floor(Number(maxParallelWorkers)))) : 5,
        ...(projectRepo && typeof projectRepo === 'object' ? { projectRepo } : {}),
        ...(Array.isArray(toolkits) && toolkits.length > 0 ? { toolkits } : {}),
      } : {}),
      workspaceKey: workspaceKey || memberId,
      workspaceId: String(workspaceId || '').slice(0, 80),
      workspaceTitle: String(workspaceTitle || '').slice(0, 60),
      workspacePath: String(workspacePath || '').slice(0, 260),
      dshSessionId: String(dshSessionId || '').slice(0, 100),
      ...(nativeBindingGeneration ? { nativeBindingGeneration } : {}),
      allowPeerMessages: Boolean(allowPeerMessages),
      blockedPeerSessionIds: cleanBlockedPeers,
      ...(sourceSessionId ? { sourceSessionId: sanitizeId(sourceSessionId) } : {}),
      ...(sourceSessionTitle ? { sourceSessionTitle: String(sourceSessionTitle).slice(0, 80) } : {}),
      ...(sourceTurnId ? { sourceTurnId: String(sourceTurnId).slice(0, 80) } : {}),
      ...(workOrderId ? { workOrderId: sanitizeId(workOrderId) } : {}),
      ...(workOrderRoomId ? { workOrderRoomId: sanitizeId(workOrderRoomId) } : {}),
      title: String(title || (isRoom ? 'Group Chat' : '新对话')).slice(0, 80),
      createdAt: now,
      updatedAt: now,
      lastMessagePreview: '',
      messageCount: 0,
      ...(chatPreferences && typeof chatPreferences === 'object' ? { chatPreferences } : {}),
      queuedTurns: initialQueuedTurns,
      ...(initialQueueReceipts.length > 0 ? { queueReceipts: initialQueueReceipts } : {}),
      queueEditLock: null,
      queueVersion: initialQueuedTurns.length > 0 ? 1 : 0,
      queueCollapsed: false,
    };
    await require('./azureRouting').initializeSessionAzureContext(this, session);
    const entity = {
      partitionKey: 'session',
      rowKey: id,
      memberId,
      hostId,
      updatedAt: now,
      ...packSessionPayloadForTable(session),
    };
    if (ifNotExists) {
      try {
        await this.sessionsTable.createEntity(entity);
      } catch (error) {
        if (error.statusCode !== 409) throw error;
        const existing = await this.getSession(id);
        if (!existing) throw error;
        return existing;
      }
    } else await this.sessionsTable.upsertEntity(entity, 'Replace');
    return session;
  }

  async getSession(sessionId, { readOnly = false, abortSignal } = {}) {
    if (!readOnly) await this._ensureInit();
    try {
      const entity = await this.sessionsTable.getEntity('session', sanitizeId(sessionId), { abortSignal });
      return JSON.parse(unpackMessagePayloadFromTable(entity).json);
    } catch (error) {
      if (error.statusCode === 404) return null;
      throw error;
    }
  }

  async listSessionsForMember(memberId, includeAll = false, { sweepAfterId, limit, abortSignal } = {}) {
    await this._ensureInit();
    const sessionsOnly = `PartitionKey eq 'session' and RowKey lt '${githubOperations.statusRowPrefix}'`;
    const filter = includeAll
      ? sessionsOnly
      : `${sessionsOnly} and memberId eq '${escapeOdata(memberId)}'`;
    const out = [];
    const paged = sweepAfterId !== undefined;
    const rows = paged ? sweepTableRows(this.sessionsTable, filter, sweepAfterId, limit, abortSignal)
      : this.sessionsTable.listEntities({ queryOptions: { filter }, abortSignal });
    for await (const entity of rows) {
      try {
        out.push(JSON.parse(unpackMessagePayloadFromTable(entity).json));
      } catch {
        // skip
      }
      if (paged && out.length === limit) break;
    }
    return paged ? out : out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async mutateSession(sessionId, mutator, { maxRetries = 8, preserveUpdatedAt = false, githubStatusLease } = {}) {
    await this._ensureInit();
    const id = sanitizeId(sessionId);
    for (let attempt = 0; attempt < maxRetries; attempt += 1) {
      let entity;
      try {
        entity = await this.sessionsTable.getEntity('session', id);
      } catch (error) {
        if (error.statusCode === 404) return { session: null, result: null };
        throw error;
      }
      const existing = JSON.parse(unpackMessagePayloadFromTable(entity).json);
      const outcome = await mutator(JSON.parse(JSON.stringify(existing)));
      if (!outcome || outcome.abort) {
        return { session: existing, result: outcome ? outcome.result : null };
      }
      const patch = outcome.patch && typeof outcome.patch === 'object' ? outcome.patch : {};
      const updated = { ...existing, ...patch, updatedAt: preserveUpdatedAt ? existing.updatedAt : new Date().toISOString() };
      const sessionWrite = {
        partitionKey: 'session',
        rowKey: updated.sessionId,
        memberId: updated.memberId,
        hostId: updated.hostId,
        updatedAt: updated.updatedAt,
        ...packSessionPayloadForTable(updated),
      };
      try {
        if (githubStatusLease) {
          const guard = await githubOperations.guardGithubStatusBatch(this, githubStatusLease);
          if (!guard) return { session: existing, result: null };
          await this.sessionsTable.submitTransaction([guard, ['update', sessionWrite, 'Replace', { etag: entity.etag }]]);
        } else {
          await this.sessionsTable.updateEntity(sessionWrite, 'Replace', { etag: entity.etag });
        }
        return { session: updated, result: outcome.result !== undefined ? outcome.result : null };
      } catch (err) {
        if (err && (err.statusCode === 412 || /PreconditionFailed|UpdateConditionNotSatisfied/i.test(String(err.message || '')))) {
          continue;
        }
        throw err;
      }
    }
    throw new Error('Concurrent session update conflict exceeded retries.');
  }

  async updateSession(sessionId, patch) {
    const { session } = await this.mutateSession(sessionId, () => ({ patch }));
    if (session) this._bumpLedgerRevision();
    return session;
  }

  async rolloverSuperMasterSession(sessionId, handoverSummary, options) {
    return rolloverSuperMasterSession(this, sessionId, handoverSummary, options);
  }

  async deleteSession(sessionId) {
    await this._ensureInit();
    const id = sanitizeId(sessionId);
    if (!id) return false;
    try {
      await this.sessionsTable.deleteEntity('session', id);
    } catch {
      return false;
    }
    const filter = `PartitionKey eq '${escapeOdata(id)}'`;
    const deletions = [];
    for await (const entity of this.messagesTable.listEntities({
      queryOptions: { filter, select: ['partitionKey', 'rowKey'] },
    })) {
      deletions.push(this.messagesTable.deleteEntity(entity.partitionKey, entity.rowKey).catch(() => {}));
    }
    if (deletions.length > 0) {
      await Promise.all(deletions);
    }
    const woPk = `wo_${id}`;
    const woDeletions = [];
    for await (const entity of this.sessionsTable.listEntities({
      queryOptions: { filter: `PartitionKey eq '${escapeOdata(woPk)}'`, select: ['partitionKey', 'rowKey'] },
    })) {
      woDeletions.push(this.sessionsTable.deleteEntity(entity.partitionKey, entity.rowKey).catch(() => {}));
    }
    if (woDeletions.length > 0) {
      await Promise.all(woDeletions);
    }
    for (const { outboxId } of await this.listQueueOutboxes(id)) await this.deleteQueueOutbox(id, outboxId);
    this._bumpLedgerRevision();
    return true;
  }

  _downloadJsonBlob(blobKey, signal) {
    const abortSignal = roomSweepSignal(signal);
    abortSignal?.throwIfAborted();
    return this.blobContainer.getBlockBlobClient(blobKey).downloadToBuffer(0, undefined, { abortSignal });
  }

  async _packWorkOrderPayload(record) {
    const raw = JSON.stringify(record);
    const packed = packMessagePayloadForTable(raw);
    if (packed.mode !== 'blob') return packed.fields;
    const blobKey = `work-orders/${record.roomId}/${record.workOrderId}/${crypto.randomBytes(16).toString('hex')}.json`;
    await this.blobContainer.getBlockBlobClient(blobKey).uploadData(Buffer.from(raw, 'utf8'), {
      abortSignal: roomSweepSignal(),
      blobHTTPHeaders: { blobContentType: 'application/json; charset=utf-8' },
    });
    const listSummaryJson = serializeWorkOrderListSummary(record);
    return {
      ...packed.fields,
      payloadBlobKey: blobKey,
      ...(listSummaryJson ? { listSummaryJson } : {}),
    };
  }

  async _readWorkOrderPayload(entity, { projection = 'full', allowBlobRead = true, abortSignal } = {}) {
    abortSignal?.throwIfAborted();
    if (projection === 'summary' && typeof entity.listSummaryJson === 'string' && entity.listSummaryJson) {
      try {
        const summary = JSON.parse(entity.listSummaryJson);
        if (allowBlobRead && summary.inboxPrIdentityVersion !== WORK_ORDER_INBOX_PR_IDENTITY_VERSION) {
          summary.legacyInboxSummary = true;
        }
        return summary;
      } catch {}
    }
    const unpacked = unpackMessagePayloadFromTable(entity);
    if (unpacked.mode === 'blob' && !allowBlobRead) return null;
    const raw = unpacked.mode === 'blob'
      ? (await this._downloadJsonBlob(unpacked.blobKey, abortSignal)).toString('utf8')
      : unpacked.json;
    const parsed = JSON.parse(raw);
    return (projection === 'summary' && unpacked.mode === 'blob') ? buildWorkOrderListSummary(parsed) : parsed;
  }

  async _commitExecutor(roomId, lease, orderAction, previous) {
    const address = dispatchAddress(roomId, lease.key, lease.leaseId);
    try {
      const row = await this.sessionsTable.getEntity(address.partitionKey, address.rowKey);
      const record = JSON.parse(row.payloadJson);
      if (!currentExecutor(record, orderAction[1].rowKey, lease)) return false;
      if (!row.etag || row.etag === '*') throw new Error('An executor claim requires a storage ETag.');
      // Takeover and publication compete on this exact ETag. A loser cannot leave an order or append behind.
      const payloadJson = JSON.stringify({ ...record, committed: !lease.temporary });
      await writeOrder(this.sessionsTable, orderAction, previous,
        ['update', { ...address, payloadJson }, 'Replace', { etag: row.etag }]);
      return true;
    } catch (error) {
      if (error.statusCode === 404) return false;
      throw error;
    }
  }

  async createWorkOrder(roomId, workOrder, { ifAbsent = false, executor } = {}) {
    await this._ensureInit();
    const rid = sanitizeId(roomId);
    const wid = sanitizeId(workOrder && workOrder.workOrderId) || `wo_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const now = new Date().toISOString();
    const record = fitWorkOrderRecordToBudget({
      ...workOrder,
      workOrderId: wid,
      roomId: rid,
      createdAt: (workOrder && workOrder.createdAt) || now,
      updatedAt: now,
    });
    const entity = {
      partitionKey: `wo_${rid}`,
      rowKey: wid,
      roomId: rid,
      updatedAt: now,
      ...await this._packWorkOrderPayload(record),
    };
    const discard = async () => {
      if (entity.payloadBlobKey) await this.blobContainer.getBlockBlobClient(entity.payloadBlobKey).deleteIfExists();
      return null;
    };
    try {
      if (executor) {
        if (!await this._commitExecutor(rid, executor, ['create', entity])) return discard();
      } else await writeOrder(this.sessionsTable, ['create', entity]);
    } catch (error) {
      if (error.statusCode !== 409 && !(executor && error.statusCode === 412)) throw error;
      if (executor || ifAbsent) return discard();
      // An unconditional upsert could erase a concurrent checkpoint reservation.
      let writing = false;
      try {
        const prior = await this.sessionsTable.getEntity(entity.partitionKey, wid);
        if (!prior.etag || prior.etag === '*') throw new Error('Work order replacement requires a storage ETag.');
        if (prior.checkpointSessionId) await invalidateWakeCheckpoint(this, prior);
        writing = true;
        await writeOrder(this.sessionsTable, ['update', entity, 'Replace', { etag: prior.etag }], prior);
      } catch (conflict) {
        if (!writing || [404, 412].includes(conflict.statusCode)) await discard();
        throw conflict;
      }
    }
    this._bumpLedgerRevision();
    return record;
  }

  async getWorkOrder(roomId, workOrderId, { readOnly = false, abortSignal } = {}) {
    if (!readOnly) await this._ensureInit();
    const rid = sanitizeId(roomId);
    const wid = sanitizeId(workOrderId);
    try {
      const entity = await this.sessionsTable.getEntity(`wo_${rid}`, wid, { abortSignal });
      return await this._readWorkOrderPayload(entity);
    } catch (error) {
      if (error.statusCode === 404) return null;
      throw error;
    }
  }

  async listWorkOrders(roomId, limit = 50, {
    includeAll = false, sweepAfterId, abortSignal, projection = 'full', allowBlobRead = true,
  } = {}) {
    await this._ensureInit();
    const rid = sanitizeId(roomId);
    const filter = `PartitionKey eq 'wo_${escapeOdata(rid)}' and RowKey ge '-'`;
    const paged = sweepAfterId !== undefined;
    if (paged) {
      const page = [];
      for await (const entity of sweepTableRows(this.sessionsTable, filter, sweepAfterId, limit, abortSignal)) {
        page.push(entity);
        if (page.length === limit) break;
      }
      const loaded = await Promise.allSettled(page.map((entity) => this._readWorkOrderPayload(entity, { projection, allowBlobRead })));
      return loaded.map((result) => {
        if (result.status === 'rejected') throw result.reason;
        return result.value;
      }).filter(Boolean);
    }
    const entities = [];
    for await (const entity of this.sessionsTable.listEntities({ queryOptions: { filter }, abortSignal })) {
      entities.push(entity);
    }
    const out = await mapWithConcurrency(
      entities,
      WORK_ORDER_BLOB_READ_CONCURRENCY,
      (entity) => this._readWorkOrderPayload(entity, { projection, allowBlobRead }),
    );
    return out.filter(Boolean)
      .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
      .slice(0, includeAll ? undefined : Math.max(1, Math.min(200, Number(limit) || 50)));
  }

  async getWorkOrderLedgerSources(roomIds) {
    await this._ensureInit();
    this._workOrderLedgerIndex ||= new WorkOrderLedgerIndex(this.sessionsTable, this.blobContainer,
      (rows) => mapWithConcurrency(rows, WORK_ORDER_BLOB_READ_CONCURRENCY,
        (row) => this._readWorkOrderPayload(row, { projection: 'summary' })));
    const index = this._workOrderLedgerIndex;
    this._azureLedgerPages ||= new AzureLedgerPageCache(this.sessionsTable, this.blobContainer);
    const heads = await mapWithConcurrency(roomIds, 8, (id) => index.head(id));
    return {
      revision: heads.map(({ generation, revision }) => [generation, revision]),
      pages: this._azureLedgerPages,
      load: async () => {
        const entries = await mapWithConcurrency(roomIds, 8, (id, i) => index.load(id, heads[i]));
        return entries.every(Boolean) ? entries.map(({ records }) => Array.from(records.values(), ([, order]) => order)) : null;
      },
    };
  }

  async listLiveE2eWorkOrderPage(after, limit, signal) {
    await this._ensureInit();
    const rows = [];
    const collect = async (filter, afterId = '') => {
      if (rows.length === limit) return;
      for await (const row of sweepTableRows(this.sessionsTable, `${filter} and RowKey ge '-'`, afterId, limit - rows.length, signal)) {
        rows.push(row);
        if (rows.length === limit) break;
      }
    };
    const partition = after && `wo_${escapeOdata(after.roomId)}`;
    const dispatch = WORK_ORDER_DISPATCH_PARTITION;
    if (partition && partition !== dispatch) await collect(`PartitionKey eq '${partition}'`, after.workOrderId);
    if (!partition || partition < dispatch) {
      const lower = partition ? `PartitionKey gt '${partition}'` : "PartitionKey ge 'wo_'";
      await collect(`${lower} and PartitionKey lt '${dispatch}'`);
    }
    if (!partition || partition <= dispatch) {
      // Reservations have no Table roomId property; real rows in a room named "dispatch" do.
      await collect(`PartitionKey eq '${dispatch}' and roomId eq 'dispatch'`, partition === dispatch ? after.workOrderId : '');
    }
    const lower = partition && partition > dispatch ? partition : dispatch;
    await collect(`PartitionKey gt '${lower}' and PartitionKey lt 'wo\`'`);
    return mapWithConcurrency(rows, WORK_ORDER_BLOB_READ_CONCURRENCY, async (row) => {
      const order = await this._readWorkOrderPayload(row, { projection: 'summary', abortSignal: signal });
      if (!order || row.partitionKey !== `wo_${order.roomId}` || row.rowKey !== order.workOrderId) {
        throw new Error('Invalid live E2E work-order row identity.');
      }
      return order;
    });
  }

  async getWorkOrderIssueLink(repo, roomId, workOrderId) {
    await this._ensureInit();
    return issueLinks.getAzureLink(this.sessionsTable, repo, roomId, workOrderId);
  }

  async *listWorkOrderIssueLinks(issue, options) {
    if (!options?.strict) await this._ensureInit();
    yield* issueLinks.listAzureLinks(this.sessionsTable, issue, options);
  }

  async nextIssuePatrolIssue(repo, after, signal) {
    return issueLinks.nextAzurePatrolIssue(this.sessionsTable, repo, after, signal);
  }

  async getIssuePatrolCheckpoint(repo, signal) {
    return issueLinks.getAzurePatrolCheckpoint(this.sessionsTable, repo, signal);
  }

  async saveIssuePatrolCheckpoint(repo, version, cursor) {
    await this._ensureInit();
    return issueLinks.saveAzurePatrolCheckpoint(this.sessionsTable, repo, version, cursor);
  }

  async saveWorkOrderIssueLink(input, authorize) {
    await this._ensureInit();
    return issueLinks.saveAzureLink(this.sessionsTable, input, authorize);
  }

  async getBulkResolveRequest(memberId, key) {
    await this._ensureInit();
    const rowKey = crypto.createHash('sha256').update(JSON.stringify([memberId, key])).digest('hex');
    try {
      const entity = await this.sessionsTable.getEntity('bulk_resolve', rowKey);
      return JSON.parse(entity.payloadJson);
    } catch (error) {
      if (error.statusCode === 404) return null;
      throw error;
    }
  }

  async reserveBulkResolveRequest(memberId, key, request) {
    await this._ensureInit();
    const rowKey = crypto.createHash('sha256').update(JSON.stringify([memberId, key])).digest('hex');
    try {
      await this.sessionsTable.createEntity({ partitionKey: 'bulk_resolve', rowKey, payloadJson: JSON.stringify(request) });
      return request;
    } catch (error) {
      if (error.statusCode !== 409) throw error;
      return this.getBulkResolveRequest(memberId, key);
    }
  }

  async reserveWorkOrderDispatch(roomId, dispatchKey, candidate, { allowReplace } = {}) {
    await this._ensureInit();
    const { partitionKey, rowKey } = dispatchAddress(roomId, dispatchKey, candidate.leaseId);
    const payloadJson = JSON.stringify(candidate);
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await this.sessionsTable.createEntity({ partitionKey, rowKey, payloadJson });
        return { reserved: true, reservation: structuredClone(candidate) };
      } catch (error) {
        if (error.statusCode !== 409) throw error;
      }
      let entity;
      try {
        entity = await this.sessionsTable.getEntity(partitionKey, rowKey);
      } catch (error) {
        if (error.statusCode === 404) continue;
        throw error;
      }
      const existing = JSON.parse(entity.payloadJson);
      if (typeof allowReplace === 'function' && await allowReplace(structuredClone(existing))) {
        try {
          await this.sessionsTable.updateEntity(
            { partitionKey, rowKey, payloadJson },
            'Replace',
            { etag: entity.etag },
          );
          return { reserved: true, reservation: structuredClone(candidate) };
        } catch (error) {
          if (error.statusCode === 412 || error.statusCode === 404) continue;
          throw error;
        }
      }
      return { reserved: false, reservation: existing };
    }
    try {
      const entity = await this.sessionsTable.getEntity(partitionKey, rowKey);
      return { reserved: false, reservation: JSON.parse(entity.payloadJson) };
    } catch (error) {
      if (error.statusCode === 404) return { reserved: false, reservation: null };
      throw error;
    }
  }

  async releaseWorkOrderDispatch(roomId, dispatchKey, workOrderId, leaseId) {
    await this._ensureInit();
    const { partitionKey, rowKey } = dispatchAddress(roomId, dispatchKey, leaseId);
    let entity;
    try {
      entity = await this.sessionsTable.getEntity(partitionKey, rowKey);
    } catch (error) {
      if (error.statusCode === 404) return false;
      throw error;
    }
    const existing = JSON.parse(entity.payloadJson);
    if (!existing || existing.committed || existing.workOrderId !== workOrderId || existing.leaseId !== leaseId) return false;
    try {
      await this.sessionsTable.deleteEntity(partitionKey, rowKey, { etag: entity.etag });
      return true;
    } catch (error) {
      if (error.statusCode === 404 || error.statusCode === 412) return false;
      throw error;
    }
  }

  async saveSuperMasterRun(run) {
    await this._ensureInit();
    const runId = sanitizeId(run && run.runId) || `smr_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const now = new Date().toISOString();
    const record = {
      ...run,
      runId,
      createdAt: (run && run.createdAt) || now,
      updatedAt: now,
    };
    await this.sessionsTable.upsertEntity(serializeSuperMasterRunEntity(record), 'Replace');
    return record;
  }

  async reserveSuperMasterAsk(run, scopes) {
    await this._ensureInit();
    const partitionKey = 'smr';
    const get = async (id) => {
      try {
        return await this.sessionsTable.getEntity(partitionKey, id);
      } catch (error) {
        if (error.statusCode === 404) return null;
        throw error;
      }
    };
    const readRun = (entity) => entity && materializeAskReplies(JSON.parse(entity.payloadJson), entity.timestamp);
    const readReplay = async () => readRun(await get(run.runId));
    for (let i = 0; i < SUPER_MASTER_RUN_CAS_ATTEMPTS; i++) {
      const existing = await readReplay();
      if (existing) return { existing };
      const pointers = await Promise.all(scopes.map(({ key }) => get(key)));
      const previous = new Map(await Promise.all([...new Set(pointers.filter(Boolean).map((p) => p.runId))]
        .map(async (id) => [id, readRun(await get(id))])));
      const blocked = scopes.flatMap(({ hostId }, index) => {
        const pointer = pointers[index];
        return pointer && !sourceScopeCanAdvance(previous.get(pointer.runId), hostId, run) ? [pointer.runId] : [];
      });
      if (blocked.length) {
        const concurrentReplay = await readReplay();
        return concurrentReplay ? { existing: concurrentReplay } : { blocked: [...new Set(blocked)] };
      }
      const record = { ...run, updatedAt: new Date().toISOString() };
      const actions = scopes.map(({ key }, index) => {
        const pointer = pointers[index];
        if (pointer && (!pointer.etag || pointer.etag === '*')) throw new Error('Ask scope requires a storage ETag.');
        const entity = { partitionKey, rowKey: key, runId: run.runId };
        return pointer ? ['update', entity, 'Replace', { etag: pointer.etag }] : ['create', entity];
      });
      actions.push(['create', serializeSuperMasterRunEntity(record)]);
      try {
        await this.sessionsTable.submitTransaction(actions);
        return { created: record };
      } catch (error) {
        if (error.statusCode !== 409 && error.statusCode !== 412) throw error;
      }
    }
    throw new Error('Concurrent ask scope reservation exceeded retries.');
  }

  async getSuperMasterRun(runId, { readOnly = false } = {}) {
    if (!readOnly) await this._ensureInit();
    const id = sanitizeId(runId);
    if (!id) return null;
    try {
      const entity = await this.sessionsTable.getEntity('smr', id);
      return materializeAskReplies(JSON.parse(entity.payloadJson), entity.timestamp);
    } catch (error) {
      if (readOnly && error.statusCode !== 404) throw error;
      return null;
    }
  }

  async mutateSuperMasterRun(runId, mutator, { maxRetries = SUPER_MASTER_RUN_CAS_ATTEMPTS } = {}) {
    await this._ensureInit();
    const id = sanitizeId(runId);
    for (let attempt = 0; attempt < maxRetries; attempt += 1) {
      let entity;
      try {
        entity = await this.sessionsTable.getEntity('smr', id);
      } catch (error) {
        if (error.statusCode === 404) return null;
        throw error;
      }
      const existing = materializeAskReplies(JSON.parse(entity.payloadJson), entity.timestamp);
      const next = await mutator(JSON.parse(JSON.stringify(existing)));
      if (!next) return existing;
      if (!entity.etag || entity.etag === '*') throw new Error('Super Master run mutation requires a storage ETag.');
      const record = { ...next, runId: id, updatedAt: new Date().toISOString() };
      const replacement = serializeSuperMasterRunEntity(record);
      try {
        await this.sessionsTable.updateEntity(replacement, 'Replace', { etag: entity.etag });
        if (record.results.some((r) => r.pendingReply?.promote || r.pendingAnswerDelivery)) {
          const committed = await this.sessionsTable.getEntity('smr', id);
          return materializeAskReplies(JSON.parse(committed.payloadJson), committed.timestamp);
        }
        return record;
      } catch (error) {
        if (error.statusCode === 412) continue;
        throw error;
      }
    }
    throw new Error('Concurrent Super Master run update conflict exceeded retries.');
  }

  async listSuperMasterRuns(sessionId = '', limit = 30) {
    await this._ensureInit();
    const sid = sanitizeId(sessionId);
    const out = [];
    for await (const entity of this.sessionsTable.listEntities({
      queryOptions: { filter: "PartitionKey eq 'smr'" },
    })) {
      if (entity.rowKey?.startsWith('scope_')) continue;
      try {
        const parsed = materializeAskReplies(JSON.parse(entity.payloadJson), entity.timestamp);
        if (sid && parsed.superMasterSessionId !== sid) continue;
        out.push(parsed);
      } catch {
        // skip malformed
      }
    }
    return out
      .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
      .slice(0, Math.max(1, Math.min(100, Number(limit) || 30)));
  }

  async getSuperMasterPolicy(memberId) {
    await this._ensureInit();
    const mid = sanitizeId(memberId);
    if (!mid) return null;
    try {
      const entity = await this.sessionsTable.getEntity('smp', mid);
      return JSON.parse(entity.payloadJson);
    } catch {
      return null;
    }
  }

  async listSuperMasterMemory(memberId) {
    await this._ensureInit();
    const partition = superMasterMemoryPartition(memberId);
    const items = [];
    for await (const entity of this.sessionsTable.listEntities({
      queryOptions: { filter: `PartitionKey eq '${partition}'` },
    })) {
      if (entity.rowKey.startsWith('item:')) items.push(JSON.parse(entity.payloadJson));
    }
    return items;
  }

  async mutateSuperMasterMemory(memberId, mutator) {
    await this._ensureInit();
    const partitionKey = superMasterMemoryPartition(memberId);
    for (let attempt = 0; attempt < 8; attempt += 1) {
      let guard = null;
      try {
        guard = await this.sessionsTable.getEntity(partitionKey, 'guard');
      } catch (error) {
        if (error.statusCode !== 404) throw error;
      }
      const next = mutator(await this.listSuperMasterMemory(memberId));
      const guardEntity = { partitionKey, rowKey: 'guard', revision: crypto.randomUUID() };
      const actions = [
        guard ? ['update', guardEntity, 'Replace', { etag: guard.etag }] : ['create', guardEntity],
        ['upsert', { partitionKey, rowKey: `item:${next.id}`, payloadJson: JSON.stringify(next) }, 'Replace'],
      ];
      try {
        // The partition guard serializes creates, edits and reactivation across Function instances.
        await this.sessionsTable.submitTransaction(actions);
        return next;
      } catch (error) {
        if (error.statusCode !== 409 && error.statusCode !== 412) throw error;
      }
    }
    throw new Error('Concurrent memory update conflict exceeded retries.');
  }

  async saveSuperMasterPolicy(memberId, policy) {
    await this._ensureInit();
    const mid = sanitizeId(memberId);
    if (!mid) throw new Error('Invalid memberId');
    const now = new Date().toISOString();
    const record = {
      ...(policy && typeof policy === 'object' ? policy : {}),
      memberId: mid,
      updatedAt: (policy && policy.updatedAt) || now,
    };
    await this.sessionsTable.upsertEntity({
      partitionKey: 'smp',
      rowKey: mid,
      updatedAt: record.updatedAt,
      payloadJson: JSON.stringify(record).slice(0, 30000),
    }, 'Replace');
    return record;
  }

  createGithubOperation(record) { return githubOperations.createGithubOperation(this, record); }
  getGithubOperation(id) { return githubOperations.getGithubOperation(this, id); }
  getActiveGithubOperation(hostId, profileId) { return githubOperations.getActiveGithubOperation(this, hostId, profileId); }
  updateGithubOperation(id, mutate) { return githubOperations.updateGithubOperation(this, id, mutate); }
  getGithubStatusRevision(...args) { return githubOperations.getGithubStatusRevision(this, ...args); }
  claimGithubStatus(...args) { return githubOperations.claimGithubStatus(this, ...args); }
  withGithubStatusLease(...args) { return githubOperations.withGithubStatusLease(this, ...args); }
  finishGithubStatus(...args) { return githubOperations.finishGithubStatus(this, ...args); }
  updateGithubProfile(...args) { return githubOperations.updateGithubProfile(this, ...args); }

  createCopilotAuthOperation(record) { return copilotAuthOperations.createCopilotAuthOperation(this, record); }
  getCopilotAuthOperation(id) { return copilotAuthOperations.getCopilotAuthOperation(this, id); }
  getActiveCopilotAuthOperation(hostId) { return copilotAuthOperations.getActiveCopilotAuthOperation(this, hostId); }
  updateCopilotAuthOperation(id, mutate) { return copilotAuthOperations.updateCopilotAuthOperation(this, id, mutate); }

  async getGithubConfig(memberId) {
    await this._ensureInit();
    const mid = sanitizeId(memberId);
    if (!mid) return null;
    try {
      const row = await this.sessionsTable.getEntity('github_config', mid);
      return sanitizeStoredGithubConfig(JSON.parse(row.payloadJson));
    } catch (error) {
      if (error.statusCode === 404) return null;
      throw error;
    }
  }

  async saveGithubConfig(memberId, config) {
    await this._ensureInit();
    const mid = sanitizeId(memberId);
    if (!mid) throw new Error('Invalid memberId');
    const safe = sanitizeGithubConfig(config);
    await this.sessionsTable.upsertEntity({
      partitionKey: 'github_config', rowKey: mid, payloadJson: JSON.stringify(githubConfigForStorage(safe)),
    }, 'Replace');
    return safe;
  }

  async patchGithubConfig(memberId, patch) {
    await this._ensureInit();
    const rowKey = sanitizeId(memberId), partitionKey = 'github_config';
    if (!rowKey) throw new Error('Invalid memberId');
    for (let attempt = 0; attempt < 8; attempt++) {
      let row;
      try { row = await this.sessionsTable.getEntity(partitionKey, rowKey); }
      catch (error) { if (error.statusCode !== 404) throw error; }
      const current = row ? sanitizeStoredGithubConfig(JSON.parse(row.payloadJson)) : { bindings: {} };
      const changes = typeof patch === 'function' ? patch(current) : patch;
      if (changes === null) return current;
      const saved = sanitizeGithubConfig({ ...current, ...changes });
      const entity = { partitionKey, rowKey, payloadJson: JSON.stringify(githubConfigForStorage(saved)) };
      try {
        if (row) await this.sessionsTable.updateEntity(entity, 'Replace', { etag: row.etag });
        else await this.sessionsTable.createEntity(entity);
        return saved;
      } catch (error) {
        if (error.statusCode !== (row ? 412 : 409)) throw error;
      }
    }
    throw new Error('Concurrent GitHub configuration update exceeded retries.');
  }

  async getAzureConfig(memberId) {
    await this._ensureInit();
    const mid = sanitizeId(memberId);
    if (!mid) return null;
    try {
      const entity = await this.sessionsTable.getEntity('azure_config', mid);
      return sanitizeAzureConfig(JSON.parse(entity.payloadJson));
    } catch (error) {
      if (error.statusCode === 404) return null;
      throw error;
    }
  }

  async saveAzureConfig(memberId, config) {
    await this._ensureInit();
    const mid = sanitizeId(memberId);
    if (!mid) throw new Error('Invalid memberId');
    const safe = sanitizeAzureConfig(config);
    await this.sessionsTable.upsertEntity({
      partitionKey: 'azure_config', rowKey: mid, payloadJson: JSON.stringify(safe),
    }, 'Replace');
    return safe;
  }

  async saveGame(game) {
    await this._ensureInit();
    const gameId = sanitizeId(game && game.gameId) || `gm_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const now = new Date().toISOString();
    const record = {
      ...game,
      gameId,
      createdAt: (game && game.createdAt) || now,
      updatedAt: now,
    };
    const rawJson = JSON.stringify(record);
    const packed = packMessagePayloadForTable(rawJson);
    const entity = {
      partitionKey: 'game',
      rowKey: gameId,
      memberId: sanitizeId(record.memberId || 'owner'),
      gameType: String(record.gameType || 'undercover').slice(0, 40),
      updatedAt: now,
      ...packed.fields,
    };
    if (packed.mode === 'blob') {
      const blobKey = ['werewolf', 'sandbox_rpg'].includes(record.gameType)
        ? `games/${gameId}/${crypto.randomUUID()}.json`
        : `games/${gameId}.json`;
      const client = this.blobContainer.getBlockBlobClient(blobKey);
      const buf = Buffer.from(rawJson, 'utf8');
      await client.uploadData(buf, {
        blobHTTPHeaders: { blobContentType: 'application/json; charset=utf-8' },
      });
      entity.payloadBlobKey = blobKey;
    }
    if (record.gameType === 'werewolf' || record.gameType === 'sandbox_rpg') {
      try {
        if (game._storageEtag) await this.sessionsTable.updateEntity(entity, 'Replace', { etag: game._storageEtag });
        else await this.sessionsTable.createEntity(entity);
      } catch (error) {
        if (packed.mode === 'blob') await this.blobContainer.getBlockBlobClient(entity.payloadBlobKey).deleteIfExists();
        if (error.statusCode === 409 || error.statusCode === 412) {
          throw Object.assign(new Error('Game changed concurrently; reload and retry.'), { code: 'GAME_CONFLICT' });
        }
        throw error;
      }
    } else await this.sessionsTable.upsertEntity(entity, 'Replace');
    return record;
  }

  async getGame(gameId) {
    await this._ensureInit();
    const id = sanitizeId(gameId);
    if (!id) return null;
    try {
      const entity = await this.sessionsTable.getEntity('game', id);
      const unpacked = unpackMessagePayloadFromTable(entity);
      let raw = unpacked.json;
      if (unpacked.mode === 'blob' && unpacked.blobKey) {
        const client = this.blobContainer.getBlockBlobClient(unpacked.blobKey);
        const buf = await client.downloadToBuffer();
        raw = buf.toString('utf8');
      }
      const game = raw ? JSON.parse(raw) : null;
      if (game && ['werewolf', 'sandbox_rpg'].includes(game.gameType)) Object.defineProperty(game, '_storageEtag', { value: entity.etag });
      return game;
    } catch {
      return null;
    }
  }

  async listGamesForMember(memberId = '', { includeAll = false, gameType = '', limit = 40 } = {}) {
    await this._ensureInit();
    const mid = sanitizeId(memberId);
    const gtype = String(gameType || '').trim().toLowerCase();
    const out = [];
    for await (const entity of this.sessionsTable.listEntities({
      queryOptions: { filter: "PartitionKey eq 'game'" },
    })) {
      try {
        const unpacked = unpackMessagePayloadFromTable(entity);
        let raw = unpacked.json;
        if (unpacked.mode === 'blob' && unpacked.blobKey) {
          const client = this.blobContainer.getBlockBlobClient(unpacked.blobKey);
          const buf = await client.downloadToBuffer();
          raw = buf.toString('utf8');
        }
        if (!raw) continue;
        const parsed = JSON.parse(raw);
        if (!includeAll && mid && parsed.memberId !== mid) continue;
        if (gtype && String(parsed.gameType || '').toLowerCase() !== gtype) continue;
        out.push(parsed);
      } catch {
        // skip malformed
      }
    }
    return out
      .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
      .slice(0, Math.max(1, Math.min(100, Number(limit) || 40)));
  }

  async deleteGame(gameId) {
    await this._ensureInit();
    const id = sanitizeId(gameId);
    if (!id) return false;
    try {
      const entity = await this.sessionsTable.getEntity('game', id);
      await this.sessionsTable.deleteEntity('game', id);
      if (entity.gameType === 'werewolf' || entity.gameType === 'sandbox_rpg') {
        for await (const blob of this.blobContainer.listBlobsFlat({ prefix: `games/${id}/` })) {
          await this.blobContainer.getBlockBlobClient(blob.name).deleteIfExists();
        }
      }
      return true;
    } catch (error) {
      console.warn('[store] game deletion failed', id, error.message);
      return false;
    }
  }

  async mutateWorkOrder(roomId, workOrderId, mutator, { maxRetries = 8, executor } = {}) {
    await this._ensureInit();
    const rid = sanitizeId(roomId);
    const wid = sanitizeId(workOrderId);
    const pk = `wo_${rid}`;
    for (let attempt = 0; attempt < maxRetries; attempt += 1) {
      let entity;
      try {
        entity = await this.sessionsTable.getEntity(pk, wid);
      } catch (error) {
        if (error.statusCode === 404) return { workOrder: null, result: null };
        throw error;
      }
      const existing = await this._readWorkOrderPayload(entity);
      const outcome = await mutator(JSON.parse(JSON.stringify(existing)));
      if (!outcome || outcome.abort) {
        return { workOrder: existing, result: outcome ? outcome.result : null };
      }
      if (entity.checkpointSessionId) await invalidateWakeCheckpoint(this, entity, outcome.checkpointGuard);
      if (outcome.checkpointGuard) {
        if (!entity.etag || entity.etag === '*') throw new Error('A checkpoint reservation requires a storage ETag.');
        try {
          await this.sessionsTable.updateEntity({ partitionKey: pk, rowKey: wid, ...outcome.checkpointGuard },
            'Merge', { etag: entity.etag });
          return { workOrder: existing, result: outcome.result };
        } catch (error) {
          if (error.statusCode === 412) continue;
          throw error;
        }
      }
      const patch = outcome.patch && typeof outcome.patch === 'object' ? outcome.patch : {};
      const updated = fitWorkOrderRecordToBudget({ ...existing, ...patch, updatedAt: new Date().toISOString() });
      const payloadFields = await this._packWorkOrderPayload(updated);
      try {
        const next = {
          partitionKey: pk,
          rowKey: wid,
          roomId: rid,
          updatedAt: updated.updatedAt,
          ...payloadFields,
        };
        if (executor) {
          if (!await this._commitExecutor(rid, executor, ['update', next, 'Replace', { etag: entity.etag }], entity)) {
            if (payloadFields.payloadBlobKey) await this.blobContainer.getBlockBlobClient(payloadFields.payloadBlobKey).deleteIfExists();
            return { workOrder: existing, result: { staleExecutor: true } };
          }
        } else await writeOrder(this.sessionsTable, ['update', next, 'Replace', { etag: entity.etag }], entity);
        this._bumpLedgerRevision();
        return { workOrder: updated, result: outcome.result !== undefined ? outcome.result : null };
      } catch (err) {
        if (err && (err.statusCode === 412 || /PreconditionFailed|UpdateConditionNotSatisfied/i.test(String(err.message || '')))) {
          if (payloadFields.payloadBlobKey) {
            await this.blobContainer.getBlockBlobClient(payloadFields.payloadBlobKey).deleteIfExists({ abortSignal: roomSweepSignal() });
          }
          continue;
        }
        throw err;
      }
    }
    throw new Error('Concurrent work order update conflict exceeded retries.');
  }

  async appendMessage(sessionId, message, { insertOnly = false } = {}) {
    await this._ensureInit();
    const session = await this.getSession(sessionId);
    if (!session) throw new Error('Cannot append messages to a missing session.');
    const partitionKey = sanitizeId(sessionId);
    await this._ensureMessageIndex(partitionKey);
    const createdAt = message.createdAt || new Date().toISOString();
    const messageId = sanitizeId(message.messageId) || `m_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const explicitSeq = !insertOnly && Number.isSafeInteger(Number(message.seq)) && Number(message.seq) > 0
      ? Number(message.seq) : 0;
    const contentText = String(message.content || '');
    const preview = contentText.slice(0, 100);
    const hidden = message.hidden === true;
    const replyToMeta = normalizeReplyToMeta(message.replyToMeta);
    const buildEntry = (seq) => ({
      messageId,
      seq,
      sessionId,
      turnId: message.turnId || '',
      role: message.role || 'user',
      content: contentText,
      ...messageExecutionMeta(message),
      attachments: Array.isArray(message.attachments) ? message.attachments : [],
      ...(Array.isArray(message.artifacts) && message.artifacts.length > 0 ? { artifacts: message.artifacts } : {}),
      toolEvents: Array.isArray(message.toolEvents) ? message.toolEvents : [],
      ...(message.senderType ? { senderType: String(message.senderType).slice(0, 20) } : {}),
      ...(message.senderId ? { senderId: sanitizeId(message.senderId) } : {}),
      ...(message.senderHostId ? { senderHostId: sanitizeId(message.senderHostId) } : {}),
      ...(message.senderName ? { senderName: String(message.senderName).slice(0, 60) } : {}),
      ...(message.senderAdapterType ? { senderAdapterType: String(message.senderAdapterType).slice(0, 24) } : {}),
      ...(message.externalSessionId ? { externalSessionId: String(message.externalSessionId).trim().slice(0, 100) } : {}),
      ...(Number.isFinite(Number(message.hopDepth)) ? { hopDepth: Math.max(0, Math.floor(Number(message.hopDepth))) } : {}),
      ...(message.replyToTurnId ? { replyToTurnId: String(message.replyToTurnId).slice(0, 80) } : {}),
      ...(message.effectiveModel ? { effectiveModel: String(message.effectiveModel).slice(0, 80) } : {}),
      ...(message.requestedModel ? { requestedModel: String(message.requestedModel).slice(0, 80) } : {}),
      ...(typeof message.modelConfirmed === 'boolean' ? { modelConfirmed: message.modelConfirmed } : {}),
      ...(message.status ? { status: String(message.status).slice(0, 20) } : {}),
      ...(message.executionError ? { executionError: String(message.executionError).slice(0, 400) } : {}),
      ...(message.dispatchMeta && typeof message.dispatchMeta === 'object' ? { dispatchMeta: message.dispatchMeta } : {}),
      ...(message.superMasterRun && typeof message.superMasterRun === 'object' ? { superMasterRun: message.superMasterRun } : {}),
      ...(message.compactMeta ? { compactMeta: { runnerEpoch: message.compactMeta.runnerEpoch } } : {}),
      ...(message.fromSessionId ? { fromSessionId: sanitizeId(message.fromSessionId) } : {}),
      ...(message.fromSessionTitle ? { fromSessionTitle: String(message.fromSessionTitle).slice(0, 80) } : {}),
      ...(message.fromHostId ? { fromHostId: sanitizeId(message.fromHostId) } : {}),
      ...(message.toSessionId ? { toSessionId: sanitizeId(message.toSessionId) } : {}),
      ...(message.toSessionTitle ? { toSessionTitle: String(message.toSessionTitle).slice(0, 80) } : {}),
      ...(message.toHostId ? { toHostId: sanitizeId(message.toHostId) } : {}),
      ...(message.peerMessageId ? { peerMessageId: sanitizeId(message.peerMessageId) } : {}),
      ...(message.replyToMessageId ? { replyToMessageId: sanitizeId(message.replyToMessageId) } : {}),
      ...(replyToMeta ? { replyToMeta } : {}),
      ...(message.peerDirection ? { peerDirection: String(message.peerDirection).slice(0, 24) } : {}),
      ...(message.deliveryStatus ? { deliveryStatus: String(message.deliveryStatus).slice(0, 24) } : {}),
      ...(Number.isFinite(Number(message.peerDepth)) ? { peerDepth: Math.max(0, Math.floor(Number(message.peerDepth))) } : {}),
      ...(message.peerReason ? { peerReason: String(message.peerReason).slice(0, 60) } : {}),
      ...(message.superMasterVerificationMeta && typeof message.superMasterVerificationMeta === 'object'
        ? { superMasterVerificationMeta: message.superMasterVerificationMeta }
        : {}),
      ...(hidden ? { hidden: true } : {}),
      ...(Number.isSafeInteger(message.toolCallCount) ? { toolCallCount: message.toolCallCount } : {}),
      ...(message.reasoningMeta && typeof message.reasoningMeta === 'object' && !Array.isArray(message.reasoningMeta)
        ? { reasoningMeta: message.reasoningMeta }
        : {}),
      createdAt,
    });
    const written = await messageIndex.appendIndexedMessage(
      this.messagesTable, partitionKey, messageId, explicitSeq, insertOnly, session.messageSeq || 0, async (seq) => {
        const entry = buildEntry(seq);
        const serialized = JSON.stringify(entry);
        const packed = packMessagePayloadForTable(serialized);
        let discard;
        if (packed.mode === 'blob') {
          const blobKey = `messages/${partitionKey}/${messageId}_${crypto.randomBytes(12).toString('hex')}.json`;
          const client = this.blobContainer.getBlockBlobClient(blobKey);
          await client.uploadData(Buffer.from(serialized, 'utf8'), {
            abortSignal: roomSweepSignal(),
            blobHTTPHeaders: { blobContentType: 'application/json; charset=utf-8' },
          });
          packed.fields.payloadBlobKey = blobKey;
          discard = () => client.deleteIfExists({ abortSignal: roomSweepSignal() });
        }
        const toolTelemetry = toolTelemetryProjection(entry, !message.workOrderWait && message.senderHostId);
        return { message: entry, fields: { ...packed.fields, ...toolTelemetry }, discard };
      },
    );
    if (written.existing) return this._decodeMessage(written.existing);
    const entry = written.message;
    await this.mutateSession(sessionId, (latest) => ({ patch: {
      messageSeq: Math.max(latest.messageSeq || 0, entry.seq),
      messageCount: Math.max(latest.messageCount || 0, written.count),
      ...(!hidden && (entry.seq >= (latest.messageSeq || 0) || explicitSeq) ? { lastMessagePreview: preview } : {}),
      ...(written.inserted ? contextPressurePatch(latest, entry) : {}),
    } }));
    return entry;
  }

  async _ensureMessageIndex(partitionKey) {
    return messageIndex.ensureIndex(this.messagesTable, partitionKey, (row) => this._decodeMessage(row));
  }

  async updateMessageRecoveryMeta(sessionId, receipt, rawMeta) {
    const recoveryMeta = sanitizeRecoveryMeta(rawMeta);
    const safeSid = sanitizeId(sessionId);
    const safeMid = sanitizeId(receipt.messageId);
    if (!recoveryMeta) throw new Error('Invalid message recovery metadata.');
    if (!safeSid || !safeMid || !receipt.createdAt) throw new Error('Recovery receipt identity is missing.');
    await this._ensureInit();
    if (!await this.getSession(safeSid)) throw new Error('Recovery receipt not found.');
    await this._ensureMessageIndex(safeSid);
    await messageIndex.annotateRecovery(this.messagesTable, safeSid, { ...receipt, messageId: safeMid },
      JSON.stringify(recoveryMeta), { abortSignal: roomSweepSignal() });
  }

  async getMessage(sessionId, messageId, { createdAt } = {}) {
    const safeSid = sanitizeId(sessionId);
    const safeMid = sanitizeId(messageId);
    if (!safeSid || !safeMid) return null;
    await this._ensureInit();
    let entity = await messageIndex.readMessage(this.messagesTable, safeSid, safeMid);
    if (!entity && !(await messageIndex.getIndexState(this.messagesTable, safeSid))?.ready) {
      if (createdAt) {
        const inserted = await getRow(this.messagesTable, safeSid, `once_${safeMid}`);
        const key = `${String(createdAt).replace(/\D/g, '').slice(0, 17)}_${safeMid}`.slice(0, 120);
        entity = inserted?.messageId === safeMid && inserted.createdAt === createdAt
          ? inserted : await getRow(this.messagesTable, safeSid, key);
      } else if (await this.getSession(safeSid)) {
        await this._ensureMessageIndex(safeSid);
        entity = await messageIndex.readMessage(this.messagesTable, safeSid, safeMid);
      }
    }
    return entity && (!createdAt || (entity.messageId === safeMid && entity.createdAt === createdAt))
      ? this._decodeMessage(entity) : null;
  }

  async getInsertedMessage(sessionId, messageId) {
    const safeSid = sanitizeId(sessionId);
    const safeMid = sanitizeId(messageId);
    if (!safeSid || !safeMid) return null;
    await this._ensureInit();
    const row = await messageIndex.readMessage(this.messagesTable, safeSid, safeMid)
      || await getRow(this.messagesTable, safeSid, `once_${safeMid}`);
    return row ? this._decodeMessage(row) : null;
  }

  async _decodeMessage(entity) {
    const payload = unpackMessagePayloadFromTable(entity);
    const json = payload.mode === 'blob' && payload.blobKey
      ? (await this._downloadJsonBlob(payload.blobKey)).toString('utf8') : payload.json;
    if (!json) throw new Error('Stored message payload is missing.');
    const message = JSON.parse(json);
    if (entity.recoveryMetaJson) message.recoveryMeta = JSON.parse(entity.recoveryMetaJson);
    return message;
  }

  async listMessages(sessionId, limit = 100) {
    return (await this.listMessagePage(sessionId, { limit })).messages;
  }

  async listToolTelemetrySessions(since, limit, abortSignal) {
    const filter = `PartitionKey eq 'session' and RowKey lt '${githubOperations.statusRowPrefix}' and updatedAt ge '${escapeOdata(since)}'`;
    const sessions = [];
    for await (const entity of sweepTableRows(this.sessionsTable, filter, '', limit, abortSignal)) {
      sessions.push(JSON.parse(unpackMessagePayloadFromTable(entity).json));
      if (sessions.length === limit) break;
    }
    return sessions;
  }

  async listToolTelemetryMessages(sessionId, limit, abortSignal) {
    return messageIndex.readToolTelemetry(this.messagesTable, sanitizeId(sessionId), limit, abortSignal);
  }

  async listMessagePage(sessionId, { limit = 60, before = '', after = '' } = {}) {
    await this._ensureInit();
    const partitionKey = sanitizeId(sessionId);
    let state = await messageIndex.getIndexState(this.messagesTable, partitionKey);
    if (!state?.ready) {
      if (!await this.getSession(partitionKey)) return before || after ? null : messagePage([], 0, false);
      state = await this._ensureMessageIndex(partitionKey);
    }
    const page = await messageIndex.readPage(this.messagesTable, partitionKey, state, { limit, before, after });
    if (!page) return null;
    const messages = await mapWithConcurrency(page.rows, WORK_ORDER_BLOB_READ_CONCURRENCY,
      (row) => this._decodeMessage(row));
    return messagePage(messages, page.count, page.hasMore);
  }

  async saveRoomArtifact(sessionId, {
    artifactId = '',
    kind = 'report',
    filename = 'artifact.txt',
    mime = 'text/plain; charset=utf-8',
    content = '',
    buffer = null,
    createdBy = '',
  } = {}) {
    await this._ensureInit();
    const safeSid = sanitizeId(sessionId);
    if (!safeSid) throw new Error('Invalid sessionId for artifact.');
    const buf = Buffer.isBuffer(buffer) ? Buffer.from(buffer) : Buffer.from(String(content || ''), 'utf8');
    if (buf.length > MAX_ATTACHMENT_BYTES) {
      throw new Error(`Artifact exceeds ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MB limit.`);
    }
    const id = sanitizeId(artifactId) || `art_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    const safeName = String(filename || `${id}.txt`).replace(/[/\\]/g, '_').slice(0, 120);
    const safeKind = String(kind || 'report').replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 32) || 'report';
    const safeMime = String(mime || 'text/plain; charset=utf-8').slice(0, 100);
    const createdAt = new Date().toISOString();
    const blobKey = `artifacts/${safeSid}/${id}`;
    const client = this.blobContainer.getBlockBlobClient(blobKey);
    await client.uploadData(buf, {
      blobHTTPHeaders: { blobContentType: safeMime },
      metadata: {
        sessionid: safeSid,
        artifactid: id,
        kind: safeKind,
        filename: Buffer.from(safeName, 'utf8').toString('base64'),
        version: '1',
        sha256,
        createdby: sanitizeId(createdBy),
        createdat: createdAt,
      },
    });
    return {
      artifactId: id,
      sessionId: safeSid,
      kind: safeKind,
      filename: safeName,
      mime: safeMime,
      version: 1,
      sizeBytes: buf.length,
      sha256,
      createdBy: sanitizeId(createdBy),
      createdAt,
    };
  }

  async getRoomArtifact(sessionId, artifactId) {
    await this._ensureInit();
    const safeSid = sanitizeId(sessionId);
    const safeAid = sanitizeId(artifactId);
    if (!safeSid || !safeAid) return null;
    const blobKey = `artifacts/${safeSid}/${safeAid}`;
    const client = this.blobContainer.getBlockBlobClient(blobKey);
    try {
      const [props, buffer] = await Promise.all([
        client.getProperties(),
        client.downloadToBuffer(),
      ]);
      const meta = (props && props.metadata) || {};
      const filename = meta.filename
        ? Buffer.from(meta.filename, 'base64').toString('utf8')
        : safeAid;
      const sha256 = meta.sha256 || crypto.createHash('sha256').update(buffer).digest('hex');
      return {
        artifactId: safeAid,
        sessionId: safeSid,
        blobKey,
        kind: meta.kind || 'report',
        filename,
        mime: (props && props.contentType) || 'text/plain; charset=utf-8',
        version: Number(meta.version || 1),
        sizeBytes: buffer.length,
        sha256,
        createdBy: meta.createdby || '',
        createdAt: meta.createdat || '',
        buffer,
      };
    } catch {
      return null;
    }
  }

  async saveAttachment({ memberId, filename, mime, buffer, relativePath = '' }) {
    await this._ensureInit();
    const { mime: safeMime, ext } = validateAttachmentBuffer(buffer, mime, filename);
    const id = `${crypto.randomBytes(12).toString('hex')}.${ext}`;
    const blobKey = `attachments/${sanitizeId(memberId)}/${id}`;
    const safeName = String(filename || id).slice(0, 120);
    const safeRelPath = sanitizeRelativePath(relativePath);
    const client = this.blobContainer.getBlockBlobClient(blobKey);
    const metadata = {
      memberId: sanitizeId(memberId),
      filename: Buffer.from(safeName, 'utf8').toString('base64'),
    };
    if (safeRelPath) {
      metadata.relativepath = Buffer.from(safeRelPath, 'utf8').toString('base64');
    }
    await client.uploadData(buffer, {
      blobHTTPHeaders: { blobContentType: safeMime },
      metadata,
    });
    return {
      attachmentId: id,
      blobKey,
      filename: safeName,
      relativePath: safeRelPath,
      mime: safeMime,
      size: buffer.length,
    };
  }

  async createAttachmentUploadSas({ memberId, filename, mime, size, relativePath = '' }) {
    await this._ensureInit();
    const { mime: safeMime, ext } = validateAttachmentMetadata({
      filename,
      mime,
      size,
      maxBytes: this.storageCredential ? MAX_DIRECT_ATTACHMENT_BYTES : MAX_ATTACHMENT_BYTES,
    });
    const safeMemberId = sanitizeId(memberId);
    const safeName = String(filename || 'upload').slice(0, 120);
    const safeRelPath = sanitizeRelativePath(relativePath);
    if (!this.storageCredential) {
      return {
        mode: 'inline',
        maxBytes: MAX_ATTACHMENT_BYTES,
        memberId: safeMemberId,
        filename: safeName,
        relativePath: safeRelPath,
        mime: safeMime,
        size: Number(size),
      };
    }

    const { BlobSASPermissions, SASProtocol, generateBlobSASQueryParameters } = require('@azure/storage-blob');
    const id = `${crypto.randomBytes(12).toString('hex')}.${ext}`;
    const blobKey = `attachments/${safeMemberId}/${id}`;
    const client = this.blobContainer.getBlockBlobClient(blobKey);
    const startsOn = new Date(Date.now() - 2 * 60 * 1000);
    const expiresOn = new Date(Date.now() + 15 * 60 * 1000);
    const sas = generateBlobSASQueryParameters({
      containerName: BLOB_CONTAINER,
      blobName: blobKey,
      permissions: BlobSASPermissions.parse('cw'),
      startsOn,
      expiresOn,
      protocol: SASProtocol.Https,
      contentType: safeMime,
    }, this.storageCredential).toString();

    const headers = {
      'x-ms-blob-type': 'BlockBlob',
      'Content-Type': safeMime,
      'x-ms-meta-memberid': safeMemberId,
      'x-ms-meta-filename': Buffer.from(safeName, 'utf8').toString('base64'),
    };
    if (safeRelPath) {
      headers['x-ms-meta-relativepath'] = Buffer.from(safeRelPath, 'utf8').toString('base64');
    }

    return {
      mode: 'sas',
      attachmentId: id,
      blobKey,
      filename: safeName,
      relativePath: safeRelPath,
      mime: safeMime,
      size: Number(size),
      uploadUrl: `${client.url}?${sas}`,
      headers,
      expiresAt: expiresOn.toISOString(),
    };
  }

  async getAttachmentDownloadSas(memberId, attachmentId, { usePublicBaseUrl = true } = {}) {
    if (!this.storageCredential) return null;
    await this._ensureInit();
    const safeId = sanitizeId(attachmentId);
    const blobKey = `attachments/${sanitizeId(memberId)}/${safeId}`;
    const client = this.blobContainer.getBlockBlobClient(blobKey);
    try {
      const props = await client.getProperties();
      const encodedName = props.metadata && props.metadata.filename;
      const filename = encodedName
        ? Buffer.from(encodedName, 'base64').toString('utf8')
        : safeId;
      const mime = props.contentType || 'application/octet-stream';
      const disposition = buildContentDisposition(filename, mime, safeId);
      const { BlobSASPermissions, SASProtocol, generateBlobSASQueryParameters } = require('@azure/storage-blob');
      const startsOn = new Date(Date.now() - 2 * 60 * 1000);
      const expiresOn = new Date(Date.now() + 5 * 60 * 1000);
      const sas = generateBlobSASQueryParameters({
        containerName: BLOB_CONTAINER,
        blobName: blobKey,
        permissions: BlobSASPermissions.parse('r'),
        startsOn,
        expiresOn,
        protocol: SASProtocol.Https,
        contentType: mime,
        contentDisposition: disposition,
      }, this.storageCredential).toString();
      const rawSasUrl = `${client.url}?${sas}`;
      return {
        url: usePublicBaseUrl ? rewriteBlobPublicUrl(rawSasUrl, this.blobPublicBaseUrl) : rawSasUrl,
        filename,
        mime,
        size: props.contentLength || 0,
      };
    } catch {
      return null;
    }
  }

  async getAttachment(memberId, attachmentId) {
    await this._ensureInit();
    const safeId = sanitizeId(attachmentId);
    const blobKey = `attachments/${sanitizeId(memberId)}/${safeId}`;
    const client = this.blobContainer.getBlockBlobClient(blobKey);
    try {
      const props = await client.getProperties();
      const buffer = await client.downloadToBuffer();
      const encodedName = props.metadata && props.metadata.filename;
      const filename = encodedName
        ? Buffer.from(encodedName, 'base64').toString('utf8')
        : safeId;
      return {
        blobKey,
        memberId,
        filename,
        mime: props.contentType || 'application/octet-stream',
        size: buffer.length,
        buffer,
      };
    } catch {
      return null;
    }
  }

  async createInvite({ tokenHash, memberId, deviceLabel = '', createdBy = 'owner', ttlSec = 600 }) {
    await this._ensureInit();
    const now = Date.now();
    const record = {
      inviteId: `inv_${crypto.randomBytes(6).toString('hex')}`,
      tokenHash,
      memberId: sanitizeId(memberId),
      deviceLabel: String(deviceLabel || '').slice(0, 60),
      createdBy: sanitizeId(createdBy, 'owner'),
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + ttlSec * 1000).toISOString(),
      consumed: false,
      consumedAt: null,
    };
    await this.authTable.upsertEntity({
      partitionKey: 'invite',
      rowKey: tokenHash,
      memberId: record.memberId,
      consumed: false,
      expiresAt: record.expiresAt,
      payloadJson: JSON.stringify(record),
    }, 'Replace');
    return record;
  }

  async getInvite(tokenHash) {
    await this._ensureInit();
    try {
      const entity = await this.authTable.getEntity('invite', tokenHash);
      return JSON.parse(entity.payloadJson);
    } catch {
      return null;
    }
  }

  async consumeInvite(tokenHash) {
    await this._ensureInit();
    try {
      const entity = await this.authTable.getEntity('invite', tokenHash);
      const record = JSON.parse(entity.payloadJson);
      if (record.consumed || Date.now() > Date.parse(record.expiresAt)) {
        return false;
      }
      record.consumed = true;
      record.consumedAt = new Date().toISOString();
      await this.authTable.updateEntity({
        partitionKey: 'invite',
        rowKey: tokenHash,
        memberId: record.memberId,
        consumed: true,
        expiresAt: record.expiresAt,
        payloadJson: JSON.stringify(record),
      }, 'Replace', { etag: entity.etag });
      return true;
    } catch {
      return false;
    }
  }

  async createHostPairingCode({
    codeHash,
    agentId = '',
    displayName = '',
    adapterType = 'copilot-cli',
    allowedMembers = ['owner'],
    createdBy = 'owner',
    ttlSec = 600,
  }) {
    await this._ensureInit();
    const now = Date.now();
    const record = {
      pairingId: `pair_${crypto.randomBytes(6).toString('hex')}`,
      codeHash: String(codeHash || ''),
      agentId: sanitizeId(agentId),
      displayName: String(displayName || '').trim().slice(0, 60),
      adapterType: ['dsh', 'copilot-cli', 'other'].includes(adapterType) ? adapterType : 'copilot-cli',
      allowedMembers: Array.isArray(allowedMembers) && allowedMembers.length > 0
        ? allowedMembers.map((m) => (m === '*' ? '*' : sanitizeId(m))).filter(Boolean)
        : ['owner'],
      createdBy: sanitizeId(createdBy, 'owner'),
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + ttlSec * 1000).toISOString(),
      consumed: false,
      consumedAt: null,
    };
    await this.authTable.upsertEntity({
      partitionKey: 'hostpair',
      rowKey: record.codeHash,
      consumed: false,
      expiresAt: record.expiresAt,
      payloadJson: JSON.stringify(record),
    }, 'Replace');
    return record;
  }

  async getHostPairingCode(codeHash) {
    await this._ensureInit();
    try {
      const entity = await this.authTable.getEntity('hostpair', String(codeHash || ''));
      return JSON.parse(entity.payloadJson);
    } catch {
      return null;
    }
  }

  async consumeHostPairingCode(codeHash) {
    await this._ensureInit();
    try {
      const entity = await this.authTable.getEntity('hostpair', String(codeHash || ''));
      const record = JSON.parse(entity.payloadJson);
      if (record.consumed || Date.now() > Date.parse(record.expiresAt)) {
        return null;
      }
      record.consumed = true;
      record.consumedAt = new Date().toISOString();
      await this.authTable.updateEntity({
        partitionKey: 'hostpair',
        rowKey: record.codeHash,
        consumed: true,
        expiresAt: record.expiresAt,
        payloadJson: JSON.stringify(record),
      }, 'Replace', { etag: entity.etag });
      return record;
    } catch {
      return null;
    }
  }

  async createChallenge({ challenge, type, memberId = '', inviteTokenHash = '', deviceLabel = '', ttlSec = 300 }) {
    await this._ensureInit();
    const now = Date.now();
    const key = hashKey(challenge);
    const record = {
      challenge,
      type,
      memberId: sanitizeId(memberId),
      inviteTokenHash: String(inviteTokenHash || ''),
      deviceLabel: String(deviceLabel || '').slice(0, 60),
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + ttlSec * 1000).toISOString(),
    };
    await this.authTable.upsertEntity({
      partitionKey: 'challenge',
      rowKey: key,
      expiresAt: record.expiresAt,
      payloadJson: JSON.stringify(record),
    }, 'Replace');
    return record;
  }

  async consumeChallenge(challenge) {
    await this._ensureInit();
    const key = hashKey(challenge);
    try {
      const entity = await this.authTable.getEntity('challenge', key);
      await this.authTable.deleteEntity('challenge', key, { etag: entity.etag });
      const record = JSON.parse(entity.payloadJson);
      if (Date.now() > Date.parse(record.expiresAt)) return null;
      return record;
    } catch {
      return null;
    }
  }

  async createQrLogin({ tokenHash, pollSecretHash, deviceHint = '', ttlSec = 120 }) {
    await this._ensureInit();
    const now = Date.now();
    const record = {
      tokenHash: String(tokenHash),
      pollSecretHash: String(pollSecretHash),
      deviceHint: String(deviceHint || '').slice(0, 80),
      status: 'pending',
      approvedMemberId: '',
      consumed: false,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + ttlSec * 1000).toISOString(),
    };
    await this.authTable.upsertEntity({
      partitionKey: 'qrlogin',
      rowKey: record.tokenHash,
      expiresAt: record.expiresAt,
      payloadJson: JSON.stringify(record),
    }, 'Replace');
    return record;
  }

  async getQrLogin(tokenHash) {
    await this._ensureInit();
    try {
      const entity = await this.authTable.getEntity('qrlogin', String(tokenHash || ''));
      return JSON.parse(entity.payloadJson);
    } catch {
      return null;
    }
  }

  async decideQrLogin(tokenHash, { approve, memberId }) {
    await this._ensureInit();
    try {
      const entity = await this.authTable.getEntity('qrlogin', String(tokenHash || ''));
      const record = JSON.parse(entity.payloadJson);
      if (record.status !== 'pending' || record.consumed) return null;
      if (Date.now() > Date.parse(record.expiresAt)) return null;
      record.status = approve ? 'approved' : 'rejected';
      record.approvedMemberId = approve ? sanitizeId(memberId) : '';
      record.decidedAt = new Date().toISOString();
      await this.authTable.updateEntity({
        partitionKey: 'qrlogin',
        rowKey: record.tokenHash,
        expiresAt: record.expiresAt,
        payloadJson: JSON.stringify(record),
      }, 'Replace', { etag: entity.etag });
      return record;
    } catch {
      return null;
    }
  }

  async consumeQrLogin(tokenHash, pollSecretHash) {
    await this._ensureInit();
    try {
      const entity = await this.authTable.getEntity('qrlogin', String(tokenHash || ''));
      const record = JSON.parse(entity.payloadJson);
      if (record.consumed || record.status !== 'approved') return null;
      if (Date.now() > Date.parse(record.expiresAt)) return null;
      const a = Buffer.from(String(record.pollSecretHash || ''), 'utf8');
      const b = Buffer.from(String(pollSecretHash || ''), 'utf8');
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
      record.consumed = true;
      record.consumedAt = new Date().toISOString();
      await this.authTable.updateEntity({
        partitionKey: 'qrlogin',
        rowKey: record.tokenHash,
        expiresAt: record.expiresAt,
        payloadJson: JSON.stringify(record),
      }, 'Replace', { etag: entity.etag });
      return record;
    } catch {
      return null;
    }
  }

  async savePasskey({ credentialId, memberId, publicKeyJwk, alg, signCount = 0, deviceLabel = '', transports = [] }) {
    await this._ensureInit();
    const now = new Date().toISOString();
    const record = {
      credentialId: String(credentialId),
      memberId: sanitizeId(memberId),
      publicKeyJwk,
      alg: Number(alg || -7),
      signCount: Number(signCount || 0),
      deviceLabel: String(deviceLabel || '未命名设备').slice(0, 60),
      transports: Array.isArray(transports) ? transports.map(String) : [],
      createdAt: now,
      lastUsedAt: now,
    };
    await this.authTable.upsertEntity({
      partitionKey: 'passkey',
      rowKey: hashKey(credentialId),
      memberId: record.memberId,
      payloadJson: JSON.stringify(record),
    }, 'Replace');
    return record;
  }

  async getPasskey(credentialId) {
    await this._ensureInit();
    try {
      const entity = await this.authTable.getEntity('passkey', hashKey(credentialId));
      return JSON.parse(entity.payloadJson);
    } catch {
      return null;
    }
  }

  async listPasskeys(memberId = null) {
    await this._ensureInit();
    const filter = memberId
      ? `PartitionKey eq 'passkey' and memberId eq '${escapeOdata(sanitizeId(memberId))}'`
      : "PartitionKey eq 'passkey'";
    const out = [];
    for await (const entity of this.authTable.listEntities({ queryOptions: { filter } })) {
      try {
        out.push(JSON.parse(entity.payloadJson));
      } catch {
        // skip
      }
    }
    return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async updatePasskeyUsage(credentialId, signCount) {
    await this._ensureInit();
    const existing = await this.getPasskey(credentialId);
    if (!existing) return null;
    const updated = {
      ...existing,
      signCount: Number(signCount || existing.signCount || 0),
      lastUsedAt: new Date().toISOString(),
    };
    await this.authTable.upsertEntity({
      partitionKey: 'passkey',
      rowKey: hashKey(credentialId),
      memberId: updated.memberId,
      payloadJson: JSON.stringify(updated),
    }, 'Replace');
    return updated;
  }

  async deletePasskey(credentialId) {
    await this._ensureInit();
    try {
      await this.authTable.deleteEntity('passkey', hashKey(credentialId));
      return true;
    } catch {
      return false;
    }
  }

  async saveAgentNode({ agentId, displayName, adapterType = 'dsh', tokenHash, allowedMembers = [], hiddenWorkspaces, enabled, roles, mutedDefects }) {
    await this._ensureInit();
    const id = sanitizeId(agentId);
    if (!id) throw new Error('Invalid agentId.');
    const now = new Date().toISOString();
    const prev = await this.getAgentNode(id);
    const record = {
      agentId: id,
      enabled: enabled === undefined ? !(prev && prev.enabled === false) : enabled === true,
      displayName: String(displayName || id).slice(0, 60),
      adapterType: String(adapterType || 'dsh').slice(0, 30),
      tokenHash: tokenHash || (prev && prev.tokenHash) || '',
      allowedMembers: Array.isArray(allowedMembers)
        ? Array.from(new Set(allowedMembers.map((m) => (m === '*' ? '*' : sanitizeId(m))).filter(Boolean)))
        : [],
      hiddenWorkspaces: hiddenWorkspaces !== undefined
        ? sanitizeHiddenWorkspaces(hiddenWorkspaces)
        : sanitizeHiddenWorkspaces(prev && prev.hiddenWorkspaces),
      createdAt: (prev && prev.createdAt) || now,
      updatedAt: now,
      tokenRotatedAt: tokenHash ? now : ((prev && prev.tokenRotatedAt) || now),
      roles: sanitizeAgentLabels(roles === undefined ? prev && prev.roles : roles),
      mutedDefects: sanitizeAgentLabels(mutedDefects === undefined ? prev && prev.mutedDefects : mutedDefects),
    };
    await this.authTable.upsertEntity({
      partitionKey: 'agent',
      rowKey: id,
      payloadJson: JSON.stringify(record),
    }, 'Replace');
    this._bumpLedgerRevision();
    return record;
  }

  async getAgentNode(agentId, { readOnly = false, abortSignal } = {}) {
    if (!readOnly) await this._ensureInit();
    try {
      const entity = await this.authTable.getEntity('agent', sanitizeId(agentId), { abortSignal });
      return JSON.parse(entity.payloadJson);
    } catch (error) {
      if (readOnly && error.statusCode !== 404) throw error;
      return null;
    }
  }

  async listAgentNodes() {
    await this._ensureInit();
    const out = [];
    for await (const entity of this.authTable.listEntities({
      queryOptions: { filter: "PartitionKey eq 'agent'" },
    })) {
      try {
        out.push(JSON.parse(entity.payloadJson));
      } catch {
        // skip
      }
    }
    return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async deleteAgentNode(agentId) {
    await this._ensureInit();
    const id = sanitizeId(agentId);
    await this.deleteHost(id);
    try {
      await this.authTable.deleteEntity('agent', id);
      this._bumpLedgerRevision();
      return true;
    } catch {
      return false;
    }
  }

  async createShare({ tokenHash, sessionId, title, sharedBy, messages = [], ttlSec = 7 * 86400 }) {
    await this._ensureInit();
    const now = Date.now();
    const record = {
      shareId: `shr_${crypto.randomBytes(6).toString('hex')}`,
      tokenHash,
      sessionId: sanitizeId(sessionId),
      title: String(title || '分享的对话').slice(0, 100),
      sharedBy: String(sharedBy || '管理员').slice(0, 40),
      messages: Array.isArray(messages) ? messages : [],
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + ttlSec * 1000).toISOString(),
    };
    // Store snapshot JSON in Blob so large sessions never hit Azure Table's 64 KB property cap
    const blobKey = `shares/${tokenHash}.json`;
    const buf = Buffer.from(JSON.stringify(record), 'utf8');
    const client = this.blobContainer.getBlockBlobClient(blobKey);
    await client.uploadData(buf, {
      blobHTTPHeaders: { blobContentType: 'application/json; charset=utf-8' },
    });
    await this.authTable.upsertEntity({
      partitionKey: 'share',
      rowKey: tokenHash,
      shareId: record.shareId,
      sessionId: record.sessionId,
      expiresAt: record.expiresAt,
      blobKey,
    }, 'Replace');
    return record;
  }

  async getShare(tokenHash) {
    await this._ensureInit();
    try {
      const entity = await this.authTable.getEntity('share', tokenHash);
      if (!entity || Date.now() > Date.parse(entity.expiresAt)) return null;
      const blobKey = String(entity.blobKey || `shares/${tokenHash}.json`);
      const client = this.blobContainer.getBlockBlobClient(blobKey);
      const buf = await client.downloadToBuffer();
      return JSON.parse(buf.toString('utf8'));
    } catch {
      return null;
    }
  }
}

// Observe committed storage operations, shared by both adapters and all API entry points.
for (const Store of [MemoryStore, AzureStorageStore]) {
  for (const method of ['createWorkOrder', 'mutateWorkOrder', 'saveSuperMasterRun', 'mutateSuperMasterRun', 'upsertHost']) {
    if (Store === MemoryStore && method === 'mutateSuperMasterRun') continue;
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

let cachedStore = null;

function getStore(env = process.env) {
  const dev = allowDevDefaults(env);
  const conn = String(env.HUB_STORAGE_CONNECTION_STRING || '').trim();
  if (!conn && (isDeployed(env) || !(dev || env.NODE_ENV === 'test' || env.NODE_TEST_CONTEXT))) {
    throw new Error('HUB_STORAGE_CONNECTION_STRING is required outside explicit local development and tests.');
  }
  if (cachedStore && !(conn && cachedStore instanceof MemoryStore)) return cachedStore;
  const blobPublicBaseUrl = String(env.HUB_BLOB_PUBLIC_BASE_URL || '').trim();
  cachedStore = conn ? new AzureStorageStore(conn, { blobPublicBaseUrl }) : new MemoryStore();
  return cachedStore;
}

function resetStoreForTest(customStore = null) {
  cachedStore = customStore;
}

module.exports = {
  TABLES,
  BLOB_CONTAINER,
  MAX_ATTACHMENT_BYTES,
  MAX_DIRECT_ATTACHMENT_BYTES,
  MAX_HOST_PAYLOAD_CHARS,
  MESSAGE_TABLE_CHUNK_CHARS,
  MESSAGE_TABLE_MAX_CHUNKS,
  packMessagePayloadForTable,
  unpackMessagePayloadFromTable,
  fitHostRecordToBudget,
  fitWorkOrderRecordToBudget,
  buildWorkOrderListSummary,
  sanitizeHostCapabilities,
  sanitizeHostProbes,
  pendingTurnDigest,
  wakeCheckpointGuard,
  ALLOWED_MIME_TYPES,
  EXTENSION_TO_MIME,
  sanitizeRelativePath,
  resolveAttachmentType,
  validateAttachmentMetadata,
  validateAttachmentBuffer,
  buildContentDisposition,
  normalizeBlobPublicBaseUrl,
  rewriteBlobPublicUrl,
  parseStorageConnectionString,
  MemoryStore,
  AzureStorageStore,
  getStore,
  resetStoreForTest,
};

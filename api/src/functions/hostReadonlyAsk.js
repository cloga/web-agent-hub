'use strict';

const crypto = require('node:crypto');
const { app } = require('@azure/functions');
const {
  authenticateHostRequestAsync,
  canMemberAccessAgentNode,
  findMemberById,
} = require('../lib/auth');
const {
  EVENT_TYPES,
  buildEnvelope,
  hostGroup,
  sanitizeId,
} = require('../lib/protocol');
const { getStore } = require('../lib/store');
const { buildA2aPayloadMeta } = require('../lib/a2aPayload');
const { sendToGroup } = require('../lib/webPubSub');
const { mergeAgentWithHeartbeat } = require('./hosts');
const { resolveReadonlyCapability } = require('../lib/superMaster');

const MAX_QUESTION_CHARS = 4000;
const DEFAULT_DEADLINE_SECONDS = 60;
const MAX_DEADLINE_SECONDS = 90;
const NO_STORE_HEADERS = Object.freeze({ 'Cache-Control': 'no-store' });

function buildDirectReadonlyAskPrompt({ sourceSession, sourceHostId, question }) {
  const title = String(sourceSession?.title || sourceSession?.sessionId || '来源会话').trim().slice(0, 120);
  return [
    '[受控跨机只读问询 · Direct Worker-to-Worker Readonly Ask]',
    `- 发起宿主机：${sourceHostId}`,
    `- 来源会话：${title} (${sourceSession?.sessionId || ''})`,
    '- 安全与边界：本次为严格只读查询（executionMode=readonly, allowWrite=false）。禁止执行原始 shell、修改任何文件/状态/配置或发起写操作；禁止泄露未授权密钥/Token。',
    '- 可用只读诊断工具：除只读文件工具外，可使用受控零 Shell 工具 `inspect_host_readonly` 核验服务状态（service_status）、脱敏日志（service_logs）、白名单二进制版本（binary_version）、环境变量名/非空状态（env_keys，绝不返回值）、目录权限元数据（list_path）、监听端口（listening_ports）、脱敏进程列表（process_list）与主机资源（host_resources）；直接给出可核验的事实结论。',
    '',
    '问题：',
    question,
  ].join('\n');
}

function getQueryParam(request, name) {
  if (request?.query && typeof request.query.get === 'function') return request.query.get(name);
  if (request?.query && typeof request.query === 'object') return request.query[name];
  if (request?.url) {
    try { return new URL(request.url, 'http://localhost').searchParams.get(name); } catch { return null; }
  }
  return null;
}

async function handleHostReadonlyAsk(request, { store: injectedStore = null, sendToGroupImpl = sendToGroup, nowImpl = Date.now } = {}) {
  const store = injectedStore || getStore();
  const hostAuth = await authenticateHostRequestAsync(request, store);
  if (!hostAuth) {
    return { status: 401, headers: NO_STORE_HEADERS, jsonBody: { ok: false, code: 'UNAUTHORIZED', error: 'Invalid host token.' } };
  }

  const targetHostId = sanitizeId(request?.params?.hostId);
  if (!targetHostId) {
    return { status: 400, headers: NO_STORE_HEADERS, jsonBody: { ok: false, code: 'INVALID_TARGET_HOST', error: 'Valid target hostId is required.' } };
  }
  if (targetHostId === hostAuth.hostId) {
    return { status: 400, headers: NO_STORE_HEADERS, jsonBody: { ok: false, code: 'SELF_ASK_FORBIDDEN', error: 'Cannot run direct readonly ask against the same host; inspect locally instead.' } };
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return { status: 400, headers: NO_STORE_HEADERS, jsonBody: { ok: false, code: 'INVALID_BODY', error: 'Invalid JSON body.' } };
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { status: 400, headers: NO_STORE_HEADERS, jsonBody: { ok: false, code: 'INVALID_BODY', error: 'Request body must be a JSON object.' } };
  }

  const sourceSessionId = sanitizeId(body.sourceSessionId);
  const rawDiag = body.diagnostic && typeof body.diagnostic === 'object' && !Array.isArray(body.diagnostic) ? body.diagnostic : null;
  const diagAction = rawDiag ? String(rawDiag.action || '').trim() : '';
  const diagnostic = rawDiag && diagAction && JSON.stringify(rawDiag).length <= 4096 ? rawDiag : null;
  if (rawDiag && !diagnostic) {
    return { status: 400, headers: NO_STORE_HEADERS, jsonBody: { ok: false, code: 'INVALID_DIAGNOSTIC', error: 'diagnostic must be a bounded object with an action.' } };
  }
  const question = String(body.question || (diagnostic ? `[direct_diagnostic:${diagAction}]` : '')).trim().slice(0, MAX_QUESTION_CHARS);
  if (!sourceSessionId || !question) {
    return { status: 400, headers: NO_STORE_HEADERS, jsonBody: { ok: false, code: 'INVALID_PARAMS', error: 'sourceSessionId and question (or diagnostic) are required.' } };
  }

  // Strict hop guard prevents peer-to-peer recursion loops.
  const hopCount = Number.isFinite(Number(body.hopCount)) ? Math.max(0, Math.floor(Number(body.hopCount))) : 0;
  if (hopCount >= 1) {
    return { status: 403, headers: NO_STORE_HEADERS, jsonBody: { ok: false, code: 'HOP_LIMIT_EXCEEDED', error: 'Direct readonly ask is limited to 1 hop.' } };
  }

  const sourceSession = await store.getSession(sourceSessionId);
  if (!sourceSession || sourceSession.hostId !== hostAuth.hostId) {
    return { status: 403, headers: NO_STORE_HEADERS, jsonBody: { ok: false, code: 'SOURCE_SESSION_FORBIDDEN', error: 'Source session does not belong to this host.' } };
  }
  if (sourceSession.isSuperMaster || sourceSession.kind === 'room' || sourceSession.workOrderId || Boolean(sourceSession.sessionRole)) {
    return { status: 403, headers: NO_STORE_HEADERS, jsonBody: { ok: false, code: 'SOURCE_NOT_ALLOWED', error: 'Direct readonly ask is only allowed from ordinary direct sessions.' } };
  }

  const member = findMemberById(sourceSession.memberId);
  if (!member) {
    return { status: 403, headers: NO_STORE_HEADERS, jsonBody: { ok: false, code: 'MEMBER_NOT_FOUND', error: 'Source session member is no longer active.' } };
  }

  const [node, heartbeat] = await Promise.all([
    typeof store.getAgentNode === 'function' ? store.getAgentNode(targetHostId, { readOnly: true }) : null,
    typeof store.getHost === 'function' ? store.getHost(targetHostId) : null,
  ]);
  if (!canMemberAccessAgentNode(member, targetHostId, node)) {
    return { status: 403, headers: NO_STORE_HEADERS, jsonBody: { ok: false, code: 'TARGET_HOST_FORBIDDEN', error: `Member does not have access to target host '${targetHostId}'.` } };
  }

  const now = nowImpl();
  const merged = mergeAgentWithHeartbeat(node, heartbeat, now, member);
  if (!merged.online) {
    return { status: 409, headers: NO_STORE_HEADERS, jsonBody: { ok: false, code: 'TARGET_HOST_OFFLINE', error: `Target host '${targetHostId}' is currently offline.` } };
  }
  if (resolveReadonlyCapability(merged, null).readonlyCapable === false) {
    return { status: 409, headers: NO_STORE_HEADERS, jsonBody: { ok: false, code: 'READONLY_UNSUPPORTED', error: `Target host '${targetHostId}' does not support readonly isolation.` } };
  }

  const rawTimeoutSec = Number(body.timeoutSeconds);
  const timeoutSec = Number.isFinite(rawTimeoutSec) && rawTimeoutSec > 0
    ? Math.max(5, Math.min(MAX_DEADLINE_SECONDS, Math.floor(rawTimeoutSec)))
    : DEFAULT_DEADLINE_SECONDS;

  const runId = `hrq_${now}_${crypto.randomBytes(4).toString('hex')}`;
  const nowIso = new Date(now).toISOString();
  const deadlineAt = new Date(now + timeoutSec * 1000).toISOString();
  const prompt = buildDirectReadonlyAskPrompt({ sourceSession, sourceHostId: hostAuth.hostId, question });

  const runRecord = {
    runId,
    kind: 'host_readonly_ask',
    sourceSessionId,
    sourceHostId: hostAuth.hostId,
    superMasterSessionId: sourceSessionId,
    memberId: member.memberId,
    question,
    executionMode: 'readonly',
    allowWrite: false,
    targets: [targetHostId],
    status: 'running',
    results: [{
      hostId: targetHostId,
      displayName: merged.displayName || targetHostId,
      status: 'pending',
      answer: '',
      sources: [],
      error: '',
      checkedAt: nowIso,
    }],
    createdAt: nowIso,
    completedAt: '',
    deadlineAt,
  };

  await store.saveSuperMasterRun(runRecord);

  const payload = {
    runId,
    superMasterSessionId: sourceSessionId,
    question,
    prompt,
    purpose: 'direct_readonly_ask',
    allowReadonlyDiagnostics: true,
    ...(diagnostic ? { diagnostic } : {}),
    executionMode: 'readonly',
    allowWrite: false,
    disableSkills: true,
    hopCount: hopCount + 1,
    timeoutMs: timeoutSec * 1000,
    deadlineAt,
    member: {
      memberId: member.memberId,
      displayName: member.displayName,
      role: member.role,
      workspaceKey: member.workspaceKey,
    },
  };

  const envelope = buildEnvelope(EVENT_TYPES.SUPER_MASTER_ASK, payload, {
    sessionId: sourceSessionId,
    hostId: targetHostId,
  });

  try {
    const dispatch = await sendToGroupImpl({ group: hostGroup(targetHostId), message: envelope });
    if (!dispatch || dispatch.sent !== true) {
      return {
        status: 502,
        headers: NO_STORE_HEADERS,
        jsonBody: { ok: false, code: 'DISPATCH_FAILED', error: dispatch?.error || 'Web PubSub failed to deliver readonly ask to target host.' },
      };
    }
  } catch (err) {
    return {
      status: 502,
      headers: NO_STORE_HEADERS,
      jsonBody: { ok: false, code: 'DISPATCH_FAILED', error: err?.message || 'Failed to dispatch readonly ask to target host.' },
    };
  }

  return {
    status: 202,
    headers: NO_STORE_HEADERS,
    jsonBody: {
      ok: true,
      runId,
      targetHostId,
      targetDisplayName: merged.displayName || targetHostId,
      status: 'running',
      deadlineAt,
    },
  };
}

async function handleHostReadonlyAskReadback(request, { store: injectedStore = null } = {}) {
  const store = injectedStore || getStore();
  const hostAuth = await authenticateHostRequestAsync(request, store);
  if (!hostAuth) {
    return { status: 401, headers: NO_STORE_HEADERS, jsonBody: { ok: false, code: 'UNAUTHORIZED', error: 'Invalid host token.' } };
  }

  const runId = sanitizeId(request?.params?.runId);
  const sourceSessionId = sanitizeId(getQueryParam(request, 'sourceSessionId'));
  if (!runId || !sourceSessionId) {
    return { status: 400, headers: NO_STORE_HEADERS, jsonBody: { ok: false, code: 'INVALID_PARAMS', error: 'runId and sourceSessionId are required.' } };
  }

  const run = await store.getSuperMasterRun(runId);
  if (!run || run.kind !== 'host_readonly_ask') {
    return { status: 404, headers: NO_STORE_HEADERS, jsonBody: { ok: false, code: 'NOT_FOUND', error: 'Direct readonly ask run not found.' } };
  }
  if (run.sourceHostId !== hostAuth.hostId || run.sourceSessionId !== sourceSessionId) {
    return { status: 403, headers: NO_STORE_HEADERS, jsonBody: { ok: false, code: 'FORBIDDEN', error: 'Run does not belong to this host/session.' } };
  }

  const entry = Array.isArray(run.results) && run.results.length > 0 ? run.results[0] : null;
  const rawEntryStatus = String(entry?.status || run.status || 'running');
  const mappedEntryStatus = rawEntryStatus === 'ok' ? 'completed' : rawEntryStatus;
  const terminal = ['completed', 'failed', 'timeout', 'cancelled', 'error'].includes(mappedEntryStatus)
    || ['completed', 'failed', 'partial', 'timeout'].includes(String(run.status || ''));

  return {
    status: 200,
    headers: NO_STORE_HEADERS,
    jsonBody: {
      ok: true,
      runId,
      targetHostId: entry?.hostId || (Array.isArray(run.targets) ? run.targets[0] : ''),
      targetDisplayName: entry?.displayName || '',
      status: terminal ? (mappedEntryStatus === 'pending' ? String(run.status) : mappedEntryStatus) : 'running',
      answer: String(entry?.answer || ''),
      ...buildA2aPayloadMeta(entry),
      sources: Array.isArray(entry?.sources) ? entry.sources : [],
      error: String(entry?.error || ''),
      createdAt: run.createdAt || '',
      completedAt: run.completedAt || (terminal ? (entry?.checkedAt || '') : ''),
    },
  };
}

app.http('hostReadonlyAskPost', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'hosts/{hostId}/readonly-ask',
  handler: (request) => handleHostReadonlyAsk(request),
});

app.http('hostReadonlyAskGet', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'hosts/readonly-ask/{runId}',
  handler: (request) => handleHostReadonlyAskReadback(request),
});

module.exports = {
  handleHostReadonlyAsk,
  handleHostReadonlyAskReadback,
};

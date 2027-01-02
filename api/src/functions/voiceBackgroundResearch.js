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
const {
  MODEL_TIER_PREFERENCES,
  matchHostModel,
  readSessionConfiguredModel,
  resolveHostDefaultModel,
  sanitizeModelId,
} = require('../lib/modelPolicy');
const {
  DEFAULT_MODEL_UPGRADE_LADDER,
  upgradeModel,
} = require('../lib/adaptiveModelEscalation');

const MAX_SUMMARY_CHARS = 160;
const MAX_QUESTION_CHARS = 4000;
const DEFAULT_TIMEOUT_SECONDS = 120;
const MIN_TIMEOUT_SECONDS = 15;
const MAX_TIMEOUT_SECONDS = 180;
const MAX_CONCURRENT_RUNS = 3;
const ALLOWED_REASONING_EFFORTS = new Set(['medium', 'high', 'xhigh']);
const NO_STORE_HEADERS = Object.freeze({ 'Cache-Control': 'no-store' });

function selectStrongModelForHost(mergedHost, sourceSession) {
  const configured = readSessionConfiguredModel(sourceSession);
  const baseModel = configured.model || resolveHostDefaultModel(mergedHost);

  if (baseModel) {
    const liveUpgraded = upgradeModel(mergedHost, baseModel, 'max', {});
    if (liveUpgraded) return liveUpgraded;

    const baseName = baseModel.toLowerCase().split('/').at(-1);
    const ladderTarget = DEFAULT_MODEL_UPGRADE_LADDER[baseModel] || DEFAULT_MODEL_UPGRADE_LADDER[baseName] || '';
    if (ladderTarget) {
      const matched = matchHostModel(mergedHost, ladderTarget, {
        liveOnly: false,
        emptyCatalogPolicy: 'fail_closed',
        allowSuffixMatch: !ladderTarget.includes('/'),
      });
      if (matched.matched && matched.modelId) return matched.modelId;
    }
  }

  for (const candidate of MODEL_TIER_PREFERENCES.strong) {
    const matched = matchHostModel(mergedHost, candidate, {
      liveOnly: false,
      emptyCatalogPolicy: 'fail_closed',
      allowSuffixMatch: true,
    });
    if (matched.matched && matched.modelId) return matched.modelId;
  }

  return resolveHostDefaultModel(mergedHost, { allowFirstFallback: true });
}

function buildVoiceBackgroundResearchPrompt({ sourceSession, sourceHostId, summary, question }) {
  const title = String(sourceSession?.title || sourceSession?.sessionId || '来源会话').trim().slice(0, 120);
  return [
    '[后台深度只读研究 · Voice Background Research]',
    `- 发起宿主机：${sourceHostId}`,
    `- 来源会话：${title} (${sourceSession?.sessionId || ''})`,
    `- 研究主题：${summary}`,
    '- 安全与边界：本次为严格只读后台深度研究（executionMode=readonly, allowWrite=false）。禁止修改任何文件、状态或配置，禁止发起写操作或触发人工审批；允许使用全部只读工具、Skills 与只读 MCP。',
    '- 输出要求：先给出适合语音播报的简明核心结论，再附带结构化、可核验的要点与依据，兼顾网页端阅读清晰度。',
    '',
    '研究问题：',
    question,
  ].join('\n');
}

async function handleVoiceBackgroundResearch(
  request,
  { store: injectedStore = null, sendToGroupImpl = sendToGroup, nowImpl = Date.now } = {},
) {
  const store = injectedStore || getStore();
  const hostAuth = await authenticateHostRequestAsync(request, store);
  if (!hostAuth) {
    return { status: 401, headers: NO_STORE_HEADERS, jsonBody: { ok: false, code: 'UNAUTHORIZED', error: 'Invalid host token.' } };
  }

  const sessionId = sanitizeId(request?.params?.sessionId);
  if (!sessionId) {
    return { status: 400, headers: NO_STORE_HEADERS, jsonBody: { ok: false, code: 'INVALID_PARAMS', error: 'Valid sessionId is required.' } };
  }

  const sourceSession = await store.getSession(sessionId);
  if (!sourceSession || sourceSession.hostId !== hostAuth.hostId) {
    return { status: 403, headers: NO_STORE_HEADERS, jsonBody: { ok: false, code: 'SOURCE_SESSION_FORBIDDEN', error: 'Source session does not belong to this host.' } };
  }
  if (
    sourceSession.archivedAt
    || sourceSession.isSuperMaster
    || sourceSession.kind === 'room'
    || sourceSession.workOrderId
    || Boolean(sourceSession.sessionRole)
  ) {
    return { status: 403, headers: NO_STORE_HEADERS, jsonBody: { ok: false, code: 'SOURCE_NOT_ALLOWED', error: 'Background research is only allowed from active ordinary direct sessions.' } };
  }

  const member = findMemberById(sourceSession.memberId);
  if (!member) {
    return { status: 403, headers: NO_STORE_HEADERS, jsonBody: { ok: false, code: 'MEMBER_NOT_FOUND', error: 'Source session member is no longer active.' } };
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

  const summary = typeof body.summary === 'string' ? body.summary.trim().slice(0, MAX_SUMMARY_CHARS) : '';
  const question = typeof body.question === 'string' ? body.question.trim().slice(0, MAX_QUESTION_CHARS) : '';
  if (!summary || !question) {
    return { status: 400, headers: NO_STORE_HEADERS, jsonBody: { ok: false, code: 'INVALID_PARAMS', error: 'summary and question are required.' } };
  }

  let reasoningEffort = 'high';
  if (body.reasoningEffort !== undefined && body.reasoningEffort !== null && body.reasoningEffort !== '') {
    const normalizedEffort = typeof body.reasoningEffort === 'string' ? body.reasoningEffort.trim().toLowerCase() : '';
    if (!ALLOWED_REASONING_EFFORTS.has(normalizedEffort)) {
      return { status: 400, headers: NO_STORE_HEADERS, jsonBody: { ok: false, code: 'INVALID_REASONING_EFFORT', error: 'reasoningEffort must be one of medium, high, xhigh.' } };
    }
    reasoningEffort = normalizedEffort;
  }

  let targetHostId = sourceSession.hostId;
  if (body.targetHostId !== undefined && body.targetHostId !== null && body.targetHostId !== '') {
    const cleanTarget = sanitizeId(body.targetHostId);
    if (!cleanTarget) {
      return { status: 400, headers: NO_STORE_HEADERS, jsonBody: { ok: false, code: 'INVALID_TARGET_HOST', error: 'Invalid targetHostId.' } };
    }
    targetHostId = cleanTarget;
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

  let resolvedModel = '';
  if (body.model !== undefined && body.model !== null && body.model !== '') {
    if (typeof body.model !== 'string' || !/^[a-z0-9][a-z0-9._:/+-]{0,119}$/i.test(body.model.trim())) {
      return { status: 400, headers: NO_STORE_HEADERS, jsonBody: { ok: false, code: 'INVALID_MODEL', error: 'Invalid model identifier.' } };
    }
    const cleanModel = sanitizeModelId(body.model, { rejectAuto: true });
    if (!cleanModel) {
      return { status: 400, headers: NO_STORE_HEADERS, jsonBody: { ok: false, code: 'INVALID_MODEL', error: 'Invalid model identifier.' } };
    }
    const matched = matchHostModel(merged, cleanModel, {
      liveOnly: false,
      allowSuffixMatch: !cleanModel.includes('/'),
      emptyCatalogPolicy: 'fail_open',
    });
    resolvedModel = matched.matched && matched.modelId
      ? matched.modelId
      : selectStrongModelForHost(merged, sourceSession);
  } else {
    resolvedModel = selectStrongModelForHost(merged, sourceSession);
  }

  const rawTimeoutSec = Number(body.timeoutSeconds);
  const timeoutSec = Number.isFinite(rawTimeoutSec) && rawTimeoutSec > 0
    ? Math.max(MIN_TIMEOUT_SECONDS, Math.min(MAX_TIMEOUT_SECONDS, Math.floor(rawTimeoutSec)))
    : DEFAULT_TIMEOUT_SECONDS;

  const runId = `vbr_${now}_${crypto.randomBytes(4).toString('hex')}`;
  const nowIso = new Date(now).toISOString();
  const deadlineAt = new Date(now + timeoutSec * 1000).toISOString();

  // Prune expired or non-running entries before enforcing the concurrency cap.
  const trackedRuns = sourceSession.activeBackgroundResearchRuns && typeof sourceSession.activeBackgroundResearchRuns === 'object'
    ? sourceSession.activeBackgroundResearchRuns
    : {};
  const finishedRunIds = new Set();
  await Promise.all(Object.entries(trackedRuns).map(async ([existingRunId, existingDeadline]) => {
    const expiryMs = Date.parse(existingDeadline || '');
    if (!Number.isFinite(expiryMs) || expiryMs <= now) {
      finishedRunIds.add(existingRunId);
      return;
    }
    const storedRun = typeof store.getSuperMasterRun === 'function'
      ? await store.getSuperMasterRun(existingRunId)
      : null;
    if (!storedRun || storedRun.status !== 'running') {
      finishedRunIds.add(existingRunId);
    }
  }));

  const reservation = await store.mutateSession(sessionId, (latest) => {
    const current = latest.activeBackgroundResearchRuns && typeof latest.activeBackgroundResearchRuns === 'object'
      ? latest.activeBackgroundResearchRuns
      : {};
    const nextActive = {};
    for (const [id, deadline] of Object.entries(current)) {
      if (finishedRunIds.has(id)) continue;
      const expiryMs = Date.parse(deadline || '');
      if (Number.isFinite(expiryMs) && expiryMs > now) {
        nextActive[id] = deadline;
      }
    }
    if (Object.keys(nextActive).length >= MAX_CONCURRENT_RUNS) {
      return { abort: true, result: { limited: true } };
    }
    nextActive[runId] = deadlineAt;
    return { patch: { activeBackgroundResearchRuns: nextActive }, result: { limited: false } };
  }, { preserveUpdatedAt: true });

  if (reservation?.result?.limited) {
    return {
      status: 429,
      headers: NO_STORE_HEADERS,
      jsonBody: {
        ok: false,
        code: 'CONCURRENCY_LIMIT_EXCEEDED',
        error: 'At most 3 concurrent background research runs are allowed per session.',
      },
    };
  }

  const prompt = buildVoiceBackgroundResearchPrompt({
    sourceSession,
    sourceHostId: hostAuth.hostId,
    summary,
    question,
  });

  const runRecord = {
    runId,
    kind: 'voice_background_research',
    async: true,
    sourceSessionId: sessionId,
    sourceHostId: hostAuth.hostId,
    targetHostId,
    superMasterSessionId: sessionId,
    memberId: member.memberId,
    summary,
    question,
    model: resolvedModel,
    reasoningEffort,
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
    superMasterSessionId: sessionId,
    question,
    prompt,
    purpose: 'voice_background_research',
    allowReadonlyDiagnostics: true,
    executionMode: 'readonly',
    allowWrite: false,
    disableSkills: false,
    model: resolvedModel,
    reasoningEffort,
    timeoutMs: timeoutSec * 1000,
    deadlineAt,
    ...(targetHostId === sourceSession.hostId && sourceSession.workspaceId ? { workspaceId: sourceSession.workspaceId } : {}),
    ...(targetHostId === sourceSession.hostId && sourceSession.workspacePath ? { workspacePath: sourceSession.workspacePath } : {}),
    member: {
      memberId: member.memberId,
      displayName: member.displayName,
      role: member.role,
      workspaceKey: member.workspaceKey,
    },
  };

  const envelope = buildEnvelope(EVENT_TYPES.SUPER_MASTER_ASK, payload, {
    sessionId,
    hostId: targetHostId,
  });

  const releaseSlot = async () => {
    await store.mutateSession(sessionId, (latest) => {
      if (!latest?.activeBackgroundResearchRuns?.[runId]) return { abort: true };
      const nextActive = { ...latest.activeBackgroundResearchRuns };
      delete nextActive[runId];
      return { patch: { activeBackgroundResearchRuns: nextActive } };
    }, { preserveUpdatedAt: true }).catch(() => {});
  };

  try {
    const dispatch = await sendToGroupImpl({ group: hostGroup(targetHostId), message: envelope });
    if (!dispatch || dispatch.sent !== true) {
      await releaseSlot();
      return {
        status: 502,
        headers: NO_STORE_HEADERS,
        jsonBody: { ok: false, code: 'DISPATCH_FAILED', error: dispatch?.error || 'Web PubSub failed to deliver background research to target host.' },
      };
    }
  } catch (err) {
    await releaseSlot();
    return {
      status: 502,
      headers: NO_STORE_HEADERS,
      jsonBody: { ok: false, code: 'DISPATCH_FAILED', error: err?.message || 'Failed to dispatch background research to target host.' },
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
      model: resolvedModel,
      reasoningEffort,
      status: 'running',
      deadlineAt,
    },
  };
}

async function handleVoiceBackgroundResearchGet(request, { store: injectedStore = null } = {}) {
  const store = injectedStore || getStore();
  const hostAuth = await authenticateHostRequestAsync(request, store);
  if (!hostAuth) {
    return { status: 401, headers: NO_STORE_HEADERS, jsonBody: { ok: false, code: 'UNAUTHORIZED', error: 'Invalid host token.' } };
  }

  const sessionId = sanitizeId(request?.params?.sessionId);
  const runId = sanitizeId(request?.params?.runId);
  if (!sessionId || !runId) {
    return { status: 400, headers: NO_STORE_HEADERS, jsonBody: { ok: false, code: 'INVALID_PARAMS', error: 'sessionId and runId are required.' } };
  }

  const run = await store.getSuperMasterRun(runId);
  if (!run || run.kind !== 'voice_background_research') {
    return { status: 404, headers: NO_STORE_HEADERS, jsonBody: { ok: false, code: 'NOT_FOUND', error: 'Background research run not found.' } };
  }
  if (run.sourceHostId !== hostAuth.hostId || run.sourceSessionId !== sessionId) {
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
      summary: run.summary || '',
      targetHostId: run.targetHostId || entry?.hostId || (Array.isArray(run.targets) ? run.targets[0] : ''),
      targetDisplayName: entry?.displayName || '',
      model: run.model || '',
      reasoningEffort: run.reasoningEffort || '',
      status: terminal ? (mappedEntryStatus === 'pending' ? String(run.status) : mappedEntryStatus) : 'running',
      answer: String(entry?.answer || ''),
      ...buildA2aPayloadMeta(entry),
      sources: Array.isArray(entry?.sources) ? entry.sources : [],
      error: String(entry?.error || ''),
      createdAt: run.createdAt || '',
      completedAt: run.completedAt || (terminal ? (entry?.checkedAt || '') : ''),
      deadlineAt: run.deadlineAt || '',
    },
  };
}

app.http('voiceBackgroundResearchPost', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'sessions/{sessionId}/background-research',
  handler: (request) => handleVoiceBackgroundResearch(request),
});

app.http('voiceBackgroundResearchGet', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'sessions/{sessionId}/background-research/{runId}',
  handler: (request) => handleVoiceBackgroundResearchGet(request),
});

module.exports = {
  selectStrongModelForHost,
  handleVoiceBackgroundResearch,
  handleVoiceBackgroundResearchGet,
};

// Pure Copilot dynamic workflow tracking & resume helpers (zero Node-only deps).

export const WORKFLOW_UNSUPPORTED_RUNTIME = 'WORKFLOW_UNSUPPORTED_RUNTIME';
export const WORKFLOW_LIMIT_KEYS = Object.freeze([
  'maxConcurrentSubagents', 'maxTotalSubagents', 'timeoutSeconds', 'maxAiCredits',
]);

const WORKFLOW_TOOL_NAMES = new Set(['run_dynamic_workflow', 'dynamic_workflows_manage']);
const LIMIT_KEY_PATTERNS = [
  { key: 'maxConcurrentSubagents', re: /\b(?:maxConcurrentSubagents|max_concurrent_subagents|concurrent[\s_-]*subagents?)\b/i },
  { key: 'maxTotalSubagents', re: /\b(?:maxTotalSubagents|max_total_subagents|total[\s_-]*subagents?)\b/i },
  { key: 'timeoutSeconds', re: /\b(?:timeoutSeconds|timeout_seconds|active[\s_-]*execution[\s_-]*time|workflow[\s_-]*timeout|timeout)\b/i },
  { key: 'maxAiCredits', re: /\b(?:maxAiCredits|max_ai_credits|ai[\s_-]*credits?|credits?)\b/i },
];

export function createUnsupportedWorkflowResumeError(message) {
  const err = new Error(message || 'Runtime does not support Copilot dynamic workflow resume.');
  err.code = WORKFLOW_UNSUPPORTED_RUNTIME;
  return err;
}

export function normalizeWorkflowLimits(limits) {
  if (!limits || typeof limits !== 'object' || Array.isArray(limits)) return {};
  const out = {};
  for (const key of ['maxConcurrentSubagents', 'maxTotalSubagents']) {
    const raw = limits[key];
    if (raw === null || raw === undefined || raw === '') continue;
    const num = Number(raw);
    if (Number.isInteger(num) && num >= 1) out[key] = num;
  }
  const timeout = limits.timeoutSeconds;
  if (timeout !== null && timeout !== undefined && timeout !== '') {
    const num = Number(timeout);
    if (Number.isFinite(num) && num > 0 && num <= 2147483.647) out.timeoutSeconds = num;
  }
  const credits = limits.maxAiCredits;
  if (credits !== null && credits !== undefined && credits !== '') {
    const num = Number(credits);
    if (Number.isFinite(num) && num > 0) out.maxAiCredits = num;
  }
  return out;
}

export function suggestRaisedLimit(limitKey, currentValue) {
  const num = Number(currentValue);
  const valid = Number.isFinite(num) && num > 0;
  if (limitKey === 'maxConcurrentSubagents') return valid ? Math.max(Math.ceil(num * 2), Math.floor(num) + 2) : 8;
  if (limitKey === 'maxTotalSubagents') return valid ? Math.max(Math.ceil(num * 2), Math.floor(num) + 10) : 20;
  if (limitKey === 'timeoutSeconds') return valid ? Math.min(2147483, Math.max(Math.ceil(num * 2), Math.ceil(num) + 300)) : 900;
  if (limitKey === 'maxAiCredits') return valid ? Number(Math.max(num * 2, num + 10).toFixed(2)) : 25;
  return null;
}

function normalizeToolName(raw) {
  const lower = String(raw || '').trim().toLowerCase();
  if (!lower) return '';
  if (WORKFLOW_TOOL_NAMES.has(lower)) return lower;
  for (const name of WORKFLOW_TOOL_NAMES) {
    if (lower.endsWith(`__${name}`) || lower.endsWith(`.${name}`) || lower.endsWith(`/${name}`)) return name;
  }
  return '';
}

function tryParseJson(value) {
  if (value && typeof value === 'object') return value;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch { return null; }
}

function extractText(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (value instanceof Error) return value.message || String(value);
  if (Array.isArray(value)) return value.map((i) => extractText(i?.text ?? i?.content ?? i)).filter(Boolean).join('\n');
  if (typeof value === 'object') {
    if (typeof value.content === 'string' || Array.isArray(value.content)) return extractText(value.content);
    if (typeof value.text === 'string') return value.text;
    if (typeof value.message === 'string') return value.message;
    if (typeof value.error === 'string') return value.error;
    try { return JSON.stringify(value); } catch { return ''; }
  }
  return String(value);
}

function unwrapStructuredPayload(raw) {
  if (!raw) return {};
  const direct = tryParseJson(raw);
  if (!direct || Array.isArray(direct)) return {};
  if (direct.structuredContent && typeof direct.structuredContent === 'object') return direct.structuredContent;
  if (typeof direct.content === 'string') {
    const nested = tryParseJson(direct.content);
    if (nested && !Array.isArray(nested)) return { ...direct, ...nested };
  }
  if (Array.isArray(direct.content)) {
    for (const block of direct.content) {
      const nested = tryParseJson(block?.text ?? block);
      if (nested && !Array.isArray(nested)) return { ...direct, ...nested };
    }
  }
  return direct;
}

function normalizePhases(rawPhases, fallback = []) {
  const source = Array.isArray(rawPhases) && rawPhases.length > 0 ? rawPhases : fallback;
  if (!Array.isArray(source)) return [];
  const out = [];
  for (const item of source) {
    if (typeof item === 'string' && item.trim()) out.push({ title: item.trim() });
    else if (item && typeof item === 'object' && String(item.title || item.name || '').trim()) {
      const entry = { title: String(item.title || item.name).trim() };
      if (item.detail != null && String(item.detail).trim()) entry.detail = String(item.detail).trim();
      if (item.status != null && String(item.status).trim()) entry.status = String(item.status).trim();
      out.push(entry);
    }
  }
  return out;
}

function detectLimitReached(resultObj, errorObj, combinedText, limits) {
  const code = String(resultObj?.code || resultObj?.errorCode || errorObj?.code || '').toLowerCase();
  const status = String(resultObj?.status || '').toLowerCase();
  const matched = code === 'workflow_limit_reached' || status === 'workflow_limit_reached'
    || status === 'limit_reached' || /workflow_limit_reached/i.test(combinedText);
  if (!matched) return null;

  let limitKey = '';
  const explicitKey = String(
    resultObj?.limitKey || resultObj?.limit || resultObj?.limitType
    || errorObj?.limitKey || errorObj?.limit || '',
  ).trim();
  if (WORKFLOW_LIMIT_KEYS.includes(explicitKey)) limitKey = explicitKey;
  else {
    for (const { key, re } of LIMIT_KEY_PATTERNS) {
      if (re.test(explicitKey) || re.test(combinedText)) { limitKey = key; break; }
    }
  }
  const rawCurrent = resultObj?.currentLimit ?? resultObj?.limitValue ?? errorObj?.currentLimit
    ?? (limitKey ? limits[limitKey] : undefined);
  const currentValue = Number.isFinite(Number(rawCurrent)) && Number(rawCurrent) > 0 ? Number(rawCurrent) : null;
  const suggestedValue = limitKey ? suggestRaisedLimit(limitKey, currentValue) : null;
  const message = String(resultObj?.message || errorObj?.message || combinedText || 'workflow_limit_reached').trim().slice(0, 400);
  return {
    code: 'workflow_limit_reached',
    ...(limitKey ? { limitKey } : {}),
    ...(currentValue !== null ? { currentValue } : {}),
    ...(suggestedValue !== null ? { suggestedValue } : {}),
    message,
  };
}

function mapWorkflowStatus({ toolName, phase, resultObj, errorText, limitReached, existingStatus }) {
  if (limitReached) return 'limit_reached';
  const raw = String(resultObj?.status || resultObj?.state || '').trim().toLowerCase();
  if (raw === 'completed' || raw === 'succeeded' || raw === 'done') return 'completed';
  if (raw === 'failed' || raw === 'error' || raw === 'cancelled' || raw === 'canceled') return 'failed';
  if (raw === 'limit_reached' || raw === 'workflow_limit_reached') return 'limit_reached';
  if (raw === 'resuming') return 'resuming';
  if (raw === 'running' || raw === 'in_progress' || raw === 'started' || raw === 'queued' || raw === 'pending') return 'running';
  if (errorText) return 'failed';
  if (phase === 'start' || toolName === 'run_dynamic_workflow') return 'running';
  return existingStatus || 'running';
}

export function parseWorkflowToolEvent({
  toolName, phase = 'finish', args = null, result = null, error = null,
  sessionId = '', projectId = '', hostId = '', existingRun = null,
} = {}) {
  const canonicalTool = normalizeToolName(toolName);
  if (!canonicalTool) return null;
  const argsObj = unwrapStructuredPayload(args);
  const resultObj = unwrapStructuredPayload(result);
  const errorObj = unwrapStructuredPayload(error);
  const resultText = extractText(result);
  const errorText = extractText(error);
  const combinedText = [errorText, resultText].filter(Boolean).join('\n');

  const op = String(argsObj.operation || '').trim().toLowerCase();
  if (canonicalTool === 'dynamic_workflows_manage' && op && !['author', 'inspect-run', 'inspect', 'runs'].includes(op)) {
    return null;
  }

  let runId = String(
    resultObj.runId || resultObj.run_id || resultObj.id
    || argsObj.resumeFromRunId || argsObj.runId || existingRun?.runId || '',
  ).trim();
  if (!runId && combinedText) {
    const match = combinedText.match(/\brunId["'\s:=]+([a-zA-Z0-9_-]{4,128})/i);
    if (match) runId = match[1];
  }
  const workflowName = String(
    resultObj.workflowName || resultObj.name || argsObj.name || argsObj.meta?.name || existingRun?.workflowName || '',
  ).trim();
  const phases = normalizePhases(resultObj.phases || resultObj.meta?.phases || argsObj.meta?.phases, existingRun?.phases || []);
  const currentPhase = String(resultObj.currentPhase || resultObj.phase || resultObj.activePhase || existingRun?.currentPhase || '').trim();
  const limits = {
    ...normalizeWorkflowLimits(existingRun?.limits),
    ...normalizeWorkflowLimits(argsObj.limits || argsObj.meta?.limits),
    ...normalizeWorkflowLimits(resultObj.limits || resultObj.effectiveLimits),
  };
  const limitReached = detectLimitReached(resultObj, errorObj, combinedText, limits);
  const status = mapWorkflowStatus({
    toolName: canonicalTool, phase, resultObj,
    errorText: error ? (errorText || 'Workflow tool execution failed') : '',
    limitReached, existingStatus: existingRun?.status,
  });
  if (!runId && !workflowName && phases.length === 0 && !limitReached) return null;

  const finalError = limitReached
    ? limitReached.message
    : (status === 'failed' ? String(errorText || resultObj.error || resultObj.message || 'Workflow failed').slice(0, 400) : '');
  return {
    runId, workflowName, status, phases, currentPhase, limits, limitReached,
    sessionId: String(sessionId || existingRun?.sessionId || '').trim(),
    projectId: String(projectId || existingRun?.projectId || '').trim(),
    hostId: String(hostId || existingRun?.hostId || '').trim(),
    ...(finalError ? { error: finalError } : {}),
    updatedAt: new Date().toISOString(),
  };
}

export function buildWorkflowResumePrompt({ runId, limits } = {}) {
  const cleanRunId = String(runId || '').trim();
  if (!cleanRunId) throw new Error('runId is required to build a workflow resume prompt.');
  const normalizedLimits = normalizeWorkflowLimits(limits);
  const payload = Object.keys(normalizedLimits).length > 0
    ? { resumeFromRunId: cleanRunId, limits: normalizedLimits }
    : { resumeFromRunId: cleanRunId };
  return `Resume the paused Copilot dynamic workflow from its persisted durable journal by calling \`run_dynamic_workflow\` with exact arguments: ${JSON.stringify(payload)}. Do not start a new run or alter other limits.`;
}

export function createWorkflowRunTracker({ activeRuns, sessionId = '', projectId = '', hostId = '', onWorkflowUpdate } = {}) {
  const store = activeRuns instanceof Map ? activeRuns : new Map();
  const callToKey = new Map();
  const sid = String(sessionId || '').trim();
  const getSessionMap = () => {
    let map = store.get(sid);
    if (!map) { map = new Map(); store.set(sid, map); }
    return map;
  };
  return {
    observe({ toolName, phase, args, result, error, callId } = {}) {
      const sessMap = getSessionMap();
      const prevKey = callId ? callToKey.get(callId) : '';
      const existingRun = (prevKey && sessMap.get(prevKey))
        || (args?.resumeFromRunId ? sessMap.get(String(args.resumeFromRunId)) : null)
        || (args?.runId ? sessMap.get(String(args.runId)) : null)
        || (sessMap.size === 1 ? sessMap.values().next().value : null);
      const projection = parseWorkflowToolEvent({
        toolName, phase, args, result, error, sessionId: sid, projectId, hostId, existingRun,
      });
      if (!projection) return null;
      const key = projection.runId || projection.workflowName || (callId ? `call:${callId}` : 'active');
      if (prevKey && prevKey !== key) sessMap.delete(prevKey);
      sessMap.set(key, projection);
      if (callId) callToKey.set(callId, key);
      if (typeof onWorkflowUpdate === 'function') Promise.resolve(onWorkflowUpdate(projection)).catch(() => {});
      return projection;
    },
  };
}

export async function executeWorkflowResume(
  { sessionId = '', projectId = '', runId, limits, hostId = '', workspaceDir = '', member, signal, onWorkflowUpdate } = {},
  { activeWorkflowRuns, runTurn, defaultWorkspaceDir = '' } = {},
) {
  const cleanRunId = String(runId || '').trim();
  const prompt = buildWorkflowResumePrompt({ runId: cleanRunId, limits });
  const targetSid = String(sessionId || `wf_${cleanRunId}`).trim();
  const prev = activeWorkflowRuns?.get(targetSid)?.get(cleanRunId) || null;
  const mergedLimits = { ...(prev?.limits || {}), ...normalizeWorkflowLimits(limits) };
  const resumingProjection = {
    ...(prev || {}),
    runId: cleanRunId, workflowName: prev?.workflowName || '', status: 'resuming',
    phases: prev?.phases || [], currentPhase: prev?.currentPhase || '', limits: mergedLimits,
    limitReached: null, sessionId: targetSid,
    projectId: String(projectId || prev?.projectId || '').trim(),
    hostId: String(hostId || prev?.hostId || '').trim(),
    updatedAt: new Date().toISOString(),
  };
  if (activeWorkflowRuns instanceof Map) {
    let sessMap = activeWorkflowRuns.get(targetSid);
    if (!sessMap) { sessMap = new Map(); activeWorkflowRuns.set(targetSid, sessMap); }
    sessMap.set(cleanRunId, resumingProjection);
  }
  if (typeof onWorkflowUpdate === 'function') await onWorkflowUpdate(resumingProjection);
  return runTurn({
    sessionId: targetSid, hubSessionId: targetSid, projectId: resumingProjection.projectId,
    hostId: resumingProjection.hostId, turnId: `wf_resume_${cleanRunId}_${Date.now()}`,
    prompt, member: member || { role: 'owner' }, workspaceDir: workspaceDir || defaultWorkspaceDir,
    signal: signal || new AbortController().signal, onDelta: () => {}, onTool: () => {}, onWorkflowUpdate,
  });
}

export const workflowBridgeMethods = {
  async reportWorkflowUpdate(projection) {
    if (!projection || typeof projection !== 'object') return;
    const normalized = {
      ...projection,
      hostId: projection.hostId || this.hostId,
      updatedAt: projection.updatedAt || new Date().toISOString(),
    };
    if (normalized.sessionId) {
      this.publishToSession(normalized.sessionId, 'workflow.run.update', normalized.runId || '', normalized);
    }
    if (normalized.projectId && normalized.runId && !this.relayOnly && this.hubUrl) {
      const url = `${this.hubUrl}/api/projects/${encodeURIComponent(normalized.projectId)}/workflows/${encodeURIComponent(normalized.runId)}`;
      try {
        const res = await this._fetchWithTimeout(url, {
          method: 'POST', headers: this._authHeaders(), body: JSON.stringify(normalized),
        }, this.httpTimeoutMs);
        if (!res.ok) this.logger.warn('[web-agent-hub] workflow projection sync rejected:', res.status, normalized.runId);
      } catch (err) {
        this.logger.warn('[web-agent-hub] workflow projection sync failed:', err?.message || err);
      }
    }
  },

  async _handleWorkflowResume(env) {
    const payload = env?.payload && typeof env.payload === 'object' ? env.payload : {};
    const runId = String(payload.runId || '').trim();
    const projectId = String(payload.projectId || '').trim();
    const sessionId = String(payload.sessionId || env?.sessionId || '').trim();
    const limits = normalizeWorkflowLimits(payload.limits);
    if (!runId) { this.logger.warn('[web-agent-hub] ignoring workflow.resume without runId'); return; }
    const emitFailed = (error, code = '') => this.reportWorkflowUpdate({
      runId, projectId, sessionId, hostId: this.hostId, status: 'failed', error,
      ...(code ? { errorCode: code } : {}), limits, updatedAt: new Date().toISOString(),
    });
    if (!this.runner || typeof this.runner.resumeWorkflow !== 'function') {
      const msg = 'Host runner does not support workflow.resume (WORKFLOW_UNSUPPORTED_RUNTIME).';
      this.logger.warn('[web-agent-hub]', msg, { runId, adapterType: this.adapterType });
      await emitFailed(msg, WORKFLOW_UNSUPPORTED_RUNTIME);
      return;
    }
    try {
      await this.runner.resumeWorkflow({
        sessionId, projectId, runId, limits, hostId: this.hostId,
        workspaceDir: this.workspacesBaseRoot || '',
        onWorkflowUpdate: (p) => this.reportWorkflowUpdate(p),
      });
    } catch (err) {
      const msg = err?.message ? String(err.message) : String(err || 'Workflow resume failed');
      const code = err?.code === WORKFLOW_UNSUPPORTED_RUNTIME ? WORKFLOW_UNSUPPORTED_RUNTIME : '';
      this.logger.warn('[web-agent-hub] workflow.resume failed:', code || 'ERROR', msg);
      await emitFailed(msg, code);
    }
  },
};

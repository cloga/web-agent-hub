'use strict';

const { randomUUID, createHash } = require('node:crypto');
const { loadMembers, canMemberAccessAgentNode } = require('./auth');
const { compareHostCapacity } = require('./hostCapacity');
const { ROLES, sanitizeId } = require('./protocol');
const { scanSuperMasterProactive, loadProactiveScope, DAY_MS } = require('./superMasterProactive');
const { resolveReadonlyCapability } = require('./superMaster');
const { compactReasoningTelemetryForDreaming } = require('./superMasterReasoning');
const {
  loadTelemetryFlywheel, prepareTelemetryBaseline, persistTelemetryBaseline, compactFlywheelForDreaming,
} = require('./telemetryFlywheel');
const { recordAnomaly } = require('./anomalyInbox');
const { roomSweepSignal, withRoomSweepCleanup } = require('./roomSweepDeadline');
const { eligibleMemory, hasSensitiveMemoryContent, memoryScope, normalizeScope } = require('./hubMemory');
const { dreamingEvidenceInputs, evidenceKey, readDreamingReceipt } = require('./hubMemoryDreamingEvidence');
const { queueDreamingProposals } = require('./hubMemoryProposals');
const { sliceUtf8Bytes } = require('./workOrderHandover');

const LEASE_MS = 5 * 60000;
const MAX_ACTIONS = 3;
const MAX_ATTEMPTS = 2;
const MAX_RECORDS = 8;
const MAX_STATE_BYTES = 28000;
const MAX_PROMPT_BYTES = 1800;
const ACTION_ABANDONED = 'CADENCE_ACTION_ABANDONED';
const actionTaskId = (record) => record.taskId || (record.finding?.defect === 'weekly_dreaming' ? 'weekly_dreaming' : 'daily_proactive');
const actionAttempts = (record) => record.attempts || 1;
const actionLeaseActive = (record, nowMs) => Date.parse(record.leaseUntil) > nowMs;
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 40);
const READONLY_BOUNDARY = 'READONLY L1. No external communications, mail or Teams. '
  + 'Do not modify files, profiles, configuration, skills, credentials or permissions; do not install, authenticate, restart or upgrade. '
  + 'Do not read private conversations. Use only authorized metadata and at most 3 readonly checks within 5 minutes. '
  + 'Return one short evidence-based report; any repair boundary remains unapproved.';
const DEFINITIONS = Object.freeze([
  { taskId: 'daily_proactive', title: 'Daily proactive scan', intervalMs: DAY_MS },
  { taskId: 'weekly_dreaming', title: 'Weekly Dreaming', intervalMs: 7 * DAY_MS },
]);

async function authoritativeSession(store, member, knownSessions) {
  const sessions = knownSessions || await store.listSessionsForMember(member.memberId, false);
  // Settings belong to the member, not the current host route. ACL changes must
  // not silently select a fresh session and reset a disabled automation switch.
  return sessions.filter((s) => s.memberId === member.memberId && s.isSuperMaster
    && !s.hidden && !['super_master_verifier', 'super_master_lead_triage'].includes(s.sessionRole))
    .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || ''))
      || a.sessionId.localeCompare(b.sessionId))[0] || null;
}

function stateOf(session) {
  const previous = session?.superMasterCadence || {};
  const tasks = {};
  for (const def of DEFINITIONS) {
    tasks[def.taskId] = { enabled: true, ...(previous.tasks?.[def.taskId] || {}) };
  }
  const daily = tasks.daily_proactive;
  if (daily.lastFailureCode === ACTION_ABANDONED && daily.lastSuccessAt && daily.lastFailureAt === daily.lastSuccessAt) {
    delete daily.lastFailureAt;
    delete daily.lastFailureCode;
  }
  return { ...previous, version: 2, tasks, actions: { ...(previous.actions || {}) } };
}

function patchFor(state) {
  if (Buffer.byteLength(JSON.stringify(state)) > MAX_STATE_BYTES) {
    throw new Error('Cadence state exceeds its 28000-byte bounded session budget.');
  }
  return { superMasterCadence: state };
}

function publicState(session) {
  const state = stateOf(session);
  return {
    ownerSessionId: session?.sessionId || null, mode: 'active',
    tasks: DEFINITIONS.map((def) => {
      const task = state.tasks[def.taskId];
      return {
        ...def, source: 'server', enabled: task.enabled !== false,
        readonly: def.taskId === 'weekly_dreaming', lastSuccessAt: task.lastSuccessAt || null,
        nextDueAt: task.lastSuccessAt
          ? new Date(Date.parse(task.lastSuccessAt) + def.intervalMs).toISOString() : null,
        lastFailureAt: task.lastFailureAt || null, lastFailureCode: task.lastFailureCode || null,
        ...(task.proposalReceipt ? { proposalReceipt: task.proposalReceipt } : {}),
      };
    }),
  };
}

async function getSuperMasterCadence({ store, member }) {
  return publicState(await authoritativeSession(store, member));
}

async function setSuperMasterCadence({ store, member, settings }) {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)
    || Object.keys(settings).length === 0 || Object.entries(settings).some(([id, enabled]) =>
      !DEFINITIONS.some((d) => d.taskId === id) || typeof enabled !== 'boolean')) {
    const error = new Error('Supply daily_proactive and/or weekly_dreaming boolean switches.');
    error.status = 400;
    throw error;
  }
  const session = await authoritativeSession(store, member);
  if (!session) {
    const error = new Error('A member-owned Super Master session is required.');
    error.status = 409;
    throw error;
  }
  const updated = await store.mutateSession(session.sessionId, (latest) => {
    const state = stateOf(latest);
    for (const [id, enabled] of Object.entries(settings)) {
      state.tasks[id].enabled = enabled;
      if (id === 'weekly_dreaming' && !enabled) {
        delete state.tasks[id].dreamingRun;
        for (const record of Object.values(state.actions)) {
          if (actionTaskId(record) === id) delete record.dreamingEvidence;
        }
      }
    }
    return { patch: patchFor(state) };
  });
  if (!updated.session) throw new Error('Cadence owner disappeared during settings update.');
  return publicState(updated.session);
}

async function claimTask(store, ownerSession, def, nowMs) {
  const token = randomUUID();
  const { session, result } = await store.mutateSession(ownerSession.sessionId, (latest) => {
    const state = stateOf(latest);
    const task = state.tasks[def.taskId];
    if (task.enabled === false || (Date.parse(task.leaseUntil || '') || 0) > nowMs
      || (task.lastSuccessAt && nowMs < Date.parse(task.lastSuccessAt) + def.intervalMs)) {
      return { abort: true, result: null };
    }
    task.claimToken = token;
    task.leaseUntil = new Date(nowMs + LEASE_MS).toISOString();
    for (const [id, record] of Object.entries(state.actions)) {
      if (record.doneAt && Date.parse(record.doneAt) <= nowMs - DAY_MS) delete state.actions[id];
    }
    return { patch: patchFor(state), result: { token, pendingTelemetryBaseline: task.pendingTelemetryBaseline } };
  });
  if (!session) throw new Error('Cadence owner disappeared during task claim.');
  return result;
}

async function completeTask(store, ownerSession, def, token, result, nowMs) {
  const updated = await store.mutateSession(ownerSession.sessionId, (latest) => {
    const state = stateOf(latest);
    const task = state.tasks[def.taskId];
    if (task.claimToken !== token) return { abort: true, result: false };
    if (Object.values(state.actions).some((record) => !record.doneAt && actionTaskId(record) === def.taskId)) {
      throw new Error('Cadence still has unresolved durable actions; task completion is deferred.');
    }
    delete task.claimToken;
    delete task.leaseUntil;
    delete task.pendingTelemetryBaseline;
    task.lastSuccessAt = new Date(nowMs).toISOString();
    task.result = result;
    return { patch: patchFor(state), result: true };
  });
  if (!updated.session) throw new Error('Cadence owner disappeared during task completion.');
  return updated.result;
}

function markFailure(task, code, nowMs) {
  task.lastFailureAt = new Date(nowMs).toISOString();
  task.lastFailureCode = code;
}

function reportTaskFailure(store, ownerSession, def, code) {
  return recordAnomaly(store, {
    category: 'cadence_failure', source: 'super_master_cadence',
    severity: code === ACTION_ABANDONED ? 'warning' : 'error', message: `${code}: ${def.taskId}`,
    memberId: ownerSession.memberId, sessionId: ownerSession.sessionId,
  });
}

function routeReadonly(scope, project = '') {
  const candidates = scope.hosts.filter((host) => host.online
    && ['copilot-cli', 'dsh'].includes(host.adapterType)
    && !host.readonlyFailure
    && ![host, host.capabilities || {}, host.controlPlane || {}].some((signals) =>
      signals.readonly === false || signals.readonlyCapable === false
      || (host.adapterType === 'copilot-cli' && signals.sdkAvailable === false)
      || (host.adapterType === 'dsh' && signals.scopedTools === false))
    && !(host.adapterType === 'copilot-cli'
      && resolveReadonlyCapability(host).sdkAvailable === false)
    && host.capabilities?.github !== false && !['failed', 'unhealthy'].includes(host.health))
    .sort((a, b) => compareHostCapacity(a, b) || a.hostId.localeCompare(b.hostId));
  for (const host of candidates) {
    const workspace = (host.workspaceTree || []).find((ws) => /^[\w.-]+\/[\w.-]+$/.test(ws.git?.repo || '')
      && (!project || ws.git.repo.toLowerCase() === project.toLowerCase()));
    if (workspace) return {
      hostId: host.hostId, projectRepo: { repo: workspace.git.repo.toLowerCase() },
      readiness: resolveReadonlyCapability(host).readonlyCapable === true ? 'confirmed' : 'runtime_preflight',
    };
  }
  throw new Error('No healthy ACL-visible readonly Super Master route with a matching project is available.');
}

function hasReadonlyRoute(scope, project = '') {
  try {
    routeReadonly(scope, project);
    return true;
  } catch {
    return false;
  }
}

function dreamingPrompt({ report, dreamingSessions, proposalInputs, memories }, scope) {
  const { slowTools, failingTools, repeatCategories, deltaVsLastBaseline, ...core } = compactFlywheelForDreaming(report);
  const reasoningTelemetry = compactReasoningTelemetryForDreaming(report.reasoning);
  // The core contains only fixed metric/plane identifiers and scalar aggregates. Admit variable labels by byte size.
  const digest = {
    ...core, slowTools: [], failingTools: [], repeatCategories: [],
    deltaVsLastBaseline: deltaVsLastBaseline && { capturedAt: deltaVsLastBaseline.capturedAt, changes: {} },
  };
  const metadata = {
    purpose: 'Readonly weekly Dreaming: synthesize operational patterns and bounded recommendations.',
    flywheelDigest: digest, ...(reasoningTelemetry ? { reasoningTelemetry } : {}), sessions: [],
  };
  const render = () => `${READONLY_BOUNDARY}\n${JSON.stringify(metadata)}`;
  const fits = () => Buffer.byteLength(render()) <= MAX_PROMPT_BYTES;
  const append = (list, value) => {
    list.push(value);
    if (fits()) return true;
    list.pop();
    return false;
  };
  const lists = [[digest.slowTools, slowTools], [digest.failingTools, failingTools], [digest.repeatCategories, repeatCategories]];
  const changes = deltaVsLastBaseline?.changes || {};
  const deltaKeys = [...new Set([...report.bottlenecks.map((row) => row.metric), 'firstPassRate', ...Object.keys(changes)])]
    .filter((key) => Object.hasOwn(changes, key));
  const evidence = {};
  const inputs = proposalInputs.filter((item) => item.scope === scope).slice(0, 3);
  if (inputs.length) {
    const targets = memories.filter((item) => memoryScope(item) === scope).slice(0, 5)
      .map((item) => ({ id: item.id, title: item.title, kind: item.memoryKind || item.category }));
    const review = {
      instruction: 'Optional final JSON fence {state:"weekly_dreaming",candidates:[{op,targetMemoryId,evidenceRef,reason,draft}]}. <=5 add/update/archive; copy refs/IDs (add:null). reason<=240. Draft except archive: scope,category,title,content,memoryKind?,tags?,expiresAt?. Category=preference/decision/cluster_lesson/routing_rule. No secrets/quotes/live status.',
      scope, evidence: [], targets: [],
    };
    metadata.memoryReview = review;
    const originalPurpose = metadata.purpose;
    metadata.purpose = 'Review weekly patterns.';
    const leadingDeltas = deltaKeys.slice(0, 2);
    for (const key of leadingDeltas) digest.deltaVsLastBaseline.changes[key] = changes[key];
    metadata.sessions = dreamingSessions.slice(0, 1);
    let primary;
    // Reserve both channels together. Compact display labels, never evidence or target IDs.
    for (const [labelBytes, titleBytes] of [[Infinity, Infinity], [Infinity, 24], [48, 24], [24, 24], [12, 12], [8, 12]]) {
      for (const [rows, [first]] of lists) {
        if (first) rows[0] = [sliceUtf8Bytes(first[0], labelBytes, '...'), first[1]];
      }
      review.targets = targets.slice(0, 1).map((target) => ({ ...target, title: sliceUtf8Bytes(target.title, titleBytes, '...') }));
      primary = inputs.find(({ ref }) => append(review.evidence, { ref }));
      if (primary) break;
    }
    if (!primary) {
      delete metadata.memoryReview;
      metadata.purpose = originalPurpose;
      metadata.sessions = [];
      for (const [rows] of lists) rows.length = 0;
      for (const key of leadingDeltas) delete digest.deltaVsLastBaseline.changes[key];
    } else {
      evidence[evidenceKey(primary.ref)] = primary.fingerprint;
      const details = { ref: primary.ref, ...primary.summary };
      review.evidence[0] = details;
      if (!fits()) review.evidence[0] = { ref: primary.ref };
      for (const { ref, summary, fingerprint } of inputs) {
        if (ref !== primary.ref && append(review.evidence, { ref, ...summary })) evidence[evidenceKey(ref)] = fingerprint;
      }
      for (const target of targets.slice(1)) append(review.targets, target);
    }
  }
  for (const [target, rows] of lists) if (!target.length && rows.length) append(target, rows[0]);
  for (const key of deltaKeys) {
    if (Object.hasOwn(digest.deltaVsLastBaseline.changes, key)) continue;
    digest.deltaVsLastBaseline.changes[key] = changes[key];
    if (!fits()) delete digest.deltaVsLastBaseline.changes[key];
  }
  for (const [target, rows] of lists) for (const row of rows.slice(1)) append(target, row);
  for (const session of dreamingSessions.slice(metadata.sessions.length)) append(metadata.sessions, session);
  return { prompt: render(), evidence };
}

function readonlyBody(scope, finding, flywheel = null) {
  const route = routeReadonly(scope, finding.projectRepo);
  const metadata = {
    subjectHostId: finding.targetHostId, defect: finding.defect, projectRepo: finding.projectRepo || '',
    summary: finding.summary,
    ...(finding.investigation ? { evidence: finding.investigation, nextCheck: finding.suggestedAction } : {}),
  };
  const dreaming = Boolean(flywheel);
  const { prompt, evidence } = dreaming ? dreamingPrompt(flywheel, normalizeScope(`repo:${route.projectRepo.repo}`))
    : { prompt: `${READONLY_BOUNDARY}\n${JSON.stringify(metadata)}` };
  if (!dreaming && prompt.length > MAX_PROMPT_BYTES) {
    throw new Error('Readonly cadence prompt exceeds its bounded metadata budget.');
  }
  return { evidence, body: {
    title: dreaming ? 'Weekly readonly Dreaming' : `Readonly diagnosis: ${finding.defect}`,
    prompt, targetHostId: route.hostId, projectRepo: route.projectRepo,
    executionMode: 'readonly', taskType: 'readonly',
    acceptanceCriteria: [
      'Report only evidence supported by authorized metadata or bounded readonly checks.',
      'No writes, profile changes, external communications, authentication, installation or restarts.',
    ],
    automationMeta: {
      kind: dreaming ? 'dreaming' : 'proactive_repair', riskTier: 'L1',
      operation: dreaming ? 'dreaming' : 'diagnosis', dedupeKey: finding.dedupeKey,
      subjectHostId: finding.targetHostId, readiness: route.readiness,
    },
  } };
}

async function reserveAction(store, ownerSession, def, taskToken, finding, body, nowMs, pendingKey, telemetryBaseline) {
  const key = pendingKey ?? hash(def.taskId === 'weekly_dreaming'
    ? ['dreaming', ownerSession.sessionId] : [finding.targetHostId, finding.defect]);
  const token = randomUUID();
  const result = await store.mutateSession(ownerSession.sessionId, (latest) => {
    const state = stateOf(latest);
    if (state.tasks[def.taskId].claimToken !== taskToken || state.tasks[def.taskId].enabled === false) {
      return { abort: true, result: null };
    }
    const old = state.actions[key];
    if (old?.doneAt || (old && actionLeaseActive(old, nowMs)) || (pendingKey && !old)) return { abort: true, result: null };
    if (!old && Object.keys(state.actions).length >= MAX_RECORDS) {
      return { abort: true, result: { capacityDeferred: true } };
    }
    const prepared = !old && typeof body === 'function' ? body() : null;
    const record = old || {
      dispatchKey: `sm_auto_${hash([ownerSession.sessionId, key, token])}`,
      taskId: def.taskId, finding, body: prepared?.body || null,
      startedAt: new Date(nowMs).toISOString(),
      ...(prepared?.evidence && Object.keys(prepared.evidence).length ? { dreamingEvidence: prepared.evidence } : {}),
      ...(telemetryBaseline ? { telemetryBaseline } : {}),
    };
    record.token = token;
    record.leaseUntil = new Date(nowMs + LEASE_MS).toISOString();
    record.attempts = old ? actionAttempts(old) + 1 : 1;
    if (record.body) record.body.dispatchKey = record.dispatchKey;
    state.actions[key] = record;
    return { patch: patchFor(state), result: { key, record } };
  });
  if (!result.session) throw new Error('Cadence owner disappeared while reserving an action.');
  return result.result;
}

function settleAction(state, key, record, nowMs, abandoned) {
  state.actions[key] = {
    dispatchKey: record.dispatchKey, dedupeKey: record.finding?.dedupeKey,
    doneAt: new Date(nowMs).toISOString(), ...(abandoned ? { abandoned: true } : {}),
  };
}

async function finishAction(store, ownerSession, def, taskToken, reservation, nowMs, { abandoned = false, baseline, execution } = {}) {
  const { session, result } = await store.mutateSession(ownerSession.sessionId, (latest) => {
    const state = stateOf(latest);
    const record = state.actions[reservation.key];
    const task = state.tasks[def.taskId];
    if (!record || record.doneAt || task.claimToken !== taskToken || record.token !== reservation.record.token
      || record.dispatchKey !== reservation.record.dispatchKey) return { abort: true, result: false };
    settleAction(state, reservation.key, record, nowMs, abandoned);
    if (abandoned && def.taskId !== 'daily_proactive') markFailure(task, ACTION_ABANDONED, nowMs);
    if (baseline) task.pendingTelemetryBaseline = baseline;
    if (!abandoned && task.enabled !== false && record.dreamingEvidence) {
      if (execution) {
        task.dreamingRun = {
          runId: record.dispatchKey, ...execution, hostId: record.body.targetHostId, startedAt: record.startedAt,
          scope: normalizeScope(`repo:${record.body.projectRepo.repo}`), evidence: record.dreamingEvidence,
        };
      } else task.proposalReceipt = { status: 'unavailable' };
    }
    return { patch: patchFor(state), result: true };
  });
  if (!session || !result) throw new Error('Cadence action completion lost its persistent CAS fence.');
}

const repairTarget = (scope, finding) => scope.orders.find(({ order, session }) => session.sessionId === finding?.roomId
  && order.workOrderId === finding.workOrderId);
const hasPinnedRoute = (scope, body) => Boolean(body.projectRepo?.repo) && hasReadonlyRoute(
  { hosts: scope.hosts.filter((host) => host.hostId === body.targetHostId) }, body.projectRepo?.repo,
);

async function runReservedAction({ store, ownerSession, member, scope, planned, dispatch, repair }) {
  if (planned.body) {
    if (typeof dispatch !== 'function') throw new Error('A gated dispatch callback is required for readonly cadence orders.');
    if (!hasPinnedRoute(scope, planned.body)) {
      throw new Error('The durable readonly dispatch route is no longer healthy or authorized.');
    }
    const response = await dispatch({ store, ownerSession, member, body: planned.body });
    if (!(response?.status >= 200 && response.status < 300) || !response.jsonBody?.workOrder?.workOrderId) {
      const code = String(response?.jsonBody?.code || 'INVALID_DISPATCH_RESPONSE').slice(0, 80);
      const detail = String(response?.jsonBody?.error || 'No durable work order returned.').replace(/[\r\n]/g, ' ').slice(0, 400);
      const error = new Error(`Automatic readonly dispatch rejected (${Number(response?.status) || 'invalid response'}): ${code}: ${detail}`);
      error.code = code;
      error.status = response?.status;
      throw error;
    }
    const { workOrderId, nodes } = response.jsonBody.workOrder;
    const { execSessionId, turnId } = nodes?.[planned.body.targetHostId] || {};
    return execSessionId && turnId ? { workOrderId, execSessionId, turnId } : null;
  } else {
    if (typeof repair !== 'function') throw new Error('An idempotent backend repair callback is required for safe recovery.');
    const current = repairTarget(scope, planned.finding);
    if (!current) throw new Error('The durable repair reference is no longer in the authorized work-order scope.');
    const response = await repair({
      finding: { ...planned.finding, dispatchKey: planned.dispatchKey },
      ownerSession: current.session, member,
    });
    const repaired = response?.jsonBody?.workOrder;
    if (!(response?.status >= 200 && response.status < 300) || !repaired?.workOrderId
      || (planned.finding.defect === 'orphan_timeout'
        && repaired.workOrderId === planned.finding.workOrderId
        && (!repaired.roomId || repaired.roomId === planned.finding.roomId))) {
      throw new Error('Backend repair was blocked or did not confirm a durable repair/replacement.');
    }
  }
}

async function executeAction({ store, ownerSession, member, def, token, finding, scope, nowMs, dispatch, repair,
  flywheel = null, pendingKey }) {
  roomSweepSignal()?.throwIfAborted();
  const isRepair = finding.autoFixable && ['timeout_recovery', 'verification_reconcile', 'triage_handback_wake'].includes(finding.repairOperation);
  const body = isRepair ? null : () => readonlyBody(scope, finding, flywheel);
  const baseline = flywheel && prepareTelemetryBaseline(flywheel, 'weekly_dreaming');
  const reservation = await reserveAction(store, ownerSession, def, token, finding, body, nowMs, pendingKey, baseline);
  if (!reservation) return null;
  if (reservation.capacityDeferred) return 'capacityDeferred';
  const planned = reservation.record;
  let execution;
  try {
    execution = await runReservedAction({ store, ownerSession, member, scope, planned, dispatch, repair });
  } catch (error) {
    roomSweepSignal()?.throwIfAborted();
    if (actionAttempts(planned) < MAX_ATTEMPTS) throw error;
    await finishAction(store, ownerSession, def, token, reservation, nowMs, { abandoned: true });
    await reportTaskFailure(store, ownerSession, def, ACTION_ABANDONED);
    return 'abandoned';
  }
  const confirmedBaseline = planned.telemetryBaseline || baseline;
  // Save the confirmed dispatch and pending capture together; a storage retry must not redispatch.
  await finishAction(store, ownerSession, def, token, reservation, nowMs, { baseline: confirmedBaseline, execution });
  if (confirmedBaseline) await persistTelemetryBaseline(store, flywheel.baselineScope, confirmedBaseline);
  return planned.body ? 'dispatched' : 'repaired';
}

async function collectPendingActions({ store, ownerSession, def, token, nowMs, scope, flywheel }) {
  const { session, result } = await store.mutateSession(ownerSession.sessionId, (latest) => {
    const state = stateOf(latest);
    const task = state.tasks[def.taskId];
    if (task.claimToken !== token) return { abort: true };
    const pending = [];
    let abandoned = 0;
    for (const [key, record] of Object.entries(state.actions)) {
      if (record.doneAt || actionTaskId(record) !== def.taskId || actionLeaseActive(record, nowMs)) continue;
      const inScope = record.finding && (record.body ? hasPinnedRoute(scope, record.body) : repairTarget(scope, record.finding));
      const visibility = record.telemetryBaseline?.visibility || record.telemetryFence;
      const telemetryInScope = !visibility || visibility === flywheel?.baselineScope.visibilityAt(record.startedAt);
      if (!inScope || !telemetryInScope || actionAttempts(record) >= MAX_ATTEMPTS) {
        settleAction(state, key, record, nowMs, true);
        abandoned++;
      } else {
        pending.push({ finding: record.finding, pendingKey: key });
      }
    }
    if (abandoned && def.taskId !== 'daily_proactive') markFailure(task, ACTION_ABANDONED, nowMs);
    const result = { pending, abandoned };
    return abandoned ? { patch: patchFor(state), result } : { abort: true, result };
  });
  if (!session || !result) throw new Error('Cadence action reconciliation lost its persistent CAS fence.');
  if (result.abandoned) await reportTaskFailure(store, ownerSession, def, ACTION_ABANDONED);
  return result;
}

async function runClaimedTask({
  store, ownerSession, member, def, token, nowMs, dispatch, repair, scope, scan, outcome, pendingTelemetryBaseline,
}) {
  const daily = def.taskId === 'daily_proactive';
  const flywheel = daily ? null : await loadTelemetryFlywheel({ store, member, nowMs });
  if (flywheel) {
    flywheel.proposalInputs = dreamingEvidenceInputs(scope.orders, member, nowMs);
    flywheel.memories = flywheel.proposalInputs.length
      ? eligibleMemory(await store.listSuperMasterMemory(member.memberId), nowMs)
        .filter((item) => !item.pinned && ![item.id, item.title].some(hasSensitiveMemoryContent)) : [];
  }
  const { pending, abandoned } = pendingTelemetryBaseline ? { pending: [], abandoned: 0 }
    : await collectPendingActions({ store, ownerSession, def, token, nowMs, scope, flywheel });
  const deferredUnroutable = [];
  const fresh = daily ? scan.findings.filter((f) => {
    if (f.recentlyDispatched || !(f.autoFixable || f.investigation)) return false;
    if (!f.autoFixable && !hasReadonlyRoute(scope, f.projectRepo)) {
      deferredUnroutable.push({ targetHostId: f.targetHostId, defect: f.defect, projectRepo: f.projectRepo || '' });
      return false;
    }
    return true;
  }).sort((a, b) => Number(b.autoFixable) - Number(a.autoFixable)
    || Number(Boolean(b.investigation)) - Number(Boolean(a.investigation)) || a.dedupeKey.localeCompare(b.dedupeKey))
    : [{ targetHostId: ownerSession.hostId, defect: 'weekly_dreaming', dedupeKey: `dreaming_${hash(member.memberId)}` }];
  const candidates = pendingTelemetryBaseline ? [] : [...pending, ...fresh.map((finding) => ({ finding }))];
  let actions = 0;
  if (pendingTelemetryBaseline) {
    await persistTelemetryBaseline(store, flywheel.baselineScope, pendingTelemetryBaseline);
    actions++;
  }
  let abandonedActions = abandoned;
  let attempts = 0;
  let capacityDeferred = 0;
  for (const { finding, pendingKey } of candidates) {
    if (attempts >= (daily ? MAX_ACTIONS : 1)) break;
    const action = await executeAction({
      store, ownerSession, member, def, token, finding, scope, nowMs, dispatch, repair, flywheel, pendingKey,
    });
    if (action === 'capacityDeferred') { capacityDeferred++; continue; }
    if (action) attempts++;
    if (action === 'abandoned') abandonedActions++;
    if (action === 'dispatched' || action === 'repaired') { outcome[action]++; actions++; }
  }
  if (!daily && !actions) throw new Error('Weekly Dreaming did not dispatch a durable readonly work order.');
  roomSweepSignal()?.throwIfAborted();
  const result = {
    generatedAt: scan.generatedAt, findings: scan.findings.slice(0, 8),
    totalFindings: scan.findings.length, truncated: scan.findings.length > 8, actions,
    ...(abandonedActions ? { abandonedActions } : {}),
    ...(capacityDeferred ? { capacityDeferred } : {}),
    ...(deferredUnroutable.length ? { deferredUnroutable: deferredUnroutable.slice(0, 8) } : {}),
  };
  if (await completeTask(store, ownerSession, def, token, result, nowMs)) outcome.completed++;
}

async function reconcileDreamingRun(store, member, ownerSession, nowMs) {
  const taskOf = (session) => stateOf(session).tasks.weekly_dreaming;
  const snapshot = taskOf(ownerSession);
  const run = snapshot.dreamingRun;
  if (member.role !== ROLES.OWNER || snapshot.enabled === false || !run || (run.nextPollMs || 0) > nowMs) return;
  roomSweepSignal()?.throwIfAborted();
  const { result: claimed } = await store.mutateSession(ownerSession.sessionId, (latest) => {
    const state = stateOf(latest);
    const task = state.tasks.weekly_dreaming;
    const current = task.dreamingRun;
    if (task.enabled === false || current?.runId !== run.runId || (current.nextPollMs || 0) > nowMs) return { abort: true };
    // Back off for queued/slow turns without adding another watcher or scanning any history.
    current.nextPollMs = Math.min(Date.parse(current.startedAt) + DAY_MS,
      nowMs + 60000 * (2 ** (current.polls || 0)));
    current.polls = (current.polls || 0) + 1;
    return { patch: patchFor(state), result: true };
  }, { preserveUpdatedAt: true });
  if (!claimed) return;
  const receipt = nowMs >= Date.parse(run.startedAt) + DAY_MS
    ? { status: 'expired' } : await readDreamingReceipt(store, member, ownerSession.sessionId, run);
  if (receipt.status === 'running') return;
  const isCurrent = async () => {
    const latest = await store.getSession(ownerSession.sessionId);
    roomSweepSignal()?.throwIfAborted();
    const current = taskOf(latest);
    return latest?.memberId === member.memberId && !latest.hidden && !latest.archivedAt
      && current.enabled !== false && current.dreamingRun?.runId === run.runId;
  };
  const proposalReceipt = receipt.status === 'completed'
    ? await queueDreamingProposals(store, member, run, receipt.content, nowMs, isCurrent) : { status: receipt.status };
  await store.mutateSession(ownerSession.sessionId, (latest) => {
    const state = stateOf(latest);
    const current = state.tasks.weekly_dreaming;
    if (current.dreamingRun?.runId !== run.runId) return { abort: true };
    current.proposalReceipt = proposalReceipt;
    delete current.dreamingRun;
    return { patch: patchFor(state) };
  }, { preserveUpdatedAt: true });
}

async function runSuperMasterCadence({
  store, nowMs = Date.now(), dispatch, repair, members = loadMembers(), triggerHostId,
}) {
  if (!Number.isFinite(nowMs)) throw new Error('nowMs must be finite.');
  if (triggerHostId !== undefined && (!triggerHostId || sanitizeId(triggerHostId) !== triggerHostId)) {
    throw new Error('triggerHostId must be a nonempty sanitized authenticated host ID.');
  }
  const triggerNode = triggerHostId && typeof store.listAgentNodes === 'function'
    ? (await store.listAgentNodes()).find((n) => n.agentId === triggerHostId) : null;
  const outcome = { completed: 0, dispatched: 0, repaired: 0, mode: 'active' };
  for (const member of members) {
    const sessions = await store.listSessionsForMember(member.memberId, false);
    if (triggerHostId && (!canMemberAccessAgentNode(member, triggerHostId, triggerNode)
      || !sessions.some((s) => s.memberId === member.memberId && s.isSuperMaster
        && !s.hidden && !['super_master_verifier', 'super_master_lead_triage'].includes(s.sessionRole) && s.hostId === triggerHostId))) continue;
    const ownerSession = await authoritativeSession(store, member, sessions);
    if (!ownerSession) continue;
    await reconcileDreamingRun(store, member, ownerSession, nowMs);
    let scope;
    let scan;
    for (const def of DEFINITIONS) {
      roomSweepSignal()?.throwIfAborted();
      const claim = await claimTask(store, ownerSession, def, nowMs);
      if (!claim) continue;
      const { token, pendingTelemetryBaseline } = claim;
      try {
        scope ||= await loadProactiveScope(store, member, nowMs, sessions);
        scan ||= await scanSuperMasterProactive({ store, member, nowMs, scope });
        await runClaimedTask({
          store, ownerSession, member, def, token, nowMs, dispatch, repair, scope, scan, outcome, pendingTelemetryBaseline,
        });
      } catch (error) {
        await withRoomSweepCleanup(() => Promise.all([
          reportTaskFailure(store, ownerSession, def, 'CADENCE_FAILED'),
          store.mutateSession(ownerSession.sessionId, (latest) => {
            const state = stateOf(latest);
            const task = state.tasks[def.taskId];
            if (task.claimToken !== token) return { abort: true };
            markFailure(task, 'CADENCE_FAILED', nowMs);
            return { patch: patchFor(state) };
          }),
        ]), 250).catch(() => console.warn('[super-master] Could not persist cadence failure state.'));
        throw error;
      }
    }
  }
  return outcome;
}

module.exports = { runSuperMasterCadence, getSuperMasterCadence, setSuperMasterCadence };

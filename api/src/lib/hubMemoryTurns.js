'use strict';

const { canMemberAccessAgentNode, findMemberById } = require('./auth');
const { ROLES } = require('./protocol');
const { isInteractiveSuperMasterSession, runnerEpoch } = require('./superMaster');
const { isProjectCoordinator, matchesCoordinator } = require('./projects');
const {
  MEMORY_HANDLE, chiefScope, eligibleMemory, formatMemoryDetail, memoryScope, projectMemory, projectRepoScopes,
} = require('./hubMemory');

function hostAllowed(member, hostId, node) {
  return node?.enabled !== false && node?.disabled !== true && canMemberAccessAgentNode(member, hostId, node);
}

async function turnAccess(store, session, hostId, hasHostEntries = true) {
  if (!session || session.hostId !== hostId || session.hidden || session.archivedAt) return null;
  const member = findMemberById(session.memberId);
  if (!member || !hostAllowed(member, hostId, await store.getAgentNode(hostId))) return null;
  if (isProjectCoordinator(session)) {
    if (member.role !== ROLES.OWNER) return null;
    const project = await store.getProject(member.memberId, session.projectId);
    if (!project || project.archived || !matchesCoordinator(project, session)) return null;
    const scopes = projectRepoScopes(project);
    return (scope) => scope === 'global' || scopes.has(scope);
  }
  if (!isInteractiveSuperMasterSession(session)) return null;
  const nodes = hasHostEntries ? new Map((await store.listAgentNodes()).map((node) => [node.agentId, node])) : new Map();
  return (scope) => {
    if (!chiefScope(scope)) return false;
    if (scope === 'global') return true;
    const id = scope.slice(5);
    return hostAllowed(member, id, nodes.get(id));
  };
}

function sameRunner(session, record, hostId) {
  return record?.hostId === hostId && record.memberId === session.memberId && record.epoch === runnerEpoch(session);
}

function currentTurn(session, hostId, turnId) {
  if (!session || session.hostId !== hostId || session.hidden || session.archivedAt || session.rolloverTargetId) return false;
  const active = session.queueActiveTurns?.[turnId];
  return active?.hostId === hostId && !active.cancelRequestedAt
    && !session.superMasterCompletedTurns?.[turnId] && !session.superMasterActiveTurns?.[turnId]?.completedAt;
}

async function prepareMemoryTurn(store, hostId, envelope) {
  const { payload, sessionId, turnId } = envelope;
  if (!payload?.hubMemoryContext || !turnId || !sessionId) return envelope;
  const { hubMemoryContext, ...next } = payload;
  const matchesEpoch = (session) => payload.runnerEpoch === undefined || payload.runnerEpoch === runnerEpoch(session);
  let view;
  try {
    const session = await store.getSession(sessionId);
    if (session?.hostId !== hostId || session.archivedAt || !matchesEpoch(session)) return { ...envelope, payload: next };
    const nowMs = Date.now();
    const entries = await store.listSuperMasterMemory(session.memberId);
    if (!entries.length) return { ...envelope, payload: next };
    const hasHostEntries = entries.some((row) => memoryScope(row).startsWith('host:'));
    const indexed = process.env.HUB_MEMORY_INDEXED_RECALL === '1' && payload.executionMode !== 'no_tools'
      && payload.deliveryMode !== 'steer'
      && (await store.getHost(hostId))?.capabilities?.hubMemoryRecall === true;
    if (!indexed) {
      const accepts = await turnAccess(store, session, hostId, hasHostEntries);
      if (accepts) view = projectMemory(entries, { accepts, nowMs, indexed: false });
    } else {
      ({ result: view } = await store.mutateSession(sessionId, async (latest, records) => {
        if (latest.hostId !== hostId || latest.memberId !== session.memberId || !matchesEpoch(latest)
          || latest.superMasterCompletedTurns?.[turnId]) return { abort: true };
        const accepts = await turnAccess(store, latest, hostId, hasHostEntries);
        if (!accepts) return { abort: true };
        const previous = Object.hasOwn(records, turnId) ? records[turnId] : null;
        const previousBindings = sameRunner(latest, previous, hostId) ? previous.bindings : {};
        const projection = projectMemory(entries, { accepts, nowMs, indexed: !previous?.spent, previousBindings });
        const { bindings } = projection;
        if (!Object.keys(bindings).length) return { abort: true, result: projection };
        const record = { bindings, hostId, memberId: latest.memberId, epoch: runnerEpoch(latest), spent: false, preparedAt: nowMs };
        return { memoryTurns: { ...records, [turnId]: record }, result: projection };
      }, { hubMemory: true, preserveUpdatedAt: true }));
    }
  } catch (error) {
    console.warn('[hub-memory] Memory context unavailable; continuing the turn without it.', error?.name);
  }
  if (view?.block) {
    if (payload.isSuperMaster) next.superMasterSystemPrompt = [next.superMasterSystemPrompt, view.block].filter(Boolean).join('\n\n');
    else next.prompt = [view.block, next.prompt].filter(Boolean).join('\n\n');
    if (Object.keys(view.bindings).length) next.hubMemoryRecall = true;
  }
  return { ...envelope, payload: next };
}

function validBatch(ids) {
  return Array.isArray(ids) && ids.length >= 1 && ids.length <= 2
    && ids.every((id) => typeof id === 'string' && MEMORY_HANDLE.test(id)) && new Set(ids).size === ids.length;
}

async function readMemoryTurn(store, hostId, sessionId, turnId, ids) {
  const nowMs = Date.now();
  if (process.env.HUB_MEMORY_INDEXED_RECALL !== '1') return formatMemoryDetail(ids.map((handle) => ({ handle })));
  const { result: claim } = await store.mutateSession(sessionId, async (session, records) => {
    const record = Object.hasOwn(records, turnId) ? records[turnId] : null;
    if (!currentTurn(session, hostId, turnId) || !sameRunner(session, record, hostId) || record.spent
      || !Object.keys(record.bindings).length) return { abort: true };
    return {
      memoryTurns: { ...records, [turnId]: { ...record, spent: true } },
      result: record,
    };
  }, { hubMemory: true, preserveUpdatedAt: true });
  if (!claim) return formatMemoryDetail(ids.map((handle) => ({ handle })));
  const session = await store.getSession(sessionId);
  const accepts = currentTurn(session, hostId, turnId) && sameRunner(session, claim, hostId)
    && await turnAccess(store, session, hostId,
      ids.some((id) => claim.bindings[id]?.scope.startsWith('host:')));
  return formatMemoryDetail(await Promise.all(ids.map(async (handle) => {
    const binding = Object.hasOwn(claim.bindings, handle) && claim.bindings[handle];
    if (!binding || !accepts || !accepts(binding.scope)) return { handle };
    const entry = await store.getHubMemory(claim.memberId, binding.id);
    return entry?.id === binding.id && memoryScope(entry) === binding.scope && eligibleMemory([entry], nowMs).length
      ? { handle, entry } : { handle };
  })));
}

module.exports = { prepareMemoryTurn, readMemoryTurn, validBatch };

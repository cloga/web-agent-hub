'use strict';

const { createHash } = require('node:crypto');
const { canMemberAccessSession } = require('./auth');
const { sameOrder, canAccessWorkOrderTargets } = require('./workOrderContinuation');
const { deliveryAppends } = require('./workOrders');

const IMMEDIATE = '1970-01-01T00:00:00.000Z';
const SWEEP_CURSOR = '!sweep';
const TICK_INTERVAL_MS = 60_000;
const SWEEP_INTERVAL_MS = 15 * 60_000;
const SWEEP_LIMIT = 8;
const validId = (id) => typeof id === 'string' && /^[\w-]{1,64}$/.test(id);
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const isShape = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).every((key) => keys.includes(key));
const validDate = (value) => typeof value === 'string' && Number.isFinite(Date.parse(value))
  && new Date(value).toISOString() === value;
const available = (order) => !order.stoppedAt && !order.supersededBy
  && !['stopped', 'superseded'].includes(order.verificationStatus);

function deliveryIdentity(order) {
  const appends = deliveryAppends(order.appends);
  const hostIds = Object.keys(order.nodes || {}).sort();
  const nodes = hostIds.map((hostId) => [hostId, order.nodes[hostId]?.execSessionId, order.nodes[hostId]?.turnId]);
  if (!nodes.length || !order.createdAt || nodes.some(([, sessionId, turnId]) => !sessionId || !turnId)
    || appends.some((append) => !append.turnId)) return null;
  const deliveryKey = `${Number(order.batchAttempt || 1)}:${appends.length}`;
  const generation = digest([order.roomId, order.workOrderId, order.createdAt, deliveryKey,
    nodes,
    appends.map(({ appendId, execSessionId, turnId, targetHostId }) => [appendId, execSessionId, turnId, targetHostId]),
  ]);
  return { deliveryKey, generation };
}

function planVerificationReceipt(order, actor, verifiedAt) {
  const verifier = actor.verifierSession;
  if (!verifier || order.status !== 'completed' || !available(order)
    || verifier.memberId !== actor.member?.memberId || verifier.targetWorkOrderId !== order.workOrderId
    || verifier.targetWorkOrderRoomId !== order.roomId || verifier.sessionId !== order.verifierSessionId
    || !order.verificationRunId || verifier.verificationRunId !== order.verificationRunId) return null;
  const identity = deliveryIdentity(order);
  return identity && identity.deliveryKey === order.verificationDeliveryKey
    && identity.generation === order.verificationPlanGeneration ? {
    ...identity, memberId: verifier.memberId, runId: order.verificationRunId, verifiedAt,
  } : null;
}

function newDeliveryPlan(planId, ownerMemberId, body) {
  if (!isShape(body, ['title', 'steps']) || typeof body.title !== 'string'
    || !body.title.trim() || body.title.length > 120 || !Array.isArray(body.steps)
    || body.steps.length < 1 || body.steps.length > 12) return null;
  const remaining = new Map();
  for (const step of body.steps) {
    if (!isShape(step, ['stepId', 'dependsOn', 'nextCheckAt']) || !validId(step.stepId)
      || remaining.has(step.stepId) || !Array.isArray(step.dependsOn)
      || step.dependsOn.length >= body.steps.length || !step.dependsOn.every(validId)
      || new Set(step.dependsOn).size !== step.dependsOn.length || !validDate(step.nextCheckAt)) return null;
    remaining.set(step.stepId, {
      stepId: step.stepId, dependsOn: [...step.dependsOn].sort(), nextCheckAt: step.nextCheckAt,
    });
  }
  const ordered = [];
  while (remaining.size) {
    const ready = [...remaining.values()].find((step) => step.dependsOn.every((id) => ordered.some((done) => done.stepId === id)));
    if (!ready) return null;
    ordered.push(ready);
    remaining.delete(ready.stepId);
  }
  const title = body.title.trim();
  const definitionKey = digest([title, [...ordered].sort((a, b) => a.stepId.localeCompare(b.stepId))]);
  return { planId, ownerMemberId, title, definitionKey, revision: 1, nextSweepAt: IMMEDIATE,
    steps: ordered.map((step) => ({ ...step, phase: step.dependsOn.length ? 'blocked' : 'ready' })) };
}

function parsePlanBinding(body) {
  if (!isShape(body, ['roomId', 'workOrderId', 'deliveryKey', 'expectedRevision'])
    || !validId(body.roomId) || !validId(body.workOrderId) || typeof body.deliveryKey !== 'string'
    || !/^\d{1,10}:\d{1,10}$/.test(body.deliveryKey) || !Number.isSafeInteger(body.expectedRevision)
    || body.expectedRevision < 1) return null;
  return body;
}

const ref = ({ roomId, workOrderId, createdAt }) => ({ roomId, workOrderId, createdAt });
const sameReference = (a, b) => sameOrder(a, b) && a.createdAt === b.createdAt;
const consumptionKey = (plan, step, generation) => digest([plan.ownerMemberId, plan.planId, step.stepId, generation]);

async function loadBindingSource(store, member, input, nodeMap) {
  const lineage = [];
  const seen = new Set();
  let order;
  for (let pointer = input; pointer;) {
    const key = `${pointer.roomId}/${pointer.workOrderId}`;
    if (seen.has(key) || seen.size >= 16) return null;
    seen.add(key);
    const [current, session] = await Promise.all([
      store.getWorkOrder(pointer.roomId, pointer.workOrderId), store.getSession(pointer.roomId),
    ]);
    if (!sameOrder(pointer, current) || !current.createdAt || !session
      || !(session.kind === 'room' || (session.isSuperMaster && session.memberId === member.memberId))
      || ['super_master_verifier', 'super_master_lead_triage'].includes(session.sessionRole)
      || (Object.hasOwn(current, 'createdBy') ? current.createdBy?.memberId : session.memberId) !== member.memberId
      || !canMemberAccessSession(member, session, nodeMap.get(session.hostId), nodeMap)
      || !await canAccessWorkOrderTargets(store, member, current, nodeMap)) return null;
    order ||= current;
    lineage.push(current);
    pointer = current.continuationOf;
  }
  const root = lineage.at(-1);
  if (lineage.some((record) => record.pivotRoot && !sameOrder(record.pivotRoot, root))) return null;
  return { order, lineage, root: ref(root) };
}

async function bindDeliveryPlanStep(store, member, planId, stepId, input) {
  const plan = await store.getDeliveryPlan(member.memberId, planId);
  const step = plan?.steps.find((candidate) => candidate.stepId === stepId);
  if (!step) return { status: 404 };
  const nodeMap = new Map((await store.listAgentNodes()).map((node) => [node.agentId, node]));
  const source = await loadBindingSource(store, member, input, nodeMap);
  if (!source) return { status: 404 };
  const { order, lineage, root } = source;
  const identity = deliveryIdentity(order);
  if (!available(order) || identity?.deliveryKey !== input.deliveryKey
    || (step.binding && (!sameReference(step.binding.root, root)
      || !lineage.some((ancestor) => sameReference(ancestor, step.binding))))) return { status: 409 };
  if (order.deliveryPlanConsumption?.generation === identity.generation
    && order.deliveryPlanConsumption.key !== consumptionKey(plan, step, identity.generation)) return { status: 409 };
  if (step.binding?.generation === identity.generation) return { status: 200, plan };
  if (step.phase === 'accepted' || plan.revision !== input.expectedRevision
    || plan.steps.some((other) => other !== step && sameReference(other.binding?.root, root))) return { status: 409 };
  const next = { ...plan, revision: plan.revision + 1, nextSweepAt: IMMEDIATE, steps: plan.steps.map((candidate) =>
    candidate === step ? { ...step, binding: { ...ref(order), ...identity, root } } : candidate) };
  if (await store.updateDeliveryPlan(member.memberId, plan.revision, next, { root, stepId })) return { status: 200, plan: next };
  const saved = await store.getDeliveryPlan(member.memberId, planId);
  const binding = saved?.steps.find((candidate) => candidate.stepId === stepId)?.binding;
  return binding?.generation === identity.generation && sameReference(binding.root, root)
    ? { status: 200, plan: saved } : { status: 409 };
}

function readAcceptance(member, binding, order) {
  if (!sameReference(binding, order) || !available(order) || order.status !== 'completed'
    || order.verificationStatus !== 'verified') return null;
  const receipt = order.deliveryPlanVerification;
  if (!receipt || receipt.memberId !== member.memberId || receipt.generation !== binding.generation
    || receipt.generation !== deliveryIdentity(order)?.generation || receipt.deliveryKey !== binding.deliveryKey
    || !receipt.runId || receipt.runId !== order.verificationRunId || !validDate(receipt.verifiedAt)
    || order.verifiedAt !== receipt.verifiedAt || order.acceptedDelivery?.verifiedAt !== receipt.verifiedAt
    || order.acceptedDelivery.deliveryKey !== receipt.deliveryKey || !order.acceptedDelivery.evidence) return null;
  return { runId: receipt.runId, verifiedAt: receipt.verifiedAt };
}

async function consumeAcceptance(store, member, plan, step, nodeMap) {
  const { binding } = step;
  const source = await loadBindingSource(store, member, binding, nodeMap);
  if (!sameReference(binding, source?.order) || !sameReference(binding.root, source.root)) return null;
  const key = consumptionKey(plan, step, binding.generation);
  if (source.order.deliveryPlanConsumption?.key === key) return source.order.deliveryPlanConsumption.acceptance;
  if (!readAcceptance(member, binding, source.order)) return null;
  // The work-order CAS linearizes consumption against stop/replace, before the independent plan write.
  const { result } = await store.mutateWorkOrder(binding.roomId, binding.workOrderId, (current) => {
    const existing = current.deliveryPlanConsumption;
    if (sameReference(binding, current) && existing?.generation === binding.generation) {
      return { abort: true, result: existing.key === key ? existing.acceptance : null };
    }
    const acceptance = readAcceptance(member, binding, current);
    return acceptance ? {
      patch: { deliveryPlanConsumption: { key, generation: binding.generation, acceptance } }, result: acceptance,
    } : { abort: true };
  });
  return result || null;
}

async function reconcilePlan(store, member, plan, nodeMap, now) {
  const persisted = new Set(plan.steps.filter((step) => step.phase === 'accepted').map((step) => step.stepId));
  const accepted = new Set(persisted);
  const steps = [];
  for (const step of plan.steps) {
    let updated = step;
    if (step.phase !== 'accepted') {
      const ready = step.dependsOn.every((id) => accepted.has(id));
      const acceptance = step.binding && step.dependsOn.every((id) => persisted.has(id))
        ? await consumeAcceptance(store, member, plan, step, nodeMap) : null;
      updated = { ...step,
        phase: acceptance ? 'accepted' : ready ? 'ready' : 'blocked',
        attentionSince: !acceptance && step.nextCheckAt <= now ? step.nextCheckAt : null,
        ...(acceptance ? { acceptance } : {}),
      };
    }
    if (updated.phase === 'accepted') accepted.add(step.stepId);
    steps.push(updated);
  }
  const nextSweepAt = accepted.size === steps.length ? '' : accepted.size > persisted.size ? now : [
    new Date(Date.parse(now) + SWEEP_INTERVAL_MS).toISOString(),
    ...steps.filter((step) => step.phase !== 'accepted' && step.nextCheckAt > now).map((step) => step.nextCheckAt),
  ].sort()[0];
  return store.updateDeliveryPlan(member.memberId, plan.revision, {
    ...plan, revision: plan.revision + 1, nextSweepAt, steps,
  });
}

async function reconcileDeliveryPlans(store, member, nowMs) {
  const now = new Date(nowMs).toISOString();
  const memberId = member.memberId;
  const cursor = await store.getDeliveryPlan(memberId, SWEEP_CURSOR);
  if (cursor?.nextTickMs > nowMs) return;
  const after = cursor?.after || '';
  let plans = await store.listDueDeliveryPlans(memberId, now, SWEEP_LIMIT, after);
  if (after && !plans.length) plans = await store.listDueDeliveryPlans(memberId, now, SWEEP_LIMIT);
  if (!cursor && !plans.length) return;
  const next = { planId: SWEEP_CURSOR, ownerMemberId: memberId, nextSweepAt: '',
    revision: (cursor?.revision || 0) + 1, after: plans.at(-1)?.planId || '',
    nextTickMs: nowMs + (plans.length ? TICK_INTERVAL_MS : SWEEP_INTERVAL_MS) };
  const claimed = cursor ? await store.updateDeliveryPlan(memberId, cursor.revision, next)
    : await store.createDeliveryPlan(memberId, next);
  if (!claimed) return;
  if (!plans.length) return;
  const nodeMap = new Map((await store.listAgentNodes()).map((node) => [node.agentId, node]));
  for (const plan of plans) {
    try {
      await reconcilePlan(store, member, plan, nodeMap, now);
    } catch (error) {
      console.warn('[delivery-plans] Reconciliation failed; plan remains due.', error.statusCode || error.name);
    }
  }
}

module.exports = {
  validId, newDeliveryPlan, parsePlanBinding, bindDeliveryPlanStep, deliveryIdentity, planVerificationReceipt, reconcileDeliveryPlans,
};

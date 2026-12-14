'use strict';

const { createHash } = require('node:crypto');
const { canMemberAccessSession } = require('./auth');
const { sameOrder, canAccessWorkOrderTargets } = require('./workOrderContinuation');
const { deliveryAppends } = require('./workOrders');

const IMMEDIATE = '1970-01-01T00:00:00.000Z';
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
  if (step.binding?.generation === identity.generation) return { status: 200, plan };
  if (step.phase === 'accepted' || plan.revision !== input.expectedRevision
    || plan.steps.some((other) => other !== step && sameReference(other.binding?.root, root))) return { status: 409 };
  const next = { ...plan, revision: plan.revision + 1, nextSweepAt: IMMEDIATE, steps: plan.steps.map((candidate) =>
    candidate === step ? { ...step, binding: { ...ref(order), ...identity, root } } : candidate) };
  return await store.updateDeliveryPlan(member.memberId, plan.revision, next)
    ? { status: 200, plan: next } : { status: 409 };
}

function readAcceptance(member, binding, source) {
  const order = source?.order;
  if (!sameReference(binding, order) || !sameReference(binding.root, source.root) || !available(order)
    || order.status !== 'completed' || order.verificationStatus !== 'verified') return null;
  const receipt = order.deliveryPlanVerification;
  if (!receipt || receipt.memberId !== member.memberId || receipt.generation !== binding.generation
    || receipt.generation !== deliveryIdentity(order)?.generation || receipt.deliveryKey !== binding.deliveryKey
    || !receipt.runId || receipt.runId !== order.verificationRunId || !validDate(receipt.verifiedAt)
    || order.verifiedAt !== receipt.verifiedAt || order.acceptedDelivery?.verifiedAt !== receipt.verifiedAt
    || order.acceptedDelivery.deliveryKey !== receipt.deliveryKey || !order.acceptedDelivery.evidence) return null;
  return { runId: receipt.runId, verifiedAt: receipt.verifiedAt };
}

async function reconcilePlan(store, member, plan, nodeMap, now) {
  const accepted = new Set();
  const steps = [];
  for (const step of plan.steps) {
    let updated = step;
    if (step.phase !== 'accepted') {
      const ready = step.dependsOn.every((id) => accepted.has(id));
      const acceptance = ready && step.binding
        ? readAcceptance(member, step.binding, await loadBindingSource(store, member, step.binding, nodeMap)) : null;
      updated = { ...step,
        phase: acceptance ? 'accepted' : ready ? 'ready' : 'blocked',
        attentionSince: !acceptance && step.nextCheckAt <= now ? step.nextCheckAt : null,
        ...(acceptance ? { acceptance } : {}),
      };
    }
    if (updated.phase === 'accepted') accepted.add(step.stepId);
    steps.push(updated);
  }
  const nextSweepAt = accepted.size === steps.length ? '' : [
    new Date(Date.parse(now) + SWEEP_INTERVAL_MS).toISOString(),
    ...steps.filter((step) => step.phase !== 'accepted' && step.nextCheckAt > now).map((step) => step.nextCheckAt),
  ].sort()[0];
  return store.updateDeliveryPlan(member.memberId, plan.revision, {
    ...plan, revision: plan.revision + 1, nextSweepAt, steps,
  });
}

async function reconcileDeliveryPlans(store, member, nowMs) {
  const now = new Date(nowMs).toISOString();
  const plans = await store.listDueDeliveryPlans(member.memberId, now, SWEEP_LIMIT);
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

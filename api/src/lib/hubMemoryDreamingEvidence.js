'use strict';

const { createHash } = require('node:crypto');
const { canMemberAccessAgentNode } = require('./auth');
const { hasSensitiveMemoryContent, normalizeScope } = require('./hubMemory');
const { ROLES, sanitizeId } = require('./protocol');
const { getMainReceipt } = require('./workOrderAppendLifecycle');
const { isTerminalExecutionReceipt, matchesExecutionReceipt, WORK_ORDER_BLOCKED_RE } = require('./workOrderDeliveryEvidence');
const { canAccessWorkOrder, isVisibleWorkOrderOwner } = require('./workOrderVisibility');

const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const validId = (value) => typeof value === 'string' && Boolean(value) && sanitizeId(value) === value;
const evidenceKey = (ref) => `${ref.roomId}:${ref.workOrderId}`;

function evidenceInput(order, session, member, nowMs) {
  const repo = order?.configSnapshot?.projectRepo?.repo || order?.projectRepo?.repo;
  const scope = repo && normalizeScope(`repo:${repo}`);
  const verifiedAt = Date.parse(order?.verifiedAt);
  if (!scope || !session || session.memberId !== member.memberId || session.hidden || session.archivedAt
    || (!session.isSuperMaster && session.kind !== 'room') || order.roomId !== session.sessionId
    || !validId(order.roomId) || !validId(order.workOrderId)
    || [order.roomId, order.workOrderId, scope].some(hasSensitiveMemoryContent)
    || ['super_master_verifier', 'super_master_lead_triage'].includes(session.sessionRole)
    || order.internal || order.automationMeta?.kind === 'dreaming'
    || order.status !== 'completed' || order.verificationStatus !== 'verified'
    || order.stoppedAt || order.archivedAt || order.supersededBy || order.revokedAt
    || !Number.isFinite(verifiedAt) || verifiedAt > nowMs) return null;
  const ref = { type: 'work_order', roomId: order.roomId, workOrderId: order.workOrderId };
  const summary = {
    verified: true, merged: order.mergeState?.status === 'merged',
    ...(Number.isSafeInteger(order.reviewMetrics?.reviewRounds) ? { reviewRounds: order.reviewMetrics.reviewRounds } : {}),
  };
  return { ref, scope, summary, fingerprint: hash([scope, order.verifiedAt, order.headSha || '', summary]) };
}

function dreamingEvidenceInputs(orders, member, nowMs) {
  if (member.role !== ROLES.OWNER) return [];
  return orders.map(({ order, session }) => evidenceInput(order, session, member, nowMs)).filter(Boolean);
}

async function verifyDreamingEvidence(store, member, ref, fingerprint, nowMs) {
  if (member.role !== ROLES.OWNER) return null;
  const [session, order, nodes] = await Promise.all([
    store.getSession(ref.roomId), store.getWorkOrder(ref.roomId, ref.workOrderId, { readOnly: true }),
    store.listAgentNodes(),
  ]);
  const source = evidenceInput(order, session, member, nowMs);
  if (!source || evidenceKey(source.ref) !== evidenceKey(ref) || source.fingerprint !== fingerprint) return null;
  const nodeMap = new Map(nodes.map((node) => [node.agentId, node]));
  return isVisibleWorkOrderOwner(member, session, nodeMap) && canAccessWorkOrder(member, order, nodeMap) ? source.scope : null;
}

// This is a point read of the assigned execution's canonical terminal output, not a history search.
async function readDreamingReceipt(store, member, roomId, run) {
  const order = await store.getWorkOrder(roomId, run.workOrderId, { readOnly: true });
  if (!order || order.roomId !== roomId || order.dispatchKey !== run.runId || !order.automationDispatchComplete
    || order.automationMeta?.kind !== 'dreaming' || order.configSnapshot?.executionMode !== 'readonly'
    || normalizeScope(`repo:${order.configSnapshot?.projectRepo?.repo}`) !== run.scope
    || order.targetHostIds?.length !== 1 || order.targetHostIds[0] !== run.hostId
    || order.stoppedAt || order.supersededBy || order.archivedAt || order.revokedAt
    || !canMemberAccessAgentNode(member, run.hostId, await store.getAgentNode(run.hostId))) {
    return { status: 'unavailable' };
  }
  const execution = order.nodes?.[run.hostId];
  if (!execution || execution.execSessionId !== run.execSessionId || execution.turnId !== run.turnId
    || ['failed', 'cancelled', 'stopped', 'timed_out', 'blocked'].includes(execution.status)) return { status: 'unavailable' };
  if (execution.status !== 'completed') return { status: 'running' };
  const receipt = await getMainReceipt(store, execution.execSessionId, execution.turnId);
  if (!receipt || receipt.senderHostId !== run.hostId || receipt.role !== 'assistant'
    || ![undefined, null, 'completed'].includes(receipt.status)
    || receipt.timedOut || receipt.error || receipt.executionError
    || [receipt.deliveryState, receipt.executionState?.phase].some((phase) => phase != null && phase !== 'has_result')
    || !isTerminalExecutionReceipt(receipt) || !matchesExecutionReceipt(receipt, order, execution.execSessionId, execution.turnId)
    || typeof receipt.content !== 'string' || WORK_ORDER_BLOCKED_RE.test(receipt.content)) return { status: 'unavailable' };
  return { status: 'completed', content: receipt.content };
}

module.exports = { dreamingEvidenceInputs, verifyDreamingEvidence, readDreamingReceipt, evidenceKey, validId, hash };

'use strict';

const { authenticateMemberRequest } = require('./auth');
const { sanitizeId } = require('./protocol');
const { getStore } = require('./store');
const {
  DURABLE_EVENT_TYPES,
  ORCHESTRATION_ENGINES,
  buildWorkOrderInstanceId,
  emitDurableWorkflowEvent,
  resolveWorkOrderOrchestration,
  scheduleDurableWorkflowEvent,
} = require('./durableWorkflowBridge');

function extractWorkOrderRepo(workOrder, fallbackRepo = '') {
  const candidates = [
    fallbackRepo,
    workOrder?.configSnapshot?.projectRepo?.repo,
    workOrder?.configSnapshot?.projectRepo,
    workOrder?.queuedDispatchSpec?.projectRepo?.repo,
    workOrder?.queuedDispatchSpec?.projectRepo,
    workOrder?.projectRepo?.repo,
    workOrder?.projectRepo,
  ];
  for (const item of candidates) {
    if (typeof item === 'string' && item.trim()) return item.trim();
  }
  return '';
}

function stampWorkOrderOrchestration(workOrder, {
  repo = '',
  sessionType = '',
  env = process.env,
} = {}) {
  if (!workOrder || typeof workOrder !== 'object') return workOrder;
  const effectiveRepo = extractWorkOrderRepo(workOrder, repo);
  const routing = resolveWorkOrderOrchestration({
    roomId: workOrder.roomId,
    workOrderId: workOrder.workOrderId,
    repo: effectiveRepo,
    sessionType,
    env,
  });
  workOrder.orchestrationEngine = routing.orchestrationEngine;
  if (routing.durableInstanceId) {
    workOrder.durableInstanceId = routing.durableInstanceId;
  }
  if (routing.durableShadowMode) {
    workOrder.durableShadowMode = true;
  } else if (routing.orchestrationEngine === ORCHESTRATION_ENGINES.DURABLE_V1) {
    workOrder.durableShadowMode = false;
  }
  return workOrder;
}

function emitWorkOrderCreatedLifecycle(workOrder, {
  repo = '',
  sessionType = '',
  env = process.env,
  queueSender,
  logger,
} = {}) {
  if (!workOrder?.roomId || !workOrder?.workOrderId) {
    return { scheduled: false, skippedReason: 'not_work_order' };
  }
  const effectiveRepo = extractWorkOrderRepo(workOrder, repo);
  return scheduleDurableWorkflowEvent({
    eventType: DURABLE_EVENT_TYPES.WORK_ORDER_CREATED,
    roomId: workOrder.roomId,
    workOrderId: workOrder.workOrderId,
    repo: effectiveRepo,
    orchestrationEngine: workOrder.orchestrationEngine,
    sessionType,
    payload: {
      generationKey: `${Number(workOrder.batchAttempt || 1)}:0`,
      repo: effectiveRepo,
      orchestrationEngine: workOrder.orchestrationEngine || ORCHESTRATION_ENGINES.LEGACY_SWEEP,
      durableShadowMode: Boolean(workOrder.durableShadowMode),
      status: workOrder.status || '',
      taskType: workOrder.taskType || '',
    },
    env,
    queueSender,
    logger,
  });
}

function emitWorkOrderStoppedLifecycle(workOrder, {
  reason = 'work_order_stopped',
  stoppedAt,
  terminate = false,
  allowWhenOff = false,
  sessionType = '',
  env = process.env,
  queueSender,
  logger,
} = {}) {
  if (!workOrder?.roomId || !workOrder?.workOrderId) {
    return { scheduled: false, skippedReason: 'not_work_order' };
  }
  const effectiveRepo = extractWorkOrderRepo(workOrder);
  const stopIso = String(stoppedAt || workOrder.stoppedAt || new Date().toISOString());
  return scheduleDurableWorkflowEvent({
    eventType: DURABLE_EVENT_TYPES.STOP_OR_SUPERSEDE,
    roomId: workOrder.roomId,
    workOrderId: workOrder.workOrderId,
    repo: effectiveRepo,
    orchestrationEngine: workOrder.orchestrationEngine,
    sessionType,
    allowWhenOff,
    forceEmit: Boolean(terminate || workOrder.durableInstanceId),
    payload: {
      reason,
      stoppedAt: stopIso,
      terminate: Boolean(terminate),
      repo: effectiveRepo,
    },
    env,
    queueSender,
    logger,
  });
}

function emitWorkOrderExecutionReceiptLifecycle(workOrder, {
  turnId = '',
  seq = 0,
  sessionType = '',
  env = process.env,
  queueSender,
  logger,
} = {}) {
  if (!workOrder?.roomId || !workOrder?.workOrderId) {
    return { scheduled: false, skippedReason: 'not_work_order' };
  }
  const effectiveRepo = extractWorkOrderRepo(workOrder);
  return scheduleDurableWorkflowEvent({
    eventType: DURABLE_EVENT_TYPES.EXECUTION_RECEIPT,
    roomId: workOrder.roomId,
    workOrderId: workOrder.workOrderId,
    repo: effectiveRepo,
    orchestrationEngine: workOrder.orchestrationEngine,
    sessionType,
    payload: {
      generationKey: `${Number(workOrder.batchAttempt || 1)}:${Array.isArray(workOrder.appends) ? workOrder.appends.length : 0}`,
      turnId: String(turnId || '').trim(),
      seq: Number.isFinite(Number(seq)) ? Math.trunc(Number(seq)) : 0,
      status: workOrder.status || '',
      repo: effectiveRepo,
    },
    env,
    queueSender,
    logger,
  });
}

async function handleWorkOrderFallbackLegacy(request, contextOrOptions = {}) {
  const opts = contextOrOptions && typeof contextOrOptions === 'object' ? contextOrOptions : {};
  const store = opts.store || getStore();
  const env = opts.env || process.env;
  const nowMs = opts.nowMs ?? Date.now();
  const queueSender = opts.queueSender;
  const logger = opts.logger || (typeof opts.warn === 'function' ? opts : undefined);
  const member = authenticateMemberRequest(request, env);
  if (!member) {
    return { status: 401, jsonBody: { error: 'Authentication required.', code: 'UNAUTHORIZED' } };
  }
  if (member.role !== 'owner') {
    return { status: 403, jsonBody: { error: 'Owner role required for legacy fallback.', code: 'FORBIDDEN' } };
  }

  const roomId = sanitizeId(request.params && request.params.roomId);
  const workOrderId = sanitizeId(request.params && request.params.workOrderId);
  if (!roomId || !workOrderId) {
    return { status: 400, jsonBody: { error: 'Missing roomId or workOrderId.', code: 'BAD_REQUEST' } };
  }

  let body = {};
  try {
    if (typeof request.json === 'function') {
      body = (await request.json()) || {};
    }
  } catch {
    body = {};
  }
  const reason = String(body?.reason || 'operator_fallback').trim().slice(0, 200) || 'operator_fallback';

  const existing = typeof store.getWorkOrder === 'function'
    ? await store.getWorkOrder(roomId, workOrderId)
    : null;
  if (!existing || existing.roomId !== roomId) {
    return { status: 404, jsonBody: { error: 'Work order not found.', code: 'NOT_FOUND' } };
  }

  const nowIso = new Date(nowMs).toISOString();
  const instanceId = existing.durableInstanceId || buildWorkOrderInstanceId(roomId, workOrderId);

  const mutation = await store.mutateWorkOrder(roomId, workOrderId, (latest) => {
    if (latest.orchestrationEngine !== ORCHESTRATION_ENGINES.DURABLE_V1) {
      return {
        abort: true,
        result: {
          alreadyLegacy: true,
          flipped: false,
          previousEngine: latest.orchestrationEngine || ORCHESTRATION_ENGINES.LEGACY_SWEEP,
        },
      };
    }
    return {
      patch: {
        orchestrationEngine: ORCHESTRATION_ENGINES.LEGACY_SWEEP,
        durableShadowMode: false,
        durableFallbackAt: nowIso,
        durableFallbackBy: member.memberId,
        durableFallbackReason: reason,
        updatedAt: nowIso,
      },
      result: {
        alreadyLegacy: false,
        flipped: true,
        previousEngine: ORCHESTRATION_ENGINES.DURABLE_V1,
      },
    };
  });

  const updatedOrder = mutation?.workOrder || existing;
  const flipped = Boolean(mutation?.result?.flipped);
  const alreadyLegacy = Boolean(mutation?.result?.alreadyLegacy);

  // Emit StopOrSupersede with terminate=true (fail-open, allowed even if global mode was flipped to off).
  const terminateSignal = await emitDurableWorkflowEvent({
    eventType: DURABLE_EVENT_TYPES.STOP_OR_SUPERSEDE,
    roomId,
    workOrderId,
    repo: extractWorkOrderRepo(updatedOrder),
    orchestrationEngine: ORCHESTRATION_ENGINES.DURABLE_V1,
    allowWhenOff: true,
    forceEmit: true,
    payload: {
      action: 'fallback_legacy',
      terminate: true,
      reason,
      stoppedAt: nowIso,
      actorMemberId: member.memberId,
    },
    env,
    nowMs,
    queueSender,
    logger,
  });

  return {
    status: 200,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: {
      ok: true,
      roomId,
      workOrderId,
      flipped,
      alreadyLegacy,
      orchestrationEngine: updatedOrder.orchestrationEngine || ORCHESTRATION_ENGINES.LEGACY_SWEEP,
      durableInstanceId: instanceId,
      fallbackAt: updatedOrder.durableFallbackAt || nowIso,
      terminateSignal: {
        emitted: Boolean(terminateSignal?.emitted),
        skippedReason: terminateSignal?.skippedReason || null,
        instanceId: terminateSignal?.instanceId || instanceId,
      },
      workOrder: updatedOrder,
    },
  };
}

module.exports = {
  extractWorkOrderRepo,
  stampWorkOrderOrchestration,
  emitWorkOrderCreatedLifecycle,
  emitWorkOrderStoppedLifecycle,
  emitWorkOrderExecutionReceiptLifecycle,
  handleWorkOrderFallbackLegacy,
};

import {
  DEFAULT_INGRESS_QUEUE,
  DURABLE_EVENT_TYPES,
  verifySignedEnvelope,
} from '../lib/workOrderEnvelope.js';
import { WORK_ORDER_LIFECYCLE_ORCHESTRATOR_NAME } from '../orchestrators/workOrderLifecycle.js';

export const WORK_ORDER_INGRESS_FUNCTION_NAME = 'workOrderIngress';

function parseQueueMessage(queueItem) {
  if (queueItem && typeof queueItem === 'object') {
    return queueItem;
  }
  if (typeof queueItem === 'string') {
    return JSON.parse(queueItem);
  }
  return null;
}

export function createWorkOrderIngressHandler(df, {
  env = process.env,
  nowProvider = () => Date.now(),
} = {}) {
  return async function workOrderIngressHandler(queueItem, context) {
    let envelope;
    try {
      envelope = parseQueueMessage(queueItem);
    } catch (error) {
      if (typeof context?.warn === 'function') {
        context.warn('workOrderIngress: invalid JSON queue payload', { error: error.message });
      }
      return { accepted: false, reason: 'invalid_json' };
    }

    const secret = String(env?.HUB_DURABLE_BRIDGE_SECRET || '').trim();
    const verification = verifySignedEnvelope(envelope, {
      secret,
      nowMs: nowProvider(),
    });
    if (!verification.valid) {
      if (typeof context?.warn === 'function') {
        context.warn('workOrderIngress: rejected invalid envelope', {
          reason: verification.reason,
          instanceId: envelope?.instanceId || null,
          eventType: envelope?.eventType || null,
        });
      }
      return { accepted: false, reason: verification.reason };
    }

    const client = df.getClient(context);
    const { eventType, instanceId, roomId, workOrderId, idempotencyKey, payload } = envelope;

    if (eventType === DURABLE_EVENT_TYPES.WORK_ORDER_CREATED) {
      const existing = typeof client.getStatus === 'function' ? await client.getStatus(instanceId) : null;
      const runtimeStatus = String(existing?.runtimeStatus || '').trim();
      if (runtimeStatus) {
        return {
          accepted: true,
          action: 'already_exists',
          runtimeStatus,
          instanceId,
          idempotencyKey,
        };
      }

      await client.startNew(WORK_ORDER_LIFECYCLE_ORCHESTRATOR_NAME, {
        instanceId,
        input: {
          ...(payload && typeof payload === 'object' ? payload : {}),
          roomId,
          workOrderId,
          orchestrationEngine: payload?.orchestrationEngine || (envelope.shadowMode ? 'legacy_sweep' : 'durable_v1'),
          shadowMode: envelope.shadowMode !== false,
        },
      });
      return {
        accepted: true,
        action: 'started',
        instanceId,
        idempotencyKey,
      };
    }

    if (eventType === DURABLE_EVENT_TYPES.STOP_OR_SUPERSEDE
      && payload?.terminate === true
      && typeof client.terminate === 'function') {
      const existing = typeof client.getStatus === 'function' ? await client.getStatus(instanceId) : null;
      const runtimeStatus = String(existing?.runtimeStatus || '').trim();
      if (!runtimeStatus) {
        return {
          accepted: true,
          action: 'not_found',
          instanceId,
          idempotencyKey,
        };
      }
      if (['Completed', 'Terminated', 'Failed', 'Canceled'].includes(runtimeStatus)) {
        return {
          accepted: true,
          action: 'already_terminal',
          runtimeStatus,
          instanceId,
          idempotencyKey,
        };
      }
      await client.terminate(instanceId, String(payload?.reason || 'operator_fallback'));
      return {
        accepted: true,
        action: 'terminated',
        instanceId,
        idempotencyKey,
      };
    }

    await client.raiseEvent(instanceId, eventType, {
      ...(payload && typeof payload === 'object' ? payload : {}),
      idempotencyKey,
      emittedAt: envelope.emittedAt,
    });
    return {
      accepted: true,
      action: 'raised_event',
      eventType,
      instanceId,
      idempotencyKey,
    };
  };
}

export function registerWorkOrderIngressFunction(df, app, { env = process.env } = {}) {
  const queueName = String(env?.HUB_DURABLE_INGRESS_QUEUE || DEFAULT_INGRESS_QUEUE).trim() || DEFAULT_INGRESS_QUEUE;
  app.storageQueue(WORK_ORDER_INGRESS_FUNCTION_NAME, {
    queueName,
    connection: 'AzureWebJobsStorage',
    extraInputs: [df.input.durableClient()],
    handler: createWorkOrderIngressHandler(df, { env }),
  });
}

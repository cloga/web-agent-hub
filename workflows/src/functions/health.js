const SERVICE_NAME = 'web-agent-hub-workflows';
const DEFAULT_BACKEND = 'dts_consumption';
const DEFAULT_TASK_HUB = 'webagenthub';
const DEFAULT_INGRESS_QUEUE = 'durable-wo-ingress';

export function buildHealthPayload(env = process.env) {
  const durableBackend = String(env.DURABLE_BACKEND || DEFAULT_BACKEND).trim() || DEFAULT_BACKEND;
  const taskHubName = String(env.TASKHUB_NAME || DEFAULT_TASK_HUB).trim() || DEFAULT_TASK_HUB;
  const ingressQueueName = String(env.HUB_DURABLE_INGRESS_QUEUE || DEFAULT_INGRESS_QUEUE).trim() || DEFAULT_INGRESS_QUEUE;
  const dtsConfigured = Boolean(
    String(env.DURABLE_TASK_SCHEDULER_CONNECTION_STRING || '').trim()
    || String(env.DTS_ENDPOINT || '').trim(),
  );

  return {
    ok: true,
    service: SERVICE_NAME,
    runtime: 'node-22',
    durableBackend,
    taskHubName,
    ingressQueueName,
    dtsConfigured,
  };
}

export async function healthHandler(_request, _context) {
  return {
    status: 200,
    jsonBody: buildHealthPayload(process.env),
  };
}

export function registerHealthFunction(app) {
  app.http('health', {
    methods: ['GET'],
    authLevel: 'anonymous',
    route: 'health',
    handler: healthHandler,
  });
}

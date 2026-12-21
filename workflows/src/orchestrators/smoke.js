export const SMOKE_ORCHESTRATOR_NAME = 'smokeOrchestrator';
export const SMOKE_ACTIVITY_NAME = 'smokeEchoActivity';
export const DEFAULT_SMOKE_DELAY_SECONDS = 2;
export const MAX_SMOKE_DELAY_SECONDS = 60;
const MAX_MESSAGE_LENGTH = 256;

export function normalizeSmokeInput(rawInput) {
  const input = rawInput && typeof rawInput === 'object' ? rawInput : {};
  const rawMessage = typeof input.message === 'string' ? input.message.trim() : '';
  const message = (rawMessage || 'ping').slice(0, MAX_MESSAGE_LENGTH);

  let delaySeconds = DEFAULT_SMOKE_DELAY_SECONDS;
  if (input.delaySeconds !== undefined && input.delaySeconds !== null && input.delaySeconds !== '') {
    const parsed = Number(input.delaySeconds);
    if (Number.isFinite(parsed)) {
      delaySeconds = Math.min(MAX_SMOKE_DELAY_SECONDS, Math.max(0, Math.floor(parsed)));
    }
  }

  return { message, delaySeconds };
}

export async function smokeEchoActivity(rawInput) {
  const { message } = normalizeSmokeInput(rawInput);
  return {
    echoed: message,
    stage: 'activity_completed',
  };
}

export function* smokeOrchestrator(context) {
  const input = normalizeSmokeInput(context.df.getInput());
  const startedAt = new Date(context.df.currentUtcDateTime.getTime());

  const activityResult = yield context.df.callActivity(SMOKE_ACTIVITY_NAME, {
    message: input.message,
  });

  const fireAt = new Date(startedAt.getTime() + input.delaySeconds * 1000);
  if (input.delaySeconds > 0) {
    yield context.df.createTimer(fireAt);
  }

  const completedAt = new Date(context.df.currentUtcDateTime.getTime());
  return {
    ok: true,
    orchestrator: SMOKE_ORCHESTRATOR_NAME,
    input,
    activityResult,
    startedAt: startedAt.toISOString(),
    timerFireAt: fireAt.toISOString(),
    completedAt: completedAt.toISOString(),
  };
}

export function createSmokeStartHandler(df) {
  return async function smokeStartHandler(request, context) {
    let body = {};
    if (request && typeof request.json === 'function') {
      try {
        body = await request.json();
      } catch {
        body = {};
      }
    }
    const input = normalizeSmokeInput(body);
    const client = df.getClient(context);
    const instanceId = await client.startNew(SMOKE_ORCHESTRATOR_NAME, { input });
    return client.createCheckStatusResponse(request, instanceId);
  };
}

export function registerSmokeWorkflow(df, app) {
  df.app.orchestration(SMOKE_ORCHESTRATOR_NAME, smokeOrchestrator);
  df.app.activity(SMOKE_ACTIVITY_NAME, { handler: smokeEchoActivity });
  app.http('smokeStart', {
    methods: ['POST'],
    authLevel: 'function',
    route: 'orchestrators/smoke',
    extraInputs: [df.input.durableClient()],
    handler: createSmokeStartHandler(df),
  });
}

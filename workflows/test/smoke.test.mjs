import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildHealthPayload, healthHandler, registerHealthFunction } from '../src/functions/health.js';
import {
  DEFAULT_SMOKE_DELAY_SECONDS,
  MAX_SMOKE_DELAY_SECONDS,
  SMOKE_ACTIVITY_NAME,
  SMOKE_ORCHESTRATOR_NAME,
  createSmokeStartHandler,
  normalizeSmokeInput,
  registerSmokeWorkflow,
  smokeEchoActivity,
  smokeOrchestrator,
} from '../src/orchestrators/smoke.js';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const workflowsRoot = path.resolve(testDir, '..');

function runDeterministicOrchestrator(generatorFn, { input, startTimeIso, activityResults, endTimeIso }) {
  const calls = [];
  let currentTime = new Date(startTimeIso);
  const context = {
    df: {
      get currentUtcDateTime() {
        return currentTime;
      },
      getInput() {
        return input;
      },
      callActivity(name, arg) {
        const record = { type: 'activity', name, arg };
        calls.push(record);
        return record;
      },
      createTimer(fireAt) {
        const record = { type: 'timer', fireAt: fireAt.toISOString() };
        calls.push(record);
        return record;
      },
    },
  };

  const gen = generatorFn(context);
  let step = gen.next();
  while (!step.done) {
    const yielded = step.value;
    if (yielded.type === 'activity') {
      step = gen.next(activityResults[yielded.name]);
    } else if (yielded.type === 'timer') {
      currentTime = new Date(endTimeIso || yielded.fireAt);
      step = gen.next(undefined);
    } else {
      throw new Error(`Unexpected yield type: ${yielded?.type}`);
    }
  }
  return { result: step.value, calls };
}

test('buildHealthPayload returns defaults and never leaks connection strings', () => {
  const payload = buildHealthPayload({});
  assert.deepEqual(payload, {
    ok: true,
    service: 'web-agent-hub-workflows',
    runtime: 'node-22',
    durableBackend: 'dts_consumption',
    taskHubName: 'webagenthub',
    ingressQueueName: 'durable-wo-ingress',
    dtsConfigured: false,
  });

  const secretConn = 'Endpoint=https://dts.example.invalid;Authentication=ManagedIdentity';
  const configured = buildHealthPayload({
    DURABLE_BACKEND: 'dts_consumption',
    TASKHUB_NAME: 'customhub',
    HUB_DURABLE_INGRESS_QUEUE: 'custom-queue',
    DURABLE_TASK_SCHEDULER_CONNECTION_STRING: secretConn,
  });
  assert.equal(configured.dtsConfigured, true);
  assert.equal(configured.taskHubName, 'customhub');
  assert.equal(configured.ingressQueueName, 'custom-queue');
  assert.equal(JSON.stringify(configured).includes(secretConn), false);
});

test('healthHandler returns HTTP 200 with JSON payload', async () => {
  const response = await healthHandler({}, {});
  assert.equal(response.status, 200);
  assert.equal(response.jsonBody.ok, true);
  assert.equal(response.jsonBody.service, 'web-agent-hub-workflows');
});

test('normalizeSmokeInput clamps delaySeconds and defaults message safely', () => {
  assert.deepEqual(normalizeSmokeInput(undefined), {
    message: 'ping',
    delaySeconds: DEFAULT_SMOKE_DELAY_SECONDS,
  });
  assert.deepEqual(normalizeSmokeInput({ message: '  hello  ', delaySeconds: 0 }), {
    message: 'hello',
    delaySeconds: 0,
  });
  assert.deepEqual(normalizeSmokeInput({ message: 'x'.repeat(400), delaySeconds: 999 }), {
    message: 'x'.repeat(256),
    delaySeconds: MAX_SMOKE_DELAY_SECONDS,
  });
  assert.deepEqual(normalizeSmokeInput({ message: '', delaySeconds: -5 }), {
    message: 'ping',
    delaySeconds: 0,
  });
});

test('smokeOrchestrator executes Start -> Activity -> Timer(2s) -> Complete deterministically', async () => {
  const activityOutput = await smokeEchoActivity({ message: 'slice-1a' });
  assert.deepEqual(activityOutput, {
    echoed: 'slice-1a',
    stage: 'activity_completed',
  });

  const runOptions = {
    input: { message: 'slice-1a' },
    startTimeIso: '2026-12-21T06:00:00.000Z',
    activityResults: { [SMOKE_ACTIVITY_NAME]: activityOutput },
    endTimeIso: '2026-12-21T06:00:02.000Z',
  };

  const first = runDeterministicOrchestrator(smokeOrchestrator, runOptions);
  const replay = runDeterministicOrchestrator(smokeOrchestrator, runOptions);

  assert.deepEqual(first.calls, [
    { type: 'activity', name: SMOKE_ACTIVITY_NAME, arg: { message: 'slice-1a' } },
    { type: 'timer', fireAt: '2026-12-21T06:00:02.000Z' },
  ]);
  assert.deepEqual(first.result, {
    ok: true,
    orchestrator: SMOKE_ORCHESTRATOR_NAME,
    input: { message: 'slice-1a', delaySeconds: 2 },
    activityResult: activityOutput,
    startedAt: '2026-12-21T06:00:00.000Z',
    timerFireAt: '2026-12-21T06:00:02.000Z',
    completedAt: '2026-12-21T06:00:02.000Z',
  });
  assert.deepEqual(replay, first);
});

test('smokeOrchestrator skips timer when delaySeconds is 0', () => {
  const { result, calls } = runDeterministicOrchestrator(smokeOrchestrator, {
    input: { message: 'instant', delaySeconds: 0 },
    startTimeIso: '2026-12-21T06:00:00.000Z',
    activityResults: {
      [SMOKE_ACTIVITY_NAME]: { echoed: 'instant', stage: 'activity_completed' },
    },
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].type, 'activity');
  assert.equal(result.startedAt, '2026-12-21T06:00:00.000Z');
  assert.equal(result.completedAt, '2026-12-21T06:00:00.000Z');
});

test('smoke orchestrator source obeys Durable Functions determinism rules', () => {
  const source = fs.readFileSync(path.join(workflowsRoot, 'src', 'orchestrators', 'smoke.js'), 'utf8');
  assert.equal(/\bDate\.now\s*\(/.test(source), false, 'orchestrator must not call Date.now()');
  assert.equal(/\bMath\.random\s*\(/.test(source), false, 'orchestrator must not call Math.random()');
  assert.equal(/\bnew\s+Date\s*\(\s*\)/.test(source), false, 'orchestrator must not call new Date() without deterministic timestamp');
});

test('createSmokeStartHandler starts smokeOrchestrator and returns check-status response', async () => {
  const started = [];
  const fakeClient = {
    async startNew(name, options) {
      started.push({ name, options });
      return 'smoke-instance-123';
    },
    createCheckStatusResponse(_request, instanceId) {
      return { status: 202, jsonBody: { id: instanceId } };
    },
  };
  const handler = createSmokeStartHandler({ getClient: () => fakeClient });
  const response = await handler({ json: async () => ({ message: 'check', delaySeconds: 3 }) }, {});

  assert.deepEqual(started, [
    { name: SMOKE_ORCHESTRATOR_NAME, options: { input: { message: 'check', delaySeconds: 3 } } },
  ]);
  assert.deepEqual(response, { status: 202, jsonBody: { id: 'smoke-instance-123' } });
});

test('registerHealthFunction and registerSmokeWorkflow enforce expected routes and auth levels', () => {
  const httpRoutes = [];
  const orchestrations = [];
  const activities = [];
  const fakeApp = {
    http(name, options) {
      httpRoutes.push({ name, options });
    },
  };
  const fakeDf = {
    app: {
      orchestration(name, handler) {
        orchestrations.push({ name, handler });
      },
      activity(name, options) {
        activities.push({ name, options });
      },
    },
    input: {
      durableClient: () => ({ type: 'durableClient' }),
    },
  };

  registerHealthFunction(fakeApp);
  registerSmokeWorkflow(fakeDf, fakeApp);

  const healthRoute = httpRoutes.find((r) => r.name === 'health');
  assert.ok(healthRoute);
  assert.equal(healthRoute.options.authLevel, 'anonymous');
  assert.deepEqual(healthRoute.options.methods, ['GET']);
  assert.equal(healthRoute.options.route, 'health');

  const smokeRoute = httpRoutes.find((r) => r.name === 'smokeStart');
  assert.ok(smokeRoute);
  assert.equal(smokeRoute.options.authLevel, 'function');
  assert.deepEqual(smokeRoute.options.methods, ['POST']);
  assert.equal(smokeRoute.options.route, 'orchestrators/smoke');

  assert.equal(orchestrations.length, 1);
  assert.equal(orchestrations[0].name, SMOKE_ORCHESTRATOR_NAME);
  assert.equal(activities.length, 1);
  assert.equal(activities[0].name, SMOKE_ACTIVITY_NAME);
});

test('host.json and durable-workflows.bicep stay consistent across dts_consumption and azure_storage backends', () => {
  const hostJson = JSON.parse(fs.readFileSync(path.join(workflowsRoot, 'host.json'), 'utf8'));
  assert.equal(hostJson.extensions.durableTask.hubName, '%TASKHUB_NAME%');
  assert.equal(hostJson.extensions.durableTask.storageProvider.type, 'azureManaged');
  assert.equal(
    hostJson.extensions.durableTask.storageProvider.connectionStringName,
    'DURABLE_TASK_SCHEDULER_CONNECTION_STRING',
  );

  const bicepPath = path.resolve(workflowsRoot, '..', 'infra', 'durable-workflows.bicep');
  const bicep = fs.readFileSync(bicepPath, 'utf8');
  assert.match(bicep, /name:\s*'DURABLE_TASK_SCHEDULER_CONNECTION_STRING'/);
  assert.match(bicep, /name:\s*'AzureFunctionsJobHost__extensions__durableTask__storageProvider__type'\s+value:\s*'AzureStorage'/);
  assert.match(bicep, /name:\s*'AzureFunctionsJobHost__extensions__durableTask__storageProvider__connectionStringName'\s+value:\s*'AzureWebJobsStorage'/);
});

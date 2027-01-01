import assert from 'node:assert/strict';
import test from 'node:test';
import { createCopilotRunner } from '../src/runner.mjs';
import { buildOrdinaryDirectChatTools } from '../../shared/bridge/chief-handoff.mjs';
import { classifyL3ToolApproval } from '../../shared/l3ToolRisk.mjs';
import { isToolAllowedUnderLocalEditPolicy } from '../../shared/policy.mjs';
import { createReadonlyToolExecutor, isIndependentRead } from '../../shared/readonlyToolExecutor.mjs';
import { checkRoverRegistration, ownerNames, roverFixture, safeNames } from '../../shared/test/roverParity.mjs';
import { createRoverDeviceAdapter } from '../../rover-device/src/index.mjs';

for (const executionMode of ['readonly', 'hitl']) {
  test(`Copilot SDK registers and enforces the shared rover contract in ${executionMode}`, async t => {
    const fixture = roverFixture({ executionMode });
    class Client {
      async start() {}
      async stop() {}
      async createSession({ tools }) {
        let emit;
        return {
          sessionId: 'sdk',
          on(fn) { emit = fn; return () => {}; },
          async disconnect() {},
          async sendAndWait() {
            await checkRoverRegistration(fixture, tools ?? [],
              async (name, args) => JSON.parse(await tools.find(t => t.name === name).handler(args)));
            emit({ type: 'assistant.message', data: { content: 'done' } });
            emit({ type: 'session.idle', data: {} });
          },
        };
      }
    }
    const runner = createCopilotRunner({
      engine: 'sdk', copilotBin: 'copilot', sessionMapPath: '', sdkLoader: async () => ({ CopilotClient: Client }),
    });
    t.after(() => runner.stop());
    await runner.runTurn({ ...fixture.context, prompt: 'Rover', hubTools: fixture.hubTools, onDelta() {} });
  });
}

test('only writable owner turns expose drive and LED; patrol stays unregistered', () => {
  const names = options => Object.keys(roverFixture(options).tools).sort();
  for (const executionMode of ['hitl', 'autopilot']) assert.deepEqual(names({ executionMode }), ownerNames);
  for (const options of [{ executionMode: 'readonly' }, { phaseProfile: 'stackchan' }, { isVoiceTurn: true },
    { member: { memberId: 'account', role: 'family' } }, { member: null }]) assert.deepEqual(names(options), safeNames);
  assert.deepEqual(names({ executionMode: 'no_tools' }), []);
  for (const name of ownerNames) {
    assert.equal(isToolAllowedUnderLocalEditPolicy(name, 'readonly'), safeNames.includes(name));
    assert.equal(isIndependentRead(name), name === 'rover_status');
  }
  for (const toolName of ['rover_drive', 'rover_patrol']) assert.equal(classifyL3ToolApproval({ toolName }).isL3, true);
  assert.equal(classifyL3ToolApproval({ toolName: 'rover_stop' }).isL3, false);
});

test('fresh status projects only rover telemetry; explicit IDs never fall back to a different device', async () => {
  const { tools, devices, posts, health, bridge, context } = roverFixture({ executionMode: 'readonly' });
  const genericLed = buildOrdinaryDirectChatTools(bridge, context).find(t => t.name === 'device_set_led');
  assert.equal((await genericLed.execute({ deviceId: 'car', red: 0, green: 1, blue: 0 })).ok, false);
  const executor = createReadonlyToolExecutor();
  const status = () => executor.execute({ name: 'rover_status', run: () => tools.rover_status.execute() });
  assert.deepEqual(await status(), {
    ok: true, deviceId: 'car', online: true, batteryPct: 65, voltage: 11.55, tempC: 21,
    moving: false, imu: { roll: 1, pitch: -2, yaw: 3 },
  });
  health.moving = true;
  assert.equal((await status()).moving, true);
  for (const deviceId of ['cam', 'desk', 'off', 'missing', '']) {
    assert.equal((await tools.rover_stop.execute({ deviceId })).ok, false);
  }
  devices[2].online = true;
  assert.match((await tools.rover_stop.execute()).error, /deviceId/);
  assert.equal(posts.length, 0);
  assert.equal((await tools.rover_stop.execute({ deviceId: 'car' })).ok, true);
  assert.equal(posts[0].path, '/api/devices/car/command');
  devices.splice(2);
  assert.equal((await tools.rover_status.execute()).ok, false);
  assert.equal((await tools.rover_stop.execute()).ok, false);
  assert.equal(posts.length, 1);
});

test('reject unsafe or untyped input and low or unknown battery before approval or dispatch', async () => {
  const { tools, health, posts, approvals } = roverFixture();
  for (const fields of [{ velocity: 0.501 }, { velocity: -0.501 }, { velocity: NaN }, { velocity: '0.1' },
    { angularVelocity: -2.1 }, { angularVelocity: 2.1 }, { durationMs: 49 }, { durationMs: 5001 }, { durationMs: 50.1 },
    { watchdogTimeoutMs: 501 }, { watchdogTimeoutMs: 49 }, { minBatteryPct: 14 }, { minBatteryPct: 101 },
    { minBatteryPct: 66 }, { action: 'drive' }, { sessionId: 'other' }]) {
    assert.equal((await tools.rover_drive.execute({ velocity: 0.2, ...fields })).ok, false, JSON.stringify(fields));
  }
  assert.equal((await tools.rover_drive.execute({})).ok, false);
  for (const level of [14, null, 101]) {
    health.battery.level = level;
    assert.equal((await tools.rover_drive.execute({ velocity: 0.1 })).ok, false);
  }
  const rgb = { red: 0, green: 168, blue: 10 };
  for (const args of [{}, { red: 0 }, { ...rgb, red: 169 }, { brightness: 256 }, { brightness: 1.5 }, { ...rgb, brightness: 0 }]) {
    assert.equal((await tools.rover_set_led.execute(args)).ok, false);
  }
  assert.equal(approvals.length, 0);
  assert.equal(posts.length, 0);
  for (const args of [rgb, { brightness: 255 }]) {
    assert.equal((await tools.rover_set_led.execute(args)).ok, true);
    assert.deepEqual(posts.at(-1).payload, args);
    assert.equal(posts.at(-1).action, 'set_led');
  }
});

test('one physical approval binds normalized arguments and rechecks the same target and battery', async () => {
  const { tools, bridge, health, posts, approvals, devices } = roverFixture();
  const drive = () => tools.rover_drive.execute({ velocity: -0.2, angularVelocity: 1.25, durationMs: 250 });
  assert.equal((await drive()).ok, false);
  assert.equal(approvals[0].toolName, 'rover_drive');
  assert.match(approvals[0].summary, /-0\.2.*1\.25.*250/);
  bridge.requestWebApproval = async () => { health.battery.level = 10; return 'allowed-once'; };
  assert.equal((await drive()).ok, false);
  health.battery.level = 65;
  bridge.requestWebApproval = async () => { devices[3] = { ...devices[3], deviceId: 'other' }; return 'allowed-once'; };
  assert.equal((await drive()).ok, false);
  assert.equal(posts.length, 0);
  devices[3].deviceId = 'car';
  bridge.requestWebApproval = async () => 'allowed-once';
  assert.equal((await tools.rover_drive.execute({ velocity: 0.25 })).ok, true);
  assert.deepEqual(posts, [{ path: '/api/devices/car/command', sessionId: 'current', action: 'drive',
    payload: { velocity: 0.25, angularVelocity: 0, durationMs: 500, watchdogTimeoutMs: 500, minBatteryPct: 15 } }]);
});

test('a stop preempts pending approval and invalidates the earlier motion', async () => {
  const { tools, bridge, posts } = roverFixture();
  const approval = Promise.withResolvers();
  const started = Promise.withResolvers();
  bridge.requestWebApproval = () => { started.resolve(); return approval.promise; };
  const executor = createReadonlyToolExecutor();
  const run = name => executor.execute({ name, run: () => tools[name].execute(name === 'rover_drive' ? { velocity: 0.1 } : {}) });
  const drive = run('rover_drive');
  await started.promise;
  const queued = run('rover_drive');
  const stop = run('rover_stop');
  await new Promise(setImmediate);
  assert.deepEqual(posts.map(p => p.action), ['stop']);
  approval.resolve('allowed-once');
  assert.equal((await stop).ok, true);
  assert.equal((await drive).ok, false);
  assert.equal((await queued).doNotRetry, true);
  assert.equal(posts.length, 1);
});

test('timeouts, network loss and missing receipts never cause a second POST or expose errors', async () => {
  for (const mode of ['timeout', 'network', 'receipt', 'offline']) {
    const { tools, bridge } = roverFixture({ executionMode: 'autopilot' });
    bridge.requestWebApproval = async () => 'allowed-once';
    const request = bridge._hubApiRequest;
    let attempts = 0;
    bridge._hubApiRequest = async (method, path, body) => {
      if (path.includes('/commands/')) return { ok: true, data: { ok: true, status: 'completed', result: {} } };
      if (method === 'POST') {
        attempts++;
        if (mode === 'network') throw new TypeError('omit-me');
        if (mode === 'timeout') return { ok: false, timedOut: true, error: 'omit-me' };
        if (mode === 'offline') return { ok: true, data: { ok: true, deviceOnline: false } };
      }
      return request(method, path, body);
    };
    const result = await tools.rover_drive.execute({ velocity: 0.1 });
    assert.equal(result.ok, false);
    assert.equal(result.doNotRetry, true);
    assert.match(result.hint, /rover_stop.*rover_status/);
    assert.doesNotMatch(JSON.stringify(result), /omit-me/);
    assert.equal((await tools.rover_drive.execute({ velocity: 0.1 })).doNotRetry, true);
    assert.equal(attempts, 1);
  }
});

test('rover watchdog runs even before the drive acknowledgement, never drives on missing telemetry', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = [];
  const ack = Promise.withResolvers();
  const adapter = createRoverDeviceAdapter({
    hubUrl: 'https://hub.example', hostToken: crypto.randomUUID(), roverClient: {
      baseUrl: 'http://localhost', fetchTelemetry: async () => ({ batteryPct: 80 }),
      drive: () => { calls.push('drive'); return ack.promise; }, stop: async () => calls.push('stop'),
    },
  });
  const drive = () => adapter.executeCommand({ action: 'drive', payload: { velocity: 0.1, durationMs: 5000, watchdogTimeoutMs: 100 } });
  const unknown = drive();
  await new Promise(setImmediate);
  assert.ok(!calls.includes('drive'));
  assert.equal((await unknown).ok, false);
  await adapter.refreshTelemetry();
  calls.length = 0;
  const pending = drive();
  t.mock.timers.tick(100);
  assert.deepEqual(calls, ['drive', 'stop']);
  ack.resolve({});
  assert.equal((await pending).ok, false);
});

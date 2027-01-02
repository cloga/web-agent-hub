import assert from 'node:assert/strict';
import test from 'node:test';
import { buildCopilotWorkerBundle } from '../src/releaseBundle.mjs';
import { createCopilotRunner } from '../src/runner.mjs';
import { buildGlobalConnectorTools } from '../../shared/bridge/device-tools.mjs';
import { createReadonlyToolExecutor, isIndependentRead } from '../../shared/readonlyToolExecutor.mjs';
import { checkDeviceBundle, checkDeviceRegistration, deviceFixture } from '../../shared/test/deviceCommandParity.mjs';

for (const options of [{ executionMode: 'readonly', phaseProfile: 'stackchan' }, { executionMode: 'hitl' },
  { phaseProfile: 'stackchan', member: { memberId: 'account', role: 'family' }, ownerOnly: false },
  { executionMode: 'readonly', chief: true }]) {
  test(`Copilot registers scoped device tools in ${options.chief ? 'Chief' : options.executionMode ?? 'member voice'}`, async t => {
    const fixture = deviceFixture(options);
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
            await checkDeviceRegistration(t, fixture, tools ?? [],
              async (name, args) => JSON.parse(await tools.find(t => t.name === name).handler(args)));
            emit({ type: 'assistant.message', data: { content: 'done' } });
            emit({ type: 'session.idle', data: {} });
          },
        };
      }
    }
    const runner = createCopilotRunner({
      ownerOnly: options.ownerOnly ?? true,
      engine: 'sdk', copilotBin: 'copilot', sessionMapPath: '', sdkLoader: async () => ({ CopilotClient: Client }),
    });
    t.after(() => runner.stop());
    await runner.runTurn({ ...fixture.context, prompt: 'Devices', hubTools: fixture.hubTools, onDelta() {} });
  });
}

const drive = { action: 'drive', payload: { velocity: 0.2 } };
const rgb = { red: 0, green: 168, blue: 10 };

test('interactive Chief escalation is bound to the owner, serial, redacted and never retried', async () => {
  const name = 'request_model_escalation';
  assert.equal(isIndependentRead(name), false);
  assert.equal(deviceFixture({ executionMode: 'no_tools' }).tools[name], undefined);
  assert.equal(deviceFixture({ member: { role: 'family' } }).tools[name], undefined);
  const { bridge, context, tools, posts } = deviceFixture();
  bridge.activeTurns = new Map([['turn', context]]);
  const connectors = () => buildGlobalConnectorTools(bridge, { sessionId: 'current', turnId: 'turn', memberId: 'account' });
  assert.equal(connectors().some(t => t.name === name), false);
  context.member.deviceCommandMode = 'readonly';
  const chief = connectors().find(t => t.name === name);
  assert.deepEqual(chief.parameters, tools[name].parameters);
  bridge._hubApiRequest = async (_method, path, body) => {
    posts.push({ path, body });
    return { ok: false, data: { code: 'MANUAL_DOWNGRADE_LOCKED', error: 'private-error' } };
  };
  const result = await chief.execute({ reason: 'token=private-value', focusSummary: 'report@example.org' });
  assert.equal(result.code, 'MANUAL_DOWNGRADE_LOCKED');
  assert.equal(result.doNotRetry, true);
  assert.doesNotMatch(JSON.stringify([posts, result]), /private-|example\.org/);
  assert.equal((await chief.execute({ reason: 'again' })).ok, false);
  assert.equal((await tools[name].execute({ reason: 'request', model: 'other' })).code, 'INVALID_PARAMS');
  assert.equal(posts.length, 1);
});

test('global Chief tools resolve the active session owner, no_tools does not register devices', async () => {
  assert.deepEqual(deviceFixture({ executionMode: 'no_tools' }).hubTools, []);
  assert.equal(isIndependentRead('device_command'), false);
  const { bridge, context, posts } = deviceFixture();
  bridge.activeTurns = new Map([['turn', context]]);
  const command = () => buildGlobalConnectorTools(bridge, { sessionId: 'current', turnId: 'turn', memberId: 'account' })
    .find(t => t.name === 'device_command');
  assert.equal(command(), undefined);
  context.member.deviceCommandMode = 'readonly';
  assert.equal((await command().execute(drive)).ok, true);
  assert.deepEqual(posts[0].payload, { velocity: 0.2, angularVelocity: 0, durationMs: 1000, watchdogTimeoutMs: 500, minBatteryPct: 15 });
  assert.equal((await command().execute({ action: 'drive', payload: { velocity: 0.5 } })).code, 'DEVICE_INVALID_PARAMS');
  assert.equal(posts.length, 1);
  context.sessionId = 'other';
  assert.equal(command(), undefined);
});

test('discovery intersects advertisements, projects only compact telemetry and routes without implicit binding', async () => {
  const { tools, devices, posts } = deviceFixture();
  devices[3].supportedCommands = ['drive', 'set_led', 'stop', 'bind_compute', 'patrol', 'move_head'];
  const listed = await tools.list_devices.execute();
  const car = listed.devices[3];
  assert.deepEqual(car.capabilities, ['drive', 'stop', 'set_led']);
  assert.deepEqual(car.telemetry, { batteryPct: 65, voltage: 11.55, tempC: 21, moving: false, imu: { roll: 1, pitch: -2, yaw: 3 } });
  assert.deepEqual(listed.devices[1].telemetry, { streaming: false, privacyMode: true });
  assert.doesNotMatch(JSON.stringify(listed), /omit-me/);
  const run = args => tools.device_command.execute(args);
  const ambiguous = await run({ action: 'set_led', payload: rgb });
  assert.equal(ambiguous.code, 'DEVICE_AMBIGUOUS');
  assert.deepEqual(ambiguous.candidates, [
    { deviceId: 'desk', displayName: 'desk', kind: 'stackchan' }, { deviceId: 'car', displayName: 'car', kind: 'mobile_robot' },
  ]);
  for (const args of [{ action: 'dock' }, { action: 'stop', deviceId: 'off' }, { ...drive, kind: 'camera' },
    { ...drive, deviceId: 'desk' }, { ...drive, deviceId: 'missing' }]) {
    assert.equal((await run(args)).code, 'DEVICE_NOT_FOUND');
  }
  assert.equal(posts.length, 0);
  for (const [id, args] of [
    ['cam', { action: 'stream_control', payload: { action: 'start', fps: 5, resolution: '320x240' } }],
    ['cam', { action: 'privacy_mode', payload: { enabled: true } }],
    ['cam', { action: 'ptz_control', payload: { move: 'left', ptzSpeed: 0.5, durationMs: 400 } }],
    ['cam', { action: 'ptz_control', payload: { move: 'stop' } }],
    ['desk', { action: 'set_volume', payload: { volume: 0 } }],
    ['desk', { action: 'move_head', payload: { yaw: 0, speed: 150 } }],
    ['desk', { action: 'set_led', deviceId: 'desk', payload: rgb }],
    ['car', { action: 'set_led', kind: 'mobile_robot', payload: { brightness: 255 } }],
  ]) {
    assert.equal((await run(args)).ok, true);
    assert.equal(posts.at(-1).path, `/api/devices/${id}/command`);
    assert.deepEqual(posts.at(-1).payload, args.payload);
  }
  devices[3].supportedCommands = [];
  assert.equal((await run(drive)).code, 'DEVICE_NOT_FOUND');
  delete devices[1].supportedCommands;
  delete devices[1].capabilities;
  const listedNoPtz = await tools.list_devices.execute();
  assert.equal(listedNoPtz.devices[1].capabilities.includes('ptz_control'), false, 'omitted supportedCommands must not expose ptz_control');
  assert.equal((await run({ action: 'ptz_control', deviceId: 'cam', payload: { move: 'left' } })).code, 'DEVICE_NOT_FOUND');
});

test('non-owner members can operate an accessible rover but cannot control camera privacy or streaming', async () => {
  for (const role of ['family', 'kid']) {
    const { tools, posts } = deviceFixture({ member: { role, memberId: role }, phaseProfile: 'stackchan' });
    const run = args => tools.device_command.execute(args);
    for (const args of [{ action: 'privacy_mode', payload: { enabled: false } }, { action: 'stream_control', payload: { action: 'start' } }]) {
      assert.equal((await run(args)).code, 'DEVICE_FORBIDDEN');
    }
    assert.equal((await run({ action: 'drive', payload: { velocity: 0.26 } })).code, 'DEVICE_INVALID_PARAMS');
    assert.equal(posts.length, 0);
    for (const args of [drive, { action: 'set_led', payload: rgb }, { action: 'set_oled', payload: { text: 'T1' } }]) {
      assert.equal((await run({ ...args, deviceId: 'car' })).ok, true);
      assert.equal(posts.at(-1).sourceTurnId, 'turn');
    }
    for (const action of ['stop', 'dock', 'get_diagnostics']) assert.equal((await run({ action, deviceId: 'car' })).ok, true);
  }
});

test('only exact public actions and typed payloads reach dispatch; drive always refreshes battery', async () => {
  const { tools, health, posts } = deviceFixture();
  const run = args => tools.device_command.execute(args);
  for (const action of ['patrol', 'bind_session', 'bind_compute', 'phone_action', 'phone_status', 'manage_voiceprints',
    'trigger_update', 'bilibili_cookie_set', 'netease_logout', 'capture_photo', 'constructor', ['drive']]) {
    assert.equal((await run({ action })).code, 'DEVICE_INVALID_PARAMS');
  }
  for (const payload of [{}, { velocity: 0.501 }, { velocity: -0.501 }, { velocity: NaN }, { velocity: '0.1' },
    ...[{ angularVelocity: -2.1 }, { angularVelocity: 2.1 }, { durationMs: 49 }, { durationMs: 5001 }, { durationMs: 50.1 },
      { watchdogTimeoutMs: 501 }, { watchdogTimeoutMs: 49 }, { minBatteryPct: 14 }, { minBatteryPct: 101 },
      { sessionId: 'other' }].map(fields => ({ velocity: 0.1, ...fields }))]) {
    assert.equal((await run({ action: 'drive', payload })).code, 'DEVICE_INVALID_PARAMS');
  }
  for (const args of [{ ...drive, deviceId: '' }, { ...drive, kind: 'other' }, { ...drive, sessionId: 'x' },
    { action: 'stop', payload: { extra: true } }, { action: 'get_diagnostics', payload: { relayId: 'other' } },
    { action: 'privacy_mode', payload: { enabled: 'false' } }, { action: 'stream_control', payload: { action: 'start', fps: 16 } },
    { action: 'ptz_control', payload: {} }, { action: 'ptz_control', payload: { move: 'stop', durationMs: 300 } },
    { action: 'ptz_control', payload: { move: 'up', ptzSpeed: 1.5 } }, { action: 'ptz_control', payload: { move: 'up', durationMs: 2500 } },
    { action: 'move_head', payload: { yaw: -129 } }, { action: 'set_volume', payload: { volume: 101 } },
    { action: 'set_led', deviceId: 'desk', payload: { brightness: 30 } }, { action: 'set_led', payload: { ...rgb, brightness: 10 } }]) {
    assert.equal((await run(args)).code, 'DEVICE_INVALID_PARAMS');
  }
  await tools.list_devices.execute();
  for (const level of [14, null, 101, 65]) {
    health.battery.level = level;
    const result = await run({ action: 'drive', payload: { velocity: 0.2, minBatteryPct: level === 65 ? 66 : 15 } });
    assert.equal(result.code, 'DEVICE_BATTERY');
    assert.equal(result.doNotRetry, true);
  }
  assert.equal(posts.length, 0);
});

test('stop interrupts a pending drive receipt and removes queued drives', async () => {
  const { tools, bridge, posts } = deviceFixture();
  const started = Promise.withResolvers();
  const request = bridge._hubApiRequest;
  bridge._hubApiRequest = async (method, path, body, options) => {
    if (path.includes('/commands/') && posts.length === 1) {
      started.resolve(options.signal);
      return new Promise(() => {});
    }
    return request(method, path, body);
  };
  const executor = createReadonlyToolExecutor();
  const run = args => executor.execute({ name: 'device_command', args, run: () => tools.device_command.execute(args) });
  const pending = run(drive);
  const guard = await started.promise;
  const queued = run(drive);
  assert.equal((await run({ action: 'stop' })).ok, true);
  assert.equal(guard.aborted, true);
  assert.equal((await queued).doNotRetry, true);
  assert.equal((await pending).doNotRetry, true);
  assert.deepEqual(posts.map(p => p.action), ['drive', 'stop']);
});

test('202, timeout, mismatch and device refusal never count as execution or permit another drive on that target', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  for (const mode of ['timeout', 'mismatch', 'failure', 'network']) {
    const { tools, bridge, posts, devices } = deviceFixture();
    const request = bridge._hubApiRequest;
    bridge._hubApiRequest = async (method, path, body) => {
      if (!path.includes('/car/commands/')) return request(method, path, body);
      if (mode === 'network') throw new Error('omit-me');
      if (mode === 'timeout') return { ok: true, data: { ok: true, status: 'pending' } };
      const result = mode === 'mismatch' ? { commandId: 'other', ok: true }
        : { commandId: 'cmd', ok: false, error: 'low battery: omit-me' };
      return { ok: true, data: { ok: true, status: 'completed', result } };
    };
    const pending = tools.device_command.execute(drive);
    await new Promise(setImmediate);
    t.mock.timers.tick(10_001);
    const failed = await pending;
    assert.equal(failed.ok, false);
    assert.equal(failed.doNotRetry, true);
    assert.doesNotMatch(JSON.stringify(failed), /omit-me/);
    assert.match(failed.hint, /stop.*get_diagnostics/);
    if (mode === 'failure') assert.match(failed.error, /battery/);
    if (mode === 'timeout') assert.match(failed.error, /timed out/);
    assert.equal((await tools.device_command.execute(drive)).code, 'DEVICE_LOCKED');
    assert.equal(posts.length, 1);
    devices.push({ ...devices[3], deviceId: 'other' });
    assert.equal((await tools.device_command.execute({ ...drive, deviceId: 'other' })).ok, true);
  }
});

test('Copilot release ships the shared device modules', () => checkDeviceBundle(buildCopilotWorkerBundle));

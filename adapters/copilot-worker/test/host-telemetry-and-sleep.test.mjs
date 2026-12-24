import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import { buildGetHostTelemetryTool } from '../../shared/bridge/host-telemetry.mjs';
import { isToolAllowedUnderLocalEditPolicy } from '../../shared/policy.mjs';
import { SleepInhibitor, buildSleepInhibitorSpec } from '../../shared/sleepInhibitor.mjs';

test('get_host_telemetry is allowed under readonly/orchestrate_only local edit policy for trusted custom-tool only', () => {
  assert.equal(isToolAllowedUnderLocalEditPolicy('get_host_telemetry', 'readonly', { kind: 'custom-tool' }), true);
  assert.equal(isToolAllowedUnderLocalEditPolicy('get_host_telemetry', 'orchestrate_only', { kind: 'custom-tool' }), true);
  assert.equal(isToolAllowedUnderLocalEditPolicy('get_host_telemetry', 'readonly', { serverName: 'untrusted' }), false);
});

test('buildGetHostTelemetryTool sends sessionId and filters to /api/hosts/telemetry', async () => {
  const calls = [];
  const toolNotes = [];
  const bridge = {
    async _hubApiRequest(method, url, body, opts) {
      calls.push({ method, url, body, opts });
      return {
        ok: true,
        httpStatus: 200,
        data: {
          ok: true,
          queriedAt: '2026-12-24T06:00:00.000Z',
          hours: 12,
          hosts: [{ hostId: 'home-copilot', online: false, lastRecovery: { reason: 'network_or_sleep' } }],
        },
      };
    },
  };

  const tool = buildGetHostTelemetryTool(bridge, {
    sessionId: 's_test_1',
    onTool: (msg) => toolNotes.push(msg),
  });
  const res = await tool.execute({
    hostId: 'home-copilot',
    includeAnomalies: false,
    hours: 12,
  });

  assert.equal(res.ok, true);
  assert.equal(res.hosts.length, 1);
  assert.equal(res.hosts[0].lastRecovery.reason, 'network_or_sleep');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'GET');
  assert.ok(calls[0].url.includes('sessionId=s_test_1'));
  assert.ok(calls[0].url.includes('hostId=home-copilot'));
  assert.ok(calls[0].url.includes('includeAnomalies=false'));
  assert.ok(calls[0].url.includes('hours=12'));
  assert.equal(toolNotes.length, 1);
});

test('SleepInhibitor win32 script periodically re-asserts SetThreadExecutionState inside loop', () => {
  const spec = buildSleepInhibitorSpec('win32', 4242);
  assert.equal(spec.command, 'powershell.exe');
  const script = spec.args[spec.args.length - 1];
  const whileIdx = script.indexOf('while (Get-Process -Id 4242');
  const sleepIdx = script.indexOf('Start-Sleep -Seconds 5');
  assert.ok(whileIdx > 0 && sleepIdx > whileIdx);
  const loopBody = script.slice(whileIdx, sleepIdx);
  assert.ok(loopBody.includes('SetThreadExecutionState($flags)'));
});

test('SleepInhibitor watchdog restarts with backoff, resets after stable run, caps retries, and cancels on stop', () => {
  let now = 1_000;
  const timers = [];
  const children = [];
  const warnings = [];
  const inh = new SleepInhibitor({
    enabled: true,
    platform: 'win32',
    parentPid: 9999,
    maxRestartAttempts: 2,
    restartBaseDelayMs: 1000,
    restartMaxDelayMs: 10_000,
    stableResetMs: 60_000,
    nowFn: () => now,
    setTimeoutFn: (fn, delay) => {
      const handle = { fn, delay, cleared: false, unrefCalled: false, unref() { this.unrefCalled = true; } };
      timers.push(handle);
      return handle;
    },
    clearTimeoutFn: (handle) => {
      if (handle) handle.cleared = true;
    },
    logger: { warn: (...args) => warnings.push(args.join(' ')) },
    spawnImpl: () => {
      const child = new EventEmitter();
      child.killed = false;
      child.kill = () => { child.killed = true; };
      child.unref = () => {};
      children.push(child);
      return child;
    },
  });

  assert.equal(inh.start(), true);
  assert.equal(children.length, 1);

  // Unexpected early exit -> restart #1 after 1000ms
  now += 500;
  children[0].emit('exit', 1, null);
  assert.equal(timers.length, 1);
  assert.equal(timers[0].delay, 1000);
  assert.equal(timers[0].unrefCalled, true);

  // Trigger restart #1
  timers[0].fn();
  assert.equal(children.length, 2);

  // Another quick exit -> restart #2 after 2000ms
  now += 500;
  children[1].emit('exit', 1, null);
  assert.equal(timers.length, 2);
  assert.equal(timers[1].delay, 2000);
  timers[1].fn();
  assert.equal(children.length, 3);

  // Third quick exit -> capped at maxRestartAttempts (2), no new timer
  now += 500;
  children[2].emit('exit', 1, null);
  assert.equal(timers.length, 2);
  assert.ok(warnings.some((w) => w.includes('max restart attempts')));

  // Manual start + long stable run (>= 60s) resets attempt counter
  assert.equal(inh.start(), true);
  now += 65_000;
  children[3].emit('exit', 0, null);
  assert.equal(timers.length, 3);
  assert.equal(timers[2].delay, 1000);

  // stop() clears pending timer and prevents further restarts
  inh.stop();
  assert.equal(timers[2].cleared, true);
  timers[2].fn();
  assert.equal(children.length, 4);
});

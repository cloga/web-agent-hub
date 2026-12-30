import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createHubDeviceSync,
  buildUpdateStatusSnapshot,
  buildAudioFrontendSnapshot,
  buildAsrHealthSnapshot,
} from '../src/hubDeviceSync.mjs';
import { createAsrTelemetryStore } from '../src/asrTelemetry.mjs';

test('createHubDeviceSync attaches bounded updateStatus, audioFrontend, and asrHealth with consecutiveFailures', async () => {
  const asrTelemetry = createAsrTelemetryStore({ maxEntries: 20 });
  asrTelemetry.record({ ts: '2026-12-28T10:00:00.000Z', provider: 'volcengine', model: 'seed-asr', ok: true, textChars: 5 });
  asrTelemetry.record({ ts: '2026-12-28T10:01:00.000Z', provider: 'volcengine', model: 'seed-asr', ok: false, reason: 'ws_timeout' });
  asrTelemetry.record({ ts: '2026-12-28T10:02:00.000Z', provider: 'volcengine', model: 'seed-asr', ok: false, reason: 'ws_timeout' });
  asrTelemetry.record({ ts: '2026-12-28T10:03:00.000Z', provider: 'azure', model: 'azure', ok: false, reason: 'http_503' });

  const longError = 'E'.repeat(400);
  const posted = [];
  const gateway = {
    asrTelemetry,
    getStatus: () => ({
      connectedDevices: [{ id: 'hw-1', mode: 'idle', listening: false }],
      speechProvider: 'volcengine',
      asrProvider: 'azure',
      audioFrontend: {
        denoiseAvailable: true,
        denoiseBackend: 'rnnoise-wasm',
        vadAvailable: true,
        vadBackend: 'silero',
        highpassHz: 85,
        extraIgnoredField: 'should-not-leak',
      },
      asrTelemetry: asrTelemetry.getSummary(),
      lastDiagnostics: {
        lastSttError: {
          stage: 'stt',
          provider: 'azure',
          message: longError,
          at: '2026-12-28T10:03:01.000Z',
        },
      },
      updateStatus: {
        state: 'rolled_back',
        currentVersion: '0.1.0',
        currentSha: 'a'.repeat(64),
        failedSha: 'b'.repeat(64),
        lastError: `crash: ${longError}`,
        lastCheckedAt: '2026-12-28T10:02:30.000Z',
        lastUpdatedAt: '2026-12-28T09:00:00.000Z',
      },
    }),
  };

  const sync = createHubDeviceSync({
    hubUrl: 'https://hub.example.test',
    hostToken: 'tok-health',
    deviceId: 'stackchan-health-01',
    gateway,
    fetchImpl: async (_url, init) => {
      posted.push(JSON.parse(init.body));
      return { ok: true, status: 200, async json() { return { ok: true, commands: [] }; } };
    },
  });

  const res = await sync.beat();
  assert.equal(res.ok, true);
  assert.equal(posted.length, 1);

  const body = posted[0];
  assert.equal(body.updateStatus.state, 'rolled_back');
  assert.equal(body.updateStatus.currentSha, 'a'.repeat(64));
  assert.equal(body.updateStatus.failedSha, 'b'.repeat(64));
  assert.equal(body.updateStatus.lastError.length, 240);
  assert.equal(body.updateStatus.lastCheckedAt, '2026-12-28T10:02:30.000Z');
  assert.equal(body.updateStatus.lastUpdatedAt, '2026-12-28T09:00:00.000Z');
  assert.equal('currentVersion' in body.updateStatus, false);

  assert.deepEqual(body.audioFrontend, {
    denoiseAvailable: true,
    denoiseBackend: 'rnnoise-wasm',
    vadAvailable: true,
    vadBackend: 'silero',
    highpassHz: 85,
  });
  assert.deepEqual(body.diagnostics.audioFrontend, body.audioFrontend);

  assert.equal(body.asrHealth.total, 4);
  assert.equal(body.asrHealth.ok, 1);
  assert.equal(body.asrHealth.failed, 3);
  assert.equal(body.asrHealth.consecutiveFailures, 3);
  assert.equal(body.asrHealth.lastError.length, 240);
  assert.equal(body.asrHealth.lastProvider, 'azure');
  assert.equal(body.asrHealth.lastFailedAt, '2026-12-28T10:03:00.000Z');

  // After a successful ASR turn, consecutiveFailures resets to 0
  asrTelemetry.record({ ts: '2026-12-28T10:04:00.000Z', provider: 'volcengine', model: 'seed-asr', ok: true, textChars: 8 });
  await sync.beat();
  assert.equal(posted[1].asrHealth.total, 5);
  assert.equal(posted[1].asrHealth.ok, 2);
  assert.equal(posted[1].asrHealth.failed, 3);
  assert.equal(posted[1].asrHealth.consecutiveFailures, 0);
});

test('health snapshot helpers safely handle older gateways with absent fields and getDiagnostics fallback', async () => {
  assert.equal(buildUpdateStatusSnapshot(null), null);
  const cleanRolling = buildUpdateStatusSnapshot({
    state: 'updated',
    rollingUpdate: {
      cutovers: 1,
      lastCutoverAt: '2026-12-30T01:00:00.000Z',
      drainingBackend: { host: '127.0.0.1', port: 34886 },
      retirement: { state: 'draining', port: 34886, policy: 'preserve', connectedDevices: 1 },
      devices: [{ deviceId: 'robot-1', connected: true, status: 'preserved', port: 34886, reconnectCount: 0, disconnectedMs: 0, disconnectedAtMs: 0, lastDisconnectDurationMs: null }],
    },
  });
  assert.equal(cleanRolling.rollingUpdate.cutovers, 1);
  assert.equal('drainingBackend' in cleanRolling.rollingUpdate, false);
  assert.equal('disconnectedAtMs' in cleanRolling.rollingUpdate.devices[0], false);
  assert.equal(buildAudioFrontendSnapshot(undefined), null);
  assert.equal(buildAsrHealthSnapshot({}, {}), null);

  // Fallback to gateway.getDiagnostics() when gateway.asrTelemetry is absent
  const olderGateway = {
    getStatus: () => ({
      asrTelemetry: { total: 3, ok: 0, failed: 3 },
    }),
    getDiagnostics: () => ({
      asrTelemetry: {
        summary: { total: 3, ok: 0, failed: 3 },
        // Oldest-first order should still count consecutive tail failures accurately
        recent: [
          { ts: '2026-12-28T10:00:00.000Z', provider: 'volcengine', ok: true },
          { ts: '2026-12-28T10:01:00.000Z', provider: 'volcengine', ok: false, reason: 'timeout_1' },
          { ts: '2026-12-28T10:02:00.000Z', provider: 'volcengine', ok: false, reason: 'timeout_2' },
        ],
      },
    }),
  };

  const snap = buildAsrHealthSnapshot(olderGateway.getStatus(), olderGateway);
  assert.equal(snap.consecutiveFailures, 2);
  assert.equal(snap.lastError, 'timeout_2');
  assert.equal(snap.lastProvider, 'volcengine');
  assert.equal(snap.lastFailedAt, '2026-12-28T10:02:00.000Z');

  // Minimal legacy gateway without updateStatus / audioFrontend / asrTelemetry still beats cleanly
  const posted = [];
  const sync = createHubDeviceSync({
    hubUrl: 'https://hub.example.test',
    hostToken: 'tok-legacy',
    deviceId: 'stackchan-legacy',
    gateway: { getStatus: () => ({ connectedDevices: [] }) },
    fetchImpl: async (_url, init) => {
      posted.push(JSON.parse(init.body));
      return { ok: true, status: 200, async json() { return { ok: true, commands: [] }; } };
    },
  });
  const res = await sync.beat();
  assert.equal(res.ok, true);
  assert.equal(posted[0].updateStatus, null);
  assert.equal(posted[0].audioFrontend, null);
  assert.equal(posted[0].asrHealth, null);
});

test('createHubDeviceSync sends relay startedAt and bounded relayLifecycle for program-vs-network attribution (#1254)', async () => {
  const posted = [];
  const startedAt = '2026-12-30T01:00:00.000Z';
  const sync = createHubDeviceSync({
    hubUrl: 'https://hub.example.test',
    hostToken: 'tok-life',
    deviceId: 'stackchan-dell-7400',
    startedAt,
    relayLifecycle: {
      bootReason: 'crash_restart',
      lastExit: { at: '2026-12-30T00:59:55.000Z', code: 137, signal: 'SIGKILL', uptimeMs: 42_000 },
      extraSecret: 'must-strip',
    },
    gateway: { getStatus: () => ({ connectedDevices: [] }) },
    fetchImpl: async (_url, init) => {
      posted.push(JSON.parse(init.body));
      return { ok: true, status: 200, async json() { return { ok: true, commands: [] }; } };
    },
  });
  const res = await sync.beat();
  assert.equal(res.ok, true);
  assert.equal(posted[0].startedAt, startedAt);
  assert.equal(posted[0].relayLifecycle.bootReason, 'crash_restart');
  assert.equal(posted[0].relayLifecycle.lastExit.code, 137);
  assert.equal(posted[0].relayLifecycle.lastExit.signal, 'SIGKILL');
  assert.equal('extraSecret' in posted[0].relayLifecycle, false);
});

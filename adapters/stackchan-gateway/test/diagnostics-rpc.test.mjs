import test from 'node:test';
import assert from 'node:assert/strict';
import { createLogRingBuffer, redactLogText } from '../src/logRing.mjs';
import { createStackChanGateway } from '../src/gateway.mjs';
import { createHubDeviceSync } from '../src/hubDeviceSync.mjs';
import { GATEWAY_BUNDLE_FILES } from '../scripts/build-release.mjs';

test('logRing redacts secrets and keeps bounded recent entries', () => {
  const clean = redactLogText('POST /xiaozhi/ota?token=supersecret123 Authorization: Bearer abcdef123456 {"apiKey":"sk-9999"}');
  assert.ok(!clean.includes('supersecret123'));
  assert.ok(!clean.includes('abcdef123456'));
  assert.ok(!clean.includes('sk-9999'));
  assert.ok(clean.includes('[REDACTED]'));

  const ring = createLogRingBuffer({ maxEntries: 10, baseLogger: { info() {}, warn() {}, error() {}, log() {} } });
  for (let i = 0; i < 15; i += 1) ring.logger.warn(`msg-${i}`);
  const recent = ring.getRecent(5);
  assert.equal(recent.length, 5);
  assert.equal(recent[0].message, 'msg-10');
  assert.equal(recent[4].message, 'msg-14');
});

test('gateway.getDiagnostics and hubDeviceSync expose heartbeat diagnostics and execute get_diagnostics RPC', async () => {
  const gw = createStackChanGateway({ lanPresenceProbe: false });
  const diag = gw.getDiagnostics({ logLimit: 10, asrLimit: 5 });
  assert.equal(diag.ok, true);
  assert.ok(diag.audioFrontend);
  assert.ok(Array.isArray(diag.recentLogs));

  const postedBodies = [];
  let beatCount = 0;
  const sync = createHubDeviceSync({
    hubUrl: 'https://hub.example.test',
    hostToken: 'tok-123',
    deviceId: 'stackchan-dell-7400',
    gateway: gw,
    fetchImpl: async (_url, init) => {
      beatCount += 1;
      postedBodies.push(JSON.parse(init.body));
      if (beatCount === 1) {
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              ok: true,
              commands: [{ commandId: 'cmd_diag_99', action: 'get_diagnostics', payload: { logLimit: 10, asrLimit: 5 } }],
            };
          },
        };
      }
      return { ok: true, status: 200, async json() { return { ok: true, commands: [] }; } };
    },
  });

  await sync.beat();
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(postedBodies.length >= 2);
  assert.ok(postedBodies[0].diagnostics.audioFrontend);
  assert.equal(postedBodies[1].commandResults[0].commandId, 'cmd_diag_99');
  assert.equal(postedBodies[1].commandResults[0].ok, true);
  assert.ok(postedBodies[1].commandResults[0].diagnostics.audioFrontend);

  assert.ok(GATEWAY_BUNDLE_FILES.includes('src/logRing.mjs'));
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { extractPrivateIpv4, pingPrivateIp, createLanPresenceProbe } from '../src/lanPresence.mjs';

test('extractPrivateIpv4 accepts RFC 1918 IPv4 (including ::ffff:) and rejects loopback/public/invalid', () => {
  assert.equal(extractPrivateIpv4('192.168.31.150'), '192.168.31.150');
  assert.equal(extractPrivateIpv4('::ffff:10.0.0.42'), '10.0.0.42');
  assert.equal(extractPrivateIpv4('172.16.5.9'), '172.16.5.9');
  assert.equal(extractPrivateIpv4('172.31.255.1'), '172.31.255.1');
  assert.equal(extractPrivateIpv4('127.0.0.1'), '');
  assert.equal(extractPrivateIpv4('::1'), '');
  assert.equal(extractPrivateIpv4('8.8.8.8'), '');
  assert.equal(extractPrivateIpv4('172.32.0.1'), '');
  assert.equal(extractPrivateIpv4('192.168.1.999'), '');
  assert.equal(extractPrivateIpv4('192.168.1.1; rm -rf /'), '');
});

test('pingPrivateIp rejects non-private IP without spawning ping and passes safe args for private IP', async () => {
  let called = 0;
  const okPublic = await pingPrivateIp('8.8.8.8', {
    execFileImpl: () => { called += 1; },
  });
  assert.equal(okPublic, false);
  assert.equal(called, 0);

  let captured = null;
  const okPrivate = await pingPrivateIp('::ffff:192.168.31.88', {
    platform: 'linux',
    timeoutMs: 1200,
    execFileImpl: (bin, args, _opts, cb) => {
      captured = { bin, args };
      cb(null);
      return { unref() {} };
    },
  });
  assert.equal(okPrivate, true);
  assert.deepEqual(captured, { bin: 'ping', args: ['-c', '1', '-W', '2', '192.168.31.88'] });

  let darwinCaptured = null;
  const okDarwin = await pingPrivateIp('192.168.31.88', {
    platform: 'darwin',
    timeoutMs: 1200,
    execFileImpl: (bin, args, _opts, cb) => {
      darwinCaptured = { bin, args };
      cb(null);
      return { unref() {} };
    },
  });
  assert.equal(okDarwin, true);
  assert.deepEqual(darwinCaptured, { bin: 'ping', args: ['-c', '1', '-W', '1200', '192.168.31.88'] });
});

test('createLanPresenceProbe transitions reachable -> false when powered off and true when WS reconnects', async () => {
  let connected = 1;
  let pingResult = true;
  const probe = createLanPresenceProbe({
    getConnectedCount: () => connected,
    pingImpl: async () => pingResult,
  });

  assert.equal(probe.getState().hardwareReachable, true);
  assert.equal(probe.recordHardwareIp('::ffff:192.168.31.120'), '192.168.31.120');

  // WS disconnects, device still on Wi-Fi -> ping true -> standby reachable
  connected = 0;
  pingResult = true;
  await probe.probeNow();
  assert.equal(probe.getState().hardwareReachable, true);
  assert.ok(probe.getState().hardwareReachableCheckedAt);

  // Device powers off -> ping false -> offline
  pingResult = false;
  await probe.probeNow();
  assert.equal(probe.getState().hardwareReachable, false);

  // WS reconnects -> immediately reachable
  connected = 1;
  assert.equal(probe.getState().hardwareReachable, true);
});

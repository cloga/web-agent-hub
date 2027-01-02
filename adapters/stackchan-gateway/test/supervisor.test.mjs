import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createGatewaySupervisor } from '../src/supervisor.mjs';

function makeScratchRoot(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `stackchan-${prefix}-`));
}

function makeBundle(version, marker = version) {
  const buf = Buffer.from(JSON.stringify({
    version,
    files: {
      'package.json': JSON.stringify({ version }),
      'src/index.mjs': `// release ${marker}\n`,
    },
  }), 'utf8');
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  return { version, buffer: buf, sha256 };
}

function makeInitialDir(root, version = '0.1.0') {
  const dir = path.join(root, 'initial');
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version }), 'utf8');
  fs.writeFileSync(path.join(dir, 'src', 'index.mjs'), '// initial\n', 'utf8');
  return dir;
}

function makeFetchMock(getManifest, getBundleBuf, calls = []) {
  return async (url) => {
    calls.push(String(url));
    if (String(url).endsWith('manifest.json')) {
      return { ok: true, status: 200, async json() { return getManifest(); } };
    }
    const buf = getBundleBuf();
    return {
      ok: true,
      status: 200,
      async arrayBuffer() {
        return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
      },
    };
  };
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('stopChildGracefully waits for exit after SIGKILL up to killWaitMs before spawning replacement', async () => {
  const root = makeScratchRoot('sup-sigkill');
  const initialDir = makeInitialDir(root);
  const stateDir = path.join(root, 'state');
  const bundleV2 = makeBundle('0.2.0');
  const events = [];
  const spawned = [];

  const spawnImpl = (_execPath, args, opts) => {
    const idx = spawned.length;
    const proc = new EventEmitter();
    proc.args = args;
    proc.cwd = opts.cwd;
    proc.env = opts.env;
    proc.kill = (sig) => {
      events.push(`p${idx}:${sig}`);
      if (idx === 0) {
        // Ignore SIGTERM; exit 40ms after SIGKILL to simulate OS port teardown delay
        if (sig === 'SIGKILL') {
          setTimeout(() => {
            events.push(`p${idx}:exit`);
            proc.emit('exit', null, 'SIGKILL');
          }, 40);
        }
      } else {
        queueMicrotask(() => {
          events.push(`p${idx}:exit`);
          proc.emit('exit', 0, sig);
        });
      }
    };
    events.push(`p${idx}:spawn`);
    spawned.push(proc);
    return proc;
  };

  const supervisor = createGatewaySupervisor({
    manifestUrl: 'https://hub.example.test/releases/stackchan-gateway/manifest.json',
    currentDir: initialDir,
    stateDir,
    currentVersion: '0.1.0',
    currentSha: '0'.repeat(64),
    pollIntervalMs: 0,
    crashWindowMs: 5000,
    stopTimeoutMs: 30,
    killWaitMs: 300,
    fetchImpl: makeFetchMock(
      () => ({ version: bundleV2.version, sha256: bundleV2.sha256, bundleUrl: 'bundle.bin' }),
      () => bundleV2.buffer,
    ),
    spawnImpl,
    logger: { warn() {}, log() {} },
  });

  try {
    supervisor.start();
    const res = await supervisor.checkForUpdate();
    assert.equal(res.ok, true);
    assert.equal(res.updated, true);
    assert.equal(spawned.length, 2);
    assert.deepEqual(events, [
      'p0:spawn',
      'p0:SIGTERM',
      'p0:SIGKILL',
      'p0:exit',
      'p1:spawn',
    ]);
    await supervisor.stop();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('stale child exit after killWaitMs fallback is ignored and does not trigger false rollback', async () => {
  const root = makeScratchRoot('sup-stale');
  const initialDir = makeInitialDir(root);
  const stateDir = path.join(root, 'state');
  const bundleV2 = makeBundle('0.2.0');
  const spawned = [];

  const spawnImpl = (_execPath, args, opts) => {
    const idx = spawned.length;
    const proc = new EventEmitter();
    proc.args = args;
    proc.cwd = opts.cwd;
    proc.kill = (sig) => {
      // First child hangs past both SIGTERM and SIGKILL fallback
      if (idx > 0) {
        queueMicrotask(() => proc.emit('exit', 0, sig));
      }
    };
    spawned.push(proc);
    return proc;
  };

  const supervisor = createGatewaySupervisor({
    manifestUrl: 'https://hub.example.test/releases/stackchan-gateway/manifest.json',
    currentDir: initialDir,
    stateDir,
    currentVersion: '0.1.0',
    currentSha: '0'.repeat(64),
    pollIntervalMs: 0,
    crashWindowMs: 5000,
    stopTimeoutMs: 20,
    killWaitMs: 25,
    fetchImpl: makeFetchMock(
      () => ({ version: bundleV2.version, sha256: bundleV2.sha256, bundleUrl: 'bundle.bin' }),
      () => bundleV2.buffer,
    ),
    spawnImpl,
    logger: { warn() {}, log() {} },
  });

  try {
    supervisor.start();
    const res = await supervisor.checkForUpdate();
    assert.equal(res.ok, true);
    assert.equal(spawned.length, 2);
    const v2Dir = supervisor.getState().activeDir;

    // Stale child finally exits with non-zero code after replacement is already running
    spawned[0].emit('exit', 1, 'SIGKILL');

    // Replacement must remain active with no rollback and no extra spawn
    assert.equal(spawned.length, 2);
    assert.equal(supervisor.getState().activeDir, v2Dir);
    assert.equal(supervisor.getState().activeSha, bundleV2.sha256);
    assert.equal(supervisor.getState().failedSha, '');
    assert.equal(supervisor.getState().updateStatus.state, 'updated');

    await supervisor.stop();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('active.json persists after surviving crashWindowMs, restores on restart, updates on rollback, and rejects unsafe paths', async () => {
  const root = makeScratchRoot('sup-active');
  const initialDir = makeInitialDir(root);
  const stateDir = path.join(root, 'state');
  const bundleV2 = makeBundle('0.2.0');
  const bundleV3Bad = makeBundle('0.3.0', 'bad');
  let manifest = { version: bundleV2.version, sha256: bundleV2.sha256, bundleUrl: 'bundle.bin' };
  let bundleBuf = bundleV2.buffer;

  const makeSpawn = (list) => (_execPath, args, opts) => {
    const proc = new EventEmitter();
    proc.args = args;
    proc.cwd = opts.cwd;
    proc.kill = (sig) => queueMicrotask(() => proc.emit('exit', 0, sig));
    list.push(proc);
    return proc;
  };

  try {
    // 1. Upgrade to v2 and let it survive crashWindowMs -> active.json written automatically
    const spawned1 = [];
    const sup1 = createGatewaySupervisor({
      manifestUrl: 'https://hub.example.test/releases/stackchan-gateway/manifest.json',
      currentDir: initialDir,
      stateDir,
      currentVersion: '0.1.0',
      currentSha: '0'.repeat(64),
      pollIntervalMs: 0,
      crashWindowMs: 40,
      fetchImpl: makeFetchMock(() => manifest, () => bundleBuf),
      spawnImpl: makeSpawn(spawned1),
      logger: { warn() {}, log() {} },
    });

    sup1.start();
    const upRes = await sup1.checkForUpdate();
    assert.equal(upRes.ok, true);
    const v2Dir = sup1.getState().activeDir;

    const activeJsonPath = path.join(stateDir, 'active.json');
    assert.equal(fs.existsSync(activeJsonPath), false, 'should not persist before crashWindowMs');

    await delay(70);
    assert.equal(fs.existsSync(activeJsonPath), true, 'should persist once healthy after crashWindowMs');
    const persisted = JSON.parse(fs.readFileSync(activeJsonPath, 'utf8'));
    assert.equal(persisted.activeDir, v2Dir);
    assert.equal(persisted.activeSha, bundleV2.sha256);
    assert.equal(persisted.activeVersion, '0.2.0');
    assert.equal(typeof persisted.updatedAt, 'string');
    assert.equal(sup1.getState().pendingUpgrade, false);
    await sup1.stop();

    // 2. Restart supervisor with stale bootstrap initialDir -> restores v2 from active.json
    const spawned2 = [];
    const sup2 = createGatewaySupervisor({
      manifestUrl: 'https://hub.example.test/releases/stackchan-gateway/manifest.json',
      currentDir: initialDir,
      stateDir,
      currentVersion: '0.1.0',
      currentSha: '0'.repeat(64),
      pollIntervalMs: 0,
      crashWindowMs: 5000,
      fetchImpl: makeFetchMock(() => manifest, () => bundleBuf),
      spawnImpl: makeSpawn(spawned2),
      logger: { warn() {}, log() {} },
    });
    assert.equal(sup2.getState().activeDir, v2Dir);
    assert.equal(sup2.getState().activeSha, bundleV2.sha256);
    assert.equal(sup2.getState().activeVersion, '0.2.0');
    sup2.start();
    assert.equal(spawned2[0].cwd, v2Dir);

    // 3. Upgrade to bad v3 -> immediate crash triggers rollback and updates active.json back to v2
    manifest = { version: bundleV3Bad.version, sha256: bundleV3Bad.sha256, bundleUrl: 'bundle.bin' };
    bundleBuf = bundleV3Bad.buffer;
    await sup2.checkForUpdate();
    assert.equal(sup2.getState().activeSha, bundleV3Bad.sha256);
    spawned2[1].emit('exit', 1, null);
    assert.equal(sup2.getState().activeDir, v2Dir);
    assert.equal(sup2.getState().activeSha, bundleV2.sha256);
    assert.equal(sup2.getState().updateStatus.state, 'rolled_back');
    const afterRollback = JSON.parse(fs.readFileSync(activeJsonPath, 'utf8'));
    assert.equal(afterRollback.activeDir, v2Dir);
    assert.equal(afterRollback.activeSha, bundleV2.sha256);
    await sup2.stop();

    // 4. Unsafe active.json path (outside stateDir) is rejected and falls back to initialDir
    fs.writeFileSync(activeJsonPath, JSON.stringify({
      activeDir: initialDir,
      activeSha: bundleV2.sha256,
      activeVersion: '9.9.9',
    }), 'utf8');
    const sup3 = createGatewaySupervisor({
      manifestUrl: '',
      currentDir: initialDir,
      stateDir,
      currentVersion: '0.1.0',
      currentSha: '0'.repeat(64),
      pollIntervalMs: 0,
      spawnImpl: makeSpawn([]),
      logger: { warn() {}, log() {} },
    });
    assert.equal(sup3.getState().activeDir, initialDir);
    assert.equal(sup3.getState().activeVersion, '0.1.0');
    assert.equal(sup3.getState().activeSha, '0'.repeat(64));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('initialCheckDelayMs triggers startup update check and respects disable/stop', async () => {
  const root = makeScratchRoot('sup-initcheck');
  const initialDir = makeInitialDir(root);
  const stateDir = path.join(root, 'state');
  const sha = 'a'.repeat(64);
  const makeSpawn = () => (_execPath, _args, _opts) => {
    const proc = new EventEmitter();
    proc.kill = (sig) => queueMicrotask(() => proc.emit('exit', 0, sig));
    return proc;
  };

  try {
    // Enabled with short initialCheckDelayMs
    const calls1 = [];
    const sup1 = createGatewaySupervisor({
      manifestUrl: 'https://hub.example.test/releases/stackchan-gateway/manifest.json',
      currentDir: initialDir,
      stateDir,
      currentSha: sha,
      pollIntervalMs: 60_000,
      initialCheckDelayMs: 30,
      fetchImpl: makeFetchMock(() => ({ version: '0.1.0', sha256: sha }), () => Buffer.alloc(0), calls1),
      spawnImpl: makeSpawn(),
      logger: { warn() {}, log() {} },
    });
    sup1.start();
    assert.equal(calls1.length, 0);
    await delay(70);
    assert.equal(calls1.length, 1);
    await sup1.stop();

    // Disabled when initialCheckDelayMs is 0 or null
    const calls2 = [];
    const sup2 = createGatewaySupervisor({
      manifestUrl: 'https://hub.example.test/releases/stackchan-gateway/manifest.json',
      currentDir: initialDir,
      stateDir,
      currentSha: sha,
      pollIntervalMs: 60_000,
      initialCheckDelayMs: 0,
      fetchImpl: makeFetchMock(() => ({ version: '0.1.0', sha256: sha }), () => Buffer.alloc(0), calls2),
      spawnImpl: makeSpawn(),
      logger: { warn() {}, log() {} },
    });
    sup2.start();
    await delay(50);
    assert.equal(calls2.length, 0);
    await sup2.stop();

    // Cancelled by stop() before firing
    const calls3 = [];
    const sup3 = createGatewaySupervisor({
      manifestUrl: 'https://hub.example.test/releases/stackchan-gateway/manifest.json',
      currentDir: initialDir,
      stateDir,
      currentSha: sha,
      pollIntervalMs: 60_000,
      initialCheckDelayMs: 60,
      fetchImpl: makeFetchMock(() => ({ version: '0.1.0', sha256: sha }), () => Buffer.alloc(0), calls3),
      spawnImpl: makeSpawn(),
      logger: { warn() {}, log() {} },
    });
    sup3.start();
    await sup3.stop();
    await delay(90);
    assert.equal(calls3.length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('repeated rapid crashes use exponential backoff, reset after crashWindowMs, and call onFatalExit at maxRapidCrashes', async () => {
  const root = makeScratchRoot('sup-backoff');
  const initialDir = makeInitialDir(root);
  const stateDir = path.join(root, 'state');
  const spawned = [];
  const spawnTimes = [];
  const fatalCalls = [];

  const spawnImpl = (_execPath, args, opts) => {
    const proc = new EventEmitter();
    proc.args = args;
    proc.cwd = opts.cwd;
    proc.kill = (sig) => queueMicrotask(() => proc.emit('exit', 0, sig));
    spawned.push(proc);
    spawnTimes.push(Date.now());
    return proc;
  };

  const supervisor = createGatewaySupervisor({
    manifestUrl: '',
    currentDir: initialDir,
    stateDir,
    currentVersion: '0.1.0',
    currentSha: '0'.repeat(64),
    pollIntervalMs: 0,
    crashWindowMs: 120,
    maxRapidCrashes: 4,
    restartBackoffBaseMs: 25,
    restartBackoffMaxMs: 80,
    onFatalExit: (info) => fatalCalls.push(info),
    spawnImpl,
    logger: { warn() {}, error() {} },
  });

  try {
    supervisor.start();
    assert.equal(spawned.length, 1);

    // Trigger 2 rapid crashes -> delays should be ~25ms then ~50ms
    const tCrash1 = Date.now();
    spawned[0].emit('exit', 1, null);
    assert.equal(supervisor.getState().consecutiveRapidCrashes, 1);
    await delay(45);
    assert.equal(spawned.length, 2);
    const gap1 = spawnTimes[1] - tCrash1;
    assert.ok(gap1 >= 18, `expected first backoff >= 18ms, got ${gap1}ms`);

    const tCrash2 = Date.now();
    spawned[1].emit('exit', 1, null);
    assert.equal(supervisor.getState().consecutiveRapidCrashes, 2);
    await delay(75);
    assert.equal(spawned.length, 3);
    const gap2 = spawnTimes[2] - tCrash2;
    assert.ok(gap2 >= 40, `expected second backoff >= 40ms, got ${gap2}ms`);

    // Let child #3 survive crashWindowMs -> consecutiveRapidCrashes resets to 0
    await delay(150);
    assert.equal(supervisor.getState().consecutiveRapidCrashes, 0);

    // Exit child #3 after surviving crashWindowMs -> NOT a rapid crash, spawns child #4
    spawned[2].emit('exit', 1, null);
    assert.equal(supervisor.getState().consecutiveRapidCrashes, 0);
    await delay(45);
    assert.equal(spawned.length, 4);

    // Now trigger maxRapidCrashes (4) consecutive rapid crashes on fresh children
    for (let i = 1; i <= 4; i += 1) {
      const currentProc = spawned[spawned.length - 1];
      currentProc.emit('exit', 1, null);
      assert.equal(supervisor.getState().consecutiveRapidCrashes, i);
      if (i < 4) {
        await delay(110);
        assert.equal(spawned.length, 4 + i);
      }
    }

    // 4th rapid crash must stop restarting and invoke onFatalExit
    assert.equal(fatalCalls.length, 1);
    assert.equal(fatalCalls[0].consecutiveRapidCrashes, 4);
    assert.equal(supervisor.getState().updateStatus.state, 'error');
    assert.match(supervisor.getState().updateStatus.lastError, /4 consecutive times/);

    const countAfterFatal = spawned.length;
    await delay(120);
    assert.equal(spawned.length, countAfterFatal, 'must not spawn after fatal exit');

    await supervisor.stop();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('computeGatewayActivity detects active turns, listening, photos, OTA, homework, werewolf, and idle (#1242)', async () => {
  const { computeGatewayActivity } = await import('../src/supervisorProxy.mjs');
  const idle = computeGatewayActivity({ devices: new Map(), otaDownloads: 0, homeworkActive: false, werewolfActive: false });
  assert.equal(idle.busy, false);
  assert.deepEqual(idle.reasons, []);

  const busy = computeGatewayActivity({
    devices: [{ activeTurnAbort: {}, listening: true, capturingPhotoCount: 1 }],
    otaDownloads: 2,
    homeworkActive: true,
    werewolfActive: true,
  });
  assert.equal(busy.busy, true);
  assert.deepEqual(busy.reasons, ['active_turn', 'listening', 'photo_capture', 'ota_download', 'homework', 'werewolf']);
  assert.equal(busy.connectedDevices, 1);

  for (const playback of [{ replyPlayback: true }, { _speakingNow: true }, { activeStreamSpeaker: {} }]) {
    assert.deepEqual(computeGatewayActivity({ devices: [playback] }).reasons, ['tts_playback']);
  }
  for (const channel of ['dialog', 'alert']) {
    assert.deepEqual(computeGatewayActivity({ audioFocus: { getForeground: () => ({ channel }) } }).reasons, ['audio_focus']);
  }
  const activeConversation = computeGatewayActivity({ devices: [{ id: 'blue' }], listenMode: { getState: () => ({ mode: 'active' }) } });
  assert.equal(activeConversation.busy, true);
  assert.deepEqual(activeConversation.reasons, ['active_conversation']);

  const bgTurn = computeGatewayActivity({ devices: [{ id: 'blue' }], backgroundTurnActive: true });
  assert.equal(bgTurn.busy, true);
  assert.equal(bgTurn.backgroundTurnActive, true);
  assert.deepEqual(bgTurn.reasons, ['background_turn']);

  const { loadConfigFromEnv } = await import('../src/index.mjs');
  const cfg = loadConfigFromEnv({
    STACKCHAN_HOST: '127.0.0.1',
    STACKCHAN_PORT: '0',
    STACKCHAN_EXTERNAL_HOST: '0.0.0.0',
    STACKCHAN_EXTERNAL_PORT: '18790',
  }, {
    networkInterfaces: () => ({ eth0: [{ family: 'IPv4', internal: false, address: '192.168.31.150' }] }),
  });
  assert.equal(cfg.port, 0);
  assert.equal(cfg.externalPort, 18790);
  assert.equal(cfg.lanUrl, 'http://192.168.31.150:18790');
  assert.equal(cfg.gatewayRole, 'relay');
});

test('continuous listening without speech is not gateway activity', async () => {
  const { computeGatewayActivity } = await import('../src/supervisorProxy.mjs');
  for (const mode of ['auto', 'realtime']) {
    const standby = { mode, listening: true, vad: { hasSpeech: () => false }, asrDeferred: true };
    const idle = computeGatewayActivity({ devices: [standby] });
    assert.equal(idle.busy, false, `${mode} standby must not block cutover`);
    assert.equal(idle.connectedDevices, 1, 'the proxy must still preserve the connection');
    for (const [activity, reason] of [
      [{ vad: { hasSpeech: () => true } }, 'listening'],
      [{ asrSession: {}, asrDeferred: false }, 'listening'],
      [{ dialogFocus: { getFocus: () => 'foreground' } }, 'audio_focus'],
      [{ continuationWatch: {} }, 'listening'],
      [{ replyPlayback: {} }, 'tts_playback'],
      [{ activeTurnAbort: {} }, 'active_turn'],
    ]) {
      const state = computeGatewayActivity({ devices: [{ ...standby, ...activity }] });
      assert.equal(state.busy, true, `${mode} must defer unsafe cutover while ${reason}`);
      assert.ok(state.reasons.includes(reason), JSON.stringify(state));
    }
  }
  assert.equal(computeGatewayActivity({ devices: [{ mode: 'manual', listening: true }] }).busy, true);
});

test('createSupervisorEdgeProxy forwards HTTP + WebSocket upgrades, strips spoofed proxy headers, and propagates authenticated peer IP (#1242)', async () => {
  const http = await import('node:http');
  const net = await import('node:net');
  const { createSupervisorEdgeProxy } = await import('../src/supervisorProxy.mjs');
  const { resolveClientRemoteAddress, PROXY_AUTH_HEADER, PROXY_CLIENT_IP_HEADER } = await import('../src/httpSecurity.mjs');
  const { createWebSocketServer, encodeWsFrame } = await import('../src/wsServer.mjs');

  const secret = crypto.randomBytes(32).toString('hex');
  const seenHeaders = [];
  const backend = http.createServer((req, res) => {
    seenHeaders.push({
      url: req.url,
      host: req.headers.host,
      proxyAuth: req.headers[PROXY_AUTH_HEADER],
      clientIp: req.headers[PROXY_CLIENT_IP_HEADER],
      resolvedIp: resolveClientRemoteAddress(req, { proxySecret: secret }),
    });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, backend: 'v1', resolvedIp: resolveClientRemoteAddress(req, { proxySecret: secret }) }));
  });
  const wss = createWebSocketServer({ httpServer: backend, pathMatcher: (p) => p === '/ws', authenticate: () => ({ ok: true }) });
  let wsResolvedIp = '';
  wss.on('connection', (conn) => {
    wsResolvedIp = resolveClientRemoteAddress(conn.req, { proxySecret: secret });
    conn.on('text', (txt) => conn.sendText(`echo:${txt}`));
  });
  await new Promise((r) => backend.listen(0, '127.0.0.1', r));
  const backendPort = backend.address().port;

  const proxy = createSupervisorEdgeProxy({ host: '127.0.0.1', port: 0, proxySecret: secret, targetWaitTimeoutMs: 200, logger: { log() {}, warn() {} } });
  try {
    const addr = await proxy.start();
    const beforeTarget = await fetch(`http://127.0.0.1:${addr.port}/healthz`);
    assert.equal(beforeTarget.status, 503);

    proxy.setTarget({ host: '127.0.0.1', port: backendPort });

    // Attacker tries to spoof x-stackchan-client-ip and x-stackchan-proxy-auth -> proxy strips and injects real loopback IP + real secret
    const res = await fetch(`http://127.0.0.1:${addr.port}/healthz`, {
      headers: {
        [PROXY_AUTH_HEADER]: 'forged-secret',
        [PROXY_CLIENT_IP_HEADER]: '192.168.31.88',
      },
    });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.backend, 'v1');
    assert.equal(seenHeaders[0].proxyAuth, secret);
    assert.notEqual(seenHeaders[0].clientIp, '192.168.31.88');
    assert.match(seenHeaders[0].resolvedIp, /127\.0\.0\.1|::1/);

    // WebSocket upgrade through edge proxy pipes frames cleanly and carries verified peer IP
    const wsReply = await new Promise((resolve, reject) => {
      const sock = net.connect(addr.port, '127.0.0.1');
      let buf = Buffer.alloc(0);
      let upgraded = false;
      sock.on('connect', () => {
        sock.write([
          'GET /ws HTTP/1.1',
          `Host: 127.0.0.1:${addr.port}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}`,
          'Sec-WebSocket-Version: 13',
          `${PROXY_CLIENT_IP_HEADER}: 10.0.0.99`,
          '', '',
        ].join('\r\n'));
      });
      sock.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        if (!upgraded) {
          const end = buf.indexOf('\r\n\r\n');
          if (end === -1) return;
          assert.match(buf.subarray(0, end).toString('utf8'), /^HTTP\/1\.1 101 /);
          upgraded = true;
          buf = buf.subarray(end + 4);
          sock.write(encodeWsFrame(0x1, Buffer.from('ping-rolling', 'utf8'), { masked: true }));
          return;
        }
        if (buf.length >= 2) {
          const len = buf[1] & 0x7f;
          if (buf.length >= 2 + len) {
            const text = buf.subarray(2, 2 + len).toString('utf8');
            sock.destroy();
            resolve(text);
          }
        }
      });
      sock.on('error', reject);
    });
    assert.equal(wsReply, 'echo:ping-rolling');
    assert.match(wsResolvedIp, /127\.0\.0\.1|::1/);
  } finally {
    await proxy.close();
    wss.close();
    await new Promise((r) => backend.close(r));
  }
});

test('createGatewaySupervisor rollingProxy: blue-green pre-warm, 0ms cutover, warmup failure zero-impact rollback, and busy idle-drain deferral (#1242)', async () => {
  const root = makeScratchRoot('sup-rolling');
  const initialDir = makeInitialDir(root, '0.1.0');
  const stateDir = path.join(root, 'state');

  const makeMockChildScript = (tag, { failStartup = false, busyPolls = 0, busyForever = false } = {}) => `
    import http from 'node:http';
    const failStartup = ${JSON.stringify(failStartup)};
    let busyRemaining = ${Number(busyPolls)};
    const busyForever = ${JSON.stringify(busyForever)};
    const standby = process.env.STACKCHAN_ROLLING_STANDBY === '1';
    let activated = !standby;
    if (failStartup) { process.exit(42); }
    const srv = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ tag: ${JSON.stringify(tag)}, activated, pid: process.pid, updateStatus: JSON.parse(process.env.STACKCHAN_UPDATE_STATUS || 'null'), relayLifecycle: JSON.parse(process.env.STACKCHAN_RELAY_LIFECYCLE || 'null') }));
    });
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      process.send?.({ type: 'gateway_ready', host: '127.0.0.1', port, pid: process.pid, standby });
    });
    process.on('message', (msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'query_activity') {
        const busy = busyForever || busyRemaining > 0;
        if (busyRemaining > 0) busyRemaining -= 1;
        process.send?.({ type: 'activity_state', requestId: msg.requestId || '', busy, reasons: busy ? ['active_turn'] : [] });
      } else if (msg.type === 'activate') {
        activated = true;
        process.send?.({ type: 'gateway_activated', pid: process.pid });
      } else if (msg.type === 'drain_and_shutdown') {
        srv.close(() => process.exit(0));
        srv.closeAllConnections?.();
      }
    });
    process.once('SIGTERM', () => { srv.close(() => process.exit(0)); srv.closeAllConnections?.(); });
  `;

  fs.writeFileSync(path.join(initialDir, 'src', 'index.mjs'), makeMockChildScript('v1', { busyPolls: 2 }), 'utf8');

  const packScript = (version, src) => {
    const buf = Buffer.from(JSON.stringify({
      version,
      files: { 'package.json': JSON.stringify({ version }), 'src/index.mjs': src },
    }), 'utf8');
    return { version, buffer: buf, sha256: crypto.createHash('sha256').update(buf).digest('hex') };
  };

  const bBad = packScript('0.2.0-bad', makeMockChildScript('v2-bad', { failStartup: true }));
  const bGood = packScript('0.2.0', makeMockChildScript('v2-good', { busyForever: true }));
  const bV3 = packScript('0.3.0', makeMockChildScript('v3'));

  let curBundle = bBad;
  const supervisor = createGatewaySupervisor({
    manifestUrl: 'https://hub.example.test/releases/stackchan-gateway/manifest.json',
    currentDir: initialDir,
    stateDir,
    currentVersion: '0.1.0',
    currentSha: '0'.repeat(64),
    pollIntervalMs: 0,
    crashWindowMs: 200,
    rollingProxy: true,
    proxyHost: '127.0.0.1',
    proxyPort: 0,
    warmupTimeoutMs: 15_000,
    idleDrainTimeoutMs: 1200,
    idleQuietWindowMs: 60,
    idlePollIntervalMs: 40,
    fetchImpl: makeFetchMock(
      () => ({ version: curBundle.version, sha256: curBundle.sha256, bundleUrl: 'bundle.bin' }),
      () => curBundle.buffer,
    ),
    logger: { log() {}, warn() {}, error() {} },
  });

  try {
    supervisor.start();
    const ready = await supervisor.waitForReady(15_000);
    assert.equal(ready, true);
    const proxyPort = supervisor.getProxyAddress().port;

    const r1 = await (await fetch(`http://127.0.0.1:${proxyPort}/healthz`)).json();
    assert.equal(r1.tag, 'v1');
    assert.equal(r1.activated, true);
    const v1Pid = r1.pid;

    // 1. Failing new release crashes during standby pre-warm -> Blue (v1) stays untouched with SAME pid!
    curBundle = bBad;
    const badRes = await supervisor.checkForUpdate();
    assert.equal(badRes.ok, false);
    assert.equal(badRes.rolledBack, true);
    assert.equal(supervisor.getState().failedSha, bBad.sha256);
    const stillV1 = await (await fetch(`http://127.0.0.1:${proxyPort}/healthz`)).json();
    assert.equal(stillV1.tag, 'v1');
    assert.equal(stillV1.pid, v1Pid, 'Blue process must remain completely untouched when Green fails warmup');

    // 2. Healthy release v2: pre-warms standby Green, waits for Blue's 2 busy polls to drain, activates Green & cuts over!
    curBundle = bGood;
    const upRes = await supervisor.checkForUpdate();
    assert.equal(upRes.ok, true);
    assert.equal(upRes.updated, true);
    assert.equal(upRes.rolling, true);
    assert.equal(supervisor.getState().activeSha, bGood.sha256);

    const r2 = await (await fetch(`http://127.0.0.1:${proxyPort}/healthz`)).json();
    assert.equal(r2.tag, 'v2-good');
    assert.equal(r2.activated, true);
    assert.notEqual(r2.pid, v1Pid);
    assert.equal(r2.updateStatus?.state, 'updated', 'promoted Green child must receive healthy updated status even after prior warmup failure');
    assert.equal(r2.relayLifecycle?.bootReason, 'hot_update', 'promoted Green child must receive hot_update relayLifecycle');
    assert.equal(r2.updateStatus?.lastError, null);
    assert.equal(r2.updateStatus?.failedSha, '');
    assert.equal(supervisor.getState().failedSha, '');
    const v2Pid = r2.pid;
    for (let i = 0; i < 100 && supervisor.getState().retirement?.state !== 'retired'; i += 1) await delay(20);
    assert.equal(supervisor.getState().retirement?.state, 'retired');

    // 3. v2 stays busyForever (e.g. Homework Mode active) -> upgrade to v3 cleanly DEFERS without killing v2!
    curBundle = bV3;
    const deferRes = await supervisor.checkForUpdate();
    assert.equal(deferRes.ok, true);
    assert.equal(deferRes.updated, false);
    assert.equal(deferRes.deferred, true);
    assert.equal(deferRes.reason, 'deferred_busy');
    assert.deepEqual(deferRes.busyReasons, ['active_turn']);
    assert.equal(supervisor.getState().activeSha, bGood.sha256);
    const stillV2 = await (await fetch(`http://127.0.0.1:${proxyPort}/healthz`)).json();
    assert.equal(stillV2.tag, 'v2-good');
    assert.equal(stillV2.pid, v2Pid, 'Busy v2 must remain untouched when rolling upgrade defers');

    // 4. Post-cutover crash within crashWindowMs automatically rolls back edge proxy to previous healthy release!
    const bV4CrashAfterActivate = packScript('0.4.0-postcrash', `
      import http from 'node:http';
      const srv = http.createServer((req, res) => { res.writeHead(200); res.end('ok'); });
      srv.listen(0, '127.0.0.1', () => {
        process.send?.({ type: 'gateway_ready', host: '127.0.0.1', port: srv.address().port, pid: process.pid, standby: true });
      });
      process.on('message', (msg) => {
        if (msg?.type === 'activate') {
          process.send?.({ type: 'gateway_activated', pid: process.pid });
          setTimeout(() => process.exit(77), 30);
        }
      });
    `);
    // Make v2 idle first by upgrading via fresh idle-capable supervisor
    await supervisor.stop();

    const rootRb = makeScratchRoot('sup-rolling-rb');
    const initRb = makeInitialDir(rootRb, '0.1.0');
    fs.writeFileSync(path.join(initRb, 'src', 'index.mjs'), makeMockChildScript('v1-rb'), 'utf8');
    const supRb = createGatewaySupervisor({
      manifestUrl: 'https://hub.example.test/releases/stackchan-gateway/manifest.json',
      currentDir: initRb,
      stateDir: path.join(rootRb, 'state'),
      currentVersion: '0.1.0',
      currentSha: '1'.repeat(64),
      pollIntervalMs: 0,
      crashWindowMs: 2000,
      rollingProxy: true,
      proxyHost: '127.0.0.1',
      proxyPort: 0,
      warmupTimeoutMs: 5000,
      idleDrainTimeoutMs: 1200,
      idleQuietWindowMs: 20,
      idlePollIntervalMs: 20,
      fetchImpl: makeFetchMock(
        () => ({ version: bV4CrashAfterActivate.version, sha256: bV4CrashAfterActivate.sha256, bundleUrl: 'bundle.bin' }),
        () => bV4CrashAfterActivate.buffer,
      ),
      logger: { log() {}, warn() {}, error() {} },
    });
    try {
      supRb.start();
      assert.equal(await supRb.waitForReady(5000), true);
      const rbPort = supRb.getProxyAddress().port;
      const cutRes = await supRb.checkForUpdate();
      assert.equal(cutRes.ok, true);
      assert.equal(cutRes.updated, true);

      // Wait for post-cutover crash + automatic rollback respawn to become ready on edge proxy
      await delay(250);
      assert.equal(await supRb.waitForReady(5000), true);
      assert.equal(supRb.getState().failedSha, bV4CrashAfterActivate.sha256);
      assert.equal(supRb.getState().updateStatus.state, 'rolled_back');
      const rolled = await (await fetch(`http://127.0.0.1:${rbPort}/healthz`)).json();
      assert.equal(rolled.tag, 'v1-rb');
      assert.equal(rolled.relayLifecycle?.bootReason, 'rollback_restart');
      assert.equal(rolled.relayLifecycle?.lastExit?.code, 77);
      await supRb.stop();
    } finally {
      await supRb.stop().catch(() => {});
      fs.rmSync(rootRb, { recursive: true, force: true });
    }
  } finally {
    await supervisor.stop().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('rollingProxy edge-case hardening: pending socket reset/abort, legacy active.json fallback, activate timeout fail-closed, and mid-activate OTA deferral (#1242)', async () => {
  const http = await import('node:http');
  const net = await import('node:net');
  const { createSupervisorEdgeProxy } = await import('../src/supervisorProxy.mjs');

  // 1. Queued WS upgrade reset & queued HTTP disconnect during target===null must neither crash nor leak upstream requests
  let backendHits = 0;
  const backend = http.createServer((_req, res) => { backendHits += 1; res.writeHead(200); res.end('ok'); });
  await new Promise((r) => backend.listen(0, '127.0.0.1', r));
  const proxy = createSupervisorEdgeProxy({ host: '127.0.0.1', port: 0, proxySecret: crypto.randomBytes(32).toString('hex'), targetWaitTimeoutMs: 1500, logger: { log() {}, warn() {} } });
  try {
    const addr = await proxy.start();
    // Send WS upgrade while target is null, then hard-reset (RST) client socket
    await new Promise((resolve) => {
      const sock = net.connect(addr.port, '127.0.0.1');
      sock.on('connect', () => {
        sock.write(`GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${addr.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
        setTimeout(() => { sock.resetAndDestroy(); resolve(); }, 30);
      });
    });
    // Send HTTP request while target is null, then abort before setTarget
    const ac = new AbortController();
    const abortedHttp = fetch(`http://127.0.0.1:${addr.port}/healthz`, { signal: ac.signal }).catch(() => null);
    await delay(30);
    ac.abort();
    await abortedHttp;
    await delay(30);

    // Now setTarget: neither aborted request should reach backend and activeHttpRequests must stay 0
    proxy.setTarget({ host: '127.0.0.1', port: backend.address().port });
    await delay(40);
    assert.equal(backendHits, 0, 'aborted queued HTTP request must not be forwarded to backend');
    assert.equal(proxy.getStats().activeHttpRequests, 0);
  } finally {
    await proxy.close();
    await new Promise((r) => backend.close(r));
  }

  // 2. Legacy pre-#1242 active.json (without gateway_ready) is skipped in favor of rolling-capable currentDir (zero 503 deadlock)
  const root = makeScratchRoot('sup-legacy-compat');
  try {
    const stateDir = path.join(root, 'state');
    const legacyDir = path.join(stateDir, 'releases', 'aaaaaaaaaaaa');
    fs.mkdirSync(path.join(legacyDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(legacyDir, 'package.json'), JSON.stringify({ version: '0.1.0' }), 'utf8');
    fs.writeFileSync(path.join(legacyDir, 'src', 'index.mjs'), '// legacy pre-rolling release\n', 'utf8');
    fs.writeFileSync(path.join(stateDir, 'active.json'), JSON.stringify({
      activeDir: legacyDir,
      activeSha: 'a'.repeat(64),
      activeVersion: '0.1.0',
    }), 'utf8');

    const modernCurrentDir = makeInitialDir(root, '0.1.0');
    fs.writeFileSync(path.join(modernCurrentDir, 'src', 'index.mjs'), `
      import http from 'node:http';
      const srv = http.createServer((_req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ modern: true })); });
      srv.listen(0, '127.0.0.1', () => { process.send?.({ type: 'gateway_ready', host: '127.0.0.1', port: srv.address().port }); });
      process.on('message', (m) => { if (m?.type === 'drain_and_shutdown') { srv.close(() => process.exit(0)); srv.closeAllConnections?.(); } });
    `, 'utf8');

    const supCompat = createGatewaySupervisor({
      manifestUrl: '',
      currentDir: modernCurrentDir,
      stateDir,
      rollingProxy: true,
      proxyHost: '127.0.0.1',
      proxyPort: 0,
      logger: { log() {}, warn() {}, error() {} },
    });
    try {
      supCompat.start();
      assert.equal(await supCompat.waitForReady(5000), true);
      assert.equal(supCompat.getState().activeDir, modernCurrentDir);
      const res = await (await fetch(`http://127.0.0.1:${supCompat.getProxyAddress().port}/healthz`)).json();
      assert.equal(res.modern, true);
      await supCompat.stop();
    } finally {
      await supCompat.stop().catch(() => {});
    }

    // 3. Wedged Green that never replies gateway_activated fails CLOSED (never promoted, Blue untouched)
    const rootAct = makeScratchRoot('sup-act-timeout');
    const initAct = makeInitialDir(rootAct, '0.1.0');
    fs.writeFileSync(path.join(initAct, 'src', 'index.mjs'), `
      import http from 'node:http';
      const srv = http.createServer((_req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ver: 'blue', pid: process.pid })); });
      srv.listen(0, '127.0.0.1', () => { process.send?.({ type: 'gateway_ready', host: '127.0.0.1', port: srv.address().port }); });
      process.on('message', (m) => {
        if (m?.type === 'query_activity') process.send?.({ type: 'activity_state', requestId: m.requestId, busy: false, reasons: [] });
        else if (m?.type === 'drain_and_shutdown') { srv.close(() => process.exit(0)); srv.closeAllConnections?.(); }
      });
    `, 'utf8');
    const wedgedBuf = Buffer.from(JSON.stringify({
      version: '0.2.0-wedged',
      files: {
        'package.json': JSON.stringify({ version: '0.2.0-wedged' }),
        'src/index.mjs': `
          import http from 'node:http';
          const srv = http.createServer((_req, res) => { res.writeHead(200); res.end('ok'); });
          srv.listen(0, '127.0.0.1', () => { process.send?.({ type: 'gateway_ready', host: '127.0.0.1', port: srv.address().port }); });
          // Intentionally ignores 'activate' IPC to simulate wedged standby
          process.once('SIGTERM', () => { srv.close(() => process.exit(0)); srv.closeAllConnections?.(); });
        `,
      },
    }), 'utf8');
    const wedgedSha = crypto.createHash('sha256').update(wedgedBuf).digest('hex');

    const supWedged = createGatewaySupervisor({
      manifestUrl: 'https://hub.example.test/releases/stackchan-gateway/manifest.json',
      currentDir: initAct,
      stateDir: path.join(rootAct, 'state'),
      currentSha: '2'.repeat(64),
      pollIntervalMs: 0,
      rollingProxy: true,
      proxyHost: '127.0.0.1',
      proxyPort: 0,
      activateTimeoutMs: 150,
      idleQuietWindowMs: 20,
      idlePollIntervalMs: 20,
      fetchImpl: makeFetchMock(
        () => ({ version: '0.2.0-wedged', sha256: wedgedSha, bundleUrl: 'bundle.bin' }),
        () => wedgedBuf,
      ),
      logger: { log() {}, warn() {}, error() {} },
    });
    try {
      supWedged.start();
      assert.equal(await supWedged.waitForReady(5000), true);
      const blueBefore = await (await fetch(`http://127.0.0.1:${supWedged.getProxyAddress().port}/healthz`)).json();
      const res = await supWedged.checkForUpdate();
      assert.equal(res.ok, false);
      assert.equal(res.rolledBack, true);
      assert.equal(supWedged.getState().failedSha, wedgedSha);
      const blueAfter = await (await fetch(`http://127.0.0.1:${supWedged.getProxyAddress().port}/healthz`)).json();
      assert.equal(blueAfter.pid, blueBefore.pid, 'Blue must stay live when Green activate times out');
      await supWedged.stop();
    } finally {
      await supWedged.stop().catch(() => {});
      fs.rmSync(rootAct, { recursive: true, force: true });
    }

    // 4. Mid-activate OTA download on Blue defers cutover cleanly and does not wedge future upgrades
    const rootOta = makeScratchRoot('sup-mid-ota');
    const initOta = makeInitialDir(rootOta, '0.1.0');
    fs.writeFileSync(path.join(initOta, 'src', 'index.mjs'), '// mock ota\n// gateway_ready\n', 'utf8');
    const otaNextBuf = Buffer.from(JSON.stringify({
      version: '0.2.0-ota',
      files: { 'package.json': JSON.stringify({ version: '0.2.0-ota' }), 'src/index.mjs': '// gateway_ready\n' },
    }), 'utf8');
    const otaNextSha = crypto.createHash('sha256').update(otaNextBuf).digest('hex');
    const mockProcs = [];
    let simulateMidActivateOta = true;
    const mockSpawn = (_exec, _args, opts) => {
      const idx = mockProcs.length;
      const proc = new EventEmitter();
      proc.exitCode = null;
      proc.signalCode = null;
      proc.send = (msg) => {
        if (msg?.type === 'query_activity') {
          queueMicrotask(() => proc.emit('message', { type: 'activity_state', requestId: msg.requestId, busy: false, reasons: [] }));
        } else if (msg?.type === 'activate') {
          if (simulateMidActivateOta) {
            simulateMidActivateOta = false;
            mockProcs[0].emit('message', { type: 'ota_transfer_state', activeDownloads: 1 });
          }
          queueMicrotask(() => proc.emit('message', { type: 'gateway_activated' }));
        } else if (msg?.type === 'drain_and_shutdown') {
          queueMicrotask(() => { proc.exitCode = 0; proc.emit('exit', 0, null); });
        }
      };
      proc.kill = (sig) => queueMicrotask(() => { proc.exitCode = 0; proc.emit('exit', 0, sig); });
      mockProcs.push(proc);
      queueMicrotask(() => proc.emit('message', { type: 'gateway_ready', host: '127.0.0.1', port: 41000 + idx }));
      return proc;
    };
    const supOta = createGatewaySupervisor({
      manifestUrl: 'https://hub.example.test/releases/stackchan-gateway/manifest.json',
      currentDir: initOta,
      stateDir: path.join(rootOta, 'state'),
      currentSha: '3'.repeat(64),
      pollIntervalMs: 0,
      rollingProxy: true,
      proxyHost: '127.0.0.1',
      proxyPort: 0,
      idleQuietWindowMs: 0,
      idlePollIntervalMs: 10,
      healthProbeImpl: async () => ({ ok: true }),
      fetchImpl: makeFetchMock(() => ({ version: '0.2.0-ota', sha256: otaNextSha, bundleUrl: 'bundle.bin' }), () => otaNextBuf),
      spawnImpl: mockSpawn,
      logger: { log() {}, warn() {}, error() {} },
    });
    try {
      supOta.start();
      assert.equal(await supOta.waitForReady(3000), true);
      const firstAttempt = await supOta.checkForUpdate();
      assert.equal(firstAttempt.ok, true);
      assert.equal(firstAttempt.deferred, true);
      assert.deepEqual(firstAttempt.busyReasons, ['ota_download']);

      // Once OTA completes on Blue, next update cuts over cleanly
      mockProcs[0].emit('message', { type: 'ota_transfer_state', activeDownloads: 0 });
      const secondAttempt = await supOta.checkForUpdate();
      assert.equal(secondAttempt.ok, true);
      assert.equal(secondAttempt.updated, true);
      assert.equal(supOta.getState().activeSha, otaNextSha);

      // 5. Legacy bundle without gateway_ready is rejected by checkForUpdate() WITHOUT spawning it
      const legacyBuf = Buffer.from(JSON.stringify({
        version: '0.0.9-legacy',
        files: { 'package.json': JSON.stringify({ version: '0.0.9-legacy' }), 'src/index.mjs': '// legacy without rolling IPC\n' },
      }), 'utf8');
      const legacySha = crypto.createHash('sha256').update(legacyBuf).digest('hex');
      const spawnCountBefore = mockProcs.length;
      const supLegacyDl = createGatewaySupervisor({
        manifestUrl: 'https://hub.example.test/releases/stackchan-gateway/manifest.json',
        currentDir: initOta,
        stateDir: path.join(rootOta, 'state-legacy-dl'),
        currentSha: '4'.repeat(64),
        pollIntervalMs: 0,
        rollingProxy: true,
        proxyHost: '127.0.0.1',
        proxyPort: 0,
        healthProbeImpl: async () => ({ ok: true }),
        fetchImpl: makeFetchMock(() => ({ version: '0.0.9-legacy', sha256: legacySha, bundleUrl: 'bundle.bin' }), () => legacyBuf),
        spawnImpl: mockSpawn,
        logger: { log() {}, warn() {}, error() {} },
      });
      try {
        supLegacyDl.start();
        assert.equal(await supLegacyDl.waitForReady(3000), true);
        const spawnsAfterBoot = mockProcs.length;
        assert.equal(spawnsAfterBoot, spawnCountBefore + 1);
        const legacyRes = await supLegacyDl.checkForUpdate();
        assert.equal(legacyRes.ok, false);
        assert.equal(legacyRes.rolledBack, true);
        assert.equal(legacyRes.failedSha, legacySha);
        assert.equal(mockProcs.length, spawnsAfterBoot, 'incompatible legacy bundle must NEVER be spawned under rollingProxy');
        await supLegacyDl.stop();
      } finally {
        await supLegacyDl.stop().catch(() => {});
      }

      await supOta.stop();
    } finally {
      await supOta.stop().catch(() => {});
      fs.rmSync(rootOta, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('supervisor IPC shutdown, retirement, rollback reclaim, and activity probes handle closed/closing IPC channels without uncaught ERR_IPC_CHANNEL_CLOSED', async () => {
  const { createGatewayRetirement, queryGatewayActivity } = await import('../src/supervisorDrain.mjs');
  const makeIpcErr = () => Object.assign(new Error('Channel closed'), { code: 'ERR_IPC_CHANNEL_CLOSED' });

  for (const mode of ['already_closed', 'async_close']) {
    const root = makeScratchRoot(`sup-ipc-${mode}`);
    const initialDir = makeInitialDir(root);
    fs.writeFileSync(path.join(initialDir, 'src', 'index.mjs'), '// gateway_ready\n', 'utf8');
    const kills = [];
    const warnings = [];
    let sendCalls = 0;
    let procRef = null;
    const supervisor = createGatewaySupervisor({
      manifestUrl: '',
      currentDir: initialDir,
      stateDir: path.join(root, 'state'),
      rollingProxy: true,
      proxyHost: '127.0.0.1',
      proxyPort: 0,
      stopTimeoutMs: 500,
      spawnImpl: () => {
        const proc = new EventEmitter();
        proc.exitCode = null;
        proc.signalCode = null;
        proc.connected = mode !== 'already_closed';
        proc.send = (_msg, cb) => {
          sendCalls += 1;
          if (typeof cb === 'function') queueMicrotask(() => cb(makeIpcErr()));
          return false;
        };
        proc.kill = (sig) => {
          kills.push(sig);
          queueMicrotask(() => { proc.exitCode = 0; proc.emit('exit', 0, sig); });
        };
        procRef = proc;
        queueMicrotask(() => proc.emit('message', { type: 'gateway_ready', host: '127.0.0.1', port: 41999 }));
        return proc;
      },
      logger: { log() {}, warn: (m) => warnings.push(String(m)), error() {} },
    });
    try {
      supervisor.start();
      assert.equal(await supervisor.waitForReady(3000), true);
      const act = await queryGatewayActivity(procRef, { timeoutMs: 200 });
      assert.equal(act.supported, false);
      await supervisor.stop();
      assert.equal(kills.includes('SIGTERM'), true, `${mode}: must fall back to SIGTERM`);
      if (mode === 'already_closed') assert.equal(sendCalls, 0, 'closed IPC must not call proc.send');

      // Exercise begin_retirement IPC guard directly
      const retireWarnings = [];
      let retireSendCalls = 0;
      const retireProc = new EventEmitter();
      retireProc.exitCode = null;
      retireProc.signalCode = null;
      retireProc.connected = mode !== 'already_closed';
      retireProc.send = (_msg, cb) => {
        retireSendCalls += 1;
        if (typeof cb === 'function') queueMicrotask(() => cb(makeIpcErr()));
        return false;
      };
      retireProc.kill = () => { retireProc.exitCode = 0; retireProc.emit('exit', 0, 'SIGTERM'); };
      const retirement = createGatewayRetirement({
        logger: { log() {}, warn: (m) => retireWarnings.push(String(m)) },
        stopProc: async (p) => p.kill('SIGTERM'),
        queryActivity: async () => ({ supported: true, busy: false, reasons: [], connectedDevices: 1 }),
        getConnectedCount: () => 1,
        timeoutMs: 5000,
        pollIntervalMs: 1000,
        policy: 'preserve',
      });
      retirement.start(retireProc, 42001, { releaseDir: initialDir, sha: '0'.repeat(64) });
      await delay(20);
      if (mode === 'already_closed') assert.equal(retireSendCalls, 0, 'closed retirement IPC must not call proc.send');
      else assert.ok(retireWarnings.some((w) => w.includes('retirement IPC failed')), 'async_close retirement error must be warned, not uncaught');
      await retirement.stop();
    } finally {
      await supervisor.stop().catch(() => {});
      fs.rmSync(root, { recursive: true, force: true });
    }

    // Exercise crash-window rollback reclaim activate IPC guard when reclaimed Blue child IPC is closed/closing
    const rbRoot = makeScratchRoot(`sup-reclaim-ipc-${mode}`);
    const rbInit = makeInitialDir(rbRoot, '0.1.0');
    fs.writeFileSync(path.join(rbInit, 'src', 'index.mjs'), '// gateway_ready\n', 'utf8');
    const badBuf = Buffer.from(JSON.stringify({
      version: '0.2.0-crash',
      files: { 'package.json': JSON.stringify({ version: '0.2.0-crash' }), 'src/index.mjs': '// gateway_ready\n' },
    }), 'utf8');
    const badSha = crypto.createHash('sha256').update(badBuf).digest('hex');
    const rbWarnings = [];
    const rbProcs = [];
    let blueActivateAttempts = 0;
    const rbSup = createGatewaySupervisor({
      manifestUrl: 'https://hub.example.test/releases/stackchan-gateway/manifest.json',
      currentDir: rbInit,
      stateDir: path.join(rbRoot, 'state'),
      currentSha: '5'.repeat(64),
      pollIntervalMs: 0,
      crashWindowMs: 5000,
      rollingProxy: true,
      proxyHost: '127.0.0.1',
      proxyPort: 0,
      retireTimeoutMs: 5000,
      retirePolicy: 'preserve',
      idleQuietWindowMs: 0,
      idlePollIntervalMs: 10,
      healthProbeImpl: async () => ({ ok: true }),
      fetchImpl: makeFetchMock(() => ({ version: '0.2.0-crash', sha256: badSha, bundleUrl: 'bundle.bin' }), () => badBuf),
      spawnImpl: () => {
        const idx = rbProcs.length;
        const proc = new EventEmitter();
        proc.exitCode = null;
        proc.signalCode = null;
        proc.connected = true;
        proc.send = (msg, cb) => {
          if (idx === 0 && msg?.type === 'query_activity') {
            queueMicrotask(() => proc.emit('message', { type: 'activity_state', requestId: msg.requestId, busy: false, reasons: [], connectedDevices: 1 }));
          } else if (idx === 0 && msg?.type === 'begin_retirement') {
            if (mode === 'already_closed') proc.connected = false;
          } else if (idx === 0 && msg?.type === 'activate') {
            blueActivateAttempts += 1;
            if (typeof cb === 'function') queueMicrotask(() => cb(makeIpcErr()));
            return false;
          } else if (idx === 0 && msg?.type === 'rolling_state') {
            if (mode === 'async_close' && typeof cb === 'function') queueMicrotask(() => cb(makeIpcErr()));
          } else if (idx === 1 && msg?.type === 'activate') {
            queueMicrotask(() => proc.emit('message', { type: 'gateway_activated' }));
          } else if (msg?.type === 'drain_and_shutdown') {
            queueMicrotask(() => { proc.exitCode = 0; proc.emit('exit', 0, null); });
          }
          return true;
        };
        proc.kill = (sig) => queueMicrotask(() => { proc.exitCode = 0; proc.emit('exit', 0, sig); });
        rbProcs.push(proc);
        queueMicrotask(() => proc.emit('message', { type: 'gateway_ready', host: '127.0.0.1', port: 42100 + idx }));
        return proc;
      },
      logger: { log() {}, warn: (m) => rbWarnings.push(String(m)), error() {} },
    });
    try {
      rbSup.start();
      assert.equal(await rbSup.waitForReady(3000), true);
      const cutover = await rbSup.checkForUpdate();
      assert.equal(cutover.updated, true);
      assert.equal(rbProcs.length, 2);
      // Crash Green inside crashWindowMs -> triggers rollback reclaim of live Blue
      rbProcs[1].exitCode = 77;
      rbProcs[1].emit('exit', 77, null);
      await delay(40);
      assert.equal(rbSup.getState().updateStatus.state, 'rolled_back');
      assert.equal(rbProcs.length, 2, 'reclaimed Blue without spawning duplicate');
      if (mode === 'already_closed') assert.equal(blueActivateAttempts, 0, 'closed reclaimed Blue must not call child.send');
      else assert.ok(rbWarnings.some((w) => w.includes('rollback reactivate IPC failed')), 'async_close rollback reactivate must warn cleanly');
    } finally {
      await rbSup.stop().catch(() => {});
      fs.rmSync(rbRoot, { recursive: true, force: true });
    }
  }
});

test('createGatewaySupervisor enforces Ed25519 signature, monotonic seq anti-rollback, and ETag/304 (#1293)', async () => {
  const { generateEd25519Keypair, signManifestBytes } = await import('../src/releaseSignature.mjs');
  const root = makeScratchRoot('sup-signed');
  const initialDir = makeInitialDir(root, '0.1.0');
  const stateDir = path.join(root, 'state');
  const kp = generateEd25519Keypair();
  const b1 = makeBundle('0.2.0');
  const bOld = makeBundle('0.1.9');
  const mkSigned = (b, seq, etag) => {
    const raw = Buffer.from(`${JSON.stringify({ seq, version: b.version, sha256: b.sha256, bytes: b.buffer.length, bundleUrl: 'bundle.bin' }, null, 2)}\n`, 'utf8');
    return { raw, sig: signManifestBytes(raw, kp.privateKeyPem).sigText, buf: b.buffer, etag };
  };
  const r1 = mkSigned(b1, 100, '"gw-100"');
  const rOld = mkSigned(bOld, 90, '"gw-90"');
  let active = r1;
  let corruptSig = false;
  let sigHits = 0;

  const sup = createGatewaySupervisor({
    manifestUrl: 'https://hub.example.test/releases/stackchan-gateway/manifest.json',
    currentDir: initialDir,
    stateDir,
    pollIntervalMs: 0,
    crashWindowMs: 20,
    releasePublicKeys: [kp.publicKeyBase64],
    pruneDelayMs: 0,
    fetchImpl: async (url, init = {}) => {
      const s = String(url);
      if (s.endsWith('manifest.json')) {
        if (init.headers?.['If-None-Match'] === active.etag) {
          return { ok: false, status: 304, headers: { get: (k) => (k.toLowerCase() === 'etag' ? active.etag : null) } };
        }
        return {
          ok: true,
          status: 200,
          headers: { get: (k) => (k.toLowerCase() === 'etag' ? active.etag : null) },
          arrayBuffer: async () => active.raw,
        };
      }
      if (s.endsWith('manifest.sig')) {
        sigHits += 1;
        return { ok: true, status: 200, text: async () => (corruptSig ? 'bad' : active.sig) };
      }
      return { ok: true, status: 200, arrayBuffer: async () => active.buf };
    },
    spawnImpl: () => {
      const proc = new EventEmitter();
      proc.exitCode = null; proc.signalCode = null;
      proc.kill = (sig) => queueMicrotask(() => { proc.exitCode = 0; proc.emit('exit', 0, sig); });
      return proc;
    },
    logger: { log() {}, warn() {}, error() {} },
  });

  try {
    sup.start();
    corruptSig = true;
    const bad = await sup.checkForUpdate();
    assert.equal(bad.ok, false);
    assert.equal(bad.reason, 'signature-invalid');

    corruptSig = false;
    const ok = await sup.checkForUpdate();
    assert.equal(ok.ok, true);
    assert.equal(ok.updated, true);
    assert.equal(sup.getState().acceptedSeq, 100);
    await delay(40);
    const persisted = JSON.parse(fs.readFileSync(path.join(stateDir, 'active.json'), 'utf8'));
    assert.equal(persisted.acceptedSeq, 100);

    const beforeSig = sigHits;
    const res304 = await sup.checkForUpdate();
    assert.equal(res304.notModified, true);
    assert.equal(sigHits, beforeSig);

    active = rOld;
    const rb = await sup.checkForUpdate();
    assert.equal(rb.ok, false);
    assert.equal(rb.reason, 'rollback-detected');

    // HTTP 503 on manifest must NOT corrupt signatureStatus to numeric 503, while 404 manifest.sig sets 'signature-missing'
    let failMode = 'http503';
    const supErr = createGatewaySupervisor({
      manifestUrl: 'https://hub.example.test/releases/stackchan-gateway/manifest.json',
      currentDir: initialDir,
      stateDir: path.join(root, 'state-err'),
      pollIntervalMs: 0,
      releasePublicKeys: [kp.publicKeyBase64],
      fetchImpl: async (url) => {
        if (failMode === 'http503') return { ok: false, status: 503 };
        if (String(url).endsWith('manifest.json')) return { ok: true, status: 200, arrayBuffer: async () => r1.raw };
        return { ok: false, status: 404 };
      },
      spawnImpl: () => {
        const proc = new EventEmitter();
        proc.exitCode = null; proc.signalCode = null;
        proc.kill = (sig) => queueMicrotask(() => { proc.exitCode = 0; proc.emit('exit', 0, sig); });
        return proc;
      },
      logger: { log() {}, warn() {}, error() {} },
    });
    try {
      supErr.start();
      await supErr.checkForUpdate();
      assert.equal(supErr.getState().updateStatus.signatureStatus, 'pinned');
      failMode = 'sig404';
      const missingRes = await supErr.checkForUpdate();
      assert.equal(missingRes.reason, 'signature-missing');
      assert.equal(supErr.getState().updateStatus.signatureStatus, 'signature-missing');
    } finally {
      await supErr.stop().catch(() => {});
    }

    // Delayed prune on commitPendingUpgrade preserves committed previousDir even when an intermediate failed dir is newer
    const pruneRoot = makeScratchRoot('sup-prune-keep');
    const pruneState = path.join(pruneRoot, 'state');
    const relsDir = path.join(pruneState, 'releases');
    const rPrevDir = path.join(relsDir, 'r-prev');
    const rStaleDir = path.join(relsDir, 'r-stale');
    fs.mkdirSync(path.join(rPrevDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(rPrevDir, 'package.json'), JSON.stringify({ version: '0.1.0' }));
    fs.writeFileSync(path.join(rPrevDir, 'src', 'index.mjs'), '// prev\n');
    fs.mkdirSync(rStaleDir, { recursive: true });
    fs.writeFileSync(path.join(rStaleDir, 'marker'), 'stale');
    const oldDt = new Date(1000_000);
    const midDt = new Date(2000_000);
    fs.utimesSync(rPrevDir, oldDt, oldDt);
    fs.utimesSync(rStaleDir, midDt, midDt);
    const supPrune = createGatewaySupervisor({
      manifestUrl: 'https://hub.example.test/releases/stackchan-gateway/manifest.json',
      currentDir: rPrevDir,
      stateDir: pruneState,
      currentSha: '1'.repeat(64),
      pollIntervalMs: 0,
      crashWindowMs: 20,
      pruneDelayMs: 0,
      fetchImpl: makeFetchMock(() => ({ seq: 200, version: b1.version, sha256: b1.sha256, bytes: b1.buffer.length, bundleUrl: 'bundle.bin' }), () => b1.buffer),
      spawnImpl: () => {
        const proc = new EventEmitter();
        proc.exitCode = null; proc.signalCode = null;
        proc.kill = (sig) => queueMicrotask(() => { proc.exitCode = 0; proc.emit('exit', 0, sig); });
        return proc;
      },
      logger: { log() {}, warn() {}, error() {} },
    });
    try {
      supPrune.start();
      const up = await supPrune.checkForUpdate();
      assert.equal(up.updated, true);
      await delay(50);
      assert.equal(fs.existsSync(rPrevDir), true, 'committed previous release dir must be preserved during prune');
      assert.equal(fs.existsSync(up.activeDir), true, 'active release dir must be preserved');
    } finally {
      await supPrune.stop().catch(() => {});
      fs.rmSync(pruneRoot, { recursive: true, force: true });
    }
  } finally {
    await sup.stop().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  }
});

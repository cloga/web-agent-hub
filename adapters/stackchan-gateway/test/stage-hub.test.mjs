import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
  STAGE_KINDS,
  STAGE_CONTROLS,
  isSafeStageMediaUrl,
  parseStageVoiceControl,
  projectWerewolfStageView,
  createStageHub,
} from '../src/stageHub.mjs';
import {
  STAGE_CSP,
  renderStageHtml,
  renderStageCss,
  renderStageJs,
} from '../src/stagePage.mjs';
import { checkStageRequestAuth, createStageSessionCookie, verifyStageSessionCookie } from '../src/httpHelpers.mjs';
import { createLanPresenceProbe } from '../src/lanPresence.mjs';
import { createStackChanGateway } from '../src/gateway.mjs';

function makeMockConn() {
  const conn = new EventEmitter();
  conn.readyState = 'open';
  conn.sent = [];
  conn.closed = false;
  conn.sendJson = (payload) => {
    conn.sent.push(payload);
    return true;
  };
  conn.close = () => {
    conn.closed = true;
    conn.readyState = 'closed';
    conn.emit('close');
  };
  return conn;
}

function makeWerewolfGame(overrides = {}) {
  return {
    gameId: 'ww_stage_1',
    phase: 'day_discuss',
    round: 2,
    revision: 7,
    paused: false,
    isHumanTurn: true,
    mySeatId: 'seat_1',
    seats: [
      { seatId: 'seat_1', seatNumber: 1, label: '1号玩家', alive: true, eliminatedRound: null, role: 'seer' },
      { seatId: 'seat_2', seatNumber: 2, label: '2号玩家', alive: false, eliminatedRound: 1, role: 'villager' },
      { seatId: 'seat_3', seatNumber: 3, label: '3号玩家', alive: true, eliminatedRound: null, role: 'werewolf' },
    ],
    allowedActions: {
      action: 'vote',
      validTargets: [{ seatId: 'seat_3', seatNumber: 3, label: '3号玩家' }],
      canSave: false,
      canPoison: false,
      canSkip: false,
      secretHint: 'should-not-leak',
    },
    channels: {
      public: [
        { id: 'p1', kind: 'moderator', text: 'msg 1' },
        { id: 'p2', kind: 'speech', seatId: 'seat_1', text: 'msg 2' },
        { id: 'p3', kind: 'speech', seatId: 'seat_2', text: 'msg 3' },
        { id: 'p4', kind: 'speech', seatId: 'seat_3', text: 'msg 4' },
        { id: 'p5', kind: 'moderator', text: 'msg 5' },
        { id: 'p6', kind: 'speech', seatId: 'seat_1', text: 'msg 6' },
        { id: 'p7', kind: 'speech', seatId: 'seat_3', text: 'msg 7' },
      ],
      wolf_private: [{ id: 'w1', kind: 'speech', seatId: 'seat_3', text: 'WOLF_SECRET_KILL' }],
      role_private: [{ id: 'r1', kind: 'moderator', text: 'SEER_SECRET_CHECK' }],
      god_log: [{ id: 'g1', kind: 'moderator', text: 'GOD_LOG_ALL_ROLES' }],
    },
    ...overrides,
  };
}

describe('stageHub helpers', () => {
  it('exposes frozen stage kinds and controls', () => {
    assert.deepEqual(STAGE_KINDS, ['idle', 'subtitle', 'video', 'image', 'markdown', 'werewolf', 'camera', 'homework', 'music']);
    assert.deepEqual(STAGE_CONTROLS, ['pause', 'resume', 'mute', 'unmute', 'clear', 'camera_on', 'camera_off']);
    assert.equal(Object.isFrozen(STAGE_KINDS), true);
    assert.equal(Object.isFrozen(STAGE_CONTROLS), true);
  });

  it('validates safe stage media URLs and blocks unsafe schemes or traversal', () => {
    assert.equal(isSafeStageMediaUrl('https://cdn.example.test/demo.mp4'), true);
    assert.equal(isSafeStageMediaUrl('http://192.168.1.20:8080/clip.webm'), true);
    assert.equal(isSafeStageMediaUrl('/stage/media/demo.mp4'), true);
    assert.equal(isSafeStageMediaUrl('/stage/media/clip_01-hd.webp'), true);

    assert.equal(isSafeStageMediaUrl('javascript:alert(1)'), false);
    assert.equal(isSafeStageMediaUrl('data:image/png;base64,AAAA'), false);
    assert.equal(isSafeStageMediaUrl('file:///etc/passwd'), false);
    assert.equal(isSafeStageMediaUrl('vbscript:msgbox(1)'), false);
    assert.equal(isSafeStageMediaUrl('/stage/media/../secret'), false);
    assert.equal(isSafeStageMediaUrl('/stage/media/sub/demo.mp4'), false);
    assert.equal(isSafeStageMediaUrl('/stage/media/demo.mp4?x=1'), false);
    assert.equal(isSafeStageMediaUrl(['', '', 'evil.example', 'demo.mp4'].join('/')), false);
    assert.equal(isSafeStageMediaUrl(['https://example.test/a', 'b.mp4'].join('\\')), false);
    assert.equal(isSafeStageMediaUrl(''), false);
    assert.equal(isSafeStageMediaUrl('https://example.test/\nfoo'), false);
    assert.equal(isSafeStageMediaUrl(null), false);
  });

  it('parses Chinese and English stage voice control commands', () => {
    assert.deepEqual(parseStageVoiceControl('暂停视频'), { matched: true, action: 'pause' });
    assert.deepEqual(parseStageVoiceControl('暂停播放'), { matched: true, action: 'pause' });
    assert.deepEqual(parseStageVoiceControl('Pause Video'), { matched: true, action: 'pause' });

    assert.deepEqual(parseStageVoiceControl('继续播放'), { matched: true, action: 'resume' });
    assert.deepEqual(parseStageVoiceControl('恢复播放'), { matched: true, action: 'resume' });
    assert.deepEqual(parseStageVoiceControl('resume video'), { matched: true, action: 'resume' });

    assert.deepEqual(parseStageVoiceControl('副屏静音'), { matched: true, action: 'mute' });
    assert.deepEqual(parseStageVoiceControl('静音视频'), { matched: true, action: 'mute' });
    assert.deepEqual(parseStageVoiceControl('mute stage'), { matched: true, action: 'mute' });

    assert.deepEqual(parseStageVoiceControl('取消静音'), { matched: true, action: 'unmute' });
    assert.deepEqual(parseStageVoiceControl('打开声音'), { matched: true, action: 'unmute' });
    assert.deepEqual(parseStageVoiceControl('unmute stage'), { matched: true, action: 'unmute' });

    assert.deepEqual(parseStageVoiceControl('关闭视频'), { matched: true, action: 'clear' });
    assert.deepEqual(parseStageVoiceControl('清屏'), { matched: true, action: 'clear' });
    assert.deepEqual(parseStageVoiceControl('返回待机'), { matched: true, action: 'clear' });
    assert.deepEqual(parseStageVoiceControl('clear stage'), { matched: true, action: 'clear' });

    assert.deepEqual(parseStageVoiceControl('今天天气不错'), { matched: false });
    assert.deepEqual(parseStageVoiceControl(''), { matched: false });
    assert.deepEqual(parseStageVoiceControl(null), { matched: false });
  });

  it('projects Werewolf stage view with strict anti-spoiler guarantees', () => {
    const active = projectWerewolfStageView(makeWerewolfGame(), {
      speakingSeatNumber: 3,
      speakingAuthor: '3号玩家',
      subtitle: '我是好人',
      emotion: 'thinking',
    });

    const serialized = JSON.stringify(active);
    assert.equal(serialized.includes('WOLF_SECRET_KILL'), false);
    assert.equal(serialized.includes('SEER_SECRET_CHECK'), false);
    assert.equal(serialized.includes('GOD_LOG_ALL_ROLES'), false);
    assert.equal(serialized.includes('should-not-leak'), false);
    assert.equal(serialized.includes('werewolf'), false);
    assert.equal(serialized.includes('seer'), false);

    assert.equal(active.seats.length, 3);
    assert.equal('role' in active.seats[0], false);
    assert.equal(active.seats[0].isMe, true);
    assert.equal(active.seats[1].alive, false);
    assert.equal(active.seats[1].eliminatedRound, 1);
    assert.equal(active.speakingSeatNumber, 3);
    assert.equal(active.publicEntries.length, 6);
    assert.equal(active.publicEntries[0].id, 'p2');
    assert.equal(active.publicEntries[5].id, 'p7');

    const finished = projectWerewolfStageView(makeWerewolfGame({ phase: 'finished' }));
    assert.equal(finished.seats[0].role, 'seer');
    assert.equal(finished.seats[2].role, 'werewolf');
    assert.equal(JSON.stringify(finished).includes('WOLF_SECRET_KILL'), false);
    assert.equal(JSON.stringify(finished).includes('GOD_LOG_ALL_ROLES'), false);
  });
});

describe('createStageHub', () => {
  it('manages clients, show, control, subtitle auto-switch, and werewolf updates', () => {
    let tick = 1000;
    const hub = createStageHub({ now: () => ++tick });
    const c1 = makeMockConn();
    hub.attachClient(c1);

    assert.equal(c1.sent.length, 1);
    assert.equal(c1.sent[0].type, 'stage.state');
    assert.equal(c1.sent[0].state.kind, 'idle');
    assert.equal(c1.sent[0].state.connectedClients, 1);

    const subRes = hub.updateSubtitle({ author: 'StackChan', text: '你好世界', emotion: 'happy', session: 'main' });
    assert.equal(subRes.ok, true);
    assert.equal(subRes.state.kind, 'subtitle');
    assert.equal(subRes.state.session, 'main');
    assert.equal(c1.sent.at(-1).type, 'stage.subtitle');

    const badShow = hub.show({ kind: 'video', url: 'javascript:alert(1)' });
    assert.equal(badShow.ok, false);
    assert.equal(hub.getState().kind, 'subtitle');

    const okShow = hub.show({ kind: 'video', url: 'https://cdn.example.test/demo.mp4', title: 'Demo', muted: false });
    assert.equal(okShow.ok, true);
    assert.equal(okShow.state.kind, 'video');
    assert.equal(okShow.state.paused, false);
    assert.equal(c1.sent.at(-1).type, 'stage.state');

    const pauseRes = hub.control({ action: 'pause' });
    assert.equal(pauseRes.ok, true);
    assert.equal(pauseRes.state.paused, true);
    assert.equal(c1.sent.at(-1).type, 'stage.control');
    assert.equal(c1.sent.at(-1).action, 'pause');

    const muteRes = hub.control({ action: 'mute' });
    assert.equal(muteRes.state.muted, true);

    const badCtrl = hub.control({ action: 'explode' });
    assert.equal(badCtrl.ok, false);

    const wwRes = hub.updateWerewolf(makeWerewolfGame(), {
      speakingSeatNumber: 1,
      speakingAuthor: '1号玩家',
      subtitle: '我先发言',
    });
    assert.equal(wwRes.ok, true);
    assert.equal(wwRes.state.kind, 'werewolf');
    assert.equal(wwRes.state.subtitle.text, '我先发言');
    assert.equal(c1.sent.at(-1).type, 'stage.werewolf');

    const clearWw = hub.updateWerewolf(null);
    assert.equal(clearWw.state.kind, 'idle');
    assert.equal(clearWw.state.werewolf, null);

    hub.show({ kind: 'image', url: '/stage/media/pic.png', title: 'Pic' });
    const clearRes = hub.control({ action: 'clear' });
    assert.equal(clearRes.ok, true);
    assert.equal(clearRes.state.kind, 'idle');
    assert.equal(clearRes.state.url, '');
    assert.equal(c1.sent.at(-1).type, 'stage.state');

    c1.emit('close');
    assert.equal(hub.getState().connectedClients, 0);
    hub.close();
  });

  it('serves local media with 200 full, 206 Range, and strict traversal/extension blocks', async () => {
    const tmpMediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stackchan-stage-media-'));
    const sampleBytes = Buffer.from('0123456789');
    fs.writeFileSync(path.join(tmpMediaDir, 'demo.mp4'), sampleBytes);
    fs.writeFileSync(path.join(tmpMediaDir, 'notes.txt'), 'secret text');

    const hub = createStageHub({ mediaDir: tmpMediaDir });
    const server = http.createServer((req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const rawName = decodeURIComponent(url.pathname.replace(/^\/stage\/media\//, ''));
      hub.serveMediaFile(rawName, req, res);
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;

    try {
      const fullRes = await fetch(`${base}/stage/media/demo.mp4`);
      assert.equal(fullRes.status, 200);
      assert.equal(fullRes.headers.get('content-type'), 'video/mp4');
      assert.equal(fullRes.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(fullRes.headers.get('accept-ranges'), 'bytes');
      assert.equal(await fullRes.text(), '0123456789');

      const rangeRes = await fetch(`${base}/stage/media/demo.mp4`, { headers: { Range: 'bytes=2-5' } });
      assert.equal(rangeRes.status, 206);
      assert.equal(rangeRes.headers.get('content-range'), 'bytes 2-5/10');
      assert.equal(await rangeRes.text(), '2345');

      const badRangeRes = await fetch(`${base}/stage/media/demo.mp4`, { headers: { Range: 'bytes=50-60' } });
      assert.equal(badRangeRes.status, 416);

      const travRes = await fetch(`${base}/stage/media/${encodeURIComponent('../secret.mp4')}`);
      assert.equal(travRes.status, 400);

      const extRes = await fetch(`${base}/stage/media/notes.txt`);
      assert.equal(extRes.status, 403);

      const missingRes = await fetch(`${base}/stage/media/nope.mp4`);
      assert.equal(missingRes.status, 404);
    } finally {
      await new Promise((resolve) => server.close(resolve));
      hub.close();
      fs.rmSync(tmpMediaDir, { recursive: true, force: true });
    }
  });
});

describe('stagePage CSP and static guarantees', () => {
  it('exports strict CSP and renders inline-free HTML and safe DOM JS', () => {
    assert.equal(
      STAGE_CSP,
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' https: http: data:; media-src 'self' https: http:; connect-src 'self' ws: wss:; object-src 'none'; frame-ancestors 'none'; base-uri 'self'",
    );

    const html = renderStageHtml();
    assert.equal(html.includes('/stage/styles.css'), true);
    assert.equal(html.includes('/stage/app.js'), true);
    assert.equal(/\bstyle\s*=/i.test(html), false);
    assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), false);
    const scriptMatches = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
    assert.equal(scriptMatches.length, 1);
    assert.equal(scriptMatches[0][1].trim(), '');

    const css = renderStageCss();
    assert.equal(css.includes(':root'), true);
    assert.equal(css.includes('.seat-card.speaking'), true);

    const js = renderStageJs();
    assert.equal(/innerHTML|outerHTML|insertAdjacentHTML/.test(js), false);
    assert.equal(js.includes('/stage/ws'), true);
    assert.equal(js.includes('/stage/media/'), true);
    assert.equal(js.includes('resolveMediaSrc'), true);
    assert.equal(js.includes('stage.human_action'), true);
    assert.doesNotThrow(() => new Function(js));
  });

  it('allows direct private LAN /stage/ws without token when controlToken is unset, and requires token when public/proxied or controlToken is set', () => {
    const lanReq = { headers: { host: '192.168.31.150:18790', origin: 'http://192.168.31.150:18790' }, socket: { remoteAddress: '::ffff:192.168.31.50' } };
    const wsUrl = new URL('http://192.168.31.150:18790/stage/ws');
    assert.equal(checkStageRequestAuth(lanReq, wsUrl, { deviceToken: 'dev-secret' }), true);
    assert.equal(checkStageRequestAuth(lanReq, wsUrl, { controlToken: 'ctrl-secret', deviceToken: 'dev-secret' }), false);

    // Cross-origin browser WebSocket upgrade (CSWSH) must be rejected even on LAN/loopback without token
    const crossOriginReq = { headers: { host: '192.168.31.150:18790', origin: 'https://evil.example.test' }, socket: { remoteAddress: '::ffff:192.168.31.50' } };
    assert.equal(checkStageRequestAuth(crossOriginReq, wsUrl, { deviceToken: 'dev-secret' }), false);
    assert.equal(checkStageRequestAuth(crossOriginReq, wsUrl, {}), false);

    const proxiedReq = { headers: { host: 'stage.example.test', 'x-forwarded-for': '203.0.113.5' }, socket: { remoteAddress: '10.0.0.5' } };
    const pubUrl = new URL('https://stage.example.test/stage/ws');
    assert.equal(checkStageRequestAuth(proxiedReq, pubUrl, { deviceToken: 'dev-secret', publicBaseUrl: 'https://stage.example.test' }), false);
    assert.equal(checkStageRequestAuth(proxiedReq, new URL('https://stage.example.test/stage/ws?token=dev-secret'), { deviceToken: 'dev-secret', publicBaseUrl: 'https://stage.example.test' }), true);
  });

  it('exits finished Werewolf stage view back to subtitle when normal speech subtitle arrives', () => {
    const hub = createStageHub();
    hub.updateWerewolf({ gameId: 'g1', phase: 'day_discuss', round: 1, seats: [] });
    assert.equal(hub.getState().kind, 'werewolf');
    // Active game stays on werewolf view
    hub.updateSubtitle({ author: '裁判', text: '1号发言' });
    assert.equal(hub.getState().kind, 'werewolf');
    // Finished game transitions back to subtitle on normal speech
    hub.updateWerewolf({ gameId: 'g1', phase: 'finished', round: 3, seats: [] });
    assert.equal(hub.getState().kind, 'werewolf');
    hub.updateSubtitle({ author: 'StackChan', text: '有什么可以帮你？', session: { sessionId: 's1' } });
    assert.equal(hub.getState().kind, 'subtitle');
    assert.equal(hub.getState().werewolf, null);
  });

  it('issues HttpOnly SameSite=Strict Path=/stage cookie on direct LAN GET /stage and authorizes same-origin /stage/ws & /stage/media without weakening 401 guards', async () => {
    const tmpMediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stackchan-stage-cookie-'));
    fs.writeFileSync(path.join(tmpMediaDir, 'clip.mp4'), Buffer.from('0123456789'));
    const gw = createStackChanGateway({
      host: '127.0.0.1',
      port: 0,
      controlToken: 'ctrl-secret-lan',
      deviceToken: 'dev-secret-lan',
      stageMediaDir: tmpMediaDir,
      lanPresenceProbe: false,
    });
    const addr = await gw.start();
    try {
      const base = `http://127.0.0.1:${addr.port}`;

      // 1. Direct LAN GET /stage issues HttpOnly SameSite=Strict Path=/stage cookie without exposing raw controlToken
      const stageRes = await fetch(`${base}/stage`);
      assert.equal(stageRes.status, 200);
      const setCookie = stageRes.headers.get('set-cookie') || '';
      assert.match(setCookie, /^wah_stage=\d{10,12}\.[0-9a-f]{32};/);
      assert.match(setCookie, /HttpOnly/i);
      assert.match(setCookie, /SameSite=Strict/i);
      assert.match(setCookie, /Path=\/stage(?:;|$)/i);
      assert.equal(setCookie.includes('ctrl-secret-lan'), false);
      assert.equal(setCookie.includes('dev-secret-lan'), false);
      const cookiePair = setCookie.split(';')[0];

      // 2. Same-origin /stage/media/ with valid LAN cookie succeeds; without cookie or with tampered cookie returns 401
      const noCookieMedia = await fetch(`${base}/stage/media/clip.mp4`);
      assert.equal(noCookieMedia.status, 401);
      const badCookieMedia = await fetch(`${base}/stage/media/clip.mp4`, { headers: { Cookie: 'wah_stage=1800000000.' + '0'.repeat(32) } });
      assert.equal(badCookieMedia.status, 401);
      const okMedia = await fetch(`${base}/stage/media/clip.mp4`, { headers: { Cookie: cookiePair } });
      assert.equal(okMedia.status, 200);

      // 2b. Real WebSocket upgrade to /stage/ws with LAN cookie + same-origin succeeds (101) and receives stage.state; without cookie gets 401
      const wsUpgrade = (headers = {}) => new Promise((resolve, reject) => {
        const req = http.request({
          hostname: '127.0.0.1',
          port: addr.port,
          path: '/stage/ws',
          headers: {
            Connection: 'Upgrade',
            Upgrade: 'websocket',
            'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
            'Sec-WebSocket-Version': '13',
            ...headers,
          },
        });
        req.on('upgrade', (res, socket) => { socket.destroy(); resolve(res.statusCode); });
        req.on('response', (res) => { res.resume(); resolve(res.statusCode); });
        req.on('error', reject);
        req.end();
      });
      assert.equal(await wsUpgrade({ Origin: base }), 401);
      assert.equal(await wsUpgrade({ Origin: base, Cookie: cookiePair }), 101);
      assert.equal(await wsUpgrade({ Origin: 'https://evil.example.test', Cookie: cookiePair }), 401);

      // 2c. Public gateway (publicBaseUrl set) NEVER issues Set-Cookie on GET /stage
      const pubGw = createStackChanGateway({
        host: '127.0.0.1',
        port: 0,
        controlToken: 'ctrl-secret-pub',
        publicBaseUrl: 'https://stage.example.test',
        lanPresenceProbe: false,
      });
      const pubAddr = await pubGw.start();
      try {
        const pubStageRes = await fetch(`http://127.0.0.1:${pubAddr.port}/stage`);
        assert.equal(pubStageRes.status, 200);
        assert.equal(pubStageRes.headers.get('set-cookie'), null);
      } finally {
        await pubGw.stop();
      }

      // 3. checkStageRequestAuth accepts valid cookie ONLY on direct private-LAN same-origin requests
      const lanReqWithCookie = {
        headers: { host: '192.168.31.150:18790', origin: 'http://192.168.31.150:18790', cookie: cookiePair },
        socket: { remoteAddress: '::ffff:192.168.31.50' },
      };
      const wsUrl = new URL('http://192.168.31.150:18790/stage/ws');
      assert.equal(checkStageRequestAuth(lanReqWithCookie, wsUrl, { controlToken: 'ctrl-secret-lan', deviceToken: 'dev-secret-lan' }), true);

      // Cross-origin CSWSH rejected even with valid cookie
      const crossOriginWithCookie = {
        headers: { host: '192.168.31.150:18790', origin: 'https://evil.example.test', cookie: cookiePair },
        socket: { remoteAddress: '::ffff:192.168.31.50' },
      };
      assert.equal(checkStageRequestAuth(crossOriginWithCookie, wsUrl, { controlToken: 'ctrl-secret-lan', deviceToken: 'dev-secret-lan' }), false);

      // Proxied / public requests rejected even with valid cookie (including X-Forwarded-Host and RFC 7239 Forwarded)
      const proxiedWithCookie = {
        headers: { host: 'stage.example.test', origin: 'https://stage.example.test', 'x-forwarded-for': '203.0.113.5', cookie: cookiePair },
        socket: { remoteAddress: '10.0.0.5' },
      };
      assert.equal(checkStageRequestAuth(proxiedWithCookie, new URL('https://stage.example.test/stage/ws'), { controlToken: 'ctrl-secret-lan', publicBaseUrl: 'https://stage.example.test' }), false);

      for (const fwdHeaders of [{ 'x-forwarded-host': 'public.example.test' }, { forwarded: 'for=203.0.113.9;proto=https' }]) {
        const fwdStageRes = await fetch(`${base}/stage`, { headers: fwdHeaders });
        assert.equal(fwdStageRes.status, 200);
        assert.equal(fwdStageRes.headers.get('set-cookie'), null, `GET /stage must not issue cookie with ${JSON.stringify(fwdHeaders)}`);
        const fwdReq = {
          headers: { host: '127.0.0.1:18790', origin: 'http://127.0.0.1:18790', cookie: cookiePair, ...fwdHeaders },
          socket: { remoteAddress: '127.0.0.1' },
        };
        assert.equal(checkStageRequestAuth(fwdReq, new URL('http://127.0.0.1:18790/stage/ws'), { controlToken: 'ctrl-secret-lan' }), false);
      }

      // DNS-rebinding / prefix-spoofed hostnames (127.attacker.com, 192.168.evil.com, 10.example.com, 172.16.evil.com) MUST be rejected
      for (const spoofHost of ['127.attacker.com:18790', '192.168.evil.com:18790', '10.example.com:18790', '172.16.attacker.com:18790']) {
        const spoofReq = {
          headers: { host: spoofHost, origin: `http://${spoofHost}`, cookie: cookiePair },
          socket: { remoteAddress: '127.0.0.1' },
        };
        assert.equal(checkStageRequestAuth(spoofReq, new URL(`http://${spoofHost}/stage/ws`), { controlToken: 'ctrl-secret-lan' }), false, `spoofed Host ${spoofHost} must be rejected`);
        assert.equal(checkStageRequestAuth(spoofReq, new URL(`http://${spoofHost}/stage/ws`), { deviceToken: 'dev-secret-lan' }), false, `spoofed Host ${spoofHost} must not bypass tokenless LAN check`);
      }

      // Public base URLs with numeric-prefix domains are NOT private LAN
      assert.equal(
        checkStageRequestAuth(
          { headers: { host: '127.0.0.1:18790', origin: 'http://127.0.0.1:18790', cookie: cookiePair }, socket: { remoteAddress: '127.0.0.1' } },
          new URL('http://127.0.0.1:18790/stage/ws'),
          { controlToken: 'ctrl-secret-lan', publicBaseUrl: 'https://10.example.com' },
        ),
        false,
      );

      // Expired cookie rejected
      const expired = createStageSessionCookie('ctrl-secret-lan', { nowMs: Date.now() - 24 * 3600 * 1000, ttlMs: 60_000 });
      assert.equal(verifyStageSessionCookie({ headers: { cookie: expired.split(';')[0] } }, 'ctrl-secret-lan'), false);
    } finally {
      await gw.stop();
      fs.rmSync(tmpMediaDir, { recursive: true, force: true });
    }
  });

  it('tracks and broadcasts hardware offline/standby/connected status to stage clients and renders honest status labels', async () => {
    const hub = createStageHub();
    const client = makeMockConn();
    hub.attachClient(client);
    assert.deepEqual(client.sent[0].state.hardware, { connected: false, reachable: null, lastSeenAt: '' });

    // Transition to connected -> standby -> offline broadcasts only on real state changes
    hub.updateHardwareStatus({ connected: true, reachable: true, lastSeenAt: '2026-12-28T11:00:00.000Z' });
    assert.equal(client.sent.at(-1).type, 'stage.hardware');
    assert.equal(client.sent.at(-1).hardware.connected, true);

    const lenBeforeDup = client.sent.length;
    hub.updateHardwareStatus({ connected: true, reachable: true, lastSeenAt: '2026-12-28T11:00:05.000Z' });
    assert.equal(client.sent.length, lenBeforeDup, 'duplicate hardware status must not spam broadcasts');

    hub.updateHardwareStatus({ connected: false, reachable: false, lastSeenAt: '2026-12-28T11:00:05.000Z' });
    assert.equal(client.sent.at(-1).type, 'stage.hardware');
    assert.equal(client.sent.at(-1).hardware.connected, false);
    assert.equal(client.sent.at(-1).hardware.reachable, false);

    // lanPresence probe invokes onChange when reachability flips true -> false AND when connect+disconnect occurs mid-ping
    const presenceEvents = [];
    let pingOk = true;
    let releasePing = null;
    let connectedCount = 0;
    const probe = createLanPresenceProbe({
      getConnectedCount: () => connectedCount,
      pingImpl: async () => {
        if (releasePing) {
          await releasePing.promise;
        }
        return pingOk;
      },
      onChange: (st) => presenceEvents.push(st.hardwareReachable),
    });
    probe.recordHardwareIp('192.168.31.81');
    pingOk = false;
    await probe.probeNow();
    assert.deepEqual(presenceEvents, [true, false]);

    // While probe starts with reachable=false, a device connects (reachable=true) and disconnects mid-ping -> ping returning false MUST still fire onChange(false)
    releasePing = Promise.withResolvers();
    const inFlight = probe.probeNow();
    connectedCount = 1;
    probe.recordHardwareIp('192.168.31.81');
    connectedCount = 0;
    releasePing.resolve();
    await inFlight;
    assert.deepEqual(presenceEvents, [true, false, true, false]);

    // Stage differentiates the device and gateway connections and refreshes the LAN cookie on reconnect.
    const js = renderStageJs();
    assert.equal(js.includes('网关重连中'), true);
    assert.equal(js.includes('stage.hardware'), true);
    assert.equal(js.includes("fetch('/stage', { credentials: 'same-origin', cache: 'no-store' })"), true);
    assert.equal(renderStageCss().includes('.conn-dot.offline'), true);
    hub.close();
  });

  it('manages homework stage state, preserves homework on subtitles, and clears cleanly to idle', () => {
    let tick = 5000;
    const hub = createStageHub({ now: () => ++tick });
    const client = makeMockConn();
    hub.attachClient(client);

    assert.equal(hub.getState().homework, null);

    const hwSnapshot = {
      active: true,
      phase: 'focus',
      subject: '数学',
      detectorMode: 'onnx',
      phaseEndsAt: Date.now() + 25 * 60 * 1000,
      remainingMs: 25 * 60 * 1000,
      bannerText: '坐姿很端正，继续保持！',
      bannerTone: 'good',
      stars: 2,
      pomodorosCompleted: 1,
      postureReminders: 1,
      focusReminders: 0,
      qaCount: 3,
      postureHistory: [
        { status: 'focused', ts: 1000 },
        { status: 'slouching', ts: 2000 },
      ],
      ignoredFn: () => 'strip-me',
    };

    const res = hub.updateHomework(hwSnapshot);
    assert.equal(res.ok, true);
    assert.equal(res.state.kind, 'homework');
    assert.equal(res.state.homework.phase, 'focus');
    assert.equal(res.state.homework.subject, '数学');
    assert.equal('ignoredFn' in res.state.homework, false);
    assert.equal(client.sent.at(-1).type, 'stage.homework');
    assert.equal(client.sent.at(-1).homework.phase, 'focus');

    // Mutating caller snapshot must not mutate internal hub state
    hwSnapshot.postureHistory.push({ status: 'away', ts: 3000 });
    assert.equal(hub.getState().homework.postureHistory.length, 2);

    // Incoming Q&A subtitle must keep homework active on main stage while updating bottom subtitle
    const subRes = hub.updateSubtitle({ author: 'StackChan', text: '这道分数题可以先通分哦', emotion: 'happy' });
    assert.equal(subRes.ok, true);
    assert.equal(subRes.state.kind, 'homework');
    assert.equal(subRes.state.subtitle.text, '这道分数题可以先通分哦');
    assert.equal(subRes.state.homework.phase, 'focus');
    assert.equal(client.sent.at(-1).type, 'stage.subtitle');

    // Clearing via null, active: false, or phase: 'idle' returns to idle and broadcasts stage.state
    const cleared = hub.updateHomework(null);
    assert.equal(cleared.ok, true);
    assert.equal(cleared.state.kind, 'idle');
    assert.equal(cleared.state.homework, null);
    assert.equal(client.sent.at(-1).type, 'stage.state');

    hub.updateHomework({ active: true, phase: 'break', remainingMs: 300_000 });
    assert.equal(hub.getState().kind, 'homework');
    const stoppedByActive = hub.updateHomework({ active: false, phase: 'focus' });
    assert.equal(stoppedByActive.state.kind, 'idle');
    assert.equal(stoppedByActive.state.homework, null);

    hub.updateHomework({ active: true, phase: 'calibrating' });
    const stoppedByIdle = hub.updateHomework({ active: true, phase: 'idle' });
    assert.equal(stoppedByIdle.state.kind, 'idle');
    assert.equal(stoppedByIdle.state.homework, null);

    // Clearing homework while another stage kind is shown preserves that stage kind
    hub.show({ kind: 'markdown', title: '看板', text: 'hello' });
    const clearWhileMd = hub.updateHomework(null);
    assert.equal(clearWhileMd.state.kind, 'markdown');
    hub.close();
  });

  it('renders safe hardware updates, homework timers and controls, and the Werewolf offline notice', async () => {
    const html = renderStageHtml();
    const css = renderStageCss();
    const js = renderStageJs();

    // Strict CSP: zero innerHTML / outerHTML / insertAdjacentHTML / inline style=
    for (const asset of [html, css, js]) {
      assert.equal(/innerHTML|outerHTML|insertAdjacentHTML/.test(asset), false);
      assert.equal(/\bstyle\s*=/i.test(asset), false);
    }
    assert.doesNotThrow(() => new Function(js));

    // All referenced CSS custom properties must exist in :root
    const rootBlock = css.match(/:root\s*\{([^}]*)\}/)?.[1] || '';
    const definedVars = new Set([...rootBlock.matchAll(/(--[a-z0-9-]+)\s*:/gi)].map((m) => m[1]));
    for (const match of css.matchAll(/var\((--[a-z0-9-]+)\)/gi)) {
      assert.equal(definedVars.has(match[1]), true, `CSS variable ${match[1]} must be defined in :root`);
    }

    // Required homework CSS classes and mobile breakpoint
    for (const token of [
      '.homework-stage', '.hw-header', '.hw-badges', '.hw-phase-pill',
      '.is-focus', '.is-break', '.is-calibrating', '.is-paused', '.hw-mode-pill',
      '.hw-hero', '.hw-timer', 'tabular-nums', '.hw-banner',
      '.tone-good', '.tone-warn', '.tone-info', '.tone-celebrate',
      '.hw-stats-row', '.hw-stat-card', '.hw-stat-label', '.hw-stat-val', '.hw-stars-bar',
      '.hw-trend-wrap', '.hw-trend-label', '.hw-trend-dots', '.hw-trend-dot',
      '.st-focused', '.st-slouching', '.st-away', '.st-distracted',
      '.hw-controls', '.hw-ctrl-btn', '.is-primary', '.is-danger', '@media (max-width: 520px)',
    ]) {
      assert.equal(css.includes(token), true, `Expected CSS to include ${token}`);
    }

    // Required homework JS symbols and WebSocket message types
    for (const token of [
      "homework: '陪写作业'",
      'stage.homework',
      'stage.homework_control',
      'formatHomeworkClock',
      'renderHomework',
      'sendHomeworkControl',
    ]) {
      assert.equal(js.includes(token), true, `Expected JS to include ${token}`);
    }

    class MockClassList {
      constructor(node) { this.node = node; }
      add(...cls) {
        const set = new Set(String(this.node.className || '').split(/\s+/).filter(Boolean));
        cls.forEach((c) => set.add(c));
        this.node.className = [...set].join(' ');
      }
      remove(...cls) {
        const set = new Set(String(this.node.className || '').split(/\s+/).filter(Boolean));
        cls.forEach((c) => set.delete(c));
        this.node.className = [...set].join(' ');
      }
      toggle(c, force) {
        const set = new Set(String(this.node.className || '').split(/\s+/).filter(Boolean));
        const has = set.has(c);
        const next = force === undefined ? !has : Boolean(force);
        if (next) set.add(c); else set.delete(c);
        this.node.className = [...set].join(' ');
      }
    }
    class MockNode {
      constructor(tag) {
        this.tag = tag;
        this.className = '';
        this.textContent = '';
        this.title = '';
        this.type = '';
        this.children = [];
        this.attrs = {}; this.dataset = {};
        this.listeners = {};
        this.classList = new MockClassList(this);
      }
      get firstChild() { return this.children[0] || null; }
      appendChild(child) { this.children.push(child); return child; }
      append(...nodes) { nodes.forEach((n) => this.appendChild(n)); }
      removeChild(child) { this.children = this.children.filter((c) => c !== child); return child; }
      setAttribute(k, v) { this.attrs[k] = String(v); }
      addEventListener(ev, fn) { (this.listeners[ev] ||= []).push(fn); }
      click() { (this.listeners.click || []).forEach((fn) => fn()); }
    }
    const byId = {};
    for (const id of [
      'conn-dot', 'conn-label', 'wifi-bars', 'wifi-rssi', 'session-badge', 'camera-btn', 'mode-badge',
      'stage-main', 'subtitle-bar', 'subtitle-author', 'subtitle-text', 'unlock-overlay', 'unlock-btn',
      'vision-watch-bar', 'vision-watch-status', 'vision-watch-stop',
    ]) {
      byId[id] = new MockNode('div');
    }
    const wsSent = [];
    let wsInstance = null;
    const intervals = [];
    class MockWebSocket {
      static OPEN = 1;
      constructor(url) {
        this.url = url;
        this.readyState = 1;
        this.listeners = {};
        wsInstance = this;
      }
      addEventListener(ev, fn) { (this.listeners[ev] ||= []).push(fn); }
      send(data) { wsSent.push(JSON.parse(data)); }
      emit(ev, payload) { (this.listeners[ev] || []).forEach((fn) => fn(payload)); }
    }
    const mockDocument = {
      getElementById: (id) => byId[id] || null,
      createElement: (tag) => new MockNode(tag),
    };
    const mockWindow = {
      location: { protocol: 'http:', host: '127.0.0.1:18790', search: '' },
      addEventListener: () => {},
      setInterval: (fn) => { intervals.push(fn); return intervals.length; },
      setTimeout: () => 1,
      clearTimeout: () => {},
    };
    new Function('window', 'document', 'WebSocket', 'URLSearchParams', js)(
      mockWindow, mockDocument, MockWebSocket, URLSearchParams,
    );
    await new Promise((r) => setImmediate(r));
    assert.ok(wsInstance, 'WebSocket client should connect');
    wsInstance.emit('open');
    const watchUpdate = (visionWatch) => wsInstance.emit('message', { data: JSON.stringify({ type: 'stage.vision_watch', visionWatch }) });
    watchUpdate({ phase: 'running', endAt: new Date(Date.now() + 120_000).toISOString() });
    assert.match(byId['vision-watch-status'].textContent, /视觉观察中.*停止观察/);
    assert.doesNotMatch(byId['vision-watch-bar'].className, /hidden/);
    byId['vision-watch-stop'].click();
    assert.deepEqual(wsSent.pop(), { type: 'stage.vision_watch_stop' });
    watchUpdate(null);
    assert.match(byId['vision-watch-bar'].className, /hidden/);

    const findNodes = (root, pred, out = []) => {
      if (pred(root)) out.push(root);
      for (const c of root.children) findNodes(c, pred, out);
      return out;
    };

    const focusEndsAt = Date.now() + 125_000;
    wsInstance.emit('message', {
      data: JSON.stringify({
        type: 'stage.homework',
        state: {
          kind: 'homework',
          subtitle: { author: 'StackChan', text: '试试先画线段图', emotion: 'happy', seatNumber: 0 },
          homework: {
            active: true,
            phase: 'focus',
            subject: '数学',
            detectorMode: 'onnx',
            phaseEndsAt: focusEndsAt,
            bannerText: '很棒，继续加油！',
            bannerTone: 'good',
            stars: 9,
            pomodorosCompleted: 3,
            postureReminders: 2,
            focusReminders: 1,
            qaCount: 4,
            postureHistory: Array.from({ length: 15 }, (_, i) => ({
              status: ['focused', 'slouching', 'away', 'distracted'][i % 4],
            })),
          },
        },
      }),
    });

    assert.equal(byId['mode-badge'].textContent, '陪写作业');
    assert.equal(byId['subtitle-bar'].className.includes('hidden'), false);
    assert.equal(byId['subtitle-text'].textContent, '试试先画线段图');
    wsInstance.emit('message', { data: JSON.stringify({ type: 'stage.hardware', hardware: { connected: true, wifiRssi: -65, wifiUpdatedAt: new Date().toISOString() } }) });
    assert.deepEqual([byId['wifi-rssi'].textContent, byId['wifi-bars'].dataset.bars, byId['subtitle-text'].textContent], ['−65 dBm', '3', '试试先画线段图']);

    const dots = findNodes(byId['stage-main'], (n) => n.className.split(/\s+/).includes('hw-trend-dot'));
    assert.equal(dots.length, 12);
    assert.equal(dots.some((d) => d.className.includes('st-focused') && d.title === '专注'), true);
    assert.equal(dots.some((d) => d.className.includes('st-slouching') && d.title === '低头趴桌'), true);
    assert.equal(dots.some((d) => d.className.includes('st-away') && d.title === '离座'), true);
    assert.equal(dots.some((d) => d.className.includes('st-distracted') && d.title === '分心'), true);

    const starsNode = findNodes(byId['stage-main'], (n) => n.className.includes('hw-stars-bar'))[0];
    assert.equal(starsNode.textContent.includes('×9'), true);

    const timerNode = findNodes(byId['stage-main'], (n) => n.className.includes('hw-timer'))[0];
    assert.match(timerNode.textContent, /^02:0[456]$/);
    intervals[0]();
    assert.match(timerNode.textContent, /^02:0[3456]$/);

    const buttons = findNodes(byId['stage-main'], (n) => n.tag === 'button' && n.className.includes('hw-ctrl-btn'));
    assert.deepEqual(buttons.map((b) => b.textContent), ['休息一下', '暂停', '重新标定', '写完啦']);
    buttons[1].click();
    assert.deepEqual(wsSent.at(-1), { type: 'stage.homework_control', action: 'pause' });

    wsInstance.emit('message', {
      data: JSON.stringify({
        type: 'stage.homework',
        state: {
          kind: 'homework',
          subtitle: { author: '', text: '', emotion: 'neutral', seatNumber: 0 },
          homework: { active: true, phase: 'paused', remainingMs: 90_000, stars: 0, detectorMode: 'timer' },
        },
      }),
    });
    assert.equal(findNodes(byId['stage-main'], (n) => n.className.includes('hw-timer'))[0].textContent, '01:30');
    assert.equal(findNodes(byId['stage-main'], (n) => n.className.includes('hw-stars-bar'))[0].textContent, '冲刺第 1 朵小红花');
    const pausedBtns = findNodes(byId['stage-main'], (n) => n.tag === 'button' && n.className.includes('hw-ctrl-btn'));
    assert.deepEqual(pausedBtns.map((b) => b.textContent), ['继续专注', '休息一下', '写完啦']);
    pausedBtns[0].click();
    assert.deepEqual(wsSent.at(-1), { type: 'stage.homework_control', action: 'resume' });

    wsInstance.emit('message', {
      data: JSON.stringify({
        type: 'stage.homework',
        state: {
          kind: 'homework',
          subtitle: { author: '', text: '', emotion: 'neutral', seatNumber: 0 },
          homework: { active: true, phase: 'break', phaseEndsAt: Date.now() + 60_000, detectorMode: 'vlm' },
        },
      }),
    });
    const breakBtns = findNodes(byId['stage-main'], (n) => n.tag === 'button' && n.className.includes('hw-ctrl-btn'));
    assert.deepEqual(breakBtns.map((b) => b.textContent), ['开始下一轮', '写完啦']);

    wsInstance.emit('message', {
      data: JSON.stringify({
        type: 'stage.homework',
        state: {
          kind: 'homework',
          subtitle: { author: '', text: '', emotion: 'neutral', seatNumber: 0 },
          homework: { active: true, phase: 'calibrating' },
        },
      }),
    });
    const calBtns = findNodes(byId['stage-main'], (n) => n.tag === 'button' && n.className.includes('hw-ctrl-btn'));
    assert.deepEqual(calBtns.map((b) => b.textContent), ['取消退出']);
    calBtns[0].click();
    assert.deepEqual(wsSent.at(-1), { type: 'stage.homework_control', action: 'stop' });
    const werewolf = { kind: 'werewolf', werewolf: makeWerewolfGame({ isHumanTurn: true }), hardware: { connected: true } };
    const deliver = (type, state) => wsInstance.emit('message', { data: JSON.stringify({ type, state }) });
    deliver('stage.state', werewolf);
    const main = byId['stage-main'], table = main.firstChild;
    deliver('stage.hardware', { ...werewolf, hardware: { connected: true, wifiRssi: -60, wifiUpdatedAt: new Date().toISOString() } });
    assert.equal(main.firstChild, table, 'health-only updates keep the Werewolf table mounted');
    deliver('stage.hardware', { ...werewolf, hardware: { connected: false } });
    assert.match(findNodes(main, (n) => n.className === 'werewolf-offline-banner')[0].textContent, /已离线/);
  });

  it('shows and clears werewolf offline waiting banner on hardware disconnect/reconnect during isHumanTurn (#1315)', () => {
    const stage = createStageHub();
    const client = makeMockConn();
    stage.attachClient(client);

    stage.updateHardwareStatus({ connected: true, reachable: true, lastSeenAt: '2026-12-30T10:00:00.000Z' });
    stage.updateWerewolf(makeWerewolfGame({ isHumanTurn: true }));
    assert.equal(stage.getState().werewolf.offlineNotice, '');

    // Hardware drops during human turn -> offline waiting notice populated and broadcast
    stage.updateHardwareStatus({ connected: false, reachable: false, lastSeenAt: '2026-12-30T10:01:00.000Z' });
    assert.match(stage.getState().werewolf.offlineNotice, /已离线/);
    assert.equal(client.sent.at(-1)?.type, 'stage.hardware');
    assert.match(client.sent.at(-1)?.state?.werewolf?.offlineNotice || '', /等待重连/);

    // Hardware reconnects -> offline waiting notice cleared
    stage.updateHardwareStatus({ connected: true, reachable: true, lastSeenAt: '2026-12-30T10:01:30.000Z' });
    assert.equal(stage.getState().werewolf.offlineNotice, '');

    assert.match(renderStageCss(), /\.werewolf-offline-banner/);
    assert.match(renderStageJs(), /werewolf-offline-banner/);
  });
});

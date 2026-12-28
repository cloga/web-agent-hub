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
import { checkStageRequestAuth } from '../src/httpHelpers.mjs';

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
    assert.deepEqual(STAGE_KINDS, ['idle', 'subtitle', 'video', 'image', 'markdown', 'werewolf']);
    assert.deepEqual(STAGE_CONTROLS, ['pause', 'resume', 'mute', 'unmute', 'clear']);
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
});

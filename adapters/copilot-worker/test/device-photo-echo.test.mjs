import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebAgentHubBridge } from '../../shared/bridge.mjs';

function photo(attachmentId, fields = {}) {
  return { attachmentId, filename: `${attachmentId}.jpg`, mime: 'image/jpeg', size: 4, url: `/api/attachments/owner/${attachmentId}`, ...fields };
}

async function runPhotoTurn(t, {
  adapterType = 'copilot-cli', deviceId = 'camera', relayOnly = false, receipts = [],
  explicit = [], inputAttachments = [], voice = false, tv = false, phone = false,
} = {}) {
  const screenTool = phone ? 'phone_screenshot' : tv ? 'tv_capture_screen' : '';
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-photo-echo-'));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const posts = [];
  const downloaded = [];
  const persisted = [];
  const events = [];
  let runs = 0;
  let captures = 0;
  const bridge = new WebAgentHubBridge({
    adapterType,
    hubUrl: 'https://hub.example.test',
    hostId: 'h_local',
    hostToken: 'placeholder',
    logger: { warn() {} },
    async fetchImpl(url, opts) {
      if (opts?.method === 'POST') posts.push(new URL(url).pathname);
      if (new URL(url).pathname.startsWith('/api/attachments/')) {
        downloaded.push(new URL(url).pathname);
        return new Response(phone ? Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10) : Uint8Array.of(0xff, 0xd8, 0xff, 0xd9));
      }
      return Response.json({ ok: true });
    },
    runner: {
      async runTurn(opts) {
        runs += 1;
        const tool = opts.hubTools.find(({ name }) => name === (screenTool || 'device_take_photo'));
        assert.equal(Boolean(tool), !relayOnly);
        for (let i = 0; i < receipts.length; i += 1) {
          const lifecycle = { id: `photo_${i}`, name: tool.name };
          opts.onTool(tool.name, { ...lifecycle, phase: 'start' });
          const result = await tool.execute(phone ? { deviceId } : tv ? { deviceId, analyzeIfNeeded: false } : { deviceId, maxFrames: 3 });
          assert.equal(result.ok, true);
          if (tv) {
            assert.ok(path.relative(workspace, result.localPath).startsWith(`.hub-uploads${path.sep}`));
            assert.deepEqual(fs.readFileSync(result.localPath), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
            assert.match(result.hint, /缓存/);
          }
          opts.onTool(tool.name, { ...lifecycle, phase: 'finish', status: 'completed' });
        }
        return { text: '', attachments: explicit };
      },
    },
  });
  t.after(() => bridge.stop());
  const hubApiRequest = bridge._hubApiRequest.bind(bridge);
  bridge._hubApiRequest = async (method, url, body, opts) => {
    if (method === 'GET' && url.startsWith('/api/devices?')) {
      return { ok: true, data: { ok: true, devices: [{ deviceId, online: true, supportedCommands: [screenTool || 'capture_photo'] }] } };
    }
    if (method === 'POST' && url === `/api/devices/${deviceId}/command`) {
      assert.deepEqual(body, screenTool ? { sessionId: 's_current', action: screenTool, payload: {} }
        : { sessionId: 's_current', action: 'capture_photo', payload: { sessionId: 's_current', uploadToHub: true, maxFrames: 3, sourceMode: 'auto' } });
      captures += 1;
      return { ok: true, data: { ok: true, deviceOnline: true, command: { commandId: `cmd_${captures}` } } };
    }
    if (method === 'GET' && url === `/api/devices/${deviceId}/commands/cmd_${captures}?sessionId=s_current`) {
      return { ok: true, data: { ok: true, status: 'completed', result: { ok: true, ...receipts[captures - 1] } } };
    }
    return hubApiRequest(method, url, body, opts);
  };
  bridge._persistMessageWithRetry = async (sessionId, message) => {
    persisted.push({ sessionId, ...message });
    return { messageId: 'm_assistant' };
  };
  bridge.publishToSession = (sessionId, type, turnId, payload) => events.push({ sessionId, type, turnId, payload });
  await bridge.handleEnvelope({
    v: '1.0', type: 'turn.start', hostId: 'h_local', sessionId: 's_current', turnId: 't_current',
    payload: {
      foregroundInteractive: true, workspacePath: workspace, executionMode: 'autopilot',
      member: { memberId: 'owner', role: 'owner', workspaceKey: 'owner', phoneToolsEnabled: phone },
      prompt: voice ? 'Take a picture of my desk' : 'Show me a picture of my desk',
      attachments: inputAttachments, relayOnly,
    },
  }, { fromHub: true });
  assert.equal(runs, 1);
  assert.equal(captures, receipts.length);
  assert.deepEqual(posts.filter((url) => /\/(?:attachments|turns|vision\/analyze)$/.test(url)), []);
  const done = events.find(({ type }) => type === 'turn.done');
  assert.equal(done?.sessionId, 's_current');
  assert.equal(done?.turnId, 't_current');
  return { persisted, done: done.payload, downloaded };
}

test('Web and voice photo tools attach existing images to the same assistant turn even without runner text', async (t) => {
  const image = photo('fresh');
  for (const fixture of [
    { adapterType: 'copilot-cli', deviceId: 'camera' },
    { adapterType: 'dsh', deviceId: 'stackchan', voice: true, inputAttachments: [photo('voice-keyframe')] },
  ]) {
    const { persisted, done } = await runPhotoTurn(t, { ...fixture, receipts: [{ attachments: [image] }] });
    const assistant = persisted.filter(({ role }) => role === 'assistant');
    assert.equal(assistant.length, 1);
    assert.equal(assistant[0].turnId, 't_current');
    assert.equal(assistant[0].toolEvents, undefined, 'not a tool-only result when the runner returns no text');
    assert.deepEqual(assistant[0].attachments, [image]);
    assert.deepEqual(done.attachments, [image]);
  }
});

test('TV images are materialized and echoed to the same read-only chat on both adapters', async (t) => {
  const image = photo('tv_screen.jpg');
  for (const adapterType of ['copilot-cli', 'dsh']) {
    const { persisted, done, downloaded } = await runPhotoTurn(t, {
      adapterType, deviceId: 'stackchan', tv: true, receipts: [{ sessionId: 's_current', frameCount: 1, attachments: [image] }],
    });

    assert.deepEqual(persisted.find(({ role }) => role === 'assistant').attachments, [image]);
    assert.deepEqual(done.attachments, [image]);
    assert.deepEqual(downloaded, [image.url]);
  }
});

test('phone PNG stays on the owner turn without a separate vision upload on both adapters', async t => {
  const image = photo('tv_phone.png', { filename: 'phone.png', mime: 'image/png', size: 8 });
  for (const adapterType of ['copilot-cli', 'dsh']) {
    const { done, downloaded } = await runPhotoTurn(t, {
      adapterType, deviceId: 'stackchan', phone: true,
      receipts: [{ action: 'phone_screenshot', sessionId: 's_current', frameCount: 1, attachments: [image] }],
    });
    assert.deepEqual(done.attachments, [image]);
    assert.deepEqual(downloaded, [image.url]);
  }
});

test('tool output rejects unauthorized/malformed and non-image references, deduplicates and caps photos and total', async (t) => {
  const first = photo('first', { url: '/api/attachments/%6Fwner/first' });
  const receipts = [
    { attachments: [
      photo('cross', { url: '/api/attachments/other/cross' }),
      photo('escape', { url: '/api/attachments/owner/%2e%2e' }),
      photo('malformed', { url: '/api/attachments/owner/%x0' }),
      photo('absolute', { url: 'https://hub.example.test/api/attachments/owner/absolute' }),
      photo('text', { mime: 'text/plain' }),
      photo('large', { size: 20 * 1024 * 1024 + 1 }),
      photo('negative', { size: -1 }),
      first, photo('second', { mime: undefined, size: undefined }),
    ] },
    { attachments: [photo('first'), photo('third'), photo('fourth'), photo('fifth')] },
  ];
  const { done, downloaded } = await runPhotoTurn(t, { receipts });
  assert.deepEqual(done.attachments.map(({ attachmentId }) => attachmentId), ['first', 'second', 'third', 'fourth']);
  assert.equal(done.attachments[1].mime, 'image/jpeg');
  assert.equal(Object.hasOwn(done.attachments[1], 'size'), false);
  assert.deepEqual(downloaded, ['first', 'second', 'first', 'third', 'fourth'].map((id) => `/api/attachments/owner/${id}`));

  const explicit = [
    photo('first', { url: '/api/attachments/owner/explicit-first' }),
    photo('explicit-second', { url: '/api/attachments/%6fwner/second' }),
    ...Array.from({ length: 6 }, (_, i) => photo(`file_${i}`)),
  ];
  const merged = await runPhotoTurn(t, { receipts, explicit });
  assert.deepEqual(merged.done.attachments.map(({ attachmentId }) => attachmentId), [
    ...explicit.map(({ attachmentId }) => attachmentId), 'third', 'fourth',
  ]);
});

test('device-posted prompt turns do not echo under either result shape, and relay-only has no capture tool', async (t) => {
  const attachments = [photo('already-posted')];
  for (const receipt of [{ turnPosted: true }, { turn: { ok: true } }]) {
    const { persisted, done } = await runPhotoTurn(t, { receipts: [{ ...receipt, attachments }] });
    assert.deepEqual(persisted.find(({ role }) => role === 'assistant').attachments, []);
    assert.equal(persisted.find(({ role }) => role === 'assistant').toolEvents.length, 1);
    assert.deepEqual(done.attachments, []);
  }
  const relay = await runPhotoTurn(t, { relayOnly: true });
  assert.deepEqual(relay.persisted, []);
  assert.equal(relay.done.attachments, undefined);
});

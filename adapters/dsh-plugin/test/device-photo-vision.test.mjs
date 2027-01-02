import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebAgentHubBridge } from '../../shared/bridge.mjs';
import { buildDeviceSensoryTools } from '../../shared/bridge/device-tools.mjs';
import { createInteractiveWrap } from '../../shared/interactive-wrap.mjs';
import { createHubToolRegistry } from '../src/hubToolRegistry.mjs';
import { isReadonlyDiagnosticTool, isRestrictedToolMode, isToolAllowedUnderLocalEditPolicy } from '../../shared/policy.mjs';
import { formatHubToolError } from '../../shared/interactive-wrap.mjs';

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xd9]);

async function fixture(t, { visionError = '', image = JPEG, frameCount = 1, workspaceAlias = false, tv = false } = {}) {
  const realWorkspace = await fs.mkdtemp(path.join(os.tmpdir(), 'hub-photo-vision-'));
  t.after(() => fs.rm(realWorkspace, { recursive: true, force: true }));
  const workspaceDir = workspaceAlias ? path.join(realWorkspace, 'workspace-alias') : realWorkspace;
  if (workspaceAlias) await fs.symlink(await fs.realpath(realWorkspace), workspaceDir,
    process.platform === 'win32' ? 'junction' : 'dir');
  const requests = [];
  const apiRequests = [];
  const warnings = [];
  const signal = new AbortController().signal;
  const attachments = Array.from({ length: frameCount }, (_, i) => {
    const attachmentId = tv ? `tv_screen_${i}.jpg` : `photo-${i}`;
    return { attachmentId, filename: `photo-${i}.jpg`, mime: 'image/jpeg', size: image.length, url: `/api/attachments/owner/${attachmentId}` };
  });
  const bridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example.test', hostToken: 'fixture', logger: { warn(message) { warnings.push(message); } },
    async fetchImpl(url, options) {
      const pathname = new URL(url).pathname;
      requests.push({ pathname, ...options });
      if (pathname.startsWith('/api/attachments/')) return new Response(image);
      if (pathname === '/api/devices') return Response.json({ ok: true, devices: [{ deviceId: 'camera', online: true }] });
      if (pathname === '/api/devices/camera/command') return Response.json({ ok: true, deviceOnline: true, command: { commandId: 'capture' } });
      if (pathname.includes('/commands/capture')) return Response.json({
        ok: true, status: 'completed', result: { ok: true, sessionId: 'session', frameCount, attachments },
      });
      if (pathname === '/api/capabilities/vision/analyze') return Response.json(visionError
        ? { ok: false, code: 'VISION_NOT_CONFIGURED', error: visionError }
        : { ok: true, text: '桌面上有一只红杯子。', provider: 'vision', model: 'fast-vision' }, { status: visionError ? 503 : 200 });
      throw new Error(`Unexpected request ${pathname}`);
    },
  });
  t.after(() => bridge.stop());
  const hubRequest = bridge._hubApiRequest.bind(bridge);
  bridge._hubApiRequest = (method, url, body, options) => {
    apiRequests.push({ method, url, options });
    return hubRequest(method, url, body, options);
  };
  const tool = buildDeviceSensoryTools(bridge, { sessionId: 'session', memberId: 'owner', workspaceDir, signal })
    .find((spec) => spec.name === (tv ? 'tv_capture_screen' : 'device_take_photo'));
  return { tool, requests, apiRequests, warnings, workspaceDir, signal };
}

function registerPhotoTool(t, h, { modalities = ['text', 'image'], noStore = false, saveFails = false } = {}) {
  const wrap = createInteractiveWrap({ turnId: 'turn', sessionId: 'session', signal: h.signal, onRequest() {} });
  t.after(() => wrap.stop());
  wrap.start();
  const lookups = [], saves = [];
  const agent = { session: { requestHeader: () => ({ config: { provider: 'deepseek-official', model: 'deepseek-flash' } }) } };
  const ctx = { get(key) {
    if (key === 'llm') return { async resolveModelInfo(...args) {
      lookups.push(args);
      return { inputModalities: modalities };
    } };
    if (key === 'attachments' && !noStore) return { async saveImages(images) {
      saves.push(images);
      if (saveFails) throw new Error('store failed');
      return images.map(() => ({ attachmentId: 'saved-image' }));
    } };
  } };
  const registry = createHubToolRegistry({ ctx, activeByDshSession: new Map([['session', {
    agent, workspaceDir: h.workspaceDir, signal: h.signal, executionMode: 'readonly', ownsTool: () => true,
  }]]), isReadonlyDiagnosticTool, isRestrictedToolMode, formatHubToolError,
  isDshReadonlyTool: (name) => isToolAllowedUnderLocalEditPolicy(name, 'readonly') });
  t.after(() => registry.disposeAll());
  let registered;
  registry.register({ register(spec) { registered = spec; } }, 'session', [wrap.wrapTool(h.tool)], false);
  return { registered, lookups, saves };
}

test('text-only routes analyze the newest frame once with host auth, question, and a 12s bound', async (t) => {
  const h = await fixture(t, { frameCount: 3 });
  const question = '杯子是什么颜色？';
  const result = await h.tool.execute({ deviceId: 'camera', question, maxFrames: 3, sourceMode: 'stream_sample' }, { imageInputSupported: false });
  assert.equal(result.ok, true);
  assert.equal(result.frameCount, 3);
  assert.equal(result.visualSummary.text, '桌面上有一只红杯子。');
  assert.equal(result.visualSummary.frameIndex, 2);
  assert.equal(result.imageInjected, undefined);
  const command = JSON.parse(h.requests.find(r => r.pathname.endsWith('/command')).body);
  assert.equal(command.payload.maxFrames, 3);
  assert.equal(command.payload.sourceMode, 'stream_sample');
  const vision = h.requests.filter((r) => r.pathname === '/api/capabilities/vision/analyze');
  assert.equal(vision.length, 1);
  assert.equal(vision[0].headers['X-Hub-Host-Token'], 'fixture');
  assert.equal(JSON.parse(vision[0].body).prompt, question);
  assert.equal(JSON.parse(vision[0].body).imageBase64, JPEG.toString('base64'));
  assert.ok(vision[0].signal);
  assert.equal(h.apiRequests.find((r) => r.url === '/api/capabilities/vision/analyze').options.timeoutMs, 12_000);
});

test('native DSH image output crosses the interactive wrapper with no extra vision request; save failures fall back', async (t) => {
  for (const saveFails of [false, true]) {
    const h = await fixture(t);
    const { registered, lookups } = registerPhotoTool(t, h, { saveFails });
    const output = await registered.execute({ deviceId: 'camera' });
    const blocks = registered.output.render({}, output);
    assert.equal(blocks.some((b) => b.type === 'image'), !saveFails);
    assert.equal(h.requests.filter((r) => r.pathname === '/api/capabilities/vision/analyze').length, Number(saveFails));
    assert.equal(lookups.length, 1);
    if (saveFails) assert.equal(JSON.parse(blocks[0].text).visualSummary.text, '桌面上有一只红杯子。');
  }
});

test('TV screen tool provides native DSH image output or a text-only vision description', async (t) => {
  for (const modalities of [['text', 'image'], ['text']]) {
    const h = await fixture(t, { tv: true });
    const { registered, saves } = registerPhotoTool(t, h, { modalities });
    const output = await registered.execute({ deviceId: 'camera' });
    assert.equal(JSON.parse(output).ok, true);
    const vision = h.requests.find((r) => r.pathname === '/api/capabilities/vision/analyze');
    if (modalities.includes('image')) {
      assert.equal(saves.length, 1);
      assert.ok(registered.output.render({}, output).some((block) => block.type === 'image'));
      assert.equal(vision, undefined);
    } else {
      assert.equal(saves.length, 0);
      assert.equal(JSON.parse(vision.body).featureTag, 'tv_capture_screen');
      assert.match(JSON.parse(output).hint, /缓存电视画面/);
    }
  }
});

test('materialized workspace-alias photos reach native DSH and text fallback without spurious errors', async (t) => {
  for (const options of [{}, { modalities: ['text'] }, { noStore: true },
    { modalities: ['text'], analyzeIfNeeded: false }]) {
    const h = await fixture(t, { workspaceAlias: true });
    const { registered, lookups, saves } = registerPhotoTool(t, h, options);
    const output = await registered.execute({ deviceId: 'camera',
      ...(options.analyzeIfNeeded === false ? { analyzeIfNeeded: false } : {}) });
    const result = JSON.parse(output);
    const native = !options.modalities && !options.noStore;
    const fallback = !native && options.analyzeIfNeeded !== false;
    assert.equal(result.ok, true);
    assert.ok(result.localPaths.every((file) => file.startsWith(h.workspaceDir + path.sep)));
    assert.equal(result.imageInjected === true, native);
    assert.equal(result.imageOutputError, undefined);
    assert.equal(result.visionFallbackError, undefined);
    assert.equal(Boolean(result.visualSummary), fallback);
    if (fallback) assert.equal(result.visualSummary.text, '桌面上有一只红杯子。');
    assert.equal(registered.output.render({}, output).some((b) => b.type === 'image'), native);
    assert.equal(saves.length, Number(native));
    assert.equal(lookups.length, 1);
    assert.equal(h.requests.filter((r) => r.pathname.includes('/vision/analyze')).length, Number(fallback));
  }
});

test('Vision Broker rejects traversal, prefix collisions and upload/image symlink escapes in alias workspaces', async (t) => {
  for (const kind of ['traversal', 'prefix', 'image-link', 'upload-link']) {
    const h = await fixture(t, { workspaceAlias: true });
    const result = await h.tool.execute({ deviceId: 'camera' }, {
      imageInputSupported: false,
      async prepareImageOutput(photo) {
        const uploads = path.join(h.workspaceDir, '.hub-uploads');
        const outside = path.join(h.workspaceDir, 'outside.jpg');
        await fs.writeFile(outside, JPEG);
        let candidate = photo.localPath;
        if (kind === 'traversal') candidate = '.hub-uploads/../outside.jpg';
        if (kind === 'prefix') {
          await fs.mkdir(uploads + '-other');
          candidate = path.join(uploads + '-other', 'photo.jpg');
          await fs.writeFile(candidate, JPEG);
        }
        if (kind === 'image-link') {
          candidate = path.join(uploads, 'escape.jpg');
          await fs.symlink(await fs.realpath(outside), candidate);
        }
        if (kind === 'upload-link') {
          await fs.rename(uploads, uploads + '-other');
          await fs.symlink(await fs.realpath(uploads + '-other'), uploads,
            process.platform === 'win32' ? 'junction' : 'dir');
        }
        return { ...photo, localPath: candidate, localPaths: [candidate] };
      },
    });
    assert.equal(result.ok, true);
    assert.match(result.visionFallbackError, /traversal|escapes|symlink/);
    assert.equal(h.requests.some((r) => r.pathname.includes('/vision/analyze')), false);
  }
});

test('unconfigured vision and invalid image bytes report a Chinese fallback without losing the photo', async (t) => {
  for (const options of [{ visionError: 'not configured' }, { image: Buffer.from('fake image') }, { image: Buffer.alloc(2 * 1024 * 1024 + 1) }]) {
    const h = await fixture(t, options);
    const result = await h.tool.execute({ deviceId: 'camera' }, { imageInputSupported: false });
    assert.equal(result.ok, true);
    assert.equal(result.attachments.length, 1);
    assert.ok(result.visionFallbackError);
    assert.match(result.hint, /拍照成功|请勿猜测/);
    assert.ok(h.warnings.length);
    if (options.visionError) assert.match(result.visionFallbackError, /vision_model/);
    else assert.equal(h.requests.some((r) => r.pathname.includes('/vision/analyze')), false);
  }
});

test('image/unknown routes and explicit analyzeIfNeeded=false do not pay for cloud vision; defaults stay single', async (t) => {
  for (const imageInputSupported of [true, undefined, false]) {
    const h = await fixture(t);
    const result = await h.tool.execute({ deviceId: 'camera', ...(imageInputSupported === false ? { analyzeIfNeeded: false } : {}) }, { imageInputSupported });
    assert.equal(result.frameCount, 1);
    const command = JSON.parse(h.requests.find(r => r.pathname.endsWith('/command')).body);
    assert.equal(command.payload.maxFrames, 1);
    assert.equal(command.payload.sourceMode, 'auto');
    assert.equal(h.requests.some((r) => r.pathname.includes('/vision/analyze')), false);
  }
});

test('photo sampling rejects invalid parameters before any device or cloud request', async (t) => {
  const h = await fixture(t);
  for (const args of [{ maxFrames: 0 }, { maxFrames: 4 }, { maxFrames: 1.5 }, { maxFrames: '2' },
    { sourceMode: 'background' }, { analyzeIfNeeded: 'yes' }, { question: 'x'.repeat(1001) }]) {
    const result = await h.tool.execute(args);
    assert.equal(result.code, 'INVALID_PHOTO_PARAMETERS');
  }
  assert.deepEqual(h.requests, []);
});

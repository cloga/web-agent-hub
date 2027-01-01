import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createHubToolRegistry } from '../src/hubToolRegistry.mjs';
import { buildDeviceSensoryTools } from '../../shared/bridge/device-tools.mjs';
import { isBuiltinReadTool, isRestrictedToolMode, isToolAllowedUnderLocalEditPolicy, isReadonlyDiagnosticTool } from '../../shared/policy.mjs';
import { formatHubToolError } from '../../shared/interactive-wrap.mjs';

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xd9]);

async function fixture(t, { modalities = ['text', 'image'], saveError, resolveError, noStore = false, paths, imageLimits } = {}) {
  const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-tool-image-'));
  t.after(() => fs.rm(workspaceDir, { recursive: true, force: true }));
  await fs.mkdir(path.join(workspaceDir, '.hub-uploads'));
  const localPath = path.join(workspaceDir, '.hub-uploads', 'photo.jpg');
  await fs.writeFile(localPath, JPEG);
  const lookups = [];
  const saves = [];
  const saved = { attachmentId: 'durable-photo', mediaType: 'image/jpeg', width: 1, height: 1, bytes: JPEG.length };
  let outputPaths = paths || [localPath];
  const ctx = { get(key) {
    if (key === 'llm') return { async resolveModelInfo(...args) {
      lookups.push(args);
      if (resolveError) throw new Error(resolveError);
      return { inputModalities: modalities };
    } };
    if (key === 'attachments' && !noStore) return { imageLimits, async saveImages(images) {
      saves.push(images);
      if (saveError) throw new Error(saveError);
      return images.map(() => saved);
    } };
  } };
  const agent = { session: { requestHeader: () => ({ config: { provider: 'deepseek-official', model: 'deepseek-flash' } }) },
    options: { provider: 'wrong-provider', model: 'wrong-model' } };
  const signal = new AbortController().signal;
  const active = { agent, workspaceDir, signal, executionMode: 'readonly' };
  const registry = createHubToolRegistry({ ctx, activeByDshSession: new Map([['session', active]]),
    isReadonlyDiagnosticTool, isRestrictedToolMode,
    isDshReadonlyTool: (name) => isToolAllowedUnderLocalEditPolicy(name, 'readonly'), formatHubToolError });
  t.after(() => registry.disposeAll());
  const tools = new Map();
  registry.register({ register(spec) { tools.set(spec.name, spec); return () => tools.delete(spec.name); } },
    'session', [{ name: 'device_take_photo', async execute() { return { ok: true, localPaths: outputPaths }; } }], false);
  const spec = tools.get('device_take_photo');
  return { workspaceDir, localPath, agent, signal, lookups, saves, saved, spec, active,
    setPaths(value) { outputPaths = value; } };
}

for (const name of ['device_show_image', 'screen_push']) test(`safe_readonly DSH voice turns can register and execute ${name}`, async (t) => {
  let camera;
  const bridge = { async _hubApiRequest(method, path, body) {
    if (path.startsWith('/api/devices?')) return { ok: true, data: { ok: true, devices: [{ deviceId: 'sc', supportedCommands: [name] }] } };
    if (method === 'POST') camera = body.payload.kind === 'camera';
    if (method === 'POST') return { ok: true, data: { ok: true, deviceOnline: true, command: { commandId: 'cmd' } } };
    return { ok: true, data: { ok: true, status: 'completed', result: { ok: true, displayed: true, durationSec: 15,
      ...(camera && { mode: 'snapshot_refresh', cameraDeviceId: 'lens' }),
      ...(name === 'screen_push' ? { target: 'stackchan', route: 'rgb565', cleared: false, code: 'OK' } : {}) } } };
  } };
  const agent = {};
  const registry = createHubToolRegistry({ ctx: {}, activeByDshSession: new Map([['voice', { agent, executionMode: 'readonly' }]]),
    isReadonlyDiagnosticTool, isRestrictedToolMode, isDshReadonlyTool: (tool) => isToolAllowedUnderLocalEditPolicy(tool, 'readonly'), formatHubToolError });
  t.after(() => registry.disposeAll());
  let tool;
  registry.register({ register(spec) { if (spec.name === name) tool = spec; return () => {}; } },
    'voice', buildDeviceSensoryTools(bridge, { sessionId: 'current' }), false);
  const result = JSON.parse(await tool.execute({ url: 'https://img.example/p.png',
    ...(name === 'screen_push' ? { target: 'stackchan', kind: 'image' } : {}) }, { agent }));
  assert.equal(result.displayed, true);
  assert.match(result.hint, /原图/);
  if (name === 'screen_push') {
    const page = JSON.parse(await tool.execute({ kind: 'webpage', target: 'stackchan', url: 'https://public.example/' }, { agent }));
    assert.equal(page.displayed, true);
    assert.match(page.hint, /原始公网链接/);
    const shot = JSON.parse(await tool.execute({ kind: 'camera', target: 'stackchan', refreshSec: 4 }, { agent }));
    assert.equal(shot.mode, 'snapshot_refresh');
    assert.equal(shot.cameraDeviceId, 'lens');
    assert.match(shot.hint, /快照/);
  }
});

test('readonly policy allows read_image without enabling write or execution tools', () => {
  assert.equal(isBuiltinReadTool('read_image'), true);
  for (const name of ['read_image', 'device_take_photo']) assert.equal(isToolAllowedUnderLocalEditPolicy(name, 'readonly'), true);
  for (const name of ['bash', 'write_file', 'apply_patch', 'exec']) assert.equal(isToolAllowedUnderLocalEditPolicy(name, 'readonly'), false);
});

test('repeated image outputs reuse the first block without rewriting prior renders', async (t) => {
  const h = await fixture(t);
  h.active.imageHashes = new Set();
  const capture = () => h.spec.execute({}, { agent: h.agent, signal: h.signal });
  const first = await capture();
  const previous = h.spec.output.render({}, first);
  const next = await capture();
  assert.equal(h.saves.length, 1);
  assert.equal(previous[1].type, 'image');
  assert.deepEqual(h.spec.output.render({}, first), previous);
  assert.deepEqual(h.spec.output.render({}, next).map((block) => block.type), ['text']);
  assert.equal(JSON.parse(next).imageReused, true);
});

test('Hub tools emit durable image blocks for the exact routed image model and retain string output', async (t) => {
  const h = await fixture(t);
  const result = await h.spec.execute({}, { agent: h.agent, signal: h.signal });
  assert.equal(typeof result, 'string');
  const blocks = h.spec.output.render({}, result);
  assert.deepEqual(h.lookups[0], ['deepseek-official', 'deepseek-flash', h.signal]);
  assert.equal(h.lookups.length, 1, 'one exact-route decision per execution');
  assert.deepEqual(h.saves[0], [{ data: JPEG, mediaType: 'image/jpeg', name: 'photo.jpg' }]);
  assert.equal(JSON.parse(blocks[0].text).imageInjected, true);
  assert.equal(Object.hasOwn(JSON.parse(blocks[0].text), '_dshImageAttachments'), false);
  assert.deepEqual(blocks[1], { type: 'image', attachment: h.saved });
  assert.deepEqual(h.spec.output.render({}, result), blocks, 'durable output can be rendered again without a cache');
});

test('text models, missing metadata/store, and attachment save failures never emit image blocks', async (t) => {
  for (const options of [{ modalities: ['text'] }, { modalities: undefined, noStore: true },
    { modalities: null }, { noStore: true }, { saveError: 'disk full' }]) {
    const h = await fixture(t, options);
    const result = await h.spec.execute({});
    assert.deepEqual(h.spec.output.render({}, result).map((b) => b.type), ['text']);
    assert.equal(JSON.parse(result).imageInjected, undefined);
    if (!options.saveError) {
      assert.equal(h.saves.length, 0);
      assert.equal(JSON.parse(result).imageOutputError, undefined, 'unsupported images are not an output error');
    }
    else assert.match(JSON.parse(result).imageOutputError, /disk full/);
  }
});

test('route resolution errors remain explicit and fail closed without retrying the same decision', async (t) => {
  const h = await fixture(t, { resolveError: 'model registry unavailable' });
  const result = await h.spec.execute({});
  assert.match(JSON.parse(result).imageOutputError, /model registry unavailable/);
  assert.equal(h.lookups.length, 1);
  assert.equal(h.saves.length, 0);
  assert.deepEqual(h.spec.output.render({}, result).map((b) => b.type), ['text']);
});

test('workspace symlink or junction accepts alias, canonical and relative uploads but rejects escapes', async (t) => {
  const h = await fixture(t);
  const realWorkspace = await fs.realpath(h.workspaceDir);
  const alias = path.join(h.workspaceDir, 'workspace-alias');
  await fs.symlink(realWorkspace, alias, process.platform === 'win32' ? 'junction' : 'dir');
  h.active.workspaceDir = alias;
  for (const candidate of [path.join(alias, '.hub-uploads', 'photo.jpg'),
    path.join(realWorkspace, '.hub-uploads', 'photo.jpg'), '.hub-uploads/photo.jpg']) {
    h.setPaths([candidate]);
    const output = await h.spec.execute({});
    assert.equal(JSON.parse(output).imageInjected, true, candidate);
    assert.equal(h.spec.output.render({}, output)[1].type, 'image');
  }
  const prefix = path.join(alias, '.hub-uploads-other');
  await fs.mkdir(prefix);
  await fs.writeFile(path.join(prefix, 'photo.jpg'), JPEG);
  const outside = path.join(alias, 'outside.jpg');
  await fs.writeFile(outside, JPEG);
  const escapingLink = path.join(alias, '.hub-uploads', 'escape.jpg');
  await fs.symlink(await fs.realpath(outside), escapingLink);
  for (const [candidate, expected] of [[path.join(prefix, 'photo.jpg'), /escapes/],
    [outside, /escapes/], [alias + '-other/.hub-uploads/photo.jpg', /escapes/],
    ['.hub-uploads/../outside.jpg', /traversal/], [escapingLink, /symlink/]]) {
    h.setPaths([candidate]);
    assert.match(JSON.parse(await h.spec.execute({})).imageOutputError, expected);
  }
  assert.equal(h.saves.length, 3, 'no escaped image is stored');
});

test('route lookup falls back to agent options only when header config is absent', async (t) => {
  const h = await fixture(t);
  h.agent.session.requestHeader = () => ({});
  await h.spec.execute({});
  assert.deepEqual(h.lookups[0].slice(0, 2), ['wrong-provider', 'wrong-model']);
});

test('native image output rejects traversal, outside paths, symlinks, fake images and byte/count limits', async (t) => {
  const h = await fixture(t);
  const outside = path.join(h.workspaceDir, 'outside.jpg');
  await fs.writeFile(outside, JPEG);
  const link = path.join(h.workspaceDir, '.hub-uploads', 'link.jpg');
  await fs.symlink(outside, link);
  const fake = path.join(h.workspaceDir, '.hub-uploads', 'fake.jpg');
  await fs.writeFile(fake, 'not an image');
  const big = path.join(h.workspaceDir, '.hub-uploads', 'big.jpg');
  await fs.writeFile(big, Buffer.alloc(2 * 1024 * 1024 + 1));
  for (const [paths, expected] of [[[outside], /escapes/], [[link], /symlink/], [[fake], /signature/],
    [[big], /byte limits/], [[h.localPath + '/../photo.jpg'], /traversal/], [Array(4).fill(h.localPath), /3 images/]]) {
    h.setPaths(paths);
    const result = await h.spec.execute({});
    assert.match(JSON.parse(result).imageOutputError, expected);
    assert.equal(h.saves.length, 0);
    assert.equal(h.spec.output.render({}, result).length, 1);
  }
  h.active.executionMode = 'no_tools';
  assert.equal(JSON.parse(await h.spec.execute({})).code, 'READONLY_POLICY_DENIED');
});

test('three images succeed, but a stricter attachment-store aggregate limit is respected', async (t) => {
  const h = await fixture(t);
  h.setPaths(Array(3).fill(h.localPath));
  assert.equal(h.spec.output.render({}, await h.spec.execute({})).length, 4);
  const limited = await fixture(t, { imageLimits: { maxMessageImageBytes: JPEG.length * 2 } });
  limited.setPaths(Array(3).fill(limited.localPath));
  assert.match(JSON.parse(await limited.spec.execute({})).imageOutputError, /total byte limits/);
  assert.equal(limited.saves.length, 0);
  await fs.rm(path.join(limited.workspaceDir, '.hub-uploads'), { recursive: true });
  await fs.symlink(path.join(h.workspaceDir, '.hub-uploads'), path.join(limited.workspaceDir, '.hub-uploads'));
  assert.match(JSON.parse(await limited.spec.execute({})).imageOutputError, /root must not be a symlink/);
});

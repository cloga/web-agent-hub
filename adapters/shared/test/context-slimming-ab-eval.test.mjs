import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildToolOutputSlice, createTurnToolContext } from '../bridge/tool-output-slice.mjs';
import { guardCopilotToolResult, guardDshToolResult, guardToolOutput, resolveToolGuardConfig, truncateToolOutput } from '../toolGuards.mjs';
import { createReadonlyToolExecutor } from '../readonlyToolExecutor.mjs';
import { createTurnRunawayGuard, fingerprintRunawayArgs } from '../runawayGuard.mjs';
import { prepareToolImageOutput, renderToolImageOutput } from '../../dsh-plugin/src/toolImageOutput.mjs';

function turn(t, session = 'fixture') {
  const context = createTurnToolContext(session, {});
  t.after(() => context.spill.close());
  return context;
}

const noise = 'trace=ok\n'.repeat(4551);
const secret = ['ghp', 'x'.repeat(36)].join('_');
const fixtures = [
  ['log: root cause', `${noise}cause=overflow\n${noise}`, 'cause=', 'overflow'],
  ['json: nested state', JSON.stringify({ a: noise, b: { state: 'paused' }, c: noise }), '"state"', 'paused'],
  ['voice: diagnostic', `${noise}fault=timeout\n${noise}`, 'fault=', 'timeout', true],
  ['voice: counters', `${noise}count=1024\n${noise}`, 'count=', '1024', true],
  ['multibyte: unit', `${noise}单位=千瓦时\n${noise}`, '单位=', '千瓦时'],
  ['many lines: failing check', `${noise}test=rollback\n${noise}`, 'test=', 'rollback'],
  ['single line: offset', `${'a'.repeat(47000)}reason=deadline${'b'.repeat(45000)}`, 'reason=', 'deadline'],
  ['start: category', `type=retry\n${noise}${noise}`, 'type=', 'retry'],
  ['end: outcome', `${noise}${noise}final=passed`, 'final=', 'passed'],
  ['short: status', 'status=healthy', 'status=', 'healthy'],
  ['failure: stderr', `${secret}\n${noise}exit=127\n${noise}`, 'exit=', '127', false, true],
  ['failure: stack', `${noise}${secret}\nframe=fatal\n${noise}${secret}`, 'frame=', 'fatal', true, true],
];

test('A/B: fixed evidence retrieval, including full cost of the targeted slice', async (t) => {
  let oldChars = 0, newChars = 0, oldRecall = 0, newRecall = 0;
  for (const [question, raw, query, expected, isVoiceTurn, failed] of fixtures) {
    const context = turn(t);
    const config = resolveToolGuardConfig({}, { isVoiceTurn, toolContext: context });
    const baseline = failed ? raw : truncateToolOutput(raw, isVoiceTurn ? 12_000 : 64_000).text;
    oldChars += baseline.length;
    oldRecall += Number(baseline.includes(expected));
    const result = Object.freeze({ textResultForLlm: raw, resultType: failed ? 'failure' : 'success' });
    const guarded = guardCopilotToolResult(result, config)?.modifiedResult ?? result;
    assert.equal(guarded.resultType, result.resultType);
    const preview = guarded.textResultForLlm;
    assert.ok(preview.length <= (isVoiceTurn ? 6000 : 16000), question);
    let candidate = preview;
    if (!preview.includes(query)) {
      const spillId = preview.match(/spill_[0-9a-f]{32}/)?.[0];
      const slice = await buildToolOutputSlice(context).execute({ spillId, query, limitChars: 256 });
      assert.equal(slice.ok, true, question);
      assert.ok(slice.text.includes(expected), question);
      candidate += JSON.stringify(slice);
    }
    assert.ok(!candidate.includes(secret), question);
    newChars += candidate.length;
    newRecall += Number(candidate.includes(expected));
  }
  t.diagnostic(JSON.stringify({ oldChars, newChars, oldRecall, newRecall }));
  assert.equal(oldRecall, 5);
  assert.equal(newRecall, fixtures.length);
  assert.ok(newRecall >= oldRecall && newChars < oldChars * 0.35);
});

test('A/B: voice diagnostic and telemetry repeats execute once per normalized input', async () => {
  const metrics = { readCacheHits: 0 };
  const executor = createReadonlyToolExecutor({ metrics });
  const calls = ['list_devices', 'device_get_diagnostics', 'get_host_telemetry'];
  let baseline = 0, candidate = 0;
  for (let step = 0; step < 5; step++) {
    for (const name of calls) {
      const args = { scope: step % 2 ? { b: 2, a: 1 } : { a: 1, b: 2 } };
      const run = () => ({ ok: true, result: name });
      baseline++;
      const result = await executor.execute({ name, args, run() { candidate++; return run(); } });
      assert.deepEqual(result, run());
    }
  }
  assert.deepEqual([baseline, candidate, metrics.readCacheHits], [15, 3, 12]);
});

test('completed reads: barriers fence pending reads, evict LRU and retry structured failures', async () => {
  const executor = createReadonlyToolExecutor();
  let runs = 0;
  const read = (id) => ({ name: 'list_devices', args: { id }, run: () => ++runs });
  const write = { name: 'unknown', run: () => 'written' };
  await Promise.all([executor.execute(read(0)), executor.execute(write)]);
  assert.equal(await executor.execute(read(0)), 2);
  await executor.execute(write);
  for (let i = 0; i < 65; i++) await executor.execute(read(i));
  assert.equal(await executor.execute(read(0)), 68);
  await executor.execute({ ...read(65), run: () => JSON.stringify({ ok: false }) });
  assert.equal(await executor.execute(read(65)), 69);
});

test('A/B: 15-step voice and deep direct chat complete despite warnings, retries and hard host defaults', () => {
  for (const [advisory, steps, warn, env] of [
    ['voice', 15, 8, {}], ['direct', 40, 25, {}],
    ['voice', 15, 6, { HUB_VOICE_TOOL_CALL_WARN: '6' }], ['direct', 40, 9, { HUB_DIRECT_TOOL_CALL_WARN: '9' }],
  ]) {
    const guard = createTurnRunawayGuard({ advisory, env: { ...env, HUB_TURN_TOOL_CALL_CAP: '1', HUB_PROGRESS_LEASE_WINDOW: '1' } });
    const notices = [];
    const baseline = Array.from({ length: steps }, (_, i) => String(i + 1));
    const completed = [];
    for (const id of baseline) {
      const name = Number(id) <= 2 ? 'view' : 'probe';
      assert.equal(guard.denyToolForWrapup(name, id), undefined);
      guard.observeRootToolStart(name, id, fingerprintRunawayArgs({}));
      guard.observeToolFinish({ callId: id, outcomeHash: 'same', outcomeKind: name === 'view' ? 'success' : 'error' });
      const notice = guard.takePendingNudge();
      if (notice) notices.push([Number(id), notice]);
      if (guard.isBreached()) break;
      completed.push(id);
    }
    assert.deepEqual(completed, baseline);
    assert.deepEqual(notices.map(([step]) => step), [2, 4, warn]);
    assert.match(notices.at(-1)[1], /并行独立只读/);
  }
});

test('DSH error ingestion is append-only and no raw secret reaches disk, preview or complete pagination', (t) => {
  const context = turn(t);
  const config = resolveToolGuardConfig({}, { toolContext: context });
  const writes = [];
  const write = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (fd, body) => {
    if (process.platform !== 'win32') assert.equal(fs.fstatSync(fd).mode & 0o777, 0o600);
    assert.ok(!body.includes(secret));
    writes.push(body);
    return write(fd, body);
  });
  const raw = `${secret}\n${noise}first\n${secret}\n${noise}last\n${secret}`;
  const history = Object.freeze([Object.freeze({ role: 'system', content: 'stable' }), Object.freeze({ role: 'tool', content: 'prior' })]);
  const before = JSON.stringify(history);
  const incoming = { isError: true, content: raw, error: { message: raw, info: { code: 'FAILED' } } };
  guardDshToolResult(incoming, config);
  const appended = [...history, incoming];
  assert.equal(JSON.stringify(appended.slice(0, -1)), before);
  assert.equal(incoming.isError && incoming.error.info.code, 'FAILED');
  assert.ok(!JSON.stringify(incoming).includes(secret));
  const spillId = incoming.content.match(/spill_\w+/)[0];
  let body = '';
  while (body.length < writes[0].length) {
    const page = context.spill.read({ spillId, offsetChars: body.length });
    assert.ok(page.ok && page.text.length > 0);
    body += page.text;
  }
  assert.deepEqual(writes, [raw.replaceAll(secret, '[REDACTED:GITHUB_TOKEN]')]);
  assert.equal(body, writes[0]);
  assert.equal(context.metrics.toolSpills, 1);
  assert.equal(context.metrics.toolCharsSaved, body.length - incoming.content.length);
});

test('turn capability, LRU, disposal and explicit oversize/rollback behavior', (t) => {
  const a = turn(t), b = turn(t);
  const cfg = resolveToolGuardConfig({}, { toolContext: a });
  const ids = Array.from({ length: 16 }, () => guardToolOutput(noise, cfg).spill.spillId);
  const first = { spillId: ids[0] };
  assert.equal(b.spill.read(first).code, 'SPILL_UNAVAILABLE');
  assert.equal(a.spill.read({ spillId: '../body' }).ok, false);
  assert.equal(a.spill.read({ ...first, limitChars: -1 }).ok, false);
  assert.equal(a.spill.read(first).ok, true);
  guardToolOutput(noise, cfg);
  assert.equal(a.spill.read({ spillId: ids[1] }).ok, false);
  assert.equal(a.spill.read(first).ok, true);
  a.spill.close();
  assert.equal(a.spill.read(first).ok, false);
  const fallback = resolveToolGuardConfig({ WEB_AGENT_HUB_TOOL_OUTPUT_SPILL: 'false' }, { toolContext: b });
  assert.equal(guardToolOutput(noise, fallback).text, noise);
  const over = guardToolOutput('a'.repeat(4194305), resolveToolGuardConfig({}, { toolContext: b }));
  assert.match(over.text, /NOT recoverable/);
});

test('A/B: identical image frames are injected once, without changing prior rendered output', async (t) => {
  const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'image-ab-'));
  t.after(() => fs.rmSync(workspaceDir, { recursive: true, force: true }));
  const localPath = path.join(workspaceDir, '.hub-uploads', 'frame.jpg');
  fs.mkdirSync(path.dirname(localPath));
  fs.writeFileSync(localPath, Buffer.from([255, 216, 255, 217]));
  const ctx = { attachments: { saveImages: async () => [{ attachmentId: 'frame' }] } };
  const frames = async (imageHashes) => {
    const frame = () => prepareToolImageOutput(ctx, { localPath }, { workspaceDir, supported: true, imageHashes });
    const first = await frame();
    const second = await frame();
    return [first, second].flatMap(renderToolImageOutput).filter((block) => block.type === 'image').length;
  };
  assert.equal(await frames(), 2);
  assert.equal(await frames(turn(t).imageHashes), 1);
});

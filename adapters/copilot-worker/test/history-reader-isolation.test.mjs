import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  extractTopLevelEventType,
  parseFilteredLineBuffer,
  serializeHistoryParserState,
} from '../src/historyParser.mjs';
import {
  createCopilotSessionHistoryStore,
  readCopilotHistoryDeltaSync,
  readCopilotHistoryTailSync,
} from '../src/historyReader.mjs';
import { createCopilotHubBridge } from '../src/index.mjs';
import { INCLUDE_FILES } from '../src/releaseBundle.mjs';
import { readCopilotSessionHistory } from '../src/sessions.mjs';

function makeTempStateRoot(t, prefix = 'wah-history-iso-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function makeSessionEventsPath(root, sid) {
  const dir = path.join(root, sid);
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, 'events.jsonl');
}

function jsonLine(obj) {
  return `${JSON.stringify(obj)}\n`;
}

function writeNoiseBytes(fd, targetBytes, seed = 0) {
  const noiseTemplates = [
    // Payload intentionally embeds "type":"user.message" inside nested data to verify brace-depth-1 filtering
    JSON.stringify({
      type: 'permission.requested',
      id: `perm_${seed}`,
      data: {
        kind: 'shell',
        command: 'echo \'{"type":"user.message","data":{"content":"FAKE_INJECTED"}}\'',
        blob: 'P'.repeat(3600),
      },
    }),
    JSON.stringify({
      type: 'hook.pre_tool_use',
      id: `hook_${seed}`,
      data: { hookName: 'guard', payload: 'H'.repeat(3600) },
    }),
    JSON.stringify({
      type: 'session.binary_asset',
      id: `bin_${seed}`,
      data: { mimeType: 'image/png', base64: 'B'.repeat(3800) },
    }),
    JSON.stringify({
      type: 'tool.execution_complete',
      id: `tec_${seed}`,
      data: { toolName: 'powershell', output: 'O'.repeat(3600) },
    }),
  ];
  const block = Buffer.from(`${noiseTemplates.join('\n')}\n`, 'utf8');
  let written = 0;
  while (written < targetBytes) {
    fs.writeSync(fd, block, 0, block.length);
    written += block.length;
  }
  return written;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs = 3000, stepMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(stepMs);
  }
  return predicate();
}

test('extractTopLevelEventType: brace-depth-1 pre-filter skips nested data.type and falls back past prefix', () => {
  const nestedNoise = Buffer.from(JSON.stringify({
    data: { nested: { type: 'user.message' }, note: 'not top-level' },
    type: 'permission.requested',
  }));
  assert.equal(extractTopLevelEventType(nestedNoise), 'permission.requested');
  assert.equal(parseFilteredLineBuffer(nestedNoise), null);

  // When data exceeds 1024-byte prefix before top-level "type", returns undefined so caller falls back safely
  const lateType = Buffer.from(JSON.stringify({
    data: { content: 'late-key-order', padding: 'X'.repeat(1400) },
    type: 'user.message',
    id: 'u-late',
  }));
  assert.equal(extractTopLevelEventType(lateType), undefined);
  const parsed = parseFilteredLineBuffer(lateType);
  assert.equal(parsed?.type, 'user.message');
  assert.equal(parsed?.data?.content, 'late-key-order');

  assert.equal(extractTopLevelEventType(Buffer.from('not-json')), null);
  assert.equal(extractTopLevelEventType(Buffer.from('{}')), '');
});

test('bounded reverse-chunked scan: giant sparse noise-dominated tail never escalates to full-file read and preserves partial results', (t) => {
  const root = makeTempStateRoot(t);
  const sid = 'giant-sparse';
  const eventsPath = makeSessionEventsPath(root, sid);

  const fd = fs.openSync(eventsPath, 'w');
  try {
    // Message far beyond maxScanBytes (must NOT be read or returned)
    fs.writeSync(fd, jsonLine({
      type: 'user.message',
      id: 'u-ancient',
      timestamp: '2026-01-01T00:00:00Z',
      data: { content: 'ANCIENT_OUTSIDE_BUDGET' },
    }));
    // ~6 MiB of noise before the trailing 2 MiB budget
    writeNoiseBytes(fd, 6 * 1024 * 1024, 1);
    // Inside the trailing 2 MiB budget: only 2 real messages (< Math.min(limit, 6)) surrounded by noise
    fs.writeSync(fd, jsonLine({
      type: 'user.message',
      id: 'u-tail-1',
      timestamp: '2026-01-02T00:00:01Z',
      data: { content: 'Tail real question' },
    }));
    writeNoiseBytes(fd, 900 * 1024, 2);
    fs.writeSync(fd, jsonLine({
      type: 'assistant.message',
      id: 'a-tail-1',
      timestamp: '2026-01-02T00:00:02Z',
      data: { content: 'Tail real answer' },
    }));
    fs.writeSync(fd, jsonLine({ type: 'session.idle', timestamp: '2026-01-02T00:00:03Z' }));
    writeNoiseBytes(fd, 600 * 1024, 3);
  } finally {
    fs.closeSync(fd);
  }

  const stat = fs.statSync(eventsPath);
  assert.ok(stat.size > 7 * 1024 * 1024, `expected >7 MiB fixture, got ${stat.size}`);

  const maxScanBytes = 2 * 1024 * 1024;
  const tail = readCopilotHistoryTailSync(eventsPath, {
    limit: 40,
    maxScanBytes,
    chunkBytes: 256 * 1024,
  });

  assert.ok(tail.scanBytes <= maxScanBytes, `scanBytes (${tail.scanBytes}) exceeded maxScanBytes (${maxScanBytes})`);
  assert.equal(tail.hitBudget, true);
  assert.equal(tail.reachedStart, false);
  assert.deepEqual(
    tail.messages.map((m) => ({ id: m.messageId, role: m.role, content: m.content })),
    [
      { id: 'u-tail-1', role: 'user', content: 'Tail real question' },
      { id: 'a-tail-1', role: 'assistant', content: 'Tail real answer' },
    ],
  );

  // Backwards-compatible sync API in sessions.mjs must also honor bounded scan and return partial results
  const viaSessions = readCopilotSessionHistory(sid, {
    sessionStateRoot: root,
    limit: 40,
    maxScanBytes,
    chunkBytes: 256 * 1024,
  });
  assert.deepEqual(viaSessions.map((m) => m.messageId), ['u-tail-1', 'a-tail-1']);

  // Early-stop verification: dense file stops reverse scan once `limit` + turn boundary is satisfied
  const densePath = makeSessionEventsPath(root, 'dense-early-stop');
  const dfd = fs.openSync(densePath, 'w');
  try {
    writeNoiseBytes(dfd, 1024 * 1024, 50);
    for (let i = 1; i <= 30; i += 1) {
      fs.writeSync(dfd, jsonLine({
        type: 'user.message',
        id: `du_${i}`,
        timestamp: `2026-01-02T01:00:${String(i).padStart(2, '0')}Z`,
        data: { content: `Dense question ${i}` },
      }));
      fs.writeSync(dfd, jsonLine({
        type: 'assistant.message',
        id: `da_${i}`,
        timestamp: `2026-01-02T01:01:${String(i).padStart(2, '0')}Z`,
        data: { content: `Dense answer ${i}` },
      }));
      fs.writeSync(dfd, jsonLine({ type: 'session.idle' }));
    }
  } finally {
    fs.closeSync(dfd);
  }
  const denseStat = fs.statSync(densePath);
  const denseRes = readCopilotHistoryTailSync(densePath, {
    limit: 6,
    chunkBytes: 16 * 1024,
    maxScanBytes: 2 * 1024 * 1024,
  });
  assert.equal(denseRes.messages.length, 6);
  assert.equal(denseRes.messages.at(-1).messageId, 'da_30');
  assert.equal(denseRes.reachedStart, false);
  assert.ok(denseRes.scanBytes < denseStat.size / 2, `expected early stop, scanned ${denseRes.scanBytes} of ${denseStat.size}`);
});

test('arbitrary JSON key ordering and fast active-signal isolation (subagent vs main tool.execution_complete)', (t) => {
  const root = makeTempStateRoot(t);
  const eventsPath = makeSessionEventsPath(root, 'key-order');

  const lines = [
    // "data" precedes "type" by >1400 bytes -> forces bounded JSON.parse fallback
    JSON.stringify({
      data: { content: 'Question with late type key', extra: 'K'.repeat(1400) },
      timestamp: '2026-01-03T00:00:01Z',
      id: 'u-late-1',
      type: 'user.message',
    }),
    // Assistant message with toolRequest -> stored as transition
    JSON.stringify({
      id: 'a-trans-1',
      timestamp: '2026-01-03T00:00:02Z',
      data: { content: 'Working on it...', toolRequests: [{ name: 'powershell' }], pad: 'A'.repeat(1300) },
      type: 'assistant.message',
    }),
    JSON.stringify({ type: 'session.idle', timestamp: '2026-01-03T00:00:03Z' }),
    // Subagent tool.execution_complete must NOT reopen turnEnded
    JSON.stringify({ type: 'tool.execution_complete', agentId: 'subagent-1', data: { output: 'subagent done' } }),
    // Another turn where a main-thread tool.execution_complete DOES reopen turnEnded
    JSON.stringify({
      type: 'user.message',
      id: 'u-2',
      timestamp: '2026-01-03T00:00:04Z',
      data: { content: 'Second question' },
    }),
    JSON.stringify({
      type: 'assistant.message',
      id: 'a-trans-2',
      timestamp: '2026-01-03T00:00:05Z',
      data: { content: 'Still running tool...', toolRequests: [{ name: 'grep' }] },
    }),
    JSON.stringify({ type: 'session.idle', timestamp: '2026-01-03T00:00:06Z' }),
    JSON.stringify({ type: 'tool.execution_complete', data: { toolName: 'grep', output: 'R'.repeat(4096) } }),
  ];
  fs.writeFileSync(eventsPath, `${lines.join('\n')}\n`, 'utf8');

  const res = readCopilotHistoryTailSync(eventsPath, { limit: 20 });
  // Turn 1's transition flushed because subagent event didn't clear turnEnded;
  // Turn 2's transition stayed hidden because main-thread tool.execution_complete cleared turnEnded.
  assert.deepEqual(
    res.messages.map((m) => ({ id: m.messageId, content: m.content })),
    [
      { id: 'u-late-1', content: 'Question with late type key' },
      { id: 'a-trans-1', content: 'Working on it...' },
      { id: 'u-2', content: 'Second question' },
    ],
  );
});

test('oversized single line (> maxSingleLineBytes) is cleanly skipped in both reverse scan and forward delta', (t) => {
  const root = makeTempStateRoot(t);
  const eventsPath = makeSessionEventsPath(root, 'oversized-line');

  const beforeLine = jsonLine({
    type: 'user.message',
    id: 'u-before',
    timestamp: '2026-01-04T00:00:01Z',
    data: { content: 'Before oversized line' },
  });
  const hugeLine = jsonLine({
    type: 'user.message',
    id: 'u-huge',
    timestamp: '2026-01-04T00:00:02Z',
    data: { content: 'H'.repeat(40 * 1024) },
  });
  const afterLine = jsonLine({
    type: 'assistant.message',
    id: 'a-after',
    timestamp: '2026-01-04T00:00:03Z',
    data: { content: 'After oversized line' },
  });
  const trailingHugeNoNl = JSON.stringify({
    type: 'assistant.message',
    id: 'a-eof-huge',
    data: { content: 'Z'.repeat(30 * 1024) },
  });

  fs.writeFileSync(eventsPath, beforeLine + hugeLine + afterLine + trailingHugeNoNl, 'utf8');

  // Reverse scan with 8 KiB chunks and 16 KiB maxSingleLineBytes
  const tail = readCopilotHistoryTailSync(eventsPath, {
    limit: 20,
    chunkBytes: 8 * 1024,
    maxSingleLineBytes: 16 * 1024,
  });
  assert.deepEqual(
    tail.messages.map((m) => m.messageId),
    ['u-before', 'a-after'],
  );

  // Forward delta over the exact same file skips hugeLine and leaves incomplete trailing line unconsumed
  const delta = readCopilotHistoryDeltaSync(eventsPath, 0, undefined, {
    chunkBytes: 8 * 1024,
    maxSingleLineBytes: 16 * 1024,
  });
  assert.deepEqual(
    delta.events.map((e) => e.id),
    ['u-before', 'a-after'],
  );
  assert.equal(delta.nextOffset, Buffer.byteLength(beforeLine + hugeLine + afterLine, 'utf8'));
});

test('worker-thread physical isolation: main-thread 25ms heartbeat remains non-blocking during multi-MiB scan', async (t) => {
  const root = makeTempStateRoot(t);
  const sid = 'worker-heartbeat';
  const eventsPath = makeSessionEventsPath(root, sid);

  const fd = fs.openSync(eventsPath, 'w');
  try {
    writeNoiseBytes(fd, 12 * 1024 * 1024, 9);
    fs.writeSync(fd, jsonLine({
      type: 'user.message',
      id: 'u-hb',
      timestamp: '2026-01-05T00:00:01Z',
      data: { content: 'Heartbeat isolation prompt' },
    }));
    fs.writeSync(fd, jsonLine({
      type: 'assistant.message',
      id: 'a-hb',
      timestamp: '2026-01-05T00:00:02Z',
      data: { content: 'Heartbeat isolation reply' },
    }));
    writeNoiseBytes(fd, 3 * 1024 * 1024, 10);
  } finally {
    fs.closeSync(fd);
  }

  const store = createCopilotSessionHistoryStore({
    sessionStateRoot: root,
    maxScanBytes: 16 * 1024 * 1024,
    chunkBytes: 512 * 1024,
    useWorker: true,
    idleTimeoutMs: 5000,
  });
  t.after(() => store.dispose());

  // Warm up worker thread creation outside the scan jitter window so we measure scan CPU isolation directly
  const warmupPath = makeSessionEventsPath(root, 'warmup');
  fs.writeFileSync(warmupPath, jsonLine({ type: 'user.message', id: 'u-w', data: { content: 'warmup' } }), 'utf8');
  await store.readHistory('warmup', { limit: 10 });

  let ticks = 0;
  let maxLagMs = 0;
  let lastTick = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    const lag = now - lastTick - 25;
    if (lag > maxLagMs) maxLagMs = lag;
    lastTick = now;
    ticks += 1;
  }, 25);

  try {
    const messages = await store.readHistory(sid, { limit: 40 });
    assert.deepEqual(messages.map((m) => m.messageId), ['u-hb', 'a-hb']);
    // Let at least one more tick settle if scan finished extremely quickly
    await sleep(60);
  } finally {
    clearInterval(timer);
  }

  const stats = store.getStats();
  assert.equal(stats.workerSpawns, 1);
  assert.ok(ticks >= 2, `expected main-thread heartbeat ticks to keep firing, got ${ticks}`);
  assert.ok(maxLagMs < 150, `main-thread event loop lag (${Math.round(maxLagMs)}ms) exceeded 150ms budget`);
});

test('fingerprinted LRU cache: exact hit, limit growth, partial trailing line delta, truncation reset, single-flight dedup, and eviction', async (t) => {
  const root = makeTempStateRoot(t);
  const sid = 'cache-session';
  const eventsPath = makeSessionEventsPath(root, sid);

  const initialLines = [];
  for (let i = 1; i <= 8; i += 1) {
    initialLines.push(jsonLine({
      type: i % 2 === 1 ? 'user.message' : 'assistant.message',
      id: `m_${i}`,
      timestamp: `2026-01-06T00:00:0${i}Z`,
      data: { content: `Message ${i}` },
    }));
  }
  fs.writeFileSync(eventsPath, initialLines.join(''), 'utf8');

  const store = createCopilotSessionHistoryStore({
    sessionStateRoot: root,
    maxEntries: 2,
    useWorker: true,
    idleTimeoutMs: 5000,
  });
  t.after(() => store.dispose());

  // 1. Single-flight dedup on concurrent uncached reads
  const [c1, c2, c3] = await Promise.all([
    store.readHistory(sid, { limit: 5 }),
    store.readHistory(sid, { limit: 5 }),
    store.readHistory(sid, { limit: 3 }),
  ]);
  assert.deepEqual(c1.map((m) => m.messageId), ['m_4', 'm_5', 'm_6', 'm_7', 'm_8']);
  assert.deepEqual(c2.map((m) => m.messageId), ['m_4', 'm_5', 'm_6', 'm_7', 'm_8']);
  assert.deepEqual(c3.map((m) => m.messageId), ['m_6', 'm_7', 'm_8']);
  assert.equal(store.getStats().fullScans, 1);

  // 2. Exact fingerprint hit -> zero worker IPC / zero rescan
  const hit = await store.readHistory(sid, { limit: 5 });
  assert.deepEqual(hit.map((m) => m.messageId), ['m_4', 'm_5', 'm_6', 'm_7', 'm_8']);
  assert.equal(store.getStats().cacheHits, 1);
  assert.equal(store.getStats().fullScans, 1);

  // 3. Requesting larger limit (20 > cached limit 5) on an 8-message file must re-fetch all 8 messages
  const wider = await store.readHistory(sid, { limit: 20 });
  assert.equal(wider.length, 8);
  assert.equal(wider[0].messageId, 'm_1');
  assert.equal(store.getStats().fullScans, 2);

  // 4. Append partial trailing line WITHOUT '\n' -> parsedOffset must NOT advance past incomplete line
  const offsetBeforePartial = store.getCacheEntryMeta(sid).parsedOffset;
  const fullNewLine = jsonLine({
    type: 'user.message',
    id: 'm_9',
    timestamp: '2026-01-06T00:01:00Z',
    data: { content: 'Completed after partial write' },
  });
  const splitIdx = Math.floor(fullNewLine.length / 2);
  fs.appendFileSync(eventsPath, fullNewLine.slice(0, splitIdx), 'utf8');

  const afterPartial = await store.readHistory(sid, { limit: 20 });
  assert.equal(afterPartial.length, 8);
  assert.equal(store.getCacheEntryMeta(sid).parsedOffset, offsetBeforePartial);
  assert.equal(store.getStats().deltaHits, 1);

  // Complete the partial line with '\n' -> parsed cleanly ONCE with zero duplicate/loss
  fs.appendFileSync(eventsPath, fullNewLine.slice(splitIdx), 'utf8');
  const afterComplete = await store.readHistory(sid, { limit: 20 });
  assert.equal(afterComplete.length, 9);
  assert.equal(afterComplete.at(-1).messageId, 'm_9');
  assert.equal(afterComplete.at(-1).content, 'Completed after partial write');
  assert.equal(store.getCacheEntryMeta(sid).parsedOffset, fs.statSync(eventsPath).size);
  assert.equal(store.getStats().deltaHits, 2);

  // 5. File truncation / rewrite triggers clean full rescan
  fs.writeFileSync(eventsPath, jsonLine({
    type: 'user.message',
    id: 'm_reset_1',
    timestamp: '2026-01-06T00:02:00Z',
    data: { content: 'Fresh rewritten session' },
  }), 'utf8');
  const afterTrunc = await store.readHistory(sid, { limit: 20 });
  assert.deepEqual(afterTrunc.map((m) => m.messageId), ['m_reset_1']);
  assert.equal(store.getStats().fullScans, 3);

  // 6. LRU eviction with maxEntries = 2
  const s2Path = makeSessionEventsPath(root, 'lru-2');
  const s3Path = makeSessionEventsPath(root, 'lru-3');
  fs.writeFileSync(s2Path, jsonLine({ type: 'user.message', id: 's2_1', data: { content: 's2' } }), 'utf8');
  fs.writeFileSync(s3Path, jsonLine({ type: 'user.message', id: 's3_1', data: { content: 's3' } }), 'utf8');
  await store.readHistory('lru-2', { limit: 10 });
  // Touch original sid so lru-2 becomes oldest
  await store.readHistory(sid, { limit: 10 });
  await store.readHistory('lru-3', { limit: 10 });
  assert.equal(store.getCacheEntryMeta('lru-2'), null);
  assert.ok(store.getCacheEntryMeta(sid) !== null);
  assert.ok(store.getCacheEntryMeta('lru-3') !== null);
});

test('forward-offset watcher (index.mjs): zero reads on bind/unchanged/busy, delta-only emit when idle, no cross-poll task_complete duplicate', async (t) => {
  const root = makeTempStateRoot(t);
  const copSid = 'watch-sess-1';
  const hubSid = 'hub_watch_1';
  const eventsPath = makeSessionEventsPath(root, copSid);

  fs.writeFileSync(eventsPath, jsonLine({
    type: 'user.message',
    id: 'u-initial',
    timestamp: '2026-01-07T00:00:01Z',
    data: { content: 'Existing history before bind' },
  }), 'utf8');

  const realStore = createCopilotSessionHistoryStore({
    sessionStateRoot: root,
    useWorker: false,
  });
  t.after(() => realStore.dispose());

  const calls = { readHistory: 0, readDelta: 0, deltaOffsets: [] };
  const spyStore = {
    async readHistory(sid, opts) {
      calls.readHistory += 1;
      return realStore.readHistory(sid, opts);
    },
    async readDelta(sid, opts) {
      calls.readDelta += 1;
      calls.deltaOffsets.push(opts?.fromOffset ?? 0);
      return realStore.readDelta(sid, opts);
    },
    dispose() {
      realStore.dispose();
    },
  };

  const published = [];
  const bridge = createCopilotHubBridge({
    NODE_ENV: 'test',
    COPILOT_HUB_URL: 'https://hub.example',
    COPILOT_HUB_HOST_TOKEN: 'test-token',
    COPILOT_HUB_WORKSPACES_ROOT: root,
    COPILOT_SESSION_STATE_ROOT: root,
  }, {
    historyStore: spyStore,
    watchPollIntervalMs: 25,
    getWorkspaceTree: () => [],
    getToolchains: () => null,
    getMcpServers: () => [],
    logger: { log() {}, warn() {}, error() {} },
    fetchImpl: async () => ({ ok: true, json: async () => ({}) }),
  });
  t.after(() => bridge.stop());

  bridge.publishToSession = (sid, type, turnId, payload) => {
    published.push({ sid, type, turnId, payload });
  };

  // 1. Bind captures exact initial offset via O(1) stat with ZERO file reads
  bridge.onSessionBound(copSid, hubSid);
  assert.equal(calls.readHistory, 0);
  assert.equal(calls.readDelta, 0);

  // 2. Idle & unchanged across multiple polls -> ZERO disk reads
  await sleep(90);
  assert.equal(calls.readHistory, 0);
  assert.equal(calls.readDelta, 0);
  assert.equal(published.length, 0);

  // 3. While busy (external drain), appending advances offset with ZERO disk reads and zero retroactive dump
  bridge.externalDrainingSessions.add(hubSid);
  fs.appendFileSync(eventsPath, jsonLine({
    type: 'assistant.message',
    id: 'a-during-drain',
    timestamp: '2026-01-07T00:00:02Z',
    data: { content: 'Written while draining' },
  }), 'utf8');
  await sleep(90);
  assert.equal(calls.readHistory, 0);
  assert.equal(calls.readDelta, 0);
  assert.equal(published.length, 0);

  // Also test active web turn busy state
  bridge.externalDrainingSessions.delete(hubSid);
  bridge.activeSessionTurns.set('turn-1', { sessionId: hubSid });
  fs.appendFileSync(eventsPath, jsonLine({
    type: 'assistant.message',
    id: 'a-during-turn',
    timestamp: '2026-01-07T00:00:03Z',
    data: { content: 'Written while active turn' },
  }), 'utf8');
  await sleep(90);
  assert.equal(calls.readHistory, 0);
  assert.equal(calls.readDelta, 0);
  assert.equal(published.length, 0);

  // Return to idle -> MUST NOT retroactively dump messages written while busy
  const offsetAfterBusy = fs.statSync(eventsPath).size;
  bridge.activeSessionTurns.clear();
  await sleep(90);
  assert.equal(calls.readHistory, 0);
  assert.equal(calls.readDelta, 0);
  assert.equal(published.length, 0);

  // 4. When idle and desktop appends a new reply -> ONLY the appended delta from offsetAfterBusy is read & emitted once
  fs.appendFileSync(eventsPath, jsonLine({
    type: 'assistant.message',
    id: 'a-desktop-1',
    timestamp: '2026-01-07T00:00:04Z',
    data: { content: 'Desktop final answer' },
  }), 'utf8');
  assert.equal(await waitFor(() => published.length === 1), true);
  assert.equal(calls.readHistory, 0);
  assert.equal(calls.readDelta, 1);
  assert.equal(calls.deltaOffsets[0], offsetAfterBusy);
  assert.equal(published[0].payload.message.messageId, 'a-desktop-1');
  assert.equal(published[0].payload.message.content, 'Desktop final answer');

  // 5. Next poll sees matching session.task_complete summary -> deduped cleanly via watchedParserState
  fs.appendFileSync(eventsPath, jsonLine({
    type: 'session.task_complete',
    id: 'tc-desktop-1',
    timestamp: '2026-01-07T00:00:05Z',
    data: { summary: 'Desktop final answer', success: true },
  }), 'utf8');
  assert.equal(await waitFor(() => calls.readDelta === 2), true);
  await sleep(70);
  assert.equal(published.length, 1, 'duplicate task_complete summary across poll boundary must not emit a second bubble');
  assert.equal(calls.readDelta, 2, 'idle unchanged polls after delta must do zero additional reads');
});

test('worker lifecycle: idle auto-termination, request timeout worker recycle, dispose(), and releaseBundle INCLUDE_FILES parity', async (t) => {
  const root = makeTempStateRoot(t);
  const sid = 'lifecycle';
  const eventsPath = makeSessionEventsPath(root, sid);
  fs.writeFileSync(eventsPath, jsonLine({
    type: 'user.message',
    id: 'u-life-1',
    data: { content: 'hello lifecycle' },
  }), 'utf8');

  // 1. Idle auto-termination + clean respawn + dispose()
  const idleStore = createCopilotSessionHistoryStore({
    sessionStateRoot: root,
    useWorker: true,
    idleTimeoutMs: 80,
  });
  t.after(() => idleStore.dispose());

  const first = await idleStore.readHistory(sid, { limit: 10 });
  assert.equal(first.length, 1);
  assert.equal(idleStore.getStats().workerSpawns, 1);
  assert.equal(idleStore.getStats().workerActive, true);

  assert.equal(await waitFor(() => idleStore.getStats().workerActive === false, 2000, 20), true);
  assert.equal(idleStore.getStats().workerTerminations, 1);

  // Force a fresh uncached read -> spawns a second worker cleanly, then dispose() terminates it
  const sid2 = 'lifecycle-2';
  fs.writeFileSync(makeSessionEventsPath(root, sid2), jsonLine({
    type: 'user.message',
    id: 'u-life-2',
    data: { content: 'respawned' },
  }), 'utf8');
  const second = await idleStore.readHistory(sid2, { limit: 10 });
  assert.equal(second[0].messageId, 'u-life-2');
  assert.equal(idleStore.getStats().workerSpawns, 2);
  await idleStore.dispose();
  assert.equal(idleStore.getStats().workerActive, false);
  assert.equal(idleStore.getStats().workerTerminations, 2);

  // 2. Request timeout recycles a wedged worker without leaking pending promises
  let spawnedCount = 0;
  let lastWorker = null;
  class WedgedThenHealthyWorker extends EventEmitter {
    constructor() {
      super();
      spawnedCount += 1;
      this.instanceNum = spawnedCount;
      this.terminated = false;
      this.unrefAfterMessageListener = false;
      lastWorker = this;
    }
    unref() {
      this.unrefAfterMessageListener = this.listenerCount('message') > 0;
    }
    postMessage(msg) {
      if (this.instanceNum === 1) return; // wedge forever on 1st worker
      queueMicrotask(() => {
        if (this.terminated) return;
        const result = readCopilotHistoryTailSync(msg.eventsPath, msg.options);
        this.emit('message', {
          id: msg.id,
          ok: true,
          result: {
            serializedState: { maxMessageChars: 3000, out: [], turnStart: 0, hasReply: false, turnEnded: false, transition: null, plainReplies: [], syntheticToolRowIndices: [], trimmedCount: 0 },
            trailingEvent: result.trailingEvent,
            messages: result.messages,
            parsedOffset: result.parsedOffset,
            fileSize: result.fileSize,
            ino: result.ino,
            mtimeMs: result.mtimeMs,
            reachedStart: result.reachedStart,
            scanBytes: result.scanBytes,
            hitBudget: result.hitBudget,
          },
        });
      });
    }
    async terminate() {
      this.terminated = true;
      return 0;
    }
  }

  const timeoutStore = createCopilotSessionHistoryStore({
    sessionStateRoot: root,
    useWorker: true,
    requestTimeoutMs: 70,
    idleTimeoutMs: 5000,
    WorkerImpl: WedgedThenHealthyWorker,
    logger: { log() {}, warn() {}, error() {} },
  });
  t.after(() => timeoutStore.dispose());

  const timedOut = await timeoutStore.readHistory(sid, { limit: 10 });
  assert.deepEqual(timedOut, []);
  assert.equal(timeoutStore.getStats().workerErrors, 1);
  assert.equal(timeoutStore.getStats().workerTerminations, 1);
  assert.equal(timeoutStore.getStats().workerActive, false);

  // Next request transparently recycles to worker #2 and succeeds
  const recovered = await timeoutStore.readHistory(sid, { limit: 10 });
  assert.deepEqual(recovered.map((m) => m.messageId), ['u-life-1']);
  assert.equal(timeoutStore.getStats().workerSpawns, 2);
  assert.equal(lastWorker?.unrefAfterMessageListener, true);

  // 3. releaseBundle.mjs INCLUDE_FILES parity (includes new modules and every src/*.mjs file)
  assert.ok(INCLUDE_FILES.includes('adapters/copilot-worker/src/historyReader.mjs'));
  assert.ok(INCLUDE_FILES.includes('adapters/copilot-worker/src/historyParser.mjs'));
  const srcDir = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '../src');
  for (const name of fs.readdirSync(srcDir).filter((f) => f.endsWith('.mjs'))) {
    assert.ok(
      INCLUDE_FILES.includes(`adapters/copilot-worker/src/${name}`),
      `missing adapters/copilot-worker/src/${name} from releaseBundle.mjs INCLUDE_FILES`,
    );
  }
});

test('P1#1 regression: concurrent append past readEndOffset does not poison cache or watcher fingerprint', async (t) => {
  const root = makeTempStateRoot(t, 'wah-p1-desync-');
  const wsDir = makeTempStateRoot(t, 'wah-p1-desync-ws-');
  const sid = 'sess-p1-desync';
  const eventsPath = makeSessionEventsPath(root, sid);

  const line1 = jsonLine({ id: 'u1', type: 'user.message', timestamp: '2026-12-23T12:00:00Z', data: { content: 'msg1' } });
  const line2 = jsonLine({ id: 'a1', type: 'assistant.message', timestamp: '2026-12-23T12:00:01Z', data: { messageId: 'm1', content: 'msg2' } });
  const line3 = jsonLine({ id: 'u2', type: 'user.message', timestamp: '2026-12-23T12:00:02Z', data: { content: 'msg3-concurrent' } });
  fs.writeFileSync(eventsPath, line1, 'utf8');

  // Direct sync API returns readEndOffset < fileSize when clamped by toOffset
  fs.appendFileSync(eventsPath, line2 + line3, 'utf8');
  const midEnd = Buffer.byteLength(line1 + line2, 'utf8');
  const fullSize = Buffer.byteLength(line1 + line2 + line3, 'utf8');
  const clamped = readCopilotHistoryDeltaSync(eventsPath, Buffer.byteLength(line1, 'utf8'), midEnd);
  assert.equal(clamped.failed, false);
  assert.equal(clamped.readEndOffset, midEnd);
  assert.equal(clamped.fileSize, fullSize);
  assert.equal(clamped.nextOffset, midEnd);

  // readHistory cache with a Worker whose delta read stops before a concurrent append must NOT falsely cache-hit
  const sid2 = 'sess-p1-cache-desync';
  const eventsPath2 = makeSessionEventsPath(root, sid2);
  fs.writeFileSync(eventsPath2, line1, 'utf8');
  let deltaCalls = 0;

  class PartialDeltaWorker extends EventEmitter {
    unref() {}
    postMessage(msg) {
      queueMicrotask(() => {
        if (msg.op === 'scan') {
          const r = readCopilotHistoryTailSync(msg.eventsPath, msg.options);
          this.emit('message', {
            id: msg.id,
            ok: true,
            result: {
              serializedState: serializeHistoryParserState(r.parserState),
              trailingEvent: r.trailingEvent,
              messages: r.messages,
              parsedOffset: r.parsedOffset,
              fileSize: r.fileSize,
              ino: r.ino,
              mtimeMs: r.mtimeMs,
              reachedStart: r.reachedStart,
              scanBytes: r.scanBytes,
              hitBudget: r.hitBudget,
              failed: r.failed,
            },
          });
          return;
        }
        deltaCalls += 1;
        // On first delta call, simulate concurrent append (line3 added after main-thread stat) while clamping to line1+line2
        const effectiveTo = deltaCalls === 1 ? Buffer.byteLength(line1 + line2, 'utf8') : msg.toOffset;
        if (deltaCalls === 1) fs.appendFileSync(msg.eventsPath, line3, 'utf8');
        const r = readCopilotHistoryDeltaSync(msg.eventsPath, msg.fromOffset, effectiveTo, msg.options);
        this.emit('message', { id: msg.id, ok: true, result: r });
      });
    }
    async terminate() { return 0; }
  }

  const store = createCopilotSessionHistoryStore({
    sessionStateRoot: root,
    useWorker: true,
    WorkerImpl: PartialDeltaWorker,
    logger: { log() {}, warn() {}, error() {} },
  });
  t.after(() => store.dispose());

  const initial = await store.readHistory(sid2, { limit: 10 });
  assert.deepEqual(initial.map((m) => m.messageId), ['u1']);

  fs.appendFileSync(eventsPath2, line2, 'utf8');
  const firstDelta = await store.readHistory(sid2, { limit: 10 });
  assert.deepEqual(firstDelta.map((m) => m.messageId), ['u1', 'a1']);
  const metaAfterPartial = store.getCacheEntryMeta(sid2);
  assert.equal(metaAfterPartial.size, Buffer.byteLength(line1 + line2, 'utf8'));
  assert.equal(metaAfterPartial.mtimeMs, 0);

  // Subsequent readHistory MUST NOT short-circuit on cached fingerprint; it must pick up line3!
  const secondDelta = await store.readHistory(sid2, { limit: 10 });
  assert.deepEqual(secondDelta.map((m) => m.messageId), ['u1', 'a1', 'u2']);

  // Watcher with partial readDelta (readEndOffset < size) must catch up on next poll without losing line3
  const sid3 = 'sess-p1-watch-desync';
  const eventsPath3 = makeSessionEventsPath(root, sid3);
  fs.writeFileSync(eventsPath3, line1, 'utf8');
  const realStore = createCopilotSessionHistoryStore({
    sessionStateRoot: root,
    useWorker: false,
    logger: { log() {}, warn() {}, error() {} },
  });
  t.after(() => realStore.dispose());
  let watchDeltaCount = 0;
  const partialWatchStore = {
    ...realStore,
    readDelta: async (s, opts) => {
      watchDeltaCount += 1;
      if (watchDeltaCount === 1) {
        fs.appendFileSync(eventsPath3, line3, 'utf8');
        const stNow = fs.statSync(eventsPath3);
        const mid = Buffer.byteLength(line1 + line2, 'utf8');
        return {
          size: stNow.size,
          readEndOffset: mid,
          ino: stNow.ino,
          mtimeMs: stNow.mtimeMs,
          nextOffset: mid,
          messages: [{ messageId: 'a1', role: 'assistant', content: 'msg2', createdAt: '2026-12-23T12:00:01Z' }],
          resetRequired: false,
          truncated: false,
          overflow: false,
          failed: false,
        };
      }
      return realStore.readDelta(s, opts);
    },
  };
  const published = [];
  const bridge = createCopilotHubBridge(
    {
      COPILOT_HUB_URL: 'https://hub.example',
      COPILOT_HUB_HOST_ID: 'watch-p1',
      COPILOT_HUB_HOST_TOKEN: 'tok',
      COPILOT_HUB_WORKSPACES_ROOT: wsDir,
      COPILOT_SESSION_STATE_ROOT: root,
    },
    {
      historyStore: partialWatchStore,
      watchPollIntervalMs: 25,
      getWorkspaceTree: () => [],
      getToolchains: () => null,
      getMcpServers: () => [],
      runner: { runTurn: async () => ({ text: 'ok' }) },
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }),
    },
  );
  bridge.publishToSession = (sessionId, type, turnId, payload) => published.push({ sessionId, type, turnId, payload });
  t.after(() => bridge.stop());

  bridge.onSessionBound(sid3, 'hub-p1-desync');
  fs.appendFileSync(eventsPath3, line2, 'utf8');
  assert.equal(await waitFor(() => published.filter((p) => p.type === 'session.message').length === 2), true);
  assert.deepEqual(
    published.filter((p) => p.type === 'session.message').map((p) => p.payload.message.messageId),
    ['a1', 'u2'],
  );
});

test('P1#2 regression: transient readDelta failure does not advance watcher stat and retries next poll', async (t) => {
  const root = makeTempStateRoot(t, 'wah-p1-err-');
  const wsDir = makeTempStateRoot(t, 'wah-p1-err-ws-');
  const sid = 'sess-p1-err';
  const eventsPath = makeSessionEventsPath(root, sid);

  // Direct sync reader signals failed:true on missing path
  const missingDelta = readCopilotHistoryDeltaSync(path.join(root, 'missing.jsonl'), 0, 100);
  assert.equal(missingDelta.failed, true);

  const line1 = jsonLine({ id: 'u1', type: 'user.message', timestamp: '2026-12-23T12:00:00Z', data: { content: 'init' } });
  const line2 = jsonLine({ id: 'a-retry', type: 'assistant.message', timestamp: '2026-12-23T12:00:01Z', data: { messageId: 'm-retry', content: 'recovered-after-error' } });
  fs.writeFileSync(eventsPath, line1, 'utf8');

  // Worker throwing inside readDelta returns failed:true
  class FailingWorker extends EventEmitter {
    unref() {}
    postMessage() {
      queueMicrotask(() => this.emit('error', new Error('synthetic worker crash')));
    }
    async terminate() { return 0; }
  }
  const failStore = createCopilotSessionHistoryStore({
    sessionStateRoot: root,
    useWorker: true,
    WorkerImpl: FailingWorker,
    logger: { log() {}, warn() {}, error() {} },
  });
  t.after(() => failStore.dispose());
  fs.appendFileSync(eventsPath, line2, 'utf8');
  const failedRes = await failStore.readDelta(sid, { fromOffset: Buffer.byteLength(line1, 'utf8') });
  assert.equal(failedRes.failed, true);

  // Watcher: first readDelta fails transiently -> second poll retries and delivers a-retry
  const sid2 = 'sess-p1-watch-err';
  const eventsPath2 = makeSessionEventsPath(root, sid2);
  fs.writeFileSync(eventsPath2, line1, 'utf8');
  const realStore = createCopilotSessionHistoryStore({
    sessionStateRoot: root,
    useWorker: false,
    logger: { log() {}, warn() {}, error() {} },
  });
  t.after(() => realStore.dispose());
  let attempts = 0;
  const flakyStore = {
    ...realStore,
    readDelta: async (s, opts) => {
      attempts += 1;
      if (attempts === 1) {
        const stNow = fs.statSync(eventsPath2);
        return {
          size: stNow.size,
          readEndOffset: opts.fromOffset,
          ino: stNow.ino,
          mtimeMs: stNow.mtimeMs,
          nextOffset: opts.fromOffset,
          messages: [],
          resetRequired: false,
          truncated: false,
          overflow: false,
          failed: true,
        };
      }
      return realStore.readDelta(s, opts);
    },
  };
  const published = [];
  const bridge = createCopilotHubBridge(
    {
      COPILOT_HUB_URL: 'https://hub.example',
      COPILOT_HUB_HOST_ID: 'watch-p1-err',
      COPILOT_HUB_HOST_TOKEN: 'tok',
      COPILOT_HUB_WORKSPACES_ROOT: wsDir,
      COPILOT_SESSION_STATE_ROOT: root,
    },
    {
      historyStore: flakyStore,
      watchPollIntervalMs: 25,
      getWorkspaceTree: () => [],
      getToolchains: () => null,
      getMcpServers: () => [],
      runner: { runTurn: async () => ({ text: 'ok' }) },
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }),
    },
  );
  bridge.publishToSession = (sessionId, type, turnId, payload) => published.push({ sessionId, type, turnId, payload });
  t.after(() => bridge.stop());

  bridge.onSessionBound(sid2, 'hub-p1-err');
  fs.appendFileSync(eventsPath2, line2, 'utf8');
  assert.equal(await waitFor(() => published.filter((p) => p.type === 'session.message').length === 1), true);
  assert.ok(attempts >= 2, `expected retry after failed delta, got attempts=${attempts}`);
  assert.deepEqual(
    published.filter((p) => p.type === 'session.message').map((p) => p.payload.message.messageId),
    ['a-retry'],
  );
});

test('P1#3 regression: watcher handles delta.overflow and 0-byte delta.truncated without retroactive session.message dump', async (t) => {
  const root = makeTempStateRoot(t, 'wah-p1-reset-');
  const wsDir = makeTempStateRoot(t, 'wah-p1-reset-ws-');
  const sid = 'sess-p1-overflow';
  const eventsPath = makeSessionEventsPath(root, sid);

  // Pre-bind messages already on disk when onSessionBound runs (watchedSeenIds starts empty!)
  const pre1 = jsonLine({ id: 'pre1', type: 'user.message', timestamp: '2026-12-23T12:00:00Z', data: { content: 'pre-bind-1' } });
  const pre2 = jsonLine({ id: 'pre2', type: 'assistant.message', timestamp: '2026-12-23T12:00:01Z', data: { content: 'pre-bind-2' } });
  fs.writeFileSync(eventsPath, pre1 + pre2, 'utf8');

  const store = createCopilotSessionHistoryStore({
    sessionStateRoot: root,
    useWorker: false,
    maxDeltaBytes: 4096, // minimum threshold to deterministically trigger delta.overflow
    logger: { log() {}, warn() {}, error() {} },
  });
  t.after(() => store.dispose());

  const published = [];
  const bridge = createCopilotHubBridge(
    {
      COPILOT_HUB_URL: 'https://hub.example',
      COPILOT_HUB_HOST_ID: 'watch-p1-reset',
      COPILOT_HUB_HOST_TOKEN: 'tok',
      COPILOT_HUB_WORKSPACES_ROOT: wsDir,
      COPILOT_SESSION_STATE_ROOT: root,
    },
    {
      historyStore: store,
      watchPollIntervalMs: 25,
      getWorkspaceTree: () => [],
      getToolchains: () => null,
      getMcpServers: () => [],
      runner: { runTurn: async () => ({ text: 'ok' }) },
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }),
    },
  );
  bridge.publishToSession = (sessionId, type, turnId, payload) => published.push({ sessionId, type, turnId, payload });
  t.after(() => bridge.stop());

  bridge.onSessionBound(sid, 'hub-p1-overflow');

  // Append > 4096 bytes while idle -> triggers delta.overflow
  const bigNoise = jsonLine({ id: 'n1', type: 'permission.requested', timestamp: '2026-12-23T12:00:02Z', data: { pad: 'x'.repeat(6000) } });
  const postOverflow = jsonLine({ id: 'a-ovf', type: 'assistant.message', timestamp: '2026-12-23T12:00:03Z', data: { content: 'after-overflow' } });
  fs.appendFileSync(eventsPath, bigNoise + postOverflow, 'utf8');
  assert.equal(await waitFor(() => published.filter((p) => p.type === 'session.history').length === 1), true);

  // Must NOT retroactively dump pre1 / pre2 as individual session.message frames!
  assert.equal(published.filter((p) => p.type === 'session.message').length, 0);
  const historyFrames = published.filter((p) => p.type === 'session.history');
  assert.equal(historyFrames.length, 1);
  assert.ok(historyFrames[0].payload.historyRevision);
  assert.deepEqual(
    historyFrames[0].payload.messages.map((m) => m.messageId),
    ['pre1', 'pre2', 'a-ovf'],
  );

  // Mid-poll 0-byte truncation (delta.truncated: true, size: 0) must reset watchedOffset to 0 (not st.size!) and emit no retroactive dump
  const sid2 = 'sess-p1-trunc0';
  const eventsPath2 = makeSessionEventsPath(root, sid2);
  fs.writeFileSync(eventsPath2, pre1 + pre2, 'utf8');
  const realStore2 = createCopilotSessionHistoryStore({
    sessionStateRoot: root,
    useWorker: false,
    logger: { log() {}, warn() {}, error() {} },
  });
  t.after(() => realStore2.dispose());
  let injectedTrunc = false;
  const truncStore = {
    ...realStore2,
    readDelta: async (s, opts) => {
      if (!injectedTrunc) {
        injectedTrunc = true;
        fs.truncateSync(eventsPath2, 0);
      }
      return realStore2.readDelta(s, opts);
    },
  };
  const pub2 = [];
  const bridge2 = createCopilotHubBridge(
    {
      COPILOT_HUB_URL: 'https://hub.example',
      COPILOT_HUB_HOST_ID: 'watch-p1-trunc0',
      COPILOT_HUB_HOST_TOKEN: 'tok',
      COPILOT_HUB_WORKSPACES_ROOT: wsDir,
      COPILOT_SESSION_STATE_ROOT: root,
    },
    {
      historyStore: truncStore,
      watchPollIntervalMs: 25,
      getWorkspaceTree: () => [],
      getToolchains: () => null,
      getMcpServers: () => [],
      runner: { runTurn: async () => ({ text: 'ok' }) },
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }),
    },
  );
  bridge2.publishToSession = (sessionId, type, turnId, payload) => pub2.push({ sessionId, type, turnId, payload });
  t.after(() => bridge2.stop());

  bridge2.onSessionBound(sid2, 'hub-p1-trunc0');
  // Grow slightly so poll triggers readDelta, which truncates to 0 bytes mid-poll
  fs.appendFileSync(eventsPath2, '\n', 'utf8');
  assert.equal(await waitFor(() => injectedTrunc), true);
  await sleep(75);
  assert.equal(pub2.length, 0);

  // Subsequent small message written at offset 0 (smaller than pre-truncation size!) MUST be detected and mirrored
  const freshLine = jsonLine({ id: 'fresh1', type: 'user.message', timestamp: '2026-12-23T12:00:05Z', data: { content: 'hi' } });
  assert.ok(Buffer.byteLength(freshLine, 'utf8') < Buffer.byteLength(pre1 + pre2, 'utf8'));
  fs.appendFileSync(eventsPath2, freshLine, 'utf8');
  assert.equal(await waitFor(() => pub2.filter((p) => p.type === 'session.message').length === 1), true);
  assert.deepEqual(
    pub2.filter((p) => p.type === 'session.message').map((p) => p.payload.message.messageId),
    ['fresh1'],
  );
});

test('P2 regressions: delta failure falls back to scan/cache, terminate ignores async errors, bridge.stop awaits worker dispose', async (t) => {
  const root = makeTempStateRoot(t, 'wah-p2-hardening-');
  const wsDir = makeTempStateRoot(t, 'wah-p2-hardening-ws-');
  const sid = 'sess-p2';
  const eventsPath = makeSessionEventsPath(root, sid);

  const line1 = jsonLine({ id: 'u1', type: 'user.message', timestamp: '2026-12-23T12:00:00Z', data: { content: 'cached-msg' } });
  const line2 = jsonLine({ id: 'a1', type: 'assistant.message', timestamp: '2026-12-23T12:00:01Z', data: { content: 'after-fallback' } });
  fs.writeFileSync(eventsPath, line1, 'utf8');

  let failNextDelta = false;
  let failAllOps = false;
  let terminateResolved = false;

  class FallbackTestWorker extends EventEmitter {
    unref() {}
    postMessage(msg) {
      queueMicrotask(() => {
        if (failAllOps || (failNextDelta && msg.op === 'delta')) {
          failNextDelta = false;
          this.emit('message', { id: msg.id, ok: false, error: 'synthetic op error' });
          return;
        }
        if (msg.op === 'scan') {
          const r = readCopilotHistoryTailSync(msg.eventsPath, msg.options);
          this.emit('message', {
            id: msg.id,
            ok: true,
            result: {
              serializedState: serializeHistoryParserState(r.parserState),
              trailingEvent: r.trailingEvent,
              messages: r.messages,
              parsedOffset: r.parsedOffset,
              fileSize: r.fileSize,
              ino: r.ino,
              mtimeMs: r.mtimeMs,
              reachedStart: r.reachedStart,
              scanBytes: r.scanBytes,
              hitBudget: r.hitBudget,
              failed: r.failed,
            },
          });
          return;
        }
        const r = readCopilotHistoryDeltaSync(msg.eventsPath, msg.fromOffset, msg.toOffset, msg.options);
        this.emit('message', { id: msg.id, ok: true, result: r });
      });
    }
    async terminate() {
      // Emit async error during teardown to confirm listener prevents uncaught exception
      this.emit('error', new Error('teardown race error'));
      await new Promise((r) => setTimeout(r, 35));
      terminateResolved = true;
      return 0;
    }
  }

  const store = createCopilotSessionHistoryStore({
    sessionStateRoot: root,
    useWorker: true,
    WorkerImpl: FallbackTestWorker,
    logger: { log() {}, warn() {}, error() {} },
  });

  const m1 = await store.readHistory(sid, { limit: 10 });
  assert.deepEqual(m1.map((m) => m.messageId), ['u1']);

  // Delta fails -> transparently falls back to bounded full scan and returns both u1 and a1
  failNextDelta = true;
  fs.appendFileSync(eventsPath, line2, 'utf8');
  const m2 = await store.readHistory(sid, { limit: 10 });
  assert.deepEqual(m2.map((m) => m.messageId), ['u1', 'a1']);

  // Both delta and scan fail on growing file -> preserves cached messages instead of wiping to []
  failAllOps = true;
  fs.appendFileSync(eventsPath, jsonLine({ id: 'u3', type: 'user.message', timestamp: '2026-12-23T12:00:02Z', data: { content: 'unread' } }), 'utf8');
  const preserved = await store.readHistory(sid, { limit: 10 });
  assert.deepEqual(preserved.map((m) => m.messageId), ['u1', 'a1']);

  // Dispose awaits terminate() without uncaught teardown error
  await store.dispose();
  assert.equal(terminateResolved, true);

  // bridge.stop() awaits internal historyStore.dispose() when bridge owns it
  let ownBridgeStopped = false;
  const bridge = createCopilotHubBridge(
    {
      COPILOT_HUB_URL: 'https://hub.example',
      COPILOT_HUB_HOST_ID: 'watch-p2-stop',
      COPILOT_HUB_HOST_TOKEN: 'tok',
      COPILOT_HUB_WORKSPACES_ROOT: wsDir,
      COPILOT_SESSION_STATE_ROOT: root,
    },
    {
      getWorkspaceTree: () => [],
      getToolchains: () => null,
      getMcpServers: () => [],
      runner: {
        runTurn: async () => ({ text: 'ok' }),
        stop: async () => { ownBridgeStopped = true; },
      },
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }),
    },
  );
  await bridge.readSessionHistory(sid, 'hub-p2-stop');
  await bridge.stop();
  assert.equal(ownBridgeStopped, true);
});

test('R2 P1 regression: transient scan failure during delta.overflow does not advance watcher or emit stale history (cold & warm cache)', async (t) => {
  const root = makeTempStateRoot(t, 'wah-r2-ovf-');
  const wsDir = makeTempStateRoot(t, 'wah-r2-ovf-ws-');
  const pre1 = jsonLine({ id: 'pre1', type: 'user.message', timestamp: '2026-12-23T12:00:00Z', data: { content: 'pre-overflow' } });
  const bigNoise = jsonLine({ id: 'n1', type: 'permission.requested', timestamp: '2026-12-23T12:00:01Z', data: { pad: 'z'.repeat(6000) } });
  const post1 = jsonLine({ id: 'a-post', type: 'assistant.message', timestamp: '2026-12-23T12:00:02Z', data: { content: 'post-overflow-recovered' } });

  const runScenario = async (label, preWarmCache) => {
    const sid = `sess-r2-${label}`;
    const eventsPath = makeSessionEventsPath(root, sid);
    fs.writeFileSync(eventsPath, pre1, 'utf8');

    let scanAttempts = 0;
    let failFirstOverflowScan = false;

    class FlakyOverflowWorker extends EventEmitter {
      unref() {}
      postMessage(msg) {
        queueMicrotask(() => {
          if (msg.op === 'scan') {
            scanAttempts += 1;
            if (failFirstOverflowScan) {
              failFirstOverflowScan = false;
              this.emit('message', { id: msg.id, ok: false, error: 'synthetic scan failure on overflow' });
              return;
            }
            const r = readCopilotHistoryTailSync(msg.eventsPath, msg.options);
            this.emit('message', {
              id: msg.id,
              ok: true,
              result: {
                serializedState: serializeHistoryParserState(r.parserState),
                trailingEvent: r.trailingEvent,
                messages: r.messages,
                parsedOffset: r.parsedOffset,
                fileSize: r.fileSize,
                ino: r.ino,
                mtimeMs: r.mtimeMs,
                reachedStart: r.reachedStart,
                scanBytes: r.scanBytes,
                hitBudget: r.hitBudget,
                failed: r.failed,
              },
            });
            return;
          }
          const r = readCopilotHistoryDeltaSync(msg.eventsPath, msg.fromOffset, msg.toOffset, msg.options);
          this.emit('message', { id: msg.id, ok: true, result: r });
        });
      }
      async terminate() { return 0; }
    }

    const store = createCopilotSessionHistoryStore({
      sessionStateRoot: root,
      useWorker: true,
      maxDeltaBytes: 4096,
      WorkerImpl: FlakyOverflowWorker,
      logger: { log() {}, warn() {}, error() {} },
    });
    t.after(() => store.dispose());

    if (preWarmCache) {
      const warmed = await store.readHistory(sid, { limit: 60 });
      assert.deepEqual(warmed.map((m) => m.messageId), ['pre1']);
      assert.equal(scanAttempts, 1);
    }

    const published = [];
    const bridge = createCopilotHubBridge(
      {
        COPILOT_HUB_URL: 'https://hub.example',
        COPILOT_HUB_HOST_ID: `watch-r2-${label}`,
        COPILOT_HUB_HOST_TOKEN: 'tok',
        COPILOT_HUB_WORKSPACES_ROOT: wsDir,
        COPILOT_SESSION_STATE_ROOT: root,
      },
      {
        historyStore: store,
        watchPollIntervalMs: 25,
        getWorkspaceTree: () => [],
        getToolchains: () => null,
        getMcpServers: () => [],
        runner: { runTurn: async () => ({ text: 'ok' }) },
        fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }),
      },
    );
    bridge.publishToSession = (sessionId, type, turnId, payload) => published.push({ sessionId, type, turnId, payload });
    t.after(() => bridge.stop());

    bridge.onSessionBound(sid, `hub-r2-${label}`);

    // Fail the first post-overflow scan, then allow the next poll's retry to succeed
    failFirstOverflowScan = true;
    const expectedMinScans = scanAttempts + 2;
    fs.appendFileSync(eventsPath, bigNoise + post1, 'utf8');

    assert.equal(await waitFor(() => published.filter((p) => p.type === 'session.history').length === 1), true);
    await sleep(80);

    assert.ok(scanAttempts >= expectedMinScans, `${label}: expected failed scan + successful retry, got scanAttempts=${scanAttempts}`);
    assert.equal(published.filter((p) => p.type === 'session.message').length, 0, `${label}: must not emit individual session.message frames`);
    const historyFrames = published.filter((p) => p.type === 'session.history');
    assert.equal(historyFrames.length, 1, `${label}: must emit exactly 1 reconciled session.history frame (never stale pre-overflow history)`);
    assert.deepEqual(
      historyFrames[0].payload.messages.map((m) => m.messageId),
      ['pre1', 'a-post'],
    );
  };

  await runScenario('cold', false);
  await runScenario('warm', true);
});


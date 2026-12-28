import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const WEB_DIR = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const HubThreadLedger = require('./thread-ledger.js');

function loadThreadLedger() {
  return HubThreadLedger.createThreadLedger();
}

test('thread-ledger.js exposes window.HubThreadLedger in browser classic-script context', () => {
  const src = fs.readFileSync(path.join(WEB_DIR, 'thread-ledger.js'), 'utf8');
  const sandbox = {};
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  vm.runInNewContext(src, sandbox, { filename: 'thread-ledger.js' });
  assert.equal(typeof sandbox.window.HubThreadLedger.reconcileSnapshot, 'function');
  assert.equal(typeof sandbox.window.HubThreadLedger.sendKey, 'function');
  assert.equal(typeof sandbox.window.HubThreadLedger.findIllegitimatelyLostMessages, 'function');
});

test('sendKey preserves identical DOM identity across optimistic and persisted server rows', () => {
  const ledger = loadThreadLedger();
  const opt = { messageId: 'opt_123', optimisticId: 'opt_123', role: 'user', content: 'hello', _optimistic: true };
  const persisted = { messageId: 'm_999', clientMessageId: 'opt_123', role: 'user', content: 'hello' };
  const serverEchoed = { messageId: 'm_999', optimisticId: 'opt_123', clientMessageId: 'opt_123', role: 'user', content: 'hello' };

  assert.equal(ledger.sendKey(opt), 'opt_123');
  assert.equal(ledger.sendKey(persisted), 'opt_123');
  assert.equal(ledger.sendKey(serverEchoed), 'opt_123');
  assert.equal(ledger.sendKey({ messageId: 'm_1' }), 'm_1');
  assert.equal(ledger.sendKey({ id: 'legacy_1' }), 'legacy_1');
  assert.equal(ledger.sendKey(null), '');
});

test('bounded FIFO maps evict oldest entries after maxEntries cap', () => {
  const ledger = HubThreadLedger.createThreadLedger({ maxEntries: 3 });

  ledger.markLiveWrite('m1', 100);
  ledger.markLiveWrite('m2', 200);
  ledger.markLiveWrite('m3', 300);
  ledger.markLiveWrite('m4', 400);

  assert.equal(ledger.getLiveWriteTime('m1'), 0, 'oldest entry evicted FIFO');
  assert.equal(ledger.getLiveWriteTime('m2'), 200);
  assert.equal(ledger.getLiveWriteTime('m4'), 400);

  ledger.addTombstone('t1', 100);
  ledger.addTombstone('t2', 200);
  ledger.addTombstone('t3', 300);
  ledger.addTombstone('t4', 400);
  assert.equal(ledger.isTombstoned('t1'), false);
  assert.equal(ledger.isTombstoned('t4'), true);

  ledger.resetLedgerForTests();
  assert.equal(ledger.getLiveWriteTime('m4'), 0);
  assert.equal(ledger.isTombstoned('t4'), false);
});

test('isTurnTransition gates reason: "reset" broadcasts on top-level and payload', () => {
  const ledger = loadThreadLedger();
  const cases = [
    [{ type: 'turn.done' }, true],
    [{ type: 'turn.done', reason: 'completed' }, true],
    [{ type: 'turn.done', reason: 'reset' }, false],
    [{ type: 'turn.done', payload: { reason: 'reset' } }, false],
    [{ type: 'turn.state', payload: { active: false, reason: 'reset' } }, false],
    [null, false],
  ];
  for (const [event, expected] of cases) {
    assert.equal(ledger.isTurnTransition(event), expected, `event=${JSON.stringify(event)}`);
  }
});

test('decideSnapshotApplication enforces full route-entry precedence table', () => {
  const ledger = loadThreadLedger();
  const table = [
    // isGenuineFetch, hasLiveState, isNewChatHandshake -> expected
    [true, true, true, 'block'],
    [true, false, true, 'block'],
    [false, true, true, 'block'],
    [false, false, true, 'block'],
    [true, true, false, 'reconcile'],
    [true, false, false, 'reconcile'],
    [false, true, false, 'cache-metadata'],
    [false, false, false, 'reconcile'],
  ];
  for (const [isGenuineFetch, hasLiveState, isNewChatHandshake, expected] of table) {
    assert.equal(
      ledger.decideSnapshotApplication({ isGenuineFetch, hasLiveState, isNewChatHandshake }),
      expected,
      `case (${isGenuineFetch}, ${hasLiveState}, ${isNewChatHandshake})`,
    );
  }
});

test('mergeHeldMessage re-inserts optimistic user prompt in-place BEFORE streaming assistant reply', () => {
  const ledger = loadThreadLedger();
  const m1 = { messageId: 'm1', role: 'user', content: 'first' };
  const opt = { messageId: 'opt_2', optimisticId: 'opt_2', role: 'user', content: 'second', _optimistic: true };
  const reply = { messageId: 'm3', role: 'assistant', content: 'streaming reply...' };

  const prev = [m1, opt, reply];
  const nextWithoutOpt = [m1, reply];

  const merged = ledger.mergeHeldMessage(nextWithoutOpt, opt, prev);
  assert.deepEqual(merged.map((m) => m.messageId), ['m1', 'opt_2', 'm3'], 'must insert before streaming reply, never push to tail');
});

test('reconcileSnapshot enforces recency fence, tombstones, optimistic claim, in-place holding, and pathDropped', () => {
  const ledger = loadThreadLedger();
  ledger.resetLedgerForTests();

  const requestedAt = 1000;
  // m_tomb: tombstoned locally -> excluded even if server still returns it
  ledger.addTombstone('m_tomb', 950);
  // m_live_edit: live WS write AFTER requestedAt -> live copy wins over stale snapshot
  ledger.markLiveWrite('m_live_edit', 1200);
  // m_live_only: live WS message arrived AFTER requestedAt, missing from stale snapshot -> held in-place!
  ledger.markLiveWrite('m_live_only', 1250);
  // m_old_removed: written BEFORE requestedAt, missing from snapshot -> authoritative server removal (pathDropped)
  ledger.markLiveWrite('m_old_removed', 500);

  const prev = [
    { messageId: 'm_keep', role: 'user', content: 'old server text', attachments: [{ name: 'a.png' }] },
    { messageId: 'm_old_removed', role: 'assistant', content: 'deleted on server' },
    { messageId: 'm_live_edit', role: 'assistant', content: 'newer live WS text' },
    { messageId: 'opt_claimed', optimisticId: 'opt_claimed', role: 'user', content: 'claimed msg', _optimistic: true },
    { messageId: 'opt_inflight', optimisticId: 'opt_inflight', role: 'user', content: 'still flying', _optimistic: true },
    { messageId: 'm_live_only', role: 'assistant', content: 'live reply after fetch start' },
    { messageId: 'm_tail', role: 'assistant', content: 'tail anchor' },
  ];

  const snapshot = [
    { messageId: 'm_tomb', role: 'assistant', content: 'must stay dead' },
    { messageId: 'm_keep', role: 'user', content: 'updated server text' },
    { messageId: 'm_live_edit', role: 'assistant', content: 'stale snapshot text' },
    { messageId: 'm_server_claimed', clientMessageId: 'opt_claimed', role: 'user', content: 'claimed msg' },
    { messageId: 'm_tail', role: 'assistant', content: 'tail anchor' },
  ];

  const { messages, dropped } = ledger.reconcileSnapshot(prev, snapshot, requestedAt, {
    mergeFields: (target, source) => ({
      ...target,
      ...(!target.attachments && source.attachments ? { attachments: source.attachments } : {}),
    }),
  });

  // Tombstoned row excluded
  assert.equal(messages.some((m) => m.messageId === 'm_tomb'), false);
  // Server snapshot adopted for older row, preserving attachment fields
  const keepRow = messages.find((m) => m.messageId === 'm_keep');
  assert.equal(keepRow.content, 'updated server text');
  assert.deepEqual(keepRow.attachments, [{ name: 'a.png' }]);
  // Live WS edit newer than requestedAt beats stale snapshot
  const liveEditRow = messages.find((m) => m.messageId === 'm_live_edit');
  assert.equal(liveEditRow.content, 'newer live WS text');
  // Claimed optimistic row superseded by server row with identical sendKey
  assert.equal(messages.some((m) => m.messageId === 'opt_claimed'), false);
  const claimedRow = messages.find((m) => m.messageId === 'm_server_claimed');
  assert.equal(ledger.sendKey(claimedRow), 'opt_claimed');
  // Unclaimed optimistic + live-only messages held in-place BEFORE tail anchor (never pushed after tail!)
  assert.deepEqual(
    messages.map((m) => m.messageId),
    ['m_keep', 'm_live_edit', 'm_server_claimed', 'opt_inflight', 'm_live_only', 'm_tail'],
  );
  // Authoritatively removed row recorded as pathDropped
  assert.deepEqual(dropped.map((m) => m.messageId), ['m_old_removed']);
  assert.equal(ledger.isPathDropped('m_old_removed'), true);
});

test('VanishGuard detects and restores illegitimately lost recent live messages in-place while skipping exempt ones', () => {
  const ledger = loadThreadLedger();
  ledger.resetLedgerForTests();

  const nowMs = 1_000_000;
  ledger.markLiveWrite('m_lost', nowMs - 5_000);
  ledger.markLiveWrite('m_tomb', nowMs - 4_000);
  ledger.addTombstone('m_tomb', nowMs - 3_000);
  ledger.markLiveWrite('m_dropped', nowMs - 4_000);
  ledger.markPathDropped('m_dropped', nowMs - 2_000);
  ledger.markLiveWrite('m_replacing', nowMs - 4_000);
  ledger.markPendingReplacement('m_replacing', nowMs - 1_000);
  ledger.markLiveWrite('m_expired', nowMs - (11 * 60 * 1000));

  const prev = [
    { messageId: 'm_1', role: 'user', content: 'start' },
    { messageId: 'm_lost', role: 'assistant', content: 'unexpectedly vanished!' },
    { messageId: 'm_tomb', role: 'assistant', content: 'intentionally tombstoned' },
    { messageId: 'm_dropped', role: 'assistant', content: 'server removed' },
    { messageId: 'm_replacing', role: 'assistant', content: 'pending replacement' },
    { messageId: 'm_expired', role: 'assistant', content: 'too old' },
    { messageId: 'opt_1', role: 'user', content: 'optimistic', _optimistic: true },
    { messageId: 'm_2', role: 'assistant', content: 'after' },
  ];
  const next = [
    { messageId: 'm_1', role: 'user', content: 'start' },
    { messageId: 'm_2', role: 'assistant', content: 'after' },
  ];

  const lost = ledger.findIllegitimatelyLostMessages(prev, next, { nowMs });
  assert.deepEqual(lost.map((m) => m.messageId), ['m_lost']);

  const restored = ledger.restoreLostMessages(next, lost, prev);
  assert.deepEqual(restored.map((m) => m.messageId), ['m_1', 'm_lost', 'm_2']);

  // Clearing pendingReplacement re-enables guard for that ID
  ledger.clearPendingReplacement('m_replacing');
  assert.equal(ledger.isPendingReplacement('m_replacing'), false);
  const lostAfterClear = ledger.findIllegitimatelyLostMessages(prev, next, { nowMs });
  assert.deepEqual(lostAfterClear.map((m) => m.messageId), ['m_lost', 'm_replacing']);
});

test('reconcileSnapshot strips _optimistic from claimed server rows under default mergeFields so pathDropped and VanishGuard treat them as real persisted rows', () => {
  const ledger = loadThreadLedger();
  const prev = [
    { messageId: 'opt_claim_1', optimisticId: 'opt_claim_1', role: 'user', content: 'hello', _optimistic: true },
  ];
  const snapshot = [
    { messageId: 'm_srv_1', clientMessageId: 'opt_claim_1', role: 'user', content: 'hello' },
  ];

  // Call WITHOUT custom mergeFields (exercises default `{ ...source, ...target }` merge)
  const first = ledger.reconcileSnapshot(prev, snapshot, 1000);
  assert.equal(first.messages.length, 1);
  const claimedRow = first.messages[0];
  assert.equal(claimedRow.messageId, 'm_srv_1');
  assert.equal(ledger.sendKey(claimedRow), 'opt_claim_1');
  assert.equal(claimedRow._optimistic, undefined, 'persisted server row must not inherit _optimistic: true');

  // When live-written and then unexpectedly dropped across a same-session transition, VanishGuard protects it
  ledger.markLiveWrite('m_srv_1', 1500);
  const lost = ledger.findIllegitimatelyLostMessages(first.messages, [], { nowMs: 1600 });
  assert.deepEqual(lost.map((m) => m.messageId), ['m_srv_1']);

  // Authoritative server removal (snapshot requested AFTER live write) records pathDropped instead of holding forever as optimistic
  const second = ledger.reconcileSnapshot(first.messages, [], 2000, { nowMs: 2100 });
  assert.equal(second.messages.length, 0);
  assert.deepEqual(second.dropped.map((m) => m.messageId), ['m_srv_1']);
  assert.equal(ledger.isPathDropped('m_srv_1'), true);
});

test('cross-ID convergence (native-prompt -> hub-prompt) records pathDropped and guardSameSessionTransition does not resurrect the superseded row', () => {
  const ledger = loadThreadLedger();
  const isSameMessage = (a, b) => a?.role === 'user' && b?.role === 'user'
    && String(a.content || '').startsWith(String(b.content || ''));
  const nativeUser = { messageId: 'native-prompt', role: 'user', content: 'Check trade\n\n[suffix]' };
  const hubPrompt = { messageId: 'hub-prompt', role: 'user', content: 'Check trade' };
  const prior = { messageId: 'prior', role: 'assistant', content: 'Earlier' };

  ledger.markMessageLiveWrite(nativeUser, 1000);
  const prev = [nativeUser];
  const merged = ledger.mergeMessages(prev, [prior, hubPrompt], {
    requestedAt: 1005,
    sessionId: 'chat',
    isSameMessage,
  });
  assert.deepEqual(merged.map((m) => m.messageId), ['prior', 'hub-prompt']);
  assert.equal(ledger.isPathDropped('native-prompt'), true);

  // Guard with and without custom isSameMessage must never resurrect native-prompt
  const guardedDefault = ledger.guardSameSessionTransition(prev, merged, 'chat');
  assert.deepEqual(guardedDefault.map((m) => m.messageId), ['prior', 'hub-prompt']);
  const guardedWithSame = ledger.guardSameSessionTransition(prev, merged, 'chat', { isSameMessage });
  assert.deepEqual(guardedWithSame.map((m) => m.messageId), ['prior', 'hub-prompt']);
});

test('default guardSameSessionTransition preserves distinct dropped repeated-text, same-turn, and empty tool-only messages while respecting pathDropped convergence', () => {
  const ledger = loadThreadLedger();
  const nowMs = Date.now();
  // Repeated user prompt text ("Continue") with distinct messageIds
  const m1 = { messageId: 'm1', role: 'user', turnId: 't1', content: 'Continue' };
  const m2 = { messageId: 'm2', role: 'assistant', turnId: 't1', content: 'Done 1' };
  const m3 = { messageId: 'm3', role: 'user', turnId: 't2', content: 'Continue' };
  ledger.markMessageLiveWrite(m3, nowMs);
  const restoredRepeat = ledger.guardSameSessionTransition([m1, m2, m3], [m1, m2], 'chat');
  assert.deepEqual(restoredRepeat.map((m) => m.messageId), ['m1', 'm2', 'm3']);

  // Same-turn split assistant replies (progress + final) with distinct messageIds
  const a1 = { messageId: 'a1', role: 'assistant', turnId: 't3', content: 'Checking...' };
  const a2 = { messageId: 'a2', role: 'assistant', turnId: 't3', content: 'Final answer!' };
  ledger.markMessageLiveWrite(a2, nowMs);
  const restoredTurn = ledger.guardSameSessionTransition([a1, a2], [a1], 'chat');
  assert.deepEqual(restoredTurn.map((m) => m.messageId), ['a1', 'a2']);

  // Empty tool-only assistant rows with distinct messageIds
  const tool1 = { messageId: 'tool1', role: 'assistant', content: '' };
  const tool2 = { messageId: 'tool2', role: 'assistant', content: '' };
  ledger.markMessageLiveWrite(tool2, nowMs);
  const restoredTool = ledger.guardSameSessionTransition([tool1, tool2], [tool1], 'chat');
  assert.deepEqual(restoredTool.map((m) => m.messageId), ['tool1', 'tool2']);

  // Converged truncated/redacted native row marked pathDropped by mergePagedMessages is NOT resurrected
  const nativeTrunc = { messageId: 'native-trunc', role: 'user', content: 'Review'.repeat(500), contentTruncated: true };
  const hubFull = { messageId: 'hub-full', role: 'user', content: 'Review'.repeat(501) };
  ledger.markMessageLiveWrite(nativeTrunc, nowMs);
  ledger.markPathDropped('native-trunc', nowMs);
  const converged = ledger.guardSameSessionTransition([nativeTrunc], [hubFull], 'chat');
  assert.deepEqual(converged.map((m) => m.messageId), ['hub-full']);
});

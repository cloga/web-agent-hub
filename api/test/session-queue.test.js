'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { MemoryStore } = require('../src/lib/store');
const { createQueueService, queueSnapshot, QueueError, MAX_QUEUE_CHARS } = require('../src/lib/sessionQueue');

async function fixture() {
  const store = new MemoryStore();
  await store.createSession({ sessionId: 's', memberId: 'owner', hostId: 'host' });
  const member = { memberId: 'owner', role: 'owner', allowedHosts: ['*'] };
  const events = [];
  const sent = [];
  let prepareFailure = false;
  let transportFailure = false;
  let preparations = 0;
  const options = {
    store,
    resolveMember: () => member,
    publish: async (snapshot) => events.push(snapshot),
    submit: async (_store, session, _member, body, options) => {
      preparations++;
      if (typeof prepareFailure === 'function') return prepareFailure(body);
      if (prepareFailure) throw new Error('Storage unavailable');
      const envelope = { type: 'turn.start', sessionId: session.sessionId, turnId: options.turnId, payload: body };
      await options.dispatch(store, session.hostId, envelope);
      return { status: 202, jsonBody: { turnId: options.turnId } };
    },
    dispatch: async (_store, hostId, envelope) => {
      if (transportFailure) throw new Error('Transport unavailable');
      sent.push({ hostId, envelope });
      return { sent: true };
    },
  };
  const service = createQueueService(options);
  const add = (clientItemId, extra = {}) => service.mutate('s', member, 'POST', '', {
    prompt: clientItemId, clientItemId, ...extra,
  });
  return {
    store, service, member, events, sent, add,
    failPreparation(value) { prepareFailure = value; },
    failTransport(value) { transportFailure = value; },
    restart: () => createQueueService(options),
    preparations: () => preparations,
  };
}

test('concurrent windows append without losing items, publish revisions, and deduplicate retries', async () => {
  const f = await fixture();
  await Promise.all(['a', 'b', 'c', 'd'].map((id) => f.add(id)));
  assert.equal((await f.store.getSession('s')).queuedTurns.length, 4);
  assert.equal(f.events.length, 4);
  assert.equal(new Set(f.events.map((e) => e.queueVersion)).size, 4);
  await f.add('a');
  assert.equal((await f.store.getSession('s')).queuedTurns.length, 4);
  assert.equal(f.events.length, 4);
});

test('queue edits, reorder, delete and collapse are persisted without dropping metadata', async () => {
  const f = await fixture();
  const replyTo = { messageId: 'quote', senderName: 'Alex', role: 'assistant', excerpt: 'The conclusion' };
  const attachments = [{ attachmentId: 'file' }];
  const a = (await f.add('a', {
    attachments, replyTo: { ...replyTo, senderName: '  Alex\n', snippet: 'ignored', excerpt: '> ## The   **conclusion**', extra: 'ignored' },
    model: 'm', executionMode: 'readonly',
  })).queuedTurns[0];
  assert.deepEqual(a.replyTo, replyTo);
  await f.add('b');
  await f.service.mutate('s', f.member, 'PATCH', a.id, { prompt: 'edited', targetIndex: 1 });
  const result = await f.service.mutate('s', f.member, 'PATCH', '', { queueCollapsed: true });
  assert.equal(result.queueCollapsed, true);
  assert.deepEqual(result.queuedTurns.map((q) => q.prompt), ['b', 'edited']);
  assert.deepEqual(result.queuedTurns[1].attachments, attachments);
  assert.deepEqual(result.queuedTurns[1].replyTo, replyTo);
  assert.deepEqual(queueSnapshot(await f.store.getSession('s')).queuedTurns[1].replyTo, replyTo);
  assert.equal(result.queuedTurns[1].model, 'm');
  assert.equal(result.queuedTurns[1].createdBy, 'owner');
  assert.ok(result.queuedTurns[1].updatedAt);
  await f.service.mutate('s', f.member, 'DELETE', a.id, {});
  assert.equal((await f.store.getSession('s')).queuedTurns.length, 1);
});

test('queue bounds quote metadata and normalizes legacy previews to plain text', async () => {
  const f = await fixture();
  const prefix = 'Conclusion: docs and code ';
  const { queuedTurns } = await f.add('legacy', { replyTo: {
    messageId: ' quote! ', senderName: 'x'.repeat(100), role: ['assistant'],
    preview: `# **Conclusion:**\n- [docs](https://example.com) and \`code\` <img src=x onerror=alert(1)>\n${'y'.repeat(300)}`,
  } });
  assert.deepEqual(queuedTurns[0].replyTo, {
    messageId: 'quote', senderName: 'x'.repeat(80),
    excerpt: `${prefix}${'y'.repeat(199 - prefix.length)}…`,
  });
  assert.equal((await f.add('invalid', { replyTo: { messageId: {}, excerpt: 'ignored' } })).queuedTurns[1].replyTo, null);
});

test('new appends expand the queue across windows but retries preserve a later collapse', async () => {
  const f = await fixture();
  await f.add('first');
  const setCollapsed = () => f.service.mutate('s', f.member, 'PATCH', '', { queueCollapsed: true });
  await setCollapsed();

  const added = await f.add('second');
  assert.equal(added.queueCollapsed, false);
  assert.deepEqual(added.queuedTurns.map((item) => item.prompt), ['first', 'second']);
  assert.deepEqual(f.events.at(-1), added);
  assert.equal(queueSnapshot(await f.store.getSession('s')).queueCollapsed, false);

  const folded = await setCollapsed();
  const broadcasts = f.events.length;
  assert.deepEqual(await f.add('second'), folded);
  assert.equal(f.events.length, broadcasts);

  const cleared = await f.service.mutate('s', f.member, 'DELETE', '');
  assert.deepEqual(cleared.queuedTurns, []);
  assert.equal(cleared.queueCollapsed, false);
});

test('count and serialized document budgets reject growth before storage fails', async () => {
  const f = await fixture();
  for (let i = 0; i < 20; i++) await f.add(`item${i}`);
  await assert.rejects(f.add('overflow'), (e) => e instanceof QueueError && e.status === 409);
  await assert.rejects(f.service.mutate('s', f.member, 'PATCH', '', { queueCollapsed: 'yes' }), /boolean/);
  const g = await fixture();
  for (let i = 0; i < 3; i++) await g.add(`item${i}`, { prompt: 'x'.repeat(8000) });
  await assert.rejects(g.add('large', { prompt: 'x'.repeat(8000) }), /budget|large/i);
});

test('editing leases are scoped to a window, renew, block drain and expire', async () => {
  const f = await fixture();
  const item = (await f.add('a')).queuedTurns[0];
  const lock = { editLock: 'acquire', lockToken: 'window-a' };
  await f.service.mutate('s', f.member, 'PATCH', item.id, lock);
  await f.service.drain('s');
  assert.equal(f.sent.length, 0);
  await assert.rejects(f.service.mutate('s', f.member, 'PATCH', item.id, {
    editLock: 'acquire', lockToken: 'window-b',
  }), (e) => e.status === 409);
  await assert.rejects(f.service.mutate('s', f.member, 'DELETE', item.id, {}), (e) => e.status === 409);
  await f.service.mutate('s', f.member, 'PATCH', item.id, { editLock: 'refresh', lockToken: 'window-a' });
  await f.store.updateSession('s', { queueEditLock: { itemId: item.id, memberId: 'owner', lockToken: 'window-a', expiresAt: new Date(0).toISOString() } });
  assert.equal(queueSnapshot(await f.store.getSession('s')).editLock, null);
  await f.service.drain('s');
  assert.equal(f.sent.length, 1);
});

test('save and release allow the latest saved head to drain exactly once', async () => {
  const f = await fixture();
  const item = (await f.add('a')).queuedTurns[0];
  await f.service.mutate('s', f.member, 'PATCH', item.id, { editLock: 'acquire', lockToken: 'a' });
  await assert.rejects(f.service.mutate('s', f.member, 'PATCH', item.id, {
    prompt: 'stolen', editLock: 'release', lockToken: 'b',
  }), (e) => e.status === 409);
  await f.service.mutate('s', f.member, 'PATCH', item.id, {
    prompt: 'saved', editLock: 'release', lockToken: 'a',
  });
  await Promise.all(Array.from({ length: 5 }, () => f.service.drain('s')));
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].envelope.payload.prompt, 'saved');
  assert.equal((await f.store.getSession('s')).queuedTurns.length, 0);
});

test('active turns and concurrent terminal callbacks serialize FIFO continuation', async () => {
  const f = await fixture();
  await f.store.updateSession('s', { queueActiveTurns: { running: { hostId: 'host' } } });
  await f.add('a');
  await f.add('b');
  await f.service.drain('s');
  assert.equal(f.sent.length, 0);
  await Promise.all(Array.from({ length: 5 }, async () => {
    await f.service.settle('s', ['running'], 'host');
    await f.service.drain('s');
  }));
  assert.equal(f.sent.length, 1);
  assert.equal((await f.store.getSession('s')).queuedTurns[0].prompt, 'b');
  await f.service.settle('s', [f.sent[0].envelope.turnId], 'host');
  await f.service.drain('s');
  assert.deepEqual(f.sent.map((s) => s.envelope.payload.prompt), ['a', 'b']);
  await f.add('a');
  assert.equal((await f.store.getSession('s')).queuedTurns.length, 0, 'consumed client key remains idempotent');
});

test('settlement validates additional turns against the current parent and authenticated host inside CAS', async () => {
  const f = await fixture();
  await f.store.updateSession('s', { queueActiveTurns: {
    parent: { hostId: 'host' },
    linked: { hostId: 'host', parentTurnIds: ['parent'] },
    unrelated: { hostId: 'host' },
    otherParent: { hostId: 'host', parentTurnIds: ['newParent'] },
    otherHost: { hostId: 'other', parentTurnIds: ['parent'] },
  }, queueOutbox: ['linked', 'unrelated', 'otherParent', 'otherHost'].map((turnId) => ({
    turnId, hostId: turnId === 'otherHost' ? 'other' : 'host', outboxId: turnId,
  })) });
  await f.service.settle('s', ['parent', 'linked', 'unrelated', 'otherParent', 'otherHost'], 'host');
  const session = await f.store.getSession('s');
  assert.deepEqual(Object.keys(session.queueActiveTurns), ['unrelated', 'otherParent', 'otherHost']);
  assert.deepEqual(session.queueOutbox.map((entry) => entry.turnId), ['unrelated', 'otherParent', 'otherHost']);
});

test('steer consumption is atomic across windows and reuses the steer dispatch path', async () => {
  const f = await fixture();
  await f.store.updateSession('s', { queueActiveTurns: { running: { hostId: 'host' } } });
  const item = (await f.add('a')).queuedTurns[0];
  const outcomes = await Promise.allSettled(Array.from({ length: 5 }, () =>
    f.service.drain('s', { steerItemId: item.id, member: f.member })));
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].envelope.payload.deliveryMode, 'steer');
  assert.equal((await f.store.getSession('s')).queuedTurns.length, 0);
  assert.equal(outcomes.filter((r) => r.status === 'fulfilled' && r.value).length, 1);
});

test('scoped steering is rejected before enqueue or a preparation lease, including account preferences added later', async () => {
  const f = await fixture();
  const computeSelection = { account: 'auto', model: 'auto', reasoningEffort: 'auto' };
  await assert.rejects(f.service.mutate('s', f.member, 'POST', '', {
    prompt: 'steer', clientItemId: 'steer', computeSelection,
  }, { steer: true }), { code: 'COPILOT_COMPUTE_CONFLICT' });
  assert.equal((await f.store.getSession('s')).queuedTurns.length, 0);
  const item = (await f.add('queued')).queuedTurns[0];
  await f.store.updateSession('s', { chatPreferences: { account: { revision: 1, value: { mode: 'automatic' } } } });
  await assert.rejects(f.service.drain('s', { steerItemId: item.id, member: f.member }), { code: 'COPILOT_COMPUTE_CONFLICT' });
  assert.ok(!(await f.store.getSession('s')).queueDispatch);
  assert.equal(f.preparations(), 0);
});

test('deterministic scoped preparation conflicts release leases without retrying or dropping the queued draft', async () => {
  const f = await fixture();
  const item = (await f.add('conflict', {
    computeSelection: { account: 'a', model: 'auto', reasoningEffort: 'low' },
  })).queuedTurns[0];
  await f.add('next');
  const { queuedTurns } = await f.store.getSession('s');
  // Simulate a full queue without coupling this case to the prompt-size validation.
  queuedTurns[0].prompt += 'x'.repeat(MAX_QUEUE_CHARS - JSON.stringify(queuedTurns).length);
  await f.store.updateSession('s', { queuedTurns });
  f.failPreparation(() => ({ status: 409, jsonBody: {
    code: 'COPILOT_COMPUTE_CONFLICT', axis: 'reasoningEffort', reason: 'role_reasoning_floor', error: 'Below the role requirement.',
  } }));
  assert.equal(await f.service.drain('s'), null);
  let session = await f.store.getSession('s');
  assert.equal(session.queueDispatch, null);
  assert.deepEqual(session.queuedTurns.map(({ prompt }) => prompt), queuedTurns.map(({ prompt }) => prompt));
  assert.match(queueSnapshot(session).queueError, /Below the role requirement/);
  f.failPreparation(false);
  await f.restart().drain('s');
  assert.deepEqual(f.sent.map(({ envelope }) => envelope.payload.prompt), ['next']);
  session = await f.store.getSession('s');
  assert.match(queueSnapshot(session).queueError, /Below the role requirement/);
  await f.service.mutate('s', f.member, 'DELETE', item.id);
  assert.equal(queueSnapshot(await f.store.getSession('s')).queueError, '');
});

test('heartbeat releases a recovered scoped steer reservation without losing the normal queued input', async () => {
  const f = await fixture();
  const item = (await f.add('pending', { computeSelection: { account: 'a' } })).queuedTurns[0];
  await f.store.updateSession('s', { queueDispatch: {
    itemId: item.id, turnId: `t_${item.id}`, outboxId: 'stale-outbox', memberId: 'owner',
    steeredBy: 'owner', deliveryMode: 'steer', leaseOwner: 'expired', leaseExpiresAt: new Date(0).toISOString(),
  } });
  assert.equal(await f.service.drain('s'), null);
  assert.equal((await f.store.getSession('s')).queueDispatch, null);
  assert.equal(f.preparations(), 0);
  await f.service.drain('s');
  assert.deepEqual(f.sent.map(({ envelope }) => envelope.payload.deliveryMode), ['normal']);
});

test('reclaiming a scoped immediate input preserves structured rejection and releases its detached outbox', async () => {
  const f = await fixture();
  const inputOutboxId = 'input-expired';
  const createdAt = new Date().toISOString();
  await f.store.putQueueOutbox('s', inputOutboxId, {
    createdAt, memberId: 'owner', body: { prompt: 'pending', computeSelection: { account: 'a' } },
  });
  await f.store.updateSession('s', { isSuperMaster: true, sessionRole: 'super_master', queueDispatch: {
    itemId: 't_pending', turnId: 't_pending', outboxId: 'outbox-expired', inputOutboxId, createdAt, memberId: 'owner',
    deliveryMode: 'normal', leaseOwner: 'expired', leaseExpiresAt: new Date(0).toISOString(),
  } });
  f.failPreparation(() => ({ status: 409, jsonBody: {
    code: 'COPILOT_COMPUTE_CONFLICT', axis: 'account', reason: 'unsupported_runtime', error: 'Scoped runtime unavailable.',
  } }));
  await assert.rejects(f.service.drain('s'), { code: 'COPILOT_COMPUTE_CONFLICT', axis: 'account', reason: 'unsupported_runtime' });
  assert.equal((await f.store.getSession('s')).queueDispatch, null);
  assert.equal(await f.store.getQueueOutbox('s', inputOutboxId), null);
});

test('preparation failure keeps the head and retry preserves the reserved turn identity', async () => {
  const f = await fixture();
  await f.add('a');
  f.failPreparation(true);
  await assert.rejects(f.service.drain('s'), /Storage unavailable/);
  let session = await f.store.getSession('s');
  assert.equal(session.queuedTurns.length, 1);
  const turnId = session.queueDispatch.turnId;
  f.failPreparation(false);
  await f.service.drain('s');
  assert.equal(f.sent[0].envelope.turnId, turnId);
  assert.equal((await f.store.getSession('s')).queuedTurns.length, 0);
});

test('outbox survives dispatch failure and recovery reuses the same envelope', async () => {
  const f = await fixture();
  await f.add('a');
  f.failTransport(true);
  await assert.rejects(f.service.drain('s'), /Transport unavailable/);
  const session = await f.store.getSession('s');
  assert.equal(session.queuedTurns.length, 0);
  assert.equal(session.queueOutbox.length, 1);
  const turnId = session.queueOutbox[0].turnId;
  f.failTransport(false);
  await f.service.drain('s');
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].envelope.turnId, turnId);
  assert.equal((await f.store.getSession('s')).queueOutbox.length, 0);
});

test('room chains block automatic drain until all follow-up turns settle', async () => {
  const f = await fixture();
  await f.store.updateSession('s', { kind: 'room', activeHopChain: { activeTurns: { worker: 'host' } } });
  await f.add('a');
  await f.service.drain('s');
  assert.equal(f.sent.length, 0);
  await f.store.updateSession('s', { activeHopChain: { activeTurns: {} } });
  await f.service.drain('s');
  assert.equal(f.sent.length, 1);
});

test('preparing items cannot be edited or deleted by another window', async () => {
  const f = await fixture();
  const item = (await f.add('a')).queuedTurns[0];
  await f.store.updateSession('s', { queueDispatch: { itemId: item.id, leaseExpiresAt: new Date(Date.now() + 45000).toISOString() } });
  await assert.rejects(f.service.mutate('s', f.member, 'PATCH', item.id, { prompt: 'raced' }), (e) => e.status === 409);
  await assert.rejects(f.service.mutate('s', f.member, 'DELETE', item.id, {}), (e) => e.status === 409);
});

test('failed preparations remain editable and removable instead of stranding the queue', async () => {
  const f = await fixture();
  const item = (await f.add('a')).queuedTurns[0];
  f.failPreparation(true);
  await assert.rejects(f.service.drain('s'), /Storage unavailable/);
  await f.service.mutate('s', f.member, 'PATCH', item.id, { editLock: 'acquire', lockToken: 'retry' });
  f.failPreparation(false);
  await f.service.drain('s');
  assert.equal(f.sent.length, 0);
  await f.service.mutate('s', f.member, 'DELETE', item.id, { lockToken: 'retry' });
  assert.equal((await f.store.getSession('s')).queuedTurns.length, 0);
});

test('a terminal callback racing steer consumes the same head only once', async () => {
  const f = await fixture();
  await f.store.updateSession('s', { queueActiveTurns: { running: { hostId: 'host' } } });
  const item = (await f.add('a')).queuedTurns[0];
  await f.add('b');
  await Promise.allSettled([
    f.service.drain('s', { steerItemId: item.id, member: f.member }),
    (async () => { await f.service.settle('s', ['running'], 'host'); await f.service.drain('s'); })(),
  ]);
  assert.equal(f.sent.filter((s) => s.envelope.payload.prompt === 'a').length, 1);
  assert.equal(f.sent.length, 1);
  assert.deepEqual((await f.store.getSession('s')).queuedTurns.map((q) => q.prompt), ['b']);
});

test('removing an interrupted room preparation clears only its undispatched chain', async () => {
  const f = await fixture();
  const item = (await f.add('a')).queuedTurns[0];
  await f.add('b');
  await f.store.updateSession('s', {
    kind: 'room',
    queueDispatch: { itemId: item.id, turnId: 'preparing', leaseExpiresAt: new Date(0).toISOString() },
    activeHopChain: { rootTurnId: 'preparing', activeTurns: { preparing: 'host' } },
  });
  await f.service.mutate('s', f.member, 'DELETE', item.id);
  await f.service.drain('s');
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].envelope.payload.prompt, 'b');
});

test('a crash after immutable persistence but before session CAS reuses the saved preparation on restart', async () => {
  const f = await fixture();
  await f.add('a');
  const mutate = f.store.mutateSession.bind(f.store);
  let fail = true;
  f.store.mutateSession = (id, mutator) => mutate(id, async (latest) => {
    const outcome = await mutator(latest);
    if (fail && outcome?.patch?.queueOutbox?.length) throw new Error('crash before dequeue CAS');
    return outcome;
  });
  await assert.rejects(f.service.drain('s'), /crash before dequeue CAS/);
  assert.equal((await f.store.getSession('s')).queuedTurns.length, 1);
  assert.equal((await f.store.listQueueOutboxes('s')).length, 1);
  assert.equal(f.sent.length, 0);
  fail = false;
  await Promise.all(Array.from({ length: 4 }, () => f.restart().drain('s')));
  assert.equal(f.preparations(), 1);
  assert.equal(f.sent.length, 1);
  assert.equal((await f.store.getSession('s')).queuedTurns.length, 0);
  assert.equal((await f.store.listQueueOutboxes('s')).length, 0);
});

test('an accepted pending handoff is not dispatched again after a crash before reference cleanup', async () => {
  const f = await fixture();
  await f.add('a');
  const mutate = f.store.mutateSession.bind(f.store);
  let fail = true;
  f.store.mutateSession = (id, mutator) => mutate(id, async (latest) => {
    const outcome = await mutator(latest);
    if (fail && latest.queueOutbox?.length && outcome?.patch?.queueOutbox?.length === 0) {
      const ref = latest.queueOutbox[0];
      await f.store.enqueuePendingTurn(ref.hostId, ref.turnId, f.sent[0].envelope);
      throw new Error('crash after handoff');
    }
    return outcome;
  });
  await assert.rejects(f.service.drain('s'), /crash after handoff/);
  assert.equal(f.sent.length, 1);
  fail = false;
  await f.restart().drain('s');
  assert.equal(f.sent.length, 1);
  assert.equal((await f.store.getSession('s')).queueOutbox.length, 0);
});

test('expired orphan preparations are collected but live reservations and committed references are retained', async () => {
  const f = await fixture();
  const old = { createdAt: new Date(0).toISOString(), envelopes: [] };
  await f.store.putQueueOutbox('s', 'orphan', old);
  await f.store.putQueueOutbox('s', 'preparing', old);
  await f.store.putQueueOutbox('s', 'committed', old);
  await f.store.updateSession('s', {
    queueDispatch: { outboxId: 'preparing' }, queueOutbox: [{ outboxId: 'committed' }],
  });
  await f.service.cleanupOutboxes('s', { expiredOnly: true });
  assert.deepEqual((await f.store.listQueueOutboxes('s')).map((r) => r.outboxId), ['preparing', 'committed']);
  await f.store.deleteSession('s');
  assert.equal((await f.store.listQueueOutboxes('s')).length, 0);
});

test('large session metadata does not falsely trigger 413 on queued turns and shrinking mutations always succeed', async () => {
  const f = await fixture();
  const completed = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [
    `t_${i}`, { messageId: `m_${i}`, hostId: 'host', epoch: 1, runnerEpoch: 1, pad: 'm'.repeat(500) },
  ]));
  await f.store.updateSession('s', {
    isSuperMaster: true,
    superMasterCompletedTurns: completed,
    compactCheckpoint: { goalsAndPreferences: 'g'.repeat(3500) },
  });
  assert.ok(JSON.stringify(await f.store.getSession('s')).length > 30000);

  const added = await f.add('normal-1', { prompt: 'Keep flowing even with large Super Master metadata' });
  assert.equal(added.queuedTurns.length, 1);
  const itemId = added.queuedTurns[0].id;

  // Oversized queuedTurns still rejects growth at MAX_QUEUE_CHARS.
  for (let i = 0; i < 3; i++) await f.add(`big-${i}`, { prompt: 'z'.repeat(8000) });
  await assert.rejects(f.add('too-big', { prompt: 'z'.repeat(8000) }), (e) => e instanceof QueueError && e.status === 413);

  // Even if the session document exceeds MAX_SESSION_CHARS, DELETE / clear must never fail with 413.
  await f.store.updateSession('s', { hugeLegacyField: 'h'.repeat(290000) });
  await f.service.mutate('s', f.member, 'DELETE', itemId, {});
  assert.equal((await f.store.getSession('s')).queuedTurns.length, 3);
  await f.service.mutate('s', f.member, 'DELETE', '', { clear: true });
  assert.equal((await f.store.getSession('s')).queuedTurns.length, 0);
});


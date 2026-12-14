'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { sanitizeId } = require('../src/lib/protocol');
const { redact } = require('../src/lib/anomalyInbox');
const source = fs.readFileSync(require.resolve('../src/functions/sessions'), 'utf8');
const quoteFixtures = require('./fixtures/work-order-quotes.json');

function fixture() {
  const context = vm.createContext({ sanitizeId, redact, isPlainObject: (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v)) });
  for (const name of ['resolveReplyToContext', 'buildPromptWithReplyQuote']) {
    const start = source.search(new RegExp(`^(?:async )?function ${name}\\(`, 'm'));
    const end = source.indexOf('\n}', start) + 2;
    vm.runInContext(source.slice(start, end), context);
  }
  return context;
}

test('dispatch quotes use latest scoped snapshot and redact errors in both excerpt and persisted snippet', async () => {
  for (const key of ['workOrderMeta', 'dispatchMeta']) {
    const c = fixture();
    const target = { sessionId: 'room', messageId: 'm_notice', role: 'system',
      content: 'Stale notice', [key]: { workOrderId: 'wo_task', roomId: 'room', title: 'Old', status: 'running' } };
    const store = { async getWorkOrder(roomId, id) {
      assert.equal(roomId, 'room'); assert.equal(id, 'wo_task');
      return { roomId, workOrderId: id, title: 'PR #42 repair', status: 'blocked',
        verificationStatus: 'escalated', targetHostIds: ['example-region-host'],
        error: 'token=private-value https://example.com/run?' + 'sig=private-signature',
        nodes: { 'example-region-host': { status: 'failed', error: 'Bearer private-bearer password=private-password' } } };
    } };
    const ctx = await c.resolveReplyToContext(store, 'room', 'm_notice', [target]);
    assert.equal(ctx.senderName, '派单');
    for (const text of [ctx.excerpt, ctx.replyToMeta.snippet, c.buildPromptWithReplyQuote('续办', ctx)]) {
      assert.match(text, /workOrderId=wo_task/);
      assert.match(text, /roomId=room/);
      assert.match(text, /blocked/);
      assert.match(text, /escalated/);
      assert.match(text, /example-region-host/);
      assert.match(text, /\[redacted\]/);
      assert.doesNotMatch(text, /private-|Stale notice|title=Old/);
    }
    assert.match(c.buildPromptWithReplyQuote('续办', ctx), /\[派单结构化引用/);
  }
});

test('dispatch quote lookup never uses a metadata room or accepts foreign snapshot/message', async () => {
  const c = fixture();
  const target = { sessionId: 'room', messageId: 'm_notice', role: 'system',
    dispatchMeta: { roomId: 'foreign', workOrderId: 'wo_task', title: 'Visible notice' } };
  const calls = [];
  const store = { async getWorkOrder(...args) { calls.push(args);
    return { roomId: 'foreign', workOrderId: 'wo_task', title: 'PRIVATE_SNAPSHOT', error: 'PRIVATE_ERROR' };
  } };
  const ctx = await c.resolveReplyToContext(store, 'room', 'm_notice', [target]);
  assert.deepEqual(calls, [['room', 'wo_task']]);
  assert.match(ctx.excerpt, /roomId=room/);
  assert.doesNotMatch(ctx.excerpt, /PRIVATE_|roomId=foreign/);
  assert.equal(await c.resolveReplyToContext(store, 'room', 'm_notice', [{ ...target, sessionId: 'foreign' }]), null);
});

test('dispatch quotes retain anchors with long metadata, support old dispatches and surface storage failure', async () => {
  const c = fixture();
  const target = { messageId: 'm_notice', role: 'system', dispatchMeta: {
    workOrderId: 'wo_task', title: 'Long'.repeat(400), status: 'blocked', targetHostIds: ['host'],
    error: 'secret=private-value', summary: { verificationStatus: 'rejected' },
  } };
  const ctx = await c.resolveReplyToContext({}, 'room', 'm_notice', [target]);
  assert.match(ctx.replyToMeta.snippet, /workOrderId=wo_task/);
  assert.match(ctx.replyToMeta.snippet, /verificationStatus=rejected/);
  assert.ok(ctx.replyToMeta.snippet.length <= 800);
  assert.doesNotMatch(ctx.excerpt, /private-value/);
  await assert.rejects(() => c.resolveReplyToContext({ getWorkOrder: async () => { throw new Error('storage unavailable'); } },
    'room', 'm_notice', [target]), /storage unavailable/);
  const legacy = await c.resolveReplyToContext({}, 'room', 'm_notice', [{
    ...target, dispatchMeta: { sessionId: 'execution', hostId: 'host', workspaceTitle: 'Workspace' },
  }]);
  assert.match(legacy.excerpt, /host/);
  assert.match(legacy.excerpt, /Workspace/);
});

test('ordinary message quotes preserve attachments, sender, bounds and prompt shape', async () => {
  const c = fixture();
  assert.ok(Array.isArray(quoteFixtures) && quoteFixtures.length > 0);
  for (const { sender, attachment } of quoteFixtures) {
    assert.ok(typeof sender === 'string' && sender.length && typeof attachment === 'string' && attachment.length);
    const ctx = await c.resolveReplyToContext({}, 'room', 'm_user', [{
      messageId: 'm_user', role: 'user', senderName: sender, attachments: [{ name: attachment }],
    }]);
    assert.equal(ctx.snippet, `[附件] ${attachment}`);
    assert.equal(c.buildPromptWithReplyQuote('reply', ctx),
      `[用户引用了本会话更早的一条消息（messageId=m_user，发送者=${sender}）]\n> [附件] ${attachment}\n\n[用户当前回复]\nreply`);
  }
  assert.equal(c.buildPromptWithReplyQuote('reply', null), 'reply');
});

test('stored notice lookup stays scoped and rejects a different work-order snapshot', async () => {
  const c = fixture();
  const calls = [];
  const store = {
    async listMessages(sessionId, limit) { calls.push(['list', sessionId, limit]); return []; },
    async getMessage(sessionId, messageId) {
      calls.push(['message', sessionId, messageId]);
      return { sessionId, messageId, role: 'system',
        workOrderMeta: { workOrderId: 'wo_task', title: 'Visible task', status: 'running' } };
    },
    async getWorkOrder(sessionId, workOrderId) {
      calls.push(['order', sessionId, workOrderId]);
      return { roomId: sessionId, workOrderId: 'wo_other', title: 'PRIVATE_OTHER_ORDER' };
    },
  };
  const ctx = await c.resolveReplyToContext(store, 'room', 'm_notice');
  assert.deepEqual(calls, [
    ['list', 'room', 200], ['message', 'room', 'm_notice'], ['order', 'room', 'wo_task'],
  ]);
  assert.match(ctx.excerpt, /title=Visible task/);
  assert.doesNotMatch(ctx.excerpt, /PRIVATE_OTHER_ORDER/);
});

test('latest successful snapshot clears stale notice errors and keeps node-only failures redacted', async () => {
  const c = fixture();
  const target = { messageId: 'm_notice', role: 'system', dispatchMeta: {
    workOrderId: 'wo_task', status: 'blocked', error: 'STALE_ERROR',
  } };
  const latest = { roomId: 'room', workOrderId: 'wo_task', title: 'Current task',
    status: 'delivered', verificationStatus: 'accepted', targetHostIds: ['host'] };
  const store = { async getWorkOrder() { return latest; } };
  const delivered = await c.resolveReplyToContext(store, 'room', 'm_notice', [target]);
  assert.match(delivered.excerpt, /status=delivered/);
  assert.match(delivered.replyToMeta.snippet, /verificationStatus=accepted/);
  assert.doesNotMatch(delivered.excerpt, /STALE_ERROR|blocked/);
  latest.status = 'blocked';
  latest.nodes = { host: { status: 'failed', error: 'password=private-node-error' } };
  const blocked = await c.resolveReplyToContext(store, 'room', 'm_notice', [target]);
  for (const text of [blocked.replyToMeta.snippet, c.buildPromptWithReplyQuote('retry', blocked)]) {
    assert.match(text, /node=host status=failed reason=password=\[redacted\]/);
    assert.doesNotMatch(text, /private-node-error|STALE_ERROR/);
  }
});

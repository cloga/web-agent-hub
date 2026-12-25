import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createCopilotSessionHistoryStore } from '../src/historyReader.mjs';
import { WebAgentHubBridge } from '../../shared/bridge.mjs';

test('createCopilotHistoryStore.getJournalBytes reports exact events.jsonl size and null when missing', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-journal-bytes-'));
  try {
    const sid = 'sess-123';
    const dir = path.join(root, sid);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'events.jsonl');
    const payload = '{"type":"user.message","data":{"content":"hi"}}\n';
    fs.writeFileSync(file, payload, 'utf8');

    const store = createCopilotSessionHistoryStore({ sessionStateRoot: root });
    try {
      assert.equal(await store.getJournalBytes(sid), Buffer.byteLength(payload, 'utf8'));
      assert.equal(await store.getJournalBytes('missing-sid'), null);
    } finally {
      await store.dispose();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('WebAgentHubBridge forwards journalBytes on session.history sync and message persistence', async () => {
  const published = [];
  const postedBodies = [];
  const bridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example',
    hostId: 'h1',
    hostToken: 'tok',
    runner: {},
    readSessionHistory: async () => [{ messageId: 'm1', role: 'user', content: 'hi' }],
    getSessionJournalBytes: async () => 134_217_728,
    fetchImpl: async (url, opts) => {
      if (url.endsWith('/messages')) postedBodies.push(JSON.parse(opts.body));
      return { ok: true, status: 201, json: async () => ({ message: { messageId: 'm2' } }) };
    },
  });
  bridge.publishToSession = (sid, type, tid, payload) => published.push({ sid, type, tid, payload });

  await bridge._syncSession({ sessionId: 's_1', payload: { dshSessionId: 'native-1' } });
  const histFrame = published.find((f) => f.type === 'session.history');
  assert.ok(histFrame, 'expected session.history frame');
  assert.equal(histFrame.payload.journalBytes, 134_217_728);

  await bridge._persistMessageWithRetry('s_1', { turnId: 't1', role: 'assistant', content: 'done', externalSessionId: 'native-1' });
  assert.equal(postedBodies.length, 1);
  assert.equal(postedBodies[0].journalBytes, 134_217_728);
});

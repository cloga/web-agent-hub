import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCordisRunner, WebAgentHubBridge } from '../src/runtime.mjs';
import {
  createDshSubagentCatalogCache,
  createDshSubagentObserver,
  extractDshToolDetail,
  formatDshSubagentLabel,
  sanitizeSubagentLabel,
} from '../src/subagentProgress.mjs';

function createMockCordisCtx() {
  const listeners = new Map();
  const agentsMap = new Map();
  const sessionsMap = new Map();
  const namesMap = new Map();

  const ctx = {
    on(eventName, fn) {
      if (!listeners.has(eventName)) listeners.set(eventName, new Set());
      listeners.get(eventName).add(fn);
      return () => listeners.get(eventName)?.delete(fn);
    },
    emit(eventName, ...args) {
      for (const fn of [...(listeners.get(eventName) || [])]) fn(...args);
    },
    listenerCount(eventName) {
      return listeners.get(eventName)?.size || 0;
    },
    agents: {
      get: (id) => agentsMap.get(id),
      _set: (id, ag) => agentsMap.set(id, ag),
    },
    sessions: {
      get: (id) => sessionsMap.get(id),
      _set: (id, s) => sessionsMap.set(id, s),
    },
    subagents: {
      namesOf: (ag) => namesMap.get(ag?.id || ag?.session?.id),
      _setName: (id, self, parent = 'lead') => namesMap.set(id, { self, parent }),
    },
    get(key) {
      return ctx[key];
    },
  };
  return ctx;
}

// Mirror the exact regexes in web/live-stream-timeline.js parseSubagentNote() to prove wire parity.
function parseWebSubagentNote(text) {
  const s = String(text || '').trim();
  if (!s.startsWith('子代理')) return null;
  let m = s.match(/^子代理\s+(.+?)（第\s*(\d+)\s*步）(?:：|$)/);
  if (m) return { name: m[1].trim(), steps: Number(m[2]), kind: 'progress' };
  m = s.match(/^子代理(启动|完成|失败)：(.+?)(?:（共\s*(\d+)\s*步）)?$/);
  if (m) {
    return {
      name: m[2].trim(),
      steps: m[3] ? Number(m[3]) : 0,
      kind: m[1] === '启动' ? 'started' : m[1] === '完成' ? 'completed' : 'failed',
    };
  }
  m = s.match(/^子代理\s+([^：]+)：/);
  if (m) return { name: m[1].trim(), steps: 0, kind: 'progress' };
  return null;
}

test('sanitizeSubagentLabel and formatDshSubagentLabel preserve parseSubagentNote compatibility', () => {
  assert.equal(sanitizeSubagentLabel('critic：检查（第 1 步）\n结果'), 'critic:检查(第 1 步) 结果');
  const label = formatDshSubagentLabel({ name: 'reviewer', label: '核查：PR #621（共 3 步）冲突' });
  assert.equal(label.includes('：'), false);
  assert.equal(label.includes('（'), false);
  const started = parseWebSubagentNote(`子代理启动：${label}`);
  const progress = parseWebSubagentNote(`子代理 ${label}（第 2 步）：正在调用 grep：bridge.mjs`);
  const completed = parseWebSubagentNote(`子代理完成：${label}（共 2 步）`);
  assert.deepEqual(started, { name: label, steps: 0, kind: 'started' });
  assert.deepEqual(progress, { name: label, steps: 2, kind: 'progress' });
  assert.deepEqual(completed, { name: label, steps: 2, kind: 'completed' });
});

test('extractDshToolDetail summarizes bash/view/grep and JSON string args safely', () => {
  assert.equal(extractDshToolDetail('bash', { description: 'Run unit tests', command: 'npm test' }), 'Run unit tests');
  assert.equal(extractDshToolDetail('bash', { command: 'git status --short' }), 'git status --short');
  assert.equal(extractDshToolDetail('view', '{"path":"adapters/dsh-plugin/src/runtime.mjs"}'), 'adapters/dsh-plugin/src/runtime.mjs');
  assert.equal(extractDshToolDetail('grep', { pattern: 'subagent/start' }), 'subagent/start');
  assert.equal(extractDshToolDetail('custom_tool', { query: 'hello\nworld' }), 'hello world');
});

test('createDshSubagentObserver streams Copilot-parity progress, throttles per-subagent, and counts unthrottled steps', () => {
  const ctx = createMockCordisCtx();
  let clock = 10_000;
  const toolCalls = [];
  const subEvents = [];
  const lifecycles = [];

  const rootId = 'hub-root-1';
  const child1Id = 'sub-child-1';
  const child2Id = 'sub-child-2';
  const rootSession = { id: rootId, header: { id: rootId, origin: 'user' } };
  const child1Session = { id: child1Id, header: { id: child1Id, origin: 'subagent', parentSession: rootId, agentPreset: 'explore' } };
  const child2Session = { id: child2Id, header: { id: child2Id, origin: 'subagent', parentSession: rootId, agentPreset: 'critic' } };
  ctx.sessions._set(rootId, rootSession);
  ctx.sessions._set(child1Id, child1Session);
  ctx.sessions._set(child2Id, child2Session);
  ctx.agents._set(child1Id, { id: child1Id, session: child1Session });
  ctx.agents._set(child2Id, { id: child2Id, session: child2Session });
  ctx.subagents._setName(child1Id, 'explorer');
  ctx.subagents._setName(child2Id, 'critic');

  const observer = createDshSubagentObserver({
    ctx,
    rootSessionId: rootId,
    onTool: (label, lifecycle) => toolCalls.push({ label, lifecycle }),
    onSubagentEvent: (ev) => subEvents.push(ev),
    onDeliveryLifecycle: (ev) => lifecycles.push(ev),
    now: () => clock,
    throttleMs: 1500,
    thinkingThrottleMs: 6000,
  });

  // Real DSH startLocal sequence: child subagent/descriptor -> subagent/start -> parent subagent/catalog
  observer.observeSessionEvent(child1Session, {
    type: 'subagent/descriptor',
    seq: 0,
    data: { version: 3, mode: 'continuable', provider: 'spawn', label: '检查 PR 621 冲突' },
  });
  ctx.emit('subagent/start', { runId: 'run-1', provider: 'spawn', parentSessionId: rootId, id: child1Id, local: true });
  observer.observeSessionEvent(rootSession, {
    type: 'subagent/catalog',
    seq: 5,
    data: { version: 3, childId: child1Id, name: 'explorer', label: '检查 PR 621 冲突', mode: 'continuable' },
  });

  // Start second parallel Agent Team teammate
  observer.observeSessionEvent(child2Session, {
    type: 'subagent/descriptor',
    seq: 0,
    data: { version: 3, mode: 'continuable', provider: 'spawn', label: '独立审校 PR 433' },
  });
  ctx.emit('subagent/start', { runId: 'run-2', provider: 'spawn', parentSessionId: rootId, id: child2Id, local: true });

  // Child 1 executes 3 rapid tool calls inside one 1500ms throttle window + 1 duplicate callId + 1 lifecycle tool
  observer.observeSessionEvent(child1Session, {
    type: 'tool/call', seq: 1, time: clock, data: { callId: 'c1', name: 'view', arguments: { path: 'web/app.js' } },
  });
  // Duplicate callId must be ignored
  observer.observeSessionEvent(child1Session, {
    type: 'tool/call', seq: 1, time: clock, data: { callId: 'c1', name: 'view', arguments: { path: 'web/app.js' } },
  });
  // Lifecycle tool (report_intent) and its nameless tool/result must not increment step count or emit orphan tool_finish
  observer.observeSessionEvent(child1Session, {
    type: 'tool/call', seq: 2, time: clock + 50, data: { callId: 'c-intent', name: 'report_intent', arguments: { intent: 'checking' } },
  });
  observer.observeSessionEvent(child1Session, {
    type: 'tool/result', seq: 2, time: clock + 60, data: { message: { toolCallId: 'c-intent', content: [{ type: 'text', text: 'ok' }] } },
  });
  clock += 100;
  observer.observeSessionEvent(child1Session, {
    type: 'tool/call', seq: 3, time: clock, data: { callId: 'c2', name: 'grep', arguments: { pattern: 'bridge' } },
  });
  // Parallel teammate child 2 calls a tool immediately — independent throttle ensures it is NOT starved by child 1!
  observer.observeSessionEvent(child2Session, {
    type: 'tool/call', seq: 1, time: clock, data: { callId: 'k1', name: 'bash', arguments: { description: 'Check git diff' } },
  });
  // Tool result (failure) on child 1
  observer.observeSessionEvent(child1Session, {
    type: 'tool/result', seq: 4, time: clock + 20, data: { message: { toolCallId: 'c2', isError: true, content: [{ type: 'text', text: 'ENOENT' }] } },
  });

  // Advance clock past throttle window and run child 1 step 3
  clock += 2000;
  observer.observeSessionEvent(child1Session, {
    type: 'tool/call', seq: 5, time: clock, data: { callId: 'c3', name: 'bash', arguments: { command: 'git log -n 3' } },
  });

  // Complete child 1, fail child 2
  ctx.emit('subagent/end', { runId: 'run-1', provider: 'spawn', parentSessionId: rootId, id: child1Id, local: true, stopReason: 'completed' });
  ctx.emit('subagent/end', { runId: 'run-2', provider: 'spawn', parentSessionId: rootId, id: child2Id, local: true, stopReason: 'error' });

  // Every onTool call must omit lifecycle (never inflating root ToolTrace) and parse cleanly in web UI
  assert.ok(toolCalls.every((item) => item.lifecycle === undefined));
  assert.deepEqual(toolCalls.map((item) => item.label), [
    '子代理启动：explorer · 检查 PR 621 冲突',
    '子代理启动：critic · 独立审校 PR 433',
    '子代理 explorer · 检查 PR 621 冲突（第 1 步）：正在调用 view：web/app.js',
    '子代理 critic · 独立审校 PR 433（第 1 步）：正在调用 bash：Check git diff',
    '子代理 explorer · 检查 PR 621 冲突（第 3 步）：正在调用 bash：git log -n 3',
    '子代理完成：explorer · 检查 PR 621 冲突（共 3 步）',
    '子代理失败：critic · 独立审校 PR 433（共 1 步）',
  ]);
  for (const { label } of toolCalls) {
    assert.ok(parseWebSubagentNote(label), `label must match web parseSubagentNote: ${label}`);
  }

  // Unthrottled onSubagentEvent records all 3 steps of child 1 + 1 step of child 2 + failed tool_finish
  const stepEvents = subEvents.filter((e) => e.type === 'step');
  assert.equal(stepEvents.length, 4);
  assert.deepEqual(stepEvents.filter((e) => e.subId === child1Id).map((e) => e.steps), [1, 2, 3]);
  const finishEvent = subEvents.find((e) => e.type === 'tool_finish' && e.callId === 'c2');
  assert.equal(finishEvent?.toolName, 'grep');
  assert.equal(finishEvent?.success, false);
  assert.equal(subEvents.some((e) => e.type === 'tool_finish' && e.callId === 'c-intent'), false);

  // Display lifecycles remain strictly non-authoritative
  assert.equal(lifecycles.length, 4);
  assert.ok(lifecycles.every((l) => l.kind === 'subagent' && l.source.authoritative === false && l.source.deliveryBound === false));

  observer.dispose();
  assert.equal(ctx.listenerCount('subagent/start'), 0);
  assert.equal(ctx.listenerCount('subagent/end'), 0);
});

test('createDshSubagentObserver handles nested grandchildren, isolates other sessions/forks/seeded history, and gates reasoning vs text', () => {
  const ctx = createMockCordisCtx();
  let clock = 20_000;
  let active = true;
  const toolCalls = [];
  const subEvents = [];

  const rootId = 'hub-root-A';
  const childId = 'sub-child-A';
  const grandchildId = 'sub-grandchild-A';
  const otherRootId = 'hub-root-B';
  const otherChildId = 'sub-child-B';
  const userForkId = 'user-fork-A';

  const childSession = { id: childId, header: { id: childId, origin: 'subagent', parentSession: rootId } };
  const grandchildSession = {
    id: grandchildId,
    inheritedEventCount: 5,
    header: { id: grandchildId, origin: 'subagent', parentSession: childId },
  };
  const otherChildSession = { id: otherChildId, header: { id: otherChildId, origin: 'subagent', parentSession: otherRootId } };
  const userForkSession = { id: userForkId, header: { id: userForkId, origin: 'user', parentSession: rootId } };

  ctx.sessions._set(childId, childSession);
  ctx.sessions._set(grandchildId, grandchildSession);
  ctx.sessions._set(otherChildId, otherChildSession);
  ctx.sessions._set(userForkId, userForkSession);

  const catalogCache = createDshSubagentCatalogCache();
  catalogCache.record(childId, { parentSessionId: rootId, name: 'planner' });
  catalogCache.record(grandchildId, { parentSessionId: childId, name: 'planner/worker', label: '核对差异' });

  const observer = createDshSubagentObserver({
    ctx,
    rootSessionId: rootId,
    catalogCache,
    isTurnActive: () => active,
    onTool: (label) => toolCalls.push(label),
    onSubagentEvent: (ev) => subEvents.push(ev),
    now: () => clock,
    throttleMs: 1500,
    thinkingThrottleMs: 6000,
  });

  // Unrelated session's subagent must be strictly ignored
  ctx.emit('subagent/start', { runId: 'other-1', parentSessionId: otherRootId, id: otherChildId, local: true });
  observer.observeSessionEvent(otherChildSession, {
    type: 'tool/call', seq: 1, time: clock, data: { callId: 'o1', name: 'bash', arguments: { command: 'whoami' } },
  });

  // Ordinary non-subagent user fork sharing parentSession must be strictly ignored
  observer.observeSessionEvent(userForkSession, {
    type: 'tool/call', seq: 1, time: clock, data: { callId: 'f1', name: 'view', arguments: { path: 'secret.txt' } },
  });

  // Seeded historical fork event (seq < inheritedEventCount) must be ignored
  observer.observeSessionEvent(grandchildSession, {
    type: 'tool/call', seq: 3, time: clock, data: { callId: 'seed-1', name: 'view', arguments: { path: 'old.txt' } },
  });

  // Child text-delta is ignored; reasoning-delta emits thinking progress
  observer.observeAssistantStream({ id: childId, session: childSession }, { type: 'chunk', chunk: { type: 'text-delta', text: 'child secret prose' } });
  observer.observeAssistantStream({ id: childId, session: childSession }, { type: 'chunk', chunk: { type: 'reasoning-delta', text: 'thinking...' } });
  // Second reasoning-delta within 6s is throttled
  clock += 2000;
  observer.observeAssistantStream({ id: childId, session: childSession }, { type: 'chunk', chunk: { type: 'reasoning-delta', text: 'still thinking...' } });

  // Live grandchild tool call (seq >= inheritedEventCount) without prior subagent/start (warm continuable fallback)
  observer.observeSessionEvent(grandchildSession, {
    type: 'tool/call', seq: 5, time: clock, data: { callId: 'g1', name: 'view', arguments: { path: 'api/src/index.js' } },
  });

  // When turn is inactive (not yet admitted or ended), subagent events must be suppressed
  active = false;
  observer.observeSessionEvent(grandchildSession, {
    type: 'tool/call', seq: 6, time: clock + 5000, data: { callId: 'g2', name: 'bash', arguments: { command: 'echo late' } },
  });

  assert.deepEqual(toolCalls, [
    '子代理 planner：正在深度思考…',
    '子代理 planner/worker · 核对差异（第 1 步）：正在调用 view：api/src/index.js',
  ]);
  assert.equal(subEvents.length, 1);
  assert.equal(subEvents[0].subId, grandchildId);
  assert.equal(subEvents[0].steps, 1);

  observer.dispose();
});

test('createDshSubagentObserver resolves cold-resumed grandchild via subagents.rootOf and reads DSH "subagent" / "subagentCatalog" projections', () => {
  const ctx = createMockCordisCtx();
  let clock = 30_000;
  const toolCalls = [];
  const subEvents = [];
  const queriedProjectionKeys = [];

  const rootId = 'hub-root-cold';
  const unloadedParentId = 'sub-unloaded-parent';
  const grandchildId = 'sub-cold-grandchild';
  const directChildId = 'sub-catalog-child';
  const otherRootId = 'hub-other-root';
  const otherGrandchildId = 'sub-other-grandchild';
  const userForkId = 'user-fork-cold';

  const rootSession = { id: rootId, header: { id: rootId, origin: 'user' } };
  const grandchildSession = {
    id: grandchildId,
    header: { id: grandchildId, origin: 'subagent', parentSession: unloadedParentId },
  };
  const directChildSession = {
    id: directChildId,
    header: { id: directChildId, origin: 'subagent', parentSession: rootId },
  };
  const otherGrandchildSession = {
    id: otherGrandchildId,
    header: { id: otherGrandchildId, origin: 'subagent', parentSession: 'sub-other-parent' },
  };
  const userForkSession = {
    id: userForkId,
    header: { id: userForkId, origin: 'user', parentSession: rootId },
  };

  // Note: unloadedParentId is intentionally absent from ctx.sessions, ctx.agents, and catalogCache
  ctx.sessions._set(rootId, rootSession);
  ctx.sessions._set(grandchildId, grandchildSession);
  ctx.sessions._set(directChildId, directChildSession);
  ctx.sessions._set(otherGrandchildId, otherGrandchildSession);
  ctx.sessions._set(userForkId, userForkSession);

  const rootAgent = { id: rootId, session: rootSession };
  const otherRootAgent = { id: otherRootId, session: { id: otherRootId, header: { id: otherRootId, origin: 'user' } } };
  const grandchildAgent = { id: grandchildId, session: grandchildSession };
  const directChildAgent = { id: directChildId, session: directChildSession };
  const otherGrandchildAgent = { id: otherGrandchildId, session: otherGrandchildSession };
  const userForkAgent = { id: userForkId, session: userForkSession };

  ctx.agents._set(rootId, rootAgent);
  ctx.agents._set(grandchildId, grandchildAgent);
  ctx.agents._set(directChildId, directChildAgent);
  ctx.agents._set(otherGrandchildId, otherGrandchildAgent);
  ctx.agents._set(userForkId, userForkAgent);

  ctx.subagents.rootOf = (agent) => {
    if (agent === grandchildAgent || agent === directChildAgent) return rootAgent;
    if (agent === otherGrandchildAgent) return otherRootAgent;
    if (agent === userForkAgent) return userForkAgent;
    return undefined;
  };
  ctx.subagents._setName(grandchildId, 'planner/worker');

  // Strict DSH v0.4.0-alpha.1 projection registry contract: only keys 'subagent' and 'subagentCatalog' exist
  ctx.sessionProjections = {
    getProjections(session, keys) {
      queriedProjectionKeys.push({ sessionId: session.id, keys: [...keys] });
      const values = {};
      if (session.id === grandchildId && keys.includes('subagent')) {
        values.subagent = { mode: 'continuable', label: '冷恢复校验差异' };
      }
      if (session.id === rootId && keys.includes('subagentCatalog')) {
        values.subagentCatalog = [{ id: directChildId, name: 'auditor', label: '目录回退标签', mode: 'continuable' }];
      }
      return { values };
    },
  };

  const observer = createDshSubagentObserver({
    ctx,
    rootSessionId: rootId,
    onTool: (label) => toolCalls.push(label),
    onSubagentEvent: (ev) => subEvents.push(ev),
    now: () => clock,
    throttleMs: 1500,
    thinkingThrottleMs: 6000,
  });

  // Cold-resumed grandchild lifecycle with unloaded intermediate parent: admitted via subagents.rootOf
  ctx.emit('subagent/start', { runId: 'run-cold-1', provider: 'spawn', parentSessionId: unloadedParentId, id: grandchildId, local: true });
  observer.observeAssistantStream(grandchildAgent, { type: 'chunk', chunk: { type: 'reasoning-delta', text: 'deep think' } });
  observer.observeSessionEvent(grandchildSession, {
    type: 'tool/call', seq: 10, time: clock, data: { callId: 'gc-1', name: 'view', arguments: { path: 'api/src/functions/sessions.js' } },
  });
  observer.observeSessionEvent(grandchildSession, {
    type: 'tool/result', seq: 11, time: clock + 50, data: { message: { toolCallId: 'gc-1', content: [{ type: 'text', text: 'ok' }] } },
  });
  ctx.emit('subagent/end', { runId: 'run-cold-1', provider: 'spawn', parentSessionId: unloadedParentId, id: grandchildId, local: true, stopReason: 'completed' });

  // Direct child with empty catalogCache resolves both name & label from parent 'subagentCatalog' projection
  observer.observeSessionEvent(directChildSession, {
    type: 'tool/call', seq: 1, time: clock + 100, data: { callId: 'dc-1', name: 'grep', arguments: { pattern: 'subagentCatalog' } },
  });

  // Unrelated tree grandchild and ordinary user fork remain strictly isolated even with rootOf present
  ctx.emit('subagent/start', { runId: 'run-other-1', provider: 'spawn', parentSessionId: 'sub-other-parent', id: otherGrandchildId, local: true });
  observer.observeSessionEvent(otherGrandchildSession, {
    type: 'tool/call', seq: 1, time: clock + 200, data: { callId: 'og-1', name: 'bash', arguments: { command: 'whoami' } },
  });
  observer.observeSessionEvent(userForkSession, {
    type: 'tool/call', seq: 1, time: clock + 200, data: { callId: 'uf-1', name: 'view', arguments: { path: 'private.txt' } },
  });

  assert.deepEqual(toolCalls, [
    '子代理启动：planner/worker · 冷恢复校验差异',
    '子代理 planner/worker · 冷恢复校验差异：正在深度思考…',
    '子代理 planner/worker · 冷恢复校验差异（第 1 步）：正在调用 view：api/src/functions/sessions.js',
    '子代理完成：planner/worker · 冷恢复校验差异（共 1 步）',
    '子代理 auditor · 目录回退标签（第 1 步）：正在调用 grep：subagentCatalog',
  ]);
  assert.ok(queriedProjectionKeys.some((q) => q.sessionId === grandchildId && q.keys.includes('subagent')));
  assert.ok(queriedProjectionKeys.some((q) => q.sessionId === rootId && q.keys.includes('subagentCatalog')));
  assert.equal(queriedProjectionKeys.some((q) => q.keys.includes('subagentIdentity')), false);
  assert.equal(subEvents.some((e) => e.subId === otherGrandchildId || e.subId === userForkId), false);

  observer.dispose();
});

test('WebAgentHubBridge + createCordisRunner end-to-end: DSH subagent progress populates turn.tool, stepStats, and subagentToolBreakdown without leaking child text', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-subagent-e2e-'));
  try {
    const ctx = createMockCordisCtx();
    const published = [];
    const persisted = [];

    let rootSessionId = '';
    const createFakeAgent = (sid) => {
      rootSessionId = sid;
      const rootSession = { id: sid, header: { id: sid, origin: 'user' } };
      ctx.sessions._set(sid, rootSession);
      let resolveIdle;
      const idlePromise = new Promise((r) => { resolveIdle = r; });
      const agent = {
        id: sid,
        session: rootSession,
        model: { current: () => ({ provider: 'github-copilot', model: 'gemini-4-neon' }) },
        inbox: { remove: () => false },
        cancel: () => {},
        whenIdle: () => idlePromise,
        followup(msg) {
          queueMicrotask(() => {
            const childId = 'sub-team-reviewer';
            const childSession = { id: childId, header: { id: childId, origin: 'subagent', parentSession: sid, agentPreset: 'critic' } };
            ctx.sessions._set(childId, childSession);
            ctx.agents._set(childId, { id: childId, session: childSession });
            ctx.subagents._setName(childId, 'critic-1');

            // Parent turn starts & admits message
            ctx.emit('session/event', rootSession, { type: 'turn/start', seq: 1, data: { turn: 1 } });
            ctx.emit('session/event', rootSession, { type: 'user/message', seq: 2, data: { id: msg.id, turn: 1 } });
            // Parent calls subagent + wait_agent
            ctx.emit('session/event', rootSession, { type: 'tool/call', seq: 3, time: Date.now(), data: { turn: 1, callId: 'root-1', name: 'subagent', arguments: { name: 'critic-1', description: '审校 PR 冲突' } } });
            ctx.emit('session/event', childSession, { type: 'subagent/descriptor', seq: 0, data: { version: 3, mode: 'continuable', provider: 'spawn', label: '审校 PR 冲突' } });
            ctx.emit('subagent/start', { runId: 'r-e2e-1', provider: 'spawn', parentSessionId: sid, id: childId, local: true });
            ctx.emit('session/event', rootSession, { type: 'subagent/catalog', seq: 4, data: { version: 3, childId, name: 'critic-1', label: '审校 PR 冲突', mode: 'continuable' } });
            ctx.emit('session/event', rootSession, { type: 'tool/result', seq: 5, time: Date.now(), data: { turn: 1, message: { toolCallId: 'root-1', content: [{ type: 'text', text: 'started subagent critic-1' }] } } });
            ctx.emit('session/event', rootSession, { type: 'tool/call', seq: 6, time: Date.now(), data: { turn: 1, callId: 'root-2', name: 'wait_agent', arguments: {} } });

            // Child executes tools and streams prose (child prose must NEVER leak into parent!)
            ctx.emit('agent/assistant-stream', { agent: { id: childId, session: childSession }, frame: { type: 'chunk', chunk: { type: 'text-delta', text: 'INTERNAL_CHILD_PROSE_MUST_NOT_LEAK' } } });
            ctx.emit('session/event', childSession, { type: 'tool/call', seq: 1, time: Date.now(), data: { callId: 'sc-intent', name: 'report_intent', arguments: { intent: 'review' } } });
            ctx.emit('session/event', childSession, { type: 'tool/result', seq: 2, time: Date.now(), data: { message: { toolCallId: 'sc-intent', content: [{ type: 'text', text: 'ok' }] } } });
            ctx.emit('session/event', childSession, { type: 'tool/call', seq: 3, time: Date.now(), data: { callId: 'sc-1', name: 'view', arguments: { path: 'adapters/shared/bridge.mjs' } } });
            ctx.emit('session/event', childSession, { type: 'tool/result', seq: 4, time: Date.now(), data: { message: { toolCallId: 'sc-1', content: [{ type: 'text', text: 'ok' }] } } });
            ctx.emit('session/event', childSession, { type: 'tool/call', seq: 5, time: Date.now(), data: { callId: 'sc-2', name: 'grep', arguments: { pattern: 'interactiveWrap' } } });
            ctx.emit('session/event', childSession, { type: 'tool/result', seq: 6, time: Date.now(), data: { message: { toolCallId: 'sc-2', isError: true, content: [{ type: 'text', text: 'failed' }] } } });
            ctx.emit('subagent/end', { runId: 'r-e2e-1', provider: 'spawn', parentSessionId: sid, id: childId, local: true, stopReason: 'completed' });

            // Parent wait_agent finishes and parent writes final reply
            ctx.emit('session/event', rootSession, { type: 'tool/result', seq: 7, time: Date.now(), data: { turn: 1, message: { toolCallId: 'root-2', content: [{ type: 'text', text: 'done' }] } } });
            ctx.emit('agent/assistant-stream', { agent, frame: { type: 'start', turn: 1, attemptId: 'att-1' } });
            ctx.emit('agent/assistant-stream', { agent, frame: { type: 'chunk', attemptId: 'att-1', chunk: { type: 'text-delta', text: '汇总完毕，无冲突。' } } });
            ctx.emit('agent/assistant-stream', { agent, frame: { type: 'end', attemptId: 'att-1' } });
            ctx.emit('session/event', rootSession, { type: 'turn/end', seq: 8, data: { turn: 1, reason: { kind: 'completed' } } });
            resolveIdle();
          });
        },
      };
      ctx.agents._set(sid, agent);
      return { agent, dispose: async () => {} };
    };

    ctx.agents.create = async ({ sessionId }) => createFakeAgent(sessionId);
    ctx.agents.resume = async ({ resumeSessionId }) => createFakeAgent(resumeSessionId);

    const runner = createCordisRunner(ctx);
    const bridge = new WebAgentHubBridge({
      hubUrl: 'https://hub.example.test',
      hostId: 'host-dsh-sub',
      hostToken: 'secret-token',
      adapterType: 'dsh',
      workspacesBaseRoot: tmpDir,
      runner,
      fetchImpl: async (url, init) => {
        if (String(url).includes('/messages')) persisted.push(JSON.parse(init.body));
        return { ok: true, status: 201, text: async () => JSON.stringify({ message: { messageId: 'm-dsh-sub-1' } }) };
      },
    });
    bridge.publishToSession = (sessionId, type, turnId, payload) => {
      published.push({ sessionId, type, turnId, payload });
    };

    await bridge._runTurn({
      sessionId: 's-dsh-sub',
      turnId: 't-dsh-sub',
      payload: { prompt: '检查冲突', reportFailureToHub: true, executionMode: 'autopilot' },
    });

    assert.ok(rootSessionId);
    assert.equal(persisted.length, 1);
    assert.equal(persisted[0].content, '汇总完毕，无冲突。');
    assert.equal(persisted[0].content.includes('INTERNAL_CHILD_PROSE_MUST_NOT_LEAK'), false);

    // Root ToolTrace count stays at 2 (subagent + wait_agent), not inflated by subagent tool calls
    const toolEvents = published.filter((p) => p.type === 'turn.tool').map((p) => p.payload);
    assert.ok(toolEvents.some((p) => p.label === '子代理启动：critic-1 · 审校 PR 冲突'));
    assert.ok(toolEvents.some((p) => p.label === '子代理 critic-1 · 审校 PR 冲突（第 1 步）：正在调用 view：adapters/shared/bridge.mjs'));
    assert.ok(toolEvents.some((p) => p.label === '子代理完成：critic-1 · 审校 PR 冲突（共 2 步）'));

    const tel = persisted[0].turnTelemetry;
    assert.equal(tel?.stepStats?.rootToolCalls, 2);
    assert.equal(tel?.stepStats?.subagentCount, 1);
    assert.equal(tel?.stepStats?.totalSubagentSteps, 2);
    assert.equal(tel?.stepStats?.maxCriticSubagentSteps, 2);
    assert.equal(tel?.stepStats?.criticRounds, 1);
    assert.ok(Array.isArray(tel?.subagentToolBreakdown));
    assert.equal(tel?.subagentToolBreakdownTruncated, undefined);
    assert.equal(tel.subagentToolBreakdown.find((t) => t.tool === 'view')?.calls, 1);
    assert.equal(tel.subagentToolBreakdown.find((t) => t.tool === 'grep')?.calls, 1);
    assert.equal(ctx.listenerCount('subagent/start'), 0);
    assert.equal(ctx.listenerCount('subagent/end'), 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

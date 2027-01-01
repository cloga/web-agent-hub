import assert from 'node:assert/strict';

export function readonlyParityFixture() {
  const gate = Promise.withResolvers();
  const started = [];
  const hubTools = ['list_devices', 'smart_home_list', 'device_set_volume'].map((name) => ({
    name,
    async execute({ n }) {
      started.push(n);
      if (n <= 4) await gate.promise;
      if (n === 2) throw new Error('test failure');
      return { n };
    },
  }));
  const ctx = {
    sessionId: 'parity', turnId: 'turn', prompt: 'test', executionMode: 'hitl', hubTools,
    signal: new AbortController().signal, member: { role: 'owner' }, onDelta() {}, onTool() {},
  };
  const exercise = async (invoke) => {
    const calls = [1, 1, 2, 3, 4, 5, 6, 1].map((n, i) => invoke(
      n === 6 ? 'device_set_volume' : n === 2 ? 'smart_home_list' : 'list_devices',
      i === 1 ? { k: true, n } : { n, k: true },
    ));
    await new Promise(setImmediate);
    assert.deepEqual(started, [1, 2, 3, 4]);
    gate.resolve();
    const results = (await Promise.all(calls)).map((text) => JSON.parse(text));
    assert.deepEqual(results.map((r) => r.n ?? r.code), [1, 1, 'TOOL_EXECUTION_ERROR', 3, 4, 5, 6, 1]);
    assert.deepEqual(started, [1, 2, 3, 4, 5, 6, 1]);
  };
  return { ctx, exercise };
}

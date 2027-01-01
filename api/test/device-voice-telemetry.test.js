'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { sanitizeCommandPayload } = require('../src/lib/deviceRegistry');
const { sanitizeCommandResultsInput } = require('../src/lib/deviceCommandResults');
const { sanitizeDeviceTelemetry, sanitizeHeartbeatDiagnostics } = require('../src/lib/deviceRelayProjection');
const { sanitizeE2eRecentRecord, mergeE2eHistory, resolveEffectiveE2eTelemetry, mergeEffectiveTelemetry,
  applyDeviceE2eProjection } = require('../src/lib/deviceE2eTelemetry');

const ts = '2026-12-31T00:00:00.000Z';
const row = { tool: 'list_devices', calls: 2, failures: 1, totalMs: 80, maxMs: 50 };
const timing = { toolCalls: 2, toolWaitMs: 80, slowestTool: row.tool, slowestToolMs: 50, toolBreakdown: [row] };
const record = { ts, ok: true, ...timing, toolBreakdown: [{ ...row, args: 'PRIVATE' }] };
const summary = { total: 1, ok: 1, toolTurnCount: 1, toolTurnRatio: 1, avgToolCalls: 2,
  failureRate: 0, toolFailureRate: 0.5, recent: [record], lastTurn: record,
  series: { toolWaitMs: { count: 1, p50: 80, p90: 80, avg: 80 } },
  byTool: [{ ...row, avgMs: 40, output: 'PRIVATE' }] };

test('diagnostic RPC forwards only valid section names, limits and the relay selector', () => {
  const check = (payload) => sanitizeCommandPayload('get_diagnostics', payload);
  const limits = { relayId: 'relay-1', logLimit: 60, asrLimit: 30 };
  const sections = ['summary', 'asr', 'e2e', 'logs', 'doa', 'hardware', 'voiceprints', 'audio'];
  assert.deepEqual(check({ ...limits, sections: [...sections, 'asr'], extra: true }), { ok: true, payload: { ...limits, sections } });
  assert.deepEqual(check(limits).payload, limits);
  assert.deepEqual(check({}).payload, {});
  assert.deepEqual(check({ sections: ['all'] }).payload.sections, ['all']);
  for (const sections of [[], null, true, 'logs', ['logs', 'unknown'], ['__proto__'], ['all', false]]) {
    assert.equal(check({ sections }).ok, false);
  }
  for (const payload of [{ logLimit: true }, { asrLimit: ' ' }, { relayId: '../invalid' }]) assert.equal(check(payload).ok, false);
});

function rpc(diagnostics) {
  return sanitizeCommandResultsInput([{ commandId: 'diag', action: 'get_diagnostics', diagnostics }])[0].diagnostics;
}

test('diagnostic logs retain operational speech and reply status, long durations and identifiers', () => {
  const messages = [
    'speechProvider=local ready', 'reply sent elapsedMs=1234567', 'Turn reply timed out after 12345678ms',
    'task-12345678 complete requestId=1234567890', 'speech config loaded at 1700000000000', 'microphone 1 ready',
  ];
  const out = rpc({ recentLogs: messages.map((message) => ({ message })) });
  assert.deepEqual(out.recentLogs.map((entry) => entry.message), messages);
});

test('diagnostic logs block speech bodies, sensitive keys, credentials and contact data even in status lines', () => {
  const messages = [
    ...['transcript', 'prompt', 'utterance', 'speech', 'speechText', 'speakerName', 'lastSttText', 'reply',
      'reply_body', 'toolArgs', 'secret', 'token', 'password', 'authorization', 'cookie', 'api_key']
      .map((key) => JSON.stringify({ [key]: 'PRIVATE' })),
    'reply sent speech: PRIVATE', 'reply = PRIVATE', 'reply PRIVATE', 'speech PRIVATE', 'speechProvider ready Bearer PRIVATE',
    'ghp_PRIVATE', 'sk-PRIVATE', 'https://example.test/path', 'peer=192.0.2.1', 'peer=[2001:db8::1]',
    'mobile 13800000000', 'call +1 (202) 555-0100', 'phone: 555-0100', 'user@example.test',
  ];
  const out = rpc({ recentLogs: messages.map((message) => ({ message })) });
  assert.deepEqual(out.recentLogs.map((entry) => entry.message), messages.map(() => '[redacted]'));
});

test('diagnostic hardware preserves bounded firmware prereleases but rejects free text and oversized suffixes', () => {
  const version = (firmwareVersion) => rpc({ hardwareHealth: { updatedAt: ts, firmwareVersion } }).hardwareHealth.firmwareVersion;
  for (const value of ['1.2.3', 'v1.2.3-rc.1', '2.0-beta.2', `v1-${'a'.repeat(24)}`]) assert.equal(version(value), value);
  for (const value of ['v1.0-rc.1 extra', '1.0-rc/token', `v1-${'a'.repeat(25)}`, `v2026.12.31.1234-${'a'.repeat(25)}`]) {
    assert.equal(version(value), '');
  }
});

test('diagnostic RPC keeps structured sections, not speech, paths, credentials or arbitrary maps', () => {
  const unsafe = JSON.parse('{"__proto__":{"polluted":true},"constructor":"PRIVATE","token":"PRIVATE","text":"PRIVATE"}');
  const input = {
    volume: 0, turnTrace: { total: 2, byDecision: { replied: 1, ...unsafe }, logFile: 'PRIVATE' },
    ambientGate: { passed: 1, ...unsafe }, cloudConnectivity: { online: false, lastError: 'PRIVATE' },
    asrCircuit: { enabled: true, providers: { azure: { tripped: false, ...unsafe } } },
    doaTelemetry: { summary: { totalSamples: 1 }, recent: [{ doa: { yaw: 30 }, ...unsafe }] },
    visionWatch: { phase: 'idle', remainingSec: 0, report: 'PRIVATE' },
    voiceprints: { profileCount: 1, profiles: [{ name: 'PRIVATE', embedding: [1] }] },
    recentFiltered: [{ at: ts, score: 0.5, transcriptPreview: 'PRIVATE', speakerName: 'PRIVATE' }],
    audioDiag: { enabled: true, dir: 'PRIVATE' }, audioFrontend: { highpassHz: 80, ...unsafe },
    lastDiagnostics: { lastVadMethod: 'silero', lastSttText: 'PRIVATE' }, telemetry: { turns: 2, lastTurn: record },
    asrTelemetry: { summary: { total: 1, byProvider: { local: { ttftMs: { p50: 42 } } } }, recent: [{ ok: true, transcript: 'PRIVATE' }] },
    e2eTelemetry: { summary, recent: [record] }, hardwareHealth: { batteryLevel: 50, wifiSsid: 'PRIVATE' },
    recentLogs: [{ level: 'warn', message: 'Authorization: Bearer PRIVATE' }, { level: 'info', message: 'turn ok' }],
  };
  const out = rpc(input);
  assert.deepEqual(Object.keys(out).sort(), Object.keys(input).sort());
  assert.equal(out.volume, 0);
  assert.equal(out.turnTrace.byDecision.replied, 1);
  assert.equal(out.asrCircuit.providers.azure.tripped, false);
  assert.equal(out.doaTelemetry.summary.totalSamples, 1);
  assert.equal(out.doaTelemetry.recent[0].doa.yaw, 30);
  assert.equal(out.asrTelemetry.summary.byProvider.local.ttftMs.p50, 42);
  assert.equal(out.voiceprints.profileCount, 1);
  assert.equal(out.recentFiltered[0].score, 0.5);
  assert.equal(out.recentLogs.at(-1).message, 'turn ok');
  assert.deepEqual(out.e2eTelemetry.recent[0].toolBreakdown, [row]);
  assert.doesNotMatch(JSON.stringify(out), /PRIVATE|__proto__|constructor|polluted|embedding/);
  assert.deepEqual(Object.keys(rpc({ audioDiag: { enabled: false } })), ['audioDiag']);
});

test('diagnostic result enforces a final byte cap even for dense tool breakdowns', () => {
  const toolBreakdown = Array.from({ length: 16 }, (_, i) => ({ ...row, tool: `tool_${i}` }));
  const recent = Array.from({ length: 30 }, () => ({ ...record, toolBreakdown }));
  const out = rpc({ volume: 12, e2eTelemetry: { summary: { ...summary, recent }, recent },
    recentLogs: Array(60).fill({ level: 'warn', message: 'turn ok '.repeat(45) }) });
  assert.equal(out.truncated, true);
  assert.equal(out.volume, 12);
  assert.equal(out.e2eTelemetry.summary.toolTurnCount, 1);
  assert.ok(Buffer.byteLength(JSON.stringify(out)) <= 24 * 1024);
});

test('voice tool metadata survives heartbeat, matching lastTurn, replay and cross-relay history fallback', () => {
  const diag = sanitizeHeartbeatDiagnostics({ diagnostics: { e2eTelemetry: summary } });
  const live = diag.e2eTelemetry;
  const tel = sanitizeDeviceTelemetry({ lastTurn: { ...record, updatedAt: ts } });
  const assertTiming = (item) => {
    for (const [key, value] of Object.entries(timing)) assert.deepEqual(item[key], value, key);
  };
  assertTiming(tel.lastTurn);
  assertTiming(live.recent[0]);
  assertTiming(live.lastTurn);
  assert.deepEqual(live.series.toolWaitMs, summary.series.toolWaitMs);
  for (const key of ['toolTurnCount', 'toolTurnRatio', 'avgToolCalls', 'failureRate', 'toolFailureRate']) assert.equal(live[key], summary[key]);
  assert.deepEqual(live.byTool, [{ ...row, avgMs: 40 }]);
  const projected = applyDeviceE2eProjection(diag, sanitizeDeviceTelemetry({ lastTurn: { updatedAt: ts } }), []);
  assertTiming(projected.telemetry.lastTurn);
  const history = mergeE2eHistory(projected.storedHistory, [{ ts, ok: true }, {
    ts: '2026-12-31T00:00:01Z', ok: false, toolCalls: 1, toolWaitMs: 0,
    toolBreakdown: [{ ...row, calls: 1, failures: 0, totalMs: 0, maxMs: 0 }],
  }]);
  assert.equal(history.length, 2);
  assertTiming(history[0]);
  const replay = resolveEffectiveE2eTelemetry({ total: 1, recent: [{ ts, ok: true }] }, history.slice(0, 1));
  assertTiming(replay.recent[0]);
  assert.deepEqual(replay.byTool, live.byTool);
  assertTiming(mergeEffectiveTelemetry(null, resolveEffectiveE2eTelemetry(null, history.slice(0, 1))).lastTurn);
  const fallback = resolveEffectiveE2eTelemetry(live, history, { hasExternalRecords: true });
  assert.deepEqual(fallback.byTool, [{ ...row, calls: 3, avgMs: 27 }]);
  assert.equal(fallback.toolFailureRate, 1 / 3);
  assert.equal(fallback.failureRate, 0.5);
  assert.equal(fallback.toolTurnRatio, 1);
  assert.equal(fallback.avgToolCalls, 1.5);
  assert.deepEqual(fallback.series.toolWaitMs, { count: 2, p50: 0, p90: 80, avg: 40 });
  assert.doesNotMatch(JSON.stringify({ tel, live, projected, fallback }), /PRIVATE/);
});

test('voice telemetry rejects non-numeric samples and unsafe identifiers, preserves zero and bounds rows', () => {
  const rows = Array.from({ length: 30 }, (_, i) => ({ ...row, tool: `read_${i}`, failures: 99 }));
  const parsed = sanitizeE2eRecentRecord({ ...record, slowestTool: 'ghp_PRIVATE', slowestToolMs: false, toolWaitMs: 0,
    toolBreakdown: ['constructor', 'ghp_PRIVATE', 'not a name'].map((tool) => ({ ...row, tool })).concat(rows) });
  assert.equal(parsed.toolWaitMs, 0);
  assert.ok(parsed.slowestToolMs == null);
  assert.ok(!parsed.slowestTool);
  assert.ok(parsed.toolBreakdown.length > 0 && parsed.toolBreakdown.length <= 16);
  assert.ok(parsed.toolBreakdown.every((item) => item.tool.startsWith('read_') && item.failures === 2));
  for (const value of [null, true, '', '  ', [], {}, -1, Infinity]) {
    assert.ok(sanitizeE2eRecentRecord({ toolWaitMs: value }).toolWaitMs == null);
  }
});

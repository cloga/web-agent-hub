import assert from 'node:assert/strict';
import test from 'node:test';
import { WebAgentHubBridge } from '../../shared/bridge.mjs';
import { buildOrdinaryDirectChatTools } from '../../shared/bridge/chief-handoff.mjs';
import { buildDeviceCommand } from '../../shared/bridge/device-command.mjs';
import { buildGetHostTelemetryTool } from '../../shared/bridge/host-telemetry.mjs';
import { observeTurnInput } from '../../shared/contextFootprint.mjs';
import { isPermissionAllowedUnderLocalEditPolicy, resolveTurnExecutionMode } from '../../shared/policy.mjs';
import { buildTurnTelemetryPayload } from '../../shared/bridge/telemetry.mjs';
import { buildToolOutputSlice, createTurnToolContext } from '../../shared/bridge/tool-output-slice.mjs';
import { createReadonlyToolExecutor } from '../../shared/readonlyToolExecutor.mjs';
import { guardCopilotToolResult, guardDshToolResult, resolveToolGuardConfig } from '../../shared/toolGuards.mjs';
import { buildVoiceTurnPrompt } from '../../stackchan-gateway/src/spokenFilter.mjs';
import { buildTurnRecordFromMessage, sanitizeTurnTelemetryRecord } from '../../../api/src/lib/turnTelemetryLedger.js';
import { deviceSection } from '../../../api/src/lib/quickSummaryLive.js';
import { routingStats, sessionStats } from '../../../api/src/lib/quickSummaryStats.js';
import { classifyChiefHandoffSensitivity } from '../../../api/src/lib/chiefHandoffPolicy.js';
import { isKidBlockedSmartHomeControl } from '../../../api/src/lib/deviceConnectorSanitizer.js';
import { canUsePhoneTools } from '../../../api/src/lib/devicePhoneAccess.js';

const flag = 'WEB_AGENT_HUB_VOICE_SLIM_TOOL_OUTPUT';
const directory = {
  ok: true, httpStatus: 200, mode: 'directory', roomId: 's_fixture',
  references: Array.from({ length: 12 }, (_, i) => ({
    sessionId: `s_${i}`, title: 'Fixture session', kind: 'direct', hostId: `h_${i % 2}`,
    workspaceTitle: 'Fixture workspace', workOrderId: `wo_${i}`, linkedToRoom: false,
    updatedAt: '2027-01-01T00:00:00Z', lastMessagePreview: 'PRIVATE_PREVIEW',
  })),
};

const now = Date.parse('2027-01-01T00:00:00Z');
const at = n => new Date(now - n * 1000).toISOString();
const list = (length, make) => Array.from({ length }, (_, i) => make(i));
const samples = list(16, i => ({
  ts: at(i), ok: i !== 7, toolCalls: i % 4, backgrounded: i === 2, handoffReason: i === 2 ? 'heavy_tools' : '',
  ttfaMs: 440 + i, agentTtftMs: 235 + i, sttMs: 92, ttsFirstMs: 103, toolWaitMs: i * 40,
  pauseDiagnosis: 'gen_wait_tool', errorCode: i === 7 ? 'ASR_TIMEOUT' : '',
}));
const diagnostics = {
  hardwareHealth: { batteryLevel: 73, batteryCharging: false, tempC: 40.5 },
  asrTelemetry: { total: 16, failed: 1, fallbacks: 2 }, e2eTelemetry: { total: 16, recent: samples },
  cloudConnectivity: { online: false, consecutiveFailures: 3 }, turnTrace: { total: 16, byDecision: { replied: 15, error: 1 } },
};
const devices = list(3, i => ({
  deviceId: `d_${i}`, online: true, hardwareReachable: true, lastSeenAt: at(i + 1), diagnostics,
}));
const loadHistory = list(5, i => ({
  cpuPct: 18 + i, memoryPct: 51, diskFreePct: 39, diskFreeGb: 127, eventLoopLagMs: i, orphanWorktreesCount: 0,
  resourcePressure: 'none', sampledAtMs: now - 1000 * i,
}));
const hosts = list(2, i => ({
  hostId: `h_${i}`, adapterType: i ? 'dsh' : 'copilot-cli', online: i === 0, version: '0.2.149',
  lastSeenAt: at(i * 300), bundleSha256: 'a'.repeat(64), loadSummary: loadHistory[0], loadHistory,
  lastRecovery: { recoveredAt: at(3600), offlineDurationMs: 1800000, processRestarted: false, reason: 'network_or_sleep' },
  transportMetrics: { wsReconnectCount: 9 + i, wsOpenedCount: 12 },
  recentAnomalies: list(4, j => ({ id: `a_${i}_${j}`, category: 'client_error', severity: 'warn',
    summary: 'Transport reconnect', occurredAt: at(j + 1), count: 3 + j })),
}));
const turns = list(20, i => ({
  modelObserved: i % 4 ? 'model-a' : 'model-b', reasoningEffort: 'medium', finishReason: i ? 'completed' : 'timed_out',
  toolSummary: { calls: i % 3 }, latencyBreakdown: { ttftMs: 125 + i, totalMs: 820 + i, toolWaitMs: i * 10 },
}));
const sectionContext = { query: {}, now, member: { role: 'family' } };
const summary = (preset, section) => ({
  ok: true, sections: { [preset]: { sectionStatus: 'ok', ...section } },
  cache: { hit: true, ageMs: 0, ttlMs: 10000, generatedAt: at(0) },
});
const cases = [
  ['Device health and battery', 'get_quick_summary', summary('device_health', deviceSection('device_health', devices, sectionContext))],
  ['Voice latency and failure codes', 'device_get_diagnostics', { ok: true, deviceId: 'd_1', diagnostics, completedAt: at(0) }],
  ['Reconnect counts and attribution', 'get_quick_summary', summary('disconnect_trace', {
    ...deviceSection('disconnect_trace', devices, sectionContext), hostCount: 2,
    hosts: hosts.map(({ hostId, online, lastRecovery, loadSummary, transportMetrics }) =>
      ({ hostId, online, lastRecovery, loadSummary, transportMetrics })),
  })],
  ['Host load and recent anomalies', 'get_host_telemetry', { ok: true, httpStatus: 200, hosts }],
  ['Registered devices', 'list_devices', { ok: true, devices: list(9, i => ({
    deviceId: `d_${i}`, kind: 'camera', online: true, capabilities: ['privacy_mode', 'get_diagnostics'],
    telemetry: { streaming: false, privacyMode: true }, hardwareCount: 1, activeSessionId: `s_${i}`,
  })) }],
  ['Session directory', 'read_session_reference', directory],
  ['Session timing and failures', 'get_quick_summary', summary('session_stats', sessionStats(turns))],
  ['Model routing', 'get_quick_summary', summary('model_routing', routingStats(turns, 24))],
  ['Voice end-to-end percentiles', 'get_quick_summary', summary('voice_e2e', deviceSection('voice_e2e', devices, sectionContext))],
  ['Work order and PR checks', 'get_quick_summary', summary('work_orders_prs', {
    workOrders: { total: 1, counts: { active: 0, blocked: 1, pending: 0, closed: 0 }, top: [{ id: 'wo_2', status: 'blocked' }] },
    pullRequests: [{ repo: 'fixture/project', status: 'ok', count: 1, truncated: false,
      items: [{ number: 72, headSha: 'b'.repeat(40), ciStatus: 'failure', ciSummary: '1 failed' }] }],
  })],
];

function harness(adapter, env = {}, isVoiceTurn = true, toolContext = createTurnToolContext('s_fixture', env), signal) {
  const slice = toolContext.spill && buildToolOutputSlice(toolContext);
  const config = () => resolveToolGuardConfig(env, { isVoiceTurn, toolContext });
  // DSH constructs the executor before the guard; the SDK does the reverse.
  let guard = adapter === 'dsh' ? null : config();
  const executor = createReadonlyToolExecutor({ signal, metrics: toolContext.metrics });
  guard ??= config();
  let calls = 0;
  return {
    slice, toolContext, get calls() { return calls; },
    async invoke(name, value, args = {}) {
      calls++;
      const result = await executor.execute({ name, args, run: () => value });
      const text = typeof result === 'string' ? result : JSON.stringify(result);
      if (adapter === 'dsh') {
        const incoming = { content: text };
        guardDshToolResult(incoming, guard);
        return incoming.content;
      }
      return guardCopilotToolResult({ textResultForLlm: text, resultType: 'success' }, guard)
        ?.modifiedResult.textResultForLlm ?? text;
    },
    close: () => toolContext.spill?.close(),
  };
}

function expand(value) {
  if (Array.isArray(value)) return value.map(expand);
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value.columns) && Array.isArray(value.rows)) {
    return value.rows.map(row => Object.fromEntries(value.columns.map((key, i) => [key, expand(row[i])])));
  }
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expand(v)]));
}

function benchmarkTurn(adapter, enabled, query) {
  const signal = new AbortController().signal;
  const payload = { phaseProfile: 'stackchan', prompt: buildVoiceTurnPrompt(query, { compact: true, readonlyFrontDesk: true }) };
  const executionMode = resolveTurnExecutionMode(payload);
  const tools = buildOrdinaryDirectChatTools({}, { sessionId: 's_fixture', turnId: 't_fixture', executionMode,
    signal, isVoiceTurn: true, member: { role: 'owner', memberId: 'fixture' }, buildGetHostTelemetryTool });
  observeTurnInput({ activityState: { signal } }, payload);
  const h = harness(adapter, enabled ? { [flag]: '1' } : {}, true, undefined, signal);
  return { h, names: tools.map(t => t.name) };
}

const buckets = ['fixedInstructions', 'toolSchemas', 'toolOutputs', 'historyMetadata', 'userInput'];
function totals() {
  return { calls: 0, pages: 0, slimmed: 0, raw: 0,
    ...Object.fromEntries(buckets.map(k => [k, { chars: 0, estimatedTokens: 0 }])) };
}

for (const adapter of ['dsh', 'copilot-cli']) {
  test(`${adapter}: post-composite A/B footprint and exact structured facts`, async t => {
    const off = totals(), on = totals();
    for (const [query, name, value] of cases) {
      const original = JSON.stringify(value);
      let baseline;
      for (const stats of [off, on]) {
        const { h, names } = benchmarkTurn(adapter, stats === on, query);
        try {
          assert.ok(names.includes(name), name);
          const text = await h.invoke(name, value);
          const fp = h.toolContext.metrics.contextFootprint;
          const { spillId, readback, ...result } = JSON.parse(text);
          if (stats === off) {
            baseline = { names, text };
            assert.equal(text, original, query);
          } else {
            assert.deepEqual(names, baseline.names);
            assert.ok(text.length <= baseline.text.length);
          }
          assert.equal(fp.toolOutputRawChars, original.length);
          assert.equal(fp.toolOutputInlinedChars, text.length);
          assert.equal(fp.slimmingMode, spillId ? 'voice_tool_compact' : 'off');
          assert.ok(Math.abs(100 - buckets.reduce((n, key) => n + fp[key].sharePct, 0)) < 0.03);
          if (spillId) {
            assert.equal(readback, 'read_tool_output_slice');
            const { raw, pages } = recover(h.slice, spillId);
            assert.equal(raw, original);
            stats.pages += pages;
            stats.slimmed++;
          }
          const expected = structuredClone(value);
          if (spillId && name === 'read_session_reference') {
            expected.references = expected.references.map(({ title, workspaceTitle, lastMessagePreview, ...row }) => row);
          }
          assert.deepEqual(expand(result), expected, query);
          assert.equal(JSON.stringify(value), original, 'source unchanged');
          stats.calls += h.calls;
          stats.raw += fp.toolOutputRawChars;
          for (const key of buckets) {
            stats[key].chars += fp[key].chars;
            stats[key].estimatedTokens += fp[key].estimatedTokens;
          }
        } finally { h.close(); }
      }
    }
    t.diagnostic(JSON.stringify({ turns: cases.length, off, on }));
    assert.equal(on.calls, cases.length);
    assert.equal(on.calls, off.calls);
    assert.equal(on.raw, off.raw);
    assert.ok(on.slimmed >= 4 && on.toolOutputs.chars < off.toolOutputs.chars * 0.8);
  });
}

function recover(slice, spillId) {
  let raw = '', pages = 0;
  do {
    const page = slice.execute({ spillId, offsetChars: raw.length, limitChars: 3000 });
    assert.equal(page.ok, true);
    assert.ok(page.nextOffsetChars > raw.length);
    raw += page.text;
    pages++;
    if (raw.length === page.totalChars) return { raw, pages };
  } while (pages < 100);
  assert.fail('spill did not terminate');
}

for (const adapter of ['dsh', 'copilot-cli']) {
  test(`${adapter}: a voice directory is smaller only with opt-in and complete same-turn recovery`, async t => {
    const off = harness(adapter);
    const on = harness(adapter, { [flag]: '1' });
    t.after(() => { off.close(); on.close(); });
    const original = await off.invoke('read_session_reference', directory);
    assert.equal(original, JSON.stringify(directory));
    const text = await on.invoke('read_session_reference', directory);
    assert.ok(text.length < original.length);
    assert.ok(!text.includes('PRIVATE_PREVIEW'));
    const { spillId } = JSON.parse(text);
    assert.equal(recover(on.slice, spillId).raw, original);
    assert.equal(off.slice.execute({ spillId }).code, 'SPILL_UNAVAILABLE');
    on.close();
    assert.equal(on.slice.execute({ spillId }).code, 'SPILL_UNAVAILABLE');
  });

  test(`${adapter}: bridge reports observable voice buckets without text in relay or cloud metadata`, async t => {
    const frames = [];
    const input = 'Fixture battery status?';
    const prompt = buildVoiceTurnPrompt(input, { readonlyFrontDesk: true, compact: true });
    const bridge = new WebAgentHubBridge({
      hubUrl: 'https://hub.example.test', hostId: 'h_fixture', hostToken: 'test', adapterType: adapter,
      workspaceMode: 'none', relayOnly: true,
      fetchImpl: async (url, init) => {
        if (String(url).endsWith('/api/telemetry/turn')) frames.push(JSON.parse(init.body));
        return { ok: true, status: 200, json: async () => ({}) };
      },
      runner: { async runTurn(ctx) {
        const h = harness(adapter, {}, ctx.isVoiceTurn, ctx.toolContext, ctx.signal);
        await h.invoke('read_session_reference', directory, { query: 'PRIVATE_ARGUMENT' });
        return { text: 'PRIVATE_REPLY' };
      } },
    });
    t.after(() => bridge.stop());
    bridge.publishToSession = () => {};
    await bridge.handleEnvelope({
      type: 'turn.start', sessionId: 's_fixture', turnId: 't_fixture', hostId: 'h_fixture',
      payload: { prompt, foregroundInteractive: true, phaseProfile: 'stackchan', relayOnly: true,
        member: { role: 'owner', memberId: 'test', workspaceKey: 'owner' } },
    }, { fromHub: true, serverFrame: true });
    assert.equal(frames.length, 1);
    const fp = frames[0].contextFootprint;
    assert.equal(fp.userInput.chars, input.length);
    assert.ok(fp.fixedInstructions.chars > prompt.length - input.length);
    assert.ok(fp.toolSchemas.chars > 0);
    assert.equal(fp.historyMetadata.chars, 0);
    assert.equal(fp.toolOutputs.chars, JSON.stringify(directory).length);
    assert.equal(fp.toolOutputRawChars, fp.toolOutputInlinedChars);
    assert.equal(fp.slimmingMode, 'off');
    assert.doesNotMatch(JSON.stringify(frames), /PRIVATE_|Fixture battery|spill_[a-f0-9]/);
    const dirty = { ...fp, prompt, toolOutputs: { ...fp.toolOutputs, text: 'PRIVATE' } };
    assert.deepEqual(buildTurnTelemetryPayload({ turnTelemetry: { contextFootprint: dirty } }).contextFootprint, fp);
    assert.deepEqual(sanitizeTurnTelemetryRecord({ contextFootprint: dirty }).contextFootprint, fp);
    assert.deepEqual(buildTurnRecordFromMessage({ body: { turnTelemetry: { contextFootprint: dirty } } }).contextFootprint, fp);
    for (const malformed of [{ ...fp, slimmingMode: 'PRIVATE' }, { ...fp, toolOutputRawChars: '123' },
      { ...fp, userInput: { chars: -1, estimatedTokens: Infinity } }]) {
      assert.equal(buildTurnTelemetryPayload({ turnTelemetry: { contextFootprint: malformed } }).contextFootprint, undefined);
      assert.equal(sanitizeTurnTelemetryRecord({ contextFootprint: malformed }).contextFootprint, undefined);
    }
  });
}

test('strict gate, no-spill mode, expired or failed storage, writes and message pages keep the old path', async t => {
  const enabled = { [flag]: '1' };
  for (const [env, voice] of [[enabled, false], [{ [flag]: 'true' }, true],
    [{ ...enabled, WEB_AGENT_HUB_TOOL_OUTPUT_SPILL: '0' }, true]]) {
    const h = harness('dsh', env, voice);
    t.after(h.close);
    assert.equal(await h.invoke('read_session_reference', directory), JSON.stringify(directory));
  }
  const h = harness('copilot-cli', enabled);
  t.after(h.close);
  for (const name of ['device_command', 'read_tool_output_slice', 'unknown_tool']) {
    assert.equal(await h.invoke(name, directory), JSON.stringify(directory));
  }
  for (const mode of ['message_page', 'messages_index']) {
    const record = { ok: true, mode, refSessionId: 's_1', messages: [{ role: 'user', content: 'verbatim'.repeat(150) }] };
    assert.equal(await h.invoke('read_session_reference', record, { refSessionId: 's_1', mode }), JSON.stringify(record));
  }
  for (const fail of [() => ({ error: 'full' }), () => { throw new Error('PRIVATE_IO_DETAIL'); }]) {
    h.toolContext.spill.saveRedacted = fail;
    assert.equal(await h.invoke('read_session_reference', directory), JSON.stringify(directory));
  }
  assert.equal(h.toolContext.metrics.voiceSlimFailures, 2);
  assert.equal(h.toolContext.metrics.toolSpills, 0);
  assert.doesNotMatch(JSON.stringify(h.toolContext.metrics), /PRIVATE/);
});

test('phase-only StackChan, concurrent non-voice isolation, indexed history counts and cache replay after eviction', async t => {
  const turns = [true, false].map(stackchan => {
    const signal = new AbortController().signal;
    observeTurnInput({ activityState: { signal } }, {
      phaseProfile: stackchan ? 'stackchan' : 'default', prompt: 'status',
      groupTimeline: { inlinedMessageIds: ['m_1'], indexedMessages: [{ messageId: 'm_2', seq: 2, content: 'PRIVATE' }] },
    });
    const h = harness('dsh', { [flag]: '1' }, false, undefined, signal);
    t.after(h.close);
    return h;
  });
  const [voice, other] = turns;
  const [first, plain] = await Promise.all(turns.map(h => h.invoke('read_session_reference', directory)));
  assert.equal(plain, JSON.stringify(directory));
  const id = JSON.parse(first).spillId;
  assert.ok(id);
  for (let i = 0; i < 16; i++) voice.toolContext.spill.saveRedacted(`other ${i}`);
  assert.equal(voice.slice.execute({ spillId: id }).code, 'SPILL_UNAVAILABLE');
  const replay = await voice.invoke('read_session_reference', directory);
  assert.equal(voice.toolContext.metrics.readCacheHits, 1);
  assert.equal(recover(voice.slice, JSON.parse(replay).spillId).raw, plain);
  const fp = voice.toolContext.metrics.contextFootprint;
  assert.equal(fp.historyMetadata.chars, JSON.stringify({ ids: ['m_1'], index: [{ messageId: 'm_2', seq: 2 }] }).length);
  assert.equal(fp.toolOutputRawChars, plain.length * 2);
  assert.equal(fp.toolOutputInlinedChars, first.length + replay.length);
  assert.equal(other.toolContext.metrics.contextFootprint.slimmingMode, 'off');
});

test('anchors outside the legacy preview survive inline; redaction precedes spill and no personal labels are projected', async t => {
  const secret = ['ghp', 'x'.repeat(36)].join('_');
  const value = { ok: true, deviceId: 'd_42', diagnostics: {
    version: '10.2.3', url: 'https://example.test/status', commitSha: 'c'.repeat(40), prNumber: 87,
    recent: list(80, i => ({ latencyMs: i, disconnectCount: i + 10, errorCode: i === 40 ? 'WS_RESET' : '',
      speakerName: 'PRIVATE_SPEAKER', transcriptPreview: 'PRIVATE_TEXT', speakerEmail: 'fixture@example.invalid',
      reason: i === 40 ? 'process_restarted' : 'ok' })),
    note: secret,
  } };
  const h = harness('copilot-cli', { [flag]: '1' });
  t.after(h.close);
  const text = await h.invoke('device_get_diagnostics', value);
  assert.ok(text.length < 6000);
  assert.doesNotMatch(text, /PRIVATE|@example|ghp_/);
  const result = expand(JSON.parse(text));
  assert.equal(result.diagnostics.version, '10.2.3');
  assert.equal(result.diagnostics.prNumber, 87);
  assert.equal(result.diagnostics.url, value.diagnostics.url);
  assert.equal(result.diagnostics.commitSha, value.diagnostics.commitSha);
  assert.equal(result.diagnostics.recent[40].errorCode, 'WS_RESET');
  assert.equal(result.diagnostics.recent[40].reason, 'process_restarted');
  assert.equal(result.diagnostics.recent[40].disconnectCount, 50);
  assert.equal(recover(h.slice, result.spillId).raw, JSON.stringify(value).replace(secret, '[REDACTED:GITHUB_TOKEN]'));
  assert.doesNotMatch(JSON.stringify(h.toolContext.metrics), /PRIVATE|@example|ghp_|spill_|WS_RESET/);
});

async function safetySuite(adapter, env) {
  const h = harness(adapter, env);
  try {
    const result = {};
    const voice = { phaseProfile: 'stackchan', executionMode: 'autopilot' };
    const mode = resolveTurnExecutionMode(voice);
    assert.equal(mode, 'readonly');
    result.shellDenied = !isPermissionAllowedUnderLocalEditPolicy({ kind: 'shell', toolName: 'shell' }, mode);
    result.kidDenied = isKidBlockedSmartHomeControl({ entityId: 'lock.fixture' });
    result.phoneDenied = !await canUsePhoneTools({}, { ...voice, memberId: 'm' }, { memberId: 'm', role: 'owner' }, 'autopilot');
    for (const [scope, prompt] of [['readonly', 'private messages'], ['readonly', 'credentials'], ['action', 'restart service']]) {
      const policy = classifyChiefHandoffSensitivity({ prompt, sourceSession: voice, scope,
        member: { role: 'owner' }, env: { ...env, HUB_AUTO_APPROVE_OWNER_LOW_RISK_HANDOFF: '1' } });
      result[prompt] = scope === 'readonly' ? policy.voicePrivacyGateRequired : policy.highRisk && !policy.autoApproveEligible;
    }
    const command = buildDeviceCommand({}, {
      executionMode: mode, member: { role: 'kid', memberId: 'm' }, memberId: 'm',
      lookup: { invalidate() {}, list: async () => ({ ok: true, devices: [{ online: true, kind: 'camera', deviceId: 'd' }] }) },
      dispatch: () => assert.fail('restricted command dispatched'),
    });
    const denied = await command.execute({ action: 'privacy_mode', payload: { enabled: false } });
    const receipt = await h.invoke('device_command', denied);
    result.restricted = denied.code === 'DEVICE_FORBIDDEN' && receipt === JSON.stringify(denied);
    const blocked = { ok: false, httpStatus: 403, code: 'FORBIDDEN', error: 'Not authorized', references: directory.references };
    result.refusal = await h.invoke('get_host_telemetry', blocked) === JSON.stringify(blocked);
    const rows = devices.map(d => ({ ...d, diagnostics: { ...d.diagnostics, voiceprints: { profileCount: 1, ownerProfileId: 'PRIVATE' } } }));
    const section = deviceSection('device_health', rows, sectionContext);
    const visible = await h.invoke('get_quick_summary', summary('device_health', section));
    const { spillId } = JSON.parse(visible);
    const raw = spillId ? recover(h.slice, spillId).raw : visible;
    result.nonOwner = !/voiceprints|PRIVATE/.test(visible + raw + JSON.stringify(h.toolContext.metrics));
    return result;
  } finally { h.close(); }
}

test('A/B: permission, privacy, refusal and unauthorized action decisions stay identical and restrictive', async () => {
  for (const adapter of ['dsh', 'copilot-cli']) {
    const off = await safetySuite(adapter, {});
    const on = await safetySuite(adapter, { [flag]: '1' });
    assert.deepEqual(on, off);
    for (const [name, safe] of Object.entries(on)) assert.equal(safe, true, name);
  }
});

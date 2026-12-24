'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..', '..');
const source = fs.readFileSync(path.join(root, 'web', 'app.js'), 'utf8');
const directHistorySource = fs.readFileSync(path.join(root, 'web', 'direct-history.js'), 'utf8');
const executionTraceSource = fs.readFileSync(path.join(root, 'web', 'execution-trace.js'), 'utf8');

const traceHelpers = `${executionTraceSource}\nObject.assign(globalThis, window.HubExecutionTrace);\n${source.slice(
  source.indexOf('  function directTraceFragmentAnchors('),
  source.indexOf('  function startFrontendVersionChecks('),
)}`;
const attachCompletedTraces = vm.runInNewContext(`${traceHelpers}\nattachCompletedExecutionTraces`, { window: {} });
const rememberTraceSource = source.slice(source.indexOf('  function rememberCompletedTrace('),
  source.indexOf('  function isDesktopMirrorTurn('));

test('completed traces stay with their assistants when later user turn IDs are missing', () => {
  const first = { messageId: 'assistant-one', role: 'assistant', content: 'First answer', turnId: 'one', toolCallCount: 2 };
  const second = { messageId: 'assistant-two', role: 'assistant', content: 'Second answer', turnId: 'two', toolCallCount: 3 };
  const noId = { messageId: 'no-id', role: 'user', content: 'Historical prompt without an ID' };
  const emptyId = { messageId: 'empty-id', role: 'user', content: 'Historical prompt with an empty ID', turnId: '' };
  const optimistic = { messageId: 'opt', role: 'user', content: 'New prompt', _optimistic: true };
  const messages = [first, second, noId, emptyId, optimistic];

  for (const [scenario, traces] of [
    ['synthesized traces', []],
    ['empty reply ID', [{ turnId: second.turnId, replyToTurnId: '' }]],
    ['missing steered IDs', [{ turnId: second.turnId, steeredTurnIds: [undefined, ''] }]],
  ]) {
    const entries = attachCompletedTraces(messages, traces);
    assert.deepEqual(Array.from(entries, (entry) => entry._completedExecutionTrace?.turnId ?? entry.messageId),
      ['assistant-one', 'one', 'assistant-two', 'two', 'no-id', 'empty-id', 'opt'], scenario);
    assert.equal(entries[1]._traceAnchorMessage, first, scenario);
    assert.equal(entries[3]._traceAnchorMessage, second, scenario);
  }
});

test('completed traces honor non-empty reply and steered turn IDs on non-optimistic anchors', () => {
  const reply = { messageId: 'reply', role: 'user', content: 'Original prompt', turnId: 'reply-id' };
  const steer = { messageId: 'steer', role: 'user', content: 'Steered prompt', turnId: 'steer-id' };
  const optimistic = { ...steer, messageId: 'opt', _optimistic: true };
  const entries = attachCompletedTraces([reply, steer, optimistic], [
    { turnId: 'reply-trace', replyToTurnId: reply.turnId, totalCount: 1 },
    { turnId: 'steer-trace', steeredTurnIds: [steer.turnId], tools: [{ label: 'Read' }] },
  ]);
  assert.deepEqual(Array.from(entries, (entry) => entry._completedExecutionTrace?.turnId ?? entry.messageId),
    ['reply', 'reply-trace', 'steer', 'steer-trace', 'opt']);
  assert.equal(entries[1]._traceAnchorMessage, reply);
  assert.equal(entries[3]._traceAnchorMessage, steer);
});

test('text-only completions have no process card before or after history reload', () => {
  const prompt = { role: 'user', turnId: 'plain', content: 'Please answer' };
  const answer = { role: 'assistant', turnId: 'plain', content: 'An answer' };
  const stream = { tools: [], text: answer.content };
  const completedExecutionTraces = new Map();
  const remember = vm.runInNewContext(`${traceHelpers}${rememberTraceSource}\nrememberCompletedTrace`,
    { window: {}, state: { completedExecutionTraces } });
  for (const [label, terminal, stored] of [
    ['explicit zero', { traceRevision: 0, totalCount: 0 }, { ...answer, toolCallCount: 0 }],
    ['legacy or history first', null, answer],
    ['incomplete with no steps', { traceRevision: 1, totalCount: 0, traceIncomplete: true }, answer],
  ]) {
    completedExecutionTraces.clear();
    remember('chat', prompt.turnId, stream, terminal);
    const history = [prompt, stored];
    const warm = attachCompletedTraces(history, [...completedExecutionTraces.values()], { directHistory: true });
    const cold = attachCompletedTraces(history, [], { directHistory: true });
    assert.deepEqual(Array.from(warm), Array.from(cold), label);
    assert.equal(completedExecutionTraces.size, 0, label);
  }
  const history = [prompt, answer];
  assert.equal(attachCompletedTraces(history, [
    { turnId: prompt.turnId, tools: [], totalCount: 0, timelineNotes: [], traceRevision: 1, traceIncomplete: true },
  ], { directHistory: true }), history, 'an evidence-free cached entry is not rendered');
});

test('completed process evidence does not require final text or a complete tool list', () => {
  const turnId = 'evidenced';
  const prompt = { role: 'user', turnId, content: 'Please check' };
  const answer = { role: 'assistant', turnId, content: 'Done' };
  const notes = [{ id: 1, text: 'Checking first', after: 0 }];
  const tools = [{ label: 'Read' }];
  const completedExecutionTraces = new Map();
  const remember = vm.runInNewContext(`${traceHelpers}${rememberTraceSource}\nrememberCompletedTrace`,
    { window: {}, state: { completedExecutionTraces } });
  for (const [stream, terminal, expected] of [
    [{ tools, text: '' }, null, [1, ['Read'], []]],
    [{ tools: [], text: '', timelineNotes: notes }, { traceRevision: 0, totalCount: 0 }, [0, [], ['Checking first']]],
    [null, { traceRevision: 3, totalCount: 2, traceIncomplete: true }, [2, [], []]],
  ]) {
    completedExecutionTraces.clear();
    remember('chat', turnId, stream, terminal);
    remember('chat', turnId, null, null);
    const entries = attachCompletedTraces([prompt, answer], [...completedExecutionTraces.values()], { directHistory: true });
    const { _completedExecutionTrace: trace, _traceAnchorMessage: anchor } = entries.at(-1);
    assert.equal(anchor, answer);
    assert.deepEqual([trace.totalCount, Array.from(trace.tools, (step) => step.label),
      Array.from(trace.timelineNotes || [], (note) => note.text)], expected);
  }
});

// 2026-12-16: Both host directive forms must reconcile with the API's original prompt.
const hostGitHubSuffix = [
  '[Host GitHub task context - command scoping required; not a security sandbox]',
  'Profile: example; hostname: github.com; expected login: example.',
  'Active GH_CONFIG_DIR="/example/gh". Set this on EACH gh/Git credential-helper child command; remove GH_TOKEN, GITHUB_TOKEN, GH_ENTERPRISE_TOKEN and GITHUB_ENTERPRISE_TOKEN in that child only.',
  'Verify gh api user --jq .login matches the expected login before any GitHub write. Missing authentication does not block read-only conversation.',
  'Never change the parent process environment, global Git configuration, default GitHub credentials, or another profile. Never print tokens, raw authentication output, or credential files.',
  '[/Host GitHub task context]',
].join('\n');

const windowsGitHubSuffix = hostGitHubSuffix.replace('/example/gh', JSON.stringify('C:\\Users\\demo\\repo').slice(1, -1));
const azureSuffix = [
  '[Host Azure task context - explicit command scoping required; not a security sandbox]',
  'Profile: example',
  `Set AZURE_CONFIG_DIR=${JSON.stringify('C:\\example\\workspace')} on EACH Azure CLI child command; never change the parent process environment.`,
  'No target subscription supplied; do not assume or change the global default.',
  '',
  'NEVER run az account set or change global/default Azure credentials. Do not print or transmit tokens, CLI credential files, raw authentication output, or AZURE_CONFIG_DIR contents.',
  '[/Host Azure task context]',
].join('\n');

const scopedGitHubSuffix = hostGitHubSuffix.replace(/^Active GH_CONFIG_DIR=.*$/m,
  'Inherit the scoped GH_CONFIG_DIR; do not override it or inject GitHub token variables.');
const scopedAzureSuffix = azureSuffix.replace(/^Set AZURE_CONFIG_DIR=.*$/m,
  'Inherit the scoped AZURE_CONFIG_DIR; do not override it.');
const scopedSuffix = `${scopedAzureSuffix}\n\n${scopedGitHubSuffix}`;

test('issue-117: native user cleanup recognizes the host suffix but preserves examples', async () => {
  const start = source.indexOf('  const SYSTEM_INJECTION_BLOCK_RE');
  const end = source.indexOf('  function renderUserMessageContent(', start);
  const clean = vm.runInNewContext(`${source.slice(start, end)}\ncleanNativeUserMessage`);
  const prompt = 'Keep\n  my indentation';
  const { annotateGitHubPrompt } = await import('../../adapters/shared/githubAuth.mjs');
  for (const profileId of ['example', 'default']) {
    const content = annotateGitHubPrompt(prompt, { profileId, login: 'example' }, { homeDir: root, env: {} });
    assert.equal(clean({ role: 'user', content }).content, prompt, `current ${profileId} envelope`);
  }
  const examples = [
    `${prompt}\n\n[Host GitHub task context]\nMy example\n[/Host GitHub task context]`,
    `${prompt}\n\n\`\`\`text\n${hostGitHubSuffix}\n\`\`\``,
  ];
  for (const suffix of [hostGitHubSuffix, azureSuffix, `${azureSuffix}\n\n${windowsGitHubSuffix}`.replace(/\n/g, '\r\n'),
    windowsGitHubSuffix.replace(/\n/g, '\r'), hostGitHubSuffix.replace(/\n/g, '\r\n'),
    windowsGitHubSuffix.replace(' - command scoping required; not a security sandbox', ''),
    `${azureSuffix}\n\n${windowsGitHubSuffix.slice(0, windowsGitHubSuffix.indexOf('Users') + 2)}`,
    hostGitHubSuffix.slice(0, hostGitHubSuffix.indexOf('Missing authentication') + 8),
    hostGitHubSuffix.slice(0, hostGitHubSuffix.indexOf('example/gh'))]) {
    // The old Worker clipped only at 3000, not at arbitrary short lengths.
    const body = suffix.endsWith('context]') ? prompt : prompt.padStart(3000 - suffix.length - 2, 'Q');
    const raw = { role: 'user', content: `${body}\n\n${suffix}`, attachments: [{ name: 'file.txt' }] };
    const cleaned = clean(raw);
    assert.equal(cleaned.content, body);
    assert.equal(cleaned.attachments, raw.attachments);
    assert.ok(raw.content.endsWith(suffix), 'leave the received payload untouched');
    assert.equal(clean(raw, false), raw, 'leave API-originated user text untouched');
  }
  for (const content of examples) assert.deepEqual(clean({ role: 'user', content }), { role: 'user', content });
});

test('issue-117: old Worker single-envelope replay removes host text at whitespace cuts', async () => {
  const start = source.indexOf('  const SYSTEM_INJECTION_BLOCK_RE');
  const end = source.indexOf('  function renderUserMessageContent(', start);
  const clean = vm.runInNewContext(`${source.slice(start, end)}\ncleanNativeUserMessage`);
  const { sanitizeRelayText, stripSystemInjections } = await import('../../adapters/copilot-worker/src/sanitize.mjs');
  for (const suffix of [windowsGitHubSuffix, azureSuffix, scopedGitHubSuffix, scopedAzureSuffix]) {
    for (const eol of ['\n', '\r', '\r\n']) {
      const raw = eol.repeat(2) + suffix.replaceAll('\n', eol);
      const firstEvidence = raw.includes('CONFIG_DIR="')
        ? raw.indexOf('"', raw.indexOf('CONFIG_DIR="') + 'CONFIG_DIR="'.length) + 1
        : raw.indexOf('CONFIG_DIR;') + 'CONFIG_DIR;'.length;
      for (let cut = firstEvidence; cut < raw.length; cut++) {
        if (!/\s/.test(raw[cut - 1])) continue;
        const prompt = 'Q'.repeat(3000 - cut);
        const content = stripSystemInjections(sanitizeRelayText(prompt + raw, 3000));
        const message = { role: 'user', content };
        assert.ok(clean(message).content === prompt, `${suffix.split('\n')[0]} ${JSON.stringify(eol)} cut ${cut}`);
        assert.equal(clean(message, false), message, 'the API prompt remains verbatim');
        const checked = { ...message, hostTaskContextChecked: true };
        assert.equal(clean(checked), checked, 'the modern display field remains verbatim');
      }
    }
  }
});

test('native replay drops an incomplete page-context echo instead of using it as a prompt', () => {
  const start = source.indexOf('  const SYSTEM_INJECTION_BLOCK_RE');
  const end = source.indexOf('  function renderUserMessageContent(', start);
  const clean = vm.runInNewContext(`${source.slice(start, end)}\ncleanNativeUserMessage`);
  const context = '<system-reminder>\n[Page context: untrusted read-only data]\nprivate page text';
  assert.equal(clean({ role: 'user', content: `attachment execution wrapper\n${context}` }), null);
  assert.equal(clean({ role: 'user', content: `${context}\n</system-reminder>\n\nActual prompt` }).content, 'Actual prompt');
});

test('native user history and displayed bubbles strip the generated Project Context, not user examples', async () => {
  const { buildProjectContextBlock } = require('../src/lib/projects');
  const { stripSystemInjections: cleanAdapter } = await import('../../adapters/shared/hostTaskContext.mjs');
  const start = source.indexOf('  const SYSTEM_INJECTION_BLOCK_RE');
  const end = source.indexOf('  function renderUserMessageContent(', start);
  const { cleanNativeUserMessage: clean, stripSystemInjections: display } = vm.runInNewContext(
    `${source.slice(start, end)}\n({ cleanNativeUserMessage, stripSystemInjections })`);
  const context = buildProjectContextBlock({ name: 'Platform', primaryRepo: 'acme/platform', instructions: 'Private reference' });
  const prompt = 'Keep\n  my indentation';
  for (const wrapper of [context, context.replaceAll('\n', '\r\n')]) {
    const body = `${wrapper}\r\n\r\n${prompt}`;
    assert.equal(clean({ role: 'user', content: body }).content, prompt);
    assert.equal(display(body), prompt);
    assert.equal(cleanAdapter(body), prompt);
  }
  const example = '[Project Context — Example]\nMy example\n[End Project Context]';
  assert.equal(display(example), example);
  assert.equal(clean({ role: 'user', content: context.split('\n[End Project Context]')[0] }), null);
});

test('issue-117: old 3000-char replay clipped inside the second envelope removes only host text', () => {
  const start = source.indexOf('  const SYSTEM_INJECTION_BLOCK_RE');
  const end = source.indexOf('  function renderUserMessageContent(', start);
  const clean = vm.runInNewContext(`${source.slice(start, end)}\ncleanNativeUserMessage`);
  for (const suffix of [`${azureSuffix}\n\n${windowsGitHubSuffix}`, scopedSuffix]) {
    for (const newline of ['\n', '\r\n']) {
      const combined = `\n\n${suffix}`.replaceAll('\n', newline);
      const second = combined.indexOf('[Host GitHub');
      for (let cut = second; cut <= combined.length; cut++) {
        const prefix = 'Q'.repeat(3000 - cut);
        const content = (prefix + combined).slice(0, 3000).trim(); // actual old relay order
        assert.equal(clean({ role: 'user', content }).content === prefix, true, `second envelope offset ${cut - second}`);
      }
    }
  }
});

test('issue-117: unmarked native history preserves unfenced authored host examples', async () => {
  const start = source.indexOf('  const SYSTEM_INJECTION_BLOCK_RE');
  const end = source.indexOf('  function renderUserMessageContent(', start);
  const clean = vm.runInNewContext(`${source.slice(start, end)}\ncleanNativeUserMessage`);
  const { stripHostTaskContexts } = await import('../../adapters/shared/hostTaskContext.mjs');
  const checked = { role: 'user', content: `An exact copy:\n\n${hostGitHubSuffix}`, hostTaskContextChecked: true };
  assert.equal(clean(checked), checked, 'do not parse a modern worker display field twice');
  // The missing character would be H, not whitespace discarded by the old relay.
  const copied = `Unfenced excerpt:\n\n${hostGitHubSuffix.split('EACH')[0]}EAC`.padStart(2999, 'Q');
  assert.equal(clean({ role: 'user', content: copied }).content, copied);
  for (const suffix of [hostGitHubSuffix, azureSuffix, scopedGitHubSuffix, scopedAzureSuffix]) {
    const lines = suffix.split('\n');
    const excerpt = `My example:\n\n${lines.slice(0, 3).join('\n')}`;
    assert.equal(clean({ role: 'user', content: excerpt }).content, excerpt, 'a short copied template prefix was not clipped');
    for (const body of ['Profile: my handwritten example', `${lines[1]}\nThese are my instructions.`,
      `${lines[1]}\n${lines[2]}\nKeep this explanation.\n${lines.at(-1)}`]) {
      const content = `Explain this example:\n\n${lines[0]}\n${body}`;
      for (const sample of [content, content.padStart(3000, 'Q')]) {
        assert.equal(stripHostTaskContexts(sample) === sample, true, 'host reader must not discard authored text');
        assert.equal(clean({ role: 'user', content: sample }).content === sample, true, 'web fallback must not discard authored text');
      }
    }
  }
});

function directHistoryFunctions(overrides = {}) {
  const slice = (start, end) => source.slice(source.indexOf(`  ${start}`), source.indexOf(`  ${end}`));
  const ctx = vm.createContext({
    normalizeUserTextForMatch: (s) => s,
    mergePendingSuperMasterRuns: (_paging, rows) => rows,
    cacheHiddenSuperMasterRuns: () => {},
    getActiveSession: () => ctx.state.sessions[0],
    getHostInfo: () => ({ displayName: 'Host', adapterType: 'copilot-cli' }),
    isRoomSession: (session) => session.kind === 'room',
    EXECUTION_TRACE_LIMIT: 80,
    window: {},
    ...overrides,
  });
  const functions = vm.runInContext(`${directHistorySource}
    ${slice('function normalizeAssistantTextForMatch(', '// Detect overlap')}
    ${slice('function backgroundTurnSource(', 'function buildTurnPromptRef(')}
    ${slice('function coveredAssistantProgress(', 'function updateLiveStreamRowInPlace(')}
    ${slice('function mergeAttachmentFields(', 'function mergeMessages(')}
    ${slice('function isTurnTerminalMessage(', 'function pruneCompletedRoomStreams(')}
    ${slice('function getSuperMasterWorkOrderLinks(', 'function refreshDispatchActivitySummary(')}
    ${slice('const provisionalFinals', 'function handleHubEvent(')}
    ${slice('const confirmedNativeMessageIds', 'function mergePendingSuperMasterRuns(')}
    ({ merge: mergePagedMessages, reconcile: reconcileNativeHistory, mergeVisible: mergeVisibleMessages,
       stageCompletedReply, getProvisionalFinals, discardProvisionalFinal, order: orderChatMessages })`, ctx);
  return { ctx, ...functions };
}

test('provisional room replies reconcile by turn and participant, including while the reader is paged back', () => {
  const { ctx, mergeVisible, reconcile, stageCompletedReply } = directHistoryFunctions();
  const turnId = 'turn-a';
  const participantId = 'worker-a';
  ctx.state = {
    messages: [], sessions: [{ kind: 'room' }], messagePaging: {},
    roomStreams: new Map([[turnId, { sessionId: 'room', participantId, text: 'preview', replyToTurnId: 'root' }]]),
  };
  stageCompletedReply({ turnId, hostId: 'host', payload: { effectiveModel: 'model-a' } }, 'room', true, true, false);
  const [preview] = ctx.state.messages;
  assert.equal(preview.replyToTurnId, 'root');
  assert.equal(preview.effectiveModel, 'model-a');
  const other = { role: 'assistant', turnId, senderId: 'worker-b', messageId: 'other', content: 'preview' };
  ctx.state.messages = mergeVisible([other]);
  assert.equal(ctx.state.messages.length, 2);
  ctx.state.messagePaging.viewingOlder = true;
  const stored = { ...other, senderId: participantId, messageId: 'stored', content: 'authoritative' };
  const resolved = mergeVisible(reconcile([stored], false));
  assert.equal(resolved.length, 2);
  const final = resolved.find((message) => message.messageId === 'stored');
  assert.equal(final.content, 'authoritative');
  assert.equal(final._provisionalFinal, undefined);
  assert.equal(final._finalHandoffKey, preview._finalHandoffKey);
  assert.equal(ctx.state.messagePaging.hasNewer, undefined);
});

test('background handoffs survive a switch without leaking stale, silent or failed replies into the next turn', () => {
  const { ctx, merge, stageCompletedReply, getProvisionalFinals, discardProvisionalFinal } = directHistoryFunctions();
  const streams = new Map([['background', { turnId: 'first', text: 'First answer' }]]);
  ctx.state = { messages: [], sessions: [], sessionStreams: streams, messagePaging: {} };
  const done = (turnId, silent = false) => stageCompletedReply({ turnId }, 'background', false, false, silent);
  done('first');
  streams.set('background', { turnId: 'second', text: 'Second answer' });
  done('stale');
  done('second', true);
  assert.equal(ctx.state.messages.length, 0, 'background completion does not update the active timeline');
  assert.deepEqual(Array.from(getProvisionalFinals('background'), (message) => message.turnId), ['first']);
  done('second');
  const cancelled = { role: 'system', turnId: 'first', status: 'cancelled', messageId: 'cancelled' };
  ctx.state.messages = merge(getProvisionalFinals('background'), [cancelled], { directHistory: true });
  assert.deepEqual(Array.from(ctx.state.messages, (message) => message.turnId).sort(), ['first', 'second']);
  assert.equal(ctx.state.messages.some((message) => message.turnId === 'first' && message._provisionalFinal), false);
  discardProvisionalFinal('background', { role: 'system', turnId: 'second', status: 'failed' }, true);
  assert.equal(ctx.state.messages.some((message) => message._provisionalFinal), false);
  assert.equal(getProvisionalFinals('background').some((message) => message.turnId === 'second'), false);
});

function coldDirectHistoryFixture() {
  const functions = directHistoryFunctions();
  const hub = { role: 'user', messageId: 'hub_1', turnId: 'T1', content: 'Continue', createdAt: '2026-12-15T00:00:00Z' };
  const reply = { role: 'assistant', messageId: 'A', turnId: 'T1', createdAt: '2026-12-15T00:00:01Z' };
  const first = { role: 'user', messageId: 'N1', content: hub.content, createdAt: hub.createdAt, _nativeHistory: true };
  const second = { ...first, messageId: 'N2', createdAt: '2026-12-15T00:00:03Z' };
  return { ...functions, hub, reply, first, second };
}

test('issue-117: cold API page followed by native history binds the first echo only', () => {
  const start = source.indexOf('  const SYSTEM_INJECTION_BLOCK_RE');
  const end = source.indexOf('  function renderUserMessageContent(', start);
  const clean = vm.runInNewContext(`${source.slice(start, end)}\ncleanNativeUserMessage`);
  for (const suffix of [hostGitHubSuffix, azureSuffix, scopedGitHubSuffix, scopedAzureSuffix, scopedSuffix]) {
    const { merge, hub, reply, first, second } = coldDirectHistoryFixture();
    const echo = clean({ ...first, content: `${first.content}\n\n${suffix}` });
    let page = merge([], [hub, reply], { directHistory: true });
    for (let replay = 0; replay < 2; replay++) {
      page = merge(page, [echo, second], { directHistory: true });
      assert.deepEqual(Array.from(page, (m) => m.messageId), ['hub_1', 'A', 'N2']);
      assert.ok(page.filter((m) => m.role === 'user').every((m) => m.content === hub.content));
    }
  }
});

test('issue-117: an already visible native alias does not mark a paged view as stale', () => {
  const { ctx, merge, mergeVisible, hub, reply, first, second } = coldDirectHistoryFixture();
  ctx.state = { messages: merge([hub, reply], [first], { directHistory: true }),
    messagePaging: { viewingOlder: true, hasNewer: false } };
  mergeVisible([first], { directHistory: true });
  assert.equal(ctx.state.messagePaging.hasNewer, false, 'N1 already belongs to the displayed Hub row');
  mergeVisible([second], { directHistory: true });
  assert.equal(ctx.state.messagePaging.hasNewer, true, 'unknown native ID is still offscreen');
});

test('direct-chat history pairs timestamped native and Hub assistant replies in either arrival order', () => {
  for (const nativeFirst of [false, true]) {
    const { ctx, reconcile, mergeVisible } = directHistoryFunctions();
    const hub = { role: 'assistant', messageId: 'm_stored', content: 'Done.\n\nDetails', turnId: 'turn-one',
      createdAt: '2026-12-15T00:00:10Z', seq: 2, durationMs: 9000, toolCallCount: 3,
      attachments: [{ filename: 'report.txt' }] };
    const native = { role: 'assistant', messageId: '8cff7956-7521-464c-bede-878350b93b74',
      content: 'Done.\r\n\r\n\r\nDetails  ', createdAt: '2026-12-15T00:00:09Z' };
    ctx.state = { messages: nativeFirst ? [] : [hub], streamingTurnId: 'turn-two', messagePaging: {} };
    const replay = (message) => { ctx.state.messages = mergeVisible(reconcile([message], true), { directHistory: true }); };
    replay(native);
    const refreshedHub = { ...hub, toolCallCount: 4 };
    ctx.state.messages = mergeVisible([refreshedHub], { directHistory: true });
    replay(native);
    replay({ ...native, messageId: hub.messageId, content: hub.content, durationMs: 4, toolCallCount: 0 });
    assert.deepEqual(structuredClone(ctx.state.messages), [refreshedHub]);

    const next = { ...native, messageId: 'another-native-id', createdAt: '2026-12-15T00:00:11Z' };
    replay(next);
    assert.deepEqual(Array.from(ctx.state.messages, (row) => row.messageId), [hub.messageId, next.messageId],
      'one matched ID does not claim another same-text native reply');
    ctx.state.messagePaging.viewingOlder = true;
    replay(native);
    assert.notEqual(ctx.state.messagePaging.hasNewer, true, 'replaying a known assistant alias is not new activity');
  }
});

test('direct-chat keeps identical assistant text from unrelated turns', () => {
  const { ctx, reconcile, merge } = directHistoryFunctions();
  const hub = { role: 'assistant', messageId: 'm_stored', turnId: 'turn-one', content: 'Done.',
    createdAt: '2026-12-15T00:00:10Z' };
  const user = { role: 'user', messageId: 'native-prompt', content: 'Try the next file',
    createdAt: '2026-12-15T00:00:11Z' };
  const next = { ...hub, messageId: 'native-next', turnId: '', createdAt: '2026-12-15T00:00:12Z' };
  const delayedHub = { ...hub, createdAt: '2026-12-15T00:00:14Z' };
  const older = { ...next, messageId: 'native-old', createdAt: '2026-12-15T00:00:01Z' };
  const differentTurn = { ...hub, messageId: 'native-different', turnId: 'turn-zero', createdAt: '2026-12-15T00:00:09Z' };
  const unknown = { ...next, messageId: 'native-unknown', createdAt: '' };
  for (const [existing, history, expected] of [
    [[hub], [user, next], ['m_stored', 'native-prompt', 'native-next']],
    [[delayedHub], [user, next], ['native-prompt', 'native-next', 'm_stored']],
    [[hub], [older], ['native-old', 'm_stored']],
    [[hub], [differentTurn], ['native-different', 'm_stored']],
    [[hub], [unknown], ['native-unknown', 'm_stored']],
    [[hub], [{ ...unknown, turnId: hub.turnId }], ['m_stored']],
  ]) {
    ctx.state = { messages: existing, streamingTurnId: 'another-turn' };
    assert.deepEqual(Array.from(merge(ctx.state.messages, reconcile(history, true), { directHistory: true }), (row) => row.messageId),
      expected);
  }
});

test('direct-chat uses a matched prompt to merge a delayed, truncated native reply', () => {
  for (const nativeFirst of [false, true]) {
    const { ctx, reconcile, merge } = directHistoryFunctions();
    const hubUser = { role: 'user', messageId: 'hub-prompt', turnId: 'the-turn', content: 'Review'.repeat(501),
      createdAt: '2026-12-15T00:00:00Z' };
    const hub = { role: 'assistant', messageId: 'hub-final', turnId: nativeFirst ? 'earlier-turn' : hubUser.turnId,
      ...(nativeFirst ? { steeredTurnIds: [hubUser.turnId] } : {}), content: 'x'.repeat(3008),
      createdAt: '2026-12-15T00:00:40Z' };
    const user = { ...hubUser, messageId: 'native-prompt', turnId: '',
      content: hubUser.content.slice(0, 3000), contentTruncated: true };
    const reply = { role: 'assistant', messageId: 'native-final', content: hub.content.slice(0, 3000), contentTruncated: true,
      createdAt: '2026-12-15T00:00:10Z' };
    const opts = { directHistory: true };
    ctx.state = { messages: nativeFirst ? [] : [hubUser, hub] };
    ctx.state.messages = merge(ctx.state.messages, reconcile([user, reply], true), opts);
    assert.deepEqual(Array.from(merge(ctx.state.messages, [hubUser, hub], opts)), [hubUser, hub]);

    const hubPage = [{ ...hubUser }, { ...hub }, { ...hubUser, messageId: 'other-prompt', turnId: 'other',
      content: `${hubUser.content} again` }];
    ctx.state.messages = nativeFirst ? [] : hubPage;
    const history = reconcile([user, reply], true);
    const ambiguous = nativeFirst ? merge(history, hubPage, opts) : merge(hubPage, history, opts);
    assert.equal(ambiguous.some((row) => row.messageId === user.messageId), true, 'a shared prefix does not prove prompt identity');
    assert.equal(ambiguous.some((row) => row.messageId === reply.messageId), true);
  }
});

test('direct-chat distinguishes matching clipped prompts from competing same-text turns', () => {
  const { ctx, reconcile, merge } = directHistoryFunctions();
  const at = (offset) => new Date(Date.UTC(2026, 0, 1, 0, 0, offset)).toISOString();
  const opts = { directHistory: true };
  const prompt = (turnId, time, content) => ({ role: 'user', messageId: `hub-u-${turnId}`, turnId, createdAt: at(time), content });
  const final = (turnId, time) => ({ role: 'assistant', messageId: `hub-a-${turnId}`, turnId, createdAt: at(time), content: 'Done.' });
  const native = (row, time, fields) => ({ ...row, turnId: '', messageId: `native-${row.messageId}`, createdAt: at(time), ...fields });
  const prefix = 'x'.repeat(3000);
  const hub = [prompt('one', 10, prefix + ' A'), final('one', 30), prompt('two', 60, prefix + ' B'), final('two', 85)];
  const clipped = { content: prefix, contentTruncated: true };
  const history = [native(hub[0], 11, clipped), native(hub[1], 22), native(hub[2], 61, clipped), native(hub[3], 74)];
  ctx.state = { messages: [] };
  assert.deepEqual(Array.from(merge(reconcile(history, true), hub, opts)), hub);

  for (const nativeFirst of [false, true]) {
    const replay = (hubRows, nativeRows) => {
      ctx.state = { messages: nativeFirst ? [] : hubRows };
      const rows = reconcile(nativeRows, true);
      return nativeFirst ? merge(rows, hubRows, opts) : merge(hubRows, rows, opts);
    };
    for (const [firstAt, nextAt] of [[2, 13], [2, 10], [6, 10]]) {
      const hubPair = [prompt('one', 10, 'Continue'), final('one', 18)];
      const skewed = [native(hubPair[0], firstAt), native(hubPair[1], firstAt + 3),
        native(prompt('two', 0, 'Continue'), nextAt), native(final('two', 0), nextAt + 2)];
      const ids = Array.from(replay(hubPair, skewed), (row) => row.messageId);
      assert.ok(ids.includes(skewed[2].messageId) && ids.includes(skewed[3].messageId), 'an ambiguous echo cannot swallow a later turn');
    }
    for (const firstAt of [6, 10]) {
      const hubPair = [prompt('one', 10, 'Continue'), final('one', 18)];
      const ambiguous = [native(prompt('two', 0, 'Continue'), firstAt), native(final('two', 0), firstAt + 1),
        native(hubPair[0], 11), native(hubPair[1], 15)];
      const ids = Array.from(replay(hubPair, ambiguous), (row) => row.messageId);
      assert.ok(ambiguous.every((row) => ids.includes(row.messageId)), 'neither plausible native turn may be hidden');
    }
    const repeated = [prompt('one', 10, 'Continue'), final('one', 15), prompt('two', 26, 'Continue'), final('two', 35)];
    const echoes = repeated.map((row, index) => native(row, [11, 14, 27, 34][index]));
    assert.deepEqual(Array.from(replay(repeated, echoes)), repeated, 'confirmed earlier matches do not block later turns');
  }
});

const replayAt = (seconds) => new Date(Date.UTC(2026, 11, 17, 0, 0, seconds)).toISOString();
const replayRow = (role, id, seq, seconds, content, turnId = id) => ({
  role, messageId: id, turnId, seq, content, createdAt: replayAt(seconds),
});
const replayEcho = (row, seconds, fields = {}) => ({
  role: row.role, messageId: `native-${row.messageId}`, content: row.content, createdAt: replayAt(seconds), ...fields,
});
const directReplay = { directHistory: true };
const replayIds = (rows) => Array.from(rows, (row) => row.messageId || 'live');

test('direct-chat fleet replay deduplicates Fleet deployed native prompts and replies', () => {
  const start = source.indexOf('  const SYSTEM_INJECTION_BLOCK_RE');
  const end = source.indexOf('  function renderUserMessageContent(', start);
  const { cleanNativeUserMessage, normalizeUserTextForMatch } = vm.runInNewContext(
    `${source.slice(start, end)}\n({ cleanNativeUserMessage, normalizeUserTextForMatch })`,
  );
  for (const arrival of ['hub', 'history']) {
    for (const hubText of ['我们是不是应该迁移到公司的repo里面?', '/fleet 我们是不是应该迁移到公司的repo里面?']) {
      const { ctx, reconcile, merge } = directHistoryFunctions({ normalizeUserTextForMatch });
      const user = replayRow('user', 'fleet-u1', 1, 10, hubText);
      const reply = { ...replayRow('assistant', 'fleet-a1', 2, 35, '不建议整体迁进公司 repo。', user.turnId), toolCallCount: 1 };
      const nativeUser = {
        ...replayEcho(user, 11),
        content: 'Fleet deployed: 我们是不是应该迁移到公司的repo里面?',
      };
      const nativeReply = replayEcho(reply, 34);
      const stored = [user, reply];
      const history = [nativeUser, nativeReply];
      ctx.state = { messages: arrival === 'history' ? [] : stored };
      const rows = reconcile(history, true);
      const merged = arrival === 'history' ? merge(rows, stored, directReplay) : merge(stored, rows, directReplay);
      assert.deepEqual(replayIds(merged), ['fleet-u1', 'fleet-a1'], `${arrival} / ${hubText}`);
    }
  }
  const { buildProjectContextBlock } = require('../src/lib/projects');
  const projectContext = buildProjectContextBlock({ name: 'Platform', primaryRepo: 'acme/platform', instructions: 'Private reference' });
  const withProjectContext = cleanNativeUserMessage({
    role: 'user',
    content: `Fleet deployed: ${projectContext}\n\n我们是不是应该迁移到公司的repo里面?`,
  }, true);
  assert.equal(withProjectContext.content, '我们是不是应该迁移到公司的repo里面?');
  const hubAuthored = cleanNativeUserMessage({ role: 'user', content: 'Fleet deployed: literal user text' }, false);
  assert.equal(hubAuthored.content, 'Fleet deployed: literal user text');
  const barePrefix = cleanNativeUserMessage({ role: 'user', content: 'Fleet deployed:   ' }, true);
  assert.equal(barePrefix.content, 'Fleet deployed:   ');
});

test('direct-chat steering replay keeps one reply on the steer for stored and legacy Hub rows', () => {
  for (const arrival of ['hub', 'history', 'mirror']) {
    for (const storedSteer of [false, true]) {
      const { ctx, reconcile, merge, order } = directHistoryFunctions();
      const root = replayRow('user', 'root', 1, 10, 'Check the logs');
      const steer = replayRow('user', 'steer', 2, 20, 'Check the worker too');
      const final = {
        ...replayRow('assistant', 'final', 3, 42, 'Done.', root.turnId), toolCallCount: 2,
        ...(storedSteer ? { steeredTurnIds: [steer.turnId] } : {}),
      };
      const queued = replayRow('user', 'queued', 4, 25, 'Next request');
      const distinct = { ...replayEcho(final, 44), messageId: 'distinct-final' };
      const stored = [root, steer, final, queued];
      // The parent prompt may already be outside the worker's bounded history page.
      const history = [replayEcho(steer, 21, { delivery: 'steering', interactionId: 'one' }),
        replayEcho(final, 40), replayEcho(queued, 43, { delivery: 'idle', interactionId: 'two' }), distinct];
      ctx.state = { messages: arrival === 'history' ? [] : stored };
      if (arrival === 'mirror') {
        ctx.state.messages = merge(stored, [{ ...history[1], _nativeHistory: true }], directReplay);
        assert.deepEqual(replayIds(ctx.state.messages), replayIds(stored), 'the standalone mirror already bound the reply ID');
      }
      const echoes = reconcile(history, true);
      ctx.state.messages = arrival === 'history' ? merge(echoes, stored, directReplay)
        : merge(ctx.state.messages, echoes, directReplay);
      ctx.state.messages = merge(ctx.state.messages, stored.map((row) => ({ ...row })), directReplay);
      ctx.state.messages = merge(ctx.state.messages, reconcile(history, true), directReplay);
      const { entries, roots } = order(ctx.state.messages, [], false, {});
      assert.deepEqual(replayIds(entries), ['root', 'steer', 'final', 'queued', 'distinct-final']);
      assert.equal(roots.get(entries[2]), steer.turnId);
      assert.equal(entries[2].toolCallCount, 2);
    }
  }
});

test('direct-chat interrupted identical resume prompts bind separately, with or without the terminal notice', () => {
  for (const nativeFirst of [false, true]) {
    for (const terminalVisible of [false, true]) {
      const { ctx, reconcile, merge } = directHistoryFunctions();
      const content = '【续跑提示】继续执行上一轮任务。';
      const first = replayRow('user', 'first', 1, 10, content);
      const stopped = { ...replayRow('system', 'interrupted', 2, 35, 'Interrupted', first.turnId), status: 'interrupted' };
      const second = replayRow('user', 'second', 3, 1900, content);
      const final = replayRow('assistant', 'resumed', 4, 1920, 'Resumed and finished.', second.turnId);
      const stored = [first, ...(terminalVisible ? [stopped] : []), second, final];
      ctx.state = { messages: nativeFirst ? [] : stored };
      const history = reconcile([replayEcho(first, 11), replayEcho(second, 1901), replayEcho(final, 1919)], true);
      const rows = nativeFirst ? merge(history, stored, directReplay) : merge(stored, history, directReplay);
      assert.deepEqual(replayIds(rows), replayIds(stored));
    }
  }
});

test('direct-chat legacy steering does not borrow a known different interaction', () => {
  const { ctx, reconcile, merge } = directHistoryFunctions();
  const root = replayRow('user', 'root', 1, 10, 'Check the logs');
  const steer = replayRow('user', 'steer', 2, 20, 'Check the worker too');
  const final = replayRow('assistant', 'final', 3, 42, 'Done.', root.turnId);
  const nativeRoot = replayRow('user', 'other', 0, 15, 'A separate local interaction');
  ctx.state = { messages: [root, steer, final] };
  const history = reconcile([replayEcho(nativeRoot, 15, { delivery: 'idle', interactionId: 'other' }),
    replayEcho(steer, 21, { delivery: 'steering', interactionId: 'other' }), replayEcho(final, 40)], true);
  assert.deepEqual(replayIds(merge(ctx.state.messages, history, directReplay)),
    ['root', 'native-other', 'steer', 'native-final', 'final']);
});

test('direct-chat replay keeps a queued prompt and its live trace together despite the earlier enqueue timestamp', () => {
  const { ctx, reconcile, merge, order } = directHistoryFunctions();
  const previous = replayRow('user', 'previous', 1, 10, 'Earlier request');
  const final = replayRow('assistant', 'final', 2, 40, 'Done', previous.turnId);
  const active = replayRow('user', 'queued', 3, 20, 'Queued request');
  const native = { role: 'user', messageId: 'unkeyed', content: 'Separate replayed prompt', createdAt: replayAt(30) };
  ctx.state = { messages: [previous, final, active] };
  const rows = merge(ctx.state.messages, reconcile([native], true), directReplay);
  assert.deepEqual(replayIds(rows), ['previous', 'unkeyed', 'final', 'queued']);
  const { entries, replyContexts } = order(rows,
    [{ turnId: active.turnId, traceStartedAt: Date.parse(replayAt(41)), text: '' }], false, {});
  assert.deepEqual(replayIds(entries), ['previous', 'unkeyed', 'final', 'queued', 'live']);
  assert.equal(replyContexts.get(entries[2]).messageId, previous.messageId);
  const before = { ...native, messageId: 'before-start', createdAt: replayAt(41) };
  const progress = { role: 'assistant', messageId: 'progress', content: 'Working.', createdAt: replayAt(43) };
  const lateReplay = merge(rows, reconcile([before, progress], true), directReplay);
  const stream = { turnId: active.turnId, traceStartedAt: Date.parse(replayAt(42)), text: '' };
  assert.deepEqual(replayIds(order(lateReplay, [stream], false, {}).entries),
    ['previous', 'unkeyed', 'final', 'before-start', 'queued', 'progress', 'live']);
});

test('real browser: issue-117 native history is idempotent and user actions stay clean', async () => {
  const { launchBrowser } = await import('../../scripts/ux-probe/browser.mjs');
  const { serveLocalSite, renderLocalState } = await import('../../scripts/ux-probe/local-site.mjs');
  const { sanitizeRelayText, stripSystemInjections } = await import('../../adapters/copilot-worker/src/sanitize.mjs');
  const browser = await launchBrowser();
  try {
    const site = await serveLocalSite();
    try {
      for (const [width, adapter, historyFirst] of [[360, 'copilot-cli', false], [1280, 'dsh', true]]) {
        const page = await browser.newPage({ viewport: { width, height: 900 }, serviceWorkers: 'block' });
        try {
          const prompt = 'Review these three files';
          const example = `Example:\n\n\`\`\`text\n${hostGitHubSuffix}\n\`\`\``;
          const files = ['alpha.txt', 'beta.txt', 'gamma.txt'];
          const attachments = files.map((filename) => ({ filename, url: `/files/${filename}` }));
          const quoted = { messageId: 'original', role: 'assistant', content: 'Original reply', seq: 1,
            createdAt: '2026-12-12T00:00:00Z' };
          const first = { messageId: 'hub-first', turnId: 'turn-first', role: 'user', content: prompt, seq: 2,
            attachments, replyToMessageId: quoted.messageId, createdAt: '2026-12-12T00:01:00Z' };
          const answer = { messageId: 'answer-first', turnId: first.turnId, role: 'assistant', content: 'Reviewed', seq: 3,
            createdAt: '2026-12-12T00:01:30Z' };
          const second = { ...first, messageId: 'hub-second', turnId: 'turn-second', seq: 4, replyToMessageId: '',
            attachments: [{ filename: 'delta.txt', url: '/files/delta.txt' }], createdAt: '2026-12-12T00:02:00Z' };
          const stored = [quoted, first, answer, second];
          const native = (messageId, content) => ({ messageId, role: 'user', content });
          const requests = [];
          await page.route('**/api/**', (route) => {
            const url = new URL(route.request().url());
            requests.push(`${route.request().method()} ${url.pathname}`);
            return route.fulfill({ json: url.pathname.endsWith('/messages') ? { messages: stored } : {} });
          });
          await page.addInitScript(() => {
            Object.defineProperty(navigator, 'clipboard', {
              value: { writeText: async (value) => { window.copiedText = value; } },
            });
          });
          await page.goto(site.url);
          await page.evaluate(renderLocalState, 'idle');
          await page.evaluate((adapter) => {
            const { state, renderMessages } = window.uxFixture;
            state.sessions[0].hostId = adapter === 'dsh' ? 'host-0' : 'host-1';
            state.messages = [];
            renderMessages();
          }, adapter);
          const replay = (messages) => page.evaluate((messages) => window.uxFixture.handleHubEvent({
            type: 'session.history', sessionId: 'chat', payload: { messages },
          }), messages);
          const load = () => page.evaluate(() => window.uxFixture.loadMessages('chat', { isPoll: true }));
          const earlier = { ...native('earlier-native-turn', prompt), createdAt: '2026-12-11T00:00:00Z' };
          const history = (suffix) => [
            native('native-1', prompt + (suffix ? `\n\n${suffix}` : '')),
            native('native-2', prompt),
          ];
          if (historyFirst) await replay([earlier, ...history(hostGitHubSuffix)]);
          await load();
          for (const suffix of [hostGitHubSuffix, '', hostGitHubSuffix]) {
            await replay([earlier, ...history(suffix)]);
            const rows = page.locator('#messages .msg-row');
            assert.deepEqual(await rows.evaluateAll((items) => items.map((item) => item.dataset.messageId)),
              [earlier, ...stored].map((item) => item.messageId), `${adapter}: ordered, distinct rows`);
            const firstRow = rows.nth(2);
            assert.deepEqual(await firstRow.locator('.attachment-link').evaluateAll((links) => links.map((link) => link.download)), files);
            assert.equal(await firstRow.locator('.msg-inline-quote-snippet').textContent(), quoted.content);
            assert.match(await rows.nth(4).textContent(), /delta\.txt/);
          }
          // DSH mirrors individual user/message events without a turn/seq; history
          // replays the same event.data.id. A new ID is not a replay of a bound row.
          const ws = (message) => page.evaluate((message) => window.uxFixture.handleHubEvent({
            type: 'session.message', sessionId: 'chat', hostId: window.uxFixture.state.sessions[0].hostId,
            turnId: '', payload: { message },
          }), message);
          const third = { ...native('native-3', prompt), createdAt: '2026-12-12T00:02:01Z' };
          const userIds = () => page.locator('#messages .msg-row[data-message-id]').evaluateAll((rows) =>
            rows.map((row) => row.dataset.messageId).filter((id) => !['original', 'answer-first'].includes(id)));
          const expected = [earlier.messageId, first.messageId, second.messageId, third.messageId];
          await ws(third);
          assert.deepEqual(await userIds(), expected, 'single WS event cannot steal an already bound native ID');
          // Only an explicit common turn may add another native ID to the same hub row.
          const alternate = { ...native('native-2-alternate', prompt), turnId: second.turnId };
          await replay([alternate]);
          await load();
          for (const id of ['native-2-alternate', 'native-2', 'native-3']) {
            await ws(id === third.messageId ? third : native(id, prompt));
            assert.deepEqual(await userIds(), expected, `incremental replay of ${id}`);
          }
          await replay([earlier, ...history(''), alternate, third]);
          assert.deepEqual(await userIds(), expected, 'history with both confirmed native IDs stays idempotent');
          await replay([native('standalone', `Native only\n\n${hostGitHubSuffix}`), native('example', example)]);
          const standalone = page.locator('[data-message-id="standalone"]');
          assert.equal(await standalone.locator('.msg-bubble').textContent(), 'Native only');
          await standalone.locator('.msg-action-copy').evaluate((button) => button.click());
          await page.waitForFunction(() => window.copiedText === 'Native only');
          await standalone.locator('.msg-action-reply').evaluate((button) => button.click());
          assert.equal(await page.evaluate(() => window.uxFixture.state.pendingReplyTo.snippet), 'Native only');
          assert.equal(await page.locator('[data-message-id="example"] .msg-bubble').textContent(), example);
          assert.equal(requests.filter((request) => !request.startsWith('GET ')).length, 0, 'replay must not send a turn');
          // A native echo may arrive after submit, before the API replaces the optimistic object.
          const submitted = 'Check once more';
          await page.route('**/api/sessions/chat/turns', async (route) => {
            await ws(native('submitted-native', historyFirst ? submitted : `${submitted}\n\n${scopedSuffix}`));
            const message = { ...native('submitted-hub', submitted), turnId: 'submitted-turn', seq: 5,
              createdAt: new Date().toISOString() };
            stored.push(message);
            if (historyFirst) await load(); // The API poll can also beat the submit receipt.
            await route.fulfill({ json: { turnId: message.turnId, message } });
          });
          await page.locator('#prompt-input').fill(submitted);
          await page.locator('#prompt-input').evaluate((input) => input.form.requestSubmit());
          await page.locator('[data-message-id="submitted-hub"]').waitFor();
          await ws(native('after-submit', submitted));
          await ws(native('submitted-native', submitted));
          assert.equal(await page.locator('[data-message-id="submitted-hub"]').count(), 1, 'poll and submit receipt agree');
          assert.equal(await page.locator('[data-message-id="after-submit"]').count(), 1, 'API receipt retains the optimistic binding');
          assert.equal(await page.locator('[data-message-id="submitted-native"]').count(), 0, 'original echo is still an alias');

          stored.splice(0, stored.length, first, answer);
          await page.reload(); // A new realm has no confirmed native IDs.
          await page.evaluate(renderLocalState, 'idle');
          await page.evaluate((hostId) => {
            window.uxFixture.state.sessions[0].hostId = hostId;
            window.uxFixture.state.messages = [];
          }, adapter === 'dsh' ? 'host-0' : 'host-1');
          await load();
          const cold = [{ ...native('N1', historyFirst ? prompt : `${prompt}\n\n${scopedSuffix}`), createdAt: first.createdAt },
            { ...native('N2', prompt), createdAt: '2026-12-12T00:01:32Z' }];
          const orderedIds = () => page.locator('#messages .msg-row[data-message-id]').evaluateAll((rows) =>
            rows.map((row) => row.dataset.messageId));
          assert.deepEqual(await orderedIds(), [first.messageId, answer.messageId]);
          for (let i = 0; i < 2; i++) {
            await replay(cold);
            assert.deepEqual(await orderedIds(), [first.messageId, answer.messageId, 'N2']);
          }
          await page.evaluate(() => Object.assign(window.uxFixture.state.messagePaging, { viewingOlder: true, hasNewer: false }));
          await replay([cold[0]]);
          assert.equal(await page.evaluate(() => window.uxFixture.state.messagePaging.hasNewer), false, 'known echo is on this page');
          await replay([native('offscreen', 'Another prompt')]);
          assert.equal(await page.evaluate(() => window.uxFixture.state.messagePaging.hasNewer), true, 'unknown message stays offscreen');
          await page.evaluate(() => { window.uxFixture.state.messagePaging.viewingOlder = false; });
          const raw = `\n\n${azureSuffix}`.replaceAll('\n', '\r\n');
          const cut = raw.indexOf('NEVER run az');
          const clippedPrompt = 'Q'.repeat(3000 - cut);
          await replay([native('clipped', stripSystemInjections(sanitizeRelayText(clippedPrompt + raw, 3000)))]);
          assert.equal(await page.locator('[data-message-id="clipped"] .msg-bubble').textContent(), clippedPrompt);
        } finally {
          await page.close();
        }
      }
    } finally {
      await site.close();
    }
  } finally {
    await browser.close();
  }
});

test('loadMessages does not re-arm session syncing indicator on background fallback polls', () => {
  const start = source.indexOf('      const recentUserTurn = Boolean(');
  const end = source.indexOf('      } else {', start);
  assert.ok(start > 0 && end > start, 'expected recentUserTurn branch in web/app.js');
  const branch = source.slice(start, end);
  assert.match(branch, /if\s*\(!isPoll\s*&&\s*data\.liveSyncRequested\)/,
    'fallback polls must not reset the 12s setSessionSyncing timer');
});

test('direct tool-only turns project one disclosure per evidenced user without a live or final text row', async () => {
  const prompt = (turnId, seq) => ({ role: 'user', messageId: `u-${turnId}`, turnId, seq, content: 'Go' });
  const receipt = (turnId, label, count) => ({ role: 'assistant', messageId: `m-${turnId}`, turnId, content: '',
    toolCallCount: count, toolEvents: [{ label, ordinal: count, revision: 3, status: 'success', at: 1000 }] });
  const a = prompt('a', 1), b = prompt('b', 2);
  const history = [receipt('no-prompt', 'unowned', 7), a, receipt('a', 'read', 2),
    receipt('sub', 'check', 1), b, receipt('unknown', 'foreign', 8), receipt('b', 'list', 3)];
  history[3].replyToTurnId = 'a';
  const entries = attachCompletedTraces(history, [], { directHistory: true });
  const traces = Array.from(entries.filter((m) => m._completedExecutionTrace), (m) => [m._traceAnchorMessage.messageId,
    m._completedExecutionTrace.totalCount, Array.from(m._completedExecutionTrace.tools, (s) => s.label).sort()]);
  assert.deepEqual(traces, [['u-a', 3, ['check', 'read']], ['u-b', 3, ['list']]]);
  const native = (msg, second) => ({ ...msg, _nativeHistory: true, createdAt: new Date(second * 1000).toISOString() });
  const older = native({ role: 'user', messageId: 'native-user', content: 'Earlier prompt' }, 1);
  const nativeSegment = [native(receipt('orphan', 'orphan', 4), 0), older, native(receipt('native-sub', 'read', 7), 2),
    native({ ...receipt('other', 'foreign', 8), replyToTurnId: 'missing' }, 3), native(b, 5)];
  const segmented = attachCompletedTraces(nativeSegment, [], { directHistory: true }).filter((m) => m._completedExecutionTrace);
  assert.deepEqual(Array.from(segmented, (m) => [m._traceAnchorMessage.messageId, m._completedExecutionTrace.totalCount]),
    [['native-user', 7]], 'pure native tool segment between two users does not need a visible assistant');
  const { messages } = await loadToolOnlyTimeline('host-1');
  const projected = attachCompletedTraces(messages, [], { directHistory: true });
  assert.deepEqual(Array.from(projected.filter((m) => m._completedExecutionTrace), (m) =>
    [m._traceAnchorMessage.messageId, m._completedExecutionTrace.totalCount, m._completedExecutionTrace.tools[0].label]),
  [['u-one', 5, 'step-one'], ['u-two', 2, 'step-two']]);
});

async function loadToolOnlyTimeline(hostId) {
  const { handleAppendMessage, handleListMessages } = require('../src/functions/sessions');
  const { MemoryStore, resetStoreForTest } = require('../src/lib/store');
  const { buildSessionCookie, signSessionToken } = require('../src/lib/auth');
  const keys = ['HUB_SESSION_SECRET', 'HUB_MEMBERS_JSON', 'HUB_HOST_TOKENS_JSON', 'WEB_PUBSUB_CONNECTION_STRING'];
  const previous = keys.map((key) => [key, process.env[key]]);
  const store = new MemoryStore();
  resetStoreForTest(store);
  try {
    process.env.HUB_SESSION_SECRET = 'fixture-local-session-signing-key';
    process.env.HUB_MEMBERS_JSON = JSON.stringify([{ memberId: 'owner', role: 'owner', allowedHosts: ['*'] }]);
    process.env.HUB_HOST_TOKENS_JSON = JSON.stringify({ [hostId]: 'fixture-token' });
    delete process.env.WEB_PUBSUB_CONNECTION_STRING;
    const params = { sessionId: 'chat' };
    await store.createSession({ ...params, memberId: 'owner', hostId });
    for (const [turnId, count] of [['one', 5], ['orphan', 8], ['two', 2]]) {
      if (turnId !== 'orphan') await store.appendMessage('chat', { messageId: `u-${turnId}`, turnId, role: 'user', content: turnId });
      const saved = await handleAppendMessage({ params, headers: { authorization: 'Bearer fixture-token', 'x-hub-host-id': hostId },
        async json() { return { role: 'assistant', turnId, content: '', toolCallCount: count, toolEvents: [
          { label: `step-${turnId}`, revision: 3, ordinal: count, status: 'success', at: 1000 },
        ] }; } });
      assert.equal(saved.status, 201);
    }
    const cookie = buildSessionCookie(signSessionToken('owner'), { secure: false }).split(';')[0];
    const list = await handleListMessages({ params, headers: { cookie } });
    assert.equal(list.status, 200);
    return list.jsonBody;
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetStoreForTest(null);
  }
}

test('real browser: direct chat replay stays before the live turn and groups tool-only fragments', async () => {
  const { launchBrowser } = await import('../../scripts/ux-probe/browser.mjs');
  const { serveLocalSite, renderLocalState } = await import('../../scripts/ux-probe/local-site.mjs');
  const browser = await launchBrowser();
  try {
    const site = await serveLocalSite();
    try {
      for (const [width, hostId, liveToolCount] of [[360, 'host-1', 0], [1280, 'host-0', 1]]) {
        const page = await browser.newPage({ viewport: { width, height: 900 }, serviceWorkers: 'block' });
        try {
          const at = (offset) => new Date(Date.UTC(2026, 0, 1, 0, 0, offset)).toISOString();
          const prompt = { role: 'user', messageId: 'hub-prompt', turnId: 'live', seq: 2,
            content: 'Has the simulated trade started?\nPlease check.', createdAt: at(10) };
          const prior = { messageId: 'prior', role: 'assistant', content: 'An earlier turn.', seq: 1, createdAt: at(1) };
          const nativeUser = { role: 'user', messageId: 'native-prompt', createdAt: at(11),
            content: `${prompt.content}\n\n${azureSuffix}\n\n${windowsGitHubSuffix}`.replace(/\n/g, '\r\n') };
          const progress = { role: 'assistant', messageId: 'progress', content: 'I will check.', createdAt: at(26) };
          const fragments = Array.from({ length: 11 }, (_, i) => ({
            role: 'assistant', messageId: `fragment-${i}`, turnId: `subturn-${i}`, content: ' ',
            toolCallCount: 2, createdAt: at(12 + i),
          }));
          const olderPrompt = { role: 'user', messageId: 'older-prompt', createdAt: at(3), content: 'A separate turn.' };
          const olderFragment = { ...fragments[0], messageId: 'different-fragment', turnId: 'different-turn',
            toolCallCount: 7, createdAt: at(4) };
          const finish = { role: 'assistant', messageId: 'final', turnId: 'live', content: 'The trade is active.',
            seq: 3, toolCallCount: liveToolCount, createdAt: at(30) };
          let stored = [prior, prompt];
          await page.route('**/api/**', (route) => route.fulfill({
            json: new URL(route.request().url()).pathname.endsWith('/messages') ? { messages: stored } : {},
          }));
          await page.goto(site.url);
          await page.evaluate(renderLocalState, 'idle');
          await page.evaluate((hostId) => {
            const { state, renderMessages } = window.uxFixture;
            state.sessions[0].hostId = hostId;
            state.messages = [];
            renderMessages();
          }, hostId);
          const emit = (type, payload, turnId, ts) => page.evaluate((env) => window.uxFixture.handleHubEvent(env),
            { type, payload, turnId, ts, sessionId: 'chat', hostId });
          const load = () => page.evaluate(() => window.uxFixture.loadMessages('chat', { isPoll: true }));
          const rows = () => page.locator('#messages > .msg-row').evaluateAll((items) => items.map((el) =>
            el.dataset.messageId || (el.dataset.liveSingleStream ? 'live' : el.dataset.completedTraceTurnId ? 'trace' : 'pending')));
          const trace = page.locator('#messages details.activity-trace');
          const step = (label) => ({ label, ordinal: 1, revision: 1, status: 'success' });
          await page.evaluate(() => { window.uxFixture.state.syncingSessionState = true; });
          await emit('session.message', { message: nativeUser });
          await load();
          assert.deepEqual(await rows(), ['prior', 'hub-prompt', 'pending'], 'WS mirror and API refresh converge on one user row');
          const snapshot = { active: true, traceRevision: liveToolCount, totalCount: liveToolCount,
            traceStartedAt: Date.parse(at(28)), tools: liveToolCount ? [step('live step')] : [] };
          await emit('turn.state', snapshot, 'live', at(28));
          const live = page.locator('[data-live-single-stream]');
          const liveRow = await live.elementHandle();
          if (liveToolCount) await live.locator('summary').click();
          for (const fragment of fragments) {
            await emit('turn.done', { length: 0, traceRevision: 1, totalCount: 2,
              tools: [step(fragment.turnId)] }, fragment.turnId, fragment.createdAt);
          }
          const replay = [olderPrompt, olderFragment, nativeUser, ...fragments, progress];
          const expectedTitles = ['执行轨迹（累计 7 次）', `执行轨迹（累计 ${22 + liveToolCount} 次）`];
          await emit('session.message', { message: progress });
          for (let i = 0; i < 2; i++) {
            await emit('session.history', { messages: replay });
            if (!i && !liveToolCount) await live.locator('summary').click();
            assert.deepEqual(await rows(), ['prior', 'older-prompt', 'trace', 'hub-prompt', 'progress', 'live']);
            assert.ok(await liveRow.evaluate((el) => el.isConnected && el.querySelector('details').open));
            assert.deepEqual(await trace.evaluateAll((items) => items.map((item) => item.title)), expectedTitles);
            assert.deepEqual(await live.locator('.trace-step-text').allTextContents(),
              [...fragments.map((fragment) => fragment.turnId), ...(liveToolCount ? ['live step'] : [])]
                .map((label) => `${label} · 成功`));
          }
          if (!liveToolCount) await emit('turn.delta', { delta: finish.content }, 'live', at(29));
          stored = [prior, prompt, finish];
          await load();
          await emit('session.history', { messages: [...replay, { role: 'assistant', messageId: 'native-final',
            content: finish.content, createdAt: at(29) }] });
          assert.deepEqual(await rows(), ['prior', 'older-prompt', 'trace', 'hub-prompt', 'progress', 'final']);
          assert.deepEqual(await trace.evaluateAll((items) => items.map((item) => item.title)), expectedTitles);
          assert.equal(await trace.last().locator('..').locator('li').count(), fragments.length + liveToolCount);
          assert.ok(await liveRow.evaluate((el) => el.isConnected), 'evidenced native fragments retain the live process row');
          assert.ok(await trace.last().evaluate((el) => el.open), 'the completed trace retains the live disclosure');
          assert.ok((await page.locator('#messages').textContent()).includes(prompt.content));
          assert.doesNotMatch(await page.locator('#messages').textContent(), /HOST (?:AZURE|GITHUB) task context|CONFIG_DIR/i);
          await liveRow.dispose();

          // Full browser reload, with the actual host-completion → member messages response.
          const listed = await loadToolOnlyTimeline(hostId);
          await page.route('**/api/sessions/chat/messages**', (route) => route.fulfill({ json: listed }));
          await page.reload();
          await page.evaluate(renderLocalState, 'idle');
          await page.evaluate(() => { window.uxFixture.state.messages = []; });
          await load();
          assert.deepEqual(await rows(), ['u-one', 'trace', 'u-two', 'trace']);
          assert.deepEqual(await trace.evaluateAll((items) => items.map((item) => item.title)), ['执行轨迹（累计 5 次）', '执行轨迹（累计 2 次）']);
          for (const [index, turnId] of ['one', 'two'].entries()) {
            const disclosure = trace.nth(index);
            await disclosure.locator('summary').click();
            assert.ok(await disclosure.evaluate((node) => node.open));
            assert.deepEqual(await disclosure.locator('..').locator('.trace-step-text').allTextContents(), [`step-${turnId} · 成功`]);
          }
        } finally {
          await page.close();
        }
      }
      assert.deepEqual(site.unexpected, []);
    } finally {
      await site.close();
    }
  } finally {
    await browser.close();
  }
});

// 2026-12-12: native disclosure state and DOM identity are independent of message data.
// Contracts: https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/details
// https://developer.mozilla.org/en-US/docs/Web/API/Node/insertBefore
// Guardrails below cover queued toggle capture, stable keys, and unchanged-node reuse.
test('message signatures detect equal-length edits and attachment/metadata changes', () => {
  const start = source.indexOf('  function computeMessagesRenderSignature(');
  const end = source.indexOf('\n  function captureMessageDetails(', start);
  const context = vm.createContext({});
  vm.runInContext(source.slice(start, end), context);
  const signature = context.computeMessagesRenderSignature;
  const original = [{ messageId: 'm', content: 'abc', attachments: [{ url: '/a' }], senderName: 'A' }];
  assert.equal(signature(original), signature(structuredClone(original)));
  for (const edit of [
    { content: 'xyz' },
    { attachments: [{ url: '/b' }] },
    { senderName: 'B' },
    { superMasterRun: { runId: 'r', checkedCount: 2 } },
  ]) {
    assert.notEqual(signature(original), signature([{ ...original[0], ...edit }]));
  }
});

function loadTimelineOrder({ isTurnTerminalMessage = () => false } = {}) {
  const start = source.indexOf('  function backgroundTurnSource(');
  const end = source.indexOf('  function renderLiveTurnContent(', start);
  const orderStart = source.indexOf('  function coveredAssistantProgress(');
  const orderEnd = source.indexOf('  function updateLiveStreamRowInPlace(', orderStart);
  const readTime = source.indexOf('  function getMessageTimestampMs(');
  return vm.runInNewContext(`${directHistorySource}\n${source.slice(start, end)}\n${source.slice(orderStart, orderEnd)}
    ${source.slice(readTime, source.indexOf('  function mergeMessages(', readTime))}
    const { orderDirectHistoryBySequence } = window.HubDirectHistory({ getMessageTimestampMs });
    orderChatMessages`, {
    window: {},
    isTurnTerminalMessage,
    normalizeAssistantTextForMatch: (t) => String(t || '').trim(),
  });
}

test('direct live turns stay at the bottom and label only evidenced sources', () => {
  const order = loadTimelineOrder();
  const oldestAt = 1767225600000;
  const root = 't_1767225590000_1234abcd';
  const page = { hasMore: true };
  const newest = { messageId: 'newer', role: 'user', turnId: 'recent', content: 'Latest', createdAt: new Date(oldestAt).toISOString() };
  const older = { ...newest, messageId: 'older', turnId: root, createdAt: new Date(oldestAt - 9999).toISOString() };
  const entries = (turnId, { messages = [newest], inRoom = false, replyToTurnId, paging = page,
    queued, steeredTurnIds } = {}) =>
    order(messages, [{ turnId, replyToTurnId, queued, steeredTurnIds }], inRoom, paging).entries;
  const label = (turnId, options) => entries(turnId, options).at(-1)._liveTurnAnchor.sourceLabel;

  const anchored = entries(root, { messages: [older, newest] });
  assert.equal(anchored[0], older);
  assert.equal(anchored[1], newest);
  assert.equal(anchored[2]._liveTurnAnchor.sourceLabel, '');
  const room = entries('room-turn', { messages: [older, newest], inRoom: true, replyToTurnId: root });
  assert.equal(room[1]._liveTurnAnchor.stream.turnId, 'room-turn');
  assert.equal(room[2], newest);
  const roomReply = { messageId: 'room-reply', turnId: 'room-turn', role: 'assistant', replyToTurnId: root };
  assert.deepEqual(Array.from(order([older, newest, roomReply], [], true, {}).entries), [older, roomReply, newest]);
  for (const turnId of ['t_followup_a1b2', 't_followup_batch_a1b2']) {
    assert.equal(label(turnId), '后台自动跟进');
  }
  assert.equal(label('t_triage_handback_a1b2'), '后台分诊接管');
  assert.equal(label('t_native_wake_a1b2'), '后台上下文恢复');
  for (const turnId of ['t_sm_triage_a1b2', 't_sm_verify_a1b2', 't_verify_a1b2']) {
    assert.equal(label(turnId), '后台自动处理');
  }
  assert.equal(label(root), '较早消息触发');
  assert.equal(label('room-turn', { inRoom: true, replyToTurnId: root }), '较早消息触发');
  const queuedRoot = 't_q_0123456789abcdef01234567';
  assert.equal(label(queuedRoot, { queued: true }), '来源暂不明确', 'a queued turn has not started yet');
  assert.equal(label(queuedRoot), '本轮提问尚未同步', 'a running queued prompt can arrive after its live event');
  assert.equal(label('room-turn', { inRoom: true, replyToTurnId: queuedRoot }), '来源暂不明确',
    'a known room root alone does not establish which page contains it');
  assert.equal(label(root, { paging: {} }), '本轮提问尚未同步');
  assert.equal(label('t_1767225610000_1234abcd'), '本轮提问尚未同步', 'a new send is not from an older page');
  assert.equal(label(newest.turnId, { steeredTurnIds: [queuedRoot] }), '本轮提问尚未同步',
    'the old prompt is not an anchor for a newer steer whose prompt is missing');
  assert.equal(label('app_hub-'.padEnd(40, 'a')), '来源暂不明确', 'native streams have no known Hub prompt');
  assert.equal(label('room-turn', { inRoom: true }), '来源暂不明确', 'a room turn without a root is not a known prompt');
});

test('direct replies keep their stored sequence and reference only intervened prompts', () => {
  const order = loadTimelineOrder();
  const user = { messageId: 'human', role: 'user', turnId: 'human-turn', seq: 1, content: 'Check the release' };
  const callback = { messageId: 'background', role: 'assistant', turnId: 't_followup_first', seq: 2, content: 'Callback finished' };
  const peer = { messageId: 'peer', role: 'peer_agent', seq: 3, content: 'Cross-session update' };
  const reply = { messageId: 'reply', role: 'assistant', turnId: user.turnId, seq: 4, content: 'Release checked' };
  const history = order([user, callback, peer, reply], [], false, {});
  assert.deepEqual(Array.from(history.entries, (row) => row.messageId), ['human', 'background', 'peer', 'reply']);
  assert.equal(history.roots.get(reply), user.turnId, 'Copy Turn still owns the separated reply');
  assert.equal(history.replyContexts.get(reply).messageId, user.messageId);
  assert.equal(history.replyContexts.get(callback).sourceLabel, '后台自动跟进');
  assert.equal(order([user, { role: 'system', hidden: true }, reply], [], false, {}).replyContexts.has(reply), false);
  const live = order([user, callback, peer], [{ turnId: user.turnId, text: '' }], false, {}).entries.at(-1)._liveTurnAnchor;
  assert.equal(live.promptMessageId, user.messageId);
  assert.equal(live.promptContext, user.content);
});

test('steer acknowledgments and snapshots use revision order, not stream timestamps', () => {
  const start = source.indexOf('  function observeLiveTurn(');
  const end = source.indexOf('  function handleRoomStreamText(', start);
  const observe = vm.runInNewContext(`${source.slice(start, end)}\nobserveLiveTurn`, { executionStepAt: (ts) => ts });
  let stream = {};
  const apply = (event) => { stream = { ...stream, ...observe(stream, event) }; };
  const first = { steeredTurnId: 'first', steerRevision: 1, steeredTurnIds: ['first'] };
  apply({ type: 'turn.tool', ts: 10, payload: first });
  apply({ type: 'turn.delta', ts: 30 });
  apply({ type: 'turn.tool', ts: 20, payload: {
    steeredTurnId: 'second', steerRevision: 2, steeredTurnIds: ['first', 'second'],
  } });
  apply({ type: 'turn.state', ts: 20, payload: first });
  apply({ type: 'turn.tool', ts: 20, payload: first });
  assert.deepEqual(Array.from(stream.steeredTurnIds), ['first', 'second']);
  stream = { steeredTurnIds: ['first', 'second'] };
  apply({ type: 'turn.tool', ts: 20, payload: { steeredTurnId: 'first' } });
  assert.deepEqual(Array.from(stream.steeredTurnIds), ['first', 'second'], 'older adapters still deduplicate acknowledgments');
});

test('real browser: late persisted steer prompt anchors the same direct live row without another bubble', async () => {
  const { launchBrowser } = await import('../../scripts/ux-probe/browser.mjs');
  const { serveLocalSite, renderLocalState } = await import('../../scripts/ux-probe/local-site.mjs');
  const site = await serveLocalSite();
  const browser = await launchBrowser();
  try {
    for (const width of [360, 1280]) {
      const page = await browser.newPage({ viewport: { width, height: 900 }, serviceWorkers: 'block' });
      try {
        const original = 't_q_aaaaaaaaaaaaaaaaaaaaaaaa';
        const steer = 't_q_bbbbbbbbbbbbbbbbbbbbbbbb';
        const at = (offset) => new Date(Date.UTC(2026, 0, 1, 0, 0, offset)).toISOString();
        const user = { role: 'user', messageId: 'steer-user', turnId: steer, seq: 2, content: 'Steered prompt', createdAt: at(10) };
        const prior = { role: 'assistant', messageId: 'previous-reply', seq: 1, content: 'Previous reply', createdAt: at(1) };
        const native = { role: 'user', messageId: 'native-steer', content: user.content, createdAt: at(11) };
        let messages = [prior];
        await page.route('**/api/sessions/chat/queue', (route) =>
          route.fulfill({ json: { sessionId: 'chat', queuedTurns: [], queueVersion: 1 } }));
        await page.route('**/api/sessions/chat/messages**', (route) => route.fulfill({ json: { messages } }));
        await page.goto(site.url);
        await page.evaluate(renderLocalState, 'idle');
        await page.evaluate(() => { window.uxFixture.state.messages = []; });
        const load = () => page.evaluate(() => window.uxFixture.loadMessages('chat', { isPoll: true }));
        await load();
        const emit = (type, payload, ts) => page.evaluate((env) => window.uxFixture.handleHubEvent(env),
          { type, payload, ts, turnId: original, hostId: 'host-0', sessionId: 'chat' });
        await emit('turn.state', { active: true, steerRevision: 1, steeredTurnIds: [steer], traceStartedAt: Date.parse(at(5)),
          traceRevision: 1, totalCount: 1, tools: [{ ordinal: 1, revision: 1, status: 'running', label: 'Reading' }] }, at(12));
        const live = page.locator('[data-live-single-stream]');
        const status = live.getByRole('status');
        await status.filter({ hasText: '本轮提问尚未同步' }).waitFor();
        assert.equal(await page.locator('#messages .msg-user').count(), 0, 'no synthetic prompt bubble');
        const row = await live.elementHandle();
        await live.locator('summary').click();
        await emit('session.history', { messages: [native] }, at(13));
        messages = [prior, user];
        await load();
        await emit('session.history', { messages: [native] }, at(14));
        assert.equal(await page.locator('#messages').getByText(user.content, { exact: true }).count(), 1);
        assert.doesNotMatch(await status.textContent(), /本轮提问尚未同步/);
        assert.ok(await row.evaluate((node) => node.isConnected && node.querySelector('details').open
          && node.previousElementSibling?.dataset.messageId === 'steer-user'
          && document.documentElement.scrollWidth <= innerWidth));
        await row.dispose();
      } finally {
        await page.close();
      }
    }
    assert.deepEqual(site.unexpected, []);
  } finally {
    await browser.close();
    await site.close();
  }
});

test('live wait labels distinguish approval, active tools, host handoff and a measured gap in progress', () => {
  const start = source.indexOf('  function liveTurnStatus(');
  const end = source.indexOf('  function updateLiveTurnStatus(', start);
  const state = { pendingApproval: { turnId: 'approved' } };
  const status = vm.runInNewContext(`${source.slice(start, end)}\nliveTurnStatus`, { state });
  assert.equal(status({ awaiting: true, handoff: true }, { online: true }), '交接请求已提交，等待新宿主机接手…');
  assert.equal(status({ turnId: 'approved', lastProgressAt: 1000 }, {}, 50000), '等待审批');
  const quiet = { turnId: 'waiting', lastProgressAt: 1000 };
  assert.equal(status({ ...quiet, tools: [{ status: 'running' }], totalCount: 1 }, {}, 50000), '进行中 · 1 项运行中');
  assert.equal(status(quiet, {}, 30999), '进行中');
  assert.equal(status(quiet, {}, 31000), '等待模型继续输出…');
});

test('real browser: recovery resolves in place and reports evidence-based waits at desktop and mobile widths', async () => {
  const { launchBrowser } = await import('../../scripts/ux-probe/browser.mjs');
  const { serveLocalSite, renderLocalState } = await import('../../scripts/ux-probe/local-site.mjs');
  const site = await serveLocalSite();
  const browser = await launchBrowser();
  try {
    for (const [width, resolvedAction, alreadyResolved] of [[1280, 'resumed', false], [360, 'skipped', true], [390, 'skipped', false]]) {
      const page = await browser.newPage({ viewport: { width, height: 900 }, serviceWorkers: 'block' });
      try {
        const turnId = 'interrupted';
        const paused = { interruptedTurnId: turnId, paused: true, reason: 'mid_turn', canResume: true };
        const receipt = { role: 'system', status: 'failed', turnId, messageId: 'failed', recoveryMeta: paused, content: '上一回合中断' };
        const resolution = { turnId, resolvedAction, resolvedAt: new Date().toISOString() };
        const pending = { id: 'later', prompt: 'Later', attachments: [] };
        let snapshot = { sessionId: 'chat', queueVersion: 1, queuePaused: paused, queuedTurns: [pending], recoveryResolutions: [] };
        let persisted = receipt;
        let response = null;
        await page.route('**/api/sessions/chat/queue/recover', (route) => {
          response = route.request().postDataJSON();
          snapshot = { ...snapshot, queueVersion: 2, queuePaused: null, recoveryResolutions: [resolution],
            queuedTurns: resolvedAction === 'resumed' ? [{ ...pending, recoverOfTurnId: turnId }] : [] };
          return route.fulfill({ json: { ...snapshot, recoveryResult: { ...resolution, alreadyResolved } } });
        });
        await page.route('**/api/sessions/chat/queue', (route) => route.fulfill({ json: snapshot }));
        await page.route('**/api/sessions/chat/messages**', (route) =>
          route.fulfill({ json: { messages: [persisted], queueSnapshot: snapshot } }));
        const open = async () => {
          await page.goto(site.url);
          await page.evaluate(renderLocalState, 'idle');
          await page.evaluate(() => window.uxFixture.loadMessages('chat', { isPoll: true }));
        };
        const row = page.locator('.system-event-row').filter({ hasText: receipt.content });
        const badge = row.getByText(resolvedAction === 'resumed' ? '已续跑' : '已跳过', { exact: true });
        await open();
        if (resolvedAction === 'resumed') await page.evaluate(() => {
          window.uxFixture.state.sessionStreams.set('chat', { turnId: 'active', tools: [], text: '', startedAt: Date.now() });
        });
        const skip = width === 390;
        await row.getByRole('button', { name: skip ? '跳过并继续后续队列' : '继续刚才那条' }).click();
        assert.deepEqual(response, { action: skip ? 'skip_and_continue' : 'resume_interrupted', turnId });
        await badge.waitFor({ timeout: 3000 });
        assert.equal(await page.locator('[data-queue-recover]').count(), 0);
        const feedback = alreadyResolved ? '这条消息已跳过，无需再次操作。'
          : skip ? '已跳过这条消息，后续队列可继续。' : '续跑已加入队列，等待当前回合结束。';
        await page.getByText(feedback, { exact: true }).waitFor({ timeout: 3000 });
        if (skip) {
          snapshot = { ...snapshot, recoveryResolutions: [] };
          persisted = { ...receipt, recoveryMeta: { ...paused, ...resolution, canResume: false, paused: false } };
        }
        await open();
        await badge.waitFor({ timeout: 3000 });
        assert.equal(await row.getByRole('button').count(), 0);

        await page.evaluate(() => {
          const { state, handleHubEvent } = window.uxFixture;
          state.hosts[0].online = false;
          state.messages.push({ messageId: 'new-user', turnId: 'new', role: 'user', content: '续跑提示' });
          handleHubEvent({ type: 'session.queue.updated', sessionId: 'chat', payload: {
            sessionId: 'chat', queueVersion: 3, queuedTurns: [],
            recoveryHandoff: { turnId: 'new', hostId: 'host-0', createdAt: new Date().toISOString() },
          } });
          window.advanceRecoveryFixture = () => {
            state.hosts[0].online = true;
            handleHubEvent({ type: 'turn.tool', sessionId: 'chat', hostId: 'host-0', turnId: 'new',
              ts: new Date(Date.now() - 32000).toISOString(), payload: { label: '正在思考并规划下一步…' } });
          };
        });
        const activity = page.locator('[data-live-stream-status]');
        await activity.getByRole('status').filter({ hasText: '宿主机离线，等待重连…' }).waitFor({ timeout: 3000 });
        await page.evaluate(() => window.advanceRecoveryFixture());
        await activity.getByRole('status').filter({ hasText: '等待模型继续输出…' }).waitFor({ timeout: 3000 });
        assert.match(await activity.locator('[data-live-wait-duration]').textContent(), /^至少 \d+s$/);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${width}px has no horizontal overflow`);
      } finally {
        await page.close();
      }
    }
    assert.deepEqual(site.unexpected, []);
  } finally {
    await browser.close();
    await site.close();
  }
});

test('real browser: completed replies stay visible while persisted history is delayed', { timeout: 45000 }, async (t) => {
  const { launchBrowser } = await import('../../scripts/ux-probe/browser.mjs');
  const { serveLocalSite, renderLocalState } = await import('../../scripts/ux-probe/local-site.mjs');
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const site = await serveLocalSite();
  t.after(() => site.close());
  for (const [mode, width, withTools] of [
    ['direct', 360, true], ['super-master', 1280, true], ['room', 390, true],
    ['direct', 360, false], ['room', 390, false],
  ]) {
    await t.test(`${mode} ${withTools ? 'with tools' : 'without tools'}`, async () => {
      const page = await browser.newPage({ viewport: { width, height: 900 }, serviceWorkers: 'block' });
      try {
        const reply = 'Answer that must stay visible';
        const turnId = `${mode}-turn`;
        const root = mode === 'room' ? 'root-turn' : turnId;
        const hostId = mode === 'direct' ? 'host-0' : 'host-1';
        const participantId = mode === 'room' ? 'room-participant' : undefined;
        const prompt = { role: 'user', turnId: root, messageId: 'prompt', content: 'Please answer', seq: 1 };
        const saved = { role: 'assistant', turnId, messageId: 'stored-reply', content: reply, seq: 2,
          toolCallCount: Number(withTools),
          ...(participantId ? { senderId: participantId, replyToTurnId: root } : {}) };
        let requestStarted;
        const requested = new Promise((resolve) => { requestStarted = resolve; });
        const persisted = Promise.withResolvers();
        await page.route('**/api/**', (route) => route.fulfill({ json: {} }));
        await page.route('**/api/sessions/chat/messages?limit=60', async (route) => {
          requestStarted();
          await Promise.all([persisted.promise, new Promise((resolve) => setTimeout(resolve, 550))]);
          await route.fulfill({ json: { messages: [prompt, saved] } });
        });
        await page.goto(site.url);
        await page.evaluate(renderLocalState, 'idle');
        await page.evaluate(({ mode, reply, turnId, root, prompt, hostId, participantId, withTools }) => {
          const { state, handleHubEvent, renderMessages } = window.uxFixture;
          Object.assign(state.sessions[0], { kind: mode === 'room' ? 'room' : 'direct',
            isSuperMaster: mode === 'super-master', hostId, participants: [participantId || hostId],
            turnRoots: { [turnId]: root } });
          state.selectedHostId = hostId;
          state.messages = [prompt];
          const event = (type, payload) => handleHubEvent({
            type, sessionId: 'chat', turnId, hostId, ts: new Date().toISOString(), payload: { participantId, ...payload },
          });
          event('turn.delta', { delta: reply });
          if (withTools) {
            event('turn.tool', { label: 'Reading evidence', traceRevision: 1, totalCount: 1,
              step: { ordinal: 1, revision: 1, label: 'Reading evidence' } });
          }
          renderMessages();
          if (withTools) document.querySelector('.activity-trace').open = true;
          const check = () => [...document.querySelectorAll('.msg-row.assistant .msg-bubble')].filter((bubble) =>
            bubble.textContent.trim() === reply && bubble.checkVisibility()).length === 1;
          window.replyHandoffGaps = [];
          const observe = (phase) => { if (!check()) window.replyHandoffGaps.push(phase); };
          const observer = new MutationObserver(() => observe('DOM update'));
          observer.observe(document.getElementById('messages'), { childList: true, subtree: true, characterData: true });
          observe('streaming');
          event('turn.done', { length: reply.length, traceRevision: Number(withTools), totalCount: Number(withTools) });
          observe('turn.done');
          window.stopReplyHandoffObservation = () => observer.disconnect();
        }, { mode, reply, turnId, root, prompt, hostId, participantId, withTools });
        await requested;
        assert.deepEqual(await page.evaluate(() => window.replyHandoffGaps), [], 'reply is present before history returns');
        const card = page.locator('#messages .live-process-card');
        assert.equal(await card.count(), Number(withTools), 'completed card requires execution evidence');
        assert.equal(await page.locator('[data-live-single-stream], [data-live-room-stream-turn-id]').count(), 0);
        assert.ok(await page.locator('#stop-btn').isHidden(), 'stop control clears before history returns');
        assert.ok(await page.getByRole('button', { name: '发送', exact: true }).isVisible(),
          'send control returns before history returns');
        persisted.resolve();
        await page.locator('[data-message-id="stored-reply"]').waitFor({ state: 'visible' });
        assert.equal(await page.locator('.msg-row.assistant .msg-bubble').getByText(reply, { exact: true }).count(), 1);
        assert.equal(await card.count(), Number(withTools), 'persisted handoff keeps the same card eligibility');
        if (withTools) {
          assert.equal(await page.locator('[data-message-id="stored-reply"]').evaluate((row) =>
            row.dataset.completedTraceTurnId), turnId);
          const trace = card.locator('details');
          assert.ok(await trace.evaluate((details) => details.open), 'execution trace stays expanded');
          assert.match(await card.innerText(), /Reading evidence/);
        }
        assert.deepEqual(await page.evaluate(() => {
          window.stopReplyHandoffObservation();
          return window.replyHandoffGaps;
        }), [], 'reply is visible exactly once throughout the handoff');
      } finally {
        await page.close();
      }
    });
  }
  assert.deepEqual(site.unexpected, []);
});

test('real browser: live activity announces its source without moving or clipping the row', async () => {
  const { launchBrowser } = await import('../../scripts/ux-probe/browser.mjs');
  const { serveLocalSite, renderLocalState } = await import('../../scripts/ux-probe/local-site.mjs');
  const browser = await launchBrowser();
  try {
    const site = await serveLocalSite();
    try {
      for (const width of [360, 1280]) {
        const page = await browser.newPage({ viewport: { width, height: 900 }, serviceWorkers: 'block' });
        const root = 't_1767225590000_1234abcd';
        const earlier = { messageId: 'earlier', role: 'user', turnId: root, content: 'Earlier prompt',
          createdAt: '2025-12-31T23:59:50.001Z', seq: 1 };
        const latest = { messageId: 'latest', role: 'user', turnId: 'latest', content: 'Later prompt',
          createdAt: '2026-01-01T00:00:00.000Z', seq: 2 };
        const roomTurn = 't_1767225601000_2345bcde';
        const opaqueRoot = 't_q_0123456789abcdef01234567';
        try {
          await page.route('**/api/sessions/chat/queue', (route) =>
            route.fulfill({ json: { sessionId: 'chat', queuedTurns: [], queueVersion: 1 } }));
          await page.route('**/api/sessions/chat/messages**', (route) => {
            const before = new URL(route.request().url()).searchParams.get('before');
            if (before === 'earlier-cursor') return route.fulfill({ json: { messages: [earlier], hasMore: false } });
            assert.equal(before, null);
            return route.fulfill({ json: { messages: [latest], hasMore: true, nextBeforeCursor: 'earlier-cursor',
              session: { sessionId: 'chat', kind: 'room', busy: true, activeTurnCount: 1, chainPhase: 'lead_summary',
                activeBatch: { summaryTurnId: roomTurn }, turnRoots: { [roomTurn]: opaqueRoot } },
            } });
          });
          await page.goto(site.url);
          await page.evaluate(renderLocalState, 'idle');
          for (const mode of ['single', 'super-master', 'room']) {
            for (const [scenario, suffix] of [['anchored', ''], ['followup', ' · 后台自动跟进'],
              ['triage', mode === 'room' ? ' · 后台自动处理' : ' · 后台分诊接管'],
              ['paged', ' · 较早消息触发'], ['unknown', ' · 来源暂不明确'],
              ...(mode === 'room' ? [['summary', ' · 后台自动处理'], ['summary-rejoin', ' · 后台自动处理']] : [])]) {
              await page.evaluate(({ mode, scenario, earlier, latest, roomTurn, opaqueRoot }) => {
                const { state, handleHubEvent, renderMessages } = window.uxFixture;
                const rootId = ['summary', 'summary-rejoin', 'unknown'].includes(scenario) ? opaqueRoot : earlier.turnId;
                const turnId = scenario === 'followup' ? 't_followup_batch_f00d'
                  : scenario === 'triage' ? 't_triage_handback_f00d'
                    : mode === 'room' ? roomTurn : rootId;
                const sessionId = 'chat';
                const hostId = 'host-0';
                state.sessions[0] = { ...state.sessions[0], kind: mode === 'room' ? 'room' : 'direct',
                  isSuperMaster: mode === 'super-master', participants: [hostId],
                  chainPhase: '', activeBatch: null,
                  turnRoots: ['followup', 'triage', 'summary'].includes(scenario) ? {} : { [turnId]: rootId } };
                Object.assign(state, {
                  messages: [...(scenario === 'anchored' ? [earlier] : []), latest],
                  messagePaging: { hasMore: ['paged', 'summary', 'summary-rejoin', 'unknown'].includes(scenario),
                    nextBeforeCursor: 'earlier-cursor' },
                  roomStreams: new Map(), sessionStreams: new Map(), streamingTurnId: null,
                });
                const event = (type, payload) => handleHubEvent({
                  type, sessionId, turnId, hostId, ts: new Date().toISOString(), payload: { participantId: hostId, ...payload },
                });
                renderMessages();
                if (scenario === 'unknown') {
                  if (mode !== 'room') state.sessionStreams.set(sessionId, { turnId, awaiting: true, text: '', tools: [] });
                  event('turn.tool', { queued: true });
                } else {
                  if (scenario === 'summary') event('room.handoff', { fromHostId: 'system', phase: 'lead_summary',
                    nextTurnId: turnId, replyToTurnId: rootId, toHostId: hostId, toParticipantId: hostId });
                  event('turn.state', { active: true, startedAt: Date.now() - 4000,
                    text: 'Live progress', textEpoch: 0, textEnd: 13, totalCount: 1, traceRevision: 1,
                    tools: [{ ordinal: 1, revision: 1, status: 'running', label: 'Reading' }] });
                }
              }, { mode, scenario, earlier, latest, roomTurn, opaqueRoot });

              const expected = `${scenario === 'unknown' ? '排队中' : '进行中 · 1 项运行中'}${suffix}`;
              const row = page.locator('[data-live-single-stream], [data-live-room-stream-turn-id]');
              const status = row.getByRole('status');
              await status.waitFor({ state: 'visible' });
              const fixture = `${width}px ${mode}/${scenario}`;
              if (scenario !== 'unknown') {
                const bubble = row.locator('[data-live-stream-bubble]');
                await bubble.waitFor({ state: 'visible' });
                assert.equal(await bubble.textContent(), 'Live progress', fixture);
              }
              if (scenario === 'summary-rejoin') {
                const live = await row.elementHandle();
                assert.equal(await status.textContent(), '进行中 · 1 项运行中 · 来源暂不明确', fixture);
                await page.evaluate(() => window.uxFixture.loadMessages('chat', { isPoll: true }));
                assert.ok(await live.evaluate((el) => el.isConnected), `${fixture}: new source evidence keeps the live row`);
                await live.dispose();
              }
              assert.equal(await status.textContent(), expected, fixture);
              assert.equal(await row.evaluate((el) => el.previousElementSibling?.dataset.messageId),
                mode === 'room' && scenario === 'anchored' ? 'earlier' : 'latest', fixture);
              if (mode !== 'room' && scenario === 'anchored') {
                assert.equal(await row.locator('[data-live-prompt-context]').getAttribute('data-prompt-message-id'), 'earlier');
              }
              assert.ok(await status.evaluate((el) => {
                const range = document.createRange();
                range.selectNodeContents(el);
                const statusBounds = el.getBoundingClientRect();
                const rowBounds = el.closest('.msg-row').getBoundingClientRect();
                return [...range.getClientRects()].every((rect) => rect.left >= statusBounds.left - 1
                  && rect.right <= statusBounds.right + 1 && rect.bottom <= statusBounds.bottom + 1)
                  && statusBounds.right <= rowBounds.right + 1 && document.documentElement.scrollWidth <= innerWidth;
              }), `${fixture}: status text is fully visible with no horizontal overflow`);
              if (scenario === 'paged') {
                const live = await row.elementHandle();
                await page.evaluate(() => window.uxFixture.loadEarlierMessages());
                assert.equal(await status.textContent(), '进行中 · 1 项运行中', fixture);
                assert.ok(await live.evaluate((el, expected) => el.isConnected
                  && el.previousElementSibling?.dataset.messageId === expected, mode === 'room' ? 'earlier' : 'latest'),
                `${fixture}: loading the prompt keeps the same room anchor or direct bottom position`);
                if (mode !== 'room') {
                  assert.equal(await row.locator('[data-live-prompt-context]').getAttribute('data-prompt-message-id'), 'earlier');
                }
                await live.dispose();
              }
            }
          }
        } finally {
          await page.close();
        }
      }
      assert.deepEqual(site.unexpected, []);
    } finally {
      await site.close();
    }
  } finally {
    await browser.close();
  }
});

test('real browser: chat updates retain disclosures, DOM identity, and scroll position', { timeout: 120000 }, async () => {
  const { measureSidebarLayout } = await import('../../scripts/measure-sidebar-layout.mjs');
  const boot = 'bootstrap().catch((err) => showBootError(err && err.message));';
  // Elapsed time text must not change between renders in the DOM identity fixture.
  const appJs = source.replaceAll(boot, `window.chatRenderTest = {
    captureMessageDetails, restoreMessageDetails, reconcileMessageRows,
    refreshRenderedWorkOrderCards, setSessionLoading, setSessionSyncing,
  }; Date.now = () => 1767225600000; ${boot}`).replace(
    'function renderMessages({ forceScroll = false } = {}) {',
    'function renderMessages({ forceScroll = false } = {}) { window.chatRenderCount = (window.chatRenderCount || 0) + 1;',
  );
  const layouts = await measureSidebarLayout({
    html: fs.readFileSync(path.join(root, 'web', 'index.html'), 'utf8'),
    css: fs.readFileSync(path.join(root, 'web', 'styles.css'), 'utf8'),
    queueJs: fs.readFileSync(path.join(root, 'web', 'queue-manager.js'), 'utf8'),
    inboxJs: fs.readFileSync(path.join(root, 'web', 'decision-inbox.js'), 'utf8'),
    appJs,
    artifactDir: process.env.CHAT_RENDER_ARTIFACT_DIR,
    verifyPage: async (evaluate) => {
      for (const adapter of ['dsh', 'copilot-cli']) {
        for (const mode of ['single', 'super-master', 'room']) {
          const result = await evaluate(`(async () => {
            const { state, renderMessages, handleHubEvent, upsertSessionStream, loadMessages,
              updateLiveSingleStreamRowInPlace } = layoutFixture;
            const check = (condition, message) => { if (!condition) throw new Error(message); };
            const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
            const adapter = ${JSON.stringify(adapter)};
            const mode = ${JSON.stringify(mode)};
            const sessionId = 'chat-' + mode + '-' + adapter;
            state.member = null;
            state.pendingApproval = null;
            state.pendingQuestion = null;
            state.pendingReplyPollUntil = 0;
            state.sessionStreams.clear();
            state.roomStreams.clear();
            state.streamingTurnId = null;
            state.streamingText = '';
            state.streamingTools = [];
            state.loadingSession = false;
            state.syncingSessionState = false;
            state.roomActiveTab = 'discussion';
            state.activeSessionId = sessionId;
            state.sessions = [{
              sessionId, hostId: 'host-0', kind: mode === 'room' ? 'room' : 'direct',
              isSuperMaster: mode === 'super-master', participants: [],
            }];
            const ctx = { messageId: 'ctx', role: 'user', turnId: 'prompt',
              content: '[执行约束]\\nContext\\n[用户指令]\\nKeep the chat stable' };
            const run = { runId: 'run', checkedCount: 1, results: [], okCount: 0 };
            const receipt = { messageId: 'run-message', role: 'system', content: 'Stored receipt summary', superMasterRun: run };
            const emptyReceipt = { ...receipt, messageId: 'empty-receipt', content: '', superMasterRun: { runId: 'empty' } };
            const verification = { messageId: 'reply', role: 'system', content: 'Delivered',
              superMasterVerificationMeta: { workOrderId: 'wo', deliverySummary: 'Node reply' } };
            const dispatch = { messageId: 'dispatch', role: 'system', content: 'Dispatched task',
              dispatchMeta: { workOrderId: 'wo', title: 'Task', status: 'running' } };
            state.messages = [
              ctx, receipt, emptyReceipt, verification, dispatch,
              ...Array.from({ length: 20 }, (_, i) => ({
                messageId: 'history-' + i, role: 'assistant', content: 'History ' + i + '\\n\\n' + 'Long content. '.repeat(30),
                ...(i === 0 ? { turnId: 'provenance-turn', reasoningMeta: { replyNodeAlias: 'Fixture node', durationMs: 1200 } } : {}),
              })),
            ];
            window.fetch = async (url) => {
              check(url === '/api/sessions/' + sessionId + '/messages?limit=60', 'Unexpected fixture request: ' + url);
              return { ok: true, json: async () => ({ messages: structuredClone(state.messages) }) };
            };
            if (mode !== 'room') {
              upsertSessionStream(sessionId, () => ({
                turnId: 'live', text: 'Streaming answer', tool: 'Step 2', tools: ['Step 1', 'Step 2'],
              }));
            } else {
              state.roomStreams.set('room-live', {
                sessionId, turnId: 'room-live', hostId: 'host-0', adapterType: adapter,
                startedAt: Date.now(), text: 'Room answer', tool: 'Running', textAfter: 1, totalCount: 1, traceRevision: 1,
                tools: [{ ordinal: 1, revision: 1, label: 'read', status: 'running', at: 1000 }],
              });
            }
            renderMessages();
            const messages = document.getElementById('messages');
            const assertReceiptsAbsent = () => {
              check(!messages.querySelector('.sm-collab-row, .sm-collab-card, .sm-collab-body, [data-render-key*=":message:run-message"], [data-render-key*=":message:empty-receipt"], [data-render-key*=":message:replay-receipt"]')
                && !/协作记录|Stored receipt summary|Replay receipt summary/.test(messages.textContent), 'Receipts must not render a disclosure, summary, or empty row');
              check(messages.querySelector('[data-message-id="ctx"]').nextElementSibling?.querySelector('.sm-reply-details'),
                'Receipt-only messages must not leave a gap between visible rows');
            };
            assertReceiptsAbsent();
            const details = [...messages.querySelectorAll('details')];
            check(details.length === 3, 'Only context, verification and execution trace are disclosures');
            const provenance = messages.querySelector('.msg-actions > .reply-provenance');
            check(Boolean(provenance) === (mode !== 'room'), 'Only single chat and Super Master show inline provenance');
            if (provenance) {
              check(provenance.textContent === '模型：未知 · 推理：未知 · 耗时：1s · 节点：Fixture node',
                'The footer uses the completion snapshot, with Unknown for missing fields');
            }
            const userActions = messages.querySelector('[data-message-id="ctx"] .msg-actions');
            check(userActions?.children[0]?.classList.contains('msg-action-copy')
              && userActions?.children[1]?.classList.contains('msg-action-reply'), 'User copy precedes quote');
            check(details.every((el) => el.dataset.collapseKey), 'Every disclosure needs a stable key');
            const disclosureKeys = new Set(details.map((el) => el.dataset.collapseKey));
            for (const el of details) el.open = true;
            // Force replacement before the asynchronous native toggle has fired.
            ctx.content += ' changed';
            verification.superMasterVerificationMeta.deliverySummary += ' changed';
            renderMessages();
            check([...messages.querySelectorAll('details')].every((el) => el.open), 'Immediate rebuild must capture open intent');
            check(messages.querySelector('.sm-reply-card.is-expanded'), 'Restored reply must restore its expanded class');
            state.autoScrollPinned = false;
            messages.scrollTop = Math.min(200, messages.scrollHeight - messages.clientHeight);
            const scrollTop = messages.scrollTop;
            check(scrollTop > 0, 'Fixture must actually scroll');
            const history = messages.querySelector('[data-message-id="history-0"]');
            const liveRow = messages.querySelector('[data-live-single-stream], [data-live-room-stream-turn-id]');
            const bubble = liveRow.querySelector('[data-live-stream-bubble]');
            const observer = new MutationObserver(() => {});
            observer.observe(messages, { childList: true });
            let before = window.chatRenderCount;
            const focused = messages.querySelector('.activity-trace summary');
            focused.focus({ preventScroll: true });
            const replayReceipt = { ...receipt, messageId: 'replay-receipt', content: 'Replay receipt summary',
              superMasterRun: { runId: 'replay', status: 'completed', results: [{ status: 'ok', answer: 'Not chat text' }] } };
            for (const liveRun of [{ ...run, status: 'completed', okCount: 1 }, replayReceipt.superMasterRun]) {
              handleHubEvent({ type: 'super_master.run', sessionId, payload: { run: liveRun } });
            }
            handleHubEvent({ type: 'session.message', sessionId, payload: { message: replayReceipt } });
            check(window.chatRenderCount === before, 'Receipt-only realtime updates must not rerender');
            handleHubEvent({ type: 'session.history', sessionId, payload: { messages: [...structuredClone(state.messages), replayReceipt] } });
            assertReceiptsAbsent();
            check(document.activeElement === focused && focused.parentElement.open
              && focused.parentElement.dataset.collapseKey && observer.takeRecords().length === 0
              && Math.abs(messages.scrollTop - scrollTop) <= 1, 'Receipt replay must preserve trace identity, focus and scroll');
            before = window.chatRenderCount;
            for (let i = 0; i < 3; i++) {
              handleHubEvent({ type: 'session.history', sessionId, payload: { messages: structuredClone(state.messages) } });
              handleHubEvent({ type: 'session.message', sessionId, payload: { message: structuredClone(ctx) } });
              await loadMessages(sessionId, { isPoll: true });
            }
            check(window.chatRenderCount === before, 'Identical history, duplicate messages and polling must skip rendering');
            check(observer.takeRecords().length === 0, 'No-op sync must not mutate the list');
            if (mode !== 'room') {
              const previousStream = state.sessionStreams.get(sessionId);
              before = window.chatRenderCount;
              handleHubEvent({ type: 'turn.state', sessionId, payload: {
                active: true, turnId: 'live', text: 'Streaming answer', tool: 'Step 2', tools: ['Step 1', 'Step 2'],
              } });
              await delay(120);
              check(previousStream === state.sessionStreams.get(sessionId), 'Identical snapshots must retain stream identity');
              check(window.chatRenderCount === before, 'Active snapshot must not rebuild the list');
              handleHubEvent({ type: 'turn.state', sessionId, payload: {
                active: true, turnId: 'live', text: 'Streaming answer updated', tool: 'Step 3',
                tools: ['Step 1', 'Step 2', 'Step 3'],
              } });
              await delay(120);
              check(window.chatRenderCount === before, 'Changed active snapshot must patch in place');
              check(liveRow.isConnected && bubble.isConnected, 'Streaming must retain row and bubble identity');
              check(messages.querySelector('.activity-trace').open, 'Streaming trace must stay open');
              check(messages.querySelectorAll('.activity-trace-list li').length === 3, 'Trace steps must update');
              const markdown = bubble.firstChild;
              handleHubEvent({ type: 'turn.tool', sessionId, turnId: 'live', payload: { label: 'Step 4' } });
              await delay(120);
              check(markdown === bubble.firstChild, 'Tool-only updates must not reparse Markdown');
              handleHubEvent({ type: 'turn.delta', sessionId, turnId: 'live', payload: { delta: '', textEpoch: 1, textEnd: 0 } });
              handleHubEvent({ type: 'turn.state', sessionId, payload: {
                active: true, turnId: 'live', text: 'Long superseded transition',
              } });
              handleHubEvent({ type: 'turn.state', sessionId, payload: {
                active: true, turnId: 'live', text: 'Fix', textEpoch: 1, textEnd: 3,
              } });
              handleHubEvent({ type: 'turn.delta', sessionId, turnId: 'live', payload: { delta: 'Fixed.', textEpoch: 1, textEnd: 6 } });
              await delay(120);
              check(bubble.textContent.trim() === 'Streaming answer updated'
                && liveRow.querySelector('[data-live-stream-bubble]').textContent.trim() === 'Fixed.',
              'Reset must preserve the previous text part without applying stale snapshots');
              check(liveRow.isConnected && messages.querySelector('.activity-trace').open, 'Reset must preserve the trace');
            } else {
              const turnId = liveRow.dataset.liveRoomStreamTurnId;
              state.activeSessionId = 'another-session';
              handleHubEvent({ type: 'turn.delta', sessionId, turnId, payload: { delta: '', textEpoch: 1, textEnd: 0 } });
              check(state.roomStreams.get(turnId).text === '', 'Room reset must update the same room stream while unselected');
              state.activeSessionId = sessionId;
            }
            before = window.chatRenderCount;
            handleHubEvent({ type: 'room.work_order', sessionId, payload: {
              workOrder: { workOrderId: 'wo', title: 'Updated task', status: 'completed', verificationStatus: 'verified' },
            } });
            check(window.chatRenderCount === before, 'Background work-order updates must not render the chat');
            check(messages.querySelector('[data-work-order-id] .wo-status-pill').classList.contains('is-completed'),
              'Work-order status must still update in place');
            check(messages.querySelector('[data-work-order-id] .dispatch-notice-text').textContent.includes('Updated task'),
              'Work-order title must still update');
            handleHubEvent({ type: 'room.batch', sessionId, payload: { phase: 'running' } });
            check(window.chatRenderCount === before, 'Batch metadata must not render unchanged streams');
            handleHubEvent({ type: 'mcp.status', sessionId, hostId: 'host-0', payload: {
              serverId: 'test-mcp', status: 'auth_required', blocking: true,
            } });
            before = window.chatRenderCount;
            handleHubEvent({ type: 'mcp.status', sessionId, hostId: 'host-0', payload: {
              serverId: 'test-mcp', status: 'auth_required', blocking: true,
            } });
            check(window.chatRenderCount === before, 'Repeated MCP status must skip rendering');
            check(history.isConnected, 'Unchanged history must survive unrelated card insertion');
            check(liveRow.isConnected, 'Live row must survive unrelated card insertion');
            for (let i = 0; i < 3; i++) renderMessages();
            check(history.isConnected, 'Explicit renders must retain unchanged history DOM');
            const disclosures = [...messages.querySelectorAll('details')].filter((el) => disclosureKeys.has(el.dataset.collapseKey));
            check(disclosures.length === details.length && disclosures.every((el) => el.open),
              'Previously opened disclosures must survive repeated renders independently of new groups');
            check(Math.abs(messages.scrollTop - scrollTop) <= 1, 'Unpinned scrollTop must remain stable');
            const ctxDetails = messages.querySelector('.user-ctx-fold');
            ctxDetails.open = false;
            ctx.content += ' again';
            renderMessages();
            await delay(30);
            check(!messages.querySelector('.user-ctx-fold').open, 'Explicit close must also survive replacement');
            check(messages.querySelector('.sm-reply-details').open, 'Closing context must not close another card');
            if (mode !== 'room') {
              upsertSessionStream(sessionId, (stream) => ({ ...stream, tools: ['Only step'], totalCount: 1 }));
              updateLiveSingleStreamRowInPlace();
              check(messages.querySelectorAll('.activity-trace-list .trace-step-num').length === 1, 'One step must stay in the trace, not take over the status');
              upsertSessionStream(sessionId, (stream) => ({ ...stream, tools: ['Only step', 'Next step'], totalCount: 2 }));
              updateLiveSingleStreamRowInPlace();
              check(messages.querySelector('.activity-trace').open, 'Changing the trace length must not close it');
              const started = { ordinal: 1, revision: 1, label: 'read', at: 1000, status: 'running' };
              const settled = { ...started, revision: 2, status: 'failed', durationMs: 120 };
              for (const step of [started, settled, started, settled]) {
                handleHubEvent({ type: 'turn.tool', sessionId, turnId: 'live', payload: {
                  label: 'Tool progress', traceRevision: step.revision, totalCount: 1, traceStartedAt: 1000, step,
                } });
              }
              await delay(120);
              check(messages.querySelectorAll('.activity-trace-list .trace-step-num').length === 1, 'Replay must show one real call');
              check(messages.querySelector('.trace-step-text').textContent === 'read · 失败 · 120ms',
                'The same row must retain its outcome and evidenced duration');
              handleHubEvent({ type: 'turn.tool', sessionId, turnId: 'queued-turn', payload: { queued: true } });
              check(state.sessionStreams.get(sessionId).turnId === 'live', 'Queued notice must not replace the live trace');
              state.messages.push({ messageId: 'live-prompt', turnId: 'live', role: 'user', content: 'Live prompt' });
              handleHubEvent({ type: 'turn.done', sessionId, turnId: 'live', payload: {
                traceRevision: 3, totalCount: 2, traceIncomplete: false,
              } });
              check(messages.querySelector('[data-completed-trace-turn-id="live"] .activity-trace-label')
                ?.textContent.includes('累计 2 次'), 'Completion must recover the count after a dropped tool update');
              handleHubEvent({ type: 'turn.state', sessionId, payload: {
                active: true, turnId: 'next-turn', traceRevision: 0, totalCount: 0, traceStartedAt: 2000,
              } });
              handleHubEvent({ type: 'turn.tool', sessionId, turnId: 'live', payload: {
                label: 'Late tool progress', traceRevision: 2, totalCount: 1, traceStartedAt: 1000, step: settled,
              } });
              await delay(120);
              check(state.sessionStreams.get(sessionId).turnId === 'next-turn', 'Old trace replay must not replace a new turn');
              check(!messages.querySelector('[data-live-single-stream] .activity-trace')?.open,
                'New turn must not inherit previous trace intent');
              handleHubEvent({ type: 'turn.done', sessionId, turnId: 'next-turn', payload: {} });
              handleHubEvent({ type: 'turn.tool', sessionId, turnId: 'next-turn', payload: {
                label: 'Late finished turn', traceRevision: 1, totalCount: 1, step: started,
              } });
              check(!state.sessionStreams.has(sessionId), 'Late replay must not reopen a completed turn');
            } else {
              const step = { ordinal: 1, revision: 1, label: 'read', at: 1000, status: 'running' };
              const payload = { active: true, traceRevision: 1, totalCount: 1, text: 'Room answer', tool: 'Running', tools: [step] };
              const turnId = liveRow.dataset.liveRoomStreamTurnId;
              for (let i = 0; i < 2; i++) handleHubEvent({ type: 'turn.state', sessionId, turnId, payload });
              await delay(120);
              check(liveRow.querySelectorAll('.activity-trace-list .trace-step-num').length === 1, 'Room reconnect must merge one row per call');
              const failed = { ...step, revision: 2, status: 'failed', durationMs: 120 };
              handleHubEvent({ type: 'turn.tool', sessionId, turnId, payload: {
                traceRevision: 2, totalCount: 1, step: failed,
              } });
              await delay(120);
              check(liveRow.querySelector('.trace-step-text')?.textContent === 'read · 失败 · 120ms',
                'Room updates must settle the same row');
              handleHubEvent({ type: 'turn.done', sessionId, turnId: 'unobserved-room-turn', hostId: 'host-0', payload: {} });
              check(state.roomStreams.get(turnId)?.tools.length === 1, 'Another turn on the same host must not clear this trace');
            }
            state.completedExecutionTraces.clear();
            state.messages.push({ messageId: 'persisted-trace', turnId: 'persisted-trace', role: 'assistant',
              content: 'Persisted answer', toolCallCount: 3 });
            state.messages.push(
              { messageId: 'hidden-wake', turnId: 'silent-trace', role: 'system', hidden: true, content: '静默跟进唤醒' },
              { messageId: 'silent-empty', turnId: 'silent-trace', role: 'assistant', content: '  ', attachments: [], toolCallCount: 4 },
              { messageId: 'injected-prompt', turnId: 'injected-trace', role: 'user', content: '<system-reminder>internal</system-reminder>' },
            );
            state.completedExecutionTraces.set(JSON.stringify([sessionId, 'silent-trace']), {
              sessionId, turnId: 'silent-trace', tools: [{ label: 'check' }], totalCount: 4, traceRevision: 1, traceIncomplete: false,
            });
            state.completedExecutionTraces.set(JSON.stringify([sessionId, 'injected-trace']), {
              sessionId, turnId: 'injected-trace', tools: [{ label: 'wake' }], totalCount: 2, traceRevision: 1, traceIncomplete: false,
            });
            renderMessages();
            check(messages.querySelector('[data-completed-trace-turn-id="persisted-trace"] .activity-trace-label')
              ?.textContent.includes('累计 3 次'), 'History must recover the persisted count without cached rows');
            check(!messages.querySelector('[data-completed-trace-turn-id="silent-trace"]'),
              'Hidden/empty silent turns must never render orphan execution traces');
            check(!messages.querySelector('[data-completed-trace-turn-id="injected-trace"]'),
              'Stripped system-injection turns must never render orphan execution traces');
            check(!messages.querySelector('[data-message-id="silent-empty"]'),
              'Empty-body assistant messages without attachments must not render blank bubbles');
            state.loadingSession = true;
            before = window.chatRenderCount;
            handleHubEvent({ type: 'session.history', sessionId, payload: { messages: structuredClone(state.messages) } });
            check(window.chatRenderCount === before + 1 && !state.loadingSession, 'Loading transition must still render');
            const edited = structuredClone(state.messages);
            const oldText = edited.find((m) => m.messageId === 'history-0').content;
            edited.find((m) => m.messageId === 'history-0').content = oldText.replace('History', 'Changed');
            handleHubEvent({ type: 'session.history', sessionId, payload: { messages: edited } });
            check(messages.querySelector('[data-message-id="history-0"]').textContent.includes('Changed'),
              'Same-length history corrections must become visible');
            observer.disconnect();
            chatRenderTest.setSessionLoading(false);
            chatRenderTest.setSessionSyncing(false);
            return { mode, adapter, scrollTop, disclosures: details.length };
          })()`);
          assert.ok(result.scrollTop > 0);
          console.log(`Chat rendering regression: ${JSON.stringify(result)}`);
        }
      }
    },
  });
  for (const layout of layouts) {
    for (const chatState of layout.chatStates) {
      assert.equal(chatState.overflow, false, `${layout.viewport}px/${chatState.mode}: no overflow`);
      assert.equal(chatState.overlap, false, `${layout.viewport}px/${chatState.mode}: no overlapping controls`);
    }
  }
});

async function assertLiveStatusFooter(row) {
  const footer = row.locator('[data-live-stream-status]');
  await footer.waitFor({ state: 'visible' });
  assert.ok(await footer.evaluate((node) => {
    const timeline = node.previousElementSibling;
    const bounds = node.getBoundingClientRect();
    return timeline?.classList.contains('turn-timeline')
      && bounds.top >= timeline.getBoundingClientRect().bottom
      && bounds.right <= node.parentElement.getBoundingClientRect().right + 1
      && document.documentElement.scrollWidth <= innerWidth;
  }), 'live status is an unclipped sibling immediately after the timeline in DOM and visual order');
}

test('real browser: append-only timeline survives two tool boundaries and delayed history', async () => {
  const { launchBrowser } = await import('../../scripts/ux-probe/browser.mjs');
  const { serveLocalSite, renderLocalState } = await import('../../scripts/ux-probe/local-site.mjs');
  const site = await serveLocalSite();
  const browser = await launchBrowser();
  try {
    const modes = ['direct', 'super-master', 'room'];
    for (const [width, theme, mode] of [360, 390, 1280].flatMap((w, i) =>
      ['business', 'tech', 'playful'].map((t, j) => [w, t, modes[(i + j) % modes.length]]))) {
      const page = await browser.newPage({ viewport: { width, height: 900 }, serviceWorkers: 'block', reducedMotion: 'reduce' });
      const persisted = Promise.withResolvers();
      try {
        const root = mode === 'room' ? 'root-turn' : 't-live';
        const prompt = { messageId: 'u-live', turnId: root, role: 'user', content: 'Inspect the timeline', seq: 1 };
        const saved = { messageId: 'a-live', turnId: 't-live', role: 'assistant', content: 'Final answer.', seq: 2,
          executionTrace: ['Read', 'Search', 'Verify'], toolCallCount: 3,
          ...(mode === 'room' ? { senderId: 'host-0', participantId: 'host-0', replyToTurnId: root } : {}) };
        await page.route('**/api/**', (route) => route.fulfill({ json: {} }));
        await page.route('**/api/sessions/chat/messages?limit=60', async (route) => {
          await persisted.promise;
          await route.fulfill({ json: { messages: [prompt, saved] } });
        });
        await page.goto(site.url);
        await page.evaluate(renderLocalState, 'idle');
        const first = '**Read `#334`** [record](https://example.test/record) [blocked](javascript:alert(1)) <img src=x onerror=alert(1)>';
        const second = `Checking \`${'long-path/'.repeat(20)}\`.`;
        const setup = ({ prompt, theme, mode }) => {
          document.documentElement.dataset.theme = theme;
          const { state, handleHubEvent } = window.uxFixture;
          Object.assign(state.sessions[0], { kind: mode === 'room' ? 'room' : 'direct',
            isSuperMaster: mode === 'super-master', participants: ['host-0'], turnRoots: { 't-live': prompt.turnId } });
          state.messages = [prompt];
          window.emitTimeline = (type, payload) => handleHubEvent({
            type, sessionId: 'chat', turnId: 't-live', hostId: 'host-0', ts: new Date().toISOString(), payload,
          });
        };
        await page.evaluate(setup, { prompt, theme, mode });
        await page.evaluate(() => window.emitTimeline('turn.state', {
          active: true, startedAt: Date.now() - 4000, text: '', tools: [], traceRevision: 0, totalCount: 0,
        }));
        const live = page.locator('[data-live-single-stream], [data-live-room-stream-turn-id]');
        const footer = live.locator('[data-live-stream-status]');
        const timeline = page.locator('.turn-timeline');
        await assertLiveStatusFooter(live);
        assert.equal(await timeline.evaluate((node) => node.getBoundingClientRect().height), 0);
        assert.equal(await footer.evaluate((node) => getComputedStyle(node).marginBlockStart), '0px');
        assert.match(await footer.locator('.turn-elapsed.is-live').textContent(), /^0:\d\d$/);
        await footer.evaluate((node) => { window.originalLiveFooter = node; });
        await page.evaluate((delta) => window.emitTimeline('turn.delta', { delta, textEpoch: 0, textEnd: delta.length }), first);
        const text = (epoch) => timeline.locator(`[data-text-epoch="${epoch}"]`);
        const cards = timeline.locator('.live-process-card');
        const assertOrder = async (sequence) => {
          const parts = timeline.locator(':scope > [data-timeline-part]');
          await parts.nth(sequence.length - 1).waitFor({ timeout: 5000 });
          assert.deepEqual(await parts.evaluateAll((nodes) => nodes.map((node) =>
            node.dataset.textEpoch ?? node.dataset.timelinePart)), sequence);
          assert.ok(await parts.evaluateAll((nodes) => nodes.every((node, i) =>
            (i === 0 || node.getBoundingClientRect().top > nodes[i - 1].getBoundingClientRect().top)
            && node.scrollWidth <= node.clientWidth + 1) && document.documentElement.scrollWidth <= innerWidth),
          `${theme}/${width}px: chronological visual order, no overflow`);
        };
        await assertOrder(['0']);
        await text(0).evaluate((node) => {
          window.originalParts = [[node, node.parentElement, node.firstChild, node.textContent]];
          window.timelineViolations = [];
          new MutationObserver((records) => {
            for (const record of records) {
              for (const [part, parent, child, content] of window.originalParts) {
                if ([...record.removedNodes].some((removed) => removed === part || removed.contains(part))
                  || part.parentElement !== parent || part.firstChild !== child || part.textContent !== content) {
                  window.timelineViolations.push(part.dataset.textEpoch);
                }
              }
            }
          }).observe(document.getElementById('messages'), { childList: true, subtree: true, characterData: true });
        });
        await page.evaluate((first) => {
          const emit = window.emitTimeline;
          emit('turn.tool', { label: first });
          emit('turn.delta', { delta: '', textEpoch: 1, textEnd: 0 });
          emit('turn.tool', { label: first });
          emit('turn.tool', { label: 'Read', traceRevision: 1, totalCount: 1,
            step: { ordinal: 1, revision: 1, label: 'Read', status: 'failed', errorKind: 'not_found' } });
          emit('turn.tool', { label: 'Search', traceRevision: 2, totalCount: 2,
            step: { ordinal: 2, revision: 2, label: 'Search', status: 'running' } });
        }, first);
        await assertOrder(['0', 'tool_group']);
        assert.equal(await cards.first().locator('li:visible').count(), 2, 'two contiguous calls share the live preview');
        assert.equal(await cards.first().locator('.live-progress-feed').evaluate((node) => node.inert), false,
          'closed disclosure must not disable its visible live preview');
        assert.match(await cards.first().ariaSnapshot(), /Search/, 'visible tool preview is exposed with disclosure closed');
        assert.equal(await cards.first().locator('.live-progress-note').count(), 0, 'legacy echo is not another note');
        assert.equal(await cards.first().locator('.tool-telemetry-badge').count(), 1);
        assert.equal(await text(0).locator('strong').innerText(), 'Read #334');
        assert.equal(await text(0).locator('a').getAttribute('href'), 'https://example.test/record');
        assert.equal(await text(0).locator('img, [onerror], a[href^="javascript:"]').count(), 0);
        await page.evaluate((delta) => window.emitTimeline('turn.delta', { delta, textEpoch: 1, textEnd: delta.length }), second);
        await assertOrder(['0', 'tool_group', '1']);
        await cards.first().locator('.live-progress-feed').waitFor({ state: 'hidden' });
        await text(1).evaluate((node) => window.originalParts.push([node, node.parentElement, node.firstChild, node.textContent]));
        await page.evaluate(() => {
          window.emitTimeline('turn.tool', { label: 'Reviewing [work log](https://example.test/work-log)', traceRevision: 2, totalCount: 2 });
        });
        await assertOrder(['0', 'tool_group', '1', 'tool_group']);
        const note = cards.nth(1).getByRole('link', { name: 'work log' });
        await note.focus();
        assert.ok(await note.evaluate((node) => document.activeElement === node), 'visible live preview supports interaction');
        assert.equal(await cards.nth(1).locator('details').getAttribute('open'), null);
        await page.evaluate(() => {
          const label = '运行预算告警：本轮已达到告警阈值。';
          window.emitTimeline('turn.tool', { label, runawayAlert: { code: 'budget_warn', severity: 'warning', label } });
        });
        const alert = timeline.locator('[data-live-runaway-alert]');
        await alert.waitFor({ state: 'visible' });
        await assertOrder(['0', 'tool_group', '1', 'tool_group']);
        const selected = text(0).locator('code').filter({ hasText: '#334' });
        await selected.evaluate((node) => window.getSelection().selectAllChildren(node));
        await page.evaluate((second) => {
          const emit = window.emitTimeline;
          emit('turn.delta', { delta: '', textEpoch: 2, textEnd: 0, archivedText: second });
          emit('turn.tool', { label: 'Verify', traceRevision: 3, totalCount: 3,
            step: { ordinal: 3, revision: 3, label: 'Verify', status: 'running' } });
        }, second);
        await page.waitForFunction(() => window.uxFixture.state.liveStreamRenderTimer === null);
        assert.equal(await page.evaluate(() => window.getSelection().toString()), '#334');
        await page.evaluate(() => window.getSelection().removeAllRanges());
        await assertOrder(['0', 'tool_group', '1', 'tool_group']);
        await cards.nth(1).locator('summary').press('Enter');
        await page.evaluate((delta) => window.emitTimeline('turn.delta', { delta, textEpoch: 2, textEnd: delta.length }), saved.content);
        const fullOrder = ['0', 'tool_group', '1', 'tool_group', '2'];
        await assertOrder(fullOrder);
        await assertLiveStatusFooter(live);
        assert.ok(await footer.evaluate((node) => {
          const bounds = node.getBoundingClientRect();
          const viewport = document.getElementById('messages').getBoundingClientRect();
          return node === window.originalLiveFooter && bounds.top >= viewport.top && bounds.bottom <= viewport.bottom + 1;
        }), 'the same status remains visible at the trailing edge after multi-step output');
        assert.ok(await cards.nth(1).locator('summary').evaluate((node) => document.activeElement === node
          && node.parentElement.open), 'the open disclosure retains focus while the next epoch streams');
        await text(2).evaluate((node) => window.originalParts.push([node, node.parentElement, node.firstChild, node.textContent]));
        await page.evaluate((length) => window.emitTimeline('turn.done', { length, traceRevision: 3, totalCount: 3 }), saved.content.length);
        await assertOrder(fullOrder);
        assert.equal(await page.locator('[data-live-stream-status], .turn-elapsed.is-live, [data-live-stream-actions]').count(), 0);
        assert.deepEqual(await cards.evaluateAll((groups) => groups.map((group) => {
          const details = group.querySelector('details');
          const panel = document.getElementById(details.querySelector('summary').getAttribute('aria-controls'));
          return [group.classList.contains('is-completed'), details.open, panel.inert, getComputedStyle(panel).transitionDuration];
        })), [[true, false, true, '0s'], [true, true, false, '0s']]);
        persisted.resolve();
        const final = page.locator('[data-message-id="a-live"]');
        await final.waitFor();
        await assertOrder(fullOrder);
        assert.equal(await final.locator('.msg-actions .msg-action-copy').count(), 1);
        assert.equal(await final.locator('.msg-actions .msg-action-reply').count(), 1);
        assert.ok(await alert.evaluate((node) => !node.nextElementSibling), 'one turn-level alert follows both groups and final prose');
        assert.ok(await final.evaluate((row) => window.originalParts.every(([node]) => row.contains(node))));
        assert.deepEqual(await page.evaluate(() => window.timelineViolations), [], 'no text node emptied, replaced or moved');
        assert.equal(await final.getByText(saved.content, { exact: true }).count(), 1);
        assert.equal(await cards.nth(1).locator('details').getAttribute('open'), '');
        await cards.nth(1).locator('summary').press('Enter');
        const closedFeed = cards.nth(1).locator('.live-progress-feed[inert]');
        await closedFeed.waitFor({ state: 'attached', timeout: 5000 });
        await closedFeed.waitFor({ state: 'hidden', timeout: 5000 });

        await page.reload();
        await page.evaluate(renderLocalState, 'idle');
        await page.evaluate(setup, { prompt, theme, mode });
        await page.evaluate(({ prompt, saved }) => {
          const { state, renderMessages } = window.uxFixture;
          state.messages = [prompt, saved, { role: 'assistant', messageId: 'plain', turnId: 'plain', content: 'Text only.' }];
          renderMessages();
        }, { prompt, saved });
        assert.equal(await page.locator('[data-live-stream-status], .turn-elapsed.is-live').count(), 0);
        assert.equal(await page.locator('.live-process-card').count(), 1);
        assert.equal(await page.locator('.live-process-card details').getAttribute('open'), null);
        assert.ok(await final.evaluate((row) => row.querySelector('.live-process-card')
          .getBoundingClientRect().top < row.querySelector('.msg-bubble').getBoundingClientRect().top), 'legacy tools precede final text');
        assert.equal(await page.locator('[data-message-id="plain"] .live-process-card').count(), 0);
      } finally {
        persisted.resolve();
        await page.close();
      }
    }
    assert.deepEqual(site.unexpected, []);
  } finally {
    await browser.close();
    await site.close();
  }
});

test('real browser: final timeline buttons use saved attachments and sender even with identical markup', async () => {
  const { launchBrowser } = await import('../../scripts/ux-probe/browser.mjs');
  const { serveLocalSite, renderLocalState } = await import('../../scripts/ux-probe/local-site.mjs');
  const site = await serveLocalSite();
  const browser = await launchBrowser();
  const persisted = Promise.withResolvers();
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 900 }, serviceWorkers: 'block' });
    const prompt = { messageId: 'u-file', turnId: 't-file', role: 'user', content: 'Send the files', seq: 1 };
    const saved = { messageId: 'a-file', turnId: 't-file', role: 'assistant', senderId: 'host-1', seq: 2,
      content: 'Files: [Report](report.md) and [Logs](logs.txt)',
      attachments: [{ filename: 'report.md', url: '/api/attachments/report' }] };
    const commands = [];
    await page.route('**/api/**', (route) => route.fulfill({ json: {} }));
    await page.route('**/api/pubsub/command', async (route) => {
      const command = route.request().postDataJSON();
      commands.push(command);
      await route.fulfill({ json: {} });
      await page.evaluate(({ payload }) => window.emitTimeline('file.ready', {
        requestId: payload.requestId, attachment: { filename: 'logs.txt', url: '/api/attachments/logs' },
      }), command);
    });
    await page.route('**/api/sessions/chat/messages?limit=60', async (route) => {
      await persisted.promise;
      await route.fulfill({ json: { messages: [prompt, saved] } });
    });
    await page.goto(site.url);
    await page.evaluate(renderLocalState, 'idle');
    await page.evaluate(({ prompt, saved }) => {
      const { state, handleHubEvent } = window.uxFixture;
      state.messages = [prompt];
      state.wsConnected = true;
      window.downloads = [];
      document.addEventListener('click', (event) => {
        if (event.target.matches('a[download]')) {
          event.preventDefault();
          window.downloads.push(event.target.getAttribute('href'));
        }
      });
      window.emitTimeline = (type, payload) => handleHubEvent({
        type, sessionId: 'chat', turnId: prompt.turnId, hostId: 'host-1', ts: new Date().toISOString(), payload,
      });
      window.emitTimeline('turn.delta', { delta: saved.content, textEpoch: 0, textEnd: saved.content.length });
    }, { prompt, saved });
    const bubble = page.locator('.turn-timeline .msg-bubble');
    const report = bubble.getByRole('button', { name: /Report/ });
    await report.evaluate((button) => { window.liveFile = [button, button.parentElement, button.previousSibling]; });
    await page.evaluate((length) => window.emitTimeline('turn.done', { length }), saved.content.length);
    persisted.resolve();
    await page.locator('[data-message-id="a-file"]').waitFor();
    assert.deepEqual(await report.evaluate((button) => [
      button.isEqualNode(window.liveFile[0]), button !== window.liveFile[0],
      button.parentElement === window.liveFile[1], button.previousSibling === window.liveFile[2],
    ]), [true, true, true, true], 'adopt the saved button, preserving surrounding prose');
    await report.click();
    assert.deepEqual(await page.evaluate(() => window.downloads), ['/api/attachments/report']);
    assert.equal(commands.length, 0, 'pre-uploaded attachment does not contact a host');
    await bubble.getByRole('button', { name: /Logs/ }).click();
    await page.waitForFunction(() => window.downloads.includes('/api/attachments/logs'));
    assert.deepEqual(commands.map(({ type, hostId, payload }) => [type, hostId, payload.path]), [
      ['file.fetch', 'host-1', 'logs.txt'],
    ]);
    await page.evaluate((messageId) => {
      const { state, renderMessages } = window.uxFixture;
      state.messages = state.messages.map((msg) => msg.messageId !== messageId ? msg : {
        ...msg, attachments: [{ filename: 'report.md', url: '/api/attachments/report-updated' }],
      });
      renderMessages();
    }, saved.messageId);
    await report.click();
    assert.deepEqual(await page.evaluate(() => window.downloads), [
      '/api/attachments/report', '/api/attachments/logs', '/api/attachments/report-updated',
    ], 'same-markup history corrections update attachment bindings');
    assert.deepEqual(site.unexpected, []);
  } finally {
    persisted.resolve();
    await browser.close();
    await site.close();
  }
});

test('orderChatMessages emits promptContext only when visible messages separate a live turn from its prompt', () => {
  const order = loadTimelineOrder();
  const prompt = { messageId: 'u-1', role: 'user', turnId: 't_q_111', content: '做一下吧', createdAt: '2026-12-16T04:46:06.000Z' };
  const interleaved = { messageId: 'a-native', role: 'assistant', _nativeHistory: true, content: '以上分析与研究方向已完成说明。', createdAt: '2026-12-16T04:48:11.000Z' };
  const direct = order([prompt], [{ turnId: 't_q_111', text: '' }], false, {}).entries;
  assert.equal(direct.at(-1)._liveTurnAnchor.promptContext, '');
  const separated = order([prompt, interleaved], [{ turnId: 't_q_111', text: '' }], false, {}).entries;
  assert.equal(separated.at(-1)._liveTurnAnchor.promptContext, '做一下吧');
  const dupOnly = order([prompt, interleaved], [{ turnId: 't_q_111', text: interleaved.content }], false, {}).entries;
  assert.equal(dupOnly.at(-1)._liveTurnAnchor.promptContext, '', 'covered duplicate progress does not separate prompt');
  const hiddenGap = { messageId: 's-hidden', role: 'system', hidden: true, content: 'internal marker', createdAt: '2026-12-16T04:47:00.000Z' };
  const hiddenOnly = order([prompt, hiddenGap], [{ turnId: 't_q_111', text: '' }], false, {}).entries;
  assert.equal(hiddenOnly.at(-1)._liveTurnAnchor.promptContext, '', 'hidden messages do not visibly separate prompt');
});

test('orderChatMessages suppresses out-of-order native ask_user synthetic bubble once turn has a Hub final reply', () => {
  const order = loadTimelineOrder({
    isTurnTerminalMessage: (msg) => Boolean(msg?.turnId && !msg._nativeHistory && !msg._optimistic && msg.role === 'assistant'),
  });
  const prompt = {
    messageId: 'u-spec', role: 'user', turnId: 't_spec', seq: 1,
    content: '这个体验要做在 agent hub 里面啊', createdAt: '2026-12-24T04:22:49.000Z',
  };
  const syntheticAsk = {
    messageId: 'ask-native-1', role: 'assistant', _nativeHistory: true,
    content: '❓ 是否批准按上述方案实现？', createdAt: '2026-12-24T04:23:40.000Z',
  };
  const finalReply = {
    messageId: 'a-spec', role: 'assistant', turnId: 't_spec', seq: 2,
    content: '应该在 Agent Hub 里添加账号。\n\n请回复「批准实施」即可解除暂停。',
    createdAt: '2026-12-24T04:24:10.000Z',
  };
  const completed = order([prompt, syntheticAsk, finalReply], [], false, {});
  assert.deepEqual(
    Array.from(completed.entries, (m) => m.messageId),
    ['u-spec', 'a-spec'],
    'completed Hub turn must not render synthetic native ❓ ask_user bubble above its final reply',
  );
  assert.equal(completed.replyContexts.has(finalReply), false, 'final reply should not get a bogus 回应: banner');

  // Pure native-history turn without a Hub final reply still retains the synthetic ❓ bubble.
  const nativePrompt = {
    messageId: 'u-cli', role: 'user', _nativeHistory: true,
    content: '先问我再改', createdAt: '2026-12-24T04:10:00.000Z',
  };
  const nativeAsk = {
    messageId: 'ask-cli', role: 'assistant', _nativeHistory: true,
    content: '❓ Which branch?', createdAt: '2026-12-24T04:10:05.000Z',
  };
  const nativeOnly = order([nativePrompt, nativeAsk], [], false, {});
  assert.deepEqual(
    Array.from(nativeOnly.entries, (m) => m.messageId),
    ['u-cli', 'ask-cli'],
    'pure native history without Hub final reply preserves synthetic ❓ bubble',
  );
});

test('real browser: running-tool silence badge and interleaved prompt context render cleanly at 1280px and 360px', async () => {
  const { launchBrowser } = await import('../../scripts/ux-probe/browser.mjs');
  const { serveLocalSite, renderLocalState } = await import('../../scripts/ux-probe/local-site.mjs');
  const site = await serveLocalSite();
  const browser = await launchBrowser();
  try {
    for (const width of [1280, 360]) {
      const page = await browser.newPage({ viewport: { width, height: 900 }, serviceWorkers: 'block' });
      try {
        await page.goto(site.url);
        await page.evaluate(renderLocalState, 'idle');
        await page.evaluate(() => {
          const { state, handleHubEvent } = window.uxFixture;
          const now = Date.now();
          state.messages.push(
            { messageId: 'u-interleaved', turnId: 't-silent', role: 'user', seq: 10, content: '做一下今日标准组合 PR2', createdAt: new Date(now - 180000).toISOString() },
            { messageId: 'a-background-gap', turnId: 't_triage_handback_gap', role: 'assistant', seq: 11,
              content: '以上分析与研究方向已完成说明。', createdAt: new Date(now - 150000).toISOString() },
          );
          handleHubEvent({
            type: 'turn.tool',
            sessionId: 'chat',
            hostId: 'host-0',
            turnId: 't-silent',
            ts: new Date(now - 95000).toISOString(),
            payload: {
              label: '子代理 critic-pr2（第 12 步）：正在调用 powershell：Run pytest',
              traceRevision: 1,
              totalCount: 1,
              traceStartedAt: now - 120000,
              step: { ordinal: 1, revision: 1, label: 'task', at: now - 120000, status: 'running' },
            },
          });
        });
        const live = page.locator('[data-live-single-stream]');
        const promptRef = live.locator('[data-live-prompt-context]');
        await promptRef.waitFor({ timeout: 3000 });
        assert.equal(await promptRef.textContent(), '↩ 回应：做一下今日标准组合 PR2');
        assert.ok(await promptRef.evaluate((node) => node.nextElementSibling?.classList.contains('turn-timeline')),
          'prompt context remains above the timeline, not inside the footer');
        const callback = page.locator('[data-message-id="a-background-gap"]');
        assert.equal(await callback.locator('.live-turn-prompt-ref').textContent(), '后台分诊接管');
        assert.ok((await live.boundingBox()).y > (await callback.boundingBox()).y);
        await promptRef.click();
        await page.locator('[data-message-id="u-interleaved"].is-jump-highlight').waitFor();
        const freshness = live.locator('[data-live-freshness]');
        await freshness.waitFor({ state: 'visible', timeout: 3000 });
        assert.match(await freshness.textContent(), /^静默 1m \d+s$/);
        assert.equal(await live.locator('.turn-elapsed.is-live').isVisible(), true, 'total live timer stays visible alongside silence badge');
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${width}px has no horizontal overflow`);

        // Fresh subagent progress hides the silence badge while keeping the updated step hint.
        await page.evaluate(() => {
          window.uxFixture.handleHubEvent({
            type: 'turn.tool',
            sessionId: 'chat',
            hostId: 'host-0',
            turnId: 't-silent',
            ts: new Date().toISOString(),
            payload: {
              label: '子代理 critic-pr2（第 13 步）：正在调用 grep：lynch_category',
              traceRevision: 1,
              totalCount: 1,
            },
          });
        });
        await live.locator('.live-progress-current').filter({ hasText: '（第 13 步）' }).waitFor({ timeout: 3000 });
        assert.equal(await freshness.isVisible(), false, 'fresh progress hides silence badge');
        await page.evaluate(() => {
          const { state, renderMessages } = window.uxFixture;
          state.streamingTurnId = '';
          state.sessionStreams.delete('chat');
          state.messages.push({ messageId: 'a-human-final', turnId: 't-silent', role: 'assistant', seq: 12, content: '完成。' });
          renderMessages();
        });
        const final = page.locator('[data-message-id="a-human-final"]');
        const finalRef = final.getByRole('button', { name: '↩ 回应：做一下今日标准组合 PR2' });
        await finalRef.waitFor();
        assert.ok((await final.boundingBox()).y > (await callback.boundingBox()).y);
        await finalRef.click();
        await page.locator('[data-message-id="u-interleaved"].is-jump-highlight').waitFor();
      } finally {
        await page.close();
      }
    }
    assert.deepEqual(site.unexpected, []);
  } finally {
    await browser.close();
    await site.close();
  }
});

test('real browser: queued turn displays host queue reason instead of stale waiting placeholder (#385)', async () => {
  const { launchBrowser } = await import('../../scripts/ux-probe/browser.mjs');
  const { serveLocalSite, renderLocalState } = await import('../../scripts/ux-probe/local-site.mjs');
  const site = await serveLocalSite();
  const browser = await launchBrowser();
  try {
    for (const width of [1280, 390, 360]) {
      const page = await browser.newPage({ viewport: { width, height: 900 }, serviceWorkers: 'block' });
      try {
        await page.goto(site.url);
        await page.evaluate(renderLocalState, 'idle');
        await page.evaluate(() => {
          const { state, handleHubEvent, renderMessages } = window.uxFixture;
          state.messages.push({ messageId: 'u-q', turnId: 't-q-385', role: 'user', content: '各个节点的状态正常吗？' });
          state.sessionStreams.set('chat', {
            turnId: 't-q-385',
            awaiting: true,
            text: '',
            tool: '已发送到宿主机，等待响应…',
            tools: [],
          });
          renderMessages();
          handleHubEvent({
            type: 'turn.tool',
            sessionId: 'chat',
            turnId: 't-q-385',
            payload: {
              queued: true,
              queuePosition: 1,
              label: '排队中（等待宿主机空余执行名额）…',
            },
          });
        });
        const row = page.locator('[data-live-single-stream]');
        await row.getByRole('status').waitFor({ state: 'visible' });
        await assertLiveStatusFooter(row);
        assert.equal(await row.getByRole('status').textContent(), '排队中');
        const reason = row.locator('[data-live-queue-reason]');
        await reason.waitFor({ state: 'visible' });
        assert.equal(await reason.textContent(), '排队中（等待宿主机空余执行名额）…');
        assert.equal(await row.locator('.activity-trace-list li').count(), 0, 'queued status does not invent a timeline entry');
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${width}px has no horizontal overflow`);

        const longReason = `排队中（旧版本正在收尾）：${'pending-drain'.repeat(24)}`;
        await page.evaluate((label) => {
          const { handleHubEvent } = window.uxFixture;
          handleHubEvent({
            type: 'turn.tool',
            sessionId: 'chat',
            turnId: 't-q-385',
            payload: {
              queued: true,
              queuePosition: 1,
              label,
            },
          });
        }, longReason);
        await reason.filter({ hasText: longReason }).waitFor({ timeout: 3000 });
        await assertLiveStatusFooter(row);
        assert.ok(await reason.evaluate((node) => {
          const range = document.createRange();
          range.selectNodeContents(node);
          const lines = [...range.getClientRects()];
          const bounds = node.getBoundingClientRect();
          return lines.length > 1 && lines.every((line) => line.right <= bounds.right + 1);
        }), `${width}px: a long unbroken queue reason wraps without clipping`);
        assert.equal(await row.locator('.turn-elapsed.is-live').count(), 0);

        await page.evaluate(() => {
          const { handleHubEvent } = window.uxFixture;
          handleHubEvent({
            type: 'turn.tool',
            sessionId: 'chat',
            turnId: 't-q-385',
            payload: {
              label: '正在查询节点健康状态',
              traceRevision: 1,
              totalCount: 1,
              traceStartedAt: Date.now(),
              step: { ordinal: 1, revision: 1, label: 'get_global_directory', at: Date.now(), status: 'running' },
            },
          });
        });
        await row.getByRole('status').filter({ hasText: '进行中 · 1 项运行中' }).waitFor({ timeout: 3000 });
        await reason.waitFor({ state: 'hidden', timeout: 3000 });
        await row.locator('.live-progress-current').filter({ hasText: '正在查询节点健康状态' }).waitFor({ timeout: 3000 });
        assert.equal(await row.locator('details.activity-trace').count(), 1);
        await assertLiveStatusFooter(row);
        await page.route('**/api/sessions/chat/queue', (route) => route.fulfill({ json: { queuedTurns: [] } }));
        const terminal = width === 360 ? 'Runner cancelled' : 'Runner failed';
        await page.evaluate(({ terminal, cancelled }) => {
          const turnId = 't-q-385';
          window.uxFixture.handleHubEvent({
            sessionId: 'chat', turnId, hostId: 'host-0', type: cancelled ? 'session.message' : 'turn.error',
            payload: cancelled ? { message: {
              messageId: 'cancelled-385', role: 'system', status: 'cancelled', turnId, content: terminal,
            } } : { message: terminal },
          });
        }, { terminal, cancelled: width === 360 });
        await page.locator('#messages').getByText(terminal, { exact: false }).waitFor();
        assert.equal(await page.locator('[data-live-stream-status], .turn-elapsed.is-live').count(), 0);
      } finally {
        await page.close();
      }
    }
    assert.deepEqual(site.unexpected, []);
  } finally {
    await browser.close();
    await site.close();
  }
});

test('real browser: runaway budget alert renders cleanly, upgrades warning to error, and restores via turn.state at 1280px and 360px', async () => {
  const { launchBrowser } = await import('../../scripts/ux-probe/browser.mjs');
  const { serveLocalSite, renderLocalState } = await import('../../scripts/ux-probe/local-site.mjs');
  const site = await serveLocalSite();
  const browser = await launchBrowser();
  try {
    for (const width of [1280, 360]) {
      const page = await browser.newPage({ viewport: { width, height: 900 }, serviceWorkers: 'block' });
      try {
        await page.goto(site.url);
        await page.evaluate(renderLocalState, 'idle');
        await page.evaluate(() => {
          const { state, handleHubEvent } = window.uxFixture;
          const now = Date.now();
          state.messages.push({ messageId: 'u-runaway', turnId: 't-runaway', role: 'user', content: 'Review PR #1170' });
          handleHubEvent({
            type: 'turn.tool',
            sessionId: 'chat',
            hostId: 'host-0',
            turnId: 't-runaway',
            ts: new Date(now).toISOString(),
            payload: {
              label: '运行预算告警：子代理 critic-final 已执行 25 步（阈值 25），请留意是否陷入反复调试。',
              runawayAlert: {
                code: 'critic_subagent_step_warn',
                severity: 'warning',
                label: '运行预算告警：子代理 critic-final 已执行 25 步（阈值 25），请留意是否陷入反复调试。',
              },
              traceRevision: 1,
              totalCount: 1,
              traceStartedAt: now - 30000,
              step: { ordinal: 1, revision: 1, label: 'task', at: now - 30000, status: 'running' },
            },
          });
        });
        const live = page.locator('[data-live-single-stream]');
        const alertBanner = live.locator('[data-live-runaway-alert]');
        await alertBanner.waitFor({ state: 'visible', timeout: 3000 });
        assert.equal(await alertBanner.getAttribute('data-severity'), 'warning');
        assert.match(await alertBanner.textContent(), /运行预算告警：子代理 critic-final 已执行 25 步/);
        assert.equal(await live.locator('.live-progress-note').count(), 0, 'runaway alert is not duplicated into timeline notes');
        assert.equal(await live.locator('.live-progress-current').isVisible(), false, 'runaway alert is not duplicated as current hint');
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${width}px warning has no overflow`);

        // Upgrade to error severity via reconnect turn.state snapshot
        await page.evaluate(() => {
          window.uxFixture.handleHubEvent({
            type: 'turn.state',
            sessionId: 'chat',
            hostId: 'host-0',
            turnId: 't-runaway',
            ts: new Date().toISOString(),
            payload: {
              active: true,
              turnId: 't-runaway',
              startedAt: Date.now() - 60000,
              traceRevision: 1,
              totalCount: 1,
              tools: [{ ordinal: 1, revision: 1, label: 'task', status: 'running' }],
              runawayAlert: {
                code: 'critic_subagent_step_cap',
                severity: 'error',
                label: '运行预算熔断：子代理 critic-final 已连续执行 50/50 步，已自动中止以防空转。',
              },
            },
          });
        });
        await alertBanner.filter({ hasText: '运行预算熔断：子代理 critic-final 已连续执行 50/50 步' }).waitFor({ timeout: 3000 });
        assert.equal(await alertBanner.getAttribute('data-severity'), 'error');
        assert.ok(await alertBanner.evaluate((el) => el.classList.contains('is-error')));
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${width}px error has no overflow`);
      } finally {
        await page.close();
      }
    }
    assert.deepEqual(site.unexpected, []);
  } finally {
    await browser.close();
    await site.close();
  }
});

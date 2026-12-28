import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  WAYPOINTS,
  classifyToolWaypoint,
  createRearviewLedger,
  degradeReceipt,
  freezeSnapshot,
  isValidWaypoint,
  summarizeFootprints,
  truncateTimestampToMinute,
} from '../../shared/rearview.mjs';
import { WebAgentHubBridge } from '../../shared/bridge.mjs';
import { INCLUDE_FILES } from '../src/releaseBundle.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function makeTestDir(t, label) {
  const dir = path.join(__dirname, `.tmp-${label}-${crypto.randomBytes(4).toString('hex')}`);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('closed vocabulary fail-closed: unknown waypoints dropped and arbitrary tool/MCP/skill/agent names collapse', () => {
  assert.equal(WAYPOINTS.length, 17);
  for (const wp of ['turn', 'approval', 'question', 'attachment', 'tool', 'shell', 'read', 'write', 'edit', 'search', 'web', 'mcp', 'skill', 'agent', 'provider', 'persist', 'cancel']) {
    assert.equal(isValidWaypoint(wp), true);
  }
  assert.equal(isValidWaypoint('secret_mcp_server'), false);
  assert.equal(isValidWaypoint('/etc/passwd'), false);

  assert.equal(classifyToolWaypoint('powershell'), 'shell');
  assert.equal(classifyToolWaypoint('bash'), 'shell');
  assert.equal(classifyToolWaypoint('view'), 'read');
  assert.equal(classifyToolWaypoint('read_file'), 'read');
  assert.equal(classifyToolWaypoint('create'), 'write');
  assert.equal(classifyToolWaypoint('edit'), 'edit');
  assert.equal(classifyToolWaypoint('apply_patch'), 'edit');
  assert.equal(classifyToolWaypoint('grep'), 'search');
  assert.equal(classifyToolWaypoint('glob'), 'search');
  assert.equal(classifyToolWaypoint('web_fetch'), 'web');
  assert.equal(classifyToolWaypoint('web_search'), 'web');
  assert.equal(classifyToolWaypoint('ask_user'), 'question');

  // User-installed MCP servers, custom skills, custom agents, and arbitrary tools fail-closed collapse.
  assert.equal(classifyToolWaypoint('mcp__corp_payroll_db__export_salaries'), 'mcp');
  assert.equal(classifyToolWaypoint('github-mcp-server-get_file_contents'), 'mcp');
  assert.equal(classifyToolWaypoint('private_server:secret_action'), 'mcp');
  assert.equal(classifyToolWaypoint('read_file', { isMcp: true }), 'mcp');
  assert.equal(classifyToolWaypoint('my_private_skill_name', { isSkill: true }), 'skill');
  assert.equal(classifyToolWaypoint('skill:internal_playbook'), 'skill');
  assert.equal(classifyToolWaypoint('custom_agent_alpha', { isSubagent: true }), 'agent');
  assert.equal(classifyToolWaypoint('task'), 'agent');
  assert.equal(classifyToolWaypoint('completely_unknown_user_tool_xyz'), 'tool');
  assert.equal(classifyToolWaypoint(null), 'tool');

  const records = [];
  const ledger = createRearviewLedger({ enabled: false, onRecord: (r) => records.push(r) });
  const chain = ledger.startChain({ sessionId: 'sess-vocab-1' });
  assert.equal(chain.markWaypoint('turn', '✓'), true);
  assert.equal(chain.markWaypoint('corp_secret_waypoint', '✓'), false);
  assert.equal(chain.beginWaypoint('call-bad', 'my_custom_mcp'), false);
  chain.markWaypoint('provider', '✓');
  const rec = chain.close('✓');
  assert.equal(rec.chain, 'turn>provider');
  assert.equal(records.length, 1);
  assert.equal(rec.chain.includes('corp_secret'), false);
  assert.equal(rec.chain.includes('my_custom_mcp'), false);
  ledger.dispose();
});

test('monotonic waypoint receipts only degrade (✓ -> ? -> !) and chain receipts stay honest', () => {
  assert.equal(degradeReceipt('✓', '?'), '?');
  assert.equal(degradeReceipt('?', '!'), '!');
  assert.equal(degradeReceipt('!', '✓'), '!');
  assert.equal(degradeReceipt('!', '?'), '!');
  assert.equal(degradeReceipt('?', '✓'), '?');

  const ledger = createRearviewLedger({ enabled: false });

  // Retry after failure must never erase '!' on the waypoint.
  const c1 = ledger.startChain({ sessionId: 's-mono' });
  c1.markWaypoint('turn', '✓');
  c1.markWaypoint('read', '✓');
  c1.markWaypoint('edit', '!');
  c1.markWaypoint('edit', '✓'); // retry succeeded, but '!' must persist
  c1.markWaypoint('provider', '✓');
  const r1 = c1.close('✓');
  assert.equal(r1.chain, 'turn>read>edit!>provider');
  assert.equal(r1.mark, '✓');

  // Default chain-level final receipt is '?' when no explicit ack is given.
  const c2 = ledger.startChain({ sessionId: 's-default' });
  c2.markWaypoint('turn', '✓');
  c2.markWaypoint('read', '✓');
  c2.markWaypoint('read', '?'); // degrades ✓ -> ?
  c2.markWaypoint('read', '✓'); // stays ?
  const r2 = c2.close();
  assert.equal(r2.chain, 'turn>read?');
  assert.equal(r2.mark, '?');

  // Chain failure cannot later upgrade to '✓'.
  const c3 = ledger.startChain({ sessionId: 's-fail' });
  c3.markWaypoint('turn', '✓');
  c3.markFailed();
  const r3 = c3.close('✓');
  assert.equal(r3.mark, '!');

  // Duplicate close is idempotent.
  assert.equal(c3.close('✓'), r3);
  ledger.dispose();
});

test('minute-truncated timestamps, stale chain flush (?), dual-column JSONL, freezeSnapshot stripping sessionId, and summarizeFootprints', (t) => {
  const dir = makeTestDir(t, 'rearview-disk');
  let clock = Date.parse('2026-12-28T08:32:54.371Z');
  assert.equal(truncateTimestampToMinute(clock), '2026-12-28T08:32Z');

  const ledger = createRearviewLedger({
    dir,
    enabled: true,
    staleMs: 1000,
    staleCheckIntervalMs: 0,
    flushIntervalMs: 0,
    now: () => clock,
  });
  t.after(() => ledger.dispose());

  const okChain = ledger.startChain({ sessionId: 'secret-session-id-999' });
  okChain.markWaypoint('turn', '✓');
  okChain.markWaypoint('read', '✓');
  okChain.markWaypoint('edit', '!');
  okChain.markWaypoint('provider', '✓');
  const okRec = okChain.close('✓');
  assert.equal(okRec.ts, '2026-12-28T08:32Z');
  assert.match(okRec.id, /^rv_[0-9a-f]{8}$/);
  assert.equal(okRec.local.sessionId, 'secret-session-id-999');

  // Open chain that goes stale (> staleMs) flushes honestly with '?'.
  const staleChain = ledger.startChain({ sessionId: 'secret-stale-session-888' });
  staleChain.markWaypoint('turn', '✓');
  staleChain.beginWaypoint('unfinished-call', 'shell');
  assert.equal(ledger.flushStale(clock + 1000).length, 0); // boundary is <= staleMs
  clock += 1001;
  const flushedStale = ledger.flushStale(clock);
  assert.equal(flushedStale.length, 1);
  assert.equal(flushedStale[0].chain, 'turn>shell?');
  assert.equal(flushedStale[0].mark, '?');
  assert.equal(flushedStale[0].ts, '2026-12-28T08:32Z');
  assert.equal(ledger.openCount, 0);

  // Raw JSONL has both public columns and local.sessionId.
  const rawJsonl = fs.readFileSync(ledger.filePath, 'utf8');
  assert.match(rawJsonl, /secret-session-id-999/);
  assert.match(rawJsonl, /secret-stale-session-888/);

  // freezeSnapshot exports strictly 4 public columns and strips sessionId completely.
  const frozen = freezeSnapshot(ledger.filePath);
  const lines = frozen.split('\n');
  assert.equal(lines.length, 2);
  assert.equal(lines[0], `${okRec.ts}  ${okRec.id}  turn>read>edit!>provider  ✓`);
  assert.equal(lines[1], `${flushedStale[0].ts}  ${flushedStale[0].id}  turn>shell?  ?`);
  assert.equal(frozen.includes('secret-session-id-999'), false);
  assert.equal(frozen.includes('secret-stale-session-888'), false);
  assert.equal(frozen.includes('local'), false);

  const summary = summarizeFootprints(ledger.filePath);
  assert.equal(summary.total, 2);
  assert.deepEqual(summary.marks, { '✓': 1, '?': 1, '!': 0 });
  assert.deepEqual(summary.waypoints.turn, { count: 2, ok: 2, unknown: 0, failed: 0 });
  assert.deepEqual(summary.waypoints.edit, { count: 1, ok: 0, unknown: 0, failed: 1 });
  assert.deepEqual(summary.waypoints.shell, { count: 1, ok: 0, unknown: 1, failed: 0 });
});

test('rearview.mjs has zero upload channels, is in copilot releaseBundle INCLUDE_FILES, and swallows disk failures', (t) => {
  assert.equal(INCLUDE_FILES.includes('adapters/shared/rearview.mjs'), true);
  const src = fs.readFileSync(new URL('../../shared/rearview.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /\bfetch\s*\(|node:http|node:https|WebSocket|publishToSession|sendBeacon/);

  // Point dir at an existing regular file so mkdirSync fails; ledger must not crash the turn.
  const blockerFile = path.join(__dirname, `.tmp-blocker-${crypto.randomBytes(4).toString('hex')}`);
  fs.writeFileSync(blockerFile, 'not-a-directory', 'utf8');
  t.after(() => fs.rmSync(blockerFile, { force: true }));

  const warnings = [];
  const ledger = createRearviewLedger({
    dir: path.join(blockerFile, 'nested'),
    enabled: true,
    flushIntervalMs: 0,
    logger: { warn: (...args) => warnings.push(args.join(' ')) },
  });
  const chain = ledger.startChain({ sessionId: 's-disk-err' });
  chain.markWaypoint('turn', '✓');
  const rec = chain.close('✓');
  assert.equal(rec.mark, '✓');
  assert.equal(warnings.length, 1);
  ledger.dispose();
});

test('WebAgentHubBridge (copilot-cli) records closed-vocabulary Rearview chains for completed, failed, and cancelled turns', async (t) => {
  const dir = makeTestDir(t, 'rearview-copilot-bridge');
  const recorded = [];
  const ledger = createRearviewLedger({
    dir,
    enabled: true,
    flushIntervalMs: 0,
    onRecord: (rec) => recorded.push(rec),
  });

  const secretPrompt = 'SUPER_SECRET_PROMPT_DO_NOT_LEAK';
  const secretPath = 'C:\\Users\\alice\\top-secret-repo\\secrets.env';
  let mode = 'success';

  const bridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example.test',
    hostId: 'copilot-rearview-host',
    hostToken: 'fixture-token',
    displayName: 'Copilot Rearview Host',
    adapterType: 'copilot-cli',
    workspacesBaseRoot: dir,
    rearview: ledger,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, messageId: 'm-1' }) }),
    runner: {
      async runTurn(ctx) {
        if (mode === 'fail') {
          ctx.onTool?.('Running private tool…', { id: 'c-fail', phase: 'start', name: 'mcp__secret_corp__query' });
          ctx.onTool?.('Failed', { id: 'c-fail', phase: 'finish', name: 'mcp__secret_corp__query', success: false });
          throw new Error(`Provider blew up on ${secretPath}`);
        }
        if (mode === 'cancel') {
          ctx.onTool?.('Reading…', { id: 'c-open', phase: 'start', name: 'read_file' });
          const abortErr = new Error('cancelled');
          ctx.signal.addEventListener('abort', () => {}, { once: true });
          // Simulate host cancel signal
          bridge.activeTurns.get(ctx.turnId)?.cancel?.();
          throw abortErr;
        }
        ctx.onTool?.(`Reading ${secretPath}`, { id: 'c1', phase: 'start', name: 'view' });
        ctx.onTool?.('Done', { id: 'c1', phase: 'finish', name: 'view', success: true });
        ctx.onTool?.('Editing…', { id: 'c2', phase: 'start', name: 'edit' });
        ctx.onTool?.('Edit failed', { id: 'c2', phase: 'finish', name: 'edit', success: false });
        ctx.onTool?.('Retrying edit…', { id: 'c3', phase: 'start', name: 'edit' });
        ctx.onTool?.('Edit ok', { id: 'c3', phase: 'finish', name: 'edit', success: true });
        ctx.onTool?.('Calling private MCP…', { id: 'c4', phase: 'start', name: 'mcp__acme_private_db__sql' });
        ctx.onTool?.('MCP ok', { id: 'c4', phase: 'finish', name: 'mcp__acme_private_db__sql', success: true });
        const approved = await ctx.onApproval?.({ toolName: 'powershell', summary: `rm ${secretPath}` });
        assert.equal(approved, 'allowed-once');
        ctx.onSubagentEvent?.({ type: 'started', subId: 'sub-secret-1', label: 'private-investigator' });
        ctx.onSubagentEvent?.({ type: 'completed', subId: 'sub-secret-1', label: 'private-investigator' });
        ctx.onDelta?.('Safe reply');
        return { text: 'Safe reply', effectiveModel: 'gpt-5.4' };
      },
    },
  });
  t.after(() => bridge.stop());
  bridge.publishToSession = () => true;

  // 1. Successful turn with read, failed+retried edit, private MCP, approval, subagent, provider, persist
  await bridge.handleEnvelope({
    v: '1.0',
    type: 'turn.start',
    hostId: 'copilot-rearview-host',
    sessionId: 'sess-cop-ok',
    turnId: 'turn-cop-ok',
    payload: { prompt: secretPrompt, executionMode: 'autopilot', member: { memberId: 'owner-1', role: 'owner' } },
  }, { fromHub: true });

  // 2. Failed turn
  mode = 'fail';
  await bridge.handleEnvelope({
    v: '1.0',
    type: 'turn.start',
    hostId: 'copilot-rearview-host',
    sessionId: 'sess-cop-fail',
    turnId: 'turn-cop-fail',
    payload: { prompt: secretPrompt, executionMode: 'autopilot', member: { memberId: 'owner-1', role: 'owner' } },
  }, { fromHub: true });

  // 3. Cancelled turn
  mode = 'cancel';
  await bridge.handleEnvelope({
    v: '1.0',
    type: 'turn.start',
    hostId: 'copilot-rearview-host',
    sessionId: 'sess-cop-cancel',
    turnId: 'turn-cop-cancel',
    payload: { prompt: secretPrompt, executionMode: 'autopilot', member: { memberId: 'owner-1', role: 'owner' } },
  }, { fromHub: true });

  assert.equal(recorded.length, 3);
  assert.equal(recorded[0].chain, 'turn>read>edit!>mcp>approval>agent>provider>persist');
  assert.equal(recorded[0].mark, '✓');

  assert.equal(recorded[1].chain, 'turn>mcp!>provider!');
  assert.equal(recorded[1].mark, '!');

  assert.equal(recorded[2].chain, 'turn>cancel>read?');
  assert.equal(recorded[2].mark, '?');

  // Verify zero secret / path / MCP server name leakage in both JSONL and frozen snapshot.
  const rawDisk = fs.readFileSync(ledger.filePath, 'utf8');
  const frozen = freezeSnapshot(ledger.filePath);
  for (const text of [rawDisk, frozen]) {
    assert.equal(text.includes(secretPrompt), false);
    assert.equal(text.includes('top-secret-repo'), false);
    assert.equal(text.includes('secrets.env'), false);
    assert.equal(text.includes('acme_private_db'), false);
    assert.equal(text.includes('secret_corp'), false);
    assert.equal(text.includes('private-investigator'), false);
  }
  assert.equal(frozen.includes('sess-cop-ok'), false);
});

test('WebAgentHubBridge records attachment and question waypoints on success and abort', async (t) => {
  const dir = makeTestDir(t, 'rearview-attach-q');
  const recorded = [];
  const ledger = createRearviewLedger({
    dir,
    enabled: true,
    flushIntervalMs: 0,
    onRecord: (rec) => recorded.push(rec),
  });

  const bridge = new WebAgentHubBridge({
    hubUrl: 'https://hub.example.test',
    hostId: 'copilot-rv-aq',
    hostToken: 'fixture-token',
    displayName: 'Copilot AQ',
    adapterType: 'copilot-cli',
    workspacesBaseRoot: dir,
    rearview: ledger,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, messageId: 'm-aq' }) }),
    runner: {
      async runTurn(ctx) {
        const qPromise = ctx.onQuestion?.({ question: 'Proceed with secret plan?', choices: ['Yes', 'No'] });
        const [pendingId, pending] = [...bridge.pendingQuestions.entries()][0];
        assert.ok(pendingId);
        pending.resolve({ answers: [{ id: 'ask_user', selected: ['Yes'] }] });
        const ans = await qPromise;
        assert.equal(ans.answer, 'Yes');
        return { text: 'done', attachments: [{ id: 'att-1', name: 'report.pdf' }] };
      },
    },
  });
  t.after(() => bridge.stop());
  bridge.publishToSession = () => true;

  await bridge.handleEnvelope({
    v: '1.0',
    type: 'turn.start',
    hostId: 'copilot-rv-aq',
    sessionId: 'sess-aq-1',
    turnId: 'turn-aq-1',
    payload: {
      prompt: 'hi',
      executionMode: 'autopilot',
      foregroundInteractive: true,
      member: { memberId: 'owner-1', role: 'owner' },
    },
  }, { fromHub: true });

  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].chain, 'turn>question>provider>attachment>persist');
  assert.equal(recorded[0].mark, '✓');
  const frozen = freezeSnapshot(ledger.filePath);
  assert.equal(frozen.includes('secret plan'), false);
  assert.equal(frozen.includes('report.pdf'), false);
});

test('createRearviewLedger.dispose() closes remaining open chains honestly with ? and flushes to disk', (t) => {
  const dir = makeTestDir(t, 'rearview-dispose-open');
  const recorded = [];
  const ledger = createRearviewLedger({
    dir,
    enabled: true,
    flushIntervalMs: 60_000,
    staleCheckIntervalMs: 0,
    onRecord: (rec) => recorded.push(rec),
  });

  const openChain = ledger.startChain({ sessionId: 'sess-dispose-open' });
  openChain.markWaypoint('turn', '✓');
  openChain.beginWaypoint('call-in-flight', 'shell');
  assert.equal(ledger.openCount, 1);

  ledger.dispose();

  assert.equal(ledger.openCount, 0);
  assert.equal(ledger.bufferedCount, 0);
  assert.equal(openChain.closed, true);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].chain, 'turn>shell?');
  assert.equal(recorded[0].mark, '?');

  const frozen = freezeSnapshot(ledger.filePath);
  assert.match(frozen, /turn>shell\?  \?$/);
  assert.equal(frozen.includes('sess-dispose-open'), false);
});

test('WebAgentHubBridge honors terminal deliveryLifecycle states in Rearview receipts (failed -> !, waiting -> ?, normal -> ✓)', async (t) => {
  const runDeliveryCase = async ({ relayOnly, deliveryLifecycle }) => {
    const dir = makeTestDir(t, `rearview-dl-${relayOnly ? 'relay' : 'cloud'}`);
    const recorded = [];
    const ledger = createRearviewLedger({
      dir,
      enabled: true,
      flushIntervalMs: 0,
      onRecord: (rec) => recorded.push(rec),
    });
    const bridge = new WebAgentHubBridge({
      hubUrl: 'https://hub.example.test',
      hostId: 'copilot-dl-host',
      hostToken: 'fixture-token',
      displayName: 'Copilot DL',
      adapterType: 'copilot-cli',
      relayOnly,
      workspacesBaseRoot: dir,
      rearview: ledger,
      runTurnPreflightImpl: async () => ({ ok: true }),
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, messageId: 'm-dl' }) }),
      runner: {
        async runTurn() {
          return {
            text: 'delivery status update',
            ...(deliveryLifecycle ? { deliveryLifecycle } : {}),
          };
        },
      },
    });
    t.after(() => bridge.stop());
    bridge.publishToSession = () => true;

    await bridge.handleEnvelope({
      v: '1.0',
      type: 'turn.start',
      hostId: 'copilot-dl-host',
      sessionId: 'sess-dl-1',
      turnId: 'turn-dl-1',
      payload: {
        prompt: 'run work',
        workOrderId: 'wo-1',
        executionMode: 'autopilot',
        member: { memberId: 'owner-1', role: 'owner' },
      },
    }, { fromHub: true });

    assert.equal(recorded.length, 1);
    return recorded[0];
  };

  const authoritativeFailed = {
    kind: 'background_job',
    ref: 'job-42',
    status: 'failed',
    error: 'background check failed',
    source: { adapter: 'copilot-cli', channel: 'runner', authoritative: true, deliveryBound: true },
    binding: { workOrderId: 'wo-1', sessionId: 'sess-dl-1', turnId: 'turn-dl-1' },
  };
  const authoritativeWaiting = {
    kind: 'background_job',
    ref: 'job-43',
    status: 'in_progress',
    source: { adapter: 'copilot-cli', channel: 'runner', authoritative: true, deliveryBound: true },
    binding: { workOrderId: 'wo-1', sessionId: 'sess-dl-1', turnId: 'turn-dl-1' },
  };

  const cloudFail = await runDeliveryCase({ relayOnly: false, deliveryLifecycle: authoritativeFailed });
  assert.equal(cloudFail.chain, 'turn>provider>persist');
  assert.equal(cloudFail.mark, '!');
  const relayFail = await runDeliveryCase({ relayOnly: true, deliveryLifecycle: authoritativeFailed });
  assert.equal(relayFail.chain, 'turn>provider');
  assert.equal(relayFail.mark, '!');

  const cloudWait = await runDeliveryCase({ relayOnly: false, deliveryLifecycle: authoritativeWaiting });
  assert.equal(cloudWait.chain, 'turn>provider>persist');
  assert.equal(cloudWait.mark, '?');
  const relayWait = await runDeliveryCase({ relayOnly: true, deliveryLifecycle: authoritativeWaiting });
  assert.equal(relayWait.chain, 'turn>provider');
  assert.equal(relayWait.mark, '?');

  const cloudOk = await runDeliveryCase({ relayOnly: false, deliveryLifecycle: null });
  assert.equal(cloudOk.chain, 'turn>provider>persist');
  assert.equal(cloudOk.mark, '✓');
  const relayOk = await runDeliveryCase({ relayOnly: true, deliveryLifecycle: null });
  assert.equal(relayOk.chain, 'turn>provider');
  assert.equal(relayOk.mark, '✓');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { buildGlobalConnectorTools } from '../../shared/bridge/device-tools.mjs';
import { buildOrdinaryDirectChatTools } from '../../shared/bridge/chief-handoff.mjs';
import { isHubImageTool } from '../../shared/tool-image-files.mjs';

const names = ['phone_action', 'phone_screenshot', 'phone_snapshot', 'phone_status'];
const member = { memberId: 'me', role: 'owner', phoneToolsEnabled: true };
const context = { sessionId: 'current', turnId: 'turn', member, memberId: 'me', executionMode: 'hitl' };

test('shared ordinary and Chief phone tools require an enabled owner turn, never readonly or voice', () => {
  const list = tools => tools.map(t => t.name).filter(n => n.startsWith('phone_')).sort();
  assert.deepEqual(list(buildOrdinaryDirectChatTools({}, context)), names);
  const bridge = { activeTurns: new Map([['turn', { sessionId: 'current', member }]]) };
  assert.deepEqual(list(buildGlobalConnectorTools(bridge, { sessionId: 'current', turnId: 'turn', memberId: 'me' })), names);
  for (const options of [{ member: null }, { member: { ...member, role: 'kid' } }, { executionMode: 'readonly' },
    { executionMode: 'no_tools' }, { member: { ...member, phoneToolsEnabled: false } }, { phaseProfile: 'stackchan' },
    { isVoiceTurn: true }]) {
    assert.deepEqual(list(buildOrdinaryDirectChatTools({}, { ...context, ...options })), []);
  }
  assert.deepEqual(list(buildGlobalConnectorTools({}, { sessionId: 'current' })), []);
  assert.equal(isHubImageTool('phone_screenshot'), true);
});

function fixture() {
  const posted = [];
  let result;
  const bridge = { async _hubApiRequest(method, url, body) {
    if (url.startsWith('/api/devices?')) return { ok: true, data: { ok: true, devices: [{ deviceId: 'gw', supportedCommands: names }] } };
    if (method === 'POST') {
      posted.push(body);
      return { ok: true, data: { ok: true, deviceOnline: true, command: { commandId: 'cmd' } } };
    }
    assert.equal(url, '/api/devices/gw/commands/cmd?sessionId=current');
    return { ok: true, data: { ok: true, status: 'completed', result } };
  } };
  const tools = buildOrdinaryDirectChatTools(bridge, context);
  return { posted, run(name, args, receipt) {
    result = { action: name, ...receipt };
    return tools.find(t => t.name === name).execute(args);
  } };
}

test('phone tools return compact observations, stop on guards and never retry or accept injected fields', async () => {
  const { posted, run } = fixture();
  const tap = { action: 'tap', ref: '@e1' };
  assert.equal((await run('phone_action', { ...tap, shell: 'bad' }, {})).ok, false);
  assert.equal(posted.length, 0);
  assert.equal((await run('phone_snapshot', { maxElements: 10 }, { ok: true, tree: '@e1 button' })).tree, '@e1 button');
  assert.equal((await run('phone_action', tap, { ok: true, sent: true, diff: '- @e1 button' })).diff, '- @e1 button');
  for (const code of ['PHONE_HIGH_RISK_BLOCKED', 'PHONE_PASSWORD_FIELD_BLOCKED', 'PHONE_SENSITIVE_APP_BLOCKED',
    'PHONE_APP_ALLOWLIST_REQUIRED', 'PHONE_LOCKED']) {
    const before = posted.length;
    const result = await run('phone_action', tap, { ok: false, code });
    assert.equal(result.code, code);
    assert.equal(result.requiresHumanApproval, true);
    assert.equal(result.doNotRetry, true);
    assert.match(result.hint, /停止.*人.*坐标/);
    assert.equal(posted.length, before + 1);
  }
});

test('screenshot tool refuses mismatched sessions or non-private attachments', async () => {
  const { posted, run } = fixture();
  const image = id => ({ attachmentId: id, url: `/api/attachments/me/${id}`, mime: 'image/png' });
  const receipt = { ok: true, attachments: [image('tv_fixture.png')], sessionId: 'current' };
  assert.equal((await run('phone_screenshot', {}, { ...receipt, sessionId: 'other' })).ok, false);
  assert.equal((await run('phone_screenshot', {}, { ...receipt, attachments: [image('plain.png')] })).ok, false);
  assert.equal((await run('phone_screenshot', {}, receipt)).attachments[0].attachmentId, 'tv_fixture.png');
  assert.equal(posted.at(-1).sessionId, 'current');
});

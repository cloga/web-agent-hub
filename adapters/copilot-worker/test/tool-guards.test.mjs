import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_TOOL_OUTPUT_MAX_CHARS,
  resolveToolGuardConfig,
  redactToolOutputSecrets,
  truncateToolOutput,
  guardToolOutput,
  guardCopilotToolResult,
  guardDshToolResult,
  guardToolInputArgs,
} from '../../shared/toolGuards.mjs';

test('toolGuards: resolveToolGuardConfig defaults and env overrides', () => {
  const def = resolveToolGuardConfig({});
  assert.deepEqual(def, {
    redactOutput: true,
    maxOutputChars: DEFAULT_TOOL_OUTPUT_MAX_CHARS,
    inputGuard: true,
  });
  const disabled = resolveToolGuardConfig({
    WEB_AGENT_HUB_TOOL_OUTPUT_REDACT: '0',
    WEB_AGENT_HUB_TOOL_OUTPUT_MAX_CHARS: '0',
    WEB_AGENT_HUB_TOOL_INPUT_GUARD: 'false',
  });
  assert.deepEqual(disabled, { redactOutput: false, maxOutputChars: 0, inputGuard: false });
  const clamped = resolveToolGuardConfig({ WEB_AGENT_HUB_TOOL_OUTPUT_MAX_CHARS: '500' });
  assert.equal(clamped.maxOutputChars, 4000);
});

test('toolGuards: redacts GitHub, API, AWS, Azure, Bearer, PEM, and env secrets without mangling ordinary code', () => {
  const sample = [
    'token=ghp_1234567890abcdefghijklmnopQRSTUV',
    'pat=github_pat_11ABCDEFGH_0123456789abcdefghijklmnop',
    'openai=sk-proj-abcdefghijklmnopqrstuvwxyz123456',
    'aws=AKIAIOSFODNN7EXAMPLE',
    'conn=DefaultEndpointsProtocol=https;AccountName=demo;AccountKey=AbCdEfGhIjKlMnOpQrStUvWxYz0123456789==',
    'sas=https://acct.blob.core.windows.net/c/b?sp=r&sig=AbCdEf0123456789%2F%2B%3DAbCdEf0123456789',
    'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.signaturePayload1234567890',
    'GITHUB_TOKEN=supersecretvalue12345',
    '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAtest\n-----END RSA PRIVATE KEY-----',
    'const secret = getSecret(); // ordinary code untouched',
  ].join('\n');

  const res = redactToolOutputSecrets(sample);
  assert.equal(res.redacted, true);
  assert.ok(res.count >= 9);
  assert.doesNotMatch(res.text, /ghp_1234567890/);
  assert.doesNotMatch(res.text, /github_pat_11ABCDEFGH/);
  assert.doesNotMatch(res.text, /sk-proj-abcdef/);
  assert.doesNotMatch(res.text, /AKIAIOSFODNN7EXAMPLE/);
  assert.doesNotMatch(res.text, /AbCdEfGhIjKlMnOpQrStUvWxYz/);
  assert.doesNotMatch(res.text, /eyJhbGciOiJIUzI1NiJ9/);
  assert.doesNotMatch(res.text, /supersecretvalue12345/);
  assert.doesNotMatch(res.text, /MIIEowIBAAKCAQEAtest/);
  assert.match(res.text, /\[REDACTED:GITHUB_TOKEN\]/);
  assert.match(res.text, /\[REDACTED:PRIVATE_KEY\]/);
  assert.match(res.text, /const secret = getSecret\(\); \/\/ ordinary code untouched/);
});

test('toolGuards: head+tail truncation preserves beginning and final summary lines', () => {
  const head = 'HEAD-START-LINE\n' + 'a'.repeat(5000) + '\n';
  const middle = 'MIDDLE-NOISE\n'.repeat(1000);
  const tail = '\n' + 'z'.repeat(3000) + '\nFINAL-SUMMARY: 42 passed, 0 failed';
  const big = head + middle + tail;

  const res = truncateToolOutput(big, 8000);
  assert.equal(res.truncated, true);
  assert.ok(res.omittedChars > 10000);
  assert.match(res.text, /^HEAD-START-LINE/);
  assert.match(res.text, /web-agent-hub truncated \d+ chars/);
  assert.match(res.text, /FINAL-SUMMARY: 42 passed, 0 failed$/);
  assert.ok(res.text.length <= 8600);
});

test('toolGuards: guardCopilotToolResult redacts before truncating and preserves ToolResultObject fields', () => {
  const secret = 'ghp_1234567890abcdefghijklmnopQRSTUV';
  const raw = {
    textResultForLlm: `start ${secret}\n` + 'x'.repeat(10000) + `\nend ${secret}`,
    resultType: 'success',
    sessionLog: 'keep-me',
  };
  const guarded = guardCopilotToolResult(raw, { redactOutput: true, maxOutputChars: 5000 });
  assert.ok(guarded);
  assert.equal(guarded.modifiedResult.resultType, 'success');
  assert.equal(guarded.modifiedResult.sessionLog, 'keep-me');
  assert.doesNotMatch(guarded.modifiedResult.textResultForLlm, /ghp_1234567890/);
  assert.match(guarded.modifiedResult.textResultForLlm, /\[REDACTED:GITHUB_TOKEN\]/);
  assert.equal(guarded.truncated, true);

  assert.equal(guardCopilotToolResult({ textResultForLlm: 'clean output', resultType: 'success' }), null);
});

test('toolGuards: guardDshToolResult sanitizes mutable string and text-block arrays and ignores frozen objects', () => {
  const secret = 'ghp_1234567890abcdefghijklmnopQRSTUV';
  const strResult = { isError: false, content: `ok ${secret}` };
  const g1 = guardDshToolResult(strResult, { redactOutput: true, maxOutputChars: 64000 });
  assert.ok(g1?.changed);
  assert.equal(strResult.content, 'ok [REDACTED:GITHUB_TOKEN]');

  const blockResult = {
    isError: false,
    message: { content: [{ type: 'text', text: `block ${secret}` }, { type: 'image', data: 'abc' }] },
  };
  const g2 = guardDshToolResult(blockResult, { redactOutput: true, maxOutputChars: 64000 });
  assert.ok(g2?.changed);
  assert.equal(blockResult.message.content[0].text, 'block [REDACTED:GITHUB_TOKEN]');
  assert.equal(blockResult.message.content[1].data, 'abc');

  const frozen = Object.freeze({ isError: false, content: `frozen ${secret}` });
  assert.equal(guardDshToolResult(frozen, { redactOutput: true, maxOutputChars: 64000 }), null);
});

test('toolGuards: PreToolUse guardToolInputArgs injects --no-pager conservatively on single-line shell git commands', () => {
  const r1 = guardToolInputArgs('powershell', { command: 'git log -n 5', description: 'Check log' });
  assert.equal(r1?.modifiedArgs.command, 'git --no-pager log -n 5');
  assert.equal(r1?.modifiedArgs.description, 'Check log');

  const r2 = guardToolInputArgs('bash', { command: 'git -C C:\\repo diff origin/main' });
  assert.equal(r2?.modifiedArgs.command, 'git --no-pager -C C:\\repo diff origin/main');

  // Already has --no-pager / -P / GIT_PAGER=, or multiline, or non-shell, or non-pager subcommand -> untouched
  assert.equal(guardToolInputArgs('powershell', { command: 'git --no-pager log -n 5' }), null);
  assert.equal(guardToolInputArgs('powershell', { command: 'git -P diff' }), null);
  assert.equal(guardToolInputArgs('bash', { command: 'GIT_PAGER=cat git log' }), null);
  assert.equal(guardToolInputArgs('powershell', { command: 'git log -n 5\ngit status' }), null);
  assert.equal(guardToolInputArgs('powershell', { command: 'git commit -m "log"' }), null);
  assert.equal(guardToolInputArgs('view', { command: 'git log' }), null);
  assert.equal(guardToolInputArgs('powershell', { command: 'git log -n 5' }, { inputGuard: false }), null);
});

test('toolGuards: guardToolOutput respects disabled flags cleanly', () => {
  const raw = 'ghp_1234567890abcdefghijklmnopQRSTUV' + 'x'.repeat(70000);
  const res = guardToolOutput(raw, { redactOutput: false, maxOutputChars: 0 });
  assert.equal(res.changed, false);
  assert.equal(res.text, raw);
});

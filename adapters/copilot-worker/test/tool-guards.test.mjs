import test from 'node:test';
import assert from 'node:assert/strict';
import '../../shared/test/context-slimming-ab-eval.test.mjs';
import '../../shared/test/voice-footprint.test.mjs';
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
    redactOutput: false,
    maxOutputChars: DEFAULT_TOOL_OUTPUT_MAX_CHARS,
    inputGuard: true,
  });
  const enabled = resolveToolGuardConfig({
    WEB_AGENT_HUB_TOOL_OUTPUT_REDACT: '1',
    WEB_AGENT_HUB_TOOL_OUTPUT_MAX_CHARS: '0',
    WEB_AGENT_HUB_TOOL_INPUT_GUARD: 'false',
  });
  assert.deepEqual(enabled, { redactOutput: true, maxOutputChars: 0, inputGuard: false });
  const clamped = resolveToolGuardConfig({ WEB_AGENT_HUB_TOOL_OUTPUT_MAX_CHARS: '500' });
  assert.equal(clamped.maxOutputChars, 4000);
});

// Build synthetic secret tokens dynamically so static credential scanners never flag test source.
const fakeGhToken = () => ['ghp', '1234567890abcdefghijklmnopQRSTUV'].join('_');

test('voice budget is configurable, respects tighter host limits and spans DSH text blocks', () => {
  const voice = { isVoiceTurn: true };
  assert.equal(resolveToolGuardConfig({ WEB_AGENT_HUB_VOICE_TOOL_OUTPUT_MAX_CHARS: '   ' }, voice).maxOutputChars, 12_000);
  const config = resolveToolGuardConfig({ WEB_AGENT_HUB_VOICE_TOOL_OUTPUT_MAX_CHARS: '6000' }, voice);
  const result = { content: [
    { type: 'text', text: `start ${fakeGhToken()} ${'x'.repeat(5000)}` },
    { type: 'image', data: 'image' },
    { type: 'text', text: `${'y'.repeat(5000)} end` },
  ] };
  guardDshToolResult(result, config);
  const text = result.content.map((item) => item.text).join('');
  assert.ok(text.length <= 6000);
  assert.match(text, /^start \[REDACTED:GITHUB_TOKEN\][\s\S]*truncated[\s\S]* end$/);
  assert.ok(result.content.some((item) => item.type === 'image'));
  assert.equal(resolveToolGuardConfig({ WEB_AGENT_HUB_TOOL_OUTPUT_MAX_CHARS: '5000' }, voice).maxOutputChars, 5000);
});
const fakeGhPat = () => ['github', 'pat', '11ABCDEFGH', '0123456789abcdefghijklmnop'].join('_');
const fakeApiKey = () => ['sk', 'proj', 'abcdefghijklmnopqrstuvwxyz123456'].join('-');
const fakeAwsKey = () => ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
const fakeAzureKey = () => ['Account', 'Key=AbCdEfGhIjKlMnOpQrStUvWxYz0123456789=='].join('');
const fakeAzureSas = () => `https://acct.blob.core.windows.net/c/b?sp=r&${'sig'}=AbCdEf0123456789%2F%2B%3DAbCdEf0123456789`;
const fakeJwt = () => ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJ1c2VyIn0', 'signaturePayload1234567890'].join('.');
const fakePem = () => [`-----BEGIN ${'RSA PRIVATE KEY'}-----`, 'MIIEowIBAAKCAQEAtest', `-----END ${'RSA PRIVATE KEY'}-----`].join('\n');

test('toolGuards: redacts GitHub, API, AWS, Azure, Bearer, PEM, and env secrets without mangling ordinary code', () => {
  const sample = [
    `token=${fakeGhToken()}`,
    `pat=${fakeGhPat()}`,
    `openai=${fakeApiKey()}`,
    `aws=${fakeAwsKey()}`,
    `conn=DefaultEndpointsProtocol=https;AccountName=demo;${fakeAzureKey()}`,
    `sas=${fakeAzureSas()}`,
    `Authorization: Bearer ${fakeJwt()}`,
    `${'GITHUB'}_TOKEN=supersecretvalue12345`,
    fakePem(),
    'const secret = getSecret(); // ordinary code untouched',
  ].join('\n');

  const res = redactToolOutputSecrets(sample);
  assert.equal(res.redacted, true);
  assert.ok(res.count >= 9);
  assert.doesNotMatch(res.text, /1234567890abcdefgh/);
  assert.doesNotMatch(res.text, /11ABCDEFGH/);
  assert.doesNotMatch(res.text, /abcdefghijklmnopqrstuvwxyz123456/);
  assert.doesNotMatch(res.text, /IOSFODNN7EXAMPLE/);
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
  const secret = fakeGhToken();
  const raw = {
    textResultForLlm: `start ${secret}\n` + 'x'.repeat(10000) + `\nend ${secret}`,
    resultType: 'success',
    sessionLog: 'keep-me',
  };
  const guarded = guardCopilotToolResult(raw, { redactOutput: true, maxOutputChars: 5000 });
  assert.ok(guarded);
  assert.equal(guarded.modifiedResult.resultType, 'success');
  assert.equal(guarded.modifiedResult.sessionLog, 'keep-me');
  assert.doesNotMatch(guarded.modifiedResult.textResultForLlm, /1234567890abcdefgh/);
  assert.match(guarded.modifiedResult.textResultForLlm, /\[REDACTED:GITHUB_TOKEN\]/);
  assert.equal(guarded.truncated, true);

  assert.equal(guardCopilotToolResult({ textResultForLlm: 'clean output', resultType: 'success' }), null);
});

test('toolGuards: guardDshToolResult sanitizes mutable string and text-block arrays and ignores frozen objects', () => {
  const secret = fakeGhToken();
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

  const r2 = guardToolInputArgs('bash', { command: 'git -C /workspace/repo diff origin/main' });
  assert.equal(r2?.modifiedArgs.command, 'git --no-pager -C /workspace/repo diff origin/main');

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
  const raw = fakeGhToken() + 'x'.repeat(70000);
  const res = guardToolOutput(raw, { redactOutput: false, maxOutputChars: 0 });
  assert.equal(res.changed, false);
  assert.equal(res.text, raw);
});

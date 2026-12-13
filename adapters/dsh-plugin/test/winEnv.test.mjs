import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeWindowsUserEnv, parseRegQueryEnvOutput } from '../../shared/winEnv.mjs';

test('winEnv: parses reg.exe HKCU\\Environment output and merges missing prefixed vars without overwriting existing', () => {
  const sample = [
    '',
    'HKEY_CURRENT_USER\\Environment',
    '    DSH_HUB_URL    REG_SZ    https://hub.example.com',
    '    DSH_HUB_HOST_ID    REG_SZ    example-host',
    '    DSH_HUB_HOST_TOKEN    REG_SZ    tok_abc_123',
    '    DSH_HUB_DISPLAY_NAME    REG_SZ    Example DSH Host',
    '    UNRELATED_VAR    REG_SZ    should-not-copy',
    '',
  ].join('\r\n');

  const parsed = parseRegQueryEnvOutput(sample);
  assert.equal(parsed.DSH_HUB_HOST_ID, 'example-host');
  assert.equal(parsed.DSH_HUB_DISPLAY_NAME, 'Example DSH Host');

  let called = 0;
  const merged = mergeWindowsUserEnv(
    { DSH_HUB_DISPLAY_NAME: 'Explicit Override' },
    {
      prefixes: ['DSH_HUB_', 'WEB_AGENT_HUB_'],
      requiredKeys: ['DSH_HUB_HOST_TOKEN', 'WEB_AGENT_HUB_HOST_TOKEN'],
      platform: 'win32',
      execFileSyncImpl: () => {
        called += 1;
        return sample;
      },
    },
  );
  assert.equal(called, 1);
  assert.equal(merged.DSH_HUB_HOST_TOKEN, 'tok_abc_123');
  assert.equal(merged.DSH_HUB_HOST_ID, 'example-host');
  assert.equal(merged.DSH_HUB_DISPLAY_NAME, 'Explicit Override');
  assert.equal(merged.UNRELATED_VAR, undefined);

  // Skips registry call when requiredKey is already present in process.env
  const fast = mergeWindowsUserEnv(
    { DSH_HUB_HOST_TOKEN: 'already_present' },
    {
      prefixes: ['DSH_HUB_'],
      requiredKeys: ['DSH_HUB_HOST_TOKEN'],
      platform: 'win32',
      execFileSyncImpl: () => {
        called += 1;
        return sample;
      },
    },
  );
  assert.equal(called, 1);
  assert.equal(fast.DSH_HUB_HOST_TOKEN, 'already_present');
});

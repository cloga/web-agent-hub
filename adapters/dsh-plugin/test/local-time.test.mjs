import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkVoiceLocalTime } from '../../shared/test/voiceLocalTime.mjs';
import { listDshSharedModules } from '../scripts/build-release.mjs';

test('DSH bridge annotates only voice and StackChan user prompts', (t) => checkVoiceLocalTime(t, 'dsh'));

test('DSH release discovers the shared local time formatter', () => {
  assert.ok(listDshSharedModules(fileURLToPath(new URL('../../shared/', import.meta.url))).includes('localTime.mjs'));
});

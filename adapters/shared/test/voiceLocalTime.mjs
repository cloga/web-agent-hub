import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebAgentHubBridge } from '../bridge.mjs';

export async function checkVoiceLocalTime(t, adapterType) {
  const workspacePath = mkdtempSync(join(tmpdir(), 'hub-local-time-'));
  t.after(() => rmSync(workspacePath, { recursive: true, force: true }));
  const previous = process.env.HUB_TIMEZONE;
  process.env.HUB_TIMEZONE = 'Asia/Shanghai';
  t.after(() => {
    if (previous === undefined) delete process.env.HUB_TIMEZONE;
    else process.env.HUB_TIMEZONE = previous;
  });
  const turns = [];
  const bridge = new WebAgentHubBridge({
    adapterType, hubUrl: 'https://hub.example.test', hostId: 'host', hostToken: 'fixture',
    fetchImpl: async () => Response.json({ ok: true }),
    runner: { async runTurn({ prompt, systemPrompt, isVoiceTurn }) {
      turns.push({ prompt, systemPrompt, isVoiceTurn });
      return { text: 'ok' };
    } },
  });
  t.after(() => bridge.stop());
  bridge.publishToSession = () => {};
  bridge._persistMessageWithRetry = async () => ({ messageId: 'reply' });
  for (const [i, [input, voice, local]] of [
    [{ prompt: '[StackChan 语音对话] status' }, true, true],
    [{ prompt: 'status', voiceTurn: true }, true, true],
    [{ prompt: 'status', phaseProfile: ' StackChan ' }, false, true],
    [{ prompt: 'review changes' }, false, false],
    [{ prompt: 'plan', isSuperMaster: true, superMasterSystemPrompt: 'stable' }, false, false],
  ].entries()) {
    await bridge.handleEnvelope({
      v: '1.0', type: 'turn.start', hostId: 'host', sessionId: `session-${i}`, turnId: `turn-${i}`,
      payload: { workspacePath, executionMode: 'readonly', member: { role: 'owner', workspaceKey: 'test' }, ...input },
    }, { fromHub: true });
    const turn = turns[i];
    assert.equal(turn.isVoiceTurn, voice);
    assert.equal(turn.systemPrompt, input.superMasterSystemPrompt);
    if (local) {
      assert.match(turn.prompt, /^\[本地时间\] [^\n]*Asia\/Shanghai UTC\+8[^\n]*UTC（Z）[^\n]*\n/);
      assert.equal(turn.prompt.slice(turn.prompt.indexOf('\n') + 1), input.prompt);
    } else assert.equal(turn.prompt, input.prompt);
  }
}

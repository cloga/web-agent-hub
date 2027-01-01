import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { verifyDeviceCapabilityGuardrails } from '../lib/device-capability-guardrails.mjs';
import { createCameraDeviceClient } from '../../adapters/camera-device/src/index.mjs';
import { createHubDeviceSync } from '../../adapters/stackchan-gateway/src/hubDeviceSync.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const rover = 'adapters/rover-device/src/index.mjs';
const camera = 'adapters/camera-device/src/index.mjs';
const gateway = 'adapters/stackchan-gateway/src/hubDeviceSync.mjs';
const workspace = 'web/rover-command.js';
const tools = 'adapters/shared/bridge/device-tools.mjs';
const command = 'adapters/shared/bridge/device-command.mjs';
const bundle = 'adapters/copilot-worker/src/releaseBundle.mjs';
const policy = 'adapters/shared/policy.mjs';
const contract = 'docs/device-capability-contract.md';

test('real repository satisfies the device contract', async () => {
  const report = await verifyDeviceCapabilityGuardrails(root);
  assert.ok(report.pairs > report.exemptions);
});

// Copy only the source graph, never a checkout, installed dependencies or device configuration.
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-device-contract-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, 'red');
  for (const file of [rover, camera, gateway, workspace, 'web/rover-workspace.js', 'web/index.html', bundle, contract, 'AGENTS.md', 'api/src/functions/devices.js']) {
    fs.cpSync(path.join(root, file), path.join(repo, file));
  }
  for (const [dir, pattern] of [['api/src/lib', /^device\w+\.js$/], ['adapters/shared', /\.mjs$/]]) {
    fs.cpSync(path.join(root, dir), path.join(repo, dir), {
      recursive: true,
      filter: src => fs.statSync(src).isDirectory()
        ? !['node_modules', 'test'].includes(path.basename(src)) : pattern.test(path.basename(src)),
    });
  }
  return repo;
}

for (const [label, file, before, after, error] of [
  ['kind-specific Agent exposure', command, "camera: ['stream_control',", 'camera: [', /Agent.*camera\.stream_control/],
  ['Hub dispatch gate', 'api/src/lib/deviceRegistry.js', '!isCommandAllowedForKind(existing.kind, action)', 'false', /Hub.*isCommandAllowedForKind/],
  ['Hub action validator', 'api/src/lib/deviceCapabilities.js', "if (action === 'drive') {\n    const velocity", "if (false) {\n    const velocity", /Hub.*mobile_robot\.drive/],
  ['Hub validation bypass', 'api/src/lib/deviceCommandSanitizer.js', 'if (vol === null)', 'if (false)', /Hub.*stackchan\.set_volume/],
  ['connector validator', 'api/src/lib/deviceConnectorSanitizer.js', "action === 'weather_get'", 'false', /Hub.*stackchan\.weather_get/],
  ['shared specialized dispatch', 'adapters/shared/bridge/device-photo.mjs', "action: 'capture_photo'", "action: 'other'", /Agent.*stackchan\.capture_photo/],
  ['sensory registration', tools, "'device_command',", '', /DEVICE_SENSORY_TOOL_NAMES/],
  ['orchestration registration', policy, "'device_command',", '', /SUPER_MASTER_HUB_ORCHESTRATION_TOOLS/],
  ['release input', bundle, `'${command}',`, '', /INCLUDE_FILES/],
  ['rover completion log', rover, 'logger.info?.(entry)', 'void entry', /rover-device.*log/],
  ['camera receipt log', camera, 'camera.command.received', 'camera.other', /camera-device.*log/],
  ['gateway completion log', gateway, 'stackchan.command.completed', 'stackchan.other', /stackchan-gateway.*log/],
  ['rover heartbeat', rover, 'commandResults: batch', 'omitted: batch', /rover-device.*commandResults/],
  ['camera heartbeat', camera, '? { commandResults }', '? {}', /camera-device.*commandResults/],
  ['gateway heartbeat', gateway, 'commandResults: resultsToSend', 'omitted: resultsToSend', /stackchan-gateway.*commandResults/],
  ['structured error', camera, 'error: String(result.error)', 'omitted: String(result.error)', /camera-device.*error/],
  ['Web receipt URL', workspace, '/commands/', '/other/', /rover-workspace.*receipt/],
  ['Web receipt consumption', workspace, 'await waitForReceipt(', 'await other(', /rover-workspace.*receipt/],
  ['Web receipt wiring', 'web/rover-workspace.js', 'commands.sendAction(', 'commands.other(', /rover-workspace.*receipt/],
  ['Web receipt asset', 'web/index.html', 'src="/rover-command.js"', 'src="/other.js"', /rover-workspace.*receipt/],
  ['receipt endpoint', 'api/src/functions/devices.js', '/commands/{commandId}', '/other/{commandId}', /Hub command receipt/],
  ['mandatory reference', 'AGENTS.md', contract, 'other.md', /AGENTS\.md/],
]) {
  test(`${label}: fail on removal and pass after repair`, async t => {
    const repo = fixture(t);
    const target = path.join(repo, file);
    const original = fs.readFileSync(target, 'utf8').replaceAll('\r\n', '\n');
    const broken = original.replace(before, after);
    assert.notEqual(broken, original, `Update mutation for ${file}`);
    fs.writeFileSync(target, broken);
    await assert.rejects(verifyDeviceCapabilityGuardrails(repo), error);
    fs.writeFileSync(target, original);
    // A new module URL graph prevents Node reusing the broken ESM imports.
    const repaired = path.join(path.dirname(repo), 'green');
    fs.renameSync(repo, repaired);
    await verifyDeviceCapabilityGuardrails(repaired);
  });
}

for (const [name, create, action] of [
  ['camera', createCameraDeviceClient, 'stream_control'],
  ['stackchan', createHubDeviceSync, 'set_volume'],
]) {
  test(`${name} correlates safe logs and heartbeat failures without logging inputs`, async t => {
    const beats = [];
    const events = [];
    const record = entry => events.push(name === 'stackchan' ? JSON.parse(entry) : entry);
    const commandId = 'cmd_0123456789abcdef';
    const commands = [{ commandId, action, payload: { action: 'private-input', volume: 20 } }];
    const client = create({
      hubUrl: 'https://hub.example.test', hostToken: 'fixture', deviceId: `${name}-demo`,
      gateway: { getStatus: () => ({}), setVolume() { throw new Error('private-exception'); } },
      logger: { info: record, warn: record },
      fetchImpl: async (_, init) => {
        beats.push(JSON.parse(init.body));
        return { ok: true, json: async () => ({ ok: true, commands: commands.splice(0) }) };
      },
    });
    t.after(() => client.stop());
    assert.ok((await client.beat()).ok);
    if (beats.length === 1) assert.ok((await client.beat()).ok);
    const [result] = beats[1].commandResults;
    assert.equal(result.commandId, commandId);
    assert.equal(result.ok, false);
    assert.doesNotMatch(JSON.stringify(events), /private-/);
    const logs = events.filter(event => event.commandId === commandId);
    assert.deepEqual(logs.map(event => event.event), [`${name}.command.received`, `${name}.command.completed`]);
    assert.equal(logs[1].ok, false);
    assert.ok(logs[1].errorCode);
    assert.equal(result.errorCode, logs[1].errorCode);
  });
}

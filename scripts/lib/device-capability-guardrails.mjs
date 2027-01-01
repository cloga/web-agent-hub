import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const AGENT_EXEMPTIONS = {
  'mobile_robot.patrol': { category: 'planned', reason: 'No remote patrol handler in rover-device; local vision is not this command.' },
  'mobile_robot.capture_photo': { category: 'planned', reason: 'The rover camera feed has no command-based capture handler.' },
  'stackchan.speak': { category: 'privacy', reason: 'Raw speech broadcasts private text to bystanders outside the conversation.' },
  'stackchan.stage_show': { category: 'privacy', reason: 'Raw shared-display content must use the scoped screen_push path.' },
  'stackchan.stage_control': { category: 'privacy', reason: 'Direct stage controls can activate a shared camera feed.' },
  'stackchan.set_speech_provider': { category: 'management', reason: 'Persistent speech provider configuration.' },
  'stackchan.manage_voiceprints': { category: 'privacy', reason: 'Biometric identity and consent management.' },
  'stackchan.smart_home_status': { category: 'management', reason: 'Connector configuration health, not device discovery.' },
  'stackchan.netease_status': { category: 'privacy', reason: 'Account login state.' },
  'stackchan.netease_qr_start': { category: 'privacy', reason: 'Interactive account sign-in challenge.' },
  'stackchan.netease_qr_check': { category: 'privacy', reason: 'Interactive sign-in confirmation.' },
  'stackchan.netease_logout': { category: 'management', reason: 'Revoke the configured music account.' },
  'stackchan.bilibili_status': { category: 'privacy', reason: 'Account login state.' },
  'stackchan.bilibili_qr_start': { category: 'privacy', reason: 'Interactive account sign-in challenge.' },
  'stackchan.bilibili_qr_check': { category: 'privacy', reason: 'Interactive sign-in confirmation.' },
  'stackchan.bilibili_cookie_set': { category: 'privacy', reason: 'Account credential provisioning.' },
  'stackchan.bilibili_logout': { category: 'management', reason: 'Revoke the configured video account.' },
  'stackchan.music_assistant_status': { category: 'management', reason: 'Backend configuration health.' },
  'stackchan.music_assistant_players': { category: 'privacy', reason: 'Raw player inventory identifies household endpoints.' },
  'stackchan.music_assistant_play': { category: 'management', reason: 'Direct backend URI/player targeting; use shared music_control.' },
  'stackchan.music_assistant_control': { category: 'management', reason: 'Direct backend player management; use shared music_control.' },
};

function check(condition, message) {
  if (!condition) throw new Error(`Device capability contract: ${message}`);
}

function verifyHub(read, require, hub, pairs) {
  const registry = read('api/src/lib/deviceRegistry.js');
  check(/!ALLOWED_DEVICE_COMMANDS\.includes\(action\)/.test(registry)
    && /!isCommandAllowedForKind\(existing\.kind, action\)/.test(registry), 'Hub must enforce isCommandAllowedForKind');
  check(/const checked = sanitizeCommandPayload\(action, payload, kind\);\s*if \(!checked\.ok\)/.test(registry),
    'Hub must reject failed sanitizeCommandPayload validation');
  const { createCommandPayloadSanitizer } = require('./deviceCommandSanitizer.js');
  const sanitize = createCommandPayloadSanitizer({
    ...hub, isPlainObject: value => value !== null && typeof value === 'object' && !Array.isArray(value),
    cleanText: value => value.trim(), sanitizeSafeId: value => typeof value === 'string' ? value : '',
  });
  const { CONNECTOR_COMMAND_ACTIONS, sanitizeConnectorCommandPayload } = require('./deviceConnectorSanitizer.js');
  const { PHONE_COMMANDS } = require('./devicePhoneSanitizer.js');
  const hardware = read('api/src/lib/deviceRelayProjection.js').match(/const LIVE_HARDWARE_ACTIONS = new Set\(\[([^\]]+)\]/)?.[1];
  const routes = read('api/src/functions/devices.js');
  for (const { kind, action, key } of pairs) {
    check(/^[a-z][a-z0-9_]*$/.test(action) && hub.ALLOWED_DEVICE_COMMANDS.includes(action)
      && hub.isCommandAllowedForKind(kind, action) && sanitize(action, [], kind).ok === false,
      `Hub kind/payload gate missing for ${key}`);
    // Scope checks to the actual input handlers, not result formatters or the registry itself.
    let handler = sanitize;
    if (hub.MOBILE_ROBOT_COMMAND_ACTIONS.includes(action)) {
      check(String(sanitize).includes('return sanitizeMobileRobotCommand(action,'), `Hub robot dispatch missing for ${key}`);
      handler = hub.sanitizeMobileRobotCommand;
    } else if (CONNECTOR_COMMAND_ACTIONS.has(action)) {
      check(String(sanitize).includes('return sanitizeConnectorCommandPayload(action,'), `Hub connector dispatch missing for ${key}`);
      handler = sanitizeConnectorCommandPayload;
      if (PHONE_COMMANDS.includes(action)) {
        check(String(handler).includes('return phonePayload(action,') && sanitize(action, { extra: true }, kind).ok === false,
          `Hub phone validator missing for ${key}`);
        continue;
      }
    } else if (['capture_photo', 'unbind_werewolf', 'stage_show', 'stage_control'].includes(action)) {
      // Legacy live-hardware actions share the base sanitizer and relay gate.
      check(hardware?.includes(`'${action}'`) && !sanitize(action, { text: '' }, kind).ok
        && (action.startsWith('stage_') || routes.includes(`body.action === '${action}'`)),
        `Hub live command validation missing for ${key}`);
      continue;
    }
    check(new RegExp(`\\baction\\s*===\\s*['"]${action}['"]`).test(String(handler)),
      `Hub action validator missing for ${key}`);
    // Check actual rejection/projection too: an empty branch must not count as validation.
    if (['stop', 'dock'].includes(action)) {
      check(sanitize(action, {}, kind).ok && !sanitize(action, { text: '' }, kind).ok,
        `Hub no-argument validation missing for ${key}`);
    } else if (CONNECTOR_COMMAND_ACTIONS.has(action)) {
      const probe = sanitize(action, { relayId: 'demo', extra: true }, kind);
      check(probe.ok === false || (probe.payload?.relayId === 'demo' && !Object.hasOwn(probe.payload, 'extra')),
        `Hub connector payload validation missing for ${key}`);
    } else {
      check(sanitize(action, {}, kind).ok === false, `Hub required parameters not enforced for ${key}`);
    }
  }
  check(routes.includes("route: 'devices/{deviceId}/commands/{commandId}'")
    && routes.includes('await getDeviceCommandResult('), 'Hub command receipt route missing');
}

// Inspect only registered executors. A tool description or a string in an unrelated schema is not a dispatch.
function specializedActions(tools, buildGlobalConnectorTools) {
  const actions = new Set();
  for (const { name, execute } of tools) {
    const source = String(execute);
    for (const [, action] of source.matchAll(/(?:\baction:\s*|\b(?:runConnector|dispatch)\(\s*)['"](\w+)['"]/g)) {
      actions.add(action);
    }
    if (name.startsWith('phone_') && source.includes('dispatch(name,')) actions.add(name);
    if (name === 'device_show_image' && source.includes('dispatch(deviceId,')
      && String(buildGlobalConnectorTools).includes("runConnector('device_show_image',")) actions.add(name);
  }
  return actions;
}

async function verifyAgent(load, hub, pairs) {
  const { DEVICE_SENSORY_TOOL_NAMES, buildDeviceSensoryTools, buildGlobalConnectorTools } =
    await load('adapters/shared/bridge/device-tools.mjs');
  const { SUPER_MASTER_HUB_ORCHESTRATION_TOOLS } = await load('adapters/shared/policy.mjs');
  const { INCLUDE_FILES } = await load('adapters/copilot-worker/src/releaseBundle.mjs');
  check(DEVICE_SENSORY_TOOL_NAMES.includes('device_command'), 'device_command missing from DEVICE_SENSORY_TOOL_NAMES');
  check(SUPER_MASTER_HUB_ORCHESTRATION_TOOLS.has('device_command'), 'device_command missing from SUPER_MASTER_HUB_ORCHESTRATION_TOOLS');
  check(['device-command', 'device-tools'].every(name => INCLUDE_FILES.includes(`adapters/shared/bridge/${name}.mjs`)),
    'device_command bridge missing from INCLUDE_FILES');

  const devices = Object.entries(hub.DEVICE_KIND_CAPABILITIES).map(([kind, supportedCommands]) =>
    ({ kind, deviceId: kind, online: true, supportedCommands }));
  const bridge = {
    async _hubApiRequest(method) {
      check(method === 'GET', 'device discovery must be read-only');
      return { ok: true, data: { ok: true, devices } };
    },
  };
  const member = { memberId: 'demo', role: 'owner', phoneToolsEnabled: true };
  for (const phaseProfile of ['ordinary', 'stackchan']) {
    const tools = buildDeviceSensoryTools(bridge, { sessionId: 'demo', member, phaseProfile, executionMode: 'autopilot' });
    const command = tools.find(t => t.name === 'device_command');
    const list = tools.find(t => t.name === 'list_devices');
    check(list && command?.execute, `Agent shared device tools missing for ${phaseProfile}`);
    const listed = (await list.execute()).devices;
    const schema = command.parameters.properties;
    const specialized = specializedActions(tools, buildGlobalConnectorTools);
    for (const { kind, action, key } of pairs) {
      const generic = listed.find(d => d.kind === kind)?.capabilities.includes(action)
        && schema.kind.enum.includes(kind) && schema.action.enum.includes(action);
      if (generic) {
        check(hub.genericCapabilities(kind, [action]).includes(action), `Hub Agent allowlist missing for ${key}`);
      }
      const dedicated = (kind === 'stackchan' || (kind === 'camera' && action === 'capture_photo'))
        && specialized.has(action);
      const exception = AGENT_EXEMPTIONS[key];
      if (exception) {
        check(!generic && !dedicated, `Remove obsolete Agent exemption for ${key}`);
      } else if (phaseProfile !== 'stackchan' || !action.startsWith('phone_')) {
        // Phone tools require explicit owner opt-in and exclude voice sessions.
        check(generic || dedicated, `Agent exposure missing for ${key} (${phaseProfile})`);
      }
    }
  }
}

function verifyAdapters(read) {
  for (const [file, name, batch, queue] of [
    ['rover-device/src/index.mjs', 'rover', 'batch', 'pendingResults'],
    ['camera-device/src/index.mjs', 'camera', 'commandResults', 'pendingCommandResults'],
    ['stackchan-gateway/src/hubDeviceSync.mjs', 'stackchan', 'resultsToSend', 'pendingCommandResults'],
  ]) {
    const source = read(`adapters/${file}`);
    const field = batch === 'commandResults' ? batch : `commandResults: ${batch}`;
    check(source.includes(`const ${batch} = ${queue}.slice(`) && source.includes(`${queue}.push(`)
      && source.includes(`? { ${field} }`) && source.includes('supportedCommands:'),
      `${file}: missing heartbeat commandResults or supportedCommands`);
    if (name === 'rover') {
      check(source.includes('ok: false, errorCode:') && source.includes('return { commandId, action, ...result, completedAt:'),
        `${file}: missing structured error receipt`);
    } else {
      const receipt = source.match(/pendingCommandResults\.push\(\{([\s\S]*?)\}\);/)?.[1];
      check(/^\s*commandId,\s*action,\s*ok:/.test(receipt) && receipt.includes('error: String(result.error)')
        && receipt.includes('errorCode: entry.errorCode'),
        `${file}: missing structured error receipt`);
    }
    check(source.includes(`event: '${name}.command.received'`) && source.includes(`event: '${name}.command.completed'`)
      && /logger\.info\?\.\((?:JSON\.stringify\()?\{ event: '[a-z]+\.command\.received',/.test(source)
      && /logger\.info\?\.\((?:JSON\.stringify\()?entry\)/.test(source)
      && /logger\.warn\?\.\((?:JSON\.stringify\()?entry\)/.test(source)
      && /event: '[a-z]+\.command\.completed',[^}]*ok:[^}]*errorCode/.test(source),
      `${file}: missing structured command receipt, success or failure log`);
  }
}

export async function verifyDeviceCapabilityGuardrails(repoRoot) {
  const read = file => fs.readFileSync(path.join(repoRoot, file), 'utf8').replace(/^\s*\/\/.*$/gm, '');
  const load = file => import(pathToFileURL(path.join(repoRoot, file)).href);
  const require = createRequire(path.resolve(repoRoot, 'api/src/lib/deviceCapabilities.js'));
  const hub = require('./deviceCapabilities.js');
  const pairs = Object.entries(hub.DEVICE_KIND_CAPABILITIES).flatMap(([kind, actions]) => {
    check(actions.length && new Set(actions).size === actions.length, `Missing or duplicate capabilities for ${kind}`);
    return actions.map(action => ({ kind, action, key: `${kind}.${action}` }));
  });
  const exemptions = Object.entries(AGENT_EXEMPTIONS);
  for (const [key, { reason, category }] of exemptions) {
    check(pairs.some(pair => pair.key === key) && ['management', 'privacy', 'planned'].includes(category)
      && typeof reason === 'string' && reason.trim(), `Invalid or unexplained Agent exemption for ${key}`);
  }
  verifyHub(read, require, hub, pairs);
  await verifyAgent(load, hub, pairs);
  verifyAdapters(read);
  const web = read('web/rover-workspace.js');
  const receipt = read('web/rover-command.js');
  const index = read('web/index.html');
  check(/await fetchImpl\(`\/api\/devices\/\$\{encodeURIComponent\(deviceId\)\}\/commands\/\$\{encodeURIComponent\(commandId\)\}`/.test(receipt)
    && receipt.includes("body.status === 'completed'") && receipt.includes('result?.commandId !== commandId')
    && receipt.includes('body.deviceId !== deviceId') && receipt.includes('(result.action || body.action) !== action')
    && receipt.includes('await waitForReceipt(deviceId, item.commandId, action,')
    && receipt.includes('item.failed = result.ok !== true') && receipt.includes('item.text = describeResult(')
    && web.includes('window.RoverCommandUi.createController(') && web.includes('commands.sendAction(')
    && index.includes('src="/rover-command.js"') && index.indexOf('src="/rover-command.js"') < index.indexOf('src="/rover-workspace.js"'),
    'web/rover-workspace.js: missing command receipt lookup or rendering');
  const doc = 'docs/device-capability-contract.md';
  check(read(doc).trim() && read('AGENTS.md').includes(`](${doc})`), `AGENTS.md must reference ${doc}`);
  return { pairs: pairs.length, exemptions: exemptions.length };
}

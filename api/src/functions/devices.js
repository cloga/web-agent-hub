'use strict';

const { app } = require('@azure/functions');
const { authenticateHostRequestAsync, authenticateMemberRequest, canMemberAccessAgentNode, findMemberById, loadMembers } = require('../lib/auth');
const { commandRequester } = require('../lib/deviceCommandResults');
const { ROLES, sanitizeId, resolveServerProtocolCap, negotiateProtocol } = require('../lib/protocol');
const { handlePingDevice: handlePingDeviceCore } = require('../lib/reachabilityPing');
const { getStore } = require('../lib/store');
const { sendToUser } = require('../lib/webPubSub');
const {
  CAPTURE_UPLOAD_GRANT_TTL_MS, sanitizeDeviceId, sanitizeSafeId, sanitizeCommandPayload, recordDeviceHeartbeat, getDevice,
  getDeviceCommandResult, listDevices, projectLogicalDevices, dispatchDeviceCommand, deleteDevice,
} = require('../lib/deviceRegistry');
const { isStackChanKind, isStackChanRelayDevice, selectRelayCommandTargets } = require('../lib/deviceRelayProjection');
const { validateAndBuildDeviceGrant } = require('../lib/deviceGatewayAuth');
const { OWNER_VOICEPRINT_ACTIONS } = require('../lib/deviceVoiceprintOwner');
const {
  safeTokenEqual, normalizeMac, parseAllowedMacSet, extractRequestEgressIp, sanitizeDeviceLanIpv4,
  normalizeBoardId, normalizeOtaChannel, selectEdgeRelayTarget, resolveRelayRoutingForDevice, buildHubOtaResponse,
} = require('../lib/deviceOtaRouter');
const {
  normalizeDeviceKind, GENERIC_DEVICE_ACTIONS, genericCapabilities, agentPayload, ROVER_WRITE_ACTIONS, ROVER_ACTIVE_TURN_REQUIRED,
} = require('../lib/deviceCapabilities');
const { roverGuard } = require('../lib/deviceVoiceRoverGuard');
const { normalizeScreenImageUrl, sessionHasImage } = require('../lib/deviceScreenImage');
const { PHONE_COMMANDS } = require('../lib/devicePhoneSanitizer');
const { phoneAccessError } = require('../lib/devicePhoneAccess');
const { CHIEF_READONLY, deniesChiefMutation } = require('../lib/chiefTurnAccess');
const { NETEASE_AUTH_MUTATION_ACTIONS, BILIBILI_AUTH_MUTATION_ACTIONS, isKidBlockedSmartHomeControl } = require('../lib/deviceConnectorSanitizer');
const { recordCapabilityUsageBatch } = require('../lib/capabilityUsage');
const { getHubRuntimeMetricsRing } = require('../lib/runtimeMetricsRing');

const MAX_HEARTBEAT_USAGE_DELTA_ENTRIES = 24;

const NO_STORE_HEADERS = Object.freeze({ 'Cache-Control': 'no-store' });
const HOST_SENSORY_DEVICE_ACTIONS = new Set([
  ...PHONE_COMMANDS,
  ...GENERIC_DEVICE_ACTIONS,
  'capture_photo', 'speak', 'bind_werewolf', 'unbind_werewolf',
  'smart_home_status', 'smart_home_list', 'smart_home_control', 'music_control', 'netease_status', 'bilibili_status',
  'weather_get', 'device_show_image', 'screen_push',
  'music_assistant_status', 'music_assistant_players', 'music_assistant_play', 'music_assistant_control',
  'tv_play_video',
  'tv_capture_screen', 'tv_remote_control',
]);

function readQuerySessionId(request) {
  if (request?.query && typeof request.query.get === 'function') return sanitizeId(request.query.get('sessionId') || '');
  if (request?.query && typeof request.query === 'object') return sanitizeId(request.query.sessionId || '');
  if (typeof request?.url === 'string') {
    try { return sanitizeId(new URL(request.url, 'http://localhost').searchParams.get('sessionId') || ''); } catch { return ''; }
  }
  return '';
}

async function resolveCallerMemberForDevices(request, store, sessionIdHint = '') {
  const directMember = authenticateMemberRequest(request, process.env);
  if (directMember) return { member: directMember, viaHost: false };
  const hostAuth = await authenticateHostRequestAsync(request, store, process.env);
  if (!hostAuth) return null;
  const sid = sanitizeId(sessionIdHint || readQuerySessionId(request));
  if (!sid) return null;
  const session = typeof store.getSession === 'function' ? await store.getSession(sid) : null;
  if (!session || session.archivedAt || session.hostId !== hostAuth.hostId || !session.memberId) return null;
  const member = findMemberById(session.memberId, process.env);
  return member ? { member, viaHost: true, hostId: hostAuth.hostId, sessionId: sid, session } : null;
}

async function pushRoverReceipts(traces) {
  // Traces keep pseudonyms, not raw routing IDs. Never trust a device-supplied recipient.
  const members = new Map(loadMembers().map(({ memberId }) => [commandRequester(memberId), memberId]));
  const signal = AbortSignal.timeout(3000);
  await Promise.all(traces.map(async ({ requestedBy, deviceId, commandId, action, ok, errorCode, error, data, completedAt }) => {
    const memberId = members.get(requestedBy);
    if (!memberId) return;
    const result = await sendToUser({
      userId: `member:${memberId}`, signal,
      message: { type: 'device.command.result', deviceId, commandId, action, ok, errorCode, error, data, completedAt },
    });
    if (!result.sent && result.status) console.warn('[devices] receipt push HTTP failure; polling remains active', result.status);
  }));
}

async function handlePostDeviceHeartbeat(request) {
  const store = getStore();
  const hostAuth = await authenticateHostRequestAsync(request, store, process.env);
  if (!hostAuth) {
    return { status: 401, headers: NO_STORE_HEADERS, jsonBody: { error: 'Unauthorized' } };
  }
  let body;
  try {
    body = await request.json();
  } catch {
    return { status: 400, headers: NO_STORE_HEADERS, jsonBody: { error: 'Invalid JSON body.' } };
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { status: 400, headers: NO_STORE_HEADERS, jsonBody: { error: 'Body must be a JSON object.' } };
  }

  const egressIp = extractRequestEgressIp(request);
  const result = await recordDeviceHeartbeat(store, { hostId: hostAuth.hostId, body, egressIp });
  if (!result.ok) {
    return { status: result.status || 400, headers: NO_STORE_HEADERS, jsonBody: { error: result.error } };
  }
  if (result.completedCommands.length && process.env.WEB_PUBSUB_CONNECTION_STRING) {
    void pushRoverReceipts(result.completedCommands).catch(() => console.warn('[devices] receipt push unavailable; polling remains active'));
  }
  const deviceUpgradeHealth = result.device?.updateStatus?.upgradeHealth;
  if (deviceUpgradeHealth) {
    getHubRuntimeMetricsRing().recordHeartbeat({
      hostId: `device:${result.device.deviceId || hostAuth.hostId}`,
      adapterType: result.device?.kind === 'camera' ? 'camera' : 'stackchan-gateway',
      upgradeHealth: deviceUpgradeHealth,
    });
  }
  if (Array.isArray(body.capabilityUsageDelta) && body.capabilityUsageDelta.length > 0) {
    const gatewayConsumer = `gateway:${hostAuth.hostId}`;
    const capped = body.capabilityUsageDelta.slice(0, MAX_HEARTBEAT_USAGE_DELTA_ENTRIES).map((entry) => (
      entry && typeof entry === 'object' && !Array.isArray(entry)
        ? { ...entry, consumer: gatewayConsumer, estimatedCostCny: undefined }
        : null
    ));
    await recordCapabilityUsageBatch(store, capped, {
      defaultConsumer: gatewayConsumer,
      trustEstimatedCost: false,
    }).catch(() => {});
  }
  const relayRouting = resolveRelayRoutingForDevice({
    devices: result.allDevices || [result.device],
    device: result.device,
    cloudWsUrl: process.env.HUB_STACKCHAN_CLOUD_WS_URL || '',
  });
  const negotiatedProtocol = negotiateProtocol(body.protocol, resolveServerProtocolCap(process.env));
  return {
    status: 200,
    headers: NO_STORE_HEADERS,
    jsonBody: {
      ok: true,
      protocol: negotiatedProtocol,
      negotiatedProtocol,
      device: result.device,
      commands: result.commands,
      ...(result.restoreConfig ? { restoreConfig: result.restoreConfig } : {}),
      ...(relayRouting ? { relayRouting } : {}),
    },
  };
}

function withConnectorCapabilities(projection, byId, siblingRelays) {
  const { supportedCommands: _unrouted, ...view } = projection;
  const deviceId = view.deviceId || view.relayId;
  const device = byId.get(deviceId);
  // All connector RPCs share this route when no explicit payload.relayId is provided.
  const [targetId] = selectRelayCommandTargets({
    existing: { ...device, desiredConfig: { relayMode: device.relayMode, preferredRelayHostId: device.preferredRelayHostId } },
    siblingRelays: isStackChanKind(device.kind) ? siblingRelays.filter((relay) => relay.deviceId !== deviceId) : [],
    action: 'smart_home_list',
    isOnline: (record) => record.online,
    sanitizeDeviceId,
    sanitizeSafeId,
  });
  const target = byId.get(targetId);
  const mount = device._camera?.mountedCameraId;
  return {
    ...view,
    ...(device._camera?.privacyMode && { privacyMode: true }),
    ...(mount && byId.get(mount)?.kind === 'camera' && { mountedCameraId: mount }),
    capabilities: genericCapabilities(device.kind, target.supportedCommands),
    ...(target.version ? { connectorGatewayVersion: target.version } : {}),
    ...(target.supportedCommands ? { supportedCommands: target.supportedCommands } : {}),
  };
}

async function handleGetDevices(request) {
  const store = getStore();
  const caller = await resolveCallerMemberForDevices(request, store);
  if (!caller) {
    return { status: 401, headers: NO_STORE_HEADERS, jsonBody: { error: 'Unauthorized' } };
  }
  const { member } = caller;
  const [allDevices, agentNodes] = await Promise.all([
    listDevices(store),
    typeof store.listAgentNodes === 'function' ? store.listAgentNodes().catch(() => []) : [],
  ]);
  const nodeMap = new Map((Array.isArray(agentNodes) ? agentNodes : []).map((n) => [n.agentId, n]));
  const accessibleRaw = allDevices.filter((d) => canMemberAccessAgentNode(member, d.hostId, nodeMap.get(d.hostId) || null));
  const { devices, relays } = projectLogicalDevices(accessibleRaw);
  const byId = new Map(accessibleRaw.map((d) => [d.deviceId, d]));
  const siblingRelays = accessibleRaw.filter(isStackChanRelayDevice);
  const withCapabilities = (projection) => withConnectorCapabilities(projection, byId, siblingRelays);
  return {
    status: 200,
    headers: NO_STORE_HEADERS,
    jsonBody: { ok: true, devices: devices.map(withCapabilities), relays: relays.map(withCapabilities),
      canManageVoiceprintOwner: member.role === ROLES.OWNER && !caller.viaHost },
  };
}

async function handlePostDeviceCommand(request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return { status: 400, headers: NO_STORE_HEADERS, jsonBody: { error: 'Invalid JSON body.' } };
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { status: 400, headers: NO_STORE_HEADERS, jsonBody: { error: 'Body must be a JSON object.' } };
  }

  const store = getStore();
  const caller = await resolveCallerMemberForDevices(request, store, body.sessionId || body.payload?.sessionId || '');
  if (!caller) {
    return { status: 401, headers: NO_STORE_HEADERS, jsonBody: { error: 'Unauthorized' } };
  }
  const { member, viaHost } = caller;
  const roverAction = ROVER_WRITE_ACTIONS.includes(body.action);
  if (viaHost && !roverAction && !['get_diagnostics', 'stop', 'dock'].includes(body.action)
    && await deniesChiefMutation(store, caller.session, null, body.action)) {
    return { status: 403, headers: NO_STORE_HEADERS, jsonBody: CHIEF_READONLY };
  }
  if (body.action === 'manage_voiceprints' && typeof body.payload?.action === 'string'
    && OWNER_VOICEPRINT_ACTIONS.includes(body.payload.action.trim().toLowerCase()) && (viaHost || member.role !== ROLES.OWNER)) {
    return { status: 403, headers: NO_STORE_HEADERS, jsonBody: { error: 'Only a signed-in owner can manage voiceprint ownership.' } };
  }
  const phone = PHONE_COMMANDS.includes(body.action);
  if (phone) {
    const denied = await phoneAccessError(store, caller, body.action);
    if (denied) return { status: 403, headers: NO_STORE_HEADERS, jsonBody: denied };
    if (viaHost && body.sessionId !== caller.sessionId) {
      return { status: 403, headers: NO_STORE_HEADERS, jsonBody: { error: 'Phone commands require the calling session.' } };
    }
    if (body.payload === null || Object.keys(body).some(key => !['action', 'payload', 'sessionId'].includes(key))
      || (body.sessionId !== undefined && body.sessionId !== sanitizeId(body.sessionId))) {
      return { status: 400, headers: NO_STORE_HEADERS, jsonBody: { error: 'Invalid phone command.' } };
    }
  }
  if (viaHost && !HOST_SENSORY_DEVICE_ACTIONS.has(body.action)) {
    return { status: 403, headers: NO_STORE_HEADERS, jsonBody: { error: 'Host adapters may only invoke sensory device actions.' } };
  }
  let effectivePayload = body.payload;
  if (viaHost && body.action === 'capture_photo') {
    const rawPayload = body.payload && typeof body.payload === 'object' && !Array.isArray(body.payload) ? body.payload : {};
    if (rawPayload.sessionId && sanitizeId(rawPayload.sessionId) !== caller.sessionId) {
      return { status: 403, headers: NO_STORE_HEADERS, jsonBody: { error: 'Host capture_photo cannot target another session.' } };
    }
    const { prompt: _blockedPrompt, ...rest } = rawPayload;
    effectivePayload = { ...rest, sessionId: caller.sessionId, uploadToHub: true };
  }
  const privateCapture = body.action === 'tv_capture_screen' || body.action === 'phone_screenshot';
  if (privateCapture) {
    const raw = body.payload === undefined ? {} : body.payload;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { status: 400, headers: NO_STORE_HEADERS, jsonBody: { error: 'Invalid screen capture payload.' } };
    }
    const sid = viaHost ? caller.sessionId : sanitizeSafeId(body.sessionId || raw.sessionId);
    if (raw.sessionId !== undefined && (phone ? raw.sessionId : sanitizeSafeId(raw.sessionId)) !== sid) {
      return { status: 403, headers: NO_STORE_HEADERS, jsonBody: { error: 'Screen capture cannot target another session.' } };
    }
    effectivePayload = { ...raw, sessionId: sid };
  }
  const deviceId = request.params?.deviceId || '';
  if (!sanitizeDeviceId(deviceId)) {
    return { status: 400, headers: NO_STORE_HEADERS, jsonBody: { error: 'Invalid deviceId.' } };
  }
  const device = await getDevice(store, deviceId);
  if (!device) {
    return { status: 404, headers: NO_STORE_HEADERS, jsonBody: { error: 'Device not found.' } };
  }
  const agentNode = typeof store.getAgentNode === 'function'
    ? await store.getAgentNode(device.hostId).catch(() => null)
    : null;
  const kind = normalizeDeviceKind(device.kind);
  if (!canMemberAccessAgentNode(member, device.hostId, agentNode)) {
    return { status: 403, headers: NO_STORE_HEADERS, jsonBody: {
      error: 'Forbidden', ...(kind === 'mobile_robot' && { doNotRetry: true }),
    } };
  }
  let rover;
  if (viaHost && roverAction) {
    if (kind === 'mobile_robot') {
      if (body.sessionId === caller.sessionId) rover = await roverGuard(store, caller, body.sourceTurnId, body.action);
      if (!rover) return { status: 403, headers: NO_STORE_HEADERS, jsonBody: ROVER_ACTIVE_TURN_REQUIRED };
    } else if (await deniesChiefMutation(store, caller.session, null, body.action)) {
      return { status: 403, headers: NO_STORE_HEADERS, jsonBody: CHIEF_READONLY };
    }
  }
  const ownerOnly = (kind === 'mobile_robot' && body.action === 'patrol')
    || (kind === 'camera' && ['privacy_mode', 'stream_control'].includes(body.action));
  if (ownerOnly && (member.role !== ROLES.OWNER || (viaHost && body.sessionId !== caller.sessionId))) {
    return { status: 403, headers: NO_STORE_HEADERS, jsonBody: { error: 'Device command requires the calling owner session.' } };
  }
  if (viaHost && GENERIC_DEVICE_ACTIONS.includes(body.action)) {
    effectivePayload = agentPayload(kind, body.action, effectivePayload, rover?.conservative);
    const envelopeKeys = ['sessionId', 'action', 'payload', 'sourceMessageId', 'sourceTurnId'];
    if (!effectivePayload || Object.keys(body).some(key => !envelopeKeys.includes(key))) {
      return { status: 400, headers: NO_STORE_HEADERS, jsonBody: { error: 'Invalid device command payload.' } };
    }
  }
  if (body.action === 'trigger_update' && member.role !== ROLES.OWNER) {
    return { status: 403, headers: NO_STORE_HEADERS, jsonBody: { error: 'Only an owner may trigger device updates.' } };
  }
  if (member.role === ROLES.KID && NETEASE_AUTH_MUTATION_ACTIONS.has(body.action)) {
    return { status: 403, headers: NO_STORE_HEADERS, jsonBody: { error: 'Forbidden: kid role cannot manage Netease account login.' } };
  }
  if (member.role === ROLES.KID && BILIBILI_AUTH_MUTATION_ACTIONS.has(body.action)) {
    return { status: 403, headers: NO_STORE_HEADERS, jsonBody: { error: 'Forbidden: kid role cannot manage Bilibili account login.' } };
  }
  if (body.action === 'bilibili_cookie_set' && member.role !== ROLES.OWNER) {
    return { status: 403, headers: NO_STORE_HEADERS, jsonBody: { error: 'Forbidden: only an owner may import Bilibili cookies.' } };
  }
  if (member.role === ROLES.KID && body.action === 'smart_home_control' && isKidBlockedSmartHomeControl(effectivePayload)) {
    return { status: 403, headers: NO_STORE_HEADERS, jsonBody: { error: 'Forbidden: kid role cannot control restricted smart-home domains.' } };
  }

  if (body.action === 'screen_push' && effectivePayload?.kind === 'image') {
    const url = normalizeScreenImageUrl(effectivePayload.url, process.env.HUB_PUBLIC_URL || request.url);
    effectivePayload = { ...effectivePayload, url };
  }
  if (['device_show_image', 'screen_push'].includes(body.action) && (effectivePayload?.sessionId !== undefined
    || (typeof effectivePayload?.url === 'string' && effectivePayload.url.startsWith('/api/attachments/')))) {
    const sid = viaHost ? caller.sessionId : sanitizeSafeId(body.sessionId);
    if (effectivePayload.sessionId !== undefined && effectivePayload.sessionId !== sid) {
      return { status: 403, headers: NO_STORE_HEADERS, jsonBody: { error: 'Screen attachment session mismatch.' } };
    }
    effectivePayload = { ...effectivePayload, sessionId: sid };
    const checked = sanitizeCommandPayload(body.action, effectivePayload);
    if (!checked.ok) return { status: 400, headers: NO_STORE_HEADERS, jsonBody: { error: checked.error, ...(checked.code && { code: checked.code }) } };
    if (!await sessionHasImage(store, sid, checked.payload.url, member.memberId)) {
      return { status: 403, headers: NO_STORE_HEADERS, jsonBody: { error: 'Image not attached to this session.' } };
    }
  }
  let authorizedGrant;
  if (body.action === 'bind_session' || body.action === 'bind_compute') {
    const checkedPayload = sanitizeCommandPayload(body.action, body.payload);
    if (!checkedPayload.ok) {
      return { status: 400, headers: NO_STORE_HEADERS, jsonBody: { error: checkedPayload.error } };
    }
    const grantResult = await validateAndBuildDeviceGrant(store, member, body.action, checkedPayload.payload);
    if (!grantResult.ok) {
      return { status: grantResult.status, headers: NO_STORE_HEADERS, jsonBody: { error: grantResult.error } };
    }
    authorizedGrant = grantResult.grant;
  }

  let authorizedGame;
  if (body.action === 'bind_werewolf') {
    const checkedPayload = sanitizeCommandPayload(body.action, effectivePayload);
    if (!checkedPayload.ok) {
      return { status: 400, headers: NO_STORE_HEADERS, jsonBody: { error: checkedPayload.error } };
    }
    const game = typeof store.getGame === 'function' ? await store.getGame(checkedPayload.payload.gameId).catch(() => null) : null;
    if (game) {
      if (member.role !== ROLES.OWNER && game.memberId !== member.memberId) {
        return { status: 403, headers: NO_STORE_HEADERS, jsonBody: { error: 'Forbidden' } };
      }
      if (game.gameType && game.gameType !== 'werewolf') {
        return { status: 400, headers: NO_STORE_HEADERS, jsonBody: { error: 'Target game is not a Werewolf game.' } };
      }
      authorizedGame = { memberId: member.memberId, gameId: game.gameId, updatedAt: new Date().toISOString() };
    } else if (viaHost) {
      return { status: 404, headers: NO_STORE_HEADERS, jsonBody: { error: 'Game not found.' } };
    }
  } else if (body.action === 'unbind_werewolf') {
    authorizedGame = null;
  }

  let captureUploadGrant;
  if (body.action === 'capture_photo' || privateCapture) {
    const captureSid = sanitizeId(effectivePayload?.sessionId || '');
    if (captureSid) {
      const targetSess = typeof store.getSession === 'function' ? await store.getSession(captureSid).catch(() => null) : null;
      if (targetSess && !targetSess.archivedAt && (targetSess.memberId === member.memberId || (!privateCapture && member.role === ROLES.OWNER))) {
        captureUploadGrant = {
          memberId: targetSess.memberId || member.memberId,
          ...(targetSess.memberId !== member.memberId && { requestedBy: member.memberId }),
          sessionId: captureSid,
          expiresAt: new Date(Date.now() + CAPTURE_UPLOAD_GRANT_TTL_MS).toISOString(),
        };
      }
    }
    if (privateCapture && !captureUploadGrant) {
      return { status: 403, headers: NO_STORE_HEADERS, jsonBody: { error: 'Screen capture requires an authorized active session.' } };
    }
  }

  const [allDevices, agentNodes] = await Promise.all([
    listDevices(store),
    typeof store.listAgentNodes === 'function' ? store.listAgentNodes().catch(() => []) : [],
  ]);
  const nodeMap = new Map((Array.isArray(agentNodes) ? agentNodes : []).map((n) => [n.agentId, n]));
  const accessibleRelayIds = new Set(
    allDevices
      .filter((d) => canMemberAccessAgentNode(member, d.hostId, nodeMap.get(d.hostId) || null))
      .map((d) => d.deviceId),
  );

  const requestedBy = member.memberId || member.displayName || member.role || '';
  const result = await dispatchDeviceCommand(store, {
    deviceId,
    expectedKind: device.kind, viaHost,
    permitsRover: rover?.permits,
    action: body.action,
    payload: effectivePayload,
    requestedBy,
    accessibleRelayIds,
    ...(authorizedGrant !== undefined ? { authorizedGrant } : {}),
    ...(authorizedGame !== undefined ? { authorizedGame } : {}),
    ...(captureUploadGrant !== undefined ? { captureUploadGrant } : {}),
  });
  if (!result.ok) {
    if (result.code === ROVER_ACTIVE_TURN_REQUIRED.code) return { status: 403, headers: NO_STORE_HEADERS, jsonBody: ROVER_ACTIVE_TURN_REQUIRED };
    const code = body.action === 'screen_push' && result.code;
    return { status: result.status || 400, headers: NO_STORE_HEADERS, jsonBody: { error: result.error, ...(code && { code }) } };
  }
  for (const { deviceId, hostId } of result.wakeTargets) {
    if (!hostId) continue;
    void sendToUser({
      userId: `host:${hostId}`,
      signal: AbortSignal.timeout(3000),
      message: { type: 'device.command.pending', deviceId, commandId: result.command.commandId, action: result.command.action },
    }).then(({ sent, status }) => {
      if (!sent && status) console.warn('[devices] wakeup HTTP failure; polling remains active', status);
    }).catch(() => console.warn('[devices] wakeup unavailable; polling remains active'));
  }
  return {
    status: 202,
    headers: NO_STORE_HEADERS,
    jsonBody: {
      ok: true,
      command: phone ? { commandId: result.command.commandId, action: body.action } : result.command,
      deviceOnline: result.deviceOnline,
      ...(Array.isArray(result.targetDeviceIds) ? { targetDeviceIds: result.targetDeviceIds } : {}),
    },
  };
}

async function handleGetDeviceCommandResult(request) {
  const store = getStore();
  const caller = await resolveCallerMemberForDevices(request, store);
  if (!caller) return { status: 401, headers: NO_STORE_HEADERS, jsonBody: { error: 'Unauthorized' } };
  const { member } = caller;
  const deviceId = request.params?.deviceId || '';
  const commandId = request.params?.commandId || '';
  if (!sanitizeDeviceId(deviceId)) return { status: 400, headers: NO_STORE_HEADERS, jsonBody: { error: 'Invalid deviceId.' } };
  const device = await getDevice(store, deviceId);
  if (!device) return { status: 404, headers: NO_STORE_HEADERS, jsonBody: { error: 'Device not found.' } };

  const [allDevices, agentNodes] = await Promise.all([
    listDevices(store),
    typeof store.listAgentNodes === 'function' ? store.listAgentNodes().catch(() => []) : [],
  ]);
  const nodeMap = new Map((Array.isArray(agentNodes) ? agentNodes : []).map((n) => [n.agentId, n]));
  if (!canMemberAccessAgentNode(member, device.hostId, nodeMap.get(device.hostId) || null)) {
    return { status: 403, headers: NO_STORE_HEADERS, jsonBody: { error: 'Forbidden' } };
  }
  const accessibleRelayIds = new Set(
    allDevices
      .filter((d) => canMemberAccessAgentNode(member, d.hostId, nodeMap.get(d.hostId) || null))
      .map((d) => d.deviceId),
  );
  const res = await getDeviceCommandResult(store, { deviceId, commandId, accessibleRelayIds });
  if (!res.ok) return { status: res.status || 400, headers: NO_STORE_HEADERS, jsonBody: { error: res.error } };
  const action = res.result?.action || res.action;
  if (PHONE_COMMANDS.includes(action)) {
    const denied = await phoneAccessError(store, caller, action);
    if (denied) return { status: 403, headers: NO_STORE_HEADERS, jsonBody: denied };
  }
  if (res.result && (action === 'tv_capture_screen' || action === 'phone_screenshot')) {
    const sid = readQuerySessionId(request);
    const session = sid && sid === res.result.sessionId ? await store.getSession(sid) : null;
    if (!session || session.archivedAt || session.memberId !== member.memberId || (caller.viaHost && caller.sessionId !== sid)
      || (action === 'phone_screenshot' && res.result.ok
        && !await sessionHasImage(store, sid, res.result.attachments?.[0]?.url, member.memberId))) {
      return { status: 403, headers: NO_STORE_HEADERS, jsonBody: { error: 'Screen capture belongs to another session.' } };
    }
  }
  return { status: 200, headers: NO_STORE_HEADERS, jsonBody: res };
}

async function handleDeleteDevice(request) {
  const member = authenticateMemberRequest(request);
  if (!member) return { status: 401, headers: NO_STORE_HEADERS, jsonBody: { error: 'Unauthorized' } };
  if (member.role !== ROLES.OWNER) return { status: 403, headers: NO_STORE_HEADERS, jsonBody: { error: 'Owner role required.' } };

  const deviceId = request.params?.deviceId || '';
  if (!sanitizeDeviceId(deviceId)) {
    return { status: 400, headers: NO_STORE_HEADERS, jsonBody: { error: 'Invalid deviceId.' } };
  }
  const store = getStore();
  const result = await deleteDevice(store, deviceId);
  if (!result.ok) {
    return { status: result.status || 400, headers: NO_STORE_HEADERS, jsonBody: { error: result.error } };
  }
  return {
    status: 200,
    headers: NO_STORE_HEADERS,
    jsonBody: { ok: true, deleted: true, deviceId: result.deviceId },
  };
}

function readHeader(request, name) {
  if (!request?.headers) return '';
  if (typeof request.headers.get === 'function') return String(request.headers.get(name) || '').trim();
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(request.headers)) {
    if (k.toLowerCase() === lower) return String(v || '').trim();
  }
  return '';
}

function readQueryParam(request, key) {
  if (request?.query && typeof request.query.get === 'function') return String(request.query.get(key) || '').trim();
  if (request?.query && typeof request.query === 'object' && request.query[key] !== undefined) return String(request.query[key] || '').trim();
  if (typeof request?.url === 'string') {
    try { return String(new URL(request.url, 'http://localhost').searchParams.get(key) || '').trim(); } catch { return ''; }
  }
  return '';
}

async function handleDeviceOtaBootstrap(request, { store = null, env = process.env, now = Date.now() } = {}) {
  const expectedToken = String(env?.HUB_STACKCHAN_OTA_TOKEN || '').trim();
  if (!expectedToken) {
    return { status: 503, headers: NO_STORE_HEADERS, jsonBody: { error: 'Hub StackChan OTA bootstrap is not configured.' } };
  }
  const queryToken = readQueryParam(request, 'token');
  const headerToken = readHeader(request, 'x-hub-ota-token');
  const authHeader = readHeader(request, 'authorization');
  const bearer = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
  const authorized = [queryToken, headerToken, bearer].some((candidate) => candidate && safeTokenEqual(candidate, expectedToken));
  if (!authorized) {
    return { status: 401, headers: NO_STORE_HEADERS, jsonBody: { error: 'Unauthorized' } };
  }

  const rawAllowedMacs = String(env?.HUB_STACKCHAN_ALLOWED_MACS || '').trim();
  if (rawAllowedMacs) {
    const allowedMacs = parseAllowedMacSet(rawAllowedMacs);
    const reqMac = normalizeMac(readHeader(request, 'device-id') || readQueryParam(request, 'mac'));
    if (allowedMacs.size === 0 || !reqMac || !allowedMacs.has(reqMac)) {
      return { status: 403, headers: NO_STORE_HEADERS, jsonBody: { error: 'Device MAC is not allowed.' } };
    }
  }

  let otaBody = null;
  let bodyLanIp = '';
  if (typeof request?.json === 'function') {
    try {
      const parsed = await request.json();
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        otaBody = parsed;
        bodyLanIp = sanitizeDeviceLanIpv4(
          otaBody.board?.ip
          || otaBody.network?.ip
          || otaBody.wifi?.ip
          || otaBody.lan_ip
          || otaBody.lanIp
          || otaBody.ip
          || '',
        );
      }
    } catch { /* GET or non-JSON OTA request */ }
  }
  const clientEgressIp = extractRequestEgressIp(request);
  const deviceLanIp = sanitizeDeviceLanIpv4(
    readQueryParam(request, 'lanIp')
    || readHeader(request, 'x-device-lan-ip')
    || bodyLanIp,
  );
  const deviceClass = normalizeDeviceKind(
    readQueryParam(request, 'device_class')
    || readQueryParam(request, 'deviceClass')
    || otaBody?.device_class
    || otaBody?.deviceClass
    || 'stackchan',
  );
  const rawBodyBoard = typeof otaBody?.board === 'string'
    ? otaBody.board
    : (otaBody?.board?.type || otaBody?.board?.name || otaBody?.board_type || '');
  const board = normalizeBoardId(readQueryParam(request, 'board') || rawBodyBoard);
  const channel = normalizeOtaChannel(readQueryParam(request, 'channel') || otaBody?.channel || 'stable');
  const cloudWsUrl = deviceClass === 'stackchan'
    ? (env?.HUB_STACKCHAN_CLOUD_WS_URL || '')
    : (env?.[`HUB_${deviceClass.toUpperCase()}_CLOUD_WS_URL`] || '');

  const activeStore = store || getStore();
  const devices = await listDevices(activeStore, { now });
  const target = selectEdgeRelayTarget({
    devices,
    deviceKind: deviceClass,
    requestedHostId: readQueryParam(request, 'hostId'),
    requestedDeviceId: readQueryParam(request, 'deviceId'),
    requestedRelayMode: readQueryParam(request, 'relayMode'),
    cloudWsUrl,
    clientEgressIp,
    deviceLanIp,
  });
  if (!target.ok) {
    return { status: 503, headers: NO_STORE_HEADERS, jsonBody: { error: target.error } };
  }
  return {
    status: 200,
    headers: NO_STORE_HEADERS,
    jsonBody: buildHubOtaResponse({ target, env, now, deviceClass, board, channel }),
  };
}

app.http('postDeviceHeartbeat', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'devices/heartbeat',
  handler: handlePostDeviceHeartbeat,
});

app.http('getDevices', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'devices',
  handler: handleGetDevices,
});

app.http('postDeviceCommand', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'devices/{deviceId}/command',
  handler: handlePostDeviceCommand,
});

app.http('getDeviceCommandResult', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'devices/{deviceId}/commands/{commandId}',
  handler: handleGetDeviceCommandResult,
});

app.http('deleteDevice', {
  methods: ['DELETE'],
  authLevel: 'anonymous',
  route: 'devices/{deviceId}',
  handler: handleDeleteDevice,
});

async function handlePingDevice(request) {
  return handlePingDeviceCore(request, { resolveCaller: resolveCallerMemberForDevices });
}

app.http('pingDevice', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'devices/{deviceId}/ping',
  handler: handlePingDevice,
});

app.http('deviceOtaBootstrap', {
  methods: ['GET', 'POST'],
  authLevel: 'anonymous',
  route: 'devices/ota',
  handler: (request) => handleDeviceOtaBootstrap(request),
});

module.exports = {
  handlePostDeviceHeartbeat,
  handleGetDevices,
  handlePingDevice,
  handlePostDeviceCommand,
  handleGetDeviceCommandResult,
  handleDeleteDevice,
  handleDeviceOtaBootstrap,
};

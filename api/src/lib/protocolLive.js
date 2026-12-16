'use strict';
const { randomUUID, randomBytes } = require('node:crypto');
const { authenticateHostRequestAsync, authenticateMemberRequest, sha256Hex } = require('./auth');
const { EVENT_TYPES, buildEnvelope, hostGroup, sanitizeId } = require('./protocol');
const { getStore } = require('./store');
const { isDeployProbeRequest, pendingProtocolOrder, validId } = require('./liveE2eReport');
const transport = require('./webPubSub');

const TTL_MS = 60_000;
const reply = (status, jsonBody) => ({ status, headers: { 'Cache-Control': 'no-store' }, jsonBody });
const error = (status, reason) => reply(status, { error: reason });
const owner = (req, env) => authenticateMemberRequest(req, env)?.role === 'owner';
const validHost = (id) => typeof id === 'string' && !!id && sanitizeId(id) === id;

function publicResult(value, time) {
  const { nonceHash, ...result } = value;
  if (result.status === 'pending' && time >= Date.parse(result.expiresAt)) result.status = 'expired';
  return result;
}

async function startProbe(req, { store, env = process.env, sendToUser = transport.sendToUser, now = Date.now } = {}) {
  const deployProbe = isDeployProbeRequest(req, env);
  if (!deployProbe && !owner(req, env)) return error(403, 'Owner or deploy probe authentication required.');
  const hostId = req.params.hostId;
  const body = await req.json().catch(() => null);
  if (!validHost(hostId) || body?.dryRun !== true || typeof body.targetDeploymentCommit !== 'string'
    || !/^[0-9a-f]{40}$/.test(body.targetDeploymentCommit)) return error(400, 'Expected dryRun:true and a full targetDeploymentCommit.');
  store ||= getStore(env);
  if (deployProbe) {
    const { roomId, workOrderId, targetDeploymentCommit } = body;
    if (!validId(roomId) || !validId(workOrderId)
      || !pendingProtocolOrder(await store.getWorkOrder(roomId, workOrderId), targetDeploymentCommit, hostId)) {
      return error(409, 'Deploy probes must target a pending protocol work order for this host and commit.');
    }
  }
  const host = await store.getHost(hostId);
  if (!['copilot-cli', 'dsh'].includes(host?.adapterType)) return error(404, 'Unknown or unsupported host.');
  const previous = await store.getProtocolProbe(hostId);
  const time = now();
  if (previous && publicResult(previous.value, time).status === 'pending') return error(409, 'Probe in progress.');
  const nonce = randomBytes(32).toString('hex');
  const challenge = { runId: randomUUID(), track: 'protocol_live', dryRun: true, targetDeploymentCommit: body.targetDeploymentCommit,
    expiresAt: new Date(time + TTL_MS).toISOString() };
  const value = { ...challenge, hostId, adapterType: host.adapterType, deploymentCommitIndependentlyObserved: false,
    startedAt: new Date(time).toISOString(), status: 'pending', nonceHash: sha256Hex(nonce),
    ...(deployProbe ? { deployProbe: true } : {}) };
  if (!await store.saveProtocolProbe(hostId, previous?.etag, value)) return error(409, 'Concurrent probe.');
  const envelope = buildEnvelope(EVENT_TYPES.HOST_PROTOCOL_PROBE, { ...challenge, nonce }, { hostId });
  let sent;
  try { sent = await sendToUser({ userId: hostGroup(hostId), message: envelope, signal: AbortSignal.timeout(8000) }); }
  catch { sent = null; }
  if (!sent?.sent) {
    const current = await store.getProtocolProbe(hostId);
    if (current?.value.runId === value.runId && current.value.status === 'pending') {
      await store.saveProtocolProbe(hostId, current.etag, { ...value, status: 'send_failed' });
    }
    return reply(502, { runId: value.runId, error: 'Transport did not confirm dispatch.' });
  }
  return reply(202, publicResult(value, now())); // acceptance is not evidence of delivery
}

async function readProbe(req, { store, env = process.env, now = Date.now } = {}) {
  const deployProbe = isDeployProbeRequest(req, env);
  if (!deployProbe && !owner(req, env)) return error(403, 'Owner or deploy probe authentication required.');
  if (!validHost(req.params.hostId)) return error(400, 'Invalid host.');
  const slot = await (store || getStore(env)).getProtocolProbe(req.params.hostId);
  if (!slot || slot.value.runId !== req.params.runId || (deployProbe && slot.value.deployProbe !== true)) {
    return error(404, 'Probe not found.');
  }
  return reply(200, publicResult(slot.value, now()));
}

async function acceptReceipt(req, { store, env = process.env, now = Date.now } = {}) {
  store ||= getStore(env);
  const { hostId, runId } = req.params;
  const auth = await authenticateHostRequestAsync(req, store, env);
  if (!auth || auth.hostId !== hostId || auth.agentNode?.enabled === false) return error(403, 'Host authentication required.');
  const slot = await store.getProtocolProbe(hostId);
  const value = slot?.value;
  const body = await req.json().catch(() => null);
  const time = now();
  if (!value || value.runId !== runId || value.status !== 'pending' || time >= Date.parse(value.expiresAt)
    || body?.runId !== runId || body.hostId !== hostId || body.track !== value.track || body.dryRun !== true
    || body.targetDeploymentCommit !== value.targetDeploymentCommit || body.adapterType !== value.adapterType
    || typeof body.adapterVersion !== 'string' || !/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(body.adapterVersion) || body.adapterVersion.length > 64
    || typeof body.nonce !== 'string' || body.nonce.length !== 64 || sha256Hex(body.nonce) !== value.nonceHash) return error(409, 'Invalid, expired or consumed receipt.');
  const result = { ...value, status: 'passed', receivedAt: new Date(time).toISOString(),
    latencyMs: Math.max(0, time - Date.parse(value.startedAt)), adapterVersion: body.adapterVersion };
  if (!await store.saveProtocolProbe(hostId, slot.etag, result)) return error(409, 'Probe changed.');
  return reply(200, publicResult(result, time));
}

module.exports = { startProbe, readProbe, acceptReceipt };

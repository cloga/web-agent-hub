'use strict';

const { app } = require('@azure/functions');
const crypto = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { authenticateMemberRequest, authenticateHostRequestAsync, canMemberAccessAgentNode, findMemberById } = require('../lib/auth');
const { getStore } = require('../lib/store');
const { EVENT_TYPES, buildEnvelope, hostGroup, sessionGroup } = require('../lib/protocol');
const { sendToGroup, sendToUser } = require('../lib/webPubSub');
const { opaqueMachineGroupId } = require('../lib/hostCapacity');
const {
  isObject, display, isValidProfileId, isValidOauthClientId, normalizeRepo, sanitizeGithubAuth, sanitizeGithubConfig,
  MAX_GITHUB_BINDINGS, personalGithubBindings,
  PROFILE_STATUSES, OPERATION_STATUSES, OPERATION_TTL_MS, TERMINAL, safeOperationStatus, safeLogin,
  deviceClientId, canDeviceLogin, selectGithubRepresentative, githubMachineProfiles, githubOauthSlotSummary,
} = require('../lib/githubAuth');

const response = (status, jsonBody, headers = {}) => ({ status, headers: { 'Cache-Control': 'no-store', ...headers }, jsonBody });
const validId = (id) => typeof id === 'string' && /^[a-zA-Z0-9._-]{1,64}$/.test(id) && !['.', '..'].includes(id);
const expired = (r) => {
  const deadline = Date.parse(r.expiresAt);
  return !Number.isFinite(deadline) || deadline <= Date.now();
};
const finished = (r) => expired(r) || TERMINAL.has(r.state.status);
const online = (hb) => Boolean(hb && Date.now() - Date.parse(hb.lastSeenAt) <= 90000);

function owner(request) {
  const member = authenticateMemberRequest(request);
  if (!member) return { error: response(401, { error: 'Unauthorized' }) };
  if (member.role !== 'owner') return { error: response(403, { error: 'Forbidden' }) };
  return { member };
}
async function bodyOf(request) {
  try {
    const body = await request.json();
    return isObject(body) && Buffer.byteLength(JSON.stringify(body)) <= 30000 ? body : null;
  } catch { return null; }
}
async function hostForOwner(store, member, hostId) {
  if (!validId(hostId)) return null;
  const [node, hosts] = await Promise.all([store.getAgentNode(hostId), store.listHosts()]);
  const hb = hosts.find((h) => h.hostId === hostId);
  return (node || hb) && !(node && (node.enabled === false || node.disabled === true))
    && canMemberAccessAgentNode(member, hostId, node) ? { node, hb } : null;
}
async function sessionForOwner(store, member, sessionId, hostId) {
  if (!validId(sessionId)) return null;
  const session = await store.getSession(sessionId);
  return session && session.memberId === member.memberId && session.hostId === hostId && session.kind !== 'room' ? session : null;
}
async function persistStatusEnvelope(store, member, payload, lease) {
  const persisted = await store.mutateSession(payload.sessionId, (current) => {
    if (current.hostId !== payload.hostId || current.memberId !== member.memberId || current.kind === 'room') {
      return { abort: true, result: false };
    }
    const previous = Array.isArray(current.githubAuthStatuses) ? current.githubAuthStatuses : [];
    const matches = (entry) => entry.hostId === payload.hostId
      && entry.payload?.profileId === payload.profileId && entry.payload?.repo === payload.repo;
    const lastTimestamp = Date.parse(previous.find(matches)?.ts);
    const now = Math.max(Date.now(), Number.isFinite(lastTimestamp) ? lastTimestamp + 1 : 0);
    const envelope = buildEnvelope(EVENT_TYPES.GITHUB_AUTH_STATUS, payload, {
      hostId: payload.hostId, sessionId: payload.sessionId, ts: new Date(now).toISOString(),
    });
    const statuses = previous.filter((entry) => !matches(entry)).slice(-15);
    return { patch: { githubAuthStatuses: [...statuses, envelope] }, result: envelope };
  }, { githubStatusLease: lease });
  if (!persisted.session || persisted.result === false) return { missing: true };
  return { envelope: persisted.result };
}
async function broadcastStatusEnvelope(store, lease, envelope) {
  const delivery = await store.withGithubStatusLease(lease, async () => {
    try {
      const result = await sendToGroup({ group: sessionGroup(envelope.sessionId), message: envelope });
      return result.sent === true ? 'sent' : 'failed';
    } catch {
      // The persisted snapshot remains available; failed delivery can be retried.
      return 'failed';
    }
  });
  return delivery ?? 'superseded';
}
async function dispatch(record, type, payload, signal) {
  return sendToGroup({
    group: hostGroup(record.hostId),
    signal,
    message: buildEnvelope(type, { ...payload, hostId: record.hostId }, {
      hostId: record.hostId, ...(record.sessionId ? { sessionId: record.sessionId } : {}),
    }),
  });
}
function operationReference(record, machineGroupId) {
  return { operationId: record.operationId, action: record.action, status: record.state?.status || 'pending',
    expiresAt: record.expiresAt, ...(machineGroupId ? { representativeHostId: record.hostId } : {}) };
}

function resolveHubOauthClientId(config, env = process.env) {
  if (isValidOauthClientId(config?.oauthClientId)) return { clientId: config.oauthClientId.trim(), source: 'hub_config' };
  if (isValidOauthClientId(env.HUB_GITHUB_OAUTH_CLIENT_ID)) return { clientId: env.HUB_GITHUB_OAUTH_CLIENT_ID.trim(), source: 'hub_env' };
  return { clientId: '', source: '' };
}
function oauthClientStatus(config) {
  const resolved = resolveHubOauthClientId(config);
  return { oauthClientId: config?.oauthClientId || '', hubDeviceLoginConfigured: Boolean(resolved.clientId),
    oauthClientIdSource: resolved.source };
}
function githubHostView(hostId, { node, hb }) {
  const machineGroupId = opaqueMachineGroupId(hb?.machineGroupId);
  const adapterType = node?.adapterType || hb?.adapterType;
  return {
    hostId, displayName: display(node?.displayName || hb?.displayName || hostId, 80),
    machine: display(hb?.machine || '', 80),
    ...(machineGroupId ? { machineGroupId } : {}),
    adapterType: ['dsh', 'copilot-cli', 'other'].includes(adapterType) ? adapterType : 'dsh',
    online: online(hb), githubAuth: sanitizeGithubAuth(hb?.githubAuth),
    personalBindings: online(hb) ? personalGithubBindings(hb.githubAuth) : [],
  };
}
async function githubHosts(store, member) {
  const [nodes, heartbeats] = await Promise.all([store.listAgentNodes(), store.listHosts()]);
  const nodeMap = new Map(nodes.map((n) => [n.agentId, n]));
  const hbMap = new Map(heartbeats.map((h) => [h.hostId, h]));
  const hosts = [];
  for (const hostId of new Set([...nodeMap.keys(), ...hbMap.keys()])) {
    const node = nodeMap.get(hostId), hb = hbMap.get(hostId);
    if (node && (node.enabled === false || node.disabled === true)) continue;
    if (!canMemberAccessAgentNode(member, hostId, node)) continue;
    hosts.push({ hb, view: githubHostView(hostId, { node, hb }) });
  }
  return hosts;
}
function groupBy(items, keyOf) {
  const groups = new Map();
  for (const item of items) {
    const key = keyOf(item);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  return groups;
}
async function handleGetGithubConfig(request) {
  const caller = owner(request);
  if (caller.error) return caller.error;
  const store = getStore();
  const [config, inventory] = await Promise.all([
    store.getGithubConfig(caller.member.memberId), githubHosts(store, caller.member),
  ]);
  const hubClientId = resolveHubOauthClientId(config).clientId;
  const hosts = inventory.map(({ view }) => ({ ...view, deviceLoginClientId: deviceClientId(view.githubAuth, hubClientId) }));
  const groups = groupBy(inventory.filter(({ view }) => view.machineGroupId), ({ view }) => view.machineGroupId);
  const active = groupBy(await store.listGithubMachineOperations(new Set(groups.keys())), (r) => r.machineGroupId);
  const machineGroups = [...groups].map(([machineGroupId, group]) => {
    const members = group.map(({ view }) => view);
    const named = members.filter(({ machine }) => machine).sort((a, b) => a.hostId.localeCompare(b.hostId));
    return {
      machineGroupId,
      machineName: (named.find(({ online }) => online) || named[0])?.machine || '',
      hosts: members.map(({ hostId, displayName, online, adapterType }) => ({ hostId, displayName, online, adapterType })),
      representativeHostId: selectGithubRepresentative(group, hubClientId, 'refresh')?.hostId ?? null,
      loginHostId: selectGithubRepresentative(group, hubClientId)?.hostId ?? null,
      profiles: githubMachineProfiles(members, new Set(active.get(machineGroupId)?.map((r) => r.profileId))),
    };
  });
  return response(200, { bindings: config?.bindings || {}, ...oauthClientStatus(config), hosts, machineGroups,
    oauthSlotSummary: githubOauthSlotSummary(hosts, hubClientId) });
}
async function handlePutGithubBindings(request) {
  const caller = owner(request);
  if (caller.error) return caller.error;
  const body = await bodyOf(request);
  let config;
  try { config = sanitizeGithubConfig(body); }
  catch { return response(400, { error: 'invalid_github_config' }); }
  const saved = await getStore().patchGithubConfig(caller.member.memberId, {
    bindings: config.bindings, ...(Object.hasOwn(body, 'oauthClientId') ? { oauthClientId: config.oauthClientId || '' } : {}),
  });
  return response(200, { bindings: saved.bindings });
}
async function handleAddGithubPersonalBinding(request) {
  const caller = owner(request);
  if (caller.error) return caller.error;
  const body = await bodyOf(request);
  const repo = normalizeRepo(body?.repo, true);
  if (!repo.endsWith('/*') || !isValidProfileId(body?.profileId)) {
    return response(400, { error: 'invalid_personal_binding' });
  }
  const store = getStore(), host = await hostForOwner(store, caller.member, request.params?.hostId);
  if (!host) return response(404, { error: 'host_unavailable' });
  const profileId = body.profileId;
  if (!online(host.hb) || !personalGithubBindings(host.hb.githubAuth).some((candidate) =>
    candidate.repo === repo && candidate.profileId === profileId)) {
    return response(409, { error: 'personal_binding_unavailable' });
  }
  const saved = await store.patchGithubConfig(caller.member.memberId, ({ bindings }) =>
    Object.hasOwn(bindings, repo) || Object.keys(bindings).length >= MAX_GITHUB_BINDINGS
      ? null : { bindings: { ...bindings, [repo]: { profileId, personal: true } } });
  const binding = saved.bindings[repo];
  if (!binding) return response(409, { error: 'github_binding_limit' });
  if (!binding.personal || binding.profileId !== profileId) return response(409, { error: 'github_binding_exists' });
  return response(200, { bindings: saved.bindings });
}
async function handlePutGithubOauthClient(request) {
  const caller = owner(request);
  if (caller.error) return caller.error;
  const id = (await bodyOf(request))?.oauthClientId;
  if (typeof id !== 'string' || (id.trim() && !isValidOauthClientId(id))) return response(400, { error: 'invalid_oauth_client_id' });
  const saved = await getStore().patchGithubConfig(caller.member.memberId, { oauthClientId: id.trim() });
  return response(200, oauthClientStatus(saved));
}
async function startOperation(request, login) {
  const caller = owner(request);
  if (caller.error) return caller.error;
  const store = getStore(), requestedHostId = request.params?.hostId, groupId = request.params?.machineGroupId;
  if (requestedHostId === undefined ? !opaqueMachineGroupId(groupId) : !validId(requestedHostId)) {
    return response(404, { error: 'host_unavailable' });
  }
  const requested = requestedHostId && await hostForOwner(store, caller.member, requestedHostId);
  if (requestedHostId !== undefined && !requested) return response(404, { error: 'host_unavailable' });
  const target = requested && githubHostView(requestedHostId, requested);
  const machineGroupId = groupId || target?.machineGroupId;
  const group = machineGroupId ? (await githubHosts(store, caller.member)).filter(({ view }) => view.machineGroupId === machineGroupId) : [];
  if (machineGroupId ? !group.length : !target.online) {
    return machineGroupId ? response(404, { error: 'host_unavailable' }) : response(409, { error: 'host_offline' });
  }
  const body = await bodyOf(request);
  if (!body || !isValidProfileId(body.profileId)) return response(400, { error: 'invalid_profile' });
  if (login && body.force !== undefined && typeof body.force !== 'boolean') return response(400, { error: 'invalid_force' });
  if (login && body.expectedLogin !== undefined && !safeLogin(body.expectedLogin)) return response(400, { error: 'invalid_login' });
  const action = login ? 'login' : body.action;
  if (!login && !['refresh', 'logout'].includes(action)) return response(400, { error: 'invalid_action' });
  const repo = body.repo === undefined ? '' : normalizeRepo(body.repo);
  if (body.repo !== undefined && !repo) return response(400, { error: 'invalid_repo' });
  if (body.sessionId !== undefined && !await sessionForOwner(store, caller.member, body.sessionId, requestedHostId)) {
    return response(404, { error: 'session_not_found' });
  }
  const hubClientId = login ? resolveHubOauthClientId(await store.getGithubConfig(caller.member.memberId)).clientId : '';
  const host = machineGroupId ? selectGithubRepresentative(group, hubClientId, action) : target;
  if (!host) return response(409, { error: !group.some(({ view }) => view.online) ? 'host_offline'
    : login && !group.some(({ view }) => view.online && canDeviceLogin(view.githubAuth, hubClientId))
      ? 'device_login_unconfigured' : 'host_unavailable' });
  const hostId = host.hostId;
  let clientId = '';
  if (login) {
    if (host.githubAuth?.supportsRemoteClientId === true) clientId = hubClientId;
    if (!canDeviceLogin(host.githubAuth, hubClientId)) {
      return response(409, { error: 'device_login_unconfigured' });
    }
  }
  const operationId = crypto.randomUUID(), expiresAt = new Date(Date.now() + OPERATION_TTL_MS).toISOString();
  const payload = {
    operationId, profileId: body.profileId, expiresAt,
    ...(body.sessionId ? { sessionId: body.sessionId } : {}), ...(repo ? { repo } : {}),
    ...(!login ? { action } : {}),
    ...(clientId ? { clientId } : {}),
    ...(login && body.force ? { force: true } : {}),
    ...(login && body.expectedLogin ? { expectedLogin: body.expectedLogin } : {}),
  };
  const record = {
    operationId, hostId, memberId: caller.member.memberId, profileId: body.profileId, action, expiresAt,
    createdAt: new Date().toISOString(),
    ...(machineGroupId ? { machineGroupId } : {}),
    ...(requestedHostId && requestedHostId !== hostId ? { requestedHostId } : {}),
    ...(body.sessionId ? { sessionId: body.sessionId } : {}), ...(repo ? { repo } : {}),
  };
  record.state = safeOperationStatus({ status: 'pending' }, record);
  const siblings = group.map(({ view }) => view.hostId).filter((id) => id !== hostId);
  if (!await store.createGithubOperation(record, siblings)) {
    const active = (machineGroupId && await store.getActiveGithubOperation(hostId, body.profileId, machineGroupId))
      || (await Promise.all([hostId, ...siblings].map((id) => store.getActiveGithubOperation(id, body.profileId))))
        .find((op) => op?.memberId === caller.member.memberId);
    if (active?.memberId === caller.member.memberId && active.profileId === body.profileId
      && (!machineGroupId || group.some(({ view }) => view.hostId === active.hostId))) {
      const deadline = Date.parse(active.expiresAt);
      if (Number.isFinite(deadline) && deadline > Date.now()) {
        const retryAfterSec = Math.max(1, Math.ceil((deadline - Date.now()) / 1000));
        return response(409, {
          error: 'profile_busy',
          ...(machineGroupId ? { machineGroupId } : {}),
          expiresAt: active.expiresAt,
          retryAfterSec,
          activeOperation: operationReference(active, machineGroupId),
        }, { 'Retry-After': String(retryAfterSec) });
      }
    }
    return response(409, { error: 'profile_busy', ...(machineGroupId ? { machineGroupId } : {}) });
  }
  let delivery, uncertain = false;
  try {
    delivery = await dispatch(record, login ? EVENT_TYPES.GITHUB_AUTH_START : EVENT_TYPES.GITHUB_AUTH_ACTION, payload,
      machineGroupId ? AbortSignal.timeout(8000) : undefined);
    uncertain = delivery.status === 408 || delivery.status >= 500;
  } catch { uncertain = true; }
  if (!delivery?.sent) {
    // Unknown delivery is not a host result: keep accepting status and cancellation on the claimed slot.
    if (machineGroupId && uncertain) return response(503, { error: 'dispatch_failed', operationId, expiresAt,
      activeOperation: operationReference(record, machineGroupId) });
    await store.updateGithubOperation(operationId, (current) => finished(current) ? null : ({
      ...current, state: safeOperationStatus({ status: 'failed', error: 'operation_failed' }, current),
    }));
    return response(503, { error: 'dispatch_failed', operationId, expiresAt });
  }
  return response(202, { operationId, expiresAt, ...(machineGroupId ? { machineGroupId, representativeHostId: hostId } : {}) });
}
const handleGithubLogin = (request) => startOperation(request, true);
const handleGithubAction = (request) => startOperation(request, false);

async function ownerOperation(request) {
  const caller = owner(request);
  if (caller.error) return caller;
  const store = getStore();
  const record = await store.getGithubOperation(request.params?.opId);
  const hostId = request.params?.hostId;
  const machineGroupId = request.params?.machineGroupId;
  if (!record || record.memberId !== caller.member.memberId
    || (machineGroupId !== undefined && machineGroupId !== record.machineGroupId)
    || !await hostForOwner(store, caller.member, record.hostId)
    || (hostId !== undefined && hostId !== record.hostId && hostId !== record.requestedHostId
      && (!record.machineGroupId || opaqueMachineGroupId((await hostForOwner(store, caller.member, hostId))?.hb?.machineGroupId)
        !== record.machineGroupId))) return { error: response(404, { error: 'operation_not_found' }) };
  return { store, record, member: caller.member };
}
async function expireOperation(store, record) {
  if (!expired(record) || TERMINAL.has(record.state.status)) return record;
  return await store.updateGithubOperation(record.operationId, (current) => {
    if (!expired(current) || TERMINAL.has(current.state.status)) return current;
    return { ...current, state: safeOperationStatus({ status: 'timed_out', error: 'timeout' }, current) };
  }) || record;
}
async function handleGetGithubOperation(request) {
  const result = await ownerOperation(request);
  if (result.error) return result.error;
  const record = await expireOperation(result.store, result.record);
  if (record.successProjectionPending) await projectGithubSuccess(result.store, record, result.member);
  if (record.state.status === 'code_ready' && Date.parse(record.state.expiresAt) <= Date.now()) {
    return response(200, safeOperationStatus({ status: 'pending' }, record));
  }
  return response(200, record.state);
}
function cancelResponse(record) {
  return response(202, { operationId: record.operationId, cancelRequested: true, cancelDelivered: record.cancelDelivered === true,
    ...(record.awaitingHostCompletion ? { awaitingHostCompletion: true } : {}) });
}
async function handleCancelGithubOperation(request) {
  const result = await ownerOperation(request);
  if (result.error) return result.error;
  const { store } = result;
  const record = await expireOperation(store, result.record);
  const leaseId = crypto.randomUUID();
  const next = await store.updateGithubOperation(record.operationId, (current) => {
    if (expired(current)) return null;
    const retry = current.state.status === 'cancelled' && current.cancelRequested;
    if (retry && (current.cancelDelivered || current.cancelLease?.expiresAt > Date.now())) return current;
    if (!retry && TERMINAL.has(current.state.status)) return null;
    return { ...current, cancelRequested: true, cancelDelivered: false,
      ...(current.machineGroupId && !retry ? { awaitingHostCompletion: true } : {}),
      cancelLease: { id: leaseId, expiresAt: Date.now() + 30000 },
      state: retry ? current.state : safeOperationStatus({ status: 'cancelled' }, current) };
  });
  if (!next) return response(409, { error: 'operation_terminal' });
  if (next.cancelLease?.id !== leaseId) return cancelResponse(next);
  let sent = false;
  try {
    const remaining = next.cancelLease.expiresAt - Date.now();
    if (remaining <= 1000) throw new Error('Cancellation delivery lease is expiring.');
    const delivery = await dispatch(next, EVENT_TYPES.GITHUB_AUTH_CANCEL, {
      operationId: next.operationId, profileId: next.profileId, expiresAt: next.expiresAt,
      ...(next.sessionId ? { sessionId: next.sessionId } : {}), ...(next.repo ? { repo: next.repo } : {}),
    }, AbortSignal.timeout(Math.min(8000, remaining - 1000)));
    sent = delivery.sent === true;
  } catch { /* Cancellation stays terminal; the caller can retry failed transport. */ }
  const saved = await store.updateGithubOperation(next.operationId, (current) => {
    if (current.cancelLease?.id !== leaseId) return null;
    const { cancelLease, ...rest } = current;
    return { ...rest, cancelDelivered: sent };
  });
  if (!sent || !saved) return response(503, { error: 'cancel_dispatch_failed', operationId: next.operationId });
  return cancelResponse(saved);
}
async function authenticatedHost(request) {
  const store = getStore(), auth = await authenticateHostRequestAsync(request, store);
  if (!auth) return { error: response(401, { error: 'Unauthorized' }) };
  if (!validId(request.params?.hostId) || request.params.hostId !== auth.hostId) {
    return { error: response(404, { error: 'host_unavailable' }) };
  }
  return { store, auth };
}
async function projectGithubSuccess(store, record, member) {
  const checkedAt = record.successProjectionAt || record.createdAt;
  const metadata = record.state.profile ? {
    ...record.state.profile, checkedAt: record.state.profile.checkedAt || checkedAt,
  } : (record.action === 'logout' ? {
    profileId: record.profileId, status: 'auth_required', login: '', host: 'github.com', checkedAt,
  } : null);
  const clearPending = () => store.updateGithubOperation(record.operationId, (current) =>
    current.successProjectionPending ? { ...current, successProjectionPending: false } : null);
  let lease, envelope, sent = false;
  try {
    if (metadata) {
      if (record.sessionId) {
        const login = metadata.status === 'authenticated' ? safeLogin(metadata.login) : '';
        const payload = {
          sessionId: record.sessionId, hostId: record.requestedHostId || record.hostId, profileId: record.profileId,
          ...(record.repo ? { repo: record.repo } : {}), status: metadata.status, ...(login ? { login } : {}),
        };
        lease = await store.claimGithubStatus(payload, { projection: {
          operationId: record.operationId, expiresAt: Date.parse(record.expiresAt),
          previousRevision: record.successProjectionRevision,
        } });
        if (!lease) {
          await clearPending();
          return true;
        }
        const persisted = await persistStatusEnvelope(store, member, payload, lease);
        envelope = persisted.envelope;
        const inventory = envelope
          ? await store.updateGithubProfile(record.hostId, metadata, { githubStatusLease: lease })
          : null;
        if (inventory === null && !persisted.missing) {
          // A lost lease may still be repairable by this operation; a lost revision is not.
          if (expired(record) || await store.getGithubStatusRevision(payload) !== record.operationId) await clearPending();
          return true;
        }
      } else {
        await store.updateGithubProfile(record.hostId, metadata);
      }
    }
    await clearPending();
    if (!envelope) return true;
    const delivery = await broadcastStatusEnvelope(store, lease, envelope);
    sent = delivery === 'sent';
    return delivery !== 'failed';
  } finally {
    if (lease) await store.finishGithubStatus(lease, sent);
  }
}
async function probeGithubSiblings(store, record, member) {
  if (!record.machineGroupId || record.siblingProbeClaimed) return true;
  const claimed = await store.updateGithubOperation(record.operationId, (current) =>
    current.siblingProbeClaimed ? null : { ...current, siblingProbeClaimed: true });
  if (!claimed) return true;
  const siblings = (await githubHosts(store, member)).map(({ view }) => view).filter((host) =>
    host.online && host.machineGroupId === record.machineGroupId && host.hostId !== record.hostId);
  const expiresAt = new Date(Date.now() + 30000).toISOString();
  const outcomes = await Promise.allSettled(siblings.map(({ hostId }) => sendToUser({
    userId: hostGroup(hostId),
    signal: AbortSignal.timeout(8000),
    message: buildEnvelope(EVENT_TYPES.GITHUB_AUTH_PROBE, { hostId, profileId: record.profileId, expiresAt }, { hostId }),
  })));
  return outcomes.every((result) => result.status === 'fulfilled' && result.value.sent === true);
}
async function handleUpdateGithubOperation(request) {
  const host = await authenticatedHost(request);
  if (host.error) return host.error;
  const { store, auth } = host;
  let body = await bodyOf(request);
  const record = await store.getGithubOperation(request.params?.opId);
  const member = record && findMemberById(record.memberId);
  if (!record || !body || record.hostId !== auth.hostId || (body.profileId !== undefined && body.profileId !== record.profileId)
    || (body.hostId !== undefined && body.hostId !== auth.hostId)
    || (body.operationId !== undefined && body.operationId !== record.operationId)
    || (body.sessionId !== undefined && body.sessionId !== record.sessionId)
    || (body.repo !== undefined && normalizeRepo(body.repo) !== record.repo)
    || !member || member.role !== 'owner' || !await hostForOwner(store, member, auth.hostId)
    || (record.sessionId && !await sessionForOwner(store, member, record.sessionId, record.requestedHostId || auth.hostId))) {
    return response(404, { error: 'operation_not_found' });
  }
  const current = await expireOperation(store, record);
  const aliases = { awaiting_device_login: 'code_ready', timeout: 'timed_out' };
  if (Object.hasOwn(aliases, body.status)) body = { ...body, status: aliases[body.status] };
  if (body.status === 'timed_out') body = { ...body, error: 'timeout' };
  if (['login_failed', 'cli_unavailable', 'cli_upgrade_required', 'auth_required', 'device_login_unconfigured'].includes(body.status)) {
    body = { ...body, error: body.status, status: 'failed' };
  }
  const repairing = (r) => r.state.status === 'succeeded' && r.successProjectionPending && body.status === 'succeeded';
  const state = safeOperationStatus(body, current);
  const acknowledges = (r) => r.awaitingHostCompletion && TERMINAL.has(body.status) && Boolean(state);
  const replay = (r) => isDeepStrictEqual(r.state, state);
  if (finished(current) && !repairing(current) && !replay(current) && !acknowledges(current)) return response(409, { error: 'operation_terminal' });
  if (!OPERATION_STATUSES.has(body.status) || !state) return response(400, { error: 'invalid_status' });
  if (replay(current) && !repairing(current) && !acknowledges(current)) {
    const probed = !TERMINAL.has(state.status) || await probeGithubSiblings(store, current, member);
    return response(200, { ok: true, ...(!probed ? { warning: 'sibling_probe_dispatch_failed' } : {}) });
  }
  const successProjectionRevision = body.status === 'succeeded' && !TERMINAL.has(current.state.status) && current.sessionId
    ? await store.getGithubStatusRevision({ ...current, hostId: current.requestedHostId || current.hostId }) : null;
  const next = await store.updateGithubOperation(record.operationId, (r) => {
    if (repairing(r)) return r;
    if (acknowledges(r)) return { ...r, awaitingHostCompletion: false };
    if (replay(r)) return r;
    if (finished(r)) return null;
    if (r.state.status === 'code_ready' && body.status === 'pending') return r;
    return { ...r, state: safeOperationStatus(body, r), ...(body.status === 'succeeded' ? {
      successProjectionPending: true, successProjectionAt: new Date().toISOString(), successProjectionRevision,
    } : {}) };
  });
  if (!next) return response(409, { error: 'operation_terminal' });
  const projected = !(next.state.status === 'succeeded' && next.successProjectionPending)
    || await projectGithubSuccess(store, next, member);
  const probed = !TERMINAL.has(next.state.status) || await probeGithubSiblings(store, next, member);
  const warning = !projected ? 'status_dispatch_failed' : !probed ? 'sibling_probe_dispatch_failed' : null;
  return response(200, { ok: true, ...(warning ? { warning } : {}) });
}
async function handleGithubStatus(request) {
  const host = await authenticatedHost(request);
  if (host.error) return host.error;
  const { store, auth } = host;
  const body = await bodyOf(request);
  const repo = normalizeRepo(body?.repo);
  if (!body || !validId(body.sessionId) || !isValidProfileId(body.profileId) || !repo
    || !PROFILE_STATUSES.has(body.status)) return response(400, { error: 'invalid_status' });
  if (body.hostId !== undefined && body.hostId !== auth.hostId) return response(404, { error: 'session_not_found' });
  const session = await store.getSession(body.sessionId);
  const member = session && findMemberById(session.memberId);
  if (!member || member.role !== 'owner' || !await sessionForOwner(store, member, body.sessionId, auth.hostId)
    || !await hostForOwner(store, member, auth.hostId)) return response(404, { error: 'session_not_found' });
  const probeTimedOut = body.probeTimedOut === true;
  const status = probeTimedOut ? 'error' : body.status;
  const login = status === 'authenticated' ? safeLogin(body.login) : '';
  const payload = { sessionId: body.sessionId, hostId: auth.hostId, profileId: body.profileId, repo, status,
    ...(probeTimedOut ? { probeTimedOut } : {}),
    ...(login ? { login } : {}) };
  const lease = await store.claimGithubStatus(payload);
  if (!lease) return response(200, { ok: true, deduped: true });
  let sent = false;
  try {
    const { envelope, missing } = await persistStatusEnvelope(store, member, payload, lease);
    if (missing) return response(404, { error: 'session_not_found' });
    const delivery = envelope ? await broadcastStatusEnvelope(store, lease, envelope) : 'superseded';
    if (delivery === 'superseded') return response(200, { ok: true, deduped: true });
    sent = delivery === 'sent';
  } finally { await store.finishGithubStatus(lease, sent); }
  return sent ? response(200, { ok: true, deduped: false }) : response(503, { error: 'status_dispatch_failed' });
}

for (const [name, methods, route, handler] of [
  ['githubConfig', ['GET'], 'github-auth/config', handleGetGithubConfig],
  ['githubBindings', ['PUT'], 'github-auth/bindings', handlePutGithubBindings],
  ['githubPersonalBinding', ['POST'], 'github-auth/hosts/{hostId}/personal-binding', handleAddGithubPersonalBinding],
  ['githubOauthClient', ['PUT'], 'github-auth/oauth-client', handlePutGithubOauthClient],
  ['githubLogin', ['POST'], 'github-auth/hosts/{hostId}/login', handleGithubLogin],
  ['githubAction', ['POST'], 'github-auth/hosts/{hostId}/action', handleGithubAction],
  ['githubMachineLogin', ['POST'], 'github-auth/machines/{machineGroupId}/login', handleGithubLogin],
  ['githubMachineAction', ['POST'], 'github-auth/machines/{machineGroupId}/action', handleGithubAction],
  ['githubCancel', ['POST'], 'github-auth/hosts/{hostId}/operations/{opId}/cancel', handleCancelGithubOperation],
  ['githubMachineCancel', ['POST'], 'github-auth/machines/{machineGroupId}/operations/{opId}/cancel', handleCancelGithubOperation],
  ['githubOperation', ['GET'], 'github-auth/operations/{opId}', handleGetGithubOperation],
  ['githubUpdate', ['POST'], 'github-auth/hosts/{hostId}/operations/{opId}/update', handleUpdateGithubOperation],
  ['githubStatus', ['POST'], 'github-auth/hosts/{hostId}/status', handleGithubStatus],
]) app.http(name, { methods, authLevel: 'anonymous', route, handler });

module.exports = {
  handleGetGithubConfig, handlePutGithubBindings, handleAddGithubPersonalBinding, handlePutGithubOauthClient,
  handleGithubLogin, handleGithubAction,
  handleGetGithubOperation, handleCancelGithubOperation, handleUpdateGithubOperation, handleGithubStatus,
};

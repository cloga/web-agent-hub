'use strict';

const { app } = require('@azure/functions');
const { authenticateHostRequestAsync, authenticateMemberRequest } = require('../lib/auth');
const { ROLES } = require('../lib/protocol');
const { getStore } = require('../lib/store');
const {
  listCapabilityKeys,
  upsertCapabilityKey,
  deleteCapabilityKey,
  fetchCapabilityKeyForHost,
} = require('../lib/capabilityVault');
const {
  startAzureSpeechDeviceCode,
  pollAzureSpeechDeviceCode,
  importSelectedAzureSpeechResource,
} = require('../lib/azureSpeechImport');

const respond = (status, jsonBody) => ({
  status,
  headers: { 'Cache-Control': 'no-store' },
  jsonBody,
});

function requireOwnerMember(request, env = process.env) {
  const member = authenticateMemberRequest(request, env);
  if (!member) return { error: respond(401, { ok: false, error: 'Unauthorized' }) };
  if (member.role !== ROLES.OWNER) {
    return { error: respond(403, { ok: false, error: 'Owner role required.' }) };
  }
  return { member };
}

async function parseJsonObjectBody(request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return { error: respond(400, { ok: false, code: 'INVALID_JSON', error: 'Invalid JSON body.' }) };
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { error: respond(400, { ok: false, code: 'INVALID_JSON', error: 'JSON body must be an object.' }) };
  }
  return { body };
}

async function handleListCapabilityKeys(request, { store = null, env = process.env } = {}) {
  const auth = requireOwnerMember(request, env);
  if (auth.error) return auth.error;
  const activeStore = store || getStore(env);
  const result = await listCapabilityKeys(activeStore, { env });
  return respond(200, result);
}

async function handlePutCapabilityKey(request, { store = null, env = process.env, now } = {}) {
  const auth = requireOwnerMember(request, env);
  if (auth.error) return auth.error;
  const parsed = await parseJsonObjectBody(request);
  if (parsed.error) return parsed.error;

  const activeStore = store || getStore(env);
  const keyId = request.params?.keyId || '';
  const { fields, allowWorkerFetch, allowedHosts, label } = parsed.body;
  const result = await upsertCapabilityKey(activeStore, {
    keyId,
    fields,
    allowWorkerFetch,
    allowedHosts,
    label,
    updatedBy: auth.member.memberId || auth.member.displayName || 'owner',
    env,
    ...(now !== undefined ? { now } : {}),
  });
  if (!result.ok) {
    return respond(result.status || 400, {
      ok: false,
      code: result.code || 'VAULT_ERROR',
      error: result.error || 'Failed to save capability key.',
    });
  }
  return respond(200, result);
}

async function handleDeleteCapabilityKey(request, { store = null, env = process.env } = {}) {
  const auth = requireOwnerMember(request, env);
  if (auth.error) return auth.error;

  const activeStore = store || getStore(env);
  const keyId = request.params?.keyId || '';
  const result = await deleteCapabilityKey(activeStore, { keyId, env });
  if (!result.ok) {
    return respond(result.status || 400, {
      ok: false,
      code: result.code || 'VAULT_ERROR',
      error: result.error || 'Failed to delete capability key.',
    });
  }
  return respond(200, result);
}

async function handleFetchCapabilityKey(request, { store = null, env = process.env } = {}) {
  const activeStore = store || getStore(env);
  const hostAuth = await authenticateHostRequestAsync(request, activeStore, env);
  if (!hostAuth) {
    return respond(401, { ok: false, error: 'Unauthorized' });
  }

  const keyId = request.params?.keyId || '';
  const result = await fetchCapabilityKeyForHost(activeStore, {
    keyId,
    hostId: hostAuth.hostId,
    env,
  });
  if (!result.ok) {
    return respond(result.status || 400, {
      ok: false,
      code: result.code || 'VAULT_ERROR',
      error: result.error || 'Failed to fetch capability key.',
    });
  }
  return respond(200, result);
}

async function handleAzureSpeechDeviceCode(request, { env = process.env, fetchImpl, now } = {}) {
  const auth = requireOwnerMember(request, env);
  if (auth.error) return auth.error;
  const result = await startAzureSpeechDeviceCode({
    memberId: auth.member.memberId || auth.member.displayName || 'owner',
    env,
    ...(fetchImpl ? { fetchImpl } : {}),
    ...(now !== undefined ? { now } : {}),
  });
  return respond(result.ok ? 200 : (result.status || 400), result);
}

async function handleAzureSpeechPoll(request, { store = null, env = process.env, fetchImpl, now } = {}) {
  const auth = requireOwnerMember(request, env);
  if (auth.error) return auth.error;
  const parsed = await parseJsonObjectBody(request);
  if (parsed.error) return parsed.error;
  const activeStore = store || getStore(env);
  const result = await pollAzureSpeechDeviceCode(activeStore, {
    flowId: parsed.body.flowId,
    memberId: auth.member.memberId || auth.member.displayName || 'owner',
    env,
    ...(fetchImpl ? { fetchImpl } : {}),
    ...(now !== undefined ? { now } : {}),
  });
  return respond(result.ok ? 200 : (result.status || 400), result);
}

async function handleAzureSpeechImport(request, { store = null, env = process.env, fetchImpl, now } = {}) {
  const auth = requireOwnerMember(request, env);
  if (auth.error) return auth.error;
  const parsed = await parseJsonObjectBody(request);
  if (parsed.error) return parsed.error;
  const activeStore = store || getStore(env);
  const result = await importSelectedAzureSpeechResource(activeStore, {
    flowId: parsed.body.flowId,
    resourceId: parsed.body.resourceId,
    memberId: auth.member.memberId || auth.member.displayName || 'owner',
    env,
    ...(fetchImpl ? { fetchImpl } : {}),
    ...(now !== undefined ? { now } : {}),
  });
  return respond(result.ok ? 200 : (result.status || 400), result);
}

app.http('capabilityKeysList', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'capabilities/keys',
  handler: (request) => handleListCapabilityKeys(request),
});

app.http('capabilityKeysPut', {
  methods: ['PUT'],
  authLevel: 'anonymous',
  route: 'capabilities/keys/{keyId}',
  handler: (request) => handlePutCapabilityKey(request),
});

app.http('capabilityKeysDelete', {
  methods: ['DELETE'],
  authLevel: 'anonymous',
  route: 'capabilities/keys/{keyId}',
  handler: (request) => handleDeleteCapabilityKey(request),
});

app.http('capabilityKeysFetch', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'capabilities/keys/{keyId}/fetch',
  handler: (request) => handleFetchCapabilityKey(request),
});

app.http('capabilityAzureSpeechDeviceCode', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'capabilities/azure-speech/device-code',
  handler: (request) => handleAzureSpeechDeviceCode(request),
});

app.http('capabilityAzureSpeechPoll', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'capabilities/azure-speech/poll',
  handler: (request) => handleAzureSpeechPoll(request),
});

app.http('capabilityAzureSpeechImport', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'capabilities/azure-speech/import',
  handler: (request) => handleAzureSpeechImport(request),
});

module.exports = {
  handleListCapabilityKeys,
  handlePutCapabilityKey,
  handleDeleteCapabilityKey,
  handleFetchCapabilityKey,
  handleAzureSpeechDeviceCode,
  handleAzureSpeechPoll,
  handleAzureSpeechImport,
};

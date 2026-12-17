'use strict';

const crypto = require('node:crypto');
const { uuid, TERMINAL, OPERATION_TTL_MS } = require('./githubAuth');
const { MAX_HOST_PAYLOAD_CHARS, trimGithubEventsToHostBudget } = require('./storeShared');
const partitionKey = 'github_operations';
const statusRowPrefix = '~github-status-';
const hash = (parts) => crypto.createHash('sha256').update(parts.join('\0')).digest('hex');
const slotKey = (r) => `profile_${hash([r.hostId, r.profileId])}`;
// Case aliases can refer to the same profile directory on a Windows machine.
const machineSlotKey = ({ machineGroupId, profileId }) => `machine_${hash([machineGroupId, profileId.toLowerCase()])}`;
const statusKey = ({ hostId, sessionId, profileId, repo }) =>
  `${statusRowPrefix}${hash([hostId, sessionId, profileId, repo || ''])}`;
const statusRevision = (row) => row?.revision ?? row?.leaseId ?? null;
const live = (r) => r && Date.parse(r.expiresAt) > Date.now()
  && (!TERMINAL.has(r.state.status) || r.successProjectionPending || r.awaitingHostCompletion);
const conflict = (e) => [409, 412].includes(e.statusCode);

async function entity(store, key, partition = partitionKey) {
  try { return await store.sessionsTable.getEntity(partition, key); }
  catch (error) { if (error.statusCode === 404) return null; throw error; }
}
async function createGithubOperation(store, record, siblingHostIds = []) {
  const keys = [slotKey(record), ...(record.machineGroupId ? [machineSlotKey(record)] : [])];
  const legacyKeys = siblingHostIds.map((hostId) => slotKey({ hostId, profileId: record.profileId }));
  if (!store.sessionsTable) {
    if ([...keys, ...legacyKeys].some((key) => live(store.githubOperations.get(store.githubOperations.get(key))))) return null;
    store.githubOperations.set(record.operationId, structuredClone(record));
    for (const key of keys) store.githubOperations.set(key, record.operationId);
    return structuredClone(record);
  }
  await store._ensureInit();
  const previous = await Promise.all([...keys, ...legacyKeys].map((key) => entity(store, key)));
  const active = await Promise.all([...new Set(previous.filter(Boolean).map((slot) => slot.operationId))]
    .map((id) => getGithubOperation(store, id)));
  if (active.some(live)) return null;
  const slots = keys.map((rowKey, i) => {
    const slot = { partitionKey, rowKey, operationId: record.operationId,
      ...(i === 1 ? { machineGroupId: record.machineGroupId, expiresAt: record.expiresAt } : {}) };
    return previous[i] ? ['update', slot, 'Replace', { etag: previous[i].etag }] : ['create', slot];
  });
  try {
    await store.sessionsTable.submitTransaction([
      ['create', { partitionKey, rowKey: record.operationId, payloadJson: JSON.stringify(record) }],
      ...slots,
    ]);
  } catch (error) { if (conflict(error)) return null; throw error; }
  return structuredClone(record);
}
async function getGithubOperation(store, id) {
  if (!uuid(id)) return null;
  if (!store.sessionsTable) return structuredClone(store.githubOperations.get(id) || null);
  await store._ensureInit();
  const row = await entity(store, id);
  return row ? JSON.parse(row.payloadJson) : null;
}
async function getActiveGithubOperation(store, hostId, profileId, machineGroupId) {
  const key = machineGroupId ? machineSlotKey({ machineGroupId, profileId }) : slotKey({ hostId, profileId });
  if (store.sessionsTable) await store._ensureInit();
  const id = store.sessionsTable ? (await entity(store, key))?.operationId : store.githubOperations.get(key);
  const record = await getGithubOperation(store, id);
  return live(record) ? record : null;
}
async function listGithubMachineOperations(store, machineGroupIds) {
  if (!machineGroupIds.size) return [];
  if (!store.sessionsTable) {
    return [...store.githubOperations].filter(([key]) => key.startsWith('machine_'))
      .map(([, id]) => store.githubOperations.get(id)).filter((r) => live(r) && machineGroupIds.has(r.machineGroupId));
  }
  await store._ensureInit();
  const filter = `PartitionKey eq '${partitionKey}' and RowKey ge 'machine_' and RowKey lt 'machine\`'`;
  const ids = [];
  for await (const slot of store.sessionsTable.listEntities({ queryOptions: { filter } })) {
    if (machineGroupIds.has(slot.machineGroupId) && Date.parse(slot.expiresAt) > Date.now()) ids.push(slot.operationId);
  }
  return (await Promise.all(ids.map((id) => getGithubOperation(store, id)))).filter(live);
}
async function updateGithubOperation(store, id, mutate) {
  if (!uuid(id)) return null;
  if (!store.sessionsTable) {
    const record = store.githubOperations.get(id);
    if (!record) return null;
    const next = mutate(structuredClone(record));
    if (!next) return null;
    store.githubOperations.set(id, structuredClone(next));
    return structuredClone(next);
  }
  await store._ensureInit();
  for (let attempt = 0; attempt < 8; attempt++) {
    const row = await entity(store, id);
    if (!row) return null;
    const next = mutate(JSON.parse(row.payloadJson));
    if (!next) return null;
    try {
      await store.sessionsTable.updateEntity({ partitionKey, rowKey: id, payloadJson: JSON.stringify(next) }, 'Replace', { etag: row.etag });
      return next;
    } catch (error) { if (error.statusCode !== 412) throw error; }
  }
  throw new Error('GitHub operation update contention.');
}

async function getGithubStatusRevision(store, target) {
  const rowKey = statusKey(target);
  if (!store.sessionsTable) return statusRevision(store.githubStatus.get(rowKey));
  await store._ensureInit();
  return statusRevision(await entity(store, rowKey, 'session'));
}
async function claimGithubStatus(store, target, { projection } = {}) {
  // The lease and session snapshot must share a partition for an ETag-guarded batch.
  const rowKey = statusKey(target);
  const fingerprint = hash([target.status, target.login || '', ...(target.probeTimedOut ? ['probe_timeout'] : [])]);
  const leaseId = crypto.randomUUID();
  const newLease = (previous) => {
    const now = Date.now();
    if (projection) {
      // Retries may replace their own lease, but cannot cross a newer status revision.
      const revision = statusRevision(previous);
      if (!(projection.expiresAt > now)
        || (revision && revision !== projection.previousRevision && revision !== projection.operationId)) return null;
    } else if (previous?.fingerprint === fingerprint && previous.expiresAt > now) return null;
    return { partitionKey: 'session', rowKey, leaseId, fingerprint, revision: projection?.operationId ?? leaseId,
      expiresAt: now + 10000, retainUntil: now + OPERATION_TTL_MS };
  };
  if (!store.sessionsTable) {
    const next = newLease(store.githubStatus.get(rowKey));
    if (!next) return null;
    // Keep the revision past dedup expiry so any still-live operation can be fenced.
    const now = Date.now();
    for (const [key, lease] of store.githubStatus) if (lease.retainUntil <= now && lease.expiresAt <= now) store.githubStatus.delete(key);
    store.githubStatus.set(rowKey, next);
    return { rowKey, leaseId };
  }
  await store._ensureInit();
  for (let attempt = 0; attempt < 8; attempt++) {
    const previous = await entity(store, rowKey, 'session');
    const next = newLease(previous);
    if (!next) return null;
    try {
      if (previous) await store.sessionsTable.updateEntity(next, 'Replace', { etag: previous.etag });
      else await store.sessionsTable.createEntity(next);
      return { rowKey, leaseId };
    } catch (error) { if (!conflict(error)) throw error; }
  }
  throw new Error('GitHub status claim contention.');
}
function ownsStatusLease(current, lease) {
  return current?.leaseId === lease.leaseId && current.expiresAt > Date.now();
}
async function readStatusLease(store, lease) {
  return entity(store, lease.rowKey, 'session');
}
async function withGithubStatusLease(store, lease, callback) {
  const current = store.sessionsTable ? await readStatusLease(store, lease) : store.githubStatus.get(lease.rowKey);
  return ownsStatusLease(current, lease) ? callback() : null;
}
async function guardGithubStatusBatch(store, lease) {
  const current = await readStatusLease(store, lease);
  if (!ownsStatusLease(current, lease)) return null;
  const { partitionKey, rowKey, leaseId, fingerprint, revision, expiresAt, etag } = current;
  return ['update', { partitionKey, rowKey, leaseId, fingerprint, revision, expiresAt }, 'Replace', { etag }];
}
async function finishGithubStatus(store, lease, sent) {
  if (!store.sessionsTable) {
    const current = store.githubStatus.get(lease.rowKey);
    if (!current || current.leaseId !== lease.leaseId) return false;
    current.expiresAt = sent ? Date.now() + 60000 : 0;
    return true;
  }
  await store._ensureInit();
  const current = await readStatusLease(store, lease);
  if (!current || current.leaseId !== lease.leaseId) return false;
  try {
    await store.sessionsTable.updateEntity({
      partitionKey: 'session', rowKey: lease.rowKey, leaseId: lease.leaseId, fingerprint: current.fingerprint, revision: current.revision,
      expiresAt: sent ? Date.now() + 60000 : 0,
    }, 'Replace', { etag: current.etag });
    return true;
  } catch (error) { if (error.statusCode === 412) return false; throw error; }
}

// Patch only inventory with an ETag: never re-upsert a stale host snapshot over live turns.
async function updateGithubProfile(store, hostId, rawProfile, { githubStatusLease } = {}) {
  const { sanitizeGithubAuth, timestamp } = require('./githubAuth');
  const profile = sanitizeGithubAuth({ profiles: [rawProfile] })?.profiles[0];
  if (!profile || !timestamp(profile.checkedAt)) return false;
  const merge = (host) => {
    const previous = sanitizeGithubAuth(host.githubAuth);
    const existing = previous?.profiles.find((p) => p.profileId === profile.profileId);
    if (Date.parse(existing?.checkedAt) > Date.parse(profile.checkedAt)
      || Date.parse(previous?.checkedAt) > Date.parse(profile.checkedAt)) return null;
    const updated = profile.recentEvents ? { ...profile, recentEvents: [...profile.recentEvents] } : profile;
    const profiles = [...(previous?.profiles || []).filter((p) => p.profileId !== profile.profileId), updated].slice(-16);
    const base = previous && profile.status === 'authenticated'
      ? Object.fromEntries(Object.entries(previous).filter(([k]) => !['cliUpgradeRequired', 'cliVersion', 'probeTimedOut'].includes(k)))
      : previous;
    const next = { ...host, githubAuth: { ...base, cliAvailable: true,
      checkedAt: timestamp(profile.checkedAt), profiles } };
    trimGithubEventsToHostBudget(next);
    return next;
  };
  if (!store.hostsTable) {
    if (githubStatusLease && !ownsStatusLease(store.githubStatus.get(githubStatusLease.rowKey), githubStatusLease)) return null;
    const host = store.hosts.get(hostId);
    if (!host) return false;
    const next = merge(host);
    if (!next || JSON.stringify(next).length > MAX_HOST_PAYLOAD_CHARS) return false;
    store.hosts.set(hostId, next);
    return true;
  }
  await store._ensureInit();
  for (let attempt = 0; attempt < 8; attempt++) {
    let row;
    try { row = await store.hostsTable.getEntity('host', hostId); }
    catch (error) { if (error.statusCode === 404) return false; throw error; }
    if (githubStatusLease && !ownsStatusLease(await readStatusLease(store, githubStatusLease), githubStatusLease)) return null;
    const next = merge(JSON.parse(row.payloadJson));
    if (!next || JSON.stringify(next).length > MAX_HOST_PAYLOAD_CHARS) return false;
    try {
      await store.hostsTable.updateEntity({ ...row, payloadJson: JSON.stringify(next) }, 'Replace', { etag: row.etag });
      return true;
    } catch (error) { if (error.statusCode !== 412) throw error; }
  }
  throw new Error('GitHub profile update contention.');
}

module.exports = { createGithubOperation, getGithubOperation, getActiveGithubOperation, listGithubMachineOperations, updateGithubOperation,
  getGithubStatusRevision, claimGithubStatus, withGithubStatusLease, finishGithubStatus, ownsStatusLease, guardGithubStatusBatch,
  statusRowPrefix, updateGithubProfile };

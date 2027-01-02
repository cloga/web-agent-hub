'use strict';

const crypto = require('node:crypto');
const { canMemberAccessAgentNode } = require('./auth');
const { PROJECT_COORDINATOR_ROLE } = require('./protocol');
const { workOrderStaleAfter } = require('./workOrderInbox');
const { extractWorkOrderPromptPreview } = require('./workOrderLedgerEvidence');
const { createDispatchSessionLinkResolver, withDispatchSessionLinks } = require('./dispatchSessionLinks');
const {
  canMemberAccessSessionRecord,
  isVisibleWorkOrderOwner,
  resolveHumanWorkOrderLedger,
} = require('./workOrderVisibility');

const LEDGER_LOAD_ATTEMPTS = 3;
const LEDGER_FALLBACK_BATCH_SIZE = 8;
const CACHE_TTL_MS = 60_000;
const CACHE_MAX_ENTRIES = 64;
const MAX_PROMPT_HYDRATIONS = 12;

const derivedCacheByStore = new WeakMap();

function raceWithAbort(promise, signal) {
  const work = Promise.resolve(promise);
  if (!signal) return work;
  if (signal.aborted) {
    work.catch(() => {});
    return Promise.reject(signal.reason || new Error('Aborted'));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      work.catch(() => {});
      reject(signal.reason || new Error('Aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (val) => { signal.removeEventListener('abort', onAbort); resolve(val); },
      (err) => { signal.removeEventListener('abort', onAbort); reject(err); },
    );
  });
}

function getStoreCache(store) {
  if (!store || typeof store !== 'object') return null;
  let map = derivedCacheByStore.get(store);
  if (!map) {
    map = new Map();
    derivedCacheByStore.set(store, map);
  }
  return map;
}

function readCachedDerived(store, cacheKey, revisionKey, nowMs) {
  const map = getStoreCache(store);
  if (!map) return null;
  const entry = map.get(cacheKey);
  if (!entry) return null;
  if (entry.expiresAtMs <= nowMs || entry.revisionKey !== revisionKey) {
    map.delete(cacheKey);
    return null;
  }
  return entry.items;
}

function writeCachedDerived(store, cacheKey, revisionKey, items, expiresAtMs, nowMs) {
  const map = getStoreCache(store);
  if (!map || expiresAtMs <= nowMs) return;
  for (const [k, v] of map.entries()) {
    if (v.expiresAtMs <= nowMs) map.delete(k);
  }
  map.delete(cacheKey);
  map.set(cacheKey, { revisionKey, items, expiresAtMs });
  while (map.size > CACHE_MAX_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function computeCacheExpiryMs(projectedOrders, nowMs) {
  let expiry = nowMs + CACHE_TTL_MS;
  for (const order of projectedOrders) {
    if (!order || order.autoArchivedReason) continue;
    const staleAfter = workOrderStaleAfter(order);
    if (Number.isFinite(staleAfter) && staleAfter >= nowMs && staleAfter + 1 < expiry) {
      expiry = staleAfter + 1;
    }
  }
  return expiry;
}

function buildScopeDigest({ member, nodeMap, owners, surfaceableSessionIds, ownAccessible }) {
  const payload = [
    String(member?.memberId || ''),
    String(member?.role || ''),
    [...(member?.allowedHosts || [])].sort(),
    [...(nodeMap || new Map()).entries()].map(([id, node]) => [
      id,
      canMemberAccessAgentNode(member, id, node),
      member?.role === 'owner' ? [] : [...(node?.hiddenWorkspaces?.[member?.memberId] || [])].sort(),
    ]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    owners.map(({ session: s, project }) => [
      s.sessionId,
      surfaceableSessionIds.has(s.sessionId),
      s.archivedAt || '',
      s.nextSessionId || '',
      s.rolloverTargetId || '',
      s.title || '',
      s.projectRepo || '',
      project ? [project.projectId, project.primaryRepo || '', ...(project.additionalRepos || [])] : null,
    ]),
    ownAccessible.map((s) => [s.sessionId, s.isSuperMaster === true, s.sessionRole || '', s.projectId || '', s.updatedAt || '']),
  ];
  return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

async function resolveLedgerOwners(store, member, allSessions, nodeMap, internalRoles, signal) {
  const hasProjectStore = typeof store.getProject === 'function';
  const projectMemo = new Map();
  const cachedStore = hasProjectStore
    ? Object.create(store, {
      getProject: {
        value(memberId, projectId) {
          const key = `${String(memberId || '')}\0${String(projectId || '')}`;
          if (!projectMemo.has(key)) {
            const req = Promise.resolve()
              .then(() => store.getProject(memberId, projectId, signal ? { abortSignal: signal } : undefined))
              .catch((err) => {
                if (err?.code === 'INVALID_PROJECT' || err?.status === 400) return null;
                throw err;
              });
            projectMemo.set(key, req);
          }
          return projectMemo.get(key);
        },
      },
    })
    : store;

  const resolved = await raceWithAbort(Promise.all(allSessions.map(async (s) => {
    if (!s || s.hidden || internalRoles.has(s.sessionRole)) return null;
    if (s.sessionRole === PROJECT_COORDINATOR_ROLE) {
      if (hasProjectStore) return resolveHumanWorkOrderLedger(cachedStore, member, s, nodeMap);
      return canMemberAccessSessionRecord(member, s, nodeMap)
        ? { session: s, project: null, mockProject: true }
        : null;
    }
    return isVisibleWorkOrderOwner(member, s, nodeMap) ? { session: s, project: null } : null;
  })), signal);
  return resolved.filter(Boolean).sort((a, b) => a.session.sessionId.localeCompare(b.session.sessionId));
}

async function loadFromListWorkOrdersFallback(store, owners, signal) {
  if (typeof store.listWorkOrders !== 'function') return null;
  const out = [];
  for (let i = 0; i < owners.length; i += LEDGER_FALLBACK_BATCH_SIZE) {
    const batch = owners.slice(i, i + LEDGER_FALLBACK_BATCH_SIZE);
    const lists = await raceWithAbort(Promise.all(batch.map(({ session }) => (
      store.listWorkOrders(session.sessionId, 200, {
        includeAll: true,
        projection: 'summary',
        ...(signal ? { abortSignal: signal } : {}),
      })
    ))), signal);
    out.push(...lists);
  }
  return out;
}

async function loadLedgerWorkOrderSnapshot(store, owners, { cacheKey, nowMs, signal }) {
  if (!owners.length) return { hit: false, lists: [], revisionKey: '' };
  if (typeof store.getWorkOrderLedgerSources === 'function') {
    const roomIds = owners.map(({ session }) => session.sessionId);
    for (let attempt = 0; attempt < LEDGER_LOAD_ATTEMPTS; attempt += 1) {
      try {
        const source = await raceWithAbort(store.getWorkOrderLedgerSources(roomIds), signal);
        const revisionKey = JSON.stringify(source?.revision ?? null);
        if (cacheKey && source?.revision !== undefined) {
          const cached = readCachedDerived(store, cacheKey, revisionKey, nowMs);
          if (cached) return { hit: true, items: cached, revisionKey };
        }
        const lists = await raceWithAbort(source?.load?.(), signal);
        if (Array.isArray(lists) && lists.length === owners.length) {
          return { hit: false, lists, revisionKey: source?.revision !== undefined ? revisionKey : '' };
        }
      } catch {
        break;
      }
    }
  }
  if (signal?.aborted) return { hit: false, lists: null, revisionKey: '' };
  try {
    const lists = await loadFromListWorkOrdersFallback(store, owners, signal);
    return { hit: false, lists, revisionKey: '' };
  } catch {
    return { hit: false, lists: null, revisionKey: '' };
  }
}

async function hydrateMissingPromptPreviews(store, candidates, signal) {
  if (!store || typeof store.getWorkOrder !== 'function' || !candidates.length) return;
  const targets = candidates
    .filter(({ order }) => order && !order.promptPreview && !order.prompt && order.roomId && order.workOrderId)
    .slice(0, MAX_PROMPT_HYDRATIONS);
  if (!targets.length) return;
  await Promise.all(targets.map(async (entry) => {
    try {
      const full = await raceWithAbort(
        store.getWorkOrder(entry.order.roomId, entry.order.workOrderId, signal ? { abortSignal: signal } : undefined),
        signal,
      );
      const preview = full?.promptPreview || (typeof full?.prompt === 'string' && full.prompt
        ? extractWorkOrderPromptPreview(full.prompt, full.title || entry.order.title, 220)
        : '');
      if (preview) entry.order = { ...entry.order, promptPreview: preview };
    } catch {
      // Best-effort enrichment for legacy checkpoints; never fail aggregation on a single blob read.
    }
  }));
}

function createDecisionDispatchProjector(store, member) {
  const resolver = createDispatchSessionLinkResolver(store, member);
  return ({ chiefHandoffFingerprint, ...item }) => withDispatchSessionLinks(item, () => resolver.forDecision(item));
}

module.exports = {
  createDecisionDispatchProjector,
  buildScopeDigest,
  computeCacheExpiryMs,
  hydrateMissingPromptPreviews,
  loadLedgerWorkOrderSnapshot,
  raceWithAbort,
  resolveLedgerOwners,
  writeCachedDerived,
};

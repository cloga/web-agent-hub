'use strict';

const { createPullInventory } = require('./prGovernanceGitHub');
const { INTERVAL, advanceRepository } = require('./prGovernance');
const { repositoryEvidence, scopeFor } = require('./prGovernanceSources');
const { repositoryState } = require('./prGovernanceState');

const localRuns = new WeakMap();

async function bounded(ms, work) {
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new DOMException('PR governance I/O deadline exceeded.', 'TimeoutError');
      controller.abort(error);
      reject(error);
    }, ms);
  });
  try { return await Promise.race([timeout, work(controller.signal)]); }
  finally { clearTimeout(timer); }
}

async function sweep(store, now, readerFor, scope, clock) {
  const { repos } = await bounded(2500, scope);
  const due = [];
  const queue = repos.values();
  const slot = Math.floor(now / INTERVAL);
  await Promise.all(Array.from({ length: Math.min(4, repos.size) }, async () => {
    for (const repo of queue) {
      const storage = repositoryState(store, repo);
      try {
        const snapshot = await bounded(1000, signal => storage.load(signal));
        if (!(snapshot.value?.retryAt > now || snapshot.value?.slot >= slot)) due.push({ repo, storage, snapshot });
      } catch (error) {
        console.warn('[pr-governance] Snapshot read deferred.', error.name);
      }
    }
  }));
  const attemptedAt = entry => entry.snapshot.value?.lastAttemptAt ?? -1;
  due.sort((a, b) => attemptedAt(a) - attemptedAt(b) || a.repo.localeCompare(b.repo));
  const deadline = clock() + 6000;
  for (const { repo, storage, snapshot } of due) {
    if (clock() >= deadline) break;
    try {
      await bounded(12000, signal => advanceRepository({
        storage, snapshot, reader: readerFor(repo), signal, now, hasTime: () => clock() < deadline,
        loadEvidence: (pulls, observedAt, options) => repositoryEvidence(store, repo, pulls, observedAt, scope, { ...options, signal }),
      }));
    } catch (error) {
      console.warn('[pr-governance] Repository observation deferred.', error.name);
    }
  }
}

function runPrGovernanceSweep(store, now, {
  readerFor = createPullInventory, scope = () => scopeFor(store), clock = () => performance.now(),
} = {}) {
  const previous = localRuns.get(store);
  if (previous) return previous;
  const promise = sweep(store, now, readerFor, scope, clock).finally(() => localRuns.delete(store));
  localRuns.set(store, promise);
  return promise;
}

function disclosePull(pr, evidence) {
  const { evidenceKey, ...publicRow } = pr;
  if ((!evidence && pr.state === 'unlinked') || (evidence?.state !== 'unknown' && evidence?.key && evidence.key === evidenceKey
    && (!pr.replacement || evidence.replacement === pr.replacement))) {
    return publicRow;
  }
  const { number, draft, sha, observedAt, ci } = publicRow;
  return { number, draft, sha, observedAt, ci, state: 'unknown', lostSince: null, readySince: null,
    gateStatus: draft ? 'draft' : 'unknown',
    flags: [...pr.flags.filter(flag => ['ci_failed', 'conflict'].includes(flag)), 'source_unknown'] };
}

function projectSnapshot(value, now, page, fresh) {
  const status = !value || (value.status === 'complete' && now >= value.lastCompleteAt + INTERVAL + 2 * 60000)
    ? 'unknown' : value.status;
  const health = {
    status, reason: value?.status === status ? value.reason : 'not_current',
    lastAttemptAt: value?.lastAttemptAt ?? null, lastCompleteAt: value?.lastCompleteAt ?? null,
    nextCheckAt: value?.nextCheckAt ?? (Math.floor(now / INTERVAL) + 1) * INTERVAL,
  };
  if (status !== 'complete') return { health, pulls: [], total: null, page: 1 };
  const inventory = value.pulls.map(pr => {
    if (fresh) return disclosePull(pr, fresh.get(pr.number));
    const { evidenceKey, ...row } = pr;
    return row;
  });
  const absent = value.missingFromList.filter(number => !fresh || fresh.get(number)?.state === 'linked');
  const pulls = [...inventory, ...absent.map(number => ({
    number, flags: ['verify_missing'], state: 'linked', observedAt: value.lastCompleteAt,
  }))];
  const pageSize = 25;
  const shown = Math.min(page, Math.max(1, Math.ceil(pulls.length / pageSize)));
  return { health, total: pulls.length, openTotal: value.pulls.length, page: shown, hasNext: shown * pageSize < pulls.length,
    pulls: pulls.slice((shown - 1) * pageSize, shown * pageSize) };
}

module.exports = { runPrGovernanceSweep, projectSnapshot };

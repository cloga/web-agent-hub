'use strict';

const { app } = require('@azure/functions');
const { authenticateMemberRequest } = require('../lib/auth');
const { normalizeRepo } = require('../lib/githubAuth');
const { getStore } = require('../lib/store');
const { repositoryEvidence, scopeFor } = require('../lib/prGovernanceSources');
const { createPullInventory } = require('../lib/prGovernanceGitHub');
const { repositoryState } = require('../lib/prGovernanceState');
const { projectSnapshot } = require('../lib/prGovernanceRuntime');

const respond = (status, jsonBody) => ({ status, headers: { 'Cache-Control': 'no-store' }, jsonBody });

async function handlePrGovernance(request, context) {
  const authorized = () => authenticateMemberRequest(request)?.role === 'owner';
  const denied = () => respond(403, { code: 'PR_GOVERNANCE_DENIED', error: 'Owner access is required.' });
  if (!authorized()) return denied();
  const params = new URL(request.url).searchParams;
  const raw = params.get('repo');
  const repo = normalizeRepo(raw);
  const page = Number(params.get('page') ?? 1);
  if ((raw !== null && !repo) || !Number.isSafeInteger(page) || page < 1) {
    return respond(400, { code: 'INVALID_PR_GOVERNANCE_QUERY', error: 'Use owner/repo and a positive page number.' });
  }
  try {
    const store = getStore();
    const scope = () => scopeFor(store);
    const { repos } = await scope();
    if (!authorized()) return denied();
    if (!repo) return respond(200, { repositories: [...repos].sort() });
    const unavailable = () => respond(404, { code: 'PR_GOVERNANCE_REPO_UNAVAILABLE', error: 'No accessible project binding.' });
    if (!repos.has(repo)) return unavailable();
    const now = Date.now();
    const { value } = await repositoryState(store, repo).load();
    const access = value?.retryAt > now ? { reason: 'rate_limit' } : await createPullInventory(repo).isPublic(now);
    const current = await scope();
    if (!current.repos.has(repo)) return unavailable();
    if (!authorized()) return denied();
    const snapshot = projectSnapshot(value, now, page);
    if (!access.public) return respond(200, { repo, health: { ...snapshot.health,
      status: access.reason === 'permission' ? 'permission' : 'unknown', reason: access.reason }, pulls: [], total: null, page: 1 });
    if (snapshot.health.status !== 'complete') return respond(200, { repo, ...snapshot });
    const fresh = await repositoryEvidence(store, repo, value.pulls, now, () => current, { authorizationOnly: true });
    if (!(await scope()).repos.has(repo)) return unavailable();
    if (!authorized()) return denied();
    return respond(200, { repo, ...projectSnapshot(value, now, page, fresh.byNumber) });
  } catch (error) {
    context?.error?.('[pr-governance] Snapshot unavailable.', error.name);
    return respond(503, { code: 'PR_GOVERNANCE_UNAVAILABLE', error: 'PR governance evidence is temporarily unavailable.' });
  }
}

app.http('prGovernance', {
  methods: ['GET'], authLevel: 'anonymous', route: 'super-master/work-orders/pr-governance', handler: handlePrGovernance,
});

module.exports = { handlePrGovernance };

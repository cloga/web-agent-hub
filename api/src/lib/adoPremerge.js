'use strict';

const { normalizeAdoPr } = require('./workOrderDeliveryEvidence');

const ADO_MCP_SERVERS = new Set(['ado', 'azure-devops']);
const MAX_CHECKS = 100;
const fullSha = (value) => typeof value === 'string' && /^[a-f\d]{40}$/i.test(value) ? value.toLowerCase() : '';

function hasAuthenticatedAdoMcp(host) {
  return host.capabilities?.adoReadonlyPrReview === true && Array.isArray(host.mcpServers)
    && host.mcpServers.some((server) => ADO_MCP_SERVERS.has(server.serverId)
      && server.authenticated === true && server.status === 'connected');
}

function checkKey(name) {
  return typeof name === 'string' && name.trim() === name && name.length <= 200 ? name.toLowerCase() : '';
}

function validateAdoReview(candidate, observation, baselineRef) {
  if (!candidate || candidate.provider !== 'ado' || observation?.provider !== 'ado'
    || observation.repo !== candidate.repo || observation.status !== 'active' || observation.isDraft !== false
    || observation.diffReviewed !== true || observation.requiredPoliciesReviewed !== true) return null;
  const identity = normalizeAdoPr(observation, candidate.repo);
  if (!identity || identity.headSha !== candidate.headSha || identity.prNumber !== candidate.prNumber) return null;

  const hasThreadReview = Object.hasOwn(observation, 'threadsReviewed') || Object.hasOwn(observation, 'unresolvedThreadCount');
  if (hasThreadReview && (observation.threadsReviewed !== true || observation.unresolvedThreadCount !== 0)) return null;

  const targetSha = fullSha(observation.targetSha);
  const mergeBaseSha = fullSha(observation.mergeBaseSha);
  const mergeSha = fullSha(observation.mergeSha);
  const targetRef = observation.targetRef;
  if (typeof targetRef !== 'string' || !/^refs\/heads\/[^\s\x00-\x1f\x7f]+$/.test(targetRef) || targetRef.length > 256
    || !targetSha || !mergeBaseSha || (observation.mergeSha != null && !mergeSha)) return null;
  const baseline = String(baselineRef || '').replace(/^(?:refs\/heads\/|(?:refs\/remotes\/)?origin\/)/, '');
  if (baseline && !/^[a-f\d]{7,40}$/i.test(baseline) && targetRef !== `refs/heads/${baseline}`) return null;

  // The verifier discovers required checks independently. Worker-provided names can only add requirements.
  const names = observation.requiredChecks;
  if (!Array.isArray(names) || !names.length || names.length > MAX_CHECKS) return null;
  const required = new Map(names.map((name) => [checkKey(name), name]));
  const claimed = candidate.requiredChecks || [];
  if (required.has('') || required.size !== names.length || claimed.some((name) => !required.has(checkKey(name)))
    || !Array.isArray(observation.checkRuns) || observation.checkRuns.length !== names.length) return null;
  const checkRuns = [];
  for (const run of observation.checkRuns) {
    const sourceSha = fullSha(run?.sourceSha);
    const key = checkKey(run?.name);
    const name = required.get(key);
    if (!required.delete(key) || !Number.isSafeInteger(run.id) || run.id < 1
      || run.status !== 'completed' || run.conclusion !== 'success'
      || !sourceSha || (sourceSha !== identity.headSha && sourceSha !== mergeSha)
      || (sourceSha !== identity.headSha && run.sourceRef !== `refs/pull/${identity.prNumber}/merge`)) return null;
    checkRuns.push({ name, id: run.id, sourceSha, status: 'completed', conclusion: 'success',
      ...(sourceSha !== identity.headSha ? { sourceRef: run.sourceRef } : {}) });
  }
  return {
    ...identity, status: 'active', isDraft: false, diffReviewed: true, requiredPoliciesReviewed: true,
    ...(hasThreadReview ? { threadsReviewed: true, unresolvedThreadCount: 0 } : {}),
    targetRef, targetSha, mergeBaseSha, ...(mergeSha ? { mergeSha } : {}), requiredChecks: names, checkRuns,
  };
}

module.exports = { hasAuthenticatedAdoMcp, validateAdoReview };

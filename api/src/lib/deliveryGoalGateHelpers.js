'use strict';

const { sha256Hex } = require('./auth');
const { LIVE_E2E_TRACKS } = require('./liveE2e');
const { PRODUCTION_TARGET, POST_MERGE_DEPLOY_SOURCE } = require('./postMergeDeployEvidence');
const { sanitizeId } = require('./protocol');
const { latestDeliveryAppend } = require('./workOrders');

const GOAL_GATE_SCHEMA_VERSION = 1;
const DOD_PROFILES = Object.freeze(['merge_only', 'cloud_deploy', 'host_rollout']);
const GOAL_GATE_NODES = Object.freeze([
  'registration',
  'ci_and_review',
  'merge',
  'deployment',
  'host_rollout',
  'deployment_probe',
  'independent_scenario',
  'settlement',
]);
const HOST_ADAPTER_TYPES = Object.freeze(['dsh', 'copilot-cli']);
const EVIDENCE_KINDS = Object.freeze([
  'deployment',
  'host_manifest',
  'host_effective_receipt',
  'host_rollout_authorization',
  'deployment_probe',
  'independent_scenario',
]);
const DEFAULT_RECHECK_INTERVAL_SEC = 300;
const MIN_RECHECK_INTERVAL_SEC = 30;
const MAX_RECHECK_INTERVAL_SEC = 86_400;
const MAX_RECEIPT_INDEX_PER_SCOPE = 25;

const FULL_SHA_RE = /^[a-f0-9]{40}$/i;
const HEX_64_RE = /^[a-f0-9]{64}$/i;
const HEX_DIGEST_RE = /^[a-f0-9]{12,64}$/i;
const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([\w.-]+))?(?:\+([\w.-]+))?$/;
const SAFE_ACTOR_RE = /^[\w.:@/-]{1,80}$/;
const SAFE_TARGET_RE = /^[\w.:/-]{1,80}$/;
const SAFE_RECEIPT_ID_RE = /^[\w.:-]{4,96}$/;

const DEFAULT_OWNERS = Object.freeze({
  registration: 'hub_owner',
  ci_and_review: 'implementer',
  merge: 'hub_owner',
  deployment: 'release_pipeline',
  host_rollout: 'host_operator',
  deployment_probe: 'release_pipeline',
  independent_scenario: 'independent_acceptor',
  settlement: 'hub_owner',
});

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function getHeader(request, name) {
  if (!request || !request.headers) return '';
  if (typeof request.headers.get === 'function') {
    return String(request.headers.get(name) || '');
  }
  const lower = name.toLowerCase();
  for (const [key, val] of Object.entries(request.headers)) {
    if (key.toLowerCase() === lower) return String(val || '');
  }
  return '';
}

function normalizeFullSha(value) {
  const raw = String(value || '').trim();
  if (!FULL_SHA_RE.test(raw) || /^0{40}$/.test(raw)) return '';
  return raw.toLowerCase();
}

function normalizeHex64(value) {
  const raw = String(value || '').trim();
  return HEX_64_RE.test(raw) ? raw.toLowerCase() : '';
}

function normalizeHexDigest(value) {
  const raw = String(value || '').trim();
  return HEX_DIGEST_RE.test(raw) ? raw.toLowerCase() : '';
}

function normalizeIsoTimestamp(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 48) return '';
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : '';
}

function normalizeText(value, maxLen = 240) {
  if (typeof value !== 'string') return '';
  return value.trim().replace(/\s+/g, ' ').slice(0, maxLen);
}

function normalizeActorId(value) {
  const raw = String(value || '').trim();
  return SAFE_ACTOR_RE.test(raw) ? raw : '';
}

function normalizeTarget(value) {
  const raw = String(value || '').trim();
  return SAFE_TARGET_RE.test(raw) ? raw : '';
}

function normalizeReceiptId(value) {
  const raw = String(value || '').trim();
  return SAFE_RECEIPT_ID_RE.test(raw) ? raw : '';
}

function validStrictId(value) {
  return typeof value === 'string' && value.length > 0 && sanitizeId(value) === value;
}

function parseSemver(raw) {
  const match = SEMVER_RE.exec(String(raw || '').trim());
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] || '',
    normalized: `${Number(match[1])}.${Number(match[2])}.${Number(match[3])}${match[4] ? `-${match[4]}` : ''}`,
  };
}

function compareSemver(left, right) {
  const a = parseSemver(left);
  const b = parseSemver(right);
  if (!a || !b) return null;
  for (const field of ['major', 'minor', 'patch']) {
    if (a[field] !== b[field]) return a[field] > b[field] ? 1 : -1;
  }
  if (a.prerelease === b.prerelease) return 0;
  if (!a.prerelease) return 1;
  if (!b.prerelease) return -1;
  const partsA = a.prerelease.split('.');
  const partsB = b.prerelease.split('.');
  const len = Math.max(partsA.length, partsB.length);
  for (let i = 0; i < len; i += 1) {
    if (i >= partsA.length) return -1;
    if (i >= partsB.length) return 1;
    const pa = partsA[i];
    const pb = partsB[i];
    if (pa === pb) continue;
    const na = /^\d+$/.test(pa);
    const nb = /^\d+$/.test(pb);
    if (na && nb) return Number(pa) > Number(pb) ? 1 : -1;
    if (na !== nb) return na ? -1 : 1;
    return pa > pb ? 1 : -1;
  }
  return 0;
}

function maxSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (pa && pb) return compareSemver(pa.normalized, pb.normalized) >= 0 ? pa.normalized : pb.normalized;
  return pa ? pa.normalized : (pb ? pb.normalized : '');
}

function canonicalJson(value, seen = new Set()) {
  if (value === null || typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (value === undefined) return 'null';
  if (typeof value !== 'object') throw new TypeError('Unsupported canonical JSON value.');
  if (seen.has(value)) throw new TypeError('Circular reference in canonical JSON.');
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return `[${value.map((item) => canonicalJson(item, seen)).join(',')}]`;
    }
    const keys = Object.keys(value)
      .filter((key) => value[key] !== undefined && key !== '__proto__' && key !== 'constructor' && key !== 'prototype')
      .sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key], seen)}`).join(',')}}`;
  } finally {
    seen.delete(value);
  }
}

function canonicalHash(value) {
  return sha256Hex(canonicalJson(value));
}

function computeScenarioDigest(scenario) {
  if (!isPlainObject(scenario)) return '';
  const payload = {
    scenarioId: String(scenario.scenarioId || ''),
    version: Number(scenario.version),
    title: String(scenario.title || ''),
    description: String(scenario.description || ''),
    targetProfile: String(scenario.targetProfile || ''),
    steps: Array.isArray(scenario.steps)
      ? scenario.steps.map((step) => ({
        id: String(step?.id || ''),
        action: String(step?.action || ''),
        target: String(step?.target || ''),
      }))
      : [],
    expectations: Array.isArray(scenario.expectations)
      ? scenario.expectations.map((exp) => ({
        id: String(exp?.id || ''),
        description: String(exp?.description || ''),
        required: exp?.required !== false,
      }))
      : [],
    registeredBy: String(scenario.registeredBy || ''),
  };
  return canonicalHash(payload);
}

function verifyScenarioIntegrity(scenario) {
  if (!isPlainObject(scenario)) return { valid: false, reason: 'scenario_missing' };
  if (!validStrictId(scenario.scenarioId)) return { valid: false, reason: 'invalid_scenario_id' };
  if (!Number.isSafeInteger(scenario.version) || scenario.version < 1) return { valid: false, reason: 'invalid_scenario_version' };
  if (!DOD_PROFILES.includes(scenario.targetProfile)) return { valid: false, reason: 'invalid_target_profile' };
  if (!normalizeText(scenario.title, 160)) return { valid: false, reason: 'missing_scenario_title' };
  if (!normalizeActorId(scenario.registeredBy)) return { valid: false, reason: 'missing_scenario_registrar' };
  if (!Array.isArray(scenario.steps) || scenario.steps.length === 0 || scenario.steps.length > 30) {
    return { valid: false, reason: 'invalid_scenario_steps' };
  }
  const stepIds = new Set();
  for (const step of scenario.steps) {
    if (!isPlainObject(step) || !validStrictId(step.id) || stepIds.has(step.id)
      || !normalizeText(step.action, 240) || !normalizeText(step.target, 160)) {
      return { valid: false, reason: 'invalid_scenario_step_entry' };
    }
    stepIds.add(step.id);
  }
  if (!Array.isArray(scenario.expectations) || scenario.expectations.length === 0 || scenario.expectations.length > 30) {
    return { valid: false, reason: 'invalid_scenario_expectations' };
  }
  const expIds = new Set();
  let requiredCount = 0;
  for (const exp of scenario.expectations) {
    if (!isPlainObject(exp) || !validStrictId(exp.id) || expIds.has(exp.id)
      || !normalizeText(exp.description, 240) || typeof exp.required !== 'boolean') {
      return { valid: false, reason: 'invalid_scenario_expectation_entry' };
    }
    expIds.add(exp.id);
    if (exp.required) requiredCount += 1;
  }
  if (requiredCount < 1) return { valid: false, reason: 'missing_required_expectation' };
  const storedDigest = normalizeHex64(scenario.digest);
  if (!storedDigest) return { valid: false, reason: 'missing_scenario_digest' };
  const computed = computeScenarioDigest(scenario);
  if (computed !== storedDigest) {
    return { valid: false, reason: 'scenario_digest_mismatch', expectedDigest: storedDigest, computedDigest: computed };
  }
  return { valid: true, digest: computed };
}

function resolveRecommendedVersions(override) {
  if (isPlainObject(override)) return override;
  return require('../functions/hosts').RECOMMENDED_ADAPTER_VERSIONS;
}

function resolveLatestDeliveryEvidence(workOrder = {}) {
  const latest = latestDeliveryAppend(workOrder.appends);
  if (latest) {
    return isPlainObject(latest.deliveryEvidence) ? latest.deliveryEvidence : null;
  }
  return isPlainObject(workOrder.deliveryEvidence) ? workOrder.deliveryEvidence : null;
}

function resolveTargetHostIdsForAdapter(adapter, hrCfg, hostMap, nodeMap) {
  const explicitHostIds = Array.isArray(hrCfg?.targetHostIds?.[adapter]) ? hrCfg.targetHostIds[adapter] : null;
  if (explicitHostIds && explicitHostIds.length > 0) return explicitHostIds;
  const discovered = new Set();
  for (const host of hostMap.values()) {
    if (host.adapterType === adapter && nodeMap.get(host.hostId)?.enabled !== false) {
      discovered.add(host.hostId);
    }
  }
  for (const node of nodeMap.values()) {
    if (node.adapterType === adapter && node.enabled !== false) {
      discovered.add(node.agentId);
    }
  }
  return [...discovered].sort();
}

function computeAdapterRestartRequirement(hrCfg, manifest, targetIds, hostMap) {
  let restartRequired = Boolean(
    hrCfg?.requiresHostRestart === true
    || manifest?.requiresHostRestart === true
    || manifest?.minShellVersionBump === true,
  );
  const minShellVersion = manifest?.minShellVersion ? (parseSemver(manifest.minShellVersion)?.normalized || '') : '';
  if (minShellVersion) {
    for (const hid of targetIds) {
      const liveHost = hostMap.get(hid);
      const currentShell = liveHost?.shellVersion ? (parseSemver(liveHost.shellVersion)?.normalized || '') : '';
      if (!currentShell || compareSemver(currentShell, minShellVersion) < 0) {
        restartRequired = true;
      }
    }
  }
  return { restartRequired, minShellVersion };
}

function buildProtocolProbeSnapshot({ roomId, workOrderId, slotValue }) {
  const payload = {
    runId: String(slotValue.runId || ''),
    hostId: String(slotValue.hostId || ''),
    track: String(slotValue.track || ''),
    dryRun: slotValue.dryRun === true,
    targetDeploymentCommit: normalizeFullSha(slotValue.targetDeploymentCommit || ''),
    adapterType: String(slotValue.adapterType || ''),
    adapterVersion: String(slotValue.adapterVersion || ''),
    receivedAt: normalizeIsoTimestamp(slotValue.receivedAt || ''),
    status: String(slotValue.status || ''),
  };
  return {
    ...payload,
    digest: canonicalHash({ roomId: String(roomId || ''), workOrderId: String(workOrderId || ''), ...payload }),
  };
}

function verifyProtocolProbeSnapshot(snapshot, { roomId, workOrderId, probeHostId, probeRunId, mergeCommitSha, deployedAt }) {
  if (!isPlainObject(snapshot)) return false;
  const storedDigest = normalizeHex64(snapshot.digest);
  if (!storedDigest) return false;
  if (snapshot.runId !== probeRunId || snapshot.hostId !== probeHostId || snapshot.track !== 'protocol_live'
    || snapshot.dryRun !== true || snapshot.status !== 'passed'
    || snapshot.targetDeploymentCommit !== mergeCommitSha) {
    return false;
  }
  const receivedAt = normalizeIsoTimestamp(snapshot.receivedAt || '');
  if (!receivedAt || !deployedAt || Date.parse(receivedAt) < Date.parse(deployedAt)) return false;
  const expected = buildProtocolProbeSnapshot({ roomId, workOrderId, slotValue: snapshot });
  return expected.digest === storedDigest;
}

function collectImplementerIdentities(workOrder = {}, dod = null) {
  const out = new Set();
  const add = (value) => {
    const clean = String(value || '').trim().toLowerCase();
    if (clean) out.add(clean);
  };
  add(workOrder.targetHostId);
  if (Array.isArray(workOrder.targetHostIds)) workOrder.targetHostIds.forEach(add);
  if (Array.isArray(workOrder.targets)) {
    for (const target of workOrder.targets) {
      if (typeof target === 'string') {
        add(target);
      } else if (isPlainObject(target)) {
        add(target.hostId);
        add(target.sessionId);
        add(target.execSessionId);
      }
    }
  }
  if (isPlainObject(workOrder.nodes)) {
    for (const [key, node] of Object.entries(workOrder.nodes)) {
      add(key);
      if (isPlainObject(node)) {
        add(node.hostId);
        add(node.execSessionId);
      }
    }
  }
  if (Array.isArray(workOrder.appends)) {
    for (const append of workOrder.appends) {
      if (!isPlainObject(append)) continue;
      add(append.targetHostId);
      add(append.hostId);
      add(append.execSessionId);
    }
  }
  if (isPlainObject(workOrder.mergeState)) add(workOrder.mergeState.hostId);
  if (Array.isArray(dod?.implementerIds)) dod.implementerIds.forEach(add);
  return out;
}

function extractDeclaredLiveTrack(workOrder = {}) {
  const latestDelivery = resolveLatestDeliveryEvidence(workOrder);
  const candidates = [
    workOrder.verificationPrecheck?.prReady?.live_e2e?.track,
    latestDelivery?.live_e2e?.track,
    workOrder.releaseStatus?.probeTrack,
  ];
  for (const track of candidates) {
    if (typeof track === 'string' && LIVE_E2E_TRACKS.includes(track)) return track;
  }
  return '';
}

function normalizeOwnerMap(raw) {
  const map = { ...DEFAULT_OWNERS };
  if (!isPlainObject(raw)) return map;
  for (const node of GOAL_GATE_NODES) {
    const candidate = normalizeActorId(raw[node]);
    if (candidate) map[node] = candidate;
  }
  return map;
}

function normalizeDodRegistration(body, workOrder, nowIso, registeredBy) {
  if (!isPlainObject(body)) return { error: 'Expected a JSON object for Goal Gate DoD registration.' };
  const profile = String(body.profile || '').trim();
  if (!DOD_PROFILES.includes(profile)) {
    return { error: `Unsupported DoD profile. Expected one of: ${DOD_PROFILES.join(', ')}.` };
  }
  const recheckRaw = body.recheckIntervalSec === undefined ? DEFAULT_RECHECK_INTERVAL_SEC : Number(body.recheckIntervalSec);
  if (!Number.isSafeInteger(recheckRaw) || recheckRaw < MIN_RECHECK_INTERVAL_SEC || recheckRaw > MAX_RECHECK_INTERVAL_SEC) {
    return { error: `recheckIntervalSec must be an integer between ${MIN_RECHECK_INTERVAL_SEC} and ${MAX_RECHECK_INTERVAL_SEC}.` };
  }
  const rawReasons = isPlainObject(body.notApplicableReasons) ? body.notApplicableReasons : {};
  const notApplicableReasons = {};
  for (const node of GOAL_GATE_NODES) {
    if (Object.hasOwn(rawReasons, node)) {
      const reason = normalizeText(rawReasons[node], 240);
      if (reason) notApplicableReasons[node] = reason;
    }
  }
  const requireScenario = profile === 'merge_only' ? body.requireScenario === true : true;
  const requiredNaNodes = profile === 'merge_only'
    ? ['deployment', 'host_rollout', 'deployment_probe', ...(requireScenario ? [] : ['independent_scenario'])]
    : profile === 'cloud_deploy'
      ? ['host_rollout']
      : [];
  for (const node of requiredNaNodes) {
    if (!notApplicableReasons[node] || notApplicableReasons[node].length < 5) {
      return {
        error: `DoD profile "${profile}" requires an auditable notApplicableReasons.${node} explanation (at least 5 characters).`,
      };
    }
  }

  const declaredTrack = extractDeclaredLiveTrack(workOrder);
  if (profile === 'merge_only' && declaredTrack && declaredTrack !== 'exempt') {
    return {
      status: 409,
      code: 'DOD_PROFILE_CONFLICTS_WITH_LIVE_E2E',
      error: `Cannot register merge_only DoD when bound PR declares live_e2e track "${declaredTrack}".`,
    };
  }

  const deploymentTarget = normalizeTarget(body.deploymentTarget || '');
  if (profile !== 'merge_only' && !deploymentTarget) {
    return { error: `DoD profile "${profile}" requires a valid deploymentTarget.` };
  }

  let hostRollout = null;
  if (profile === 'host_rollout') {
    const rawHr = isPlainObject(body.hostRollout) ? body.hostRollout : {};
    const rawNaAdapters = isPlainObject(rawHr.notApplicableAdapters) ? rawHr.notApplicableAdapters : {};
    const notApplicableAdapters = {};
    for (const adapter of HOST_ADAPTER_TYPES) {
      if (Object.hasOwn(rawNaAdapters, adapter)) {
        const reason = normalizeText(rawNaAdapters[adapter], 240);
        if (reason.length < 5) {
          return { error: `hostRollout.notApplicableAdapters.${adapter} requires an auditable reason (at least 5 characters).` };
        }
        notApplicableAdapters[adapter] = reason;
      }
    }
    const requestedAdapters = Array.isArray(rawHr.applicableAdapters)
      ? [...new Set(rawHr.applicableAdapters.map((item) => String(item || '').trim()))]
      : HOST_ADAPTER_TYPES.filter((adapter) => !notApplicableAdapters[adapter]);
    if (requestedAdapters.length === 0 || requestedAdapters.some((adapter) => !HOST_ADAPTER_TYPES.includes(adapter))) {
      return { error: 'hostRollout.applicableAdapters must contain at least one of: dsh, copilot-cli.' };
    }
    for (const adapter of HOST_ADAPTER_TYPES) {
      const isApplicable = requestedAdapters.includes(adapter);
      if (!isApplicable && !notApplicableAdapters[adapter]) {
        return { error: `Adapter "${adapter}" omitted from applicableAdapters must provide an auditable hostRollout.notApplicableAdapters.${adapter} reason.` };
      }
      if (isApplicable && notApplicableAdapters[adapter]) {
        return { error: `Adapter "${adapter}" cannot be both applicable and marked not_applicable.` };
      }
    }
    const requiredVersions = {};
    if (isPlainObject(rawHr.requiredVersions)) {
      for (const adapter of requestedAdapters) {
        if (Object.hasOwn(rawHr.requiredVersions, adapter) && rawHr.requiredVersions[adapter] !== '') {
          const parsed = parseSemver(rawHr.requiredVersions[adapter]);
          if (!parsed) return { error: `Invalid semver for hostRollout.requiredVersions.${adapter}.` };
          requiredVersions[adapter] = parsed.normalized;
        }
      }
    }
    const targetHostIds = {};
    if (isPlainObject(rawHr.targetHostIds)) {
      for (const adapter of requestedAdapters) {
        if (Object.hasOwn(rawHr.targetHostIds, adapter)) {
          if (!Array.isArray(rawHr.targetHostIds[adapter]) || rawHr.targetHostIds[adapter].length === 0
            || rawHr.targetHostIds[adapter].length > 20) {
            return { error: `hostRollout.targetHostIds.${adapter} must be a non-empty array of host IDs.` };
          }
          const ids = [];
          for (const rawId of rawHr.targetHostIds[adapter]) {
            if (!validStrictId(rawId)) return { error: `Invalid hostId in hostRollout.targetHostIds.${adapter}.` };
            if (!ids.includes(rawId)) ids.push(rawId);
          }
          targetHostIds[adapter] = ids;
        }
      }
    }
    hostRollout = {
      applicableAdapters: requestedAdapters,
      notApplicableAdapters,
      requiredVersions,
      targetHostIds,
      requiresHostRestart: rawHr.requiresHostRestart === true,
    };
  }

  const implementerIds = [];
  if (Array.isArray(body.implementerIds)) {
    for (const rawId of body.implementerIds.slice(0, 20)) {
      const id = normalizeActorId(rawId);
      if (!id) return { error: 'implementerIds must contain valid actor identifiers.' };
      if (!implementerIds.includes(id)) implementerIds.push(id);
    }
  }

  return {
    dod: {
      profile,
      requireScenario,
      ...(deploymentTarget ? { deploymentTarget } : {}),
      notApplicableReasons,
      ...(hostRollout ? { hostRollout } : {}),
      implementerIds,
      owners: normalizeOwnerMap(body.owners),
      recheckIntervalSec: recheckRaw,
      registeredBy,
      registeredAt: nowIso,
    },
  };
}

function emptyGoalGateState() {
  return {
    schemaVersion: GOAL_GATE_SCHEMA_VERSION,
    dod: null,
    scenario: null,
    scenarioHistory: [],
    evidence: {
      deployment: null,
      hostManifests: {},
      hostEffectiveReceipts: {},
      hostRolloutAuthorizations: {},
      deploymentProbe: null,
      scenarioExecution: null,
    },
    syntheticRuns: [],
    receiptIndex: {},
    rejectedEvidence: [],
    settlement: { status: 'unsettled' },
    tracking: {
      overallStatus: 'pending',
      settled: false,
      missingItems: [],
      owner: DEFAULT_OWNERS.registration,
      nextAction: 'register_goal_gate',
      nextCheckAt: '',
      evaluatedAt: '',
    },
    history: [],
  };
}

function ensureGoalGateState(raw) {
  const base = emptyGoalGateState();
  if (!isPlainObject(raw)) return base;
  return {
    ...base,
    ...raw,
    schemaVersion: GOAL_GATE_SCHEMA_VERSION,
    evidence: {
      ...base.evidence,
      ...(isPlainObject(raw.evidence) ? raw.evidence : {}),
      hostManifests: isPlainObject(raw.evidence?.hostManifests) ? { ...raw.evidence.hostManifests } : {},
      hostEffectiveReceipts: isPlainObject(raw.evidence?.hostEffectiveReceipts) ? { ...raw.evidence.hostEffectiveReceipts } : {},
      hostRolloutAuthorizations: isPlainObject(raw.evidence?.hostRolloutAuthorizations) ? { ...raw.evidence.hostRolloutAuthorizations } : {},
    },
    scenarioHistory: Array.isArray(raw.scenarioHistory) ? [...raw.scenarioHistory] : [],
    syntheticRuns: Array.isArray(raw.syntheticRuns) ? [...raw.syntheticRuns] : [],
    receiptIndex: isPlainObject(raw.receiptIndex) ? { ...raw.receiptIndex } : {},
    rejectedEvidence: Array.isArray(raw.rejectedEvidence) ? [...raw.rejectedEvidence] : [],
    settlement: isPlainObject(raw.settlement) ? { ...raw.settlement } : { status: 'unsettled' },
    tracking: isPlainObject(raw.tracking) ? { ...raw.tracking } : base.tracking,
    history: Array.isArray(raw.history) ? [...raw.history] : [],
  };
}

function appendBounded(list, item, max) {
  const next = Array.isArray(list) ? [...list, item] : [item];
  return next.length > max ? next.slice(next.length - max) : next;
}

function recordReceiptIndex(index, receiptId, entry) {
  const next = { ...(isPlainObject(index) ? index : {}) };
  const scope = String(entry?.scope || entry?.kind || 'default');
  next[receiptId] = { ...entry, scope };
  const scopedKeys = Object.keys(next).filter((key) => String(next[key]?.scope || next[key]?.kind || 'default') === scope);
  if (scopedKeys.length > MAX_RECEIPT_INDEX_PER_SCOPE) {
    scopedKeys.sort((a, b) => String(next[a]?.at || '').localeCompare(String(next[b]?.at || '')));
    for (const staleKey of scopedKeys.slice(0, scopedKeys.length - MAX_RECEIPT_INDEX_PER_SCOPE)) {
      delete next[staleKey];
    }
  }
  return next;
}

function deploymentEvidence(state, ledger, releaseStatus) {
  const recorded = state.evidence.deployment;
  if (recorded?.status === 'confirmed' || state.dod?.deploymentTarget !== PRODUCTION_TARGET) return recorded;
  const observation = releaseStatus?.deployed;
  if (observation?.source !== POST_MERGE_DEPLOY_SOURCE || observation.mergeCommitSha !== ledger.mergeCommitSha) return recorded;
  const deployedCommitSha = normalizeFullSha(observation.sha);
  const deployedAt = normalizeIsoTimestamp(observation.verifiedAt);
  if (!deployedCommitSha || !deployedAt) return recorded;
  const coversMerge = observation.comparison === 'identical' && deployedCommitSha === ledger.mergeCommitSha
    || observation.comparison === 'ahead' && deployedCommitSha !== ledger.mergeCommitSha;
  if (!(observation.status === 'confirmed' && coversMerge) && observation.status !== 'failed') return recorded;
  return {
    status: observation.status, coversMerge, deployedCommitSha, deployedAt, deploymentTarget: PRODUCTION_TARGET,
    source: POST_MERGE_DEPLOY_SOURCE,
    environmentKind: 'authorized_live', version: observation.version, manifestSha256: observation.sha256,
  };
}

function deploymentMatchesMerge(dep, ledger) {
  return Boolean(dep?.status === 'confirmed' && (dep.deployedCommitSha === ledger.mergeCommitSha || dep.coversMerge === true));
}

function hostReleaseBinding(dep, ledger, release, adapter) {
  if (dep?.source === POST_MERGE_DEPLOY_SOURCE && deploymentMatchesMerge(dep, ledger)) {
    const rollout = release?.adapterRollout;
    const artifact = rollout?.source === POST_MERGE_DEPLOY_SOURCE && rollout.deployedCommitSha === dep.deployedCommitSha
      ? rollout.targets?.[adapter] : null;
    return { artifact, commitSha: artifact?.commitSha || '', deployedCommitSha: dep.deployedCommitSha };
  }
  return { artifact: null, commitSha: ledger.mergeCommitSha, deployedCommitSha: ledger.mergeCommitSha };
}

function hostManifestMatches(manifest, binding) {
  if (!binding.commitSha || manifest.commitSha !== binding.commitSha) return false;
  if (!binding.artifact) return true;
  return manifest.version === parseSemver(binding.artifact.version)?.normalized && manifest.sha256 === binding.artifact.sha256
    && (!binding.artifact.minShellVersion
      || [0, 1].includes(compareSemver(manifest.minShellVersion, binding.artifact.minShellVersion)));
}

module.exports = {
  GOAL_GATE_SCHEMA_VERSION,
  DOD_PROFILES,
  GOAL_GATE_NODES,
  HOST_ADAPTER_TYPES,
  EVIDENCE_KINDS,
  DEFAULT_RECHECK_INTERVAL_SEC,
  MIN_RECHECK_INTERVAL_SEC,
  MAX_RECHECK_INTERVAL_SEC,
  MAX_RECEIPT_INDEX_PER_SCOPE,
  DEFAULT_OWNERS,
  isPlainObject,
  getHeader,
  normalizeFullSha,
  normalizeHex64,
  normalizeHexDigest,
  normalizeIsoTimestamp,
  normalizeText,
  normalizeActorId,
  normalizeTarget,
  normalizeReceiptId,
  validStrictId,
  parseSemver,
  compareSemver,
  maxSemver,
  canonicalJson,
  canonicalHash,
  computeScenarioDigest,
  verifyScenarioIntegrity,
  resolveRecommendedVersions,
  resolveLatestDeliveryEvidence,
  resolveTargetHostIdsForAdapter,
  computeAdapterRestartRequirement,
  buildProtocolProbeSnapshot,
  verifyProtocolProbeSnapshot,
  collectImplementerIdentities,
  extractDeclaredLiveTrack,
  normalizeOwnerMap,
  normalizeDodRegistration,
  emptyGoalGateState,
  ensureGoalGateState,
  appendBounded,
  recordReceiptIndex,
  deploymentEvidence,
  deploymentMatchesMerge,
  hostReleaseBinding,
  hostManifestMatches,
};

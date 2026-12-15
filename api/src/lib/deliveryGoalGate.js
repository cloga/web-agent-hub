'use strict';

const crypto = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const {
  authenticateHostRequestAsync,
  authenticateMemberRequest,
  sha256Hex,
  verifySecret,
} = require('./auth');
const { normalizeRepo } = require('./githubAuth');
const { PREMERGE_REQUIRED_CHECKS } = require('./githubIssueEvidence');
const { normalizeHostCapacity } = require('./hostCapacity');
const { LIVE_E2E_TRACKS, mergedReleaseFields, projectLiveRelease } = require('./liveE2e');
const { PRODUCTION_TARGET, POST_MERGE_DEPLOY_SOURCE } = require('./postMergeDeployEvidence');
const { ROLES, sanitizeId } = require('./protocol');
const { getStore } = require('./store');
const { normalizeReleaseStatus } = require('./workOrderInbox');
const { deliveryAppends, latestDeliveryAppend } = require('./workOrders');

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
const MAX_CLOCK_SKEW_MS = 60_000;
const MAX_HISTORY_ENTRIES = 30;
const MAX_REJECTED_ENTRIES = 20;
const MAX_RECEIPT_INDEX_PER_SCOPE = 25;
const MAX_SCENARIO_HISTORY_ENTRIES = 10;
const MAX_SYNTHETIC_RUN_ENTRIES = 12;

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

const reply = (status, jsonBody) => ({
  status,
  headers: { 'Cache-Control': 'no-store' },
  jsonBody,
});

const errorReply = (status, code, error, extra = {}) => reply(status, {
  ok: false,
  code,
  error,
  ...extra,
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

function extractLedgerPremergeAndMerge(workOrder = {}) {
  const precheck = isPlainObject(workOrder.verificationPrecheck) ? workOrder.verificationPrecheck : null;
  const prReady = isPlainObject(precheck?.prReady) ? precheck.prReady : null;
  const gh = isPlainObject(precheck?.githubVerification) ? precheck.githubVerification : null;
  const merge = isPlainObject(workOrder.mergeState) ? workOrder.mergeState : null;
  const delivery = resolveLatestDeliveryEvidence(workOrder);
  const expectedDeliveryKey = `${Number(workOrder.batchAttempt || 1)}:${deliveryAppends(workOrder.appends).length}`;
  const releaseNormalized = normalizeReleaseStatus(workOrder);
  const releaseProjected = projectLiveRelease(workOrder.releaseStatus);

  const boundRepo = normalizeRepo(
    workOrder.configSnapshot?.projectRepo?.repo
    || workOrder.projectRepo?.repo
    || prReady?.repo
    || merge?.repo
    || delivery?.repo
    || '',
  );
  const prNumberRaw = Number(prReady?.prNumber || merge?.prNumber || delivery?.prNumber || 0);
  const prNumber = Number.isSafeInteger(prNumberRaw) && prNumberRaw > 0 ? prNumberRaw : 0;
  const prHeadSha = normalizeFullSha(prReady?.headSha || merge?.headSha || workOrder.headSha || delivery?.headSha || '');
  const riskTierRaw = String(prReady?.riskTier || merge?.riskTier || workOrder.riskTier || delivery?.riskTier || '').trim().toUpperCase();
  const riskTier = ['L1', 'L2', 'L3'].includes(riskTierRaw) ? riskTierRaw : '';

  const requiredChecksPassed = Boolean(
    precheck?.passed === true
    && precheck.inFlight !== true
    && (!precheck.deliveryKey || precheck.deliveryKey === expectedDeliveryKey)
    && prReady && gh
    && gh.status === 'passed'
    && Number.isSafeInteger(gh.runId) && gh.runId > 0
    && normalizeRepo(prReady.repo) === boundRepo
    && normalizeRepo(gh.repo) === boundRepo
    && Number(prReady.prNumber) === prNumber && Number(gh.prNumber) === prNumber
    && normalizeFullSha(prReady.headSha) === prHeadSha
    && normalizeFullSha(gh.headSha) === prHeadSha
    && (!workOrder.headSha || normalizeFullSha(workOrder.headSha) === prHeadSha)
    && (!delivery?.headSha || normalizeFullSha(delivery.headSha) === prHeadSha)
    && Array.isArray(gh.checkRuns)
    && PREMERGE_REQUIRED_CHECKS.every((name) => gh.checkRuns.some((check) => (
      check?.name === name
      && normalizeFullSha(check.headSha) === prHeadSha
      && check.status === 'completed'
      && check.conclusion === 'success'
    ))),
  );

  const dispatchedAt = normalizeIsoTimestamp(merge?.dispatchedAt || '');
  const history = Array.isArray(workOrder.verificationHistory) ? workOrder.verificationHistory : [];
  const latestReview = history.at(-1);
  const latestReviewAt = normalizeIsoTimestamp(latestReview?.at || '');
  const matchingCritic = Boolean(
    isPlainObject(latestReview)
    && latestReview.verdict === 'verified'
    && latestReview.isolatedVerifier === true
    && latestReview.stage1ShortCircuit !== true
    && normalizeFullSha(latestReview.reviewedSha) === prHeadSha
    && (!workOrder.verificationRunId || latestReview.verificationRunId === workOrder.verificationRunId)
    && (!dispatchedAt || (latestReviewAt && Date.parse(latestReviewAt) <= Date.parse(dispatchedAt))),
  );
  const mergeReviewAligned = !merge || (
    merge.reviewerVerified === true
    && normalizeFullSha(merge.reviewedHeadSha) === prHeadSha
  );
  const independentCriticPassed = Boolean(prHeadSha && matchingCritic && mergeReviewAligned);

  const l3ApprovalRequired = Boolean(
    riskTier === 'L3'
    || prReady?.requiresHumanApproval === true
    || delivery?.requiresHumanApproval === true
    || workOrder.pendingHumanApproval === true
    || workOrder.pendingApproval === true
    || Boolean(merge?.approvedHeadSha),
  );
  const approvedHeadSha = normalizeFullSha(workOrder.approvedHeadSha || '');
  const mergeApprovedHeadSha = normalizeFullSha(merge?.approvedHeadSha || '');
  const humanApprovedAt = normalizeIsoTimestamp(workOrder.humanApprovedAt || '');
  const l3ApprovalSatisfied = !l3ApprovalRequired || Boolean(
    !workOrder.pendingHumanApproval
    && !workOrder.pendingApproval
    && prHeadSha
    && approvedHeadSha === prHeadSha
    && (!merge || mergeApprovedHeadSha === prHeadSha)
    && humanApprovedAt
    && (!dispatchedAt || Date.parse(humanApprovedAt) <= Date.parse(dispatchedAt)),
  );

  const mergeCommitSha = normalizeFullSha(merge?.mergeCommitSha || '');
  const releaseMergedSha = normalizeFullSha(releaseNormalized.merged?.sha || '');
  const mergedAt = normalizeIsoTimestamp(merge?.mergedAt || releaseNormalized.merged?.verifiedAt || '');
  const mergeConfirmedInState = Boolean(
    merge
    && merge.status === 'merged'
    && normalizeRepo(merge.repo) === boundRepo
    && Number(merge.prNumber) === prNumber
    && normalizeFullSha(merge.headSha) === prHeadSha
    && mergeCommitSha
    && mergedAt,
  );
  const releaseMergedConfirmed = Boolean(
    releaseNormalized.merged?.status === 'confirmed'
    && releaseMergedSha
    && (!mergeCommitSha || releaseMergedSha === mergeCommitSha),
  );
  const mergeConsistent = mergeConfirmedInState && releaseMergedConfirmed;

  return {
    repo: boundRepo,
    prNumber,
    prHeadSha,
    riskTier,
    declaredTrack: extractDeclaredLiveTrack(workOrder),
    docsTestsOnlyVerified: gh?.docsTestsOnly === true,
    requiredChecksPassed,
    independentCriticPassed,
    l3ApprovalRequired,
    l3ApprovedHeadSha: approvedHeadSha,
    l3ApprovalSatisfied,
    mergeStatus: String(merge?.status || 'unconfirmed'),
    mergeCommitSha: mergeConsistent ? mergeCommitSha : '',
    observedMergeSha: mergeCommitSha || releaseMergedSha,
    mergedAt: mergeConsistent ? mergedAt : '',
    mergeConfirmedInState,
    releaseMergedConfirmed,
    mergeConsistent,
    releaseNormalized,
    releaseProjected,
  };
}

function evaluateDeliveryGoalGate({
  workOrder,
  hosts = [],
  agentNodes = [],
  protocolProbes = {},
  recommendedVersions,
  nowMs = Date.now(),
} = {}) {
  const nowIso = new Date(nowMs).toISOString();
  const state = ensureGoalGateState(workOrder?.goalGate);
  const dod = state.dod;
  const owners = normalizeOwnerMap(dod?.owners);
  const recheckSec = Number.isSafeInteger(dod?.recheckIntervalSec) ? dod.recheckIntervalSec : DEFAULT_RECHECK_INTERVAL_SEC;
  const defaultNextCheckAt = new Date(nowMs + recheckSec * 1000).toISOString();
  const makeMissing = (node, code, message, nextAction, ownerOverride = '') => ({
    code,
    node,
    message,
    owner: ownerOverride || owners[node] || DEFAULT_OWNERS[node],
    nextAction,
    nextCheckAt: defaultNextCheckAt,
  });

  const ledger = extractLedgerPremergeAndMerge(workOrder);
  const implementers = collectImplementerIdentities(workOrder, dod);
  const workOrderInactive = Boolean(
    workOrder?.stoppedAt
    || workOrder?.verificationStatus === 'stopped'
    || workOrder?.supersededBy
    || workOrder?.supersededByWorkOrderId
    || workOrder?.cancelledAt
    || workOrder?.revokedAt,
  );
  const workOrderStillRunning = Boolean(
    ['running', 'queued', 'preparing', 'retrying', 'reworking', 'verifying'].includes(String(workOrder?.status || '').toLowerCase())
    || workOrder?.verificationReworkPending === true
    || (Array.isArray(workOrder?.appends) && workOrder.appends.some((append) => ['queued', 'running', 'retrying'].includes(append?.status))),
  );

  const nodes = {};

  // 1. Registration node
  if (!dod || !DOD_PROFILES.includes(dod.profile)) {
    const missing = [makeMissing('registration', 'GOAL_GATE_DOD_NOT_REGISTERED', 'Goal Gate DoD profile has not been registered.', 'register_goal_gate')];
    nodes.registration = {
      status: 'pending',
      applicable: true,
      notApplicableReason: '',
      summary: 'DoD profile not registered.',
      missingItems: missing,
      evidenceRef: null,
    };
  } else {
    const regMissing = [];
    if (workOrderInactive) {
      regMissing.push(makeMissing('registration', 'WORK_ORDER_INACTIVE_OR_SUPERSEDED', 'Work order is stopped, cancelled, revoked, or superseded.', 'inspect_work_order_lifecycle'));
    }
    if (workOrderStillRunning) {
      regMissing.push(makeMissing('registration', 'WORK_ORDER_STILL_ACTIVE', 'Work order still has active execution, appends, or rework in flight.', 'wait_for_work_order_completion'));
    }
    if (dod.profile === 'merge_only' && ledger.declaredTrack && ledger.declaredTrack !== 'exempt') {
      regMissing.push(makeMissing(
        'registration',
        'DOD_PROFILE_CONFLICTS_WITH_LIVE_E2E',
        `DoD profile merge_only conflicts with declared live_e2e track "${ledger.declaredTrack}".`,
        'update_dod_profile',
      ));
    }
    if (dod.profile === 'merge_only' && ledger.declaredTrack === 'exempt' && !ledger.docsTestsOnlyVerified) {
      regMissing.push(makeMissing(
        'registration',
        'EXEMPT_TRACK_UNVERIFIED',
        'Declared live_e2e track "exempt" requires independent GitHub docs/tests-only verification.',
        'verify_exempt_pr_diff',
      ));
    }
    const naChecks = dod.profile === 'merge_only'
      ? ['deployment', 'host_rollout', 'deployment_probe', ...(dod.requireScenario || state.scenario ? [] : ['independent_scenario'])]
      : dod.profile === 'cloud_deploy'
        ? ['host_rollout']
        : [];
    for (const naNode of naChecks) {
      if (!normalizeText(dod.notApplicableReasons?.[naNode], 240)) {
        regMissing.push(makeMissing(
          'registration',
          'MISSING_NOT_APPLICABLE_REASON',
          `Missing auditable not_applicable reason for node "${naNode}".`,
          'update_dod_profile',
        ));
      }
    }
    nodes.registration = {
      status: regMissing.length ? 'blocked' : 'passed',
      applicable: true,
      notApplicableReason: '',
      summary: regMissing.length ? regMissing[0].message : `Registered DoD profile "${dod.profile}".`,
      missingItems: regMissing,
      evidenceRef: {
        profile: dod.profile,
        ...(dod.deploymentTarget ? { deploymentTarget: dod.deploymentTarget } : {}),
        registeredBy: dod.registeredBy,
        registeredAt: dod.registeredAt,
      },
    };
  }

  // 2. Pre-merge exact-head CI, independent Critic & L3 approval node
  const ciMissing = [];
  if (!ledger.repo || !ledger.prNumber || !ledger.prHeadSha) {
    ciMissing.push(makeMissing('ci_and_review', 'PR_BINDING_MISSING', 'Bound repository, PR number, and full 40-char PR head SHA are required.', 'verify_pr_binding'));
  } else {
    if (!ledger.requiredChecksPassed) {
      ciMissing.push(makeMissing('ci_and_review', 'EXACT_HEAD_CI_UNVERIFIED', `All ${PREMERGE_REQUIRED_CHECKS.length} required GitHub CI checks must succeed on exact PR head ${ledger.prHeadSha}.`, 'wait_for_pr_ci'));
    }
    if (!ledger.independentCriticPassed) {
      ciMissing.push(makeMissing('ci_and_review', 'INDEPENDENT_CRITIC_REQUIRED', `Independent isolated Critic VERDICT: PASS is required for exact PR head ${ledger.prHeadSha}.`, 'run_independent_critic'));
    }
    if (!ledger.l3ApprovalSatisfied) {
      ciMissing.push(makeMissing('ci_and_review', 'L3_HUMAN_APPROVAL_REQUIRED', `Explicit owner L3 approval bound to approvedHeadSha ${ledger.prHeadSha} is required before merge and settlement.`, 'obtain_l3_approval', 'hub_owner'));
    }
  }
  nodes.ci_and_review = {
    status: ciMissing.length ? (ledger.l3ApprovalRequired && !ledger.l3ApprovalSatisfied ? 'blocked' : 'pending') : 'passed',
    applicable: true,
    notApplicableReason: '',
    summary: ciMissing.length ? ciMissing[0].message : `Verified CI, independent Critic, and risk-tier safeguards on PR #${ledger.prNumber} (${ledger.prHeadSha.slice(0, 12)}).`,
    missingItems: ciMissing,
    evidenceRef: ledger.prHeadSha ? {
      repo: ledger.repo,
      prNumber: ledger.prNumber,
      prHeadSha: ledger.prHeadSha,
      riskTier: ledger.riskTier || 'unknown',
      l3ApprovalRequired: ledger.l3ApprovalRequired,
      l3ApprovalSatisfied: ledger.l3ApprovalSatisfied,
    } : null,
  };

  // 3. Controlled Merge node
  const mergeMissing = [];
  if (nodes.ci_and_review.status !== 'passed') {
    mergeMissing.push(makeMissing('merge', 'UPSTREAM_CI_REVIEW_NOT_PASSED', 'Merge node cannot pass before exact-head CI, independent Critic, and L3 approval pass.', 'complete_premerge_gates'));
  } else if (!ledger.mergeConsistent) {
    if (ledger.mergeConfirmedInState !== ledger.releaseMergedConfirmed) {
      mergeMissing.push(makeMissing('merge', 'MERGE_EVIDENCE_INCONSISTENT', 'mergeState and releaseStatus.merged disagree or lack confirmed merge commit SHA.', 'reconcile_merge_evidence'));
    } else {
      mergeMissing.push(makeMissing('merge', 'MERGE_NOT_CONFIRMED', `PR #${ledger.prNumber} merge is not confirmed in server ledger (status: ${ledger.mergeStatus}).`, 'reconcile_merge_evidence'));
    }
  }
  nodes.merge = {
    status: mergeMissing.length ? (mergeMissing.some((m) => m.code === 'MERGE_EVIDENCE_INCONSISTENT') ? 'blocked' : 'pending') : 'passed',
    applicable: true,
    notApplicableReason: '',
    summary: mergeMissing.length ? mergeMissing[0].message : `Confirmed merge commit ${ledger.mergeCommitSha.slice(0, 12)} for PR #${ledger.prNumber}.`,
    missingItems: mergeMissing,
    evidenceRef: ledger.mergeCommitSha ? {
      prNumber: ledger.prNumber,
      prHeadSha: ledger.prHeadSha,
      mergeCommitSha: ledger.mergeCommitSha,
      mergedAt: ledger.mergedAt,
    } : null,
  };

  // 4. Deployment node
  const deployApplicable = Boolean(dod && dod.profile !== 'merge_only');
  const dep = deploymentEvidence(state, ledger, workOrder?.releaseStatus);
  if (!dod) {
    nodes.deployment = {
      status: 'pending',
      applicable: true,
      notApplicableReason: '',
      summary: 'Awaiting DoD registration.',
      missingItems: [makeMissing('deployment', 'GOAL_GATE_DOD_NOT_REGISTERED', 'Register DoD before evaluating deployment.', 'register_goal_gate')],
      evidenceRef: null,
    };
  } else if (!deployApplicable) {
    nodes.deployment = {
      status: 'not_applicable',
      applicable: false,
      notApplicableReason: dod.notApplicableReasons.deployment || '',
      summary: `Not applicable (${dod.notApplicableReasons.deployment || 'merge_only'}).`,
      missingItems: [],
      evidenceRef: null,
    };
  } else {
    const depMissing = [];
    if (nodes.merge.status !== 'passed') {
      depMissing.push(makeMissing('deployment', 'WAITING_FOR_CONFIRMED_MERGE', 'Deployment verification requires a confirmed merge commit SHA.', 'reconcile_merge_evidence'));
    } else if (!dep) {
      depMissing.push(makeMissing('deployment', 'DEPLOYMENT_NOT_TRIGGERED', `Merge commit ${ledger.mergeCommitSha.slice(0, 12)} is confirmed, but no deployment manifest evidence has been recorded for target "${dod.deploymentTarget}".`, 'wait_for_deploy_manifest'));
    } else if (dep.status === 'failed') {
      depMissing.push(makeMissing('deployment', 'PRODUCTION_UPLOAD_FAILED', 'A verified production upload for this merge failed.', 'investigate_failed_deployment'));
    } else if (dep.status !== 'confirmed') {
      depMissing.push(makeMissing('deployment', 'DEPLOYMENT_WORKFLOW_ONLY_NOT_CONFIRMED', `Deployment status is "${dep.status}"; workflow trigger alone is not verified deployment evidence.`, 'wait_for_deploy_manifest'));
    } else {
      if (dep.synthetic === true || dep.environmentKind !== 'authorized_live') {
        depMissing.push(makeMissing('deployment', 'SYNTHETIC_DEPLOYMENT_NOT_LIVE', 'Synthetic or non-live deployment evidence cannot satisfy an authorized live deployment target.', 'record_live_deployment'));
      }
      if (!deploymentMatchesMerge(dep, ledger)) {
        const confusedWithHead = dep.deployedCommitSha === ledger.prHeadSha && ledger.prHeadSha !== ledger.mergeCommitSha;
        depMissing.push(makeMissing(
          'deployment',
          'DEPLOYMENT_SHA_MISMATCH',
          confusedWithHead
            ? `Deployment SHA ${dep.deployedCommitSha.slice(0, 12)} matches PR head instead of confirmed merge commit ${ledger.mergeCommitSha.slice(0, 12)}.`
            : `Deployment SHA ${String(dep.deployedCommitSha || 'missing').slice(0, 12)} does not match confirmed merge commit ${ledger.mergeCommitSha.slice(0, 12)}.`,
          'reconcile_deploy_sha',
        ));
      }
      if (dod.deploymentTarget && dep.deploymentTarget !== dod.deploymentTarget) {
        depMissing.push(makeMissing('deployment', 'DEPLOYMENT_TARGET_MISMATCH', `Deployment target "${dep.deploymentTarget}" does not match DoD target "${dod.deploymentTarget}".`, 'reconcile_deploy_target'));
      }
      if (!dep.deployedAt || Date.parse(dep.deployedAt) < Date.parse(ledger.mergedAt)) {
        depMissing.push(makeMissing('deployment', 'STALE_DEPLOYMENT_TIMESTAMP', 'Deployment timestamp precedes confirmed merge timestamp (possible stale replay).', 'wait_for_deploy_manifest'));
      }
      if (!dep.manifestSha256 && !dep.version) {
        depMissing.push(makeMissing('deployment', 'DEPLOYMENT_MANIFEST_METADATA_MISSING', 'Deployment evidence must include manifest digest or version.', 'wait_for_deploy_manifest'));
      }
      if (ledger.releaseProjected.stage && ledger.releaseProjected.stage !== 'merged'
        && ledger.releaseProjected.deployedCommit !== dep.deployedCommitSha) {
        depMissing.push(makeMissing('deployment', 'RELEASE_LEDGER_DEPLOY_SHA_MISMATCH', 'workOrder.releaseStatus.deployedCommit does not match the verified deployment SHA.', 'reconcile_deploy_sha'));
      }
    }
    const failed = depMissing.some((m) => [
      'DEPLOYMENT_SHA_MISMATCH', 'DEPLOYMENT_TARGET_MISMATCH', 'STALE_DEPLOYMENT_TIMESTAMP',
      'SYNTHETIC_DEPLOYMENT_NOT_LIVE', 'RELEASE_LEDGER_DEPLOY_SHA_MISMATCH', 'PRODUCTION_UPLOAD_FAILED',
    ].includes(m.code));
    nodes.deployment = {
      status: depMissing.length ? (failed ? 'failed' : 'pending') : 'passed',
      applicable: true,
      notApplicableReason: '',
      summary: depMissing.length ? depMissing[0].message : `Verified deployment ${dep.deployedCommitSha.slice(0, 12)} on "${dep.deploymentTarget}".`,
      missingItems: depMissing,
      evidenceRef: dep ? {
        deploymentTarget: dep.deploymentTarget,
        deployedCommitSha: dep.deployedCommitSha,
        version: dep.version || '',
        manifestSha256: dep.manifestSha256 || '',
        deployedAt: dep.deployedAt || '',
        status: dep.status,
      } : null,
    };
  }

  // 5. Host Rollout node (DSH + Copilot)
  const hostRolloutApplicable = Boolean(dod && dod.profile === 'host_rollout');
  const hostMap = new Map((Array.isArray(hosts) ? hosts : []).filter((h) => h?.hostId).map((h) => [h.hostId, h]));
  const nodeMap = new Map((Array.isArray(agentNodes) ? agentNodes : []).filter((n) => n?.agentId).map((n) => [n.agentId, n]));
  const recVersions = hostRolloutApplicable ? resolveRecommendedVersions(recommendedVersions) : {};
  const hostVersionsAudit = {};
  let activeTurnsBlocking = false;
  let hostRestartAuthRequired = false;
  let hostRestartAuthSatisfied = true;

  if (!dod) {
    nodes.host_rollout = {
      status: 'pending',
      applicable: false,
      notApplicableReason: '',
      summary: 'Awaiting DoD registration.',
      missingItems: [],
      evidenceRef: null,
    };
  } else if (!hostRolloutApplicable) {
    nodes.host_rollout = {
      status: 'not_applicable',
      applicable: false,
      notApplicableReason: dod.notApplicableReasons.host_rollout || '',
      summary: `Not applicable (${dod.notApplicableReasons.host_rollout || dod.profile}).`,
      missingItems: [],
      evidenceRef: null,
    };
  } else {
    const hrMissing = [];
    const hrCfg = dod.hostRollout;
    for (const adapter of HOST_ADAPTER_TYPES) {
      const isApplicable = hrCfg.applicableAdapters.includes(adapter);
      if (!isApplicable) {
        hostVersionsAudit[adapter] = {
          applicable: false,
          notApplicableReason: hrCfg.notApplicableAdapters?.[adapter] || '',
          converged: true,
          runningVersions: [],
        };
        continue;
      }
      const recommendedVersion = parseSemver(recVersions?.[adapter])?.normalized || '';
      const requiredVersion = maxSemver(recommendedVersion, hrCfg.requiredVersions?.[adapter] || '');
      const manifest = state.evidence.hostManifests?.[adapter] || null;
      const binding = hostReleaseBinding(dep, ledger, workOrder.releaseStatus, adapter);
      const adapterMissing = [];

      if (!requiredVersion) {
        adapterMissing.push(makeMissing('host_rollout', `HOST_RECOMMENDED_VERSION_MISSING_${adapter}`, `Missing recommended version baseline for adapter "${adapter}".`, 'check_recommended_versions'));
      }
      if (nodes.merge.status !== 'passed' || nodes.deployment.status !== 'passed') {
        adapterMissing.push(makeMissing('host_rollout', `HOST_WAITING_FOR_DEPLOY_${adapter}`, `Host rollout for "${adapter}" waits for confirmed merge and deployment.`, 'wait_for_deploy_manifest'));
      }

      let manifestValid = false;
      if (nodes.merge.status === 'passed') {
        if (!manifest) {
          adapterMissing.push(makeMissing('host_rollout', `HOST_MANIFEST_MISSING_${adapter}`, `Release manifest for "${adapter}" has not been recorded for commit ${ledger.mergeCommitSha.slice(0, 12)}.`, 'publish_host_manifest', 'release_pipeline'));
        } else {
          const mIssues = [];
          if (manifest.synthetic === true) mIssues.push(`SYNTHETIC_HOST_MANIFEST_${adapter}`);
          if (!hostManifestMatches(manifest, binding)) mIssues.push(`HOST_MANIFEST_SHA_MISMATCH_${adapter}`);
          if (!manifest.publishedAt || Date.parse(manifest.publishedAt) < Date.parse(ledger.mergedAt)) {
            mIssues.push(`HOST_MANIFEST_STALE_${adapter}`);
          }
          if (!parseSemver(manifest.version) || (requiredVersion && compareSemver(manifest.version, requiredVersion) < 0)) {
            mIssues.push(`HOST_MANIFEST_VERSION_BELOW_RECOMMENDED_${adapter}`);
          }
          if (!normalizeHex64(manifest.sha256)) {
            mIssues.push(`HOST_MANIFEST_DIGEST_INVALID_${adapter}`);
          }
          for (const code of mIssues) {
            adapterMissing.push(makeMissing('host_rollout', code, `Release manifest check failed for "${adapter}" (${code}).`, 'publish_host_manifest', 'release_pipeline'));
          }
          manifestValid = mIssues.length === 0;
        }
      }

      const targetIds = resolveTargetHostIdsForAdapter(adapter, hrCfg, hostMap, nodeMap);

      if (targetIds.length === 0) {
        adapterMissing.push(makeMissing('host_rollout', `HOST_TARGET_MISSING_${adapter}`, `No enabled target host found for adapter "${adapter}".`, 'register_target_host'));
      }

      const {
        restartRequired: adapterNeedsRestartAuth,
        minShellVersion: requiredMinShellVersion,
      } = computeAdapterRestartRequirement(hrCfg, manifest, targetIds, hostMap);

      let adapterAuthSatisfied = true;
      let validAuthRec = null;
      if (adapterNeedsRestartAuth) {
        hostRestartAuthRequired = true;
        const authRec = state.evidence.hostRolloutAuthorizations?.[adapter] || state.evidence.hostRolloutAuthorizations?.all || null;
        const authOk = Boolean(
          authRec
          && ledger.mergeCommitSha
          && authRec.mergeCommitSha === ledger.mergeCommitSha
          && manifestValid
          && authRec.targetVersion === manifest.version
          && authRec.approvedBy && !implementers.has(authRec.approvedBy.toLowerCase())
          && authRec.approvedAt && Date.parse(authRec.approvedAt) >= Date.parse(ledger.mergedAt),
        );
        if (authOk) {
          validAuthRec = authRec;
        } else {
          adapterAuthSatisfied = false;
          hostRestartAuthSatisfied = false;
          adapterMissing.push(makeMissing(
            'host_rollout',
            `HOST_ROLLOUT_AUTHORIZATION_REQUIRED_${adapter}`,
            `Explicit owner L3/restart authorization bound to merge commit and version is required for "${adapter}" before installation or restart.`,
            'obtain_host_rollout_authorization',
            'hub_owner',
          ));
        }
      }

      const runningVersions = [];
      let allHostsConverged = targetIds.length > 0;
      for (const hid of targetIds) {
        const liveHost = hostMap.get(hid) || null;
        const agentNode = nodeMap.get(hid) || null;
        if (agentNode && agentNode.enabled === false) {
          allHostsConverged = false;
          adapterMissing.push(makeMissing('host_rollout', `HOST_DISABLED_${adapter}`, `Target host "${hid}" (${adapter}) is disabled.`, 'enable_or_update_target_host'));
          continue;
        }
        const hostType = liveHost?.adapterType || agentNode?.adapterType || '';
        if (hostType && hostType !== adapter) {
          allHostsConverged = false;
          adapterMissing.push(makeMissing('host_rollout', `HOST_ADAPTER_TYPE_MISMATCH_${adapter}`, `Target host "${hid}" reports adapterType "${hostType}" instead of "${adapter}".`, 'fix_target_host_config'));
          continue;
        }
        const capacity = liveHost ? normalizeHostCapacity(liveHost) : { busy: false, activeTurnsCount: 0 };
        const receipt = state.evidence.hostEffectiveReceipts?.[hid] || null;
        const receiptAfterAuth = !adapterNeedsRestartAuth || Boolean(
          validAuthRec && receipt?.effectiveAt && Date.parse(receipt.effectiveAt) >= Date.parse(validAuthRec.approvedAt),
        );
        const receiptShellVersion = receipt?.shellVersion ? (parseSemver(receipt.shellVersion)?.normalized || '') : '';
        const liveShellVersion = liveHost?.shellVersion ? (parseSemver(liveHost.shellVersion)?.normalized || '') : '';
        const receiptShellOk = !requiredMinShellVersion || Boolean(
          receiptShellVersion && compareSemver(receiptShellVersion, requiredMinShellVersion) >= 0,
        );
        const heartbeatShellDrifted = Boolean(
          requiredMinShellVersion
          && liveShellVersion
          && liveHost?.lastSeenAt
          && receipt?.effectiveAt
          && Number.isFinite(Date.parse(liveHost.lastSeenAt))
          && Date.parse(liveHost.lastSeenAt) > Date.parse(receipt.effectiveAt)
          && compareSemver(liveShellVersion, requiredMinShellVersion) < 0,
        );
        const receiptMatches = Boolean(
          manifestValid
          && receipt
          && receipt.hostId === hid
          && receipt.adapterType === adapter
          && receipt.synthetic !== true
          && receipt.interruptedActiveTurn !== true
          && receipt.deployedCommitSha === binding.deployedCommitSha
          && receipt.runningVersion === manifest.version
          && receipt.manifestSha256 === manifest.sha256
          && receipt.effectiveAt && Date.parse(receipt.effectiveAt) >= Date.parse(manifest.publishedAt)
          && receiptAfterAuth
          && receiptShellOk,
        );
        const heartbeatDrifted = Boolean(
          receiptMatches
          && liveHost?.version
          && liveHost?.lastSeenAt
          && Number.isFinite(Date.parse(liveHost.lastSeenAt))
          && Date.parse(liveHost.lastSeenAt) > Date.parse(receipt.effectiveAt)
          && parseSemver(liveHost.version)?.normalized !== manifest.version,
        );
        const busyDuringOrWithoutConvergence = Boolean(
          capacity.busy && (!receiptMatches || heartbeatDrifted || heartbeatShellDrifted
            || (adapterNeedsRestartAuth && liveHost?.lastSeenAt && receipt?.effectiveAt
              && Date.parse(liveHost.lastSeenAt) >= Date.parse(receipt.effectiveAt))),
        );
        if (receipt?.runningVersion) {
          runningVersions.push({
            hostId: hid,
            version: receipt.runningVersion,
            ...(receiptShellVersion ? { shellVersion: receiptShellVersion } : {}),
            effectiveAt: receipt.effectiveAt,
            matched: receiptMatches && !heartbeatDrifted && !heartbeatShellDrifted && !busyDuringOrWithoutConvergence,
          });
        } else if (liveHost?.version) {
          runningVersions.push({
            hostId: hid,
            version: liveHost.version,
            ...(liveShellVersion ? { shellVersion: liveShellVersion } : {}),
            effectiveAt: liveHost.lastSeenAt || '',
            matched: false,
          });
        }
        if (!receiptMatches || heartbeatDrifted || heartbeatShellDrifted || busyDuringOrWithoutConvergence) {
          allHostsConverged = false;
          if (busyDuringOrWithoutConvergence) {
            activeTurnsBlocking = true;
            adapterMissing.push(makeMissing(
              'host_rollout',
              `HOST_ACTIVE_TURN_DEFERRED_${adapter}`,
              `Host "${hid}" (${adapter}) has active turns; rollout stays pending without interrupting active turns.`,
              'wait_for_active_host_turns',
            ));
          } else if (heartbeatDrifted) {
            adapterMissing.push(makeMissing(
              'host_rollout',
              `HOST_VERSION_DRIFT_${adapter}`,
              `Host "${hid}" (${adapter}) heartbeat reported version "${liveHost.version}" instead of manifest version "${manifest.version}".`,
              'rollout_missing_adapter_hosts',
            ));
          } else if ((receipt && !receiptShellOk) || heartbeatShellDrifted) {
            adapterMissing.push(makeMissing(
              'host_rollout',
              `HOST_SHELL_VERSION_BELOW_MINIMUM_${adapter}`,
              `Host "${hid}" (${adapter}) shellVersion does not satisfy required minShellVersion "${requiredMinShellVersion}".`,
              'rollout_missing_adapter_hosts',
            ));
          } else if (receipt && adapterNeedsRestartAuth && validAuthRec && !receiptAfterAuth) {
            adapterMissing.push(makeMissing(
              'host_rollout',
              `HOST_RECEIPT_PRECEDES_AUTHORIZATION_${adapter}`,
              `Host "${hid}" (${adapter}) rollout receipt precedes owner restart authorization and cannot retroactively satisfy restart approval.`,
              'rollout_missing_adapter_hosts',
            ));
          } else if (!receipt) {
            adapterMissing.push(makeMissing(
              'host_rollout',
              `HOST_EFFECTIVE_RECEIPT_MISSING_${adapter}`,
              `Host "${hid}" (${adapter}) has not reported an authenticated effective rollout receipt for ${ledger.mergeCommitSha ? ledger.mergeCommitSha.slice(0, 12) : 'merge commit'}.`,
              'rollout_missing_adapter_hosts',
            ));
          } else {
            adapterMissing.push(makeMissing(
              'host_rollout',
              `HOST_EFFECTIVE_RECEIPT_MISMATCH_${adapter}`,
              `Host "${hid}" (${adapter}) receipt does not match manifest version/digest or merge commit.`,
              'rollout_missing_adapter_hosts',
            ));
          }
        }
      }

      const adapterConverged = Boolean(
        nodes.merge.status === 'passed'
        && nodes.deployment.status === 'passed'
        && manifestValid
        && adapterAuthSatisfied
        && allHostsConverged
        && adapterMissing.length === 0,
      );
      hostVersionsAudit[adapter] = {
        applicable: true,
        recommendedVersion,
        requiredVersion,
        manifestVersion: manifest?.version || '',
        manifestCommitSha: manifest?.commitSha || '',
        manifestSha256: manifest?.sha256 || '',
        targetHostIds: targetIds,
        runningVersions,
        restartAuthRequired: adapterNeedsRestartAuth,
        restartAuthSatisfied: adapterAuthSatisfied,
        converged: adapterConverged,
      };
      hrMissing.push(...adapterMissing);
    }

    const blocked = hrMissing.some((m) => (
      m.code.startsWith('HOST_ROLLOUT_AUTHORIZATION_REQUIRED_')
      || m.code.startsWith('HOST_ACTIVE_TURN_DEFERRED_')
      || m.code.startsWith('HOST_SHELL_VERSION_BELOW_MINIMUM_')
      || m.code.startsWith('HOST_RECEIPT_PRECEDES_AUTHORIZATION_')
      || m.code.startsWith('SYNTHETIC_HOST_MANIFEST_')
      || m.code.startsWith('HOST_MANIFEST_SHA_MISMATCH_')
      || m.code.startsWith('HOST_MANIFEST_VERSION_BELOW_RECOMMENDED_')
    ));
    nodes.host_rollout = {
      status: hrMissing.length ? (blocked ? 'blocked' : 'pending') : 'passed',
      applicable: true,
      notApplicableReason: '',
      summary: hrMissing.length
        ? hrMissing[0].message
        : `Converged applicable host adapters (${hrCfg.applicableAdapters.join(', ')}) on ${ledger.mergeCommitSha.slice(0, 12)}.`,
      missingItems: hrMissing,
      evidenceRef: hostVersionsAudit,
    };
  }

  // 6. Deployment Probe node (reuses #247 live_e2e + releaseStatus)
  const probeApplicable = Boolean(dod && dod.profile !== 'merge_only');
  const probe = state.evidence.deploymentProbe;
  if (!dod) {
    nodes.deployment_probe = {
      status: 'pending',
      applicable: true,
      notApplicableReason: '',
      summary: 'Awaiting DoD registration.',
      missingItems: [],
      evidenceRef: null,
    };
  } else if (!probeApplicable) {
    nodes.deployment_probe = {
      status: 'not_applicable',
      applicable: false,
      notApplicableReason: dod.notApplicableReasons.deployment_probe || '',
      summary: `Not applicable (${dod.notApplicableReasons.deployment_probe || 'merge_only'}).`,
      missingItems: [],
      evidenceRef: null,
    };
  } else {
    const probeMissing = [];
    if (nodes.deployment.status !== 'passed') {
      probeMissing.push(makeMissing('deployment_probe', 'WAITING_FOR_CONFIRMED_DEPLOYMENT', 'Authorized deployment probe requires confirmed deployment evidence first.', 'wait_for_deploy_manifest'));
    } else if (!probe) {
      probeMissing.push(makeMissing('deployment_probe', 'DEPLOYMENT_PROBE_MISSING', `Authorized live deployment probe has not been recorded for deployed commit ${dep.deployedCommitSha.slice(0, 12)}.`, 'run_deployment_probe'));
    } else {
      if (probe.synthetic === true || probe.environmentKind !== 'authorized_live') {
        probeMissing.push(makeMissing('deployment_probe', 'SYNTHETIC_PROBE_NOT_LIVE', 'Synthetic probe output cannot satisfy an authorized live deployment probe.', 'run_deployment_probe'));
      }
      if (probe.deployedCommitSha !== dep.deployedCommitSha) {
        probeMissing.push(makeMissing('deployment_probe', 'PROBE_SHA_MISMATCH', `Probe commit ${String(probe.deployedCommitSha || '').slice(0, 12)} does not match deployed commit ${dep.deployedCommitSha.slice(0, 12)}.`, 'run_deployment_probe'));
      }
      if (dod.deploymentTarget && probe.deploymentTarget !== dod.deploymentTarget) {
        probeMissing.push(makeMissing('deployment_probe', 'PROBE_TARGET_MISMATCH', `Probe target "${probe.deploymentTarget}" does not match deployment target "${dod.deploymentTarget}".`, 'run_deployment_probe'));
      }
      if (!probe.checkedAt || Date.parse(probe.checkedAt) < Date.parse(dep.deployedAt)) {
        probeMissing.push(makeMissing('deployment_probe', 'STALE_PROBE_TIMESTAMP', 'Probe timestamp precedes deployment timestamp.', 'run_deployment_probe'));
      }
      if (!LIVE_E2E_TRACKS.includes(probe.probeTrack) || probe.probeTrack === 'exempt') {
        probeMissing.push(makeMissing('deployment_probe', 'INVALID_LIVE_PROBE_TRACK', `Deployment probe track "${probe.probeTrack}" is not a live verification track.`, 'run_deployment_probe'));
      } else if (ledger.declaredTrack && ledger.declaredTrack !== 'exempt' && probe.probeTrack !== ledger.declaredTrack) {
        probeMissing.push(makeMissing('deployment_probe', 'PROBE_TRACK_MISMATCH', `Probe track "${probe.probeTrack}" does not match declared PR live_e2e track "${ledger.declaredTrack}".`, 'run_deployment_probe'));
      }
      if (probe.probeTrack === 'protocol_live' && probe.liveVerified === true) {
        const snapshotValid = verifyProtocolProbeSnapshot(probe.verifiedProtocolProbe, {
          roomId: workOrder?.roomId || '',
          workOrderId: workOrder?.workOrderId || '',
          probeHostId: probe.probeHostId,
          probeRunId: probe.probeRunId,
          mergeCommitSha: dep.deployedCommitSha,
          deployedAt: dep?.deployedAt || '',
        });
        if (!probe.probeHostId || !probe.probeRunId || !snapshotValid) {
          probeMissing.push(makeMissing(
            'deployment_probe',
            'PROTOCOL_LIVE_PROBE_UNCONFIRMED',
            `protocol_live probe requires a server-verified post-deploy protocol probe snapshot for ${dep.deployedCommitSha.slice(0, 12)}.`,
            'run_deployment_probe',
          ));
        }
      }
      if (probe.stage === 'live_failed' || probe.liveVerified !== true) {
        probeMissing.push(makeMissing('deployment_probe', 'DEPLOYMENT_PROBE_FAILED', `Authorized live deployment probe failed on ${dep.deployedCommitSha.slice(0, 12)}.`, 'investigate_failed_probe'));
      }
      if (!normalizeText(probe.probeEvidence, 1000)) {
        probeMissing.push(makeMissing('deployment_probe', 'DEPLOYMENT_PROBE_EVIDENCE_MISSING', 'Deployment probe must include non-empty verification evidence.', 'run_deployment_probe'));
      }
      if (probeMissing.length === 0 && (ledger.releaseProjected.stage !== 'live_verified'
        || ledger.releaseProjected.deployedCommit !== dep.deployedCommitSha
        || ledger.releaseProjected.liveVerified !== true)) {
        probeMissing.push(makeMissing('deployment_probe', 'RELEASE_LEDGER_PROBE_MISMATCH', 'workOrder.releaseStatus does not confirm live_verified for the deployed commit.', 'run_deployment_probe'));
      }
    }
    const failed = probeMissing.some((m) => [
      'DEPLOYMENT_PROBE_FAILED', 'PROBE_SHA_MISMATCH', 'PROBE_TARGET_MISMATCH',
      'STALE_PROBE_TIMESTAMP', 'SYNTHETIC_PROBE_NOT_LIVE', 'PROTOCOL_LIVE_PROBE_UNCONFIRMED',
    ].includes(m.code));
    nodes.deployment_probe = {
      status: probeMissing.length ? (failed ? 'failed' : 'pending') : 'passed',
      applicable: true,
      notApplicableReason: '',
      summary: probeMissing.length ? probeMissing[0].message : `Live probe (${probe.probeTrack}) verified on ${probe.deployedCommitSha.slice(0, 12)}.`,
      missingItems: probeMissing,
      evidenceRef: probe ? {
        probeTrack: probe.probeTrack,
        stage: probe.stage,
        liveVerified: probe.liveVerified === true,
        deployedCommitSha: probe.deployedCommitSha,
        deploymentTarget: probe.deploymentTarget,
        checkedAt: probe.checkedAt,
        probeEvidence: probe.probeEvidence,
      } : null,
    };
  }

  // 7. Independent User Scenario node
  const scenario = state.scenario;
  const scenarioExec = state.evidence.scenarioExecution;
  const scenarioApplicable = Boolean(
    dod && (dod.profile !== 'merge_only' || dod.requireScenario === true || Boolean(scenario)),
  );
  const scenarioIntegrity = scenario ? verifyScenarioIntegrity(scenario) : { valid: false, reason: 'scenario_missing' };

  if (!dod) {
    nodes.independent_scenario = {
      status: 'pending',
      applicable: true,
      notApplicableReason: '',
      summary: 'Awaiting DoD registration.',
      missingItems: [],
      evidenceRef: null,
    };
  } else if (!scenarioApplicable) {
    nodes.independent_scenario = {
      status: 'not_applicable',
      applicable: false,
      notApplicableReason: dod.notApplicableReasons.independent_scenario || '',
      summary: `Not applicable (${dod.notApplicableReasons.independent_scenario || 'merge_only'}).`,
      missingItems: [],
      evidenceRef: null,
    };
  } else {
    const scnMissing = [];
    if (!scenario) {
      scnMissing.push(makeMissing('independent_scenario', 'INDEPENDENT_SCENARIO_NOT_REGISTERED', 'An independent acceptor must register a versioned user Scenario before settlement.', 'register_independent_scenario'));
    } else if (!scenarioIntegrity.valid) {
      scnMissing.push(makeMissing('independent_scenario', 'SCENARIO_TAMPERED', `Registered Scenario failed canonical digest integrity check (${scenarioIntegrity.reason}).`, 'reregister_independent_scenario'));
    } else if (scenario.targetProfile !== dod.profile) {
      scnMissing.push(makeMissing('independent_scenario', 'SCENARIO_PROFILE_MISMATCH', `Registered Scenario targetProfile "${scenario.targetProfile}" does not match DoD profile "${dod.profile}".`, 'reregister_independent_scenario'));
    } else if (implementers.has(String(scenario.registeredBy || '').toLowerCase())) {
      scnMissing.push(makeMissing('independent_scenario', 'SCENARIO_REGISTERED_BY_IMPLEMENTER', 'Scenario registrar collides with an implementer identity; separation of duties violated.', 'reregister_independent_scenario'));
    } else if (dod.profile !== 'merge_only' && nodes.deployment.status !== 'passed') {
      scnMissing.push(makeMissing('independent_scenario', 'WAITING_FOR_CONFIRMED_DEPLOYMENT', 'Independent user scenario verification requires confirmed deployment first.', 'wait_for_deploy_manifest'));
    } else if (dod.profile === 'host_rollout' && nodes.host_rollout.status !== 'passed') {
      scnMissing.push(makeMissing('independent_scenario', 'WAITING_FOR_HOST_ROLLOUT', 'Independent user scenario verification waits for all applicable host adapters to converge.', 'rollout_missing_adapter_hosts'));
    } else if (!scenarioExec) {
      scnMissing.push(makeMissing('independent_scenario', 'INDEPENDENT_SCENARIO_NOT_EXECUTED', `Scenario "${scenario.scenarioId}" v${scenario.version} has not been executed on the deployed target.`, 'run_independent_scenario'));
    } else {
      if (scenarioExec.synthetic === true || scenarioExec.environmentKind !== 'authorized_live') {
        scnMissing.push(makeMissing('independent_scenario', 'SYNTHETIC_SCENARIO_NOT_LIVE', 'Synthetic scenario execution cannot substitute for authorized live scenario acceptance.', 'run_independent_scenario'));
      }
      if (implementers.has(String(scenarioExec.executedBy || '').toLowerCase())) {
        scnMissing.push(makeMissing('independent_scenario', 'SCENARIO_EXECUTED_BY_IMPLEMENTER', 'Independent user scenario execution cannot be self-reported by an implementer.', 'run_independent_scenario'));
      }
      if (scenarioExec.scenarioId !== scenario.scenarioId
        || scenarioExec.scenarioVersion !== scenario.version
        || scenarioExec.scenarioDigest !== scenario.digest) {
        scnMissing.push(makeMissing('independent_scenario', 'SCENARIO_VERSION_OR_DIGEST_MISMATCH', `Scenario execution does not match active Scenario "${scenario.scenarioId}" v${scenario.version} digest.`, 'run_independent_scenario'));
      }
      const expectedCommit = dod.profile === 'merge_only' ? ledger.mergeCommitSha : dep.deployedCommitSha;
      if (scenarioExec.deployedCommitSha !== expectedCommit) {
        scnMissing.push(makeMissing('independent_scenario', 'SCENARIO_SHA_MISMATCH', `Scenario execution commit ${String(scenarioExec.deployedCommitSha || '').slice(0, 12)} does not match confirmed commit ${expectedCommit.slice(0, 12)}.`, 'run_independent_scenario'));
      }
      if (dod.profile !== 'merge_only') {
        if (dod.deploymentTarget && scenarioExec.deploymentTarget !== dod.deploymentTarget) {
          scnMissing.push(makeMissing('independent_scenario', 'SCENARIO_TARGET_MISMATCH', `Scenario target "${scenarioExec.deploymentTarget}" does not match deployment target "${dod.deploymentTarget}".`, 'run_independent_scenario'));
        }
        if (!scenarioExec.executedAt || Date.parse(scenarioExec.executedAt) < Date.parse(dep.deployedAt)) {
          scnMissing.push(makeMissing('independent_scenario', 'STALE_SCENARIO_TIMESTAMP', 'Scenario execution timestamp precedes deployment timestamp.', 'run_independent_scenario'));
        }
      } else if (!scenarioExec.executedAt || Date.parse(scenarioExec.executedAt) < Date.parse(ledger.mergedAt)) {
        scnMissing.push(makeMissing('independent_scenario', 'STALE_SCENARIO_TIMESTAMP', 'Scenario execution timestamp precedes merge timestamp.', 'run_independent_scenario'));
      }
      if (dod.profile === 'host_rollout') {
        const observed = isPlainObject(scenarioExec.observedHostVersions) ? scenarioExec.observedHostVersions : {};
        for (const adapter of dod.hostRollout.applicableAdapters) {
          const expectedVer = hostVersionsAudit[adapter]?.manifestVersion || '';
          if (!expectedVer || observed[adapter] !== expectedVer) {
            scnMissing.push(makeMissing(
              'independent_scenario',
              `SCENARIO_HOST_VERSION_MISMATCH_${adapter}`,
              `Scenario execution did not observe converged "${adapter}" version "${expectedVer}".`,
              'run_independent_scenario',
            ));
          }
        }
      }
      const resultsById = new Map(
        (Array.isArray(scenarioExec.expectationResults) ? scenarioExec.expectationResults : [])
          .filter((entry) => isPlainObject(entry) && typeof entry.id === 'string')
          .map((entry) => [entry.id, entry]),
      );
      const failedExpectations = [];
      for (const exp of scenario.expectations) {
        if (!exp.required) continue;
        const obs = resultsById.get(exp.id);
        if (!obs || obs.passed !== true) failedExpectations.push(exp.id);
      }
      if (scenarioExec.passed !== true || failedExpectations.length > 0) {
        scnMissing.push(makeMissing(
          'independent_scenario',
          'INDEPENDENT_SCENARIO_FAILED',
          failedExpectations.length > 0
            ? `Independent scenario "${scenario.scenarioId}" v${scenario.version} failed required expectations: ${failedExpectations.join(', ')}.`
            : `Independent scenario "${scenario.scenarioId}" v${scenario.version} reported passed=false.`,
          'remediate_failed_scenario',
        ));
      }
    }
    const blocked = scnMissing.some((m) => [
      'SCENARIO_TAMPERED', 'SCENARIO_PROFILE_MISMATCH', 'SCENARIO_REGISTERED_BY_IMPLEMENTER',
      'SCENARIO_EXECUTED_BY_IMPLEMENTER', 'SYNTHETIC_SCENARIO_NOT_LIVE',
    ].includes(m.code));
    const failed = scnMissing.some((m) => [
      'INDEPENDENT_SCENARIO_FAILED', 'SCENARIO_VERSION_OR_DIGEST_MISMATCH',
      'SCENARIO_SHA_MISMATCH', 'SCENARIO_TARGET_MISMATCH', 'STALE_SCENARIO_TIMESTAMP',
    ].includes(m.code) || m.code.startsWith('SCENARIO_HOST_VERSION_MISMATCH_'));
    nodes.independent_scenario = {
      status: scnMissing.length ? (blocked ? 'blocked' : failed ? 'failed' : 'pending') : 'passed',
      applicable: true,
      notApplicableReason: '',
      summary: scnMissing.length ? scnMissing[0].message : `Independent scenario "${scenario.scenarioId}" v${scenario.version} passed on authorized live target.`,
      missingItems: scnMissing,
      evidenceRef: scenario ? {
        scenarioId: scenario.scenarioId,
        scenarioVersion: scenario.version,
        scenarioDigest: scenario.digest,
        integrityVerified: scenarioIntegrity.valid,
        registeredBy: scenario.registeredBy,
        ...(scenarioExec ? {
          executionStatus: scenarioExec.passed === true ? 'passed' : 'failed',
          executedBy: scenarioExec.executedBy,
          executedAt: scenarioExec.executedAt,
          deployedCommitSha: scenarioExec.deployedCommitSha || '',
        } : {}),
      } : null,
    };
  }

  // 8. Settlement node
  const upstreamNodes = GOAL_GATE_NODES.slice(0, -1);
  const upstreamMissing = upstreamNodes.flatMap((name) => nodes[name].missingItems || []);
  const allUpstreamSatisfied = upstreamNodes.every((name) => (
    nodes[name].status === 'passed' || nodes[name].status === 'not_applicable'
  )) && upstreamMissing.length === 0 && !workOrderInactive && !workOrderStillRunning;

  const hasSettledRecord = state.settlement?.status === 'settled' && Boolean(state.settlement.settlementId);
  const settlementIntegrityOk = !hasSettledRecord || (
    isPlainObject(state.settlement.auditChainSnapshot)
    && normalizeHex64(state.settlement.settlementDigest) === canonicalHash({
      settlementId: state.settlement.settlementId,
      roomId: workOrder?.roomId || '',
      workOrderId: workOrder?.workOrderId || '',
      auditChain: state.settlement.auditChainSnapshot,
    })
  );
  const isSettled = hasSettledRecord && settlementIntegrityOk;
  let overallStatus;
  let missingItems;
  let owner;
  let nextAction;
  let nextCheckAt;

  if (hasSettledRecord && !settlementIntegrityOk) {
    const tamperedItem = makeMissing('settlement', 'SETTLEMENT_DIGEST_TAMPERED', 'Persisted settlement record failed canonical digest verification.', 'inspect_goal_gate');
    nodes.settlement = {
      status: 'blocked',
      applicable: true,
      notApplicableReason: '',
      summary: tamperedItem.message,
      missingItems: [tamperedItem],
      evidenceRef: null,
    };
    overallStatus = 'blocked';
    missingItems = [tamperedItem, ...upstreamMissing];
    owner = tamperedItem.owner;
    nextAction = tamperedItem.nextAction;
    nextCheckAt = tamperedItem.nextCheckAt;
  } else if (isSettled) {
    nodes.settlement = {
      status: 'passed',
      applicable: true,
      notApplicableReason: '',
      summary: `Settled once at ${state.settlement.settledAt} (${state.settlement.settlementId}).`,
      missingItems: [],
      evidenceRef: {
        settlementId: state.settlement.settlementId,
        settledAt: state.settlement.settledAt,
        settledBy: state.settlement.settledBy,
        settlementDigest: state.settlement.settlementDigest,
      },
    };
    overallStatus = 'settled';
    missingItems = [];
    owner = '';
    nextAction = 'none';
    nextCheckAt = '';
  } else if (allUpstreamSatisfied) {
    const readyItem = makeMissing('settlement', 'SETTLEMENT_PENDING', 'All applicable Goal Gate nodes passed; ready for once-only settlement.', 'settle_goal_gate');
    nodes.settlement = {
      status: 'pending',
      applicable: true,
      notApplicableReason: '',
      summary: readyItem.message,
      missingItems: [readyItem],
      evidenceRef: null,
    };
    overallStatus = 'ready_to_settle';
    missingItems = [readyItem];
    owner = readyItem.owner;
    nextAction = readyItem.nextAction;
    nextCheckAt = readyItem.nextCheckAt;
  } else {
    nodes.settlement = {
      status: 'blocked',
      applicable: true,
      notApplicableReason: '',
      summary: `Cannot settle: ${upstreamMissing.length} missing/blocking item(s).`,
      missingItems: [],
      evidenceRef: null,
    };
    const anyBlockedOrFailed = upstreamNodes.some((name) => ['blocked', 'failed'].includes(nodes[name].status));
    overallStatus = anyBlockedOrFailed ? 'blocked' : 'in_progress';
    missingItems = upstreamMissing;
    owner = missingItems[0]?.owner || DEFAULT_OWNERS.registration;
    nextAction = missingItems[0]?.nextAction || 'inspect_goal_gate';
    nextCheckAt = missingItems[0]?.nextCheckAt || defaultNextCheckAt;
  }

  const auditChain = {
    schemaVersion: GOAL_GATE_SCHEMA_VERSION,
    roomId: workOrder?.roomId || '',
    workOrderId: workOrder?.workOrderId || '',
    dodProfile: dod?.profile || '',
    repo: ledger.repo,
    prNumber: ledger.prNumber,
    prHeadSha: ledger.prHeadSha,
    mergeCommitSha: ledger.mergeCommitSha,
    mergedAt: ledger.mergedAt,
    deploymentTarget: dep?.deploymentTarget || dod?.deploymentTarget || '',
    deployedCommitSha: dep?.deployedCommitSha || '',
    deploymentVersion: dep?.version || '',
    deploymentManifestSha256: dep?.manifestSha256 || '',
    deployedAt: dep?.deployedAt || '',
    probeTrack: probe?.probeTrack || ledger.declaredTrack || '',
    probeCommitSha: probe?.deployedCommitSha || '',
    probeStatus: probe ? (probe.liveVerified === true ? 'live_verified' : 'live_failed') : 'unconfirmed',
    probeCheckedAt: probe?.checkedAt || '',
    hostVersions: hostVersionsAudit,
    scenario: {
      applicable: scenarioApplicable,
      scenarioId: scenario?.scenarioId || '',
      scenarioVersion: scenario?.version || 0,
      scenarioDigest: scenario?.digest || '',
      registeredBy: scenario?.registeredBy || '',
      integrityVerified: scenario ? scenarioIntegrity.valid : false,
      executionCommitSha: scenarioExec?.deployedCommitSha || '',
      executionStatus: scenarioExec ? (scenarioExec.passed === true ? 'passed' : 'failed') : 'unconfirmed',
      executedBy: scenarioExec?.executedBy || '',
      executedAt: scenarioExec?.executedAt || '',
    },
    premergeSafeguards: {
      requiredChecksPassed: ledger.requiredChecksPassed,
      independentCriticPassed: ledger.independentCriticPassed,
      riskTier: ledger.riskTier || '',
      l3ApprovalRequired: ledger.l3ApprovalRequired,
      l3ApprovedHeadSha: ledger.l3ApprovedHeadSha,
      l3ApprovalSatisfied: ledger.l3ApprovalSatisfied,
    },
    hostSafeguards: {
      activeTurnsBlocking,
      hostRestartAuthRequired,
      hostRestartAuthSatisfied,
    },
    syntheticRunsCount: state.syntheticRuns.length,
    rejectedEvidenceCount: state.rejectedEvidence.length,
    settlement: {
      status: isSettled ? 'settled' : 'unsettled',
      settlementId: state.settlement?.settlementId || '',
      settledAt: state.settlement?.settledAt || '',
      settledBy: state.settlement?.settledBy || '',
      settlementDigest: state.settlement?.settlementDigest || '',
    },
  };

  return {
    schemaVersion: GOAL_GATE_SCHEMA_VERSION,
    evaluatedAt: nowIso,
    overallStatus,
    settled: isSettled,
    readyToSettle: !isSettled && allUpstreamSatisfied,
    missingItems,
    owner,
    nextAction,
    nextCheckAt,
    nodes,
    auditChain,
  };
}

function buildTrackingSnapshot(evaluation) {
  return {
    overallStatus: evaluation.overallStatus,
    settled: evaluation.settled,
    missingItems: evaluation.missingItems,
    owner: evaluation.owner,
    nextAction: evaluation.nextAction,
    nextCheckAt: evaluation.nextCheckAt,
    evaluatedAt: evaluation.evaluatedAt,
  };
}

async function loadEvaluationContext(store, workOrder) {
  const [hosts, agentNodes] = await Promise.all([
    store.listHosts(),
    store.listAgentNodes(),
  ]);
  const protocolProbes = {};
  const probeHostId = workOrder?.goalGate?.evidence?.deploymentProbe?.probeHostId;
  if (probeHostId && typeof store.getProtocolProbe === 'function') {
    protocolProbes[probeHostId] = await store.getProtocolProbe(probeHostId);
  }
  return { hosts, agentNodes, protocolProbes };
}

function authenticateOwner(req, env) {
  const member = authenticateMemberRequest(req, env);
  if (!member) return { ok: false, status: 401, code: 'UNAUTHENTICATED', error: 'Owner authentication required.' };
  if (member.role !== ROLES.OWNER) return { ok: false, status: 403, code: 'OWNER_REQUIRED', error: 'Owner role required.' };
  return { ok: true, member, actorId: member.memberId, source: 'owner_session' };
}

function hasHostAuthHeaders(req) {
  return Boolean(getHeader(req, 'x-hub-host-token').trim() || getHeader(req, 'x-hub-host-id').trim());
}

function authenticateConfiguredToken(req, env, envVarName, headerName, defaultActorId) {
  const configured = String(env?.[envVarName] || '').trim();
  if (!configured) return null;
  const candidate = getHeader(req, headerName).trim()
    || (getHeader(req, 'authorization').toLowerCase().startsWith('bearer ')
      ? getHeader(req, 'authorization').slice(7).trim()
      : '');
  if (!candidate || !verifySecret(candidate, configured)) return null;
  const explicitActor = normalizeActorId(getHeader(req, 'x-hub-acceptor-id') || getHeader(req, 'x-hub-verifier-id') || '');
  return { ok: true, actorId: explicitActor || defaultActorId, source: envVarName };
}

function authenticateAcceptor(req, env) {
  if (hasHostAuthHeaders(req)) {
    return {
      ok: false,
      status: 403,
      code: 'IMPLEMENTER_CANNOT_ACT_AS_ACCEPTOR',
      error: 'Host execution credentials cannot register, replace, or verify independent Scenarios.',
    };
  }
  const member = authenticateMemberRequest(req, env);
  if (member) {
    if (member.role !== ROLES.OWNER) {
      return { ok: false, status: 403, code: 'ACCEPTOR_REQUIRED', error: 'Independent acceptor or owner role required.' };
    }
    return { ok: true, actorId: member.memberId, source: 'owner_session' };
  }
  const tokenAuth = authenticateConfiguredToken(req, env, 'HUB_GOAL_GATE_ACCEPTOR_TOKEN', 'x-hub-acceptor-token', 'independent_acceptor');
  if (tokenAuth) return tokenAuth;
  return { ok: false, status: 401, code: 'UNAUTHENTICATED', error: 'Independent acceptor authentication required.' };
}

function authenticateReleaseReporter(req, env) {
  if (hasHostAuthHeaders(req)) {
    return {
      ok: false,
      status: 403,
      code: 'HOST_TOKEN_NOT_ALLOWED_FOR_RELEASE_EVIDENCE',
      error: 'Host execution tokens cannot write deployment, probe, or manifest evidence.',
    };
  }
  const member = authenticateMemberRequest(req, env);
  if (member) {
    if (member.role !== ROLES.OWNER) {
      return { ok: false, status: 403, code: 'OWNER_OR_RELEASE_TOKEN_REQUIRED', error: 'Owner or release verifier authentication required.' };
    }
    return { ok: true, actorId: member.memberId, source: 'owner_session' };
  }
  const tokenAuth = authenticateConfiguredToken(req, env, 'HUB_GOAL_GATE_RELEASE_TOKEN', 'x-hub-release-token', 'release_verifier');
  if (tokenAuth) return tokenAuth;
  return { ok: false, status: 401, code: 'UNAUTHENTICATED', error: 'Owner or release verifier authentication required.' };
}

function readRouteParams(req) {
  const roomId = req?.params?.roomId;
  const workOrderId = req?.params?.workOrderId;
  if (!validStrictId(roomId) || !validStrictId(workOrderId)) return null;
  return { roomId, workOrderId };
}

async function handleRegisterGoalGate(req, { store, env = process.env, recommendedVersions, now = Date.now } = {}) {
  const auth = authenticateOwner(req, env);
  if (!auth.ok) return errorReply(auth.status, auth.code, auth.error);
  const params = readRouteParams(req);
  if (!params) return errorReply(400, 'INVALID_ROUTE_PARAMS', 'Invalid roomId or workOrderId.');
  const body = await req.json().catch(() => null);
  if (!isPlainObject(body)) return errorReply(400, 'INVALID_BODY', 'Expected a JSON object body.');
  store ||= getStore(env);
  const [room, existing] = await Promise.all([
    store.getSession(params.roomId),
    store.getWorkOrder(params.roomId, params.workOrderId),
  ]);
  if (!room || !existing) return errorReply(404, 'WORK_ORDER_NOT_FOUND', 'Work order not found.');

  const nowMs = now();
  const nowIso = new Date(nowMs).toISOString();
  const normalized = normalizeDodRegistration(body, existing, nowIso, auth.actorId);
  if (normalized.error) {
    return errorReply(normalized.status || 400, normalized.code || 'INVALID_DOD', normalized.error);
  }

  const evalCtx = await loadEvaluationContext(store, existing);
  const mutated = await store.mutateWorkOrder(params.roomId, params.workOrderId, (latest) => {
    const gate = ensureGoalGateState(latest.goalGate);
    if (gate.settlement?.status === 'settled') {
      return { abort: true, result: { status: 409, code: 'GOAL_GATE_ALREADY_SETTLED', error: 'Goal Gate is already settled and immutable.' } };
    }
    const recheck = normalizeDodRegistration(body, latest, nowIso, auth.actorId);
    if (recheck.error) {
      return { abort: true, result: { status: recheck.status || 400, code: recheck.code || 'INVALID_DOD', error: recheck.error } };
    }
    const nextGate = {
      ...gate,
      dod: recheck.dod,
      history: appendBounded(gate.history, {
        event: 'dod_registered',
        profile: recheck.dod.profile,
        actor: auth.actorId,
        at: nowIso,
      }, MAX_HISTORY_ENTRIES),
    };
    const nextReleaseStatus = { ...(latest.releaseStatus || {}) };
    if (recheck.dod.deploymentTarget !== PRODUCTION_TARGET
      && nextReleaseStatus.deployed?.source === POST_MERGE_DEPLOY_SOURCE) {
      delete nextReleaseStatus.deployed;
      delete nextReleaseStatus.deploymentBatch;
      delete nextReleaseStatus.adapterRollout;
      if (nextReleaseStatus.merged?.status === 'confirmed') Object.assign(nextReleaseStatus, mergedReleaseFields(nextReleaseStatus.probeTrack));
    }
    if (recheck.dod.profile !== 'host_rollout') {
      nextReleaseStatus.hostUpdated = {
        status: 'not_applicable',
        note: recheck.dod.notApplicableReasons.host_rollout.slice(0, 120),
        verifiedAt: nowIso,
      };
    } else if (nextReleaseStatus.hostUpdated?.status === 'not_applicable'
      || !isDeepStrictEqual(gate.dod?.hostRollout, recheck.dod.hostRollout)) {
      nextReleaseStatus.hostUpdated = { status: 'unconfirmed' };
    }
    if (recheck.dod.profile === 'merge_only') {
      delete nextReleaseStatus.deploymentBatch;
      delete nextReleaseStatus.adapterRollout;
      if (nextReleaseStatus.merged?.status === 'confirmed') Object.assign(nextReleaseStatus, mergedReleaseFields(nextReleaseStatus.probeTrack));
      nextReleaseStatus.deployed = {
        status: 'not_applicable',
        note: recheck.dod.notApplicableReasons.deployment.slice(0, 120),
        verifiedAt: nowIso,
      };
    } else if (nextReleaseStatus.deployed?.status === 'not_applicable') {
      nextReleaseStatus.deployed = { status: 'unconfirmed' };
    }
    const candidateOrder = { ...latest, goalGate: nextGate, releaseStatus: nextReleaseStatus };
    const evaluation = evaluateDeliveryGoalGate({
      workOrder: candidateOrder,
      ...evalCtx,
      recommendedVersions,
      nowMs,
    });
    nextGate.tracking = buildTrackingSnapshot(evaluation);
    return {
      patch: { goalGate: nextGate, releaseStatus: nextReleaseStatus },
      result: { status: 200, goalGate: nextGate, evaluation },
    };
  });

  if (!mutated.workOrder) return errorReply(404, 'WORK_ORDER_NOT_FOUND', 'Work order not found.');
  if (mutated.result?.status >= 400) {
    return errorReply(mutated.result.status, mutated.result.code, mutated.result.error);
  }
  return reply(200, { ok: true, goalGate: mutated.result.goalGate, evaluation: mutated.result.evaluation });
}

async function handleGetGoalGate(req, { store, env = process.env, recommendedVersions, now = Date.now } = {}) {
  const auth = authenticateOwner(req, env);
  if (!auth.ok) return errorReply(auth.status, auth.code, auth.error);
  const params = readRouteParams(req);
  if (!params) return errorReply(400, 'INVALID_ROUTE_PARAMS', 'Invalid roomId or workOrderId.');
  store ||= getStore(env);
  const [room, workOrder] = await Promise.all([
    store.getSession(params.roomId),
    store.getWorkOrder(params.roomId, params.workOrderId),
  ]);
  if (!room || !workOrder) return errorReply(404, 'WORK_ORDER_NOT_FOUND', 'Work order not found.');
  const evalCtx = await loadEvaluationContext(store, workOrder);
  const evaluation = evaluateDeliveryGoalGate({
    workOrder,
    ...evalCtx,
    recommendedVersions,
    nowMs: now(),
  });
  return reply(200, {
    ok: true,
    registered: Boolean(workOrder.goalGate?.dod),
    goalGate: workOrder.goalGate ? ensureGoalGateState(workOrder.goalGate) : null,
    evaluation,
  });
}

function parseScenarioBody(body, actorId, nowIso, dodProfile) {
  if (!isPlainObject(body)) return { status: 400, code: 'INVALID_SCENARIO', error: 'Expected a JSON object.' };
  if (String(body.actorRole || '').trim().toLowerCase() === 'implementer') {
    return { status: 403, code: 'IMPLEMENTER_CANNOT_REGISTER_SCENARIO', error: 'Implementer cannot register or replace an independent Scenario.' };
  }
  const scenarioId = String(body.scenarioId || '').trim();
  if (!validStrictId(scenarioId)) return { status: 400, code: 'INVALID_SCENARIO_ID', error: 'Invalid scenarioId.' };
  const version = Number(body.version);
  if (!Number.isSafeInteger(version) || version < 1) {
    return { status: 400, code: 'INVALID_SCENARIO_VERSION', error: 'version must be a positive integer.' };
  }
  const title = normalizeText(body.title, 160);
  const description = normalizeText(body.description || '', 400);
  if (!title) return { status: 400, code: 'MISSING_SCENARIO_TITLE', error: 'Scenario title is required.' };
  const targetProfile = String(body.targetProfile || dodProfile || '').trim();
  if (!DOD_PROFILES.includes(targetProfile)) {
    return { status: 400, code: 'INVALID_TARGET_PROFILE', error: 'Invalid scenario targetProfile.' };
  }
  if (!Array.isArray(body.steps) || body.steps.length === 0 || body.steps.length > 30) {
    return { status: 400, code: 'INVALID_SCENARIO_STEPS', error: 'Scenario requires 1..30 steps.' };
  }
  const steps = [];
  const stepIds = new Set();
  for (const rawStep of body.steps) {
    if (!isPlainObject(rawStep) || !validStrictId(rawStep.id) || stepIds.has(rawStep.id)) {
      return { status: 400, code: 'INVALID_SCENARIO_STEPS', error: 'Each step must have a unique sanitized id.' };
    }
    const action = normalizeText(rawStep.action, 240);
    const target = normalizeText(rawStep.target, 160);
    if (!action || !target) {
      return { status: 400, code: 'INVALID_SCENARIO_STEPS', error: 'Each step requires non-empty action and target.' };
    }
    stepIds.add(rawStep.id);
    steps.push({ id: rawStep.id, action, target });
  }
  if (!Array.isArray(body.expectations) || body.expectations.length === 0 || body.expectations.length > 30) {
    return { status: 400, code: 'INVALID_SCENARIO_EXPECTATIONS', error: 'Scenario requires 1..30 expectations.' };
  }
  const expectations = [];
  const expIds = new Set();
  let requiredCount = 0;
  for (const rawExp of body.expectations) {
    if (!isPlainObject(rawExp) || !validStrictId(rawExp.id) || expIds.has(rawExp.id)) {
      return { status: 400, code: 'INVALID_SCENARIO_EXPECTATIONS', error: 'Each expectation must have a unique sanitized id.' };
    }
    const expDesc = normalizeText(rawExp.description, 240);
    if (!expDesc) {
      return { status: 400, code: 'INVALID_SCENARIO_EXPECTATIONS', error: 'Each expectation requires a description.' };
    }
    const required = rawExp.required !== false;
    if (required) requiredCount += 1;
    expIds.add(rawExp.id);
    expectations.push({ id: rawExp.id, description: expDesc, required });
  }
  if (requiredCount < 1) {
    return { status: 400, code: 'MISSING_REQUIRED_EXPECTATION', error: 'Scenario must define at least one required expectation.' };
  }
  const registeredBy = normalizeActorId(body.registeredBy || actorId);
  if (!registeredBy) return { status: 400, code: 'INVALID_REGISTRAR', error: 'Invalid registeredBy identifier.' };
  const supersedeReason = normalizeText(body.supersedeReason || '', 240);

  const scenario = {
    scenarioId,
    version,
    title,
    description,
    targetProfile,
    steps,
    expectations,
    registeredBy,
    registeredAt: nowIso,
    ...(supersedeReason ? { supersedeReason } : {}),
  };
  const digest = computeScenarioDigest(scenario);
  if (body.digest !== undefined) {
    const provided = normalizeHex64(body.digest);
    if (!provided || provided !== digest) {
      return {
        status: 400,
        code: 'SCENARIO_DIGEST_MISMATCH',
        error: 'Provided scenario digest does not match canonical SHA-256 digest.',
      };
    }
  }
  scenario.digest = digest;
  return { scenario };
}

async function handleRegisterScenario(req, { store, env = process.env, recommendedVersions, now = Date.now } = {}) {
  const auth = authenticateAcceptor(req, env);
  if (!auth.ok) return errorReply(auth.status, auth.code, auth.error);
  const params = readRouteParams(req);
  if (!params) return errorReply(400, 'INVALID_ROUTE_PARAMS', 'Invalid roomId or workOrderId.');
  const body = await req.json().catch(() => null);
  store ||= getStore(env);
  const [room, existing] = await Promise.all([
    store.getSession(params.roomId),
    store.getWorkOrder(params.roomId, params.workOrderId),
  ]);
  if (!room || !existing) return errorReply(404, 'WORK_ORDER_NOT_FOUND', 'Work order not found.');

  const nowMs = now();
  const nowIso = new Date(nowMs).toISOString();
  const evalCtx = await loadEvaluationContext(store, existing);

  const mutated = await store.mutateWorkOrder(params.roomId, params.workOrderId, (latest) => {
    const gate = ensureGoalGateState(latest.goalGate);
    if (!gate.dod) {
      return { abort: true, result: { status: 409, code: 'GOAL_GATE_DOD_NOT_REGISTERED', error: 'Register Goal Gate DoD before registering an independent Scenario.' } };
    }
    if (gate.settlement?.status === 'settled') {
      return { abort: true, result: { status: 409, code: 'GOAL_GATE_ALREADY_SETTLED', error: 'Goal Gate is already settled and immutable.' } };
    }
    const persistRejection = (status, code, error) => {
      const nextGate = {
        ...gate,
        rejectedEvidence: appendBounded(gate.rejectedEvidence, {
          kind: 'scenario_registration',
          code,
          reason: error,
          actor: auth.actorId,
          at: nowIso,
        }, MAX_REJECTED_ENTRIES),
        history: appendBounded(gate.history, {
          event: 'scenario_registration_rejected',
          code,
          actor: auth.actorId,
          at: nowIso,
        }, MAX_HISTORY_ENTRIES),
      };
      const evaluation = evaluateDeliveryGoalGate({
        workOrder: { ...latest, goalGate: nextGate },
        ...evalCtx,
        recommendedVersions,
        nowMs,
      });
      nextGate.tracking = buildTrackingSnapshot(evaluation);
      return {
        patch: { goalGate: nextGate },
        result: { status, code, error, evaluation },
      };
    };

    const parsed = parseScenarioBody(body, auth.actorId, nowIso, gate.dod.profile);
    if (parsed.error) {
      if (parsed.status === 403 || parsed.code === 'SCENARIO_DIGEST_MISMATCH') {
        return persistRejection(parsed.status, parsed.code, parsed.error);
      }
      return { abort: true, result: { status: parsed.status, code: parsed.code, error: parsed.error } };
    }
    const { scenario } = parsed;
    const implementers = collectImplementerIdentities(latest, gate.dod);
    if (implementers.has(auth.actorId.toLowerCase()) || implementers.has(scenario.registeredBy.toLowerCase())) {
      return persistRejection(403, 'IMPLEMENTER_CANNOT_REGISTER_SCENARIO', 'Implementer identity cannot register, replace, or modify an independent Scenario.');
    }
    if (scenario.targetProfile !== gate.dod.profile) {
      return persistRejection(409, 'SCENARIO_PROFILE_MISMATCH', `Scenario targetProfile "${scenario.targetProfile}" does not match DoD profile "${gate.dod.profile}".`);
    }

    const prior = gate.scenario;
    if (prior) {
      if (scenario.scenarioId !== prior.scenarioId) {
        return persistRejection(409, 'SCENARIO_REPLACEMENT_REJECTED', `Cannot replace registered scenario "${prior.scenarioId}" with "${scenario.scenarioId}".`);
      }
      if (scenario.version !== prior.version + 1) {
        return persistRejection(409, 'INVALID_SCENARIO_VERSION', `Expected next scenario version ${prior.version + 1}, received ${scenario.version}.`);
      }
      const nextRequiredIds = new Set(scenario.expectations.filter((e) => e.required).map((e) => e.id));
      const dropped = (prior.expectations || []).filter((e) => e.required && !nextRequiredIds.has(e.id)).map((e) => e.id);
      if (dropped.length > 0 && (!scenario.supersedeReason || scenario.supersedeReason.length < 10)) {
        return persistRejection(
          409,
          'SCENARIO_WEAKENING_REJECTED',
          `Cannot drop required expectations (${dropped.join(', ')}) without an explicit independent acceptor supersedeReason (at least 10 characters).`,
        );
      }
    } else if (scenario.version !== 1) {
      return persistRejection(409, 'INVALID_SCENARIO_VERSION', 'Initial scenario registration must start at version 1.');
    }

    const nextGate = {
      ...gate,
      scenario,
      scenarioHistory: prior
        ? appendBounded(gate.scenarioHistory, {
          scenarioId: prior.scenarioId,
          version: prior.version,
          digest: prior.digest,
          registeredBy: prior.registeredBy,
          registeredAt: prior.registeredAt,
          supersededAt: nowIso,
        }, MAX_SCENARIO_HISTORY_ENTRIES)
        : gate.scenarioHistory,
      // Updating scenario invalidates any prior version execution; old receipts cannot carry over.
      evidence: prior
        ? { ...gate.evidence, scenarioExecution: null }
        : gate.evidence,
      history: appendBounded(gate.history, {
        event: 'scenario_registered',
        scenarioId: scenario.scenarioId,
        version: scenario.version,
        digest: scenario.digest,
        actor: scenario.registeredBy,
        at: nowIso,
      }, MAX_HISTORY_ENTRIES),
    };
    const evaluation = evaluateDeliveryGoalGate({
      workOrder: { ...latest, goalGate: nextGate },
      ...evalCtx,
      recommendedVersions,
      nowMs,
    });
    nextGate.tracking = buildTrackingSnapshot(evaluation);
    return {
      patch: { goalGate: nextGate },
      result: { status: 201, scenario, evaluation },
    };
  });

  if (!mutated.workOrder) return errorReply(404, 'WORK_ORDER_NOT_FOUND', 'Work order not found.');
  if (mutated.result?.status >= 400) {
    return errorReply(
      mutated.result.status,
      mutated.result.code,
      mutated.result.error,
      mutated.result.evaluation ? { evaluation: mutated.result.evaluation } : {},
    );
  }
  return reply(201, { ok: true, scenario: mutated.result.scenario, evaluation: mutated.result.evaluation });
}

function checkWorkOrderBinding(body, workOrder, ledger) {
  if (Object.hasOwn(body, 'roomId') && body.roomId !== workOrder.roomId) return 'roomId mismatch';
  if (Object.hasOwn(body, 'workOrderId') && body.workOrderId !== workOrder.workOrderId) return 'workOrderId mismatch';
  if (Object.hasOwn(body, 'repo') && normalizeRepo(body.repo) !== ledger.repo) return 'repo mismatch';
  if (Object.hasOwn(body, 'prNumber') && Number(body.prNumber) !== ledger.prNumber) return 'prNumber mismatch';
  return '';
}

function isFutureTimestamp(iso, nowMs) {
  return Date.parse(iso) > nowMs + MAX_CLOCK_SKEW_MS;
}

async function handleRecordEvidence(req, { store, env = process.env, recommendedVersions, now = Date.now } = {}) {
  const params = readRouteParams(req);
  if (!params) return errorReply(400, 'INVALID_ROUTE_PARAMS', 'Invalid roomId or workOrderId.');
  const body = await req.json().catch(() => null);
  if (!isPlainObject(body)) return errorReply(400, 'INVALID_BODY', 'Expected a JSON object body.');
  const kind = String(body.kind || '').trim();
  if (!EVIDENCE_KINDS.includes(kind)) {
    return errorReply(400, 'INVALID_EVIDENCE_KIND', `Unsupported evidence kind. Expected one of: ${EVIDENCE_KINDS.join(', ')}.`);
  }

  store ||= getStore(env);
  let auth;
  let authenticatedHost = null;
  if (kind === 'host_effective_receipt') {
    const hostAuth = await authenticateHostRequestAsync(req, store, env);
    const storedNode = hostAuth && typeof store.getAgentNode === 'function'
      ? (hostAuth.agentNode || await store.getAgentNode(hostAuth.hostId))
      : null;
    if (!hostAuth || storedNode?.enabled === false) {
      return errorReply(403, 'HOST_AUTH_REQUIRED', 'Authenticated enabled host credentials are required for host_effective_receipt.');
    }
    authenticatedHost = { ...hostAuth, ...(storedNode ? { agentNode: storedNode } : {}) };
    auth = { ok: true, actorId: hostAuth.hostId, source: 'host_token' };
  } else if (kind === 'host_rollout_authorization') {
    auth = authenticateOwner(req, env);
  } else if (kind === 'independent_scenario') {
    auth = authenticateAcceptor(req, env);
  } else {
    auth = authenticateReleaseReporter(req, env);
  }
  if (!auth.ok) return errorReply(auth.status, auth.code, auth.error);

  const [room, existing] = await Promise.all([
    store.getSession(params.roomId),
    store.getWorkOrder(params.roomId, params.workOrderId),
  ]);
  if (!room || !existing) return errorReply(404, 'WORK_ORDER_NOT_FOUND', 'Work order not found.');

  const nowMs = now();
  const nowIso = new Date(nowMs).toISOString();
  const evalCtx = await loadEvaluationContext(store, existing);
  if (kind === 'deployment_probe' && validStrictId(body.probeHostId) && typeof store.getProtocolProbe === 'function') {
    evalCtx.protocolProbes[body.probeHostId] = await store.getProtocolProbe(body.probeHostId);
  }

  const isHostCaller = auth.source === 'host_token';
  const hostMap = new Map(evalCtx.hosts.filter((h) => h?.hostId).map((h) => [h.hostId, h]));
  const nodeMap = new Map(evalCtx.agentNodes.filter((n) => n?.agentId).map((n) => [n.agentId, n]));

  const mutated = await store.mutateWorkOrder(params.roomId, params.workOrderId, (latest) => {
    const gate = ensureGoalGateState(latest.goalGate);
    if (!gate.dod) {
      return { abort: true, result: { status: 409, code: 'GOAL_GATE_DOD_NOT_REGISTERED', error: 'Register Goal Gate DoD before recording evidence.' } };
    }
    if (gate.settlement?.status === 'settled') {
      return { abort: true, result: { status: 409, code: 'GOAL_GATE_ALREADY_SETTLED', error: 'Goal Gate is already settled and immutable.' } };
    }

    // Authorize host_effective_receipt scope BEFORE any mutation, receipt lookup, or response shaping.
    let authorizedHostScope = null;
    if (kind === 'host_effective_receipt') {
      if (gate.dod.profile !== 'host_rollout') {
        return { abort: true, result: { status: 403, code: 'HOST_NOT_IN_ROLLOUT_SCOPE', error: 'host_effective_receipt only applies to host_rollout DoD.' } };
      }
      const reqHostId = String(body.hostId || '').trim();
      if (!validStrictId(reqHostId) || reqHostId !== authenticatedHost.hostId) {
        return { abort: true, result: { status: 403, code: 'HOST_ID_MISMATCH', error: 'Host effective receipt hostId must match authenticated host credentials.' } };
      }
      const liveHost = hostMap.get(reqHostId) || null;
      const agentNode = nodeMap.get(reqHostId) || authenticatedHost.agentNode || null;
      const storedAdapterType = liveHost?.adapterType || agentNode?.adapterType || '';
      const reqAdapterType = String(body.adapterType || '').trim();
      if (!storedAdapterType || !HOST_ADAPTER_TYPES.includes(storedAdapterType)
        || reqAdapterType !== storedAdapterType
        || !gate.dod.hostRollout.applicableAdapters.includes(reqAdapterType)) {
        return { abort: true, result: { status: 403, code: 'HOST_NOT_IN_ROLLOUT_SCOPE', error: `Host "${reqHostId}" is not a registered applicable host for adapter "${reqAdapterType || 'unknown'}".` } };
      }
      const targetIds = resolveTargetHostIdsForAdapter(reqAdapterType, gate.dod.hostRollout, hostMap, nodeMap);
      if (!targetIds.includes(reqHostId)) {
        return { abort: true, result: { status: 403, code: 'HOST_NOT_IN_ROLLOUT_SCOPE', error: `Host "${reqHostId}" is not in the authorized target host list for "${reqAdapterType}".` } };
      }
      authorizedHostScope = { hostId: reqHostId, adapterType: reqAdapterType, liveHost, targetIds };
    }

    const ledger = extractLedgerPremergeAndMerge(latest);
    const implementers = collectImplementerIdentities(latest, gate.dod);
    const receiptId = normalizeReceiptId(body.receiptId || body.evidenceId || '');
    if (!receiptId) {
      return { abort: true, result: { status: 400, code: 'MISSING_RECEIPT_ID', error: 'Provide a unique receiptId/evidenceId (4..96 safe chars).' } };
    }

    const persistRejected = (status, code, error, { recordSynthetic = false, pendingDeployment = null } = {}) => {
      const nextGate = {
        ...gate,
        ...(pendingDeployment ? {
          evidence: {
            ...gate.evidence,
            deployment: gate.evidence.deployment?.status === 'confirmed' ? gate.evidence.deployment : pendingDeployment,
          },
        } : {}),
        ...(recordSynthetic ? {
          syntheticRuns: appendBounded(gate.syntheticRuns, {
            kind,
            receiptId,
            actor: auth.actorId,
            at: nowIso,
            cannotSettleLiveGoal: true,
          }, MAX_SYNTHETIC_RUN_ENTRIES),
        } : {}),
        rejectedEvidence: appendBounded(gate.rejectedEvidence, {
          kind,
          receiptId,
          code,
          reason: error.slice(0, 240),
          actor: auth.actorId,
          at: nowIso,
        }, MAX_REJECTED_ENTRIES),
        history: appendBounded(gate.history, {
          event: 'evidence_rejected',
          kind,
          receiptId,
          code,
          actor: auth.actorId,
          at: nowIso,
        }, MAX_HISTORY_ENTRIES),
      };
      const evaluation = evaluateDeliveryGoalGate({
        workOrder: { ...latest, goalGate: nextGate },
        ...evalCtx,
        recommendedVersions,
        nowMs,
      });
      nextGate.tracking = buildTrackingSnapshot(evaluation);
      return {
        patch: { goalGate: nextGate },
        result: { status, code, error, accepted: false, ...(isHostCaller ? {} : { evaluation }) },
      };
    };

    const bindingError = checkWorkOrderBinding(body, latest, ledger);
    if (bindingError) {
      return persistRejected(409, 'EVIDENCE_BINDING_MISMATCH', `Evidence work-order binding failed: ${bindingError}.`);
    }

    const payloadDigest = canonicalHash({ kind, body });
    const receiptScope = kind === 'host_effective_receipt'
      ? `host_effective_receipt:${authorizedHostScope.hostId}`
      : kind === 'host_manifest'
        ? `host_manifest:${String(body.adapterType || '').trim()}`
        : kind;
    const priorReceipt = gate.receiptIndex?.[receiptId];
    if (priorReceipt) {
      if (priorReceipt.digest === payloadDigest && priorReceipt.kind === kind) {
        if (isHostCaller) {
          return {
            abort: true,
            result: {
              status: 200,
              accepted: true,
              deduplicated: true,
              hostAck: {
                receiptId,
                hostId: authorizedHostScope.hostId,
                adapterType: authorizedHostScope.adapterType,
              },
            },
          };
        }
        const evaluation = evaluateDeliveryGoalGate({
          workOrder: latest,
          ...evalCtx,
          recommendedVersions,
          nowMs,
        });
        return { abort: true, result: { status: 200, accepted: true, deduplicated: true, evaluation } };
      }
      return persistRejected(409, 'REPLAYED_EVIDENCE_ID', `receiptId "${receiptId}" was already consumed by different evidence.`);
    }

    if (!ledger.mergeConsistent || !ledger.mergeCommitSha) {
      return persistRejected(409, 'MERGE_NOT_CONFIRMED', 'Cannot record post-merge evidence before PR merge is confirmed in the server ledger.');
    }

    const isSynthetic = body.synthetic === true
      || String(body.environmentKind || '').trim().toLowerCase() === 'synthetic';

    let nextEvidence = { ...gate.evidence };
    let nextReleaseStatus = { ...(latest.releaseStatus || {}) };
    let observationPassed = true;

    if (kind === 'deployment') {
      if (gate.dod.profile === 'merge_only') {
        return persistRejected(409, 'NODE_NOT_APPLICABLE', 'Deployment evidence is not applicable for merge_only DoD.');
      }
      if (isSynthetic || String(body.environmentKind || 'authorized_live').trim() !== 'authorized_live') {
        return persistRejected(409, 'SYNTHETIC_EVIDENCE_NOT_LIVE', 'Synthetic or non-authorized deployment evidence cannot satisfy live deployment.', { recordSynthetic: isSynthetic });
      }
      const depStatus = String(body.status || 'confirmed').trim().toLowerCase();
      const deploymentTarget = normalizeTarget(body.deploymentTarget || gate.dod.deploymentTarget || '');
      const deployedCommitSha = normalizeFullSha(body.deployedCommitSha || body.manifestCommitSha || body.commitSha || '');
      const deployedAt = normalizeIsoTimestamp(body.deployedAt || body.verifiedAt || nowIso);
      const manifestSha256 = normalizeHexDigest(body.manifestSha256 || body.sha256 || '');
      const version = parseSemver(body.version || body.manifestVersion || '')?.normalized || '';
      if (['triggered', 'queued', 'in_progress', 'workflow_dispatched'].includes(depStatus)) {
        return persistRejected(
          409,
          'DEPLOYMENT_WORKFLOW_ONLY_NOT_CONFIRMED',
          `Deployment status "${depStatus}" is only a workflow trigger and does not verify deployed manifest/commit.`,
          {
            pendingDeployment: {
              receiptId,
              status: depStatus,
              deploymentTarget,
              deployedCommitSha,
              deployedAt: deployedAt || nowIso,
              reportedBy: auth.actorId,
            },
          },
        );
      }
      if (depStatus !== 'confirmed') {
        return persistRejected(400, 'INVALID_DEPLOYMENT_STATUS', 'Deployment status must be "confirmed".');
      }
      if (!deploymentTarget || (gate.dod.deploymentTarget && deploymentTarget !== gate.dod.deploymentTarget)) {
        return persistRejected(409, 'DEPLOYMENT_TARGET_MISMATCH', `Deployment target "${deploymentTarget}" does not match DoD target "${gate.dod.deploymentTarget}".`);
      }
      const currentDeployment = deploymentEvidence(gate, ledger, latest.releaseStatus);
      if (currentDeployment?.source === POST_MERGE_DEPLOY_SOURCE && currentDeployment.status === 'confirmed'
        && currentDeployment.deployedCommitSha !== ledger.mergeCommitSha) {
        return persistRejected(409, 'EVIDENCE_SHA_MISMATCH', 'A direct merge-SHA receipt cannot replace the observed production batch.');
      }
      if (!deployedCommitSha || deployedCommitSha !== ledger.mergeCommitSha) {
        return persistRejected(
          409,
          'EVIDENCE_SHA_MISMATCH',
          `Deployment commit SHA "${deployedCommitSha || 'missing'}" does not match confirmed merge commit "${ledger.mergeCommitSha}".`,
        );
      }
      if (!deployedAt || isFutureTimestamp(deployedAt, nowMs) || Date.parse(deployedAt) < Date.parse(ledger.mergedAt)) {
        return persistRejected(409, 'STALE_EVIDENCE_TIMESTAMP', 'Deployment timestamp must be on or after merge time and not in the future.');
      }
      if (!manifestSha256 && !version) {
        return persistRejected(400, 'DEPLOYMENT_MANIFEST_METADATA_MISSING', 'Deployment confirmation requires manifestSha256 or semver version.');
      }
      nextEvidence.deployment = {
        receiptId,
        status: 'confirmed',
        environmentKind: 'authorized_live',
        synthetic: false,
        deploymentTarget,
        deployedCommitSha,
        ...(version ? { version } : {}),
        ...(manifestSha256 ? { manifestSha256 } : {}),
        deployedAt,
        reportedBy: auth.actorId,
      };
      nextReleaseStatus = {
        ...nextReleaseStatus,
        ...mergedReleaseFields(ledger.declaredTrack || nextReleaseStatus.probeTrack),
        merged: nextReleaseStatus.merged || {
          status: 'confirmed',
          prNumber: ledger.prNumber,
          sha: ledger.mergeCommitSha,
          verifiedAt: ledger.mergedAt,
        },
        deployed: {
          status: 'confirmed',
          sha: deployedCommitSha,
          ...(version ? { version } : {}),
          ...(manifestSha256 ? { sha256: manifestSha256 } : {}),
          verifiedAt: deployedAt,
        },
        stage: 'deployed',
        deployedCommit: deployedCommitSha,
        liveVerified: false,
      };
    } else if (kind === 'host_manifest') {
      if (gate.dod.profile !== 'host_rollout') {
        return persistRejected(409, 'NODE_NOT_APPLICABLE', 'host_manifest evidence only applies to host_rollout DoD.');
      }
      if (isSynthetic) {
        return persistRejected(409, 'SYNTHETIC_EVIDENCE_NOT_LIVE', 'Synthetic host manifest cannot satisfy live host rollout.', { recordSynthetic: true });
      }
      const adapterType = String(body.adapterType || '').trim();
      if (!HOST_ADAPTER_TYPES.includes(adapterType) || !gate.dod.hostRollout.applicableAdapters.includes(adapterType)) {
        return persistRejected(409, 'HOST_ADAPTER_NOT_APPLICABLE', `Adapter "${adapterType}" is not applicable in registered DoD.`);
      }
      const commitSha = normalizeFullSha(body.commitSha || body.deployedCommitSha || '');
      const version = parseSemver(body.version || body.manifestVersion || '')?.normalized || '';
      const sha256 = normalizeHex64(body.sha256 || body.manifestSha256 || '');
      const publishedAt = normalizeIsoTimestamp(body.publishedAt || body.verifiedAt || nowIso);
      const minShellVersion = body.minShellVersion ? (parseSemver(body.minShellVersion)?.normalized || '') : '';
      const binding = hostReleaseBinding(deploymentEvidence(gate, ledger, latest.releaseStatus), ledger, latest.releaseStatus, adapterType);
      if (body.minShellVersion && !minShellVersion) {
        return persistRejected(400, 'INVALID_MIN_SHELL_VERSION', 'Invalid semver for minShellVersion.');
      }
      if (!binding.commitSha) {
        return persistRejected(409, 'HOST_RELEASE_TARGET_UNCONFIRMED', 'The production adapter artifact is not verified yet.');
      }
      if (!commitSha || commitSha !== binding.commitSha) {
        return persistRejected(409, 'EVIDENCE_SHA_MISMATCH', `Host manifest commit "${commitSha || 'missing'}" does not match the verified adapter target "${binding.commitSha}".`);
      }
      if (!version || !sha256) {
        return persistRejected(400, 'INVALID_HOST_MANIFEST', 'Host manifest requires valid semver version and 64-char sha256 digest.');
      }
      if (!hostManifestMatches({ commitSha, version, sha256, minShellVersion }, binding)) {
        return persistRejected(409, 'HOST_MANIFEST_TARGET_MISMATCH', 'Host manifest does not match verified production version, digest, or shell requirement.');
      }
      if (!publishedAt || isFutureTimestamp(publishedAt, nowMs) || Date.parse(publishedAt) < Date.parse(ledger.mergedAt)) {
        return persistRejected(409, 'STALE_EVIDENCE_TIMESTAMP', 'Host manifest publishedAt must be on or after merge time and not in the future.');
      }
      const recVers = resolveRecommendedVersions(recommendedVersions);
      const requiredVersion = maxSemver(recVers?.[adapterType] || '', gate.dod.hostRollout.requiredVersions?.[adapterType] || '');
      if (requiredVersion && compareSemver(version, requiredVersion) < 0) {
        return persistRejected(409, 'HOST_MANIFEST_VERSION_BELOW_RECOMMENDED', `Manifest version ${version} is lower than required/recommended version ${requiredVersion} for "${adapterType}".`);
      }
      nextEvidence.hostManifests = {
        ...nextEvidence.hostManifests,
        [adapterType]: {
          receiptId,
          adapterType,
          commitSha,
          version,
          sha256,
          publishedAt,
          synthetic: false,
          ...(minShellVersion ? { minShellVersion } : {}),
          ...(body.minShellVersionBump === true ? { minShellVersionBump: true } : {}),
          ...(body.requiresHostRestart === true ? { requiresHostRestart: true } : {}),
          reportedBy: auth.actorId,
        },
      };
    } else if (kind === 'host_rollout_authorization') {
      if (gate.dod.profile !== 'host_rollout') {
        return persistRejected(409, 'NODE_NOT_APPLICABLE', 'host_rollout_authorization only applies to host_rollout DoD.');
      }
      const adapterType = String(body.adapterType || 'all').trim();
      if (adapterType !== 'all' && !HOST_ADAPTER_TYPES.includes(adapterType)) {
        return persistRejected(400, 'INVALID_ADAPTER_TYPE', 'adapterType must be "dsh", "copilot-cli", or "all".');
      }
      const mergeCommitSha = normalizeFullSha(body.mergeCommitSha || '');
      const targetVersion = parseSemver(body.targetVersion || '')?.normalized || '';
      const approvedAt = normalizeIsoTimestamp(body.approvedAt || nowIso);
      const note = normalizeText(body.note || '', 240);
      if (!mergeCommitSha || mergeCommitSha !== ledger.mergeCommitSha) {
        return persistRejected(409, 'EVIDENCE_SHA_MISMATCH', 'host_rollout_authorization must bind to exact confirmed mergeCommitSha.');
      }
      if (!targetVersion) {
        return persistRejected(400, 'INVALID_TARGET_VERSION', 'host_rollout_authorization requires a valid semver targetVersion.');
      }
      if (!approvedAt || isFutureTimestamp(approvedAt, nowMs) || Date.parse(approvedAt) < Date.parse(ledger.mergedAt)) {
        return persistRejected(409, 'STALE_EVIDENCE_TIMESTAMP', 'Authorization timestamp must be on or after merge time.');
      }
      if (implementers.has(auth.actorId.toLowerCase())) {
        return persistRejected(403, 'IMPLEMENTER_CANNOT_AUTHORIZE_ROLLOUT', 'Implementer cannot self-authorize host rollout/restart.');
      }
      nextEvidence.hostRolloutAuthorizations = {
        ...nextEvidence.hostRolloutAuthorizations,
        [adapterType]: {
          receiptId,
          adapterType,
          mergeCommitSha,
          targetVersion,
          approvedBy: auth.actorId,
          approvedAt,
          ...(note ? { note } : {}),
        },
      };
    } else if (kind === 'host_effective_receipt') {
      if (isSynthetic) {
        return persistRejected(409, 'SYNTHETIC_EVIDENCE_NOT_LIVE', 'Synthetic host effective receipt cannot satisfy live host rollout.', { recordSynthetic: true });
      }
      const { hostId, adapterType, liveHost, targetIds } = authorizedHostScope;
      const manifest = gate.evidence.hostManifests?.[adapterType];
      if (!manifest) {
        return persistRejected(409, 'HOST_MANIFEST_MISSING', `No release manifest recorded for "${adapterType}" before host receipt.`);
      }
      const binding = hostReleaseBinding(deploymentEvidence(gate, ledger, latest.releaseStatus), ledger, latest.releaseStatus, adapterType);
      if (!hostManifestMatches(manifest, binding)) {
        return persistRejected(409, 'HOST_MANIFEST_TARGET_MISMATCH', 'Current host manifest does not match the verified release target.');
      }
      const deployedCommitSha = normalizeFullSha(body.deployedCommitSha || body.commitSha || '');
      const runningVersion = parseSemver(body.runningVersion || body.adapterVersion || '')?.normalized || '';
      const manifestSha256 = normalizeHex64(body.manifestSha256 || '');
      const effectiveAt = normalizeIsoTimestamp(body.effectiveAt || nowIso);
      const reportedShellVersion = body.shellVersion !== undefined
        ? (parseSemver(body.shellVersion)?.normalized || '')
        : '';
      if (body.shellVersion !== undefined && !reportedShellVersion) {
        return persistRejected(400, 'INVALID_SHELL_VERSION', 'shellVersion must be a valid semver string.');
      }
      if (body.interruptedActiveTurn === true) {
        return persistRejected(409, 'HOST_ACTIVE_TURN_INTERRUPTED', 'Host rollout receipts that interrupted active turns are rejected.');
      }
      const liveCapacity = liveHost ? normalizeHostCapacity(liveHost) : { busy: false, activeTurnsCount: 0 };
      if (liveCapacity.busy) {
        return persistRejected(409, 'HOST_ACTIVE_TURN_DEFERRED', `Host "${hostId}" has active turns; rollout must stay deferred until active turns finish.`);
      }
      if (deployedCommitSha !== binding.deployedCommitSha) {
        return persistRejected(409, 'EVIDENCE_SHA_MISMATCH', `Host receipt commit "${deployedCommitSha || 'missing'}" does not match the deployment "${binding.deployedCommitSha}".`);
      }
      if (runningVersion !== manifest.version || manifestSha256 !== manifest.sha256) {
        return persistRejected(409, 'HOST_RECEIPT_MANIFEST_MISMATCH', `Host receipt version/digest (${runningVersion}) does not match published manifest (${manifest.version}).`);
      }
      if (!effectiveAt || isFutureTimestamp(effectiveAt, nowMs) || Date.parse(effectiveAt) < Date.parse(manifest.publishedAt)) {
        return persistRejected(409, 'STALE_EVIDENCE_TIMESTAMP', 'Host receipt effectiveAt must be on or after manifest publication time.');
      }
      const { restartRequired, minShellVersion } = computeAdapterRestartRequirement(
        gate.dod.hostRollout,
        manifest,
        targetIds,
        hostMap,
      );
      if (restartRequired || body.restartedHost === true) {
        const authRec = gate.evidence.hostRolloutAuthorizations?.[adapterType]
          || gate.evidence.hostRolloutAuthorizations?.all || null;
        const authValid = Boolean(
          authRec
          && authRec.mergeCommitSha === ledger.mergeCommitSha
          && authRec.targetVersion === manifest.version
          && authRec.approvedBy && !implementers.has(authRec.approvedBy.toLowerCase())
          && authRec.approvedAt
          && Date.parse(authRec.approvedAt) >= Date.parse(ledger.mergedAt)
          && Date.parse(effectiveAt) >= Date.parse(authRec.approvedAt),
        );
        if (!authValid) {
          return persistRejected(409, 'HOST_RESTART_UNAUTHORIZED', `Explicit owner authorization for "${adapterType}"@${manifest.version} issued before rollout is required.`);
        }
      }
      if (minShellVersion) {
        const effectiveShell = reportedShellVersion || (liveHost?.shellVersion ? (parseSemver(liveHost.shellVersion)?.normalized || '') : '');
        if (!effectiveShell || compareSemver(effectiveShell, minShellVersion) < 0) {
          return persistRejected(
            409,
            'HOST_SHELL_VERSION_BELOW_MINIMUM',
            `Host "${hostId}" shellVersion "${effectiveShell || 'missing'}" is below required minShellVersion "${minShellVersion}".`,
          );
        }
      }
      const normalizedShell = reportedShellVersion
        || (minShellVersion && liveHost?.shellVersion ? parseSemver(liveHost.shellVersion).normalized : '');
      const existingHostReceipt = gate.evidence.hostEffectiveReceipts?.[hostId];
      if (existingHostReceipt
        && existingHostReceipt.deployedCommitSha === deployedCommitSha
        && existingHostReceipt.runningVersion === runningVersion
        && existingHostReceipt.manifestSha256 === manifestSha256
        && (existingHostReceipt.shellVersion || '') === normalizedShell) {
        return {
          abort: true,
          result: {
            status: 200,
            accepted: true,
            deduplicated: true,
            hostAck: {
              receiptId: existingHostReceipt.receiptId,
              hostId: existingHostReceipt.hostId,
              adapterType: existingHostReceipt.adapterType,
              deployedCommitSha: existingHostReceipt.deployedCommitSha,
              runningVersion: existingHostReceipt.runningVersion,
              ...(existingHostReceipt.shellVersion ? { shellVersion: existingHostReceipt.shellVersion } : {}),
              effectiveAt: existingHostReceipt.effectiveAt,
            },
          },
        };
      }
      nextEvidence.hostEffectiveReceipts = {
        ...nextEvidence.hostEffectiveReceipts,
        [hostId]: {
          receiptId,
          hostId,
          adapterType,
          deployedCommitSha,
          runningVersion,
          ...(normalizedShell ? { shellVersion: normalizedShell } : {}),
          manifestSha256,
          effectiveAt,
          synthetic: false,
          interruptedActiveTurn: false,
        },
      };
    } else if (kind === 'deployment_probe') {
      if (gate.dod.profile === 'merge_only') {
        return persistRejected(409, 'NODE_NOT_APPLICABLE', 'deployment_probe is not applicable for merge_only DoD.');
      }
      if (isSynthetic || String(body.environmentKind || 'authorized_live').trim() !== 'authorized_live') {
        return persistRejected(409, 'SYNTHETIC_EVIDENCE_NOT_LIVE', 'Synthetic probe result cannot satisfy authorized live deployment probe.', { recordSynthetic: isSynthetic });
      }
      const dep = deploymentEvidence(gate, ledger, latest.releaseStatus);
      if (!deploymentMatchesMerge(dep, ledger)) {
        return persistRejected(409, 'DEPLOYMENT_NOT_CONFIRMED', 'Confirmed deployment matching merge commit is required before recording a deployment probe.');
      }
      const deployedCommitSha = normalizeFullSha(body.deployedCommitSha || body.commitSha || '');
      const deploymentTarget = normalizeTarget(body.deploymentTarget || dep.deploymentTarget || '');
      const probeTrack = String(body.probeTrack || body.track || '').trim();
      const checkedAt = normalizeIsoTimestamp(body.checkedAt || nowIso);
      const probeEvidence = normalizeText(body.probeEvidence || '', 1000);
      if (typeof body.liveVerified !== 'boolean') {
        return persistRejected(400, 'INVALID_PROBE_RESULT', 'deployment_probe requires boolean liveVerified.');
      }
      if (deployedCommitSha !== dep.deployedCommitSha) {
        return persistRejected(409, 'EVIDENCE_SHA_MISMATCH', `Probe commit "${deployedCommitSha || 'missing'}" does not match deployed commit "${dep.deployedCommitSha}".`);
      }
      if (deploymentTarget !== dep.deploymentTarget) {
        return persistRejected(409, 'PROBE_TARGET_MISMATCH', `Probe target "${deploymentTarget}" does not match deployment target "${dep.deploymentTarget}".`);
      }
      if (!LIVE_E2E_TRACKS.includes(probeTrack) || probeTrack === 'exempt') {
        return persistRejected(400, 'INVALID_LIVE_PROBE_TRACK', `probeTrack must be a non-exempt live_e2e track.`);
      }
      if (ledger.declaredTrack && ledger.declaredTrack !== 'exempt' && probeTrack !== ledger.declaredTrack) {
        return persistRejected(409, 'PROBE_TRACK_MISMATCH', `probeTrack "${probeTrack}" does not match declared PR live_e2e track "${ledger.declaredTrack}".`);
      }
      if (!checkedAt || isFutureTimestamp(checkedAt, nowMs) || Date.parse(checkedAt) < Date.parse(dep.deployedAt)) {
        return persistRejected(409, 'STALE_EVIDENCE_TIMESTAMP', 'Probe checkedAt must be on or after deployment timestamp and not in the future.');
      }
      if (!probeEvidence) {
        return persistRejected(400, 'DEPLOYMENT_PROBE_EVIDENCE_MISSING', 'Non-empty probeEvidence is required.');
      }
      const probeHostId = validStrictId(body.probeHostId) ? body.probeHostId : '';
      const probeRunId = normalizeReceiptId(body.probeRunId || '');
      if (Boolean(body.probeHostId) !== Boolean(body.probeRunId)
        || (Boolean(body.probeHostId) && (!probeHostId || !probeRunId))) {
        return persistRejected(400, 'INCOMPLETE_PROTOCOL_PROBE_REF', 'Supply both valid probeHostId and probeRunId together when linking a protocol_live probe.');
      }
      let verifiedProtocolProbe = null;
      if (probeTrack === 'protocol_live' && body.liveVerified === true) {
        if (!probeHostId || !probeRunId) {
          return persistRejected(400, 'PROTOCOL_PROBE_REF_REQUIRED', 'Passing protocol_live probe evidence must reference a server-verified probeHostId and probeRunId.');
        }
        const slot = evalCtx.protocolProbes[probeHostId];
        const value = slot?.value || null;
        const slotReceivedAt = normalizeIsoTimestamp(value?.receivedAt || '');
        if (!value || value.runId !== probeRunId || value.hostId !== probeHostId
          || value.track !== 'protocol_live' || value.status !== 'passed'
          || value.dryRun !== true || value.targetDeploymentCommit !== dep.deployedCommitSha
          || !slotReceivedAt || Date.parse(slotReceivedAt) < Date.parse(dep.deployedAt)) {
          return persistRejected(409, 'PROTOCOL_LIVE_PROBE_UNCONFIRMED', 'Server protocol probe ledger does not confirm a post-deploy passing run for this host and commit.');
        }
        verifiedProtocolProbe = buildProtocolProbeSnapshot({
          roomId: latest.roomId,
          workOrderId: latest.workOrderId,
          slotValue: value,
        });
      }
      const stage = body.liveVerified ? 'live_verified' : 'live_failed';
      observationPassed = body.liveVerified === true;
      nextEvidence.deploymentProbe = {
        receiptId,
        environmentKind: 'authorized_live',
        synthetic: false,
        stage,
        liveVerified: body.liveVerified === true,
        probeTrack,
        deployedCommitSha,
        deploymentTarget,
        checkedAt,
        probeEvidence,
        ...(probeHostId ? { probeHostId } : {}),
        ...(probeRunId ? { probeRunId } : {}),
        ...(verifiedProtocolProbe ? { verifiedProtocolProbe } : {}),
        reportedBy: auth.actorId,
      };
      nextReleaseStatus = {
        ...nextReleaseStatus,
        stage,
        deployedCommit: deployedCommitSha,
        liveVerified: body.liveVerified === true,
        probeTrack,
        probeEvidence,
        checkedAt,
      };
    } else if (kind === 'independent_scenario') {
      if (String(body.actorRole || '').trim().toLowerCase() === 'implementer') {
        return persistRejected(403, 'IMPLEMENTER_CANNOT_REPORT_SCENARIO', 'Implementer cannot submit independent user scenario execution results.');
      }
      if (isSynthetic || String(body.environmentKind || 'authorized_live').trim() !== 'authorized_live') {
        return persistRejected(409, 'SYNTHETIC_EVIDENCE_NOT_LIVE', 'Synthetic scenario execution cannot substitute for authorized live acceptance.', { recordSynthetic: isSynthetic });
      }
      const scenario = gate.scenario;
      if (!scenario) {
        return persistRejected(409, 'INDEPENDENT_SCENARIO_NOT_REGISTERED', 'Register an independent versioned Scenario before submitting execution evidence.');
      }
      const integrity = verifyScenarioIntegrity(scenario);
      if (!integrity.valid) {
        return persistRejected(409, 'SCENARIO_TAMPERED', `Registered Scenario integrity check failed (${integrity.reason}).`);
      }
      const executedBy = normalizeActorId(body.executedBy || auth.actorId);
      if (!executedBy || implementers.has(auth.actorId.toLowerCase()) || implementers.has(executedBy.toLowerCase())) {
        return persistRejected(403, 'IMPLEMENTER_CANNOT_REPORT_SCENARIO', 'Scenario execution must be reported by an independent acceptor, not an implementer.');
      }
      const scenarioId = String(body.scenarioId || '').trim();
      const scenarioVersion = Number(body.scenarioVersion);
      const scenarioDigest = normalizeHex64(body.scenarioDigest || '');
      if (scenarioId !== scenario.scenarioId || scenarioVersion !== scenario.version || scenarioDigest !== scenario.digest) {
        return persistRejected(
          409,
          'SCENARIO_VERSION_OR_DIGEST_MISMATCH',
          `Scenario execution must bind to active "${scenario.scenarioId}" v${scenario.version} digest ${scenario.digest.slice(0, 12)}.`,
        );
      }
      if (Object.hasOwn(body, 'expectations') || Object.hasOwn(body, 'steps')) {
        return persistRejected(409, 'SCENARIO_INLINE_OVERRIDE_REJECTED', 'Execution payload cannot override or replace registered scenario steps or expectations.');
      }
      const rawCommitProvided = body.deployedCommitSha !== undefined || body.commitSha !== undefined;
      let deployedCommitSha = normalizeFullSha(body.deployedCommitSha || body.commitSha || '');
      let deploymentTarget = normalizeTarget(body.deploymentTarget || '');
      const executedAt = normalizeIsoTimestamp(body.executedAt || nowIso);
      if (!executedAt || isFutureTimestamp(executedAt, nowMs)) {
        return persistRejected(409, 'STALE_EVIDENCE_TIMESTAMP', 'Scenario executedAt must be a valid non-future ISO timestamp.');
      }
      if (gate.dod.profile !== 'merge_only') {
        const dep = deploymentEvidence(gate, ledger, latest.releaseStatus);
        if (!deploymentMatchesMerge(dep, ledger)) {
          return persistRejected(409, 'DEPLOYMENT_NOT_CONFIRMED', 'Confirmed deployment is required before reporting live scenario results.');
        }
        if (deployedCommitSha !== dep.deployedCommitSha) {
          return persistRejected(409, 'EVIDENCE_SHA_MISMATCH', `Scenario commit "${deployedCommitSha || 'missing'}" does not match deployed commit "${dep.deployedCommitSha}".`);
        }
        if (deploymentTarget !== dep.deploymentTarget) {
          return persistRejected(409, 'SCENARIO_TARGET_MISMATCH', `Scenario target "${deploymentTarget}" does not match deployment target "${dep.deploymentTarget}".`);
        }
        if (Date.parse(executedAt) < Date.parse(dep.deployedAt)) {
          return persistRejected(409, 'STALE_EVIDENCE_TIMESTAMP', 'Scenario executedAt precedes deployment timestamp.');
        }
      } else {
        if (rawCommitProvided && deployedCommitSha !== ledger.mergeCommitSha) {
          return persistRejected(409, 'EVIDENCE_SHA_MISMATCH', `Scenario commit "${deployedCommitSha || 'invalid'}" does not match confirmed merge commit "${ledger.mergeCommitSha}".`);
        }
        if (Date.parse(executedAt) < Date.parse(ledger.mergedAt)) {
          return persistRejected(409, 'STALE_EVIDENCE_TIMESTAMP', 'Scenario executedAt precedes merge timestamp.');
        }
        deployedCommitSha = ledger.mergeCommitSha;
      }

      const observedHostVersions = {};
      if (gate.dod.profile === 'host_rollout') {
        if (!isPlainObject(body.observedHostVersions)) {
          return persistRejected(400, 'MISSING_OBSERVED_HOST_VERSIONS', 'host_rollout scenario evidence must include observedHostVersions for all applicable adapters.');
        }
        for (const adapter of gate.dod.hostRollout.applicableAdapters) {
          const ver = parseSemver(body.observedHostVersions[adapter])?.normalized || '';
          if (!ver) {
            return persistRejected(400, 'INVALID_OBSERVED_HOST_VERSIONS', `observedHostVersions.${adapter} must be a valid semver.`);
          }
          observedHostVersions[adapter] = ver;
        }
      }

      if (typeof body.passed !== 'boolean' || !Array.isArray(body.expectationResults)) {
        return persistRejected(400, 'INVALID_SCENARIO_EXECUTION', 'Scenario evidence requires boolean passed and expectationResults array.');
      }
      const allowedExpIds = new Set(scenario.expectations.map((e) => e.id));
      const expectationResults = [];
      const seenExpIds = new Set();
      for (const item of body.expectationResults.slice(0, 40)) {
        if (!isPlainObject(item) || typeof item.id !== 'string' || !allowedExpIds.has(item.id)
          || seenExpIds.has(item.id) || typeof item.passed !== 'boolean') {
          return persistRejected(400, 'INVALID_EXPECTATION_RESULT', 'Each expectationResults entry must match a unique registered expectation id and boolean passed.');
        }
        seenExpIds.add(item.id);
        expectationResults.push({
          id: item.id,
          passed: item.passed,
          ...(item.detail ? { detail: normalizeText(item.detail, 240) } : {}),
        });
      }
      const allRequiredPassed = scenario.expectations
        .filter((e) => e.required)
        .every((e) => expectationResults.some((r) => r.id === e.id && r.passed === true));
      const effectivePassed = body.passed === true && allRequiredPassed;
      observationPassed = effectivePassed;

      nextEvidence.scenarioExecution = {
        receiptId,
        environmentKind: 'authorized_live',
        synthetic: false,
        scenarioId,
        scenarioVersion,
        scenarioDigest,
        deployedCommitSha,
        ...(deploymentTarget ? { deploymentTarget } : {}),
        ...(Object.keys(observedHostVersions).length ? { observedHostVersions } : {}),
        passed: effectivePassed,
        expectationResults,
        evidenceSummary: normalizeText(body.evidenceSummary || '', 500),
        executedBy,
        executedAt,
      };
    }

    const nextGate = {
      ...gate,
      evidence: nextEvidence,
      receiptIndex: recordReceiptIndex(gate.receiptIndex, receiptId, {
        kind,
        scope: receiptScope,
        digest: payloadDigest,
        at: nowIso,
      }),
      history: appendBounded(gate.history, {
        event: 'evidence_recorded',
        kind,
        receiptId,
        observationPassed,
        actor: auth.actorId,
        at: nowIso,
      }, MAX_HISTORY_ENTRIES),
    };

    const previewOrder = { ...latest, goalGate: nextGate, releaseStatus: nextReleaseStatus };
    const evaluation = evaluateDeliveryGoalGate({
      workOrder: previewOrder,
      ...evalCtx,
      recommendedVersions,
      nowMs,
    });
    if (gate.dod.profile === 'host_rollout' && nextReleaseStatus.hostUpdated?.source !== POST_MERGE_DEPLOY_SOURCE) {
      if (evaluation.nodes.host_rollout.status === 'passed') {
        const versionsSummary = gate.dod.hostRollout.applicableAdapters
          .map((adapter) => `${adapter}@${evaluation.auditChain.hostVersions[adapter]?.manifestVersion || ''}`)
          .join(', ');
        nextReleaseStatus = {
          ...nextReleaseStatus,
          hostUpdated: {
            status: 'confirmed',
            sha: evaluation.auditChain.deployedCommitSha || ledger.mergeCommitSha,
            verifiedAt: nowIso,
            note: versionsSummary.slice(0, 120),
          },
        };
      } else {
        const pendingAdapters = gate.dod.hostRollout.applicableAdapters
          .filter((adapter) => !evaluation.auditChain.hostVersions[adapter]?.converged);
        nextReleaseStatus = {
          ...nextReleaseStatus,
          hostUpdated: {
            status: 'pending',
            note: `Pending host adapters: ${pendingAdapters.join(', ')}`.slice(0, 120),
          },
        };
      }
    }
    nextGate.tracking = buildTrackingSnapshot(evaluation);
    if (isHostCaller) {
      const savedReceipt = nextEvidence.hostEffectiveReceipts[authorizedHostScope.hostId];
      return {
        patch: { goalGate: nextGate, releaseStatus: nextReleaseStatus },
        result: {
          status: 200,
          accepted: true,
          deduplicated: false,
          hostAck: {
            receiptId: savedReceipt.receiptId,
            hostId: savedReceipt.hostId,
            adapterType: savedReceipt.adapterType,
            deployedCommitSha: savedReceipt.deployedCommitSha,
            runningVersion: savedReceipt.runningVersion,
            ...(savedReceipt.shellVersion ? { shellVersion: savedReceipt.shellVersion } : {}),
            effectiveAt: savedReceipt.effectiveAt,
            adapterConverged: evaluation.auditChain.hostVersions[savedReceipt.adapterType]?.converged === true,
          },
        },
      };
    }
    return {
      patch: { goalGate: nextGate, releaseStatus: nextReleaseStatus },
      result: { status: 200, accepted: true, deduplicated: false, observationPassed, evaluation },
    };
  });

  if (!mutated.workOrder) return errorReply(404, 'WORK_ORDER_NOT_FOUND', 'Work order not found.');
  if (mutated.result?.status >= 400) {
    return errorReply(
      mutated.result.status,
      mutated.result.code,
      mutated.result.error,
      { accepted: false, ...(!isHostCaller && mutated.result.evaluation ? { evaluation: mutated.result.evaluation } : {}) },
    );
  }
  if (isHostCaller) {
    return reply(200, {
      ok: true,
      accepted: true,
      deduplicated: mutated.result.deduplicated === true,
      receipt: mutated.result.hostAck,
    });
  }
  return reply(200, {
    ok: true,
    accepted: true,
    deduplicated: mutated.result.deduplicated === true,
    ...(mutated.result.observationPassed !== undefined ? { observationPassed: mutated.result.observationPassed } : {}),
    evaluation: mutated.result.evaluation,
  });
}

async function handleSettleGoalGate(req, { store, env = process.env, recommendedVersions, now = Date.now } = {}) {
  const auth = authenticateOwner(req, env);
  if (!auth.ok) return errorReply(auth.status, auth.code, auth.error);
  const params = readRouteParams(req);
  if (!params) return errorReply(400, 'INVALID_ROUTE_PARAMS', 'Invalid roomId or workOrderId.');
  const body = await req.json().catch(() => ({}));
  if (!isPlainObject(body)) return errorReply(400, 'INVALID_BODY', 'Expected a JSON object body.');
  const idempotencyKey = body.idempotencyKey !== undefined ? normalizeReceiptId(body.idempotencyKey) : '';
  if (body.idempotencyKey !== undefined && !idempotencyKey) {
    return errorReply(400, 'INVALID_IDEMPOTENCY_KEY', 'idempotencyKey must be 4..96 safe characters.');
  }
  const handoverNote = normalizeText(body.note || '', 300);

  store ||= getStore(env);
  const [room, existing] = await Promise.all([
    store.getSession(params.roomId),
    store.getWorkOrder(params.roomId, params.workOrderId),
  ]);
  if (!room || !existing) return errorReply(404, 'WORK_ORDER_NOT_FOUND', 'Work order not found.');

  const nowMs = now();
  const nowIso = new Date(nowMs).toISOString();
  const evalCtx = await loadEvaluationContext(store, existing);

  const mutated = await store.mutateWorkOrder(params.roomId, params.workOrderId, async (latest) => {
    const gate = ensureGoalGateState(latest.goalGate);
    const latestProbeHostId = gate.evidence?.deploymentProbe?.probeHostId;
    if (latestProbeHostId && !Object.hasOwn(evalCtx.protocolProbes, latestProbeHostId)
      && typeof store.getProtocolProbe === 'function') {
      evalCtx.protocolProbes[latestProbeHostId] = await store.getProtocolProbe(latestProbeHostId);
    }
    if (gate.settlement?.status === 'settled') {
      const evaluation = evaluateDeliveryGoalGate({
        workOrder: latest,
        ...evalCtx,
        recommendedVersions,
        nowMs,
      });
      if (idempotencyKey && gate.settlement.idempotencyKey && gate.settlement.idempotencyKey === idempotencyKey) {
        return {
          abort: true,
          result: { status: 200, settled: true, deduplicated: true, settlement: gate.settlement, evaluation },
        };
      }
      return {
        abort: true,
        result: {
          status: 409,
          code: 'GOAL_GATE_ALREADY_SETTLED',
          error: 'Goal Gate can only be settled once.',
          settlement: gate.settlement,
          evaluation,
        },
      };
    }

    const evaluation = evaluateDeliveryGoalGate({
      workOrder: latest,
      ...evalCtx,
      recommendedVersions,
      nowMs,
    });
    if (!evaluation.readyToSettle) {
      const nextGate = {
        ...gate,
        tracking: buildTrackingSnapshot(evaluation),
        history: appendBounded(gate.history, {
          event: 'settlement_blocked',
          missingCount: evaluation.missingItems.length,
          firstMissingCode: evaluation.missingItems[0]?.code || '',
          actor: auth.actorId,
          at: nowIso,
        }, MAX_HISTORY_ENTRIES),
      };
      return {
        patch: { goalGate: nextGate },
        result: {
          status: 409,
          code: 'GOAL_GATE_NOT_READY',
          error: `Goal Gate cannot settle: ${evaluation.missingItems[0]?.message || 'applicable nodes remain incomplete.'}`,
          evaluation,
        },
      };
    }

    const settlementId = `gg_settle_${crypto.randomBytes(8).toString('hex')}`;
    const auditSnapshot = structuredClone(evaluation.auditChain);
    const settlementDigest = canonicalHash({
      settlementId,
      roomId: latest.roomId,
      workOrderId: latest.workOrderId,
      auditChain: auditSnapshot,
    });
    const settlement = {
      status: 'settled',
      settlementId,
      ...(idempotencyKey ? { idempotencyKey } : {}),
      settledAt: nowIso,
      settledBy: auth.actorId,
      settlementDigest,
      ...(handoverNote ? { note: handoverNote } : {}),
      auditChainSnapshot: auditSnapshot,
    };
    const nextGate = {
      ...gate,
      settlement,
      history: appendBounded(gate.history, {
        event: 'goal_gate_settled',
        settlementId,
        settlementDigest,
        actor: auth.actorId,
        at: nowIso,
      }, MAX_HISTORY_ENTRIES),
    };
    const settledEvaluation = evaluateDeliveryGoalGate({
      workOrder: { ...latest, goalGate: nextGate },
      ...evalCtx,
      recommendedVersions,
      nowMs,
    });
    nextGate.tracking = buildTrackingSnapshot(settledEvaluation);
    return {
      patch: { goalGate: nextGate },
      result: { status: 200, settled: true, deduplicated: false, settlement, evaluation: settledEvaluation },
    };
  });

  if (!mutated.workOrder) return errorReply(404, 'WORK_ORDER_NOT_FOUND', 'Work order not found.');
  if (mutated.result?.status >= 400) {
    return errorReply(mutated.result.status, mutated.result.code, mutated.result.error, {
      settled: mutated.result.code === 'GOAL_GATE_ALREADY_SETTLED',
      ...(mutated.result.settlement ? { settlement: mutated.result.settlement } : {}),
      ...(mutated.result.evaluation ? { evaluation: mutated.result.evaluation } : {}),
    });
  }
  return reply(200, {
    ok: true,
    settled: true,
    deduplicated: mutated.result.deduplicated === true,
    settlement: mutated.result.settlement,
    evaluation: mutated.result.evaluation,
  });
}

module.exports = {
  GOAL_GATE_SCHEMA_VERSION,
  DOD_PROFILES,
  GOAL_GATE_NODES,
  HOST_ADAPTER_TYPES,
  EVIDENCE_KINDS,
  DEFAULT_OWNERS,
  canonicalJson,
  computeScenarioDigest,
  verifyScenarioIntegrity,
  compareSemver,
  collectImplementerIdentities,
  evaluateDeliveryGoalGate,
  handleRegisterGoalGate,
  handleGetGoalGate,
  handleRegisterScenario,
  handleRecordEvidence,
  handleSettleGoalGate,
};

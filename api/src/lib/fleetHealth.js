'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { normalizeHostCapacity, projectHostTelemetry,
  HOST_ONLINE_TTL_MS, HOST_TELEMETRY_CLOCK_SKEW_MS } = require('./hostCapacity');
const { copilotAuthStatus } = require('./hostCopilotAuth');
const { isValidProfileId, resolveGithubBindingForRepo } = require('./githubAuth');
const { normalizeGithubRepo } = require('./githubRepoAddress');
const { parseAdoGitRepo } = require('./adoGit.cjs');
const { recommendedAdapterRelease, isHostUpdateAvailable, dispatchHostUpdate } = require('./hostUpdates');
const { sanitizeUpgradeHealth, summarizeFleetUpgradeHealth } = require('./upgradeHealth');
const { MAX_LABEL_LENGTH } = require('./agentOperations');
const { mapWithConcurrency } = require('./storeShared');
const { roomSweepSignal, roomSweepRemainingMs, withRoomSweepDeadline } = require('./roomSweepDeadline');

const MINUTE = 60_000;
const COOLDOWN_MS = 24 * 60 * MINUTE;
const OFFLINE_GRACE_MS = 30 * MINUTE;
const SOFT_AGE_MS = 10 * MINUTE;
const SAMPLE_GAP_MS = 15 * MINUTE;
const MAX_SAMPLES_PER_HOST = 48;
const UPDATE = 'version:update_available';
const COPILOT = 'auth:copilot_signed_out';
const OFFLINE = 'host:offline_stale';
const PRESSURE = 'resource:pressure_high';
const AUTO = 'l1_l2_deterministic';
const DIAGNOSE = 'l2_cho_diagnose';
const HUMAN = 'l3_human_required';
const TOOLS = ['git', 'node', 'gh', 'python', 'az', 'dotnet', 'playwright'];
const PROBES = ['spawnPipe', 'githubApi', 'playwrightBrowser'];
const CAPACITY_KEYS = new Set([COPILOT, 'toolchain:missing:git', 'probe:failed:spawnPipe']);
const AUTH_REASON = /\b(?:auth required|unauth\w*|not authenticated|signed out|token|credentials?|ssh (?:auth failed|owner mismatch|(?:target|identity) unverified)|permission denied|forbidden|(?:github|azure) (?:401|403))\b/i;
const GITHUB_OWNER_MISMATCH = /^gh 当前登录账号 \([a-z0-9._-]+\) 与仓库所有者 \([a-z0-9._-]+\) 不一致/i;
const READ_ONLY = { readOnly: true };
const SAMPLES = Symbol('fleetHealthSamples');
const slotKey = (hostId) => `!fleet-health:${hostId}`;
const records = (value) => Array.isArray(value) ? value.filter(Boolean) : [];
const profileId = (id) => id === 'default' || id === 'native' || isValidProfileId(id);
const repoId = (value) => parseAdoGitRepo(value)?.repo || normalizeGithubRepo(value);
const iso = (ms) => new Date(ms).toISOString();
const hash = (value) => createHash('sha256').update(value).digest('hex').slice(0, 32);

function repoDefectKey(prefix, repo) {
  const key = `${prefix}:${repo}`;
  return key.length <= MAX_LABEL_LENGTH && normalizeGithubRepo(repo) === repo ? key : `${prefix}:repo_sha256:${hash(repo)}`;
}

function validFleetDefectKey(key) {
  if (typeof key !== 'string' || key.length > MAX_LABEL_LENGTH) return false;
  if ([UPDATE, COPILOT, OFFLINE, PRESSURE].includes(key)
    || TOOLS.some((tool) => key === `toolchain:missing:${tool}`)
    || PROBES.some((probe) => key === `probe:failed:${probe}`)) return true;
  const match = /^(git:push_warning|auth:github_unauthorized):(.+)$/.exec(key);
  if (!match) return false;
  const [, prefix, id] = match;
  return normalizeGithubRepo(id) === id || /^repo_sha256:[0-9a-f]{32}$/.test(id)
    || (prefix === 'auth:github_unauthorized' && profileId(id));
}

function isAuthFailure(reason) {
  return typeof reason === 'string' && (AUTH_REASON.test(reason.replaceAll('_', ' ')) || GITHUB_OWNER_MISMATCH.test(reason));
}

function githubProfileUnauthorized(profile) {
  return ['auth_required', 'unauthorized', 'signed_out'].includes(profile?.status)
    || (profile?.status === 'error' && (profile.lastHttpStatus === 401
      || isAuthFailure(profile.lastReason || profile.lastFailureReason)));
}

function hostPolicy(node, hb, nowMs, env) {
  const adapterType = node?.adapterType || hb?.adapterType || 'dsh';
  const cp = hb?.controlPlane || {};
  const seenAge = nowMs - Date.parse(hb?.lastSeenAt);
  const online = hb?.status !== 'offline' && seenAge >= -HOST_TELEMETRY_CLOCK_SKEW_MS && seenAge <= HOST_ONLINE_TTL_MS;
  const release = recommendedAdapterRelease(adapterType, env);
  const autoUpdateEnabled = cp.autoUpdateEnabled ?? hb?.autoUpdateEnabled;
  const autoUpdateCapable = Boolean(release.version)
    && (cp.autoUpdateCapable ?? hb?.autoUpdateCapable ?? (autoUpdateEnabled === true || hb?.updateStatus?.managed === true)) === true;
  const busy = Boolean(hb?.busy || hb?.status === 'busy' || hb?.activeTurnIds?.length
    || normalizeHostCapacity(hb || {}).busy
    || records(hb?.workspaceTree).some((ws) => records(ws.sessions).some((session) => session.busy)));
  const activeTurnsCount = hb?.activeTurnsReported === true && Number.isSafeInteger(hb.activeTurnsCount)
    && hb.activeTurnsCount >= 0 ? hb.activeTurnsCount : null;
  const enabled = Boolean(node && node.enabled !== false);
  const mutedDefects = records(node?.mutedDefects);
  const canDispatchSelfHeal = cp.canDispatchSelfHeal !== false && hb?.canDispatchSelfHeal !== false
    && hb?.fleetUpdateVeto !== true && hb?.cordoned !== true;
  const updateAvailable = isHostUpdateAvailable(adapterType, hb, release);
  const autoUpdateAllowed = online && autoUpdateCapable && autoUpdateEnabled !== false && canDispatchSelfHeal;
  const safeUpdateEligible = enabled && updateAvailable && autoUpdateAllowed && !busy
    && activeTurnsCount === 0 && Array.isArray(hb.activeTurnIds) && hb.activeTurnIds.length === 0
    && !mutedDefects.includes(UPDATE);
  return { adapterType, online, enabled, busy, activeTurnsCount, autoUpdateCapable, autoUpdateEnabled,
    canDispatchSelfHeal, updateAvailable, autoUpdateAllowed, safeUpdateEligible, mutedDefects,
    recommendedVersion: release.version };
}

function findDefects(node, hb, host, nowMs, githubConfig) {
  const found = new Map();
  const add = (key, severity, remediationClass, { soft = false, ...details } = {}) => {
    const previous = found.get(key);
    if (previous?.remediationClass === HUMAN && remediationClass !== HUMAN) return;
    found.set(key, { key, severity, remediationClass, soft, ...details });
  };
  if (host.updateAvailable) {
    add(UPDATE, host.online ? 'warning' : 'info', host.autoUpdateAllowed ? AUTO : HUMAN);
  }
  const lastSeenMs = Date.parse(hb?.lastSeenAt || node?.createdAt);
  if (!host.online && nowMs - lastSeenMs > OFFLINE_GRACE_MS) add(OFFLINE, 'warning', HUMAN);
  if (copilotAuthStatus({ ...hb, adapterType: host.adapterType }) === 'signed_out'
    || (host.adapterType === 'copilot-cli' && hb?.authDegraded === true)) add(COPILOT, 'critical', HUMAN);
  if (!host.online) return found;

  const cp = hb?.controlPlane || {};
  const githubAuth = hb?.githubAuth;
  const profiles = records(githubAuth?.profiles);
  const githubProbe = cp.probes?.githubApi;
  const defaultProbe = githubProbe?.profiles?.default ?? (!githubProbe?.profiles ? githubProbe : undefined);
  const addGithub = (scope, isRepo = false) => add(isRepo ? repoDefectKey('auth:github_unauthorized', scope)
    : `auth:github_unauthorized:${scope}`, 'warning', HUMAN, isRepo ? { repo: scope } : undefined);
  for (const profile of profiles) {
    if (profileId(profile.profileId) && githubProfileUnauthorized(profile)) addGithub(profile.profileId);
  }
  if (cp.toolchains?.gh === 'unauth' && !profiles.some((p) => p.status === 'authenticated')
    && (defaultProbe?.ok !== false || isAuthFailure(defaultProbe.reason))) {
    addGithub('default');
  }
  for (const [id, check] of Object.entries(githubProbe?.profiles || {})) {
    if (profileId(id) && check?.ok === false && isAuthFailure(check.reason)) addGithub(id);
  }
  for (const tool of TOOLS) {
    if (cp.toolchains?.[tool] !== false && cp.toolchains?.[tool] !== null) continue;
    const required = tool === 'git' || tool === 'node';
    add(`toolchain:missing:${tool}`, required ? 'warning' : 'info', DIAGNOSE, { soft: required });
  }
  for (const probe of PROBES) {
    const result = cp.probes?.[probe];
    if (result?.ok !== false || result.reason === 'github_probe_pending') continue;
    const auth = probe === 'githubApi' && isAuthFailure(result.reason);
    const optional = probe === 'playwrightBrowser' && cp.toolchains?.playwright !== true;
    add(`probe:failed:${probe}`, optional ? 'info' : 'warning', auth ? HUMAN : DIAGNOSE, { soft: !auth && !optional });
    if (auth && !result.profiles) addGithub('default');
  }
  for (const { git } of records(hb?.workspaceTree)) {
    const repo = repoId(git?.repo);
    if (!repo) continue;
    const githubRepo = Boolean(normalizeGithubRepo(repo));
    const defaultProfile = git.pushTransport === 'https' || git.githubProfileReady === false ? 'default' : '';
    const boundProfile = githubRepo && (resolveGithubBindingForRepo(githubConfig, repo, githubAuth)?.profileId
      || (profileId(git.githubProfileId) ? git.githubProfileId : defaultProfile));
    const toolProbe = boundProfile === 'default' ? defaultProbe : githubProbe?.profiles?.[boundProfile];
    const profile = boundProfile && profiles.find((row) => row.profileId === boundProfile);
    // A failed readiness bit alone cannot override an explicit non-auth probe/transport reason.
    const profileAuth = (githubRepo && git.githubProfileReady === false && !git.pushHealthReason && toolProbe?.ok !== false)
      || (toolProbe?.ok === false && isAuthFailure(toolProbe.reason)) || githubProfileUnauthorized(profile);
    const pushAuth = isAuthFailure(git.pushHealthReason);
    if ((pushAuth || profileAuth) && githubRepo) addGithub(repo, true);
    const pushNeedsHuman = pushAuth || (profileAuth && git.pushTransport !== 'ssh');
    if (pushNeedsHuman || ['warning', 'blocked'].includes(git.pushHealth)) {
      add(repoDefectKey('git:push_warning', repo), 'warning', pushNeedsHuman ? HUMAN : DIAGNOSE, { soft: !pushNeedsHuman, repo });
    }
  }
  const pressure = hb?.resourcePressure ?? projectHostTelemetry(hb, nowMs).resourcePressure;
  if (['memory_high', 'disk_low', 'critical', 'high'].includes(pressure)) add(PRESSURE, 'warning', DIAGNOSE, { soft: true });
  return found;
}

function sampleHost({ node, hb, slot, nowMs, githubConfig, env, observe }) {
  const policy = hostPolicy(node, hb, nowMs, env);
  const hostId = node?.agentId || hb.hostId;
  const state = slot?.value;
  const prior = state?.sampledAtMs <= nowMs && nowMs - state.sampledAtMs <= SAMPLE_GAP_MS ? state.observations : null;
  const observations = {};
  const defects = [];
  for (const { soft, ...defect } of findDefects(node, hb, policy, nowMs, githubConfig).values()) {
    const muted = policy.mutedDefects.includes(defect.key);
    const seen = prior?.[defect.key];
    if (soft && !muted && policy.enabled && Object.keys(observations).length < MAX_SAMPLES_PER_HOST) {
      const count = Math.min(2, (seen?.[1] || 0) + 1);
      observations[defect.key] = [seen?.[0] ?? nowMs, count];
    }
    const additionalSample = Number(observe && state?.sampledAtMs < nowMs);
    const status = !soft || (seen && (seen[1] + additionalSample >= 2 || nowMs - seen[0] >= SOFT_AGE_MS))
      ? 'open' : 'pending';
    defects.push({ ...defect, muted, status });
  }
  const lastSeenMs = Date.parse(hb?.lastSeenAt || node?.createdAt);
  const inOfflineGrace = !policy.online && (!Number.isFinite(lastSeenMs) || nowMs - lastSeenMs <= OFFLINE_GRACE_MS);
  const executionHealthy = policy.enabled && policy.online && hb.cordoned !== true
    && !['unhealthy', 'failed'].includes(hb.health)
    && !defects.some((defect) => !defect.muted && defect.status === 'open' && CAPACITY_KEYS.has(defect.key));
  const cooldown = state?.cooldown;
  const cooldowns = cooldown?.expiresAtMs > nowMs ? [{ key: UPDATE, expiresAt: iso(cooldown.expiresAtMs) }] : [];
  const { autoUpdateAllowed, ...displayPolicy } = policy;
  const upgradeHealth = sanitizeUpgradeHealth(hb?.updateStatus?.upgradeHealth);
  return {
    sample: { hostId, slot, observations, nowMs, inOfflineGrace },
    host: {
      hostId, displayName: node?.displayName || hb?.displayName || hostId, registered: Boolean(node),
      version: hb?.version || '', lastSeenAt: hb?.lastSeenAt || null,
      ...displayPolicy, executionHealthy, cooldowns, defects,
      ...(upgradeHealth ? { upgradeHealth } : {}),
      inactiveMutedDefects: policy.mutedDefects.filter((key) => validFleetDefectKey(key) && !defects.some((defect) => defect.key === key)),
    },
  };
}

async function readFleetProbe(store, key) {
  const slot = await store.getProtocolProbe(key, READ_ONLY);
  if (slot) {
    const etag = typeof slot.etag === 'string' ? slot.etag.trim() : slot.etag;
    if (!(typeof etag === 'string' && etag && etag !== '*') && !(Number.isSafeInteger(etag) && etag > 0)) {
      throw new Error('Fleet Health requires a storage ETag.');
    }
  }
  return slot;
}

async function readFleetHealth({ store, owner, nowMs = Date.now(), env = process.env, observe = false } = {}) {
  const envelope = { checkedAt: iso(nowMs), readOnly: true, modelCalls: 0, sideEffectsDispatched: 0 };
  try {
    return await withRoomSweepDeadline(Date.now() + Math.min(3_000, roomSweepRemainingMs()), async (signal) => {
      const [heartbeats, nodes, projects, githubConfig] = await Promise.all([
        store.listHosts(READ_ONLY), store.listAgentNodes(READ_ONLY),
        owner ? store.listProjects(owner.memberId, READ_ONLY) : [],
        owner ? store.getGithubConfig(owner.memberId, READ_ONLY) : null,
      ]);
      const heartbeatsById = new Map(heartbeats.map((heartbeat) => [heartbeat.hostId, heartbeat]));
      const nodesById = new Map(nodes.map((node) => [node.agentId, node]));
      const ids = [...new Set([...nodesById.keys(), ...heartbeatsById.keys()])].sort();
      const rows = await mapWithConcurrency(ids, 6, async (id) => {
        signal.throwIfAborted();
        return sampleHost({
          node: nodesById.get(id), hb: heartbeatsById.get(id), nowMs, githubConfig, env, observe,
          slot: await readFleetProbe(store, slotKey(id)),
        });
      });
      const activeRepos = [...new Set(projects.filter((project) => project.archived !== true)
        .flatMap((project) => [project.primaryRepo, ...records(project.additionalRepos)].map(repoId).filter(Boolean)))].sort();
      const hosts = rows.map((row) => row.host);
      const enabled = rows.filter(({ host }) => host.enabled);
      const healthyOnlineHosts = enabled.filter(({ host }) => host.executionHealthy).length;
      const defects = enabled.flatMap(({ host }) => host.defects);
      const activeDefects = defects.filter((defect) => !defect.muted && defect.status === 'open' && defect.severity !== 'info');
      const failed = activeRepos.length > 0 && healthyOnlineHosts === 0
        && !enabled.some(({ sample }) => sample.inOfflineGrace);
      return {
        ...envelope, state: failed ? 'failed' : 'healthy', activeRepos, hosts,
        upgradeHealth: summarizeFleetUpgradeHealth(hosts),
        metrics: {
          activeRepos: activeRepos.length, enabledHosts: enabled.length, healthyOnlineHosts,
          onlineHosts: enabled.filter(({ host }) => host.online).length,
          activeDefects: activeDefects.length,
          mutedDefects: defects.filter((defect) => defect.muted).length,
          pendingDefects: defects.filter((defect) => !defect.muted && defect.status === 'pending').length,
        },
        [SAMPLES]: rows.map((row) => row.sample),
      };
    });
  } catch (error) {
    console.warn('[fleet-health] Telemetry read failed.', error.name);
    return { ...envelope, state: 'unreadable', readError: 'fleet_storage_unreadable', activeRepos: [], hosts: [], metrics: {} };
  }
}

async function persistFleetObservations({ store, report }) {
  await mapWithConcurrency(report[SAMPLES] || [], 6, async ({ hostId, slot, observations, nowMs }) => {
    const previous = slot?.value;
    if (previous?.sampledAtMs >= nowMs) return;
    if (!Object.keys(observations).length && !Object.keys(previous?.observations || {}).length) return;
    roomSweepSignal()?.throwIfAborted();
    // A racing manual update keeps its cooldown; the next tick can resample.
    await store.saveProtocolProbe(slotKey(hostId), slot?.etag, { ...previous, observations, sampledAtMs: nowMs });
  });
}

async function remediateFleetHost({ store, hostId, owner, nowMs = Date.now(), env = process.env,
  bypassCooldown = false, dispatch = dispatchHostUpdate }) {
  const key = slotKey(hostId);
  const started = Date.now();
  const loadPolicy = async () => {
    const [node, hb] = await Promise.all([store.getAgentNode(hostId, READ_ONLY), store.getHost(hostId)]);
    return node && hostPolicy(node, hb, nowMs + Math.max(0, Date.now() - started), env);
  };
  const reject = (reason) => ({ hostId, dispatched: false, reason });
  const policy = await loadPolicy();
  if (!policy) return reject('host_not_found');
  if (!policy.safeUpdateEligible) return reject('unsafe_or_no_update');
  const slot = await readFleetProbe(store, key);
  const previous = slot?.value?.cooldown;
  if (previous?.inFlightUntilMs > nowMs) return reject('update_in_flight');
  if (previous?.expiresAtMs > nowMs && !bypassCooldown) return reject('cooldown_active');
  const signal = roomSweepSignal(AbortSignal.timeout(3_000));
  signal.throwIfAborted();
  const cooldown = { expiresAtMs: nowMs + COOLDOWN_MS, inFlightUntilMs: nowMs + MINUTE, token: randomUUID() };
  if (!await store.saveProtocolProbe(key, slot?.etag, { ...slot?.value, cooldown })) return reject('contention');

  let attempted = false;
  try {
    // Re-read after the reservation so busy, muted, or disabled hosts never use a stale fleet snapshot.
    if (!(await loadPolicy())?.safeUpdateEligible) return reject('unsafe_or_no_update');
    signal.throwIfAborted();
    attempted = true;
    const result = await dispatch({ hostId, requestedBy: owner.memberId, force: false, signal });
    return result?.sent === true ? { hostId, dispatched: true } : reject('transport_unavailable');
  } catch (error) {
    console.warn('[fleet-health] Safe update did not confirm dispatch.', error.name);
    return reject(attempted ? 'transport_unavailable' : 'safety_recheck_failed');
  } finally {
    try {
      const current = await readFleetProbe(store, key);
      if (current?.value?.cooldown?.token === cooldown.token) {
        await store.saveProtocolProbe(key, current.etag, {
          ...current.value, cooldown: attempted ? { expiresAtMs: cooldown.expiresAtMs } : previous,
        });
      }
    } catch (error) {
      console.warn('[fleet-health] Update reservation settlement failed.', error.name);
    }
  }
}

async function remediateFleetDefects({ store, owner, report, nowMs, env, dispatch }) {
  if (!owner || report.state === 'unreadable') return { modelCalls: 0, dispatched: 0 };
  const candidate = report.hosts.find((host) => host.safeUpdateEligible && !host.cooldowns.length
    && host.defects.some((defect) => defect.key === UPDATE && defect.remediationClass === AUTO && !defect.muted));
  if (!candidate) return { modelCalls: 0, dispatched: 0 };
  const receipt = await remediateFleetHost({ store, owner, hostId: candidate.hostId, nowMs, env, dispatch });
  return { modelCalls: 0, dispatched: Number(receipt.dispatched), receipt };
}

module.exports = { COOLDOWN_MS, validFleetDefectKey, readFleetHealth, persistFleetObservations,
  remediateFleetHost, remediateFleetDefects };

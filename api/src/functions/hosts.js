'use strict';

const { normalizeTurnActivity } = require('../lib/turnLiveness');
const { heartbeatClaimTransition, scheduleWorkOrderClaim } = require('../lib/workOrderClaim');

const crypto = require('node:crypto');
const { app } = require('@azure/functions');
const {
  authenticateHostRequestAsync,
  authenticateMemberRequest,
  canMemberAccessAgentNode,
  loadMembers,
  sha256Hex,
  toPublicMember,
} = require('../lib/auth');
const { ROLES, sanitizeId, resolveServerProtocolCap, negotiateProtocol } = require('../lib/protocol');
const { handlePingHost } = require('../lib/reachabilityPing');
const { getStore, pendingTurnDigest, sanitizeHostCapabilities } = require('../lib/store');
const { sanitizeAdapterType, resolveAdapterTypeInput, sanitizeAdapterLabel, sanitizeHostModels, agentNodeInputCloudFields, mergeCapabilitiesMonotonic } = require('../lib/cloudAgentSanitizers');
const { sanitizeModelId } = require('../lib/modelPolicy');
const { isFencedAppendPending, matchesAppendRegistration } = require('../lib/workOrderAppendLifecycle');
const { deriveWebAuthnContext } = require('../lib/webauthn');
const { isBackgroundWake, normalizeControlPlaneTelemetry, runnerEpoch } = require('../lib/superMaster');
const { sanitizeAzureAuth } = require('../lib/azureAuth');
const { parseAdoGitRepo } = require('../lib/adoGit.cjs');
const { sanitizeCopilotQuota, sanitizeCopilotAccounts, sanitizeCopilotAccountLogin } = require('../lib/copilotQuota');
const { copilotAuthStatus, normalizeCopilotAuthStatus } = require('../lib/hostCopilotAuth');
const { isValidProfileId, sanitizeGithubAuth, resolveGithubBindingForRepo } = require('../lib/githubAuth');
const { authorizeStoredHostEnvelope } = require('../lib/authRouting');
const { HOST_ONLINE_TTL_MS: ONLINE_TTL_MS, normalizeHostCapacity, normalizeHostHeartbeatTelemetry,
  projectHostTelemetry, projectHostLoadDiagnostics } = require('../lib/hostCapacity');
const { isAskRuntimeId } = require('../lib/superMasterSourceAttempt');
const { recordAnomaly, recordHostGhPushContradiction } = require('../lib/anomalyInbox');
const { withRoomSweepDeadline } = require('../lib/roomSweepDeadline');
const { normalizeBundleSha } = require('../lib/adapterReleaseDigest');
const { RECOMMENDED_ADAPTER_VERSIONS, recommendedAdapterRelease, isHostUpdateAvailable,
  dispatchHostUpdate } = require('../lib/hostUpdates');
const { buildOneLineInstallCommands, createNodePairingBundle } = require('../lib/installerCommands');
const { validAgentOperations } = require('../lib/agentOperations');
const { sanitizeUpgradeHealth } = require('../lib/upgradeHealth');
const { getHubRuntimeMetricsRing } = require('../lib/runtimeMetricsRing');
const prGovernance = require('../lib/prGovernancePatrol');
const factoryMetamonitor = require('../lib/factoryMetamonitorTick');
const { isScheduledPatrolsEnabled } = require('../lib/scheduledPatrols');

const HEARTBEAT_CADENCE_INTERVAL_MS = 5 * 60 * 1000;
const HEARTBEAT_CADENCE_RETRY_MS = 30_000;
// Both adapters abort heartbeat HTTP at 10s. Secondary factory sweeps run off the response path.
const HEARTBEAT_MAINTENANCE_CUTOFF_MS = 5_000;
const HEARTBEAT_RECOVERY_CUTOFF_MS = 2_000;
const HEARTBEAT_PENDING_CUTOFF_MS = 5_000;
const HEARTBEAT_SWEEP_MAX_MS = 4_500;
const VERIFICATION_BASE_RETRY_REQUEST_MS = 25_000;
const HEARTBEAT_MAINTENANCE_MIN_MS = 500;
const HEARTBEAT_PATROL_RETRY_MS = 30_000;
const HOUR_MS = 60 * 60 * 1000;
const heartbeatRuntimeState = new WeakMap();

function getHeartbeatRuntimeState(store) {
  let state = heartbeatRuntimeState.get(store);
  if (!state) {
    state = {
      cadenceNextAt: new Map(), cadenceInFlight: new Set(), automationFailure: new Map(),
      recoverInFlight: new Map(), patrols: new Map(), pendingSweeps: new Set(),
      roomBatchSweepInFlight: false, verificationBaseRetryPending: false,
    };
    heartbeatRuntimeState.set(store, state);
  }
  return state;
}

function runWithTimeout(promise, timeoutMs, label) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise;
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`${label} timed out after ${timeoutMs}ms`);
      err.code = 'TIMEOUT';
      reject(err);
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function startHeartbeatPatrol(store, state, name, deadlineAtMs, tick) {
  const nowMs = Date.now();
  const budgetMs = deadlineAtMs - nowMs;
  const prior = state.patrols.get(name);
  if (budgetMs < HEARTBEAT_MAINTENANCE_MIN_MS || prior?.running || prior?.nextAt > nowMs) return null;
  const attempt = { running: true, nextAt: nowMs + HEARTBEAT_PATROL_RETRY_MS };
  state.patrols.set(name, attempt);
  const work = withRoomSweepDeadline(deadlineAtMs, () => tick({ store, nowMs }))
    .then((result) => {
      if (Number.isFinite(result?.nextAtMs) && result.nextAtMs > nowMs) attempt.nextAt = result.nextAtMs;
    })
    .finally(() => { attempt.running = false; });
  return runWithTimeout(work, budgetMs, name).catch((error) => {
    console.error(`[hosts.heartbeat] ${name} degraded; heartbeat continues.`, error.message);
  });
}

async function runHeartbeatOrchestrationSweeps(store, hbState, hostId, requestStartedAtMs) {
  const nowMs = Date.now();
  const maintenanceDeadlineAt = requestStartedAtMs + HEARTBEAT_MAINTENANCE_CUTOFF_MS;
  const patrolsEnabled = isScheduledPatrolsEnabled();
  const cadenceDue = patrolsEnabled && nowMs >= (hbState.cadenceNextAt.get(hostId) ?? -Infinity);
  const cadenceRunning = hbState.cadenceInFlight.has(hostId);
  const cadenceBudgetMs = maintenanceDeadlineAt - nowMs;
  if (cadenceDue && !cadenceRunning && cadenceBudgetMs >= 2 * HEARTBEAT_MAINTENANCE_MIN_MS) {
    hbState.cadenceNextAt.set(hostId, nowMs + HEARTBEAT_CADENCE_RETRY_MS);
    hbState.cadenceInFlight.add(hostId);
    const cadence = withRoomSweepDeadline(maintenanceDeadlineAt - HEARTBEAT_MAINTENANCE_MIN_MS,
      () => require('./sessions').runSuperMasterAutomationTick({ store, triggerHostId: hostId }))
      .then(() => {
        hbState.cadenceNextAt.set(hostId, nowMs + HEARTBEAT_CADENCE_INTERVAL_MS);
        hbState.automationFailure.delete(hostId);
      })
      .finally(() => hbState.cadenceInFlight.delete(hostId));
    try {
      await runWithTimeout(cadence, maintenanceDeadlineAt - Date.now() - 250, 'super-master cadence');
    } catch {
      console.error('[super-master] CADENCE_FAILED: heartbeat cadence did not complete.');
      hbState.automationFailure.set(hostId, { status: 'failed', code: 'CADENCE_FAILED' });
      await withRoomSweepDeadline(maintenanceDeadlineAt, () => recordAnomaly(store, {
        category: 'cadence_failure', source: 'host_heartbeat', hostId, message: 'CADENCE_FAILED',
      })).catch(() => {});
    }
  }
  const sweepStartedAt = Date.now();
  const deadlineAtMs = Math.min(maintenanceDeadlineAt, sweepStartedAt + HEARTBEAT_SWEEP_MAX_MS);
  const hasCadenceInFlight = hbState.cadenceInFlight.has(hostId);
  const canSweep = !hasCadenceInFlight && !hbState.roomBatchSweepInFlight && deadlineAtMs - sweepStartedAt >= HEARTBEAT_MAINTENANCE_MIN_MS;
  if (canSweep) hbState.roomBatchSweepInFlight = true;
  const sweep = canSweep
    ? Promise.resolve().then(() => require('./sessions').runRoomBatchSweepTick(store, sweepStartedAt, { deadlineAtMs, deferBaseRetries: true }))
      .then((result) => {
        if (typeof result?.verificationBaseRetryPending === 'boolean') hbState.verificationBaseRetryPending = result.verificationBaseRetryPending;
        return result;
      })
      .catch((error) => { console.error('[hosts.heartbeat] Room batch sweep degraded; heartbeat continues.', error.message); })
      .finally(() => { hbState.roomBatchSweepInFlight = false; })
    : null;
  const patrols = (!patrolsEnabled || hasCadenceInFlight) ? [] : [
    startHeartbeatPatrol(store, hbState, 'PR governance patrol', deadlineAtMs, prGovernance.runPrGovernancePatrolTick),
    startHeartbeatPatrol(store, hbState, 'factory metamonitor', deadlineAtMs, factoryMetamonitor.runFactoryMetamonitorTick),
  ];
  await Promise.all([sweep, ...patrols]);
}

function scheduleHeartbeatOrchestrationSweeps(store, hbState, hostId, requestStartedAtMs) {
  const work = Promise.resolve()
    .then(() => runHeartbeatOrchestrationSweeps(store, hbState, hostId, requestStartedAtMs))
    .catch((error) => console.error('[hosts.heartbeat] Background orchestration sweep degraded.', error?.message || error));
  hbState.pendingSweeps.add(work);
  work.finally(() => { hbState.pendingSweeps.delete(work); });
  return work;
}

async function flushHeartbeatOrchestrationSweeps(store = getStore()) {
  const hbState = heartbeatRuntimeState.get(store);
  while (hbState?.pendingSweeps?.size > 0) await Promise.allSettled([...hbState.pendingSweeps]);
}

function parseSemverTuple(raw) {
  const m = String(raw || '').trim().match(/^v?(\d+)\.(\d+)\.(\d+)/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function compareSemver(a, b) {
  const pa = parseSemverTuple(a);
  const pb = parseSemverTuple(b);
  if (!pa || !pb) return pa ? 1 : (pb ? -1 : 0);
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
  }
  return 0;
}

function resolveBoundedAskCapability(adapterType, hb) {
  const minimum = { dsh: '0.2.81', 'copilot-cli': '0.2.82' }[adapterType];
  if (!minimum || !parseSemverTuple(hb?.version)) return null;
  return compareSemver(hb.version, minimum) >= 0;
}

function sanitizeIsoTimestamp(raw) {
  const s = String(raw || '').trim().slice(0, 40);
  if (!s) return null;
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function sanitizeWorkspaceTree(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const ws of raw.slice(0, 20)) {
    if (!ws || typeof ws !== 'object') continue;
    const workspaceId = String(ws.workspaceId || '').trim().slice(0, 80);
    if (!workspaceId) continue;
    const title = String(ws.title || workspaceId).trim().slice(0, 60);
    const wsPath = String(ws.path || '').trim().slice(0, 260);
    const sessions = [];
    if (Array.isArray(ws.sessions)) {
      for (const s of ws.sessions.slice(0, 20)) {
        if (!s || typeof s !== 'object') continue;
        const sessionId = String(s.sessionId || '').trim().slice(0, 100);
        if (!sessionId) continue;
        sessions.push({
          sessionId,
          title: String(s.title || '未命名').trim().slice(0, 80),
          updatedAt: String(s.updatedAt || '').slice(0, 40),
          ...(s.busy ? { busy: true } : {}),
          ...(s.source ? { source: String(s.source).slice(0, 20) } : {}),
        });
      }
    }
    let git = null;
    if (ws.git && typeof ws.git === 'object' && !Array.isArray(ws.git)) {
      const repo = parseAdoGitRepo(ws.git.repo)?.repo || String(ws.git.repo || '').trim().toLowerCase().slice(0, 120);
      const branch = String(ws.git.branch || '').trim().slice(0, 80);
      const commit = String(ws.git.commit || '').trim().slice(0, 16);
      const dirty = Boolean(ws.git.dirty);
      const remoteHost = String(ws.git.remoteHost || '').trim().toLowerCase().slice(0, 120);
      const ghUser = String(ws.git.ghUser || '').trim().slice(0, 64);
      const rawPushHealth = String(ws.git.pushHealth || '').trim().toLowerCase();
      const pushHealth = ['ok', 'warning', 'blocked', 'unknown'].includes(rawPushHealth) ? rawPushHealth : '';
      const pushHealthReason = String(ws.git.pushHealthReason || '').trim().slice(0, 160);
      const pushTransport = ['ssh', 'https', 'http', 'mixed', 'other', 'unknown'].includes(ws.git.pushTransport)
        ? ws.git.pushTransport : '';
      if (repo || branch || commit) {
        git = {
          ...(repo ? { repo } : {}),
          ...(branch ? { branch } : {}),
          ...(commit ? { commit } : {}),
          dirty,
          ...(remoteHost ? { remoteHost } : {}),
          ...(ghUser ? { ghUser } : {}),
          ...(pushHealth ? { pushHealth } : {}),
          ...(pushHealthReason ? { pushHealthReason } : {}),
          ...(pushTransport ? { pushTransport } : {}),
          ...(typeof ws.git.sshIdentityVerified === 'boolean' ? { sshIdentityVerified: ws.git.sshIdentityVerified } : {}),
          ...(typeof ws.git.canGitPush === 'boolean' ? { canGitPush: ws.git.canGitPush } : {}),
          ...(typeof ws.git.canCreatePr === 'boolean' ? { canCreatePr: ws.git.canCreatePr } : {}),
          ...(isValidProfileId(ws.git.githubProfileId) && !/^(?:gh[pousr]_|github_pat_)/i.test(ws.git.githubProfileId)
            ? { githubProfileId: ws.git.githubProfileId } : {}),
          ...(typeof ws.git.githubProfileReady === 'boolean' ? { githubProfileReady: ws.git.githubProfileReady } : {}),
        };
      }
    }
    out.push({
      workspaceId,
      title,
      path: wsPath,
      ...(ws.managed ? { managed: true } : {}),
      ...(ws.gitWorkspace === true ? { gitWorkspace: true } : {}),
      ...(git ? { git } : {}),
      sessions,
    });
  }
  return out;
}

function filterWorkspaceTreeForMember(tree, member, node = null) {
  const list = Array.isArray(tree) ? tree : [];
  if (!member || member.role === ROLES.OWNER) return list;
  const hiddenMap = (node && node.hiddenWorkspaces && typeof node.hiddenWorkspaces === 'object')
    ? node.hiddenWorkspaces
    : {};
  const hiddenList = Array.isArray(hiddenMap[member.memberId]) ? hiddenMap[member.memberId] : [];
  if (hiddenList.length === 0) return list;
  const hiddenSet = new Set(hiddenList.map(String));
  return list.filter((ws) => !hiddenSet.has(String(ws.workspaceId)));
}

function sanitizeMcpServers(raw, fallbackCheckedAt = null) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw.slice(0, 20)) {
    if (!item || typeof item !== 'object') continue;
    const serverId = String(item.serverId || item.id || item.name || '').trim().toLowerCase().slice(0, 64);
    if (!serverId || seen.has(serverId)) continue;
    seen.add(serverId);
    const rawStatus = String(item.status || 'unknown').trim().toLowerCase();
    const status = ['connected', 'auth_required', 'connecting', 'disabled', 'error', 'unknown'].includes(rawStatus)
      ? rawStatus
      : 'unknown';
    const authenticated = typeof item.authenticated === 'boolean'
      ? item.authenticated
      : status === 'connected';
    out.push({
      serverId,
      displayName: String(item.displayName || item.name || serverId).trim().slice(0, 60),
      status,
      authenticated,
      checkedAt: sanitizeIsoTimestamp(item.checkedAt) || fallbackCheckedAt || new Date().toISOString(),
      ...(item.error ? { error: String(item.error).trim().slice(0, 160) } : {}),
    });
  }
  return out;
}

function sanitizeScheduledTasks(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw.slice(0, 20)) {
    if (!item || typeof item !== 'object') continue;
    const taskId = String(item.taskId || item.id || '').trim().slice(0, 80);
    const title = String(item.title || item.name || taskId).trim().slice(0, 80);
    if (!taskId && !title) continue;
    const key = taskId || title;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      taskId: taskId || key,
      title,
      schedule: String(item.schedule || '').trim().slice(0, 80),
      ...(item.status ? { status: String(item.status).trim().slice(0, 24) } : {}),
      ...(item.sessionId ? { sessionId: sanitizeId(item.sessionId) } : {}),
      ...(item.artifactId ? { artifactId: String(item.artifactId).trim().slice(0, 80) } : {}),
      lastSuccessAt: sanitizeIsoTimestamp(item.lastSuccessAt),
      summary: String(item.summary || '').trim().slice(0, 280),
    });
  }
  return out;
}

function sanitizeUpdateStatus(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const telemetry = normalizeControlPlaneTelemetry(raw) || {};
  const currentSha = normalizeBundleSha(raw.currentSha);
  const supervisor = {};
  for (const key of ['supervisorVersion', 'supervisorSha', 'supervisorAutoUpdateCapable', 'pendingSupervisorUpgrade']) {
    if (Object.hasOwn(telemetry, key)) supervisor[key] = telemetry[key];
  }
  return {
    managed: Boolean(raw.managed),
    mode: String(raw.mode || '').trim().slice(0, 20),
    currentVersion: String(raw.currentVersion || '').trim().slice(0, 40),
    ...(currentSha ? { currentSha } : {}),
    latestVersion: String(raw.latestVersion || '').trim().slice(0, 40),
    lastCheckedAt: sanitizeIsoTimestamp(raw.lastCheckedAt),
    lastResult: String(raw.lastResult || '').trim().slice(0, 30),
    lastError: String(raw.lastError || '').trim().slice(0, 200),
    ...((raw.upgradeHealth && sanitizeUpgradeHealth(raw.upgradeHealth)) ? { upgradeHealth: sanitizeUpgradeHealth(raw.upgradeHealth) } : {}),
    ...supervisor,
  };
}

function loadGithubReadinessBindings(store, member) {
  return member?.role === ROLES.OWNER ? store.getGithubConfig(member.memberId) : null;
}

function mergeAgentWithHeartbeat(node, hb, now, member = null, githubConfig = null, {
  preserveReportedGitCapabilities = false,
  includeCopilotQuota = false,
} = {}) {
  const lastSeenAt = (hb && hb.lastSeenAt) || null;
  const lastSeenMs = Date.parse(lastSeenAt || '') || 0;
  const online = lastSeenMs > 0 && now - lastSeenMs <= ONLINE_TTL_MS;
  const rawTree = (hb && Array.isArray(hb.workspaceTree)) ? hb.workspaceTree : [];
  const controlPlane = normalizeControlPlaneTelemetry(hb && hb.controlPlane);
  const filteredTree = (member ? filterWorkspaceTreeForMember(rawTree, member, node) : rawTree)
    .map((ws) => {
      if (!ws.git) return ws;
      const { githubProfileId, ...git } = ws.git;
      const githubSsh = ['github.com', 'ssh.github.com'].includes(git.remoteHost) && git.pushTransport === 'ssh';
      if (git.pushTransport === 'ssh' && git.sshIdentityVerified !== true) {
        git.canGitPush = false;
        if (git.pushHealth === 'ok') {
          git.pushHealth = 'warning';
          git.pushHealthReason = 'ssh_identity_unverified';
        }
      }
      if (git.pushHealth === 'blocked') git.canGitPush = false;
      else if (typeof git.canGitPush !== 'boolean') {
        if (git.pushHealth === 'ok') git.canGitPush = true;
        else if (!preserveReportedGitCapabilities) git.canGitPush = false;
      }
      const owner = /^([^/]+)\/[^/]+$/.exec(String(git.repo || ''))?.[1].toLowerCase();
      const binding = resolveGithubBindingForRepo(githubConfig, git.repo, git.remoteHost === 'github.com' ? hb.githubAuth : null);
      const profileReady = binding ? hb?.githubAuth?.cliAvailable === true && hb.githubAuth.profiles?.some((profile) =>
        profile.profileId === binding.profileId && profile.status === 'authenticated'
        && profile.login?.toLowerCase() === owner) === true : git.githubProfileReady !== false;
      if (binding) git.githubProfileReady = profileReady;
      const probes = controlPlane?.probes;
      const profileId = binding?.profileId || githubProfileId || 'default';
      const profileProbe = probes?.githubApi?.profiles?.[profileId] ?? probes?.githubApi;
      const failed = probes?.spawnPipe?.ok === false ? probes.spawnPipe
        : profileProbe?.ok === false ? profileProbe : null;
      // Only absent telemetry may fall back to the workspace report; never undo binding resolution.
      const reportsPrReadiness = controlPlane?.canCreatePr !== undefined || controlPlane?.toolchains?.gh !== undefined;
      if (!preserveReportedGitCapabilities || reportsPrReadiness || failed || !profileReady) {
        const workspaceAllowsPr = ws.git.canCreatePr !== false || (!preserveReportedGitCapabilities && !probes);
        git.canCreatePr = controlPlane?.canCreatePr === true && Boolean(owner)
          && git.remoteHost === 'github.com'
          && profileReady && !failed
          && (Boolean(binding) || (workspaceAllowsPr
            && controlPlane.ghPrOwners.some((login) => login.toLowerCase() === owner)));
      }
      if (git.remoteHost === 'github.com' && git.pushTransport === 'https' && git.pushHealth !== 'blocked') {
        if (failed || !profileReady) {
          git.pushHealth = 'warning';
          git.pushHealthReason = failed ? failed.reason || 'host_probe_failed' : 'github_profile_not_authenticated';
          git.canGitPush = false;
        } else if (binding && git.pushHealth === 'warning'
          && git.pushHealthReason === 'gh 未安装或未登录 github.com，HTTPS 推送与 PR 操作可能受阻') {
          git.pushHealth = 'ok';
          git.canGitPush = true;
          delete git.pushHealthReason;
        }
      }
      const reasons = (git.pushHealthReason || '').split('; ').filter((r) => r && r !== 'ssh_push_only_no_gh_pr');
      if (githubSsh && git.canGitPush && git.canCreatePr === false) reasons.push('ssh_push_only_no_gh_pr');
      if (reasons.length) git.pushHealthReason = reasons.join('; ').slice(-160);
      else delete git.pushHealthReason;
      return { ...ws, git };
    });
  const adapterType = sanitizeAdapterType((node && node.adapterType) || (hb && hb.adapterType) || 'dsh', 'dsh');
  const adapterLabel = sanitizeAdapterLabel((node && node.adapterLabel) || (hb && hb.adapterLabel) || '');
  const authStatus = adapterType === 'copilot-cli' ? copilotAuthStatus({ ...hb, adapterType }) : undefined;
  const version = (hb && hb.version) || '';
  const recommended = recommendedAdapterRelease(adapterType);
  const updateAvailable = isHostUpdateAvailable(adapterType, hb, recommended);
  const updateSinceMs = updateAvailable ? Date.parse(hb.updateAvailableSince) : NaN;
  const updateLagMs = Number.isFinite(updateSinceMs) ? Math.max(0, now - updateSinceMs) : null;
  const anySessionBusy = filteredTree.some((ws) => Array.isArray(ws.sessions) && ws.sessions.some((s) => Boolean(s && s.busy)));
  const capacity = normalizeHostCapacity(hb || {}, { legacyBusy: anySessionBusy });
  const mcpServers = (hb && Array.isArray(hb.mcpServers)) ? hb.mcpServers : [];
  const scheduledTasks = (hb && Array.isArray(hb.scheduledTasks)) ? hb.scheduledTasks : [];
  return {
    agentId: node ? node.agentId : hb.hostId,
    hostId: node ? node.agentId : hb.hostId,
    displayName: (node && node.displayName) || (hb && hb.displayName) || (node ? node.agentId : hb.hostId),
    adapterType,
    ...(adapterLabel ? { adapterLabel } : {}),
    allowedMembers: node ? node.allowedMembers : ['*'],
    hiddenWorkspaces: (node && node.hiddenWorkspaces) || {},
    managed: Boolean(node),
    online,
    ...(authStatus ? { copilotAuthStatus: authStatus, authDegraded: authStatus === 'signed_out' } : {}),
    ...capacity,
    ...projectHostTelemetry(hb, now),
    ...projectHostLoadDiagnostics(hb, now),
    lastSeenAt,
    startedAt: (hb && hb.startedAt) || null,
    machine: (hb && hb.machine) || '', ...(hb?.osPlatform ? { osPlatform: hb.osPlatform } : {}), ...(hb?.osDistro ? { osDistro: hb.osDistro } : {}),
    models: sanitizeHostModels((hb && hb.models) || []), ...(hb && (hb.modelsSource === 'live' || hb.modelsSource === 'fallback') ? { modelsSource: hb.modelsSource } : {}), ...(hb?.modelsTruncated === true ? { modelsTruncated: true } : {}), ...(sanitizeModelId(hb?.defaultModel, { rejectAuto: true }) ? { defaultModel: sanitizeModelId(hb.defaultModel, { rejectAuto: true }) } : {}),
    workspaceTree: filteredTree,
    mcpServers,
    scheduledTasks,
    controlPlane: member?.role !== ROLES.OWNER && controlPlane?.probes?.githubApi?.profiles
      ? { ...controlPlane, probes: { ...controlPlane.probes, githubApi: {
        ok: controlPlane.probes.githubApi.ok,
        ...(controlPlane.probes.githubApi.reason ? { reason: controlPlane.probes.githubApi.reason } : {}),
      } } } : controlPlane,
    roles: Array.isArray(node?.roles) ? node.roles : [],
    mutedDefects: Array.isArray(node?.mutedDefects) ? node.mutedDefects : [],
    capabilities: mergeCapabilitiesMonotonic(hb, node),
    ...(member && member.role === ROLES.OWNER && hb && hb.azureAuth
      ? { azureAuth: sanitizeAzureAuth(hb.azureAuth) } : {}),
    ...(member && member.role === ROLES.OWNER && hb && hb.githubAuth
      ? { githubAuth: sanitizeGithubAuth(hb.githubAuth, { includeEvents: false }) } : {}),
    ...(includeCopilotQuota && member?.role === ROLES.OWNER && adapterType === 'copilot-cli' && hb?.copilotQuota
      ? { copilotQuota: hb.copilotQuota } : {}),
    ...(member?.role === ROLES.OWNER && adapterType === 'copilot-cli' && hb?.copilotAccounts
      ? { copilotAccounts: hb.copilotAccounts } : {}),
    ...(member?.role === ROLES.OWNER && adapterType === 'copilot-cli' && node?.defaultCopilotAccount
      ? { defaultCopilotAccount: node.defaultCopilotAccount } : {}),
    version,
    recommendedVersion: recommended.version,
    ...(recommended.sha ? { recommendedSha: recommended.sha.slice(0, 12) } : {}),
    updateAvailable,
    updateAvailableSince: updateLagMs === null ? null : new Date(updateSinceMs).toISOString(),
    updateLagHours: updateLagMs === null ? null : updateLagMs / HOUR_MS,
    updateStale: updateLagMs !== null && updateLagMs > 24 * HOUR_MS,
    updateStatus: (hb && hb.updateStatus) ? hb.updateStatus : null,
    localSessionCount: Number.isInteger(hb?.localSessionCount) && hb.localSessionCount >= 0 ? hb.localSessionCount : null,
    supportsSessionPrune: Boolean(hb?.capabilities?.sessionPrune),
    createdAt: (node && node.createdAt) || null,
    tokenRotatedAt: (node && node.tokenRotatedAt) || null,
  };
}

const HOST_PAIRING_DEFAULT_TTL_SEC = 600;
const HOST_PAIRING_MIN_TTL_SEC = 60;
const HOST_PAIRING_MAX_TTL_SEC = 900;

function getOnboardingDocUrl(env = process.env) {
  const explicit = String(env.HUB_ONBOARDING_DOC_URL || '').trim();
  if (explicit) {
    let url;
    try {
      url = new URL(explicit);
    } catch {
      throw new Error('HUB_ONBOARDING_DOC_URL must be an absolute HTTPS URL.');
    }
    if (url.protocol !== 'https:' || url.username || url.password) {
      throw new Error('HUB_ONBOARDING_DOC_URL must be an absolute HTTPS URL without credentials.');
    }
    return url.href;
  }
  const slug = getHubRepoSlug(env);
  return slug ? `https://github.com/${slug}/blob/main/docs/agent-onboarding.md` : '';
}

function getHubRepoSlug(env = process.env) {
  const slug = String(env.HUB_REPO_SLUG || '').trim();
  if (slug && !/^[a-z\d][\w.-]*\/[a-z\d][\w.-]*$/i.test(slug)) {
    throw new Error('HUB_REPO_SLUG must be a GitHub owner/repo slug.');
  }
  return slug;
}

function buildSetupCommand({ origin, agentId, hostToken, displayName, adapterType = 'dsh' }) {
  const safeName = String(displayName || agentId).replace(/'/g, "''");
  const prefix = adapterType === 'copilot-cli'
    ? 'COPILOT_HUB'
    : (adapterType === 'dsh' ? 'DSH_HUB' : 'WEB_AGENT_HUB');
  return [
    `[Environment]::SetEnvironmentVariable('${prefix}_URL', '${origin}', 'User')`,
    `[Environment]::SetEnvironmentVariable('${prefix}_HOST_ID', '${agentId}', 'User')`,
    `[Environment]::SetEnvironmentVariable('${prefix}_HOST_TOKEN', '${hostToken}', 'User')`,
    `[Environment]::SetEnvironmentVariable('${prefix}_DISPLAY_NAME', '${safeName}', 'User')`,
  ].join('\n');
}

function buildAgentPrompt({ origin, agentId, hostToken, displayName, adapterType = 'dsh' }) {
  const safeName = String(displayName || agentId).trim();
  const docUrl = getOnboardingDocUrl();
  const repoSlug = getHubRepoSlug();
  const reading = docUrl
    ? `请阅读 ${docUrl}${repoSlug ? `（或本地克隆 ${repoSlug}）` : ''}，`
    : '请阅读当前部署随附的 docs/agent-onboarding.md，';
  if (adapterType === 'copilot-cli') {
    return [
      reading,
      '使用 Node 24 LTS。按文档选择启动方式：Windows 使用计划任务；Linux/Ubuntu 使用 install-linux-systemd.sh、systemd --user 和私有 EnvironmentFile。验证心跳与连接。',
      '以下是管理中心生成的节点配置：',
      `- COPILOT_HUB_URL: ${origin}`,
      `- COPILOT_HUB_HOST_ID: ${agentId}`,
      `- COPILOT_HUB_HOST_TOKEN: ${hostToken}`,
      `- COPILOT_HUB_DISPLAY_NAME: ${safeName}`,
      '注意：使用专用 COPILOT_HUB_* 变量避免与 DSH 冲突；严禁打印或提交 Token。',
    ].join('\n');
  }
  const prefix = adapterType === 'dsh' ? 'DSH_HUB' : 'WEB_AGENT_HUB';
  return [
    reading,
    '使用 Node 24 LTS。按文档安装 dsh-web-agent-hub：Windows 使用 DSH Desktop；Linux/Ubuntu 使用 headless DSH web profile、systemd --user 和私有 EnvironmentFile。验证心跳与连接。',
    '以下是管理中心生成的节点配置：',
    `- ${prefix}_URL: ${origin}`,
    `- ${prefix}_HOST_ID: ${agentId}`,
    `- ${prefix}_HOST_TOKEN: ${hostToken}`,
    `- ${prefix}_DISPLAY_NAME: ${safeName}`,
    '注意：不要打印或提交 Token；如果 DSH Desktop 正在执行任务，不要强行重启，等我确认。',
  ].join('\n');
}

async function handleListHosts(request) {
  const member = authenticateMemberRequest(request);
  if (!member) {
    return { status: 401, jsonBody: { error: 'Unauthorized' } };
  }
  const store = getStore();
  const now = Date.now();
  const [heartbeats, agentNodes, githubConfig] = await Promise.all([
    store.listHosts(),
    typeof store.listAgentNodes === 'function' ? store.listAgentNodes() : [],
    loadGithubReadinessBindings(store, member),
  ]);

  const hbMap = new Map(heartbeats.map((h) => [h.hostId, h]));
  const nodeMap = new Map(agentNodes.map((n) => [n.agentId, n]));
  const allIds = Array.from(new Set([...nodeMap.keys(), ...hbMap.keys()]));

  const hosts = allIds
    .filter((id) => canMemberAccessAgentNode(member, id, nodeMap.get(id) || null))
    .map((id) => mergeAgentWithHeartbeat(nodeMap.get(id) || null, hbMap.get(id) || null, now, member, githubConfig, {
      includeCopilotQuota: true,
    }));

  return {
    status: 200,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: { hosts },
  };
}

async function handleHostHeartbeat(request) {
  const requestStartedAtMs = Date.now();
  const store = getStore();
  const hostAuth = await authenticateHostRequestAsync(request, store);
  if (!hostAuth) {
    return { status: 401, jsonBody: { error: 'Invalid host token.' } };
  }
  let body = {};
  try {
    body = await request.json();
  } catch {
    body = {};
  }
  const node = hostAuth.agentNode || (typeof store.getAgentNode === 'function' ? await store.getAgentNode(hostAuth.hostId) : null);
  const hasWorkspaceTree = Object.prototype.hasOwnProperty.call(body, 'workspaceTree') && Array.isArray(body.workspaceTree);
  const hasMcpServers = Object.prototype.hasOwnProperty.call(body, 'mcpServers') && Array.isArray(body.mcpServers);
  const hasScheduledTasks = Object.prototype.hasOwnProperty.call(body, 'scheduledTasks') && Array.isArray(body.scheduledTasks);
  const capacity = normalizeHostCapacity({ ...body, queuedTurnsCount: body.queuedTurnsCount ?? null, draining: body.draining === true });
  const verifiedIdle = body.turnInventoryComplete === true && body.activeTurnIds === undefined
    && (body.activeSessionIds === undefined || (Array.isArray(body.activeSessionIds) && body.activeSessionIds.length === 0))
    && body.busy === false && body.status !== 'busy' && body.activeTurnsCount === 0 && body.queuedTurnsCount === 0;
  const reportedSessionIds = verifiedIdle ? [] : body.activeSessionIds;
  const reportedTurnIds = verifiedIdle ? [] : body.activeTurnIds;
  const activeSessionIds = Array.isArray(reportedSessionIds)
    ? new Set(reportedSessionIds.slice(0, 200).map((id) => sanitizeId(id)).filter(Boolean))
    : null;
  const activeTurnIds = Array.isArray(reportedTurnIds)
    ? new Set(reportedTurnIds.slice(0, 200).map((id) => sanitizeId(id)).filter(Boolean))
    : null;
  const drainingSessionIds = Array.isArray(body.drainingSessionIds) ? body.drainingSessionIds.slice(0, 200).map((id) => sanitizeId(id)).filter(Boolean) : [];
  const hostDraining = Boolean(body.draining === true || capacity.draining === true || drainingSessionIds.length > 0);
  const turnInventoryComplete = typeof body.turnInventoryComplete === 'boolean' ? body.turnInventoryComplete : null;
  // An omitted draining session is not an idle session.
  const reportedTurns = (capacity.activeTurnsCount || 0) + (capacity.queuedTurnsCount || 0);
  const incompleteActivity = !activeSessionIds || !activeTurnIds
    || activeSessionIds.size >= 200 || activeTurnIds.size >= 200
    || activeSessionIds.size !== reportedSessionIds.length || activeTurnIds.size !== reportedTurnIds.length
    || reportedSessionIds.some((id) => !activeSessionIds.has(id)) || reportedTurnIds.some((id) => !activeTurnIds.has(id))
    || activeTurnIds.size < reportedTurns || (activeTurnIds.size > 0 && !activeSessionIds.size)
    || ((body.busy === true || body.status === 'busy') && !capacity.draining && !activeTurnIds.size)
    || ((body.draining === true || capacity.draining) && !body.drainingSessionIds?.length)
    || (body.drainingSessionIds !== undefined && (!Array.isArray(body.drainingSessionIds)
      || body.drainingSessionIds.length >= 200 || body.drainingSessionIds.some((id) => !activeSessionIds.has(id))))
    || (activeTurnIds.size === 0 && activeSessionIds.size > 0);
  const nowIso = new Date().toISOString();
  const turnActivity = normalizeTurnActivity(body.turnActivity, incompleteActivity ? null : activeTurnIds, requestStartedAtMs);
  const startedAt = sanitizeIsoTimestamp(body.startedAt);
  const capabilities = sanitizeHostCapabilities(body.capabilities);
  const adapterType = sanitizeAdapterType(body.adapterType || node?.adapterType || 'dsh', 'dsh');
  const adapterLabel = Object.hasOwn(body, 'adapterLabel') ? sanitizeAdapterLabel(body.adapterLabel) : undefined;
  const authStatus = normalizeCopilotAuthStatus(body.copilotAuthStatus ?? body.controlPlane?.copilotAuthStatus);
  const updaterPolicy = [body.controlPlane?.autoUpdateEnabled, body.controlPlane?.autoUpdateCapable,
    body.controlPlane?.canDispatchSelfHeal];
  let previous;
  const negotiatedProtocol = negotiateProtocol(body.protocol, resolveServerProtocolCap(process.env));
  const record = await store.upsertHost({
    hostId: hostAuth.hostId,
    protocol: negotiatedProtocol,
    displayName: body.displayName || (node && node.displayName) || hostAuth.hostId,
    adapterType,
    ...(adapterLabel !== undefined ? { adapterLabel } : {}),
    ...(authStatus ? { copilotAuthStatus: authStatus } : {}),
    status: body.status || (capacity.busy ? 'busy' : 'online'),
    ...capacity,
    activeTurnsReported: Number.isSafeInteger(body.activeTurnsCount) && body.activeTurnsCount >= 0,
    ...normalizeHostHeartbeatTelemetry(body, requestStartedAtMs),
    activeSessionIds: activeSessionIds ? [...activeSessionIds] : null, activeTurnIds: incompleteActivity ? null : [...activeTurnIds],
    turnInventoryComplete, turnActivity,
    models: sanitizeHostModels(body.models),
    ...(body.modelsSource === 'live' || body.modelsSource === 'fallback' ? { modelsSource: body.modelsSource } : {}),
    ...(sanitizeModelId(body.defaultModel, { rejectAuto: true }) ? { defaultModel: sanitizeModelId(body.defaultModel, { rejectAuto: true }) } : {}),
    workspaces: Array.isArray(body.workspaces) ? body.workspaces.slice(0, 20) : [],
    ...(hasWorkspaceTree ? { workspaceTree: sanitizeWorkspaceTree(body.workspaceTree) } : {}),
    ...(hasMcpServers ? { mcpServers: sanitizeMcpServers(body.mcpServers, nowIso) } : {}),
    ...(hasScheduledTasks ? { scheduledTasks: sanitizeScheduledTasks(body.scheduledTasks) } : {}),
    ...(Object.hasOwn(body, 'azureAuth') ? { azureAuth: sanitizeAzureAuth(body.azureAuth) } : {}),
    ...(Object.hasOwn(body, 'githubAuth') ? { githubAuth: sanitizeGithubAuth(body.githubAuth) } : {}),
    ...(Object.hasOwn(body, 'copilotQuota') ? {
      copilotQuota: (node?.adapterType || adapterType) === 'copilot-cli' ? sanitizeCopilotQuota(body.copilotQuota) : null,
    } : {}),
    ...(Object.hasOwn(body, 'copilotAccounts') ? {
      copilotAccounts: (node?.adapterType || adapterType) === 'copilot-cli' ? sanitizeCopilotAccounts(body.copilotAccounts) : null,
    } : {}),
    version: String(body.version || '').slice(0, 40),
    machine: String(body.machine || '').trim().slice(0, 64), ...(/^[a-z0-9._-]{1,24}$/i.test(String(body.osPlatform || '').trim()) ? { osPlatform: String(body.osPlatform).trim().toLowerCase() } : {}), ...(/^[a-z0-9._-]{1,24}$/i.test(String(body.osDistro || '').trim()) ? { osDistro: String(body.osDistro).trim().toLowerCase() } : {}),
    startedAt,
    askRuntimeId: startedAt && isAskRuntimeId(body.askRuntimeId) ? body.askRuntimeId : '',
    ...(body.updateStatus ? { updateStatus: sanitizeUpdateStatus(body.updateStatus) } : {}),
    ...(Number.isSafeInteger(body.localSessionCount) && body.localSessionCount >= 0 && body.localSessionCount <= 10_000_000
      ? { localSessionCount: body.localSessionCount } : {}),
    ...(capabilities !== undefined ? { capabilities } : {}),
    ...(Object.hasOwn(body, 'controlPlane') ? {
      controlPlane: normalizeControlPlaneTelemetry(body.controlPlane),
    } : {}),
    ...(updaterPolicy.some((flag) => typeof flag === 'boolean') ? { fleetUpdateVeto: updaterPolicy.includes(false) } : {}),
  }, {
    authObservedAtMs: requestStartedAtMs,
    onCommitted: (prior) => { previous = prior; },
    isUpdateAvailable: (host) => isHostUpdateAvailable(node?.adapterType || host.adapterType, host),
  });
  if (!record) return { status: 409, jsonBody: { code: 'HOST_RUNTIME_SUPERSEDED', error: 'A newer host runtime is already active.' } };
  getHubRuntimeMetricsRing().recordHeartbeat({ hostId: record.hostId, adapterType: record.adapterType, nowMs: requestStartedAtMs, transportMetrics: record.transportMetrics, upgradeHealth: record.updateStatus?.upgradeHealth });
  const transition = heartbeatClaimTransition(previous, record);
  if (transition) {
    void scheduleWorkOrderClaim(store, record.hostId, transition.trigger, `heartbeat:${record.lastSeenAt}`, transition);
  }
  await runWithTimeout(Promise.resolve().then(() => recordHostGhPushContradiction(store, record)), HEARTBEAT_MAINTENANCE_MIN_MS, 'host gh push contradiction')
    .catch((error) => console.error('[hosts.heartbeat] Anomaly contradiction check degraded; heartbeat continues.', error.message));
  const hbState = getHeartbeatRuntimeState(store);
  const { hostId } = hostAuth;
  const recoveryBudgetMs = requestStartedAtMs + HEARTBEAT_RECOVERY_CUTOFF_MS - Date.now();
  if (recoveryBudgetMs >= HEARTBEAT_MAINTENANCE_MIN_MS && !hbState.recoverInFlight.has(hostId)) {
    const recoveryPromise = Promise.resolve()
      .then(() => require('./sessionQueue').recoverHostQueues(store, hostId, {
        // The per-session activity list includes turns owned by an older draining worker.
        idle: body.busy === false && !capacity.busy,
        activeSessionIds,
        activeTurnIds,
        turnActivity,
        drainingSessionIds,
        hostDraining,
        turnInventoryComplete: turnInventoryComplete ?? undefined,
        heartbeatSeenAt: record.lastSeenAt,
        incompleteActivity,
        hostStartedAt: record.startedAt || '',
      }))
      .finally(() => {
        if (hbState.recoverInFlight.get(hostId) === recoveryPromise) hbState.recoverInFlight.delete(hostId);
      });
    hbState.recoverInFlight.set(hostId, recoveryPromise);
    try {
      await runWithTimeout(recoveryPromise, recoveryBudgetMs, 'host queue recovery');
    } catch (error) {
      console.error('[hosts.heartbeat] Queue recovery degraded; heartbeat continues.', hostId, error.message);
    }
  }
  scheduleHeartbeatOrchestrationSweeps(store, hbState, hostId, requestStartedAtMs);
  const pendingTurns = typeof store.listPendingTurns === 'function'
    ? await store.listPendingTurns(hostId, {
      limit: 50, metadataOnly: true, deadlineMs: requestStartedAtMs + HEARTBEAT_PENDING_CUTOFF_MS,
    }).catch((error) => {
      console.error('[hosts.heartbeat] Pending-turn scan degraded; heartbeat continues.', error.message);
      return [];
    })
    : [];
  const automationFailure = hbState.automationFailure.get(hostId);
  return {
    status: 200,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: {
      ok: true, host: record, pendingTurnCount: pendingTurns.length, protocol: negotiatedProtocol, negotiatedProtocol,
      ...(hbState.verificationBaseRetryPending ? { verificationBaseRetryPending: true } : {}),
      ...(automationFailure ? { automation: automationFailure } : {}),
    },
  };
}

async function handleHostVerificationBaseRetry(request) {
  const deadlineAtMs = Date.now() + VERIFICATION_BASE_RETRY_REQUEST_MS;
  const store = getStore();
  const headers = { 'Cache-Control': 'no-store' };
  try {
    const hostAuth = await withRoomSweepDeadline(deadlineAtMs - 1_000, () => authenticateHostRequestAsync(request, store));
    if (!hostAuth) return { status: 401, headers, jsonBody: { error: 'Invalid host token.' } };
    // The host only nudges a server-owned cursor; it cannot choose the work order or runner.
    const retryResult = await require('./sessions').runRoomBatchSweepTick(store, Date.now(), { deadlineAtMs, baseRetryOnly: true });
    const hbState = heartbeatRuntimeState.get(store);
    if (hbState) hbState.verificationBaseRetryPending = retryResult?.verificationBaseRetryPending === true;
    return { status: 204, headers };
  } catch (error) {
    console.warn('[hosts.verification-base-retry] Retry deferred:', error.name);
    return { status: 503, headers, jsonBody: { code: 'VERIFICATION_BASE_RETRY_DEFERRED' } };
  }
}

async function handleListPendingTurns(request) {
  const store = getStore();
  const hostAuth = await authenticateHostRequestAsync(request, store);
  if (!hostAuth) {
    return { status: 401, jsonBody: { error: 'Invalid host token.' } };
  }
  const pendingTurns = typeof store.listPendingTurns === 'function'
    ? await store.listPendingTurns(hostAuth.hostId, { limit: 20 })
    : [];
  const queueAuthorized = await require('./sessionQueue').filterQueuePendingTurns(store, pendingTurns, { forHostPoll: true });
  const authorizedPendingTurns = await Promise.all(queueAuthorized.map(async (record) => isFencedAppendPending(record) ? record : ({
    ...record, envelope: await authorizeStoredHostEnvelope(store, record.envelope, hostAuth.hostId),
  })));
  return {
    status: 200,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: { ok: true, hostId: hostAuth.hostId, pendingTurns: authorizedPendingTurns },
  };
}

async function handleAckPendingTurn(request) {
  const store = getStore();
  const hostAuth = await authenticateHostRequestAsync(request, store);
  if (!hostAuth) {
    return { status: 401, jsonBody: { error: 'Invalid host token.' } };
  }
  const turnId = sanitizeId(request.params && request.params.turnId);
  if (!turnId) {
    return { status: 400, jsonBody: { error: 'Invalid turnId.' } };
  }
  const observed = await store.getPendingTurn(hostAuth.hostId, turnId);
  const pending = observed?.hostId === hostAuth.hostId && observed.turnId === turnId
    && observed.envelope?.turnId === turnId && observed.envelope.sessionId === observed.sessionId ? observed : null;
  const wakeAck = isBackgroundWake(turnId);
  const expectedDigest = pending ? pendingTurnDigest(pending) : undefined;
  const fencedAppend = isFencedAppendPending(pending);
  let canAck = !fencedAppend;
  if (pending?.sessionId) {
    // Persist acknowledgement before deleting the delivery row, including interrupted outbox handoffs.
    const { result } = await store.mutateSession(pending.sessionId, async (latest) => {
      const active = latest.queueActiveTurns?.[turnId];
      if (fencedAppend && !matchesAppendRegistration(active, hostAuth.hostId, pending.dispatchLeaseSeq)) return { abort: true };
      const deliveredAt = new Date().toISOString();
      const patch = {};
      if (active?.hostId === hostAuth.hostId && !active.deliveredAt
        && !(Date.parse(active.createdAt) > Date.parse(pending.createdAt))) {
        patch.queueActiveTurns = { ...latest.queueActiveTurns, [turnId]: { ...active, deliveredAt } };
      }
      // Fence a concurrent poll even when the old queue index was lost.
      const wake = latest.superMasterActiveTurns?.[turnId];
      if (wakeAck && wake?.hostId === hostAuth.hostId && wake.runnerEpoch === runnerEpoch(latest)
        && pending.envelope?.payload?.runnerEpoch === wake.runnerEpoch
        && pending.envelope.payload.sourceMessageId === wake.sourceMessageId) {
        patch.superMasterActiveTurns = {
          ...latest.superMasterActiveTurns, [turnId]: { ...wake, deliveredAt, pendingAckDigest: expectedDigest },
        };
      }
      if (!Object.keys(patch).length) return { abort: true, result: fencedAppend && Boolean(active.deliveredAt) };
      const current = await store.getPendingTurn(hostAuth.hostId, turnId);
      return current && pendingTurnDigest(current) === expectedDigest ? { patch, result: true } : { abort: true };
    });
    canAck ||= result === true;
  }
  const acked = canAck && pending && typeof store.ackPendingTurn === 'function'
    ? await store.ackPendingTurn(hostAuth.hostId, turnId, { expectedDigest })
    : false;
  return {
    status: 200,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: { ok: true, hostId: hostAuth.hostId, turnId, acked: Boolean(acked) },
  };
}

async function handleAdminListAgents(request) {
  const member = authenticateMemberRequest(request);
  if (!member) return { status: 401, jsonBody: { error: 'Unauthorized' } };
  if (member.role !== ROLES.OWNER) return { status: 403, jsonBody: { error: 'Forbidden' } };

  const store = getStore();
  const now = Date.now();
  const [heartbeats, agentNodes, githubConfig] = await Promise.all([
    store.listHosts(),
    store.listAgentNodes(),
    loadGithubReadinessBindings(store, member),
  ]);
  const hbMap = new Map(heartbeats.map((h) => [h.hostId, h]));
  const nodeMap = new Map(agentNodes.map((n) => [n.agentId, n]));
  const allIds = Array.from(new Set([...nodeMap.keys(), ...hbMap.keys()]));
  const agents = allIds.map((id) => mergeAgentWithHeartbeat(nodeMap.get(id) || null, hbMap.get(id) || null, now, member, githubConfig, {
    includeCopilotQuota: true,
  }));

  return {
    status: 200,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: {
      agents,
      members: loadMembers().map(toPublicMember),
      onboardingDocUrl: getOnboardingDocUrl(),
    },
  };
}

async function handleAdminCreateAgent(request) {
  const member = authenticateMemberRequest(request);
  if (!member) return { status: 401, jsonBody: { error: 'Unauthorized' } };
  if (member.role !== ROLES.OWNER) return { status: 403, jsonBody: { error: 'Forbidden' } };

  let body = {};
  try {
    body = await request.json();
  } catch {
    return { status: 400, jsonBody: { error: 'Invalid JSON body.' } };
  }

  const displayName = String(body.displayName || '').trim().slice(0, 60);
  if (!validAgentOperations(body)) return { status: 400, jsonBody: { error: 'roles and mutedDefects must be arrays of at most 16 valid labels (96 characters each).' } };
  if (!displayName) {
    return { status: 400, jsonBody: { error: '请填写 Agent 名称。' } };
  }

  const rawId = String(body.agentId || '').trim();
  const agentId = sanitizeId(rawId) || `agent-${crypto.randomBytes(3).toString('hex')}`;
  const adapterType = resolveAdapterTypeInput(body, 'dsh');
  const allowedMembers = Array.isArray(body.allowedMembers) ? body.allowedMembers : ['owner'];

  const store = getStore();
  const existing = await store.getAgentNode(agentId);
  if (existing) {
    return { status: 409, jsonBody: { error: `节点 ID「${agentId}」已存在，请换一个 ID。` } };
  }

  const hostToken = crypto.randomBytes(32).toString('base64url');
  const tokenHash = `sha256:${sha256Hex(hostToken)}`;
  const { origin } = deriveWebAuthnContext(request);
  const setupCommand = buildSetupCommand({ origin, agentId, hostToken, displayName, adapterType });
  const agentPrompt = buildAgentPrompt({ origin, agentId, hostToken, displayName, adapterType });
  const onboardingDocUrl = getOnboardingDocUrl();
  const saved = await store.saveAgentNode({
    agentId, displayName, adapterType, ...agentNodeInputCloudFields(body),
    tokenHash, allowedMembers, roles: body.roles, mutedDefects: body.mutedDefects,
  });
  const pairing = await createNodePairingBundle(store, {
    origin, agentId, displayName, adapterType, allowedMembers, createdBy: member.memberId,
  });

  return {
    status: 201,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: {
      agent: mergeAgentWithHeartbeat(saved, null, Date.now(), member),
      hostToken, setupCommand, agentPrompt, onboardingDocUrl,
      ...(pairing || {}),
    },
  };
}

async function handleAdminUpdateAgent(request) {
  const member = authenticateMemberRequest(request);
  if (!member) return { status: 401, jsonBody: { error: 'Unauthorized' } };
  if (member.role !== ROLES.OWNER) return { status: 403, jsonBody: { error: 'Forbidden' } };

  const agentId = sanitizeId(request.params && request.params.agentId);
  if (!agentId) return { status: 400, jsonBody: { error: 'Invalid agentId.' } };

  let body = {};
  try {
    body = await request.json();
  } catch {
    return { status: 400, jsonBody: { error: 'Invalid JSON body.' } };
  }

  const store = getStore();
  if (!validAgentOperations(body)) return { status: 400, jsonBody: { error: 'roles and mutedDefects must be arrays of at most 16 valid labels (96 characters each).' } };
  const existing = await store.getAgentNode(agentId);
  if (!existing) return { status: 404, jsonBody: { error: '未找到该 Agent 节点。' } };
  if (Object.hasOwn(body, 'defaultCopilotAccount') && body.defaultCopilotAccount
    && !sanitizeCopilotAccountLogin(body.defaultCopilotAccount)) {
    return { status: 400, jsonBody: { error: '无效的默认 Copilot 账号名称。' } };
  }

  const saved = await store.saveAgentNode({
    agentId,
    displayName: body.displayName ? String(body.displayName).trim().slice(0, 60) : existing.displayName,
    adapterType: resolveAdapterTypeInput(body, existing.adapterType), ...agentNodeInputCloudFields(body),
    allowedMembers: Array.isArray(body.allowedMembers) ? body.allowedMembers : existing.allowedMembers,
    hiddenWorkspaces: body.hiddenWorkspaces !== undefined ? body.hiddenWorkspaces : existing.hiddenWorkspaces,
    ...(Object.hasOwn(body, 'defaultCopilotAccount') ? { defaultCopilotAccount: sanitizeCopilotAccountLogin(body.defaultCopilotAccount) } : {}),
    roles: body.roles,
    mutedDefects: body.mutedDefects,
  });

  return {
    status: 200,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: { agent: mergeAgentWithHeartbeat(saved, null, Date.now(), member) },
  };
}

async function handleAdminRotateAgentToken(request) {
  const member = authenticateMemberRequest(request);
  if (!member) return { status: 401, jsonBody: { error: 'Unauthorized' } };
  if (member.role !== ROLES.OWNER) return { status: 403, jsonBody: { error: 'Forbidden' } };

  const agentId = sanitizeId(request.params && request.params.agentId);
  if (!agentId) return { status: 400, jsonBody: { error: 'Invalid agentId.' } };

  const store = getStore();
  const existing = await store.getAgentNode(agentId);
  if (!existing) return { status: 404, jsonBody: { error: '未找到该 Agent 节点。' } };

  const hostToken = crypto.randomBytes(32).toString('base64url');
  const tokenHash = `sha256:${sha256Hex(hostToken)}`;
  const { origin } = deriveWebAuthnContext(request);
  const setup = { origin, agentId, hostToken, displayName: existing.displayName, adapterType: existing.adapterType };
  const setupCommand = buildSetupCommand(setup);
  const agentPrompt = buildAgentPrompt(setup);
  const onboardingDocUrl = getOnboardingDocUrl();
  const saved = await store.saveAgentNode({ ...existing, tokenHash });
  const pairing = await createNodePairingBundle(store, {
    origin, agentId, displayName: existing.displayName, adapterType: existing.adapterType,
    allowedMembers: existing.allowedMembers, createdBy: member.memberId,
  });

  return {
    status: 200,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: {
      agent: mergeAgentWithHeartbeat(saved, null, Date.now(), member),
      hostToken, setupCommand, agentPrompt, onboardingDocUrl,
      ...(pairing || {}),
    },
  };
}

async function handleAdminDeleteAgent(request) {
  const member = authenticateMemberRequest(request);
  if (!member) return { status: 401, jsonBody: { error: 'Unauthorized' } };
  if (member.role !== ROLES.OWNER) return { status: 403, jsonBody: { error: 'Forbidden' } };

  const agentId = sanitizeId(request.params && request.params.agentId);
  if (!agentId) return { status: 400, jsonBody: { error: 'Invalid agentId.' } };

  const store = getStore();
  const hadHost = typeof store.getHost === 'function' ? Boolean(await store.getHost(agentId)) : false;
  const deleted = await store.deleteAgentNode(agentId);
  if (!deleted && !hadHost) return { status: 404, jsonBody: { error: '未找到该 Agent 节点。' } };

  return {
    status: 200,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: { deleted: true, agentId },
  };
}

app.http('hostsList', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'hosts',
  handler: handleListHosts,
});

app.http('hostsHeartbeat', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'hosts/heartbeat',
  handler: handleHostHeartbeat,
});

app.http('hostsVerificationBaseRetry', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'hosts/verification-base-retry',
  handler: handleHostVerificationBaseRetry,
});

app.http('adminListAgents', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'agents/manage',
  handler: handleAdminListAgents,
});

app.http('adminCreateAgent', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'agents/manage',
  handler: handleAdminCreateAgent,
});

app.http('adminUpdateAgent', {
  methods: ['PATCH'],
  authLevel: 'anonymous',
  route: 'agents/manage/{agentId}',
  handler: handleAdminUpdateAgent,
});

app.http('adminRotateAgentToken', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'agents/manage/{agentId}/rotate-token',
  handler: handleAdminRotateAgentToken,
});

async function handleTriggerHostUpdate(request) {
  const member = authenticateMemberRequest(request);
  if (!member) return { status: 401, jsonBody: { error: 'Unauthorized' } };
  if (member.role !== ROLES.OWNER) {
    return { status: 403, jsonBody: { error: '仅管理员可触发远程升级。' } };
  }
  const hostId = sanitizeId(request.params && request.params.hostId);
  if (!hostId) return { status: 400, jsonBody: { error: 'Missing hostId' } };

  const dispatch = await dispatchHostUpdate({ hostId, requestedBy: member.memberId, force: true })
    .catch(() => ({ sent: false }));
  return {
    status: 202,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: { ok: true, hostId, dispatched: Boolean(dispatch && dispatch.sent) },
  };
}

app.http('hostTriggerUpdate', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'hosts/{hostId}/update',
  handler: handleTriggerHostUpdate,
});

async function handleAdminCreateHostPairingCode(request) {
  const member = authenticateMemberRequest(request);
  if (!member) return { status: 401, jsonBody: { error: 'Unauthorized' } };
  if (member.role !== ROLES.OWNER) return { status: 403, jsonBody: { error: 'Forbidden' } };

  let body = {};
  try {
    body = await request.json();
  } catch {
    body = {};
  }

  const adapterType = resolveAdapterTypeInput(body, 'copilot-cli');
  const agentId = sanitizeId(body.agentId || '');
  const displayName = String(body.displayName || '').trim().slice(0, 60);
  const allowedMembers = Array.isArray(body.allowedMembers) && body.allowedMembers.length > 0
    ? body.allowedMembers
    : ['owner'];
  const requestedTtl = Number(body.ttlSec);
  const ttlSec = Number.isFinite(requestedTtl)
    ? Math.max(HOST_PAIRING_MIN_TTL_SEC, Math.min(Math.floor(requestedTtl), HOST_PAIRING_MAX_TTL_SEC))
    : HOST_PAIRING_DEFAULT_TTL_SEC;

  const pairingCode = `pair_${crypto.randomBytes(24).toString('base64url')}`;
  const codeHash = sha256Hex(pairingCode);
  const store = getStore();
  const record = await store.createHostPairingCode({
    codeHash,
    agentId,
    displayName,
    adapterType,
    allowedMembers,
    createdBy: member.memberId,
    ttlSec,
  });

  const { origin } = deriveWebAuthnContext(request);
  const pairCommand = `node scripts/pair-copilot-worker.mjs --hub "${origin}" --code "${pairingCode}" --write-env --smoke-test`;
  const installCommands = buildOneLineInstallCommands({ origin, pairingCode, adapterType: record.adapterType });

  return {
    status: 201,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: {
      pairingId: record.pairingId, pairingCode, expiresAt: record.expiresAt, ttlSec,
      agentId: record.agentId || null, displayName: record.displayName || null,
      adapterType: record.adapterType, pairCommand, installCommands,
    },
  };
}

async function handleHostPair(request) {
  let body = {};
  try {
    body = await request.json();
  } catch {
    return { status: 400, jsonBody: { error: 'Invalid JSON body.' } };
  }

  const pairingCode = String(body.pairingCode || body.code || '').trim();
  if (!pairingCode || pairingCode.length < 16) {
    return { status: 400, jsonBody: { error: 'Valid pairingCode is required.' } };
  }

  const store = getStore();
  if (typeof store.consumeHostPairingCode !== 'function') {
    return { status: 501, jsonBody: { error: 'Host pairing is not supported by current store.' } };
  }

  const codeHash = sha256Hex(pairingCode);
  const record = await store.consumeHostPairingCode(codeHash);
  if (!record) {
    return { status: 401, jsonBody: { error: 'Invalid, expired, or already used pairing code.' } };
  }

  const requestedAgentId = sanitizeId(body.agentId || body.hostId || '');
  const agentId = record.agentId || requestedAgentId || `agent-${crypto.randomBytes(3).toString('hex')}`;
  const adapterType = record.adapterType || resolveAdapterTypeInput(body, 'copilot-cli');
  const displayName = (record.displayName || String(body.displayName || '').trim() || agentId).slice(0, 60);

  const hostToken = crypto.randomBytes(32).toString('base64url');
  const tokenHash = `sha256:${sha256Hex(hostToken)}`;
  const existing = await store.getAgentNode(agentId);
  const saved = await store.saveAgentNode({
    ...(existing || {}),
    agentId, displayName, adapterType, tokenHash,
    allowedMembers: record.allowedMembers || (existing && existing.allowedMembers) || ['owner'],
  });

  const { origin } = deriveWebAuthnContext(request);
  const envPrefix = adapterType === 'copilot-cli'
    ? 'COPILOT_HUB'
    : (adapterType === 'dsh' ? 'DSH_HUB' : 'WEB_AGENT_HUB');

  return {
    status: 201,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: {
      ok: true,
      hostId: saved.agentId,
      agentId: saved.agentId,
      displayName: saved.displayName,
      adapterType: saved.adapterType,
      hostToken,
      hubUrl: origin,
      envPrefix,
    },
  };
}

for (const [name, methods, route, handler] of [
  ['adminCreateHostPairingCode', ['POST'], 'agents/pairing-codes', handleAdminCreateHostPairingCode],
  ['hostsPair', ['POST'], 'hosts/pair', handleHostPair],
  ['hostsPendingTurnsList', ['GET'], 'hosts/pending-turns', handleListPendingTurns],
  ['hostsPendingTurnAck', ['POST'], 'hosts/pending-turns/{turnId}/ack', handleAckPendingTurn],
  ['hostsPing', ['GET'], 'hosts/{hostId}/ping', handlePingHost],
  ['adminDeleteAgent', ['DELETE'], 'agents/manage/{agentId}', handleAdminDeleteAgent],
]) app.http(name, { methods, authLevel: 'anonymous', route, handler });

module.exports = {
  sanitizeAzureAuth,
  ONLINE_TTL_MS,
  RECOMMENDED_ADAPTER_VERSIONS,
  resolveBoundedAskCapability,
  getOnboardingDocUrl,
  getHubRepoSlug,
  filterWorkspaceTreeForMember,
  mergeAgentWithHeartbeat,
  loadGithubReadinessBindings,
  sanitizeMcpServers, sanitizeScheduledTasks,
  handleListHosts, handleHostHeartbeat, handlePingHost,
  flushHeartbeatOrchestrationSweeps, handleHostVerificationBaseRetry,
  handleListPendingTurns,
  handleAckPendingTurn,
  handleTriggerHostUpdate,
  handleAdminListAgents, handleAdminCreateAgent, handleAdminUpdateAgent,
  handleAdminRotateAgentToken, handleAdminDeleteAgent,
  handleAdminCreateHostPairingCode, handleHostPair,
};

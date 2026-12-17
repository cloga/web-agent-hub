'use strict';

const { createHash } = require('node:crypto');
const { canMemberAccessAgentNode, canMemberAccessSession } = require('./auth');
const { isWorkOrderTimeout, resolveReadonlyCapability, loadReadonlyCapabilityFailures } = require('./superMaster');
const { classifyWorkOrder } = require('./workOrderInbox');
const { readPostDeployCanary } = require('./postDeployCanary');
const { SOURCE_REPO, DEPLOY_REPO, POST_MERGE_DEPLOY_SOURCE, sha } = require('./postMergeDeployEvidence');
const { CONTROL_PLANES, BOUNDED_NEXT_ACTIONS, readFactoryMetamonitorHeartbeat } = require('./factoryMetamonitor');
const { LEAD_TRIAGE_ROLE, LEAD_TRIAGE_INCOMPLETE, needsLeadTriageHandback, hasLeadTriageHandbackIntent,
  resolveLeadTriageParent, canAccessLeadTriage } = require('./leadTriage');
const { isStrandedVerifierRecovery, isWaitingForVerifier, isVerifierRouteRetryStalled } = require('./verificationRouteRetry');

const DAY_MS = 86400000;
const HIGH_ORPHAN_WORKTREE_COUNT = 5;
const AUTH_PUSH_WARNINGS = ['github_unauthorized', 'github_profile_not_authenticated'];
const time = (value) => Date.parse(value || '') || 0;
const recent = (at, nowMs) => at > nowMs - DAY_MS && at <= nowMs;
const deployRunUrl = new RegExp(`^https://github\\.com/${DEPLOY_REPO}/actions/runs/[1-9]\\d*/attempts/[1-9]\\d*$`);
const repoOf = (value) => String(typeof value === 'string' ? value : value?.repo || '').toLowerCase();
const projectOf = (order, session) => repoOf(order.configSnapshot?.projectRepo || session.projectRepo);
const targetIds = (order) => [...new Set([
  order.targetHostId, order.verifierHostId,
  ...(order.targetHostIds || []), ...(order.targets || []).map((t) => t?.hostId),
  ...Object.keys(order.nodes || {}), ...Object.keys(order.configSnapshot?.nodes || {}),
  ...Object.values(order.nodes || {}).map((n) => n?.hostId),
  ...Object.values(order.configSnapshot?.nodes || {}).map((n) => n?.hostId),
].filter(Boolean))];
const internal = (order) => order.sessionRole === 'super_master_verifier'
  || order.sessionRole === LEAD_TRIAGE_ROLE
  || order.sessionRole === 'verifier' || order.internal === true
  || order.automationMeta?.kind === 'dreaming'
  || ['verification', 'verifier', 'internal'].includes(order.taskType)
  || ['verification', 'verifier', 'internal'].includes(order.configSnapshot?.taskType);
const superseded = (order) => Boolean(order.supersededBy || order.supersededAt || order.archivedAt
  || order.verificationStatus === 'superseded');

function dedupeKey(memberId, hostId, defect, scope = '') {
  return `proactive_${createHash('sha256').update(JSON.stringify([memberId, hostId, defect, scope])).digest('hex').slice(0, 40)}`;
}

function verificationProgressAt(order, verifierUpdatedAt = '') {
  return Math.max(
    time(order.verificationStartedAt), time(order.verificationDispatchedAt),
    time(order.verificationLastProgressAt), time(order.lastProgressAt), time(verifierUpdatedAt),
    ...((order.verificationHistory || []).map((entry) => time(entry.at || entry.createdAt))),
  ) || time(order.updatedAt || order.createdAt);
}

async function loadProactiveScope(store, member, nowMs, knownSessions) {
  const [heartbeats, nodes, sessions] = await Promise.all([
    store.listHosts(), typeof store.listAgentNodes === 'function' ? store.listAgentNodes() : [],
    knownSessions || store.listSessionsForMember(member.memberId, false),
  ]);
  const nodeMap = new Map(nodes.map((n) => [n.agentId, n]));
  const heartbeatById = new Map(heartbeats.map((h) => [h.hostId, h]));
  const sessionById = new Map(sessions.map((s) => [s.sessionId, s]));
  const allowedHost = (id) => canMemberAccessAgentNode(member, id, nodeMap.get(id));
  const projectVisible = (id, project, workspaceId) => {
    if (member.role === 'owner') return true;
    const hidden = nodeMap.get(id)?.hiddenWorkspaces?.[member.memberId] || [];
    if (hidden.includes(workspaceId)) return false;
    const hb = heartbeatById.get(id);
    const matches = (hb?.workspaceTree || []).filter((ws) => project && repoOf(ws.git?.repo) === project);
    return !matches.length || matches.some((ws) => !hidden.includes(ws.workspaceId));
  };
  const accessibleSessions = sessions.filter((s) => s.memberId === member.memberId
    && s.sessionRole !== 'super_master_verifier'
    && s.sessionRole !== LEAD_TRIAGE_ROLE
    && canMemberAccessSession(member, s, nodeMap.get(s.hostId), nodeMap)
    && (s.kind === 'room' ? (s.participants || []).every((id) => {
      const cfg = s.participantConfigs?.[id] || {};
      return projectVisible(cfg.hostId || id, repoOf(s.projectRepo), cfg.workspaceId);
    }) : projectVisible(s.hostId, repoOf(s.projectRepo), s.workspaceId)));
  // Use the same version, online TTL and workspace ACL logic as the host directory.
  const { mergeAgentWithHeartbeat, loadGithubReadinessBindings } = require('../functions/hosts');
  const [readonlyFailures, githubConfig] = await Promise.all([
    loadReadonlyCapabilityFailures(store, member.memberId, sessions),
    loadGithubReadinessBindings(store, member),
  ]);
  const hosts = heartbeats.filter((h) => allowedHost(h.hostId))
    .map((h) => ({
      ...mergeAgentWithHeartbeat(nodeMap.get(h.hostId), h, nowMs, member, githubConfig),
      readonlyFailure: readonlyFailures.get(h.hostId) || null,
    }));
  const hostMap = new Map(hosts.map((h) => [h.hostId, h]));
  const orders = [];
  const ownerSessions = accessibleSessions.filter((s) => s.isSuperMaster || s.kind === 'room');
  const listsByOwner = await Promise.all(ownerSessions.map(async (session) => ({
    session,
    list: await store.listWorkOrders(session.sessionId, 200, { includeAll: true, projection: 'summary' }),
  })));
  for (const { session, list } of listsByOwner) {
    for (const order of list) {
      const ids = targetIds(order);
      if (!ids.length || !ids.every(allowedHost)) continue;
      const project = projectOf(order, session);
      const hiddenTarget = ids.some((id) => {
        const workspaceId = order.nodes?.[id]?.workspaceId || order.configSnapshot?.nodes?.[id]?.workspaceId;
        return !projectVisible(id, project, workspaceId);
      });
      if (!hiddenTarget) orders.push({ order, session, ids, project });
    }
  }
  const verifierProgress = new Map();
  for (const { order, session } of orders) {
    const verifier = order.verifierSessionId ? sessionById.get(order.verifierSessionId) : null;
    if (verifier?.memberId === member.memberId && verifier.sessionRole === 'super_master_verifier'
      && verifier.targetWorkOrderId === order.workOrderId && verifier.targetWorkOrderRoomId === session.sessionId
      && order.verificationRunId && verifier.verificationRunId === order.verificationRunId
      && verifier.hostId === order.verifierHostId && allowedHost(verifier.hostId)
      && canMemberAccessSession(member, verifier, nodeMap.get(verifier.hostId), nodeMap)) {
      verifierProgress.set(`${session.sessionId}/${order.workOrderId}`, verifier.updatedAt);
    }
  }
  return { accessibleSessions, orders, hosts, hostMap, nodeMap, allowedHost, verifierProgress };
}

async function scanSuperMasterProactive({ store, member, nowMs = Date.now(), scope: providedScope = null }) {
  if (!member?.memberId) throw new Error('A resolved Super Master member is required.');
  if (!Number.isFinite(nowMs)) throw new Error('nowMs must be finite.');
  const scope = providedScope || await loadProactiveScope(store, member, nowMs);
  const findings = [];
  const signalKeys = new Set();
  const add = (category, hostId, defect, summary, suggestedAction, {
    severity = 'warning', project = '', scopeId = '', autoFixable = false, ref, investigation, hostHealth,
  } = {}) => {
    if (category === 'unhealthy_host' && scope.hostMap.get(hostId)?.mutedDefects?.includes(defect)) return;
    const key = dedupeKey(member.memberId, hostId, defect, scopeId || project);
    if (signalKeys.has(key)) return;
    signalKeys.add(key);
    const recentlyDispatched = scope.orders.some(({ order, ids, project: repairProject }) => {
      const created = time(order.createdAt);
      return order.automationMeta?.kind === 'proactive_repair'
        && order.automationMeta.operation !== 'diagnosis'
        && order.automationMeta.dedupeKey === key && ids.includes(hostId)
        && repairProject === project && created > nowMs - DAY_MS && created <= nowMs;
    });
    findings.push({
      category, severity, autoFixable, dedupeKey: key, targetHostId: hostId,
      defect, summary, suggestedAction, recentlyDispatched,
      ...(project ? { projectRepo: project } : {}),
      ...(ref ? { roomId: ref.roomId, workOrderId: ref.workOrderId, repairOperation: ref.operation } : {}),
      ...(investigation ? { investigation } : {}),
      ...(hostHealth ? { hostHealth } : {}),
    });
  };
  for (const host of scope.hosts.filter((h) => h.online)) {
    const id = host.hostId;
    const projects = [...new Set([
      ...(host.workspaceTree || []).map((ws) => repoOf(ws.git?.repo)),
      ...scope.accessibleSessions.filter((s) => s.hostId === id).map((s) => repoOf(s.projectRepo)),
    ].filter(Boolean))];
    if (!projects.length) projects.push('');
    const addHost = (defect, summary, suggestedAction, options = {}) => {
      for (const project of projects) add('unhealthy_host', id, defect, summary, suggestedAction, { ...options, project });
    };
    if (host.updateAvailable && host.controlPlane?.autoUpdateEnabled !== true) {
      addHost('host_update', 'Host update is available; automatic updates are not confirmed enabled.',
        'Review the host update policy; do not upgrade or restart automatically.');
    }
    if (host.updateStale) {
      addHost('host_update_stale', 'The host has not converged to the recommended adapter release for more than 24 hours.',
        'Inspect the updater status, release manifest and drain state; do not upgrade or restart automatically.',
        { hostHealth: {
          updateAvailableSince: host.updateAvailableSince, updateLagHours: host.updateLagHours, updateStale: true,
        } });
    }
    const { memoryPct, diskFreePct, diskFreeGb, orphanWorktreesCount } = host.loadSummary;
    if (host.resourcePressure !== 'none') {
      addHost('resource_pressure', 'Fresh host telemetry shows high memory usage or low workspace disk space.',
        'Prefer a healthier work-order target; inspect memory and disk use without stopping work or deleting files.',
        { hostHealth: { resourcePressure: host.resourcePressure, memoryPct, diskFreePct, diskFreeGb } });
    }
    if (orphanWorktreesCount >= HIGH_ORPHAN_WORKTREE_COUNT) {
      addHost('orphan_worktrees', 'At least five prunable Git worktrees were detected in the monitored roots.',
        'Review prunable entries locally and confirm ownership before any cleanup.',
        { hostHealth: { orphanWorktreesCount } });
    }
    if (host.adapterType === 'copilot-cli' && resolveReadonlyCapability(host).sdkAvailable === false) {
      addHost('sdk_unavailable', 'Copilot SDK is unavailable.',
        'Inspect SDK readiness read-only; installation and authentication require separate authorization.');
    }
    if (host.mcpServers.some((mcp) => mcp.status === 'error')) {
      addHost('mcp_error', 'One or more MCP servers report an error.',
        'Inspect sanitized MCP health read-only; do not authenticate, reconnect or restart automatically.');
    }
    for (const ws of host.workspaceTree || []) {
      const project = repoOf(ws.git?.repo);
      if (host.controlPlane?.toolchains?.git === null && (ws.git || ws.managed === true || ws.gitWorkspace === true)) {
        add('unhealthy_host', id, 'git_unavailable', 'The Git toolchain probe failed on a host with a visible Git workspace.',
          'Check Git discovery and PATH in the adapter runtime; do not install or change configuration automatically.',
          { project });
      }
      if (ws.git?.pushHealth === 'blocked') {
        add('unhealthy_host', id, 'push_blocked', 'A visible project workspace reports blocked push health.',
          'Diagnose the matching repository read-only; do not change remotes, credentials or permissions.',
          { project });
      } else if (ws.git?.pushHealth === 'warning') {
        const reasons = (ws.git.pushHealthReason || '').split('; ');
        for (const defect of AUTH_PUSH_WARNINGS.filter((reason) => reasons.includes(reason))) {
          add('unhealthy_host', id, defect, 'A visible workspace reports a GitHub authentication warning for pushes.',
            'Check the repository-bound GitHub profile read-only; do not authenticate or modify credentials automatically.',
            { project });
        }
      }
    }
  }

  const replacementRefs = new Set();
  for (const { order } of scope.orders) {
    for (const ref of [order.continuationOf, order.pivotRoot]) {
      if (ref?.roomId && ref?.workOrderId
        && (ref.roomId !== order.roomId || ref.workOrderId !== order.workOrderId)) {
        replacementRefs.add(`${ref.roomId}/${ref.workOrderId}`);
      }
    }
  }
  for (const { order, session, ids, project } of scope.orders) {
    if (internal(order) || superseded(order) || order.stoppedAt || order.verificationStatus === 'stopped') continue;
    const deployed = order.releaseStatus?.deployed;
    if (project === SOURCE_REPO && !order.humanResolvedAt && deployed?.status === 'failed'
      && deployed.source === POST_MERGE_DEPLOY_SOURCE && deployed.note === 'production_upload_failed'
      && Number.isFinite(deployed.failedAt) && recent(deployed.failedAt, nowMs)
      && sha(deployed.sha) && deployRunUrl.test(deployed.runUrl)) {
      add('runtime_anomaly', '', 'production_upload_failed', 'A verified production upload failed.',
        'Inspect the failed upload attempt and the bound deployment ledger; do not rerun or deploy.',
        { project, severity: 'error', investigation: {
          source: POST_MERGE_DEPLOY_SOURCE, roomId: session.sessionId, workOrderId: order.workOrderId,
          releaseSha: deployed.sha, runUrl: deployed.runUrl,
        } });
    }
    if (order.verificationStatus === LEAD_TRIAGE_INCOMPLETE) {
      if (isStrandedVerifierRecovery(order, nowMs)) continue;
      const ageFrom = time(order.lastTriagedAt) || time(order.updatedAt);
      if (needsLeadTriageHandback(order) && ageFrom && nowMs - ageFrom > 10 * 60000
        && !replacementRefs.has(`${session.sessionId}/${order.workOrderId}`)) {
        const parent = await resolveLeadTriageParent(store, order);
        if (parent?.memberId === member.memberId && scope.accessibleSessions.some((s) => s.sessionId === parent.sessionId)
          && await canAccessLeadTriage(store, member, parent, order, scope.nodeMap)) {
          const safeHandbackWake = hasLeadTriageHandbackIntent(order)
            && Number(order.triageParentHandbackLeaseUntil || 0) <= nowMs
            && !order.pendingHumanApproval && !order.pendingApproval && !order.humanResolvedAt
            && order.escalationTier !== 'needs_human_decision';
          add('stalled_triage', parent.hostId, LEAD_TRIAGE_INCOMPLETE, 'Lead triage ended without a recorded parent handback.',
            safeHandbackWake
              ? 'Autonomously wake the authorized parent Super Master handback while preserving all ACL and human-boundary gates.'
              : 'Inspect the handback and work-order ledger read-only; do not dispatch from this finding.',
            { project, scopeId: `${session.sessionId}:${order.workOrderId}`,
              autoFixable: safeHandbackWake,
              ref: { roomId: session.sessionId, workOrderId: order.workOrderId, ...(safeHandbackWake ? { operation: 'triage_handback_wake' } : {}) } });
        }
      }
      continue;
    }
    if (isWaitingForVerifier(order)) {
      if (isVerifierRouteRetryStalled(order, nowMs)) {
        add('stalled_verification', (order.targetHostIds || Object.keys(order.nodes || {}))[0],
          'stalled_verification', 'The verifier route is still waiting after its retry deadline.',
          'Reconcile the existing verifier route retry without restarting verification or waking triage.',
          { project, scopeId: `${project}:${session.sessionId}:${order.workOrderId}`, autoFixable: true,
            ref: { roomId: session.sessionId, workOrderId: order.workOrderId, operation: 'verification_reconcile' } });
      }
      continue;
    }
    const verification = order.verificationAutoRestartPending === true
      || ['pending_verification', 'preparing', 'verifying'].includes(order.verificationStatus);
    if (verification) {
      const progress = verificationProgressAt(order, scope.verifierProgress.get(`${session.sessionId}/${order.workOrderId}`));
      if (order.verificationAutoRestartPending === true || (progress && nowMs - progress > 30 * 60000)) {
        add('stalled_verification', order.verifierHostId || ids[0], 'stalled_verification', 'Verification has not progressed for over 30 minutes.',
          'Inspect verifier liveness and evidence read-only; preserve the existing verification gate.',
          {
            project, scopeId: `${project}:${session.sessionId}:${order.workOrderId}`,
            autoFixable: !order.pendingHumanApproval && !order.pendingApproval
              && !order.humanResolvedAt && order.escalationTier !== 'needs_human_decision'
              && !['running', 'queued', 'retrying'].includes(order.status)
              && (order.verificationAutoRestartPending === true
                || ['pending_verification', 'preparing', 'verifying'].includes(order.verificationStatus)),
            ref: { roomId: session.sessionId, workOrderId: order.workOrderId, operation: 'verification_reconcile' },
          });
      }
    } else if (['failed', 'timed_out', 'error'].includes(order.status) && isWorkOrderTimeout(order)
      && !replacementRefs.has(`${session.sessionId}/${order.workOrderId}`)) {
      add('orphan_timeout', ids[0], 'orphan_timeout', 'A failed SDK timeout business order has no visible replacement.',
        'Inspect the existing timeout-continuation policy; do not create an unlinked replacement.',
        {
          project, scopeId: `${project}:${session.sessionId}:${order.workOrderId}`,
          autoFixable: Boolean(project) && scope.accessibleSessions.some((s) => s.isSuperMaster
            && s.hostId && s.sessionId === order.dispatchedBySuperMasterSessionId)
            && !order.pendingHumanApproval && !order.timeoutContinuation?.count
            && ['', 'implementation', 'refactor'].includes(order.taskType || order.configSnapshot?.taskType || '')
            && !(order.appends || []).some((a) => ['queued', 'running'].includes(a.status)),
          ref: { roomId: session.sessionId, workOrderId: order.workOrderId, operation: 'timeout_recovery' },
        });
    }
  }
  const decisions = scope.orders.filter(({ order }) => classifyWorkOrder(order) === 'needs_decision'
    || ((superseded(order) || internal(order)) && !order.humanResolvedAt
      && (order.pendingHumanApproval || ['failed', 'timed_out', 'blocked', 'error'].includes(order.status))));
  const noisy = decisions.filter(({ order }) => internal(order) || superseded(order));
  if (decisions.length >= 5 || noisy.length) {
    add('decision_inbox', '', 'decision_noise', 'Decision Inbox contains a surge or superseded/internal noise.',
      'Review decision classification read-only; retain genuine human approvals and do not resolve orders automatically.');
  }

  // Sensor1 is optional. Its absence is normal; actual storage errors must remain failures.
  if (typeof store.listRuntimeAnomalies === 'function') {
    const anomalies = await store.listRuntimeAnomalies({
      memberId: member.memberId, since: new Date(nowMs - DAY_MS).toISOString(),
    });
    for (const anomaly of anomalies) {
      const session = scope.accessibleSessions.find((s) => s.sessionId === anomaly.sessionId);
      const hostId = anomaly.hostId;
      const project = repoOf(anomaly.projectRepo);
      const sessionHosts = session?.kind === 'room'
        ? (session.participants || []).map((id) => session.participantConfigs?.[id]?.hostId || id)
        : [session?.hostId];
      const at = time(anomaly.createdAt);
      if (anomaly.memberId !== member.memberId || !session || !scope.allowedHost(hostId)
        || !sessionHosts.includes(hostId) || !project || project !== repoOf(session.projectRepo)
        || !at || at <= nowMs - DAY_MS || at > nowMs) continue;
      const packFailure = ['capability_pack_sync_failed', 'capability_pack_sync_failure'].includes(anomaly.category);
      if (packFailure && scope.hostMap.get(hostId)?.online) {
        add('unhealthy_host', hostId, 'capability_pack_sync_failed', 'Capability pack synchronization failed.',
          'Inspect pack synchronization metadata read-only; do not install or modify capability packs automatically.',
          { project });
      }
      add('runtime_anomaly', hostId, packFailure ? 'runtime_capability_pack_sync_failed' : 'runtime_error',
        packFailure ? 'Capability pack synchronization failed.' : 'Scoped runtime anomalies require inspection.',
        'Inspect the scoped runtime metadata read-only; do not expose raw anomaly messages or broaden permissions.',
        { project, scopeId: `${project}:${session.sessionId}` });
    }
  }
  const degradation = new Map();
  const collectDegradation = (anomaly, hostId, project, sessionId = '') => {
    const key = JSON.stringify([anomaly.source, hostId, project, sessionId, anomaly.fingerprint]);
    const group = degradation.get(key) || { hostId, project, sessionId, source: anomaly.source, occurrences: 0 };
    group.occurrences += recent(time(anomaly.firstSeenAt), nowMs) && Number.isSafeInteger(anomaly.occurrences)
      && anomaly.occurrences > 0 ? anomaly.occurrences : 1;
    group.critical ||= anomaly.severity === 'critical';
    degradation.set(key, group);
  };
  if (typeof store.listAnomalies === 'function') {
    for (const anomaly of await store.listAnomalies()) {
      if (anomaly.category === 'cadence_failure') continue;
      const at = time(anomaly.lastSeenAt);
      if (!at || !recent(at, nowMs)) continue;
      if (anomaly.category === 'silent_degradation' && anomaly.source === 'heartbeat_gh_probe'
        && member.role === 'owner' && !anomaly.memberId && !anomaly.sessionId && scope.hostMap.has(anomaly.hostId)) {
        collectDegradation(anomaly, anomaly.hostId, SOURCE_REPO);
      }
      if (!anomaly.memberId && !anomaly.sessionId && !anomaly.hostId) {
        if (member.role === 'owner') add('runtime_anomaly', '', 'platform_runtime_error',
          'Unattributed platform runtime failures require owner inspection.',
          'Inspect the owner-only anomaly inbox read-only; do not broaden permissions.');
        continue;
      }
      if (anomaly.memberId !== member.memberId) continue;
      const session = scope.accessibleSessions.find((s) => s.sessionId === anomaly.sessionId);
      if (!session) continue;
      const related = anomaly.workOrderId && scope.orders.find(({ order }) =>
        order.roomId === session.sessionId && order.workOrderId === anomaly.workOrderId);
      if (anomaly.workOrderId && !related) continue;
      const sessionHosts = session.kind === 'room'
        ? (session.participants || []).map((id) => session.participantConfigs?.[id]?.hostId || id)
        : [session.hostId];
      const hostId = anomaly.hostId || (related?.order.targetHostIds?.length === 1
        ? related.order.targetHostIds[0] : sessionHosts.length === 1 ? sessionHosts[0] : '');
      const project = related?.project || repoOf(session.projectRepo);
      if (!hostId || (!project && !session.isSuperMaster) || !scope.allowedHost(hostId)
        || !(related ? related.ids : sessionHosts).includes(hostId)) continue;
      if (project && anomaly.category === 'silent_degradation' && anomaly.source === 'verification_strategy') {
        collectDegradation(anomaly, hostId, project, session.sessionId);
      }
      add('runtime_anomaly', hostId, 'runtime_error', 'Scoped runtime anomalies require inspection.',
        'Inspect the scoped runtime metadata read-only; do not expose raw anomaly messages.',
        { project, scopeId: `${project}:${session.sessionId}` });
    }
  }
  for (const { source, hostId, project, sessionId, occurrences, critical } of degradation.values()) {
    if (!critical && occurrences < 2) continue;
    add('runtime_anomaly', hostId, `silent_degradation_${source}`, 'Repeated or critical control-plane fallback.',
      source === 'verification_strategy' ? 'Compare the recorded route against the expected premerge policy.'
        : 'Compare host GitHub readiness against same-owner workspace push health.',
      { project, severity: critical ? 'critical' : 'warning', investigation: {
        source, occurrences, ...(sessionId ? { sessionId } : {}),
      } });
  }
  if (typeof store.getProtocolProbe === 'function') {
    const canary = await readPostDeployCanary(store);
    if (canary?.status === 'failed' && canary.memberId === member.memberId && recent(time(canary.observedAt), nowMs)
      && scope.orders.some(({ order, session, project, ids }) => project === SOURCE_REPO && session.sessionId === canary.roomId
        && order.workOrderId === canary.workOrderId && !order.humanResolvedAt && !order.stoppedAt && !superseded(order)
        && canary.hosts.every((host) => ids.includes(host.hostId)))) {
      const mismatchedHosts = canary.hosts.filter((host) =>
        host.version !== host.expectedVersion || host.strategy !== canary.expectedStrategy).slice(0, 2);
      add('runtime_anomaly', '', 'first_production_handoff_failed', 'First production work order missed the release canary.',
        'Compare the recorded route and host versions with the stamped production release.',
        { project: SOURCE_REPO, severity: 'error', investigation: {
          source: 'post_deploy_canary', roomId: canary.roomId, workOrderId: canary.workOrderId,
          releaseSha: canary.releaseSha, actualStrategy: canary.actualStrategy, expectedStrategy: canary.expectedStrategy,
          fallbackReason: canary.fallbackReason, mismatchedHosts,
        } });
    }
    if (member.role === 'owner') {
      const patrol = await readFactoryMetamonitorHeartbeat({ store, nowMs });
      if (patrol.readError) throw new Error(`Factory patrol receipt unavailable: ${patrol.readError}`);
      if (!patrol.stale && time(patrol.lastCheckedAt) <= nowMs) {
        for (const alert of patrol.alerts) {
          if (alert.owner !== member.memberId || alert.status !== 'open' || alert.severity !== 'P0'
            || alert.autoActionSuppressed || !CONTROL_PLANES.includes(alert.plane)
            || !['failed', 'missed_trigger'].includes(alert.state)) continue;
          add('runtime_anomaly', '', `factory_${alert.plane}`, 'An active P0 factory patrol alert requires investigation.',
            BOUNDED_NEXT_ACTIONS[alert.plane][alert.state],
            { project: SOURCE_REPO, severity: 'critical', investigation: {
              source: 'factory_metamonitor', alertId: alert.alertId, plane: alert.plane, state: alert.state,
            } });
        }
      }
    }
  }
  return {
    generatedAt: new Date(nowMs).toISOString(), mode: 'scan_only',
    findings: findings.sort((a, b) => a.dedupeKey.localeCompare(b.dedupeKey)),
  };
}

module.exports = { scanSuperMasterProactive, loadProactiveScope, verificationProgressAt, DAY_MS };

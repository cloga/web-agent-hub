'use strict';

const crypto = require('node:crypto');
const ISSUE_PATROL_CATEGORY = 'delivery_ledger_omission';
const CATEGORIES = [
  'api_5xx', 'work_order_failure', 'ask_agents_error', 'host_upgrade_issue', 'game_fallback', 'silent_degradation',
  'cadence_failure', 'runaway_turn', 'silent_work_order_stalled', ISSUE_PATROL_CATEGORY,
];
const TTL_MS = 7 * 86400000;
const MAX_RECORDS = 500;
const UNIFIED_PREMERGE_MIN_VERSIONS = Object.freeze({
  dsh: '0.2.83',
  'copilot-cli': '0.2.84',
});
const GH_UNAVAILABLE_REASON_RE = /gh\s*(?:未安装|未登录|not\s+installed|not\s+(?:authenticated|logged\s+in))/i;
const GH_AUTH_TOOLCHAIN_RE = /^auth:([a-z\d](?:[a-z\d-]*[a-z\d])?)$/i;

function redact(value, limit = 800) {
  return String(value ?? '').slice(0, Math.max(2048, limit * 2))
    .replace(/(?:Bearer\s+)[^\s"',;]+/gi, 'Bearer [redacted]')
    .replace(/((?:token|password|secret|api[_-]?key|authorization|cookie|sig)\s*["']?\s*[:=]\s*["']?)[^\s"',;&}]+/gi, '$1[redacted]')
    .replace(/https?:\/\/[^\s"'<>]+/gi, (url) => url.split('?')[0])
    .replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, '[email]')
    .slice(0, limit);
}

function normalizeAnomaly(input, now = Date.now()) {
  if (!CATEGORIES.includes(input.category)) throw new Error('Invalid anomaly category.');
  const message = redact(input.message);
  const source = redact(input.source, 120);
  if (input.category === ISSUE_PATROL_CATEGORY && !input.signalKey) throw new Error('Issue patrol anomaly requires a signal key.');
  const fingerprint = crypto.createHash('sha256').update(JSON.stringify([
    input.category, source, input.signalKey || message.replace(/\b\d+\b/g, '#'),
  ])).digest('hex').slice(0, 24);
  const scope = String(input.memberId || '');
  const hour = Math.floor(now / 3600000);
  const anomalyId = crypto.createHash('sha256').update(`${scope}:${input.hostId || ''}:${input.sessionId || ''}:${fingerprint}:${hour}`).digest('hex');
  return {
    anomalyId, fingerprint, category: input.category,
    severity: ['warning', 'error', 'critical'].includes(input.severity) ? input.severity : 'error',
    source, memberId: scope, hostId: String(input.hostId || '').slice(0, 100),
    workOrderId: String(input.workOrderId || '').slice(0, 100),
    sessionId: String(input.sessionId || '').slice(0, 100),
    message, sample: redact(typeof input.sample === 'string' ? input.sample : JSON.stringify(input.sample ?? {}), 1600),
    occurrences: 1, firstSeenAt: new Date(now).toISOString(), lastSeenAt: new Date(now).toISOString(),
  };
}

async function recordAnomaly(store, input) {
  try { await store.recordAnomaly(input); } catch { /* Telemetry must not change the primary operation. */ }
}

function summarizeAnomalies(records, { hours = 24, category, minOccurrences = 1, now = Date.now() } = {}) {
  const groups = new Map();
  for (const record of records) {
    if (Date.parse(record.lastSeenAt) < now - hours * 3600000 || (category && record.category !== category)) continue;
    const old = groups.get(record.fingerprint);
    if (!old) groups.set(record.fingerprint, { ...record });
    else {
      old.occurrences += record.occurrences;
      if (record.firstSeenAt < old.firstSeenAt) old.firstSeenAt = record.firstSeenAt;
      if (record.lastSeenAt > old.lastSeenAt) Object.assign(old, {
        lastSeenAt: record.lastSeenAt, message: record.message, sample: record.sample,
      });
    }
  }
  const items = [...groups.values()].filter((r) => r.occurrences >= minOccurrences)
    .sort((a, b) => b.occurrences - a.occurrences || b.lastSeenAt.localeCompare(a.lastSeenAt))
    .map(({ memberId, ...r }) => ({ ...r, recurring: r.occurrences >= 2 }));
  const byCategory = {};
  const bySeverity = {};
  for (const r of items) {
    byCategory[r.category] = (byCategory[r.category] || 0) + r.occurrences;
    bySeverity[r.severity] = (bySeverity[r.severity] || 0) + r.occurrences;
  }
  return {
    total: items.reduce((n, r) => n + r.occurrences, 0), recurring: items.filter((r) => r.recurring).length,
    byCategory, bySeverity, top: items.slice(0, 20), items,
    retention: { hours: 168, maxRecords: MAX_RECORDS, bucketHours: 1 },
  };
}

async function recordWorkOrder(store, before, order) {
  if (!order) return;
  const status = order.verificationStatus === 'escalated' ? 'escalated' : order.status;
  const previous = before?.verificationStatus === 'escalated' ? 'escalated' : before?.status;
  if (status === previous || !['failed', 'blocked', 'timed_out', 'timeout', 'escalated', 'error'].includes(status)) return;
  const session = await store.getSession(order.roomId);
  await recordAnomaly(store, {
    category: 'work_order_failure', source: 'work_orders', message: `Work order ${status}`,
    memberId: session?.memberId, sessionId: order.roomId, workOrderId: order.workOrderId,
    hostId: order.targetHostId, sample: order.escalationMeta?.whyNotSelfHealable
      || order.escalationMeta?.blockerCategory || order.verificationEvidence || order.error || order.summary,
  });
}

function parseSemverTuple(raw) {
  const match = String(raw || '').trim().match(/^v?(\d+)\.(\d+)\.(\d+)/);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareSemver(a, b) {
  const pa = parseSemverTuple(a);
  const pb = parseSemverTuple(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
  }
  return 0;
}

function isHostUnifiedPremergeReady(host) {
  if (!host || typeof host !== 'object') return false;
  const cp = host.controlPlane && typeof host.controlPlane === 'object' ? host.controlPlane : null;
  const cap = host.capabilities && typeof host.capabilities === 'object' ? host.capabilities : null;
  if (cp?.unifiedPremerge !== true && cap?.unifiedPremerge !== true) return false;
  const contractVersion = Number(cp?.unifiedPremergeContractVersion ?? cap?.unifiedPremergeContractVersion ?? 0);
  return Number.isSafeInteger(contractVersion) && contractVersion >= 1;
}

async function recordUnifiedPremergeDegradation(store, {
  verificationStrategy,
  isSuperMasterWorkOrder = false,
  isReadOnly = false,
  parallelVerification = true,
  targetHosts = [],
  recommendedVersions = {},
  memberId = '',
  sessionId = '',
  workOrderId = '',
} = {}) {
  if (!store || typeof store.recordAnomaly !== 'function') return;
  if (!isSuperMasterWorkOrder || !parallelVerification || isReadOnly) return;
  if (verificationStrategy !== 'legacy_dual') return;
  if (!Array.isArray(targetHosts) || targetHosts.length === 0) return;

  for (const host of targetHosts) {
    if (!host || typeof host !== 'object' || isHostUnifiedPremergeReady(host)) continue;
    const adapterType = String(host.adapterType || '').trim();
    const version = String(host.version || '').trim();
    const recommendedVersion = String(host.recommendedVersion || recommendedVersions[adapterType] || '').trim();
    const minSupported = UNIFIED_PREMERGE_MIN_VERSIONS[adapterType] || '';
    if (!version || !recommendedVersion || !minSupported) continue;
    const cmpRecommended = compareSemver(version, recommendedVersion);
    const cmpMin = compareSemver(version, minSupported);
    if (cmpRecommended === null || cmpRecommended < 0 || cmpMin === null || cmpMin < 0) continue;
    await recordAnomaly(store, {
      category: 'silent_degradation',
      severity: 'warning',
      source: 'verification_strategy',
      memberId,
      sessionId,
      workOrderId,
      hostId: host.hostId || host.agentId || '',
      message: 'Unified premerge silently degraded to legacy_dual despite up-to-date host version',
      sample: {
        hostId: host.hostId || host.agentId || '',
        adapterType,
        version,
        recommendedVersion,
        fallbackStrategy: verificationStrategy,
        reason: 'missing_unified_premerge_capability',
      },
    });
  }
}

async function recordHostGhPushContradiction(store, host) {
  if (!store || typeof store.recordAnomaly !== 'function' || !host || typeof host !== 'object') return;
  const controlPlane = host.controlPlane && typeof host.controlPlane === 'object' ? host.controlPlane : null;
  if (!controlPlane || controlPlane.canCreatePr !== true) return;
  const ghToolchain = String(controlPlane.toolchains?.gh || '').trim();
  const authMatch = GH_AUTH_TOOLCHAIN_RE.exec(ghToolchain);
  if (!authMatch) return;
  const authenticatedOwner = authMatch[1].toLowerCase();
  const workspaces = Array.isArray(host.workspaceTree) ? host.workspaceTree : [];
  const contradicted = [];
  for (const ws of workspaces) {
    const git = ws && typeof ws.git === 'object' ? ws.git : null;
    if (!git) continue;
    const remoteHost = String(git.remoteHost || '').trim().toLowerCase();
    const transport = String(git.pushTransport || '').trim().toLowerCase();
    if (remoteHost !== 'github.com' || (transport && transport !== 'https')) continue;
    const ownerMatch = /^([^/]+)\/[^/]+$/.exec(String(git.repo || '').trim());
    if (!ownerMatch || ownerMatch[1].toLowerCase() !== authenticatedOwner) continue;
    const reason = String(git.pushHealthReason || '').trim();
    if (!reason || !GH_UNAVAILABLE_REASON_RE.test(reason)) continue;
    contradicted.push({ repo: String(git.repo || '').trim().toLowerCase(), pushHealthReason: reason });
  }
  if (contradicted.length === 0) return;
  await recordAnomaly(store, {
    category: 'silent_degradation',
    severity: 'warning',
    source: 'heartbeat_gh_probe',
    hostId: host.hostId || '',
    message: 'Host gh toolchain authenticated but same-owner HTTPS workspace reports gh unavailable',
    sample: {
      hostId: host.hostId || '',
      ghToolchain,
      authenticatedOwner,
      contradictedWorkspaces: contradicted.slice(0, 5),
    },
  });
}

async function recordRunawayTurn(store, {
  runaway,
  memberId = '',
  sessionId = '',
  workOrderId = '',
  hostId = '',
  turnId = '',
} = {}) {
  if (!store || typeof store.recordAnomaly !== 'function') return;
  if (!runaway || typeof runaway !== 'object') return;
  const breach = runaway.breach && typeof runaway.breach === 'object' ? runaway.breach : null;
  const alerts = Array.isArray(runaway.alerts) ? runaway.alerts.filter((a) => a && typeof a === 'object') : [];
  const latestAlert = (runaway.latestAlert && typeof runaway.latestAlert === 'object' && runaway.latestAlert.severity !== 'info')
    ? runaway.latestAlert
    : [...alerts].reverse().find((a) => a.severity !== 'info') || null;
  const primary = breach || latestAlert;
  if (!primary) return;
  const code = String(primary.code || (breach ? 'runaway_breach' : 'runaway_warn')).slice(0, 64);
  const severity = breach ? 'error' : 'warning';
  const rawStats = runaway.stats && typeof runaway.stats === 'object' ? runaway.stats : {};
  const statInt = (key) => (Number.isSafeInteger(rawStats[key]) ? Math.max(0, Math.min(rawStats[key], 100000)) : 0);
  const stats = {
    rootToolCalls: statInt('rootToolCalls'),
    subagentCount: statInt('subagentCount'),
    totalSubagentSteps: statInt('totalSubagentSteps'),
    maxSubagentSteps: statInt('maxSubagentSteps'),
    maxCriticSubagentSteps: statInt('maxCriticSubagentSteps'),
    criticRounds: statInt('criticRounds'),
    leaseRenewals: statInt('leaseRenewals'),
    budgetRenewals: statInt('budgetRenewals'),
    containedSubagents: statInt('containedSubagents'),
    maxZeroProgressWindows: statInt('maxZeroProgressWindows'),
    nonConvergingStreaks: statInt('nonConvergingStreaks'),
    checkpointsEmitted: statInt('checkpointsEmitted'),
  };
  if (rawStats.subagentStepsByRole && typeof rawStats.subagentStepsByRole === 'object' && !Array.isArray(rawStats.subagentStepsByRole)) {
    const byRole = {};
    for (const role of ['critic', 'explore', 'implementation', 'general']) {
      const val = rawStats.subagentStepsByRole[role];
      if (Number.isSafeInteger(val) && val > 0 && val <= 100000) byRole[role] = val;
    }
    if (Object.keys(byRole).length > 0) stats.subagentStepsByRole = byRole;
  }
  await recordAnomaly(store, {
    category: 'runaway_turn',
    severity,
    source: breach ? 'runaway_circuit_breaker' : 'runaway_warning',
    signalKey: `${breach ? 'breach' : 'warn'}:${code}`,
    memberId,
    sessionId,
    workOrderId,
    hostId,
    message: primary.label || `Runaway turn ${breach ? 'circuit breaker triggered' : 'budget warning'} (${code})`,
    sample: {
      code,
      breached: Boolean(breach),
      turnId: String(turnId || '').slice(0, 100),
      count: Number.isFinite(Number(primary.count)) ? Math.max(0, Math.floor(Number(primary.count))) : 0,
      limit: Number.isFinite(Number(primary.limit)) ? Math.max(0, Math.floor(Number(primary.limit))) : 0,
      ...(primary.subagentLabel ? { subagentLabel: redact(primary.subagentLabel, 48) } : {}),
      alertCodes: alerts.slice(-6).map((a) => String(a.code || '').slice(0, 64)).filter(Boolean),
      stats,
    },
  });
}

async function prepareRunawayTurnRecorder(store, { session, sessionId, hostId = '', body = {}, persistedMessage = null } = {}) {
  const noop = async () => {};
  noop.skip = () => {};
  const runaway = body?.turnTelemetry?.runaway;
  if (persistedMessage || !runaway) return noop;
  let skipped = false;
  const existingIds = new Set();
  if (body.messageId && typeof store?.getMessage === 'function') {
    const existing = await store.getMessage(sessionId, body.messageId).catch(() => null);
    if (existing) return noop;
  }
  if (typeof store?.listMessages === 'function') {
    const recent = await store.listMessages(sessionId, 200).catch(() => []);
    if (Array.isArray(recent)) {
      for (const item of recent) {
        if (item && item.messageId) existingIds.add(item.messageId);
      }
    }
  }
  const flush = async (savedMessage) => {
    if (skipped) return;
    if (savedMessage?.status === 'cancelled') return;
    if (savedMessage?.messageId && existingIds.has(savedMessage.messageId)) return;
    await recordRunawayTurn(store, {
      runaway,
      memberId: session?.memberId || '',
      sessionId,
      workOrderId: session?.workOrderId || '',
      hostId,
      turnId: body.turnId || '',
    });
  };
  flush.skip = () => { skipped = true; };
  return flush;
}

const HOST_UPGRADE_FAILURE_STATES = new Set(['failed', 'error', 'rolled-back', 'rolled_back']);

function readHostUpgradeTuple(update) {
  if (!update || typeof update !== 'object') return { state: '', error: '', target: '', checkedAt: '' };
  return {
    state: String(update.lastResult || update.state || update.status || '').trim().toLowerCase(),
    error: String(update.lastError || update.error || update.reason || '').trim(),
    target: String(update.latestVersion || update.targetVersion || '').trim(),
    checkedAt: String(update.lastCheckedAt || update.lastAttemptAt || update.checkedAt || '').trim(),
  };
}

async function recordHostUpgradeAnomaly(store, before, after) {
  if (!after || !after.hostId) return;
  const next = readHostUpgradeTuple(after.updateStatus);
  if (!HOST_UPGRADE_FAILURE_STATES.has(next.state)) return;
  const prev = readHostUpgradeTuple(before?.updateStatus);
  if (prev.state === next.state && prev.error === next.error && prev.target === next.target && prev.checkedAt === next.checkedAt) return;
  await recordAnomaly(store, {
    category: 'host_upgrade_issue',
    source: 'heartbeat',
    hostId: after.hostId,
    message: `Host upgrade ${next.state}`,
    sample: next.error,
  });
}

async function recordAskAgentsFailure(store, run, failure) {
  if (!store || !failure || typeof failure !== 'object') return;
  const status = String(failure.status || 'error').trim();
  const rawCode = String(
    failure.preflightFailure || failure.failureReason || failure.code || failure.reason || '',
  ).trim();
  const safeCode = rawCode ? redact(rawCode, 80) : '';
  const safeReason = failure.reason && String(failure.reason).trim() !== rawCode ? redact(failure.reason, 200) : '';
  const safeError = failure.error ? redact(failure.error, 400) : '';
  const detailTag = safeCode || (['timeout', 'timed_out'].includes(status) ? 'timeout' : 'runtime_error');
  await recordAnomaly(store, {
    category: 'ask_agents_error',
    source: 'ask_agents',
    memberId: run?.memberId,
    hostId: failure.hostId,
    sessionId: run?.superMasterSessionId,
    signalKey: `ask_agents:${status}:${detailTag}`,
    message: safeCode ? `ask_agents ${status} (${safeCode})` : `ask_agents ${status}`,
    sample: {
      status,
      ...(safeCode ? { code: safeCode } : {}),
      ...(safeReason ? { reason: safeReason } : {}),
      ...(safeError ? { error: safeError } : {}),
    },
  });
}

module.exports = {
  CATEGORIES, ISSUE_PATROL_CATEGORY, TTL_MS, MAX_RECORDS, UNIFIED_PREMERGE_MIN_VERSIONS,
  redact, normalizeAnomaly, recordAnomaly, summarizeAnomalies, recordWorkOrder, recordAskAgentsFailure,
  recordHostUpgradeAnomaly, recordUnifiedPremergeDegradation, recordHostGhPushContradiction,
  recordRunawayTurn, prepareRunawayTurnRecorder,
};

'use strict';

const { app } = require('@azure/functions');
const {
  authenticateHostRequestAsync,
  authenticateMemberRequest,
  canMemberAccessAgentNode,
  findMemberById,
} = require('../lib/auth');
const { canMemberAccessSessionRecord } = require('../lib/workOrderVisibility');
const { sanitizeId } = require('../lib/protocol');
const { getStore } = require('../lib/store');
const { sanitizeAdapterType } = require('../lib/cloudAgentSanitizers');
const { normalizeBundleSha } = require('../lib/adapterReleaseDigest');
const {
  isHostOnline,
  normalizeHostCapacity,
  normalizeLoadHistory,
  opaqueMachineGroupId,
  projectHostTelemetry,
  projectHostLoadDiagnostics,
} = require('../lib/hostCapacity');
const { recommendedAdapterRelease, getHostUpdateReason } = require('../lib/hostUpdates');
const { sanitizeUpgradeHealth } = require('../lib/upgradeHealth');
const { sanitizeTransportMetrics } = require('../lib/runtimeMetricsRing');

const DEFAULT_ANOMALY_HOURS = 24;
const MAX_ANOMALY_HOURS = 168;
const MAX_ANOMALIES_PER_HOST = 10;
const HOUR_MS = 60 * 60 * 1000;

function readQueryParam(request, key) {
  if (request?.query && typeof request.query.get === 'function') {
    return request.query.get(key);
  }
  if (request?.query && typeof request.query === 'object' && Object.hasOwn(request.query, key)) {
    return request.query[key];
  }
  if (typeof request?.url === 'string') {
    try {
      return new URL(request.url, 'http://localhost').searchParams.get(key);
    } catch {
      return null;
    }
  }
  return null;
}

function parseBoolParam(raw, fallback = true) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  const norm = String(raw).trim().toLowerCase();
  if (['0', 'false', 'no', 'off'].includes(norm)) return false;
  if (['1', 'true', 'yes', 'on'].includes(norm)) return true;
  return fallback;
}

function parseHoursParam(raw) {
  if (raw === null || raw === undefined || raw === '') return DEFAULT_ANOMALY_HOURS;
  const num = Number(raw);
  if (!Number.isFinite(num)) return DEFAULT_ANOMALY_HOURS;
  return Math.min(MAX_ANOMALY_HOURS, Math.max(1, Math.round(num)));
}

function matchAnomalyHostId(record, hostId) {
  if (!record || !hostId) return false;
  if (record.hostId === hostId) return true;
  if (record.meta && record.meta.hostId === hostId) return true;
  return false;
}

function selectHostAnomalies(anomalies, hostId, { cutoffMs }) {
  if (!Array.isArray(anomalies) || !anomalies.length) return [];
  return anomalies
    .filter((rec) => {
      if (!matchAnomalyHostId(rec, hostId)) return false;
      const ts = Date.parse(rec.lastSeenAt || rec.occurredAt || rec.createdAt || '');
      return !Number.isFinite(ts) || ts >= cutoffMs;
    })
    .sort((a, b) => String(b.lastSeenAt || b.occurredAt || b.createdAt || '')
      .localeCompare(String(a.lastSeenAt || a.occurredAt || a.createdAt || '')))
    .slice(0, MAX_ANOMALIES_PER_HOST)
    .map((rec) => ({
      id: rec.anomalyId || rec.id || rec.fingerprint || '',
      category: rec.category || 'unknown',
      severity: rec.severity || 'warn',
      summary: rec.message || rec.summary || '',
      occurredAt: rec.lastSeenAt || rec.occurredAt || rec.createdAt || null,
      count: Number.isSafeInteger(rec.occurrences) && rec.occurrences > 0
        ? rec.occurrences
        : (Number.isSafeInteger(rec.count) && rec.count > 0 ? rec.count : 1),
    }));
}

function buildHostTelemetrySnapshot(node, hb, now, { anomalies = [], includeAnomalies = true, cutoffMs = 0 } = {}) {
  const hostId = node ? node.agentId : hb.hostId;
  const adapterType = sanitizeAdapterType((node && node.adapterType) || (hb && hb.adapterType) || 'dsh', 'dsh');
  const online = isHostOnline(hb, now);
  const lastSeenAt = (hb && hb.lastSeenAt) || null;
  const lastSeenMs = lastSeenAt ? Date.parse(lastSeenAt) : NaN;
  const offlineAgeMs = !online && Number.isFinite(lastSeenMs) ? Math.max(0, Math.round(now - lastSeenMs)) : null;
  const capacity = normalizeHostCapacity(hb || {});
  const telemetry = projectHostTelemetry(hb, now);
  const diagnostics = projectHostLoadDiagnostics(hb, now);
  const loadHistory = normalizeLoadHistory([
    ...(Array.isArray(hb?.loadHistory) ? hb.loadHistory : []),
    ...(hb?.loadSummary ? [hb.loadSummary] : []),
  ]);
  const recommended = recommendedAdapterRelease(adapterType);
  const version = (hb && hb.version) || '';
  const bundleSha256 = normalizeBundleSha(hb?.bundleSha256) || null;
  const updateReason = getHostUpdateReason(adapterType, hb, recommended);
  const transportMetrics = sanitizeTransportMetrics(hb?.transportMetrics);
  const upgradeHealth = sanitizeUpgradeHealth(hb?.updateStatus?.upgradeHealth);

  return {
    hostId,
    displayName: (node && node.displayName) || (hb && hb.displayName) || hostId,
    adapterType,
    machine: (hb && hb.machine) || '',
    online,
    ...capacity,
    lastSeenAt,
    ...(offlineAgeMs !== null ? { offlineAgeMs } : {}),
    startedAt: (hb && hb.startedAt) || null,
    version,
    recommendedVersion: recommended.version,
    ...(recommended.sha ? { recommendedSha: recommended.sha.slice(0, 12) } : {}),
    ...(bundleSha256 ? { bundleSha256 } : {}),
    updateAvailable: Boolean(updateReason),
    ...(updateReason ? { updateReason } : {}),
    updateStatus: (hb && hb.updateStatus) ? hb.updateStatus : null,
    ...(upgradeHealth ? { upgradeHealth } : {}),
    ...(transportMetrics ? { transportMetrics } : {}),
    ...telemetry,
    ...diagnostics,
    loadHistory,
    ...(includeAnomalies ? { recentAnomalies: selectHostAnomalies(anomalies, hostId, { cutoffMs }) } : {}),
  };
}

async function resolveTelemetryMember(request, store) {
  const member = authenticateMemberRequest(request);
  if (member) return { ok: true, member, viaHost: false };

  const hostAuth = await authenticateHostRequestAsync(request, store);
  if (!hostAuth) {
    return { ok: false, status: 401, code: 'UNAUTHORIZED', error: 'Authentication required.' };
  }

  const sessionId = sanitizeId(readQueryParam(request, 'sessionId'));
  if (!sessionId) {
    return { ok: false, status: 400, code: 'SESSION_ID_REQUIRED', error: 'sessionId is required for host-authenticated telemetry queries.' };
  }

  const session = await store.getSession(sessionId, { readOnly: true });
  const hostOwnsSession = Boolean(
    session && (
      session.hostId === hostAuth.hostId
      || (session.isSuperMaster && session.superMasterHostId === hostAuth.hostId)
    ),
  );
  if (!hostOwnsSession) {
    return { ok: false, status: 403, code: 'SESSION_FORBIDDEN', error: 'Session does not belong to this host.' };
  }

  const sessionMember = findMemberById(session.memberId);
  if (!sessionMember) {
    return { ok: false, status: 403, code: 'MEMBER_NOT_FOUND', error: 'Session member is no longer active.' };
  }

  return { ok: true, member: sessionMember, viaHost: true, session };
}

async function handleGetHostTelemetry(request) {
  const store = getStore();
  const auth = await resolveTelemetryMember(request, store);
  if (!auth.ok) {
    return {
      status: auth.status,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: { ok: false, code: auth.code, error: auth.error },
    };
  }

  const rawHostId = readQueryParam(request, 'hostId');
  const filterHostId = rawHostId ? sanitizeId(rawHostId) : '';
  if (rawHostId && !filterHostId) {
    return {
      status: 400,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: { ok: false, code: 'INVALID_HOST_ID', error: 'Invalid hostId.' },
    };
  }

  const rawMachineGroupId = readQueryParam(request, 'machineGroupId');
  const filterMachineGroupId = rawMachineGroupId ? opaqueMachineGroupId(String(rawMachineGroupId).trim()) : null;
  if (rawMachineGroupId && !filterMachineGroupId) {
    return {
      status: 400,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: { ok: false, code: 'INVALID_MACHINE_GROUP_ID', error: 'Invalid machineGroupId.' },
    };
  }

  const includeAnomalies = parseBoolParam(readQueryParam(request, 'includeAnomalies'), true);
  const hours = parseHoursParam(readQueryParam(request, 'hours'));
  const now = Date.now();
  const cutoffMs = now - hours * HOUR_MS;

  const [heartbeats, agentNodes, rawAnomalies] = await Promise.all([
    store.listHosts(),
    typeof store.listAgentNodes === 'function' ? store.listAgentNodes() : [],
    includeAnomalies && typeof store.listAnomalies === 'function'
      ? store.listAnomalies().catch(() => [])
      : [],
  ]);

  const hbMap = new Map(heartbeats.map((h) => [h.hostId, h]));
  const nodeMap = new Map(agentNodes.map((n) => [n.agentId, n]));
  let anomalies = rawAnomalies;
  if (includeAnomalies && rawAnomalies.length > 0 && auth.member.role !== 'owner') {
    const memberSessions = typeof store.listSessionsForMember === 'function'
      ? new Map((await store.listSessionsForMember(auth.member.memberId, false)).map((s) => [s.sessionId, s]))
      : new Map();
    anomalies = rawAnomalies.filter((r) => {
      if (r.memberId && r.memberId !== auth.member.memberId) return false;
      if (r.hostId && !canMemberAccessAgentNode(auth.member, r.hostId, nodeMap.get(r.hostId) || null)) return false;
      if (r.sessionId && !canMemberAccessSessionRecord(auth.member, memberSessions.get(r.sessionId), nodeMap)) return false;
      return Boolean(r.memberId || r.hostId || r.sessionId);
    });
  }
  const allIds = Array.from(new Set([...nodeMap.keys(), ...hbMap.keys()]));

  const accessibleIds = allIds.filter((id) => canMemberAccessAgentNode(auth.member, id, nodeMap.get(id) || null));

  let selectedIds = accessibleIds;
  if (filterHostId) {
    if (!accessibleIds.includes(filterHostId)) {
      return {
        status: 404,
        headers: { 'Cache-Control': 'no-store' },
        jsonBody: { ok: false, code: 'HOST_NOT_FOUND', error: 'Host not found or not accessible.' },
      };
    }
    selectedIds = [filterHostId];
  }

  let hosts = selectedIds.map((id) => buildHostTelemetrySnapshot(
    nodeMap.get(id) || null,
    hbMap.get(id) || null,
    now,
    { anomalies, includeAnomalies, cutoffMs },
  ));

  if (filterMachineGroupId) {
    hosts = hosts.filter((h) => h.machineGroupId === filterMachineGroupId);
  }

  hosts.sort((a, b) => Number(b.online) - Number(a.online) || a.hostId.localeCompare(b.hostId));

  return {
    status: 200,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: {
      ok: true,
      queriedAt: new Date(now).toISOString(),
      hours,
      hosts,
    },
  };
}

app.http('hostsTelemetry', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'hosts/telemetry',
  handler: handleGetHostTelemetry,
});

module.exports = {
  resolveTelemetryMember,
  handleGetHostTelemetry,
  buildHostTelemetrySnapshot,
  selectHostAnomalies,
};

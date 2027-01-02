'use strict';

const { isHostOnline, projectHostTelemetry, projectHostLoadDiagnostics } = require('./hostCapacity');
const { sanitizeTransportMetrics } = require('./runtimeMetricsRing');
const { CATEGORIES } = require('./anomalyInbox');
const { voiceStats } = require('./quickSummaryStats');
const { traceCounters } = require('./deviceTraceCounters');

const HARDWARE_TELEMETRY_STALE_MS = 5 * 60 * 1000;

function observed(value, now) {
  const at = Date.parse(value);
  return Number.isFinite(at) ? { observedAt: new Date(at).toISOString(), ageMs: Math.max(0, now - at) }
    : { observedAt: null, ageMs: null };
}

function deviceHealth(d, owner, now) {
  const { hardwareHealth: hw, audioFrontend: audio, voiceprints, asrTelemetry: asr, asrCircuit: circuit } = d.diagnostics || {};
  const hardware = observed(hw?.telemetryUpdatedAt ?? hw?.updatedAt, now);
  const hasBattery = hw?.battery || hw?.batteryLevel != null || hw?.batteryCharging != null || hw?.batteryDischarging != null;
  const battery = observed(hasBattery ? (hw.batteryUpdatedAt ?? hardware.observedAt) : null, now);
  return {
    deviceId: d.deviceId, online: d.online, hardwareReachable: d.hardwareReachable, ...observed(d.lastSeenAt, now),
    hardwareObservedAt: hardware.observedAt, hardwareAgeMs: hardware.ageMs,
    hardwareStale: hardware.ageMs !== null && hardware.ageMs > HARDWARE_TELEMETRY_STALE_MS,
    batteryUpdatedAt: battery.observedAt, batteryAgeMs: battery.ageMs,
    batteryStale: battery.ageMs !== null && battery.ageMs > HARDWARE_TELEMETRY_STALE_MS,
    batteryVoltageMv: hw?.battery?.voltageMv ?? null, uptimeS: hw?.uptimeS ?? null,
    batteryLevel: hw?.batteryLevel ?? null, charging: hw?.batteryCharging ?? null, tempC: hw?.tempC ?? null,
    audio: { vad: audio?.vadAvailable ?? null, denoise: audio?.denoiseAvailable ?? null,
      sttErrors: d.telemetry?.sttErrors ?? null, ttsErrors: d.telemetry?.ttsErrors ?? null },
    asrCircuit: circuit ? { consecutiveFailures: circuit.consecutiveFailures, fallbackActive: circuit.fallbackActive,
      state: ['open', 'closed', 'half_open', 'disabled'].includes(circuit.state) ? circuit.state : 'unknown' } : null,
    asrTelemetry: asr ? { total: asr.total, failed: asr.failed, fallbacks: asr.fallbacks } : null,
    ...(owner && voiceprints ? { voiceprints: { profileCount: voiceprints.profileCount, ownerBound: !!voiceprints.ownerProfileId } } : {}),
    commandStatus: ['pending', 'in_progress', 'completed', 'expired'].includes(d._commandStatus) ? d._commandStatus : null,
  };
}

function deviceSection(name, devices, { member, now, query }) {
  if (query.deviceId && !devices.length) return { sectionStatus: 'forbidden' };
  const rows = devices.map(d => name === 'voice_e2e' ? voiceStats(d)
    : name === 'device_health' ? deviceHealth(d, member.role === 'owner', now)
      : { deviceId: d.deviceId, ...observed(d.lastSeenAt, now), ...traceCounters(d.diagnostics || {}) }).filter(Boolean);
  return { ...(name === 'voice_e2e' && !rows.length && { sectionStatus: 'unavailable' }),
    deviceCount: rows.length, devices: rows.slice(0, 3) };
}

function hostTrace(host, anomalies, now) {
  const metrics = sanitizeTransportMetrics(host.transportMetrics);
  const { lastRecovery } = projectHostLoadDiagnostics(host, now);
  const histogram = h => h && ({ buckets: h.buckets, p50Ms: h.p50Ms, p95Ms: h.p95Ms });
  return {
    hostId: host.hostId, online: isHostOnline(host, now), ...observed(host.lastSeenAt, now),
    lastRecovery: lastRecovery || null, loadSummary: projectHostTelemetry(host, now).loadSummary,
    transportMetrics: metrics && {
      wsReconnectCount: metrics.wsReconnectCount, wsOpenedCount: metrics.wsOpenedCount,
      bucketsMs: (metrics.wopened || metrics.firstDown).bucketsMs,
      wopened: histogram(metrics.wopened), firstDown: histogram(metrics.firstDown),
    },
    recentAnomalies: anomalies?.filter(a => (a.hostId || a.meta?.hostId) === host.hostId).slice(0, 3).map(a => ({
      category: CATEGORIES.includes(a.category) ? a.category : 'unknown',
      count: Number.isSafeInteger(a.occurrences) ? a.occurrences : 1,
      at: observed(a.lastSeenAt || a.occurredAt, now).observedAt,
    })) ?? null,
  };
}

async function disconnectTrace(ctx) {
  const { query, member, now, hosts, sessions, devices, store, allowedHost, nodes } = ctx;
  const [hostRows, deviceRows, events] = await Promise.allSettled([
    hosts(), devices(), Promise.all([store.listAnomalies(), sessions()]),
  ]);
  const result = {};
  if (hostRows.status === 'fulfilled') {
    const byId = new Map([...nodes.keys()].map(hostId => [hostId, { hostId }]));
    for (const h of hostRows.value) byId.set(h.hostId, h);
    const visible = [...byId.values()].filter(h => allowedHost(h.hostId) && (!query.hostId || h.hostId === query.hostId));
    if (query.hostId && !visible.length) return { sectionStatus: 'forbidden' };
    let anomalies;
    if (events.status === 'fulfilled') {
      const [rows, accessible] = events.value;
      anomalies = rows.filter(a => Date.parse(a.lastSeenAt || a.occurredAt) >= now - query.windowHours * 3600000
        && (member.role === 'owner' || ((!a.memberId || a.memberId === member.memberId)
          && (!a.sessionId || accessible.has(a.sessionId)) && (a.memberId || a.sessionId || a.hostId))))
        .sort((a, b) => Date.parse(b.lastSeenAt || b.occurredAt) - Date.parse(a.lastSeenAt || a.occurredAt));
    }
    result.hostCount = visible.length;
    result.hosts = visible.sort((a, b) => Number(isHostOnline(b, now)) - Number(isHostOnline(a, now)))
      .slice(0, 3).map(h => hostTrace(h, anomalies, now));
  }
  if (deviceRows.status === 'fulfilled') Object.assign(result, deviceSection('disconnect_trace', deviceRows.value, ctx));
  if ([hostRows, deviceRows, events].some(r => r.status === 'rejected')) result.sectionStatus = 'unavailable';
  return result;
}

module.exports = { deviceSection, disconnectTrace };

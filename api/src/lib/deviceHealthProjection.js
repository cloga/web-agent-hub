'use strict';

const ALLOWED_SIGNALS = new Set(['strong', 'medium', 'weak']);
const ALLOWED_DIAG_STATUS = new Set(['ok', 'warn', 'critical', 'unknown']);
const EXTERNAL_POWER_LOSS_CODE = 'external_power_lost_at_full_charge';
const ALLOWED_DIAG_CODES = new Set([
  'power_brownout', 'power_reboot_loop', 'firmware_crash', 'wifi_weak',
  'tcp_drop_strong_wifi', 'relay_unstable', 'battery_low', EXTERNAL_POWER_LOSS_CODE, 'healthy', 'unknown',
]);
const ALLOWED_DISCONNECT_INITIATORS = new Set([
  'local_ping_timeout', 'local_shutdown', 'local_close', 'remote_close_frame', 'remote_eof', 'tcp_error',
]);
const ALLOWED_RESET_REASONS = new Set([
  'unknown', 'poweron', 'ext', 'sw', 'panic', 'int_wdt', 'task_wdt', 'wdt',
  'deepsleep', 'brownout', 'sdio', 'usb', 'jtag', 'efuse', 'pwr_glitch', 'cpu_lockup',
]);
const ALLOWED_EVENT_KINDS = new Set(['ota_check', 'device_status', 'disconnect']);
const ALLOWED_BUCKETS = new Set(['sleep_normal', 'relay_shutdown', 'rolling_update', 'ping_timeout', 'tcp_abnormal']);

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function cleanText(raw, maxLen = 120) {
  return typeof raw === 'string' ? raw.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, maxLen) : '';
}

function sanitizeIso(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : '';
}

function sanitizeBoundedInt(raw, min, max) {
  if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') return null;
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  const r = Math.round(n);
  return r >= min && r <= max ? r : null;
}

function strictInt(raw, min, max) {
  return Number.isInteger(raw) && raw >= min && raw <= max ? raw : null;
}

function batteryLevel(raw) {
  return typeof raw === 'number' || (typeof raw === 'string' && raw.trim()) ? sanitizeBoundedInt(raw, 0, 100) : null;
}

function boolOrNull(raw) {
  return typeof raw === 'boolean' ? raw : null;
}

function sanitizeBattery(raw) {
  const nested = isPlainObject(raw.battery) ? raw.battery : {};
  const battery = {
    level: batteryLevel(nested.level) ?? batteryLevel(raw.batteryLevel),
    charging: boolOrNull(nested.charging) ?? boolOrNull(raw.batteryCharging),
    discharging: boolOrNull(nested.discharging) ?? boolOrNull(raw.batteryDischarging),
    vbusGood: boolOrNull(nested.vbusGood),
    voltageMv: strictInt(nested.voltageMv, 2500, 5000),
  };
  return Object.values(battery).some((value) => value !== null) ? battery : null;
}

function batteryProjection(battery) {
  return {
    battery,
    batteryLevel: battery?.level ?? null,
    batteryCharging: battery?.charging ?? null,
    batteryDischarging: battery?.discharging ?? null,
  };
}

function mergeBattery(existing, incoming) {
  if (!existing || !incoming) return incoming ?? existing;
  return {
    ...incoming,
    level: incoming.level ?? existing.level,
    charging: incoming.charging ?? existing.charging,
    discharging: incoming.discharging ?? existing.discharging,
  };
}

function sanitizeHardwareHealth(raw) {
  if (!isPlainObject(raw)) return null;
  const wifiRssi = sanitizeBoundedInt(raw.wifiRssi, -120, 0);
  const rawSig = cleanText(raw.wifiSignal, 16).toLowerCase();
  const wifiSignal = ALLOWED_SIGNALS.has(rawSig) ? rawSig : '';
  const wifiChannel = sanitizeBoundedInt(raw.wifiChannel, 1, 200);
  const battery = sanitizeBattery(raw);
  const recentPowerResetBurst10m = strictInt(raw.recentPowerResetBurst10m, 0, 100_000);
  const rawReset = cleanText(raw.resetReason, 32).toLowerCase();
  const resetReason = ALLOWED_RESET_REASONS.has(rawReset) ? rawReset : '';
  const resetReasonCode = sanitizeBoundedInt(raw.resetReasonCode, 0, 32);
  const uptimeS = sanitizeBoundedInt(raw.uptimeS, 0, 365 * 86400);
  const freeHeap = sanitizeBoundedInt(raw.freeHeap, 0, 64 * 1024 * 1024);
  const minFreeHeap = sanitizeBoundedInt(raw.minFreeHeap, 0, 64 * 1024 * 1024);
  const lanPingRttMs = sanitizeBoundedInt(raw.lanPingRttMs, 0, 10_000);
  const lanPingLossPct = sanitizeBoundedInt(raw.lanPingLossPct, 0, 100);
  const reconnects24h = sanitizeBoundedInt(raw.reconnects24h, 0, 100_000);
  const lastDisconnectDurationMs = sanitizeBoundedInt(raw.lastDisconnectDurationMs, 0, 365 * 86400 * 1000);
  const packVoltageV = (typeof raw.packVoltageV === 'number' && Number.isFinite(raw.packVoltageV) && raw.packVoltageV >= 0 && raw.packVoltageV <= 60)
    ? Math.round(raw.packVoltageV * 100) / 100 : null;
  const tempC = (typeof raw.tempC === 'number' && Number.isFinite(raw.tempC) && raw.tempC >= -40 && raw.tempC <= 125)
    ? Math.round(raw.tempC * 10) / 10 : null;
  const moving = boolOrNull(raw.moving);
  const rawImu = isPlainObject(raw.imu) ? raw.imu : null;
  const imu = rawImu ? {
    roll: (typeof rawImu.roll === 'number' && Number.isFinite(rawImu.roll) && rawImu.roll >= -360 && rawImu.roll <= 360) ? Math.round(rawImu.roll * 10) / 10 : null,
    pitch: (typeof rawImu.pitch === 'number' && Number.isFinite(rawImu.pitch) && rawImu.pitch >= -360 && rawImu.pitch <= 360) ? Math.round(rawImu.pitch * 10) / 10 : null,
    yaw: (typeof rawImu.yaw === 'number' && Number.isFinite(rawImu.yaw) && rawImu.yaw >= -360 && rawImu.yaw <= 360) ? Math.round(rawImu.yaw * 10) / 10 : null,
  } : null;

  const c = isPlainObject(raw.counts24h) ? raw.counts24h : {};
  const counts24h = {
    otaChecks: sanitizeBoundedInt(c.otaChecks, 0, 100_000) ?? 0,
    pingTimeouts: sanitizeBoundedInt(c.pingTimeouts, 0, 100_000) ?? 0,
    abnormalDisconnects: sanitizeBoundedInt(c.abnormalDisconnects, 0, 100_000) ?? 0,
    relayShutdowns: sanitizeBoundedInt(c.relayShutdowns, 0, 100_000) ?? 0,
    normalDisconnects: sanitizeBoundedInt(c.normalDisconnects, 0, 100_000) ?? 0,
    powerResets: sanitizeBoundedInt(c.powerResets, 0, 100_000) ?? 0,
    powerResetBurst10m: sanitizeBoundedInt(c.powerResetBurst10m, 0, 100_000) ?? 0,
  };

  let lastDisconnect = null;
  if (isPlainObject(raw.lastDisconnect)) {
    const ldAt = sanitizeIso(raw.lastDisconnect.at);
    const ldBucket = cleanText(raw.lastDisconnect.bucket, 32).toLowerCase();
    const ldInitiator = cleanText(raw.lastDisconnect.initiator, 32).toLowerCase();
    const ldErrCode = cleanText(raw.lastDisconnect.errorCode, 48).replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 48);
    if (ldAt || ALLOWED_BUCKETS.has(ldBucket)) {
      lastDisconnect = {
        at: ldAt,
        code: sanitizeBoundedInt(raw.lastDisconnect.code, 0, 4999),
        reason: cleanText(raw.lastDisconnect.reason, 80),
        bucket: ALLOWED_BUCKETS.has(ldBucket) ? ldBucket : 'tcp_abnormal',
        ...(ALLOWED_DISCONNECT_INITIATORS.has(ldInitiator) ? { initiator: ldInitiator } : {}),
        ...(ldErrCode ? { errorCode: ldErrCode } : {}),
      };
    }
  }

  let diagnosis = null;
  if (isPlainObject(raw.diagnosis)) {
    const st = cleanText(raw.diagnosis.status, 16).toLowerCase();
    const code = typeof raw.diagnosis.code === 'string' ? raw.diagnosis.code.trim().toLowerCase() : '';
    const contradictsRecentBurst = code === 'power_reboot_loop' && recentPowerResetBurst10m !== null && recentPowerResetBurst10m < 2;
    if (ALLOWED_DIAG_STATUS.has(st) && ALLOWED_DIAG_CODES.has(code) && !contradictsRecentBurst) {
      diagnosis = {
        status: st,
        code,
        label: cleanText(raw.diagnosis.label, 48),
        summary: cleanText(raw.diagnosis.summary, 200),
      };
    }
  }

  const recentEvents = Array.isArray(raw.recentEvents)
    ? raw.recentEvents.slice(0, 10).map((ev) => {
      if (!isPlainObject(ev)) return null;
      const kind = cleanText(ev.kind, 24).toLowerCase();
      if (!ALLOWED_EVENT_KINDS.has(kind)) return null;
      const rssi = sanitizeBoundedInt(ev.rssi, -120, 0);
      const battery = sanitizeBoundedInt(ev.batteryLevel, 0, 100);
      const rr = cleanText(ev.resetReason, 32).toLowerCase();
      const evUptimeS = sanitizeBoundedInt(ev.uptimeS, 0, 365 * 86400);
      const bucket = cleanText(ev.bucket, 32).toLowerCase();
      const code = sanitizeBoundedInt(ev.code, 0, 4999);
      const evInitiator = cleanText(ev.initiator, 32).toLowerCase();
      const evErrCode = cleanText(ev.errorCode, 48).replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 48);
      return {
        at: sanitizeIso(ev.at),
        kind,
        ...(rssi !== null ? { rssi } : {}),
        ...(battery !== null ? { batteryLevel: battery } : {}),
        ...(ALLOWED_RESET_REASONS.has(rr) ? { resetReason: rr } : {}),
        ...(evUptimeS !== null ? { uptimeS: evUptimeS } : {}),
        ...(ALLOWED_BUCKETS.has(bucket) ? { bucket } : {}),
        ...(code !== null ? { code } : {}),
        ...(ALLOWED_DISCONNECT_INITIATORS.has(evInitiator) ? { initiator: evInitiator } : {}),
        ...(evErrCode ? { errorCode: evErrCode } : {}),
      };
    }).filter(Boolean)
    : [];

  const updatedAt = sanitizeIso(raw.updatedAt);
  // Older gateways only timestamped the whole snapshot. A disconnect is not a sample.
  const legacySample = updatedAt !== lastDisconnect?.at
    && (battery || wifiRssi !== null || wifiSignal || resetReason || uptimeS !== null || tempC !== null || packVoltageV !== null);
  const telemetryUpdatedAt = raw.telemetryUpdatedAt == null && legacySample ? updatedAt : sanitizeIso(raw.telemetryUpdatedAt);
  const batteryUpdatedAt = battery ? sanitizeIso(raw.batteryUpdatedAt ?? telemetryUpdatedAt) : '';
  const relayStartedAt = sanitizeIso(raw.relayStartedAt);
  const hasAny = Boolean(
    updatedAt || telemetryUpdatedAt || relayStartedAt || wifiRssi !== null || wifiSignal || battery || recentPowerResetBurst10m !== null
    || resetReason || lanPingRttMs !== null || diagnosis || lastDisconnect
    || reconnects24h !== null || lastDisconnectDurationMs !== null
    || packVoltageV !== null || tempC !== null || moving !== null || imu !== null
    || counts24h.otaChecks > 0 || counts24h.pingTimeouts > 0 || counts24h.abnormalDisconnects > 0
    || counts24h.relayShutdowns > 0 || counts24h.normalDisconnects > 0
    || counts24h.powerResets > 0 || counts24h.powerResetBurst10m > 0,
  );
  if (!hasAny) return null;

  return {
    updatedAt,
    telemetryUpdatedAt,
    batteryUpdatedAt,
    deviceId: cleanText(raw.deviceId, 48),
    firmwareVersion: cleanText(raw.firmwareVersion, 40),
    wifiRssi,
    wifiSignal,
    wifiChannel,
    wifiSsid: cleanText(raw.wifiSsid, 48),
    deviceIp: cleanText(raw.deviceIp, 48),
    ...batteryProjection(battery),
    resetReason,
    resetReasonCode,
    uptimeS,
    freeHeap,
    minFreeHeap,
    lanPingRttMs,
    lanPingLossPct,
    relayStartedAt,
    counts24h,
    recentPowerResetBurst10m,
    reconnects24h,
    lastDisconnectDurationMs,
    lastDisconnect,
    diagnosis,
    ...(packVoltageV !== null ? { packVoltageV } : {}),
    ...(tempC !== null ? { tempC } : {}),
    ...(moving !== null ? { moving } : {}),
    ...(imu !== null ? { imu } : {}),
    recentEvents,
  };
}

function hasHardwareHealthObservation(hw) {
  if (!hw) return false;
  return Boolean(
    hw.telemetryUpdatedAt || hw.wifiRssi !== null || hw.wifiSignal || hw.battery || hw.resetReason
    || hw.recentPowerResetBurst10m > 0
    || (hw.updatedAt && (hw.recentPowerResetBurst10m === 0 || hw.deviceId || hw.firmwareVersion))
    || (hw.diagnosis && hw.diagnosis.code !== 'unknown')
    || hw.lanPingRttMs !== null || hw.lastDisconnect
    || (hw.reconnects24h !== null && hw.reconnects24h > 0) || hw.lastDisconnectDurationMs !== null
    || (hw.counts24h && Object.values(hw.counts24h).some((count) => count > 0)),
  );
}

function hasNewerSample(existing, incoming) {
  return incoming.telemetryUpdatedAt > existing.telemetryUpdatedAt
    || incoming.batteryUpdatedAt > existing.batteryUpdatedAt;
}

function mergeSamples(existing, incoming, sameScope) {
  const keepTelemetry = sameScope && existing.telemetryUpdatedAt > incoming.telemetryUpdatedAt;
  const keepBattery = sameScope && existing.battery
    && (!incoming.battery || existing.batteryUpdatedAt > incoming.batteryUpdatedAt);
  const sample = keepTelemetry ? existing : incoming;
  const battery = keepBattery ? existing.battery : mergeBattery(sameScope ? existing.battery : null, incoming.battery);
  const resolvedLoop = existing.diagnosis?.code === 'power_reboot_loop'
    && incoming.recentPowerResetBurst10m !== null && incoming.recentPowerResetBurst10m < 2;
  const resolvedPowerLoss = existing.diagnosis?.code === EXTERNAL_POWER_LOSS_CODE && !keepBattery && incoming.battery
    && (incoming.battery.vbusGood === true || (incoming.battery.vbusGood === null && incoming.battery.charging === true)
      || (incoming.battery.level !== null && incoming.battery.level < 95));
  const priorDiagnosis = sameScope && !resolvedLoop && !resolvedPowerLoss ? existing.diagnosis : null;
  const batteryOnly = sample.diagnosis?.code === 'battery_low' || sample.diagnosis?.code === EXTERNAL_POWER_LOSS_CODE
    || (sample.diagnosis?.code === 'power_brownout' && !['brownout', 'pwr_glitch'].includes(sample.resetReason));
  const diagnosis = keepBattery && batteryOnly ? existing.diagnosis : sample.diagnosis;
  return {
    telemetryUpdatedAt: sample.telemetryUpdatedAt,
    batteryUpdatedAt: keepBattery ? existing.batteryUpdatedAt : incoming.batteryUpdatedAt,
    ...batteryProjection(battery),
    wifiRssi: sample.wifiRssi ?? existing.wifiRssi,
    wifiSignal: sample.wifiSignal || existing.wifiSignal,
    wifiChannel: sample.wifiChannel ?? existing.wifiChannel,
    wifiSsid: sample.wifiSsid || existing.wifiSsid,
    deviceIp: sample.deviceIp || existing.deviceIp,
    resetReason: sample.resetReason || (sameScope ? existing.resetReason : ''),
    resetReasonCode: sample.resetReasonCode ?? (sameScope ? existing.resetReasonCode : null),
    uptimeS: sample.uptimeS ?? (sameScope ? existing.uptimeS : null),
    freeHeap: sample.freeHeap ?? existing.freeHeap,
    minFreeHeap: sample.minFreeHeap ?? existing.minFreeHeap,
    diagnosis: diagnosis && (diagnosis.code !== 'unknown' || sample.telemetryUpdatedAt) ? diagnosis : (priorDiagnosis || diagnosis),
  };
}

function mergeHardwareHealth(existingRaw, incomingRaw) {
  const existing = sanitizeHardwareHealth(existingRaw);
  const incoming = sanitizeHardwareHealth(incomingRaw);
  if (!incoming) return existing;
  if (!existing) return incoming;
  if (!hasHardwareHealthObservation(incoming) && hasHardwareHealthObservation(existing)) {
    return {
      ...existing,
      relayStartedAt: incoming.relayStartedAt || existing.relayStartedAt,
    };
  }
  const existingUpdatedMs = Date.parse(existing.updatedAt || '');
  const incomingUpdatedMs = Date.parse(incoming.updatedAt || '');
  const deviceChanged = incoming.deviceId && existing.deviceId && incoming.deviceId !== existing.deviceId;
  const firmwareChanged = incoming.firmwareVersion && existing.firmwareVersion && incoming.firmwareVersion !== existing.firmwareVersion;
  const sameScope = !deviceChanged && !firmwareChanged;
  if (
    Number.isFinite(existingUpdatedMs) && Number.isFinite(incomingUpdatedMs)
    && incomingUpdatedMs < existingUpdatedMs && hasHardwareHealthObservation(existing)
  ) {
    return {
      ...existing,
      ...(sameScope && hasNewerSample(existing, incoming) ? mergeSamples(existing, incoming, true) : {}),
      relayStartedAt: incoming.relayStartedAt || existing.relayStartedAt,
    };
  }
  const incomingRawCounts = isPlainObject(incomingRaw?.counts24h) ? incomingRaw.counts24h : null;
  const nextCounts24h = incomingRawCounts
    ? {
      otaChecks: sanitizeBoundedInt(incomingRawCounts.otaChecks, 0, 100_000) ?? existing.counts24h.otaChecks,
      pingTimeouts: sanitizeBoundedInt(incomingRawCounts.pingTimeouts, 0, 100_000) ?? existing.counts24h.pingTimeouts,
      abnormalDisconnects: sanitizeBoundedInt(incomingRawCounts.abnormalDisconnects, 0, 100_000) ?? existing.counts24h.abnormalDisconnects,
      relayShutdowns: sanitizeBoundedInt(incomingRawCounts.relayShutdowns, 0, 100_000) ?? existing.counts24h.relayShutdowns,
      normalDisconnects: sanitizeBoundedInt(incomingRawCounts.normalDisconnects, 0, 100_000) ?? existing.counts24h.normalDisconnects,
      powerResets: sanitizeBoundedInt(incomingRawCounts.powerResets, 0, 100_000) ?? existing.counts24h.powerResets,
      powerResetBurst10m: sanitizeBoundedInt(incomingRawCounts.powerResetBurst10m, 0, 100_000) ?? existing.counts24h.powerResetBurst10m,
    }
    : existing.counts24h;
  const incomingHasLanPingLoss = isPlainObject(incomingRaw) && Object.prototype.hasOwnProperty.call(incomingRaw, 'lanPingLossPct');
  const hasExplicitReconnects = incoming.reconnects24h !== null;
  const nextReconnects24h = hasExplicitReconnects ? incoming.reconnects24h : existing.reconnects24h;
  const nextLastDisconnectDurationMs = incoming.lastDisconnectDurationMs !== null
    ? incoming.lastDisconnectDurationMs
    : (hasExplicitReconnects && incoming.reconnects24h === 0 ? null : existing.lastDisconnectDurationMs);
  return {
    ...existing,
    ...incoming,
    updatedAt: incoming.updatedAt || existing.updatedAt,
    deviceId: incoming.deviceId || existing.deviceId,
    firmwareVersion: incoming.firmwareVersion || (deviceChanged ? '' : existing.firmwareVersion),
    ...mergeSamples(existing, incoming, sameScope),
    lanPingRttMs: incoming.lanPingRttMs !== null ? incoming.lanPingRttMs : existing.lanPingRttMs,
    lanPingLossPct: incomingHasLanPingLoss ? incoming.lanPingLossPct : existing.lanPingLossPct,
    relayStartedAt: incoming.relayStartedAt || existing.relayStartedAt,
    counts24h: nextCounts24h,
    recentPowerResetBurst10m: incoming.recentPowerResetBurst10m ?? (sameScope ? existing.recentPowerResetBurst10m : null),
    reconnects24h: nextReconnects24h,
    lastDisconnectDurationMs: nextLastDisconnectDurationMs,
    lastDisconnect: incoming.lastDisconnect || existing.lastDisconnect,
    recentEvents: incoming.recentEvents.length > 0 ? incoming.recentEvents : existing.recentEvents,
  };
}

function resolveLogicalHardwareHealth(baseDiag, allSources) {
  let best = sanitizeHardwareHealth(baseDiag?.hardwareHealth);
  for (const src of (Array.isArray(allSources) ? allSources : [])) {
    const candidate = sanitizeHardwareHealth(src?.diagnostics?.hardwareHealth);
    if (!candidate) continue;
    if (!best || (!hasHardwareHealthObservation(best) && hasHardwareHealthObservation(candidate))) {
      best = candidate;
    } else if (hasHardwareHealthObservation(candidate) && (candidate.updatedAt > best.updatedAt || hasNewerSample(best, candidate))) {
      best = mergeHardwareHealth(best, candidate);
    }
  }
  return best;
}

module.exports = {
  EXTERNAL_POWER_LOSS_CODE,
  sanitizeHardwareHealth,
  hasHardwareHealthObservation,
  mergeHardwareHealth,
  resolveLogicalHardwareHealth,
};

'use strict';

const { EXTERNAL_POWER_LOSS_CODE } = require('./deviceHealthProjection');

const WINDOW_24H_MS = 24 * 60 * 60 * 1000;
const DEVICE_ONLINE_WINDOW_MS = 45_000;
const MAX_RELAY_EVENTS = 64;
const MAX_ROBOT_SEGMENTS = 64;
const MAX_RECENT_OUTAGES = 8;

const ALLOWED_BOOT_REASONS = new Set(['cold_start', 'hot_update', 'crash_restart', 'rollback_restart', 'process_restarted']);
const ALLOWED_RELAY_REASONS = new Set(['network_or_sleep', 'program_crash', 'hot_update', 'process_restarted']);
const ALLOWED_ROBOT_STATES = new Set(['connected', 'standby_reachable', 'offline', 'unknown']);
const CRASH_RESET_REASONS = new Set(['panic', 'int_wdt', 'task_wdt', 'wdt', 'cpu_lockup']);
const BROWNOUT_RESET_REASONS = new Set(['brownout', 'pwr_glitch']);

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function cleanText(raw, maxLen = 80) {
  return typeof raw === 'string' ? raw.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, maxLen) : '';
}

function sanitizeIso(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : '';
}

function round1(val) {
  return Math.round(val * 10) / 10;
}

function sanitizeRelayLifecycle(raw) {
  if (!isPlainObject(raw)) return null;
  const bootReason = cleanText(raw.bootReason, 32).toLowerCase();
  const safeReason = ALLOWED_BOOT_REASONS.has(bootReason) ? bootReason : '';
  let lastExit = null;
  if (isPlainObject(raw.lastExit)) {
    const le = raw.lastExit;
    const rawCode = le.code;
    const code = (rawCode !== null && rawCode !== undefined && rawCode !== '' && Number.isInteger(Number(rawCode)))
      ? Number(rawCode)
      : null;
    const rawUp = Number(le.uptimeMs);
    const uptimeMs = Number.isFinite(rawUp) && rawUp >= 0 ? Math.round(rawUp) : null;
    lastExit = {
      at: sanitizeIso(le.at),
      ...(code !== null ? { code } : {}),
      signal: cleanText(le.signal, 24),
      ...(uptimeMs !== null ? { uptimeMs } : {}),
    };
  }
  const activatedAt = sanitizeIso(raw.activatedAt);
  if (!safeReason && !lastExit && !activatedAt) return null;
  return {
    ...(safeReason ? { bootReason: safeReason } : {}),
    ...(lastExit ? { lastExit } : {}),
    ...(activatedAt ? { activatedAt } : {}),
  };
}

function reasonToCategory(reason) {
  if (reason === 'network_or_sleep') return 'network';
  if (reason === 'hot_update') return 'planned';
  return 'program';
}

function classifyRelayTransition({
  isOfflineGap,
  processRestarted,
  prevStartedAt,
  prevBundleSha,
  nextBundleSha,
  relayLifecycle,
  updateStatus,
}) {
  const bootReason = relayLifecycle?.bootReason || '';
  const le = relayLifecycle?.lastExit || null;
  const hasCrashExit = Boolean(le && ((typeof le.code === 'number' && le.code !== 0) || le.signal));
  const isRollback = bootReason === 'rollback_restart'
    || cleanText(updateStatus?.state, 32).toLowerCase() === 'rolled_back';
  const shaChanged = Boolean(prevBundleSha && nextBundleSha && prevBundleSha !== nextBundleSha);

  if (processRestarted) {
    if (bootReason === 'crash_restart' || isRollback || hasCrashExit) return 'program_crash';
    if (bootReason === 'hot_update' || shaChanged) return 'hot_update';
    return 'process_restarted';
  }
  if (!prevStartedAt && isOfflineGap) {
    if (bootReason === 'crash_restart' || isRollback || hasCrashExit) return 'program_crash';
    if (bootReason === 'hot_update' || shaChanged) return 'hot_update';
  }
  return 'network_or_sleep';
}

function resolveRobotState({ connectedCount = 0, hardwareReachable = null }) {
  if (Number(connectedCount) > 0) return 'connected';
  if (hardwareReachable === true) return 'standby_reachable';
  if (hardwareReachable === false) return 'offline';
  return 'unknown';
}

function sanitizeStoredState(raw, now) {
  const cutoff = now - WINDOW_24H_MS;
  if (!isPlainObject(raw)) {
    return {
      firstObservedAtMs: now,
      lastSeenMs: null,
      startedAt: '',
      activeAt: '',
      bundleSha: '',
      relayEvents: [],
      robotSegments: [],
      lastRecovery: null,
    };
  }
  const firstObservedAtMs = Number.isFinite(Number(raw.firstObservedAtMs)) && Number(raw.firstObservedAtMs) > 0
    ? Math.min(now, Math.round(Number(raw.firstObservedAtMs)))
    : now;
  const lastSeenMs = Number.isFinite(Number(raw.lastSeenMs)) && Number(raw.lastSeenMs) > 0
    ? Math.round(Number(raw.lastSeenMs))
    : null;
  const relayEvents = Array.isArray(raw.relayEvents)
    ? raw.relayEvents
      .filter((e) => isPlainObject(e) && Number.isFinite(Number(e.startMs)) && Number.isFinite(Number(e.endMs)) && Number(e.endMs) >= cutoff)
      .slice(-MAX_RELAY_EVENTS)
      .map((e) => ({
        startMs: Math.round(Number(e.startMs)),
        endMs: Math.round(Number(e.endMs)),
        kind: e.kind === 'restart' ? 'restart' : 'offline',
        reason: ALLOWED_RELAY_REASONS.has(e.reason) ? e.reason : 'network_or_sleep',
        category: reasonToCategory(ALLOWED_RELAY_REASONS.has(e.reason) ? e.reason : 'network_or_sleep'),
        processRestarted: Boolean(e.processRestarted),
      }))
    : [];
  const robotSegments = Array.isArray(raw.robotSegments)
    ? raw.robotSegments
      .filter((s) => isPlainObject(s) && ALLOWED_ROBOT_STATES.has(s.state) && Number.isFinite(Number(s.startMs)) && Number.isFinite(Number(s.endMs)) && Number(s.endMs) >= cutoff)
      .slice(-MAX_ROBOT_SEGMENTS)
      .map((s) => ({
        state: s.state,
        startMs: Math.round(Number(s.startMs)),
        endMs: Math.round(Number(s.endMs)),
      }))
    : [];
  let lastRecovery = null;
  if (isPlainObject(raw.lastRecovery)) {
    const recIso = sanitizeIso(raw.lastRecovery.recoveredAt);
    const recMs = recIso ? Date.parse(recIso) : NaN;
    if (Number.isFinite(recMs) && now - recMs <= WINDOW_24H_MS) {
      const reason = ALLOWED_RELAY_REASONS.has(raw.lastRecovery.reason) ? raw.lastRecovery.reason : 'network_or_sleep';
      const dur = Number(raw.lastRecovery.offlineDurationMs);
      lastRecovery = {
        recoveredAt: recIso,
        offlineDurationMs: Number.isFinite(dur) && dur >= 0 ? Math.round(dur) : 0,
        processRestarted: Boolean(raw.lastRecovery.processRestarted),
        reason,
        category: reasonToCategory(reason),
      };
    }
  }
  const storedStartedAt = sanitizeIso(raw.startedAt);
  return {
    firstObservedAtMs,
    lastSeenMs,
    startedAt: storedStartedAt,
    activeAt: sanitizeIso(raw.activeAt) || storedStartedAt,
    bundleSha: cleanText(raw.bundleSha, 64),
    relayEvents,
    robotSegments,
    lastRecovery,
  };
}

function updateDeviceAvailability(existingRaw, {
  now = Date.now(),
  prevSeenMs = null,
  prevStartedAt = '',
  prevBundleSha = '',
  startedAt = '',
  bundleSha = '',
  relayLifecycle = null,
  updateStatus = null,
  connectedCount = 0,
  hardwareReachable = null,
} = {}) {
  const safeNow = Number.isFinite(Number(now)) ? Math.round(Number(now)) : Date.now();
  const st = sanitizeStoredState(existingRaw, safeNow);
  const cleanLifecycle = sanitizeRelayLifecycle(relayLifecycle);
  const nextStartedAt = sanitizeIso(startedAt) || st.startedAt;
  const effectivePrevStarted = sanitizeIso(prevStartedAt) || st.startedAt;
  const nextSha = cleanText(bundleSha, 64) || st.bundleSha;
  const effectivePrevSha = cleanText(prevBundleSha, 64) || st.bundleSha;
  const effectivePrevSeen = Number.isFinite(Number(prevSeenMs)) && Number(prevSeenMs) > 0
    ? Math.round(Number(prevSeenMs))
    : st.lastSeenMs;

  const hasPrior = Number.isFinite(effectivePrevSeen) && safeNow > effectivePrevSeen;
  const gapMs = hasPrior ? safeNow - effectivePrevSeen : 0;
  const isOfflineGap = hasPrior && gapMs > DEVICE_ONLINE_WINDOW_MS;
  const effectivePrevActive = st.activeAt || effectivePrevStarted;
  const prevActiveMs = effectivePrevActive ? Date.parse(effectivePrevActive) : NaN;
  const incomingStartedIso = sanitizeIso(startedAt);
  const incomingStartedMs = incomingStartedIso ? Date.parse(incomingStartedIso) : NaN;
  const rawActivatedIso = cleanLifecycle?.activatedAt || '';
  const rawActivatedMs = rawActivatedIso ? Date.parse(rawActivatedIso) : NaN;
  const validActivatedIso = (
    Number.isFinite(rawActivatedMs)
    && rawActivatedMs <= safeNow + 60_000
    && (!Number.isFinite(incomingStartedMs) || rawActivatedMs >= incomingStartedMs)
  ) ? rawActivatedIso : '';
  const validActivatedMs = validActivatedIso ? Date.parse(validActivatedIso) : NaN;
  const incomingActiveIso = (Number.isFinite(validActivatedMs) && (!Number.isFinite(incomingStartedMs) || validActivatedMs >= incomingStartedMs))
    ? validActivatedIso
    : incomingStartedIso;
  const incomingActiveMs = incomingActiveIso ? Date.parse(incomingActiveIso) : NaN;
  const nextActiveAt = incomingActiveIso || st.activeAt || nextStartedAt;
  const isStaleRetiringBeat = Boolean(
    !isOfflineGap
    && Number.isFinite(prevActiveMs)
    && Number.isFinite(incomingActiveMs)
    && incomingActiveMs < prevActiveMs,
  );
  const processRestarted = Boolean(!isStaleRetiringBeat && effectivePrevActive && nextActiveAt && effectivePrevActive !== nextActiveAt);

  if (isOfflineGap || processRestarted) {
    const reason = classifyRelayTransition({
      isOfflineGap,
      processRestarted,
      prevStartedAt: effectivePrevStarted,
      prevBundleSha: effectivePrevSha,
      nextBundleSha: nextSha,
      relayLifecycle: cleanLifecycle,
      updateStatus,
    });
    const category = reasonToCategory(reason);
    const ev = {
      startMs: isOfflineGap ? effectivePrevSeen : safeNow,
      endMs: safeNow,
      kind: isOfflineGap ? 'offline' : 'restart',
      reason,
      category,
      processRestarted: Boolean(processRestarted || reason === 'program_crash' || reason === 'hot_update'),
    };
    st.relayEvents.push(ev);
    if (st.relayEvents.length > MAX_RELAY_EVENTS) st.relayEvents.splice(0, st.relayEvents.length - MAX_RELAY_EVENTS);
    if (isOfflineGap || reason === 'program_crash') {
      st.lastRecovery = {
        recoveredAt: new Date(safeNow).toISOString(),
        offlineDurationMs: isOfflineGap ? Math.round(gapMs) : 0,
        processRestarted: ev.processRestarted,
        reason,
        category,
      };
    }
  }

  // Robot state segment tracking (exclude relay-offline blind gaps and stale retiring beats)
  if (!isStaleRetiringBeat) {
    const robotState = resolveRobotState({ connectedCount, hardwareReachable });
    const segs = st.robotSegments;
    const lastSeg = segs.length > 0 ? segs[segs.length - 1] : null;
    if (!lastSeg) {
      segs.push({ state: robotState, startMs: safeNow, endMs: safeNow });
    } else if (isOfflineGap) {
      // Close prior segment at effectivePrevSeen; leave [effectivePrevSeen, safeNow] unobserved
      if (effectivePrevSeen > lastSeg.endMs) lastSeg.endMs = effectivePrevSeen;
      segs.push({ state: robotState, startMs: safeNow, endMs: safeNow });
    } else if (lastSeg.state === robotState) {
      lastSeg.endMs = Math.max(lastSeg.endMs, safeNow);
    } else {
      lastSeg.endMs = Math.max(lastSeg.endMs, safeNow);
      segs.push({ state: robotState, startMs: safeNow, endMs: safeNow });
    }
    if (segs.length > MAX_ROBOT_SEGMENTS) segs.splice(0, segs.length - MAX_ROBOT_SEGMENTS);
  }

  st.lastSeenMs = Math.max(st.lastSeenMs || 0, safeNow);
  if (!isStaleRetiringBeat) {
    if (nextStartedAt) st.startedAt = nextStartedAt;
    if (nextActiveAt) st.activeAt = nextActiveAt;
    if (nextSha) st.bundleSha = nextSha;
  }
  return st;
}

function resolvePrimaryAttribution({ relay = null, robot = null, hardwareHealth = null, online = true } = {}) {
  const rCounts = relay?.counts24h || {};
  const hwCode = hardwareHealth?.diagnosis?.code;
  const rr = cleanText(hardwareHealth?.resetReason, 32).toLowerCase();
  const hwCounts = hardwareHealth?.counts24h || {};

  if ((Number(rCounts.programCrash) || 0) > 0 || relay?.lastRecovery?.reason === 'program_crash') {
    const n = Math.max(1, Number(rCounts.programCrash) || 0);
    return { category: 'program', code: 'relay_crash', label: '程序问题', summary: `24h 中继发生 ${n} 次异常崩溃重启` };
  }
  if (hwCode === 'firmware_crash' || CRASH_RESET_REASONS.has(rr)) {
    return { category: 'program', code: 'firmware_crash', label: '程序问题', summary: hardwareHealth?.diagnosis?.summary || `ESP32 报告 ${rr || 'crash'} 固件异常复位` };
  }
  if (hwCode === 'power_brownout' || BROWNOUT_RESET_REASONS.has(rr)) {
    return { category: 'power', code: 'power_brownout', label: '供电问题', summary: hardwareHealth?.diagnosis?.summary || `ESP32 报告 ${rr || 'brownout'} 欠压重启` };
  }
  const burst = hardwareHealth?.recentPowerResetBurst10m ?? null;
  if (burst >= 3 || (hwCode === 'power_reboot_loop' && (burst === null || burst >= 2))) {
    const summary = hwCode === 'power_reboot_loop' ? hardwareHealth.diagnosis.summary : '';
    return { category: 'power', code: 'power_reboot_loop', label: '供电问题', summary: summary || '检测到设备短时间多次上电/掉电复位，建议检查供电线/底座接触' };
  }
  if (hwCode === EXTERNAL_POWER_LOSS_CODE) {
    return { category: 'power', code: hwCode, label: '高电量下外接供电中断', summary: hardwareHealth.diagnosis.summary || '电池接近满电，未检测到外接 5V 供电' };
  }
  if (hwCode === 'battery_low') {
    return { category: 'power', code: 'battery_low', label: '供电问题', summary: hardwareHealth?.diagnosis?.summary || '机器人电池电量偏低' };
  }
  if (online === false) {
    return { category: 'relay', code: 'relay_offline', label: '中继离线', summary: '中继当前心跳中断，重连后将自动区分网络断线或程序重启' };
  }
  const isStrongWifi = typeof hardwareHealth?.wifiRssi === 'number'
    && Number.isFinite(hardwareHealth.wifiRssi)
    && hardwareHealth.wifiRssi >= -65;
  const hasHighPingLoss = typeof hardwareHealth?.lanPingLossPct === 'number'
    && Number.isFinite(hardwareHealth.lanPingLossPct)
    && hardwareHealth.lanPingLossPct >= 25;
  const hasFrequentDrops = (Number(hwCounts.pingTimeouts) || 0) >= 2
    || (Number(hwCounts.abnormalDisconnects) || 0) >= 3;
  const hasStrongWifiTcpDrop = hwCode === 'tcp_drop_strong_wifi'
    || (hasFrequentDrops && isStrongWifi && !hasHighPingLoss && hwCode !== 'wifi_weak');
  const hasWifiWeak = hwCode === 'wifi_weak' || (hasFrequentDrops && !hasStrongWifiTcpDrop);
  const hasRelayNet = (Number(rCounts.networkOrSleep) || 0) > 0 || relay?.lastRecovery?.reason === 'network_or_sleep';
  if (hasWifiWeak || hasStrongWifiTcpDrop || hasRelayNet || (Number(robot?.offlineCount24h) || 0) >= 2) {
    const parts = [];
    if (hasWifiWeak) parts.push(hardwareHealth?.diagnosis?.summary || '小机器人 Wi-Fi 链路波动');
    else if (hasStrongWifiTcpDrop) parts.push(hardwareHealth?.diagnosis?.summary || 'Wi-Fi 信号正常但 TCP 频繁异常中断');
    if (hasRelayNet) parts.push(`中继网络/休眠离线 ${Math.max(1, Number(rCounts.networkOrSleep) || 0)} 次（进程未崩溃）`);
    if (parts.length === 0) parts.push(`机器人 24h 离线 ${robot.offlineCount24h} 次，中继进程 0 崩溃`);
    const netCode = hasWifiWeak ? 'wifi_weak' : (hasStrongWifiTcpDrop ? 'tcp_drop_strong_wifi' : 'relay_network');
    return { category: 'network', code: netCode, label: '网络问题', summary: parts.join(' · ') };
  }
  if ((Number(rCounts.processRestarted) || 0) > 0 || hwCode === 'relay_unstable' || (typeof relay?.onlinePct24h === 'number' && relay.onlinePct24h < 98)) {
    return { category: 'relay', code: 'relay_restarted', label: '中继波动', summary: `24h 中继在线率 ${relay?.onlinePct24h ?? '—'}%，重启 ${Number(rCounts.processRestarted) || 0} 次` };
  }
  if (relay?.onlinePct24h !== null && relay?.onlinePct24h !== undefined) {
    return { category: 'healthy', code: 'healthy', label: '运行稳定', summary: `中继 24h 在线 ${relay.onlinePct24h}%，程序 0 崩溃` };
  }
  return { category: 'unknown', code: 'unknown', label: '待观测', summary: '等待中继与机器人持续心跳采样' };
}

function projectDeviceAvailability(rawState, { now = Date.now(), online = true, hardwareHealth = null } = {}) {
  if (!isPlainObject(rawState)) return null;
  const safeNow = Number.isFinite(Number(now)) ? Math.round(Number(now)) : Date.now();
  const st = sanitizeStoredState(rawState, safeNow);
  const windowStartMs = Math.max(st.firstObservedAtMs, safeNow - WINDOW_24H_MS);
  const observedWindowMs = Math.max(0, safeNow - windowStartMs);

  const counts24h = { networkOrSleep: 0, programCrash: 0, hotUpdate: 0, processRestarted: 0 };
  let offlineMs24h = 0;
  let offlineCount24h = 0;
  let longestOutageMs24h = 0;
  const recentOutages = [];

  for (const ev of st.relayEvents) {
    if (ev.endMs < windowStartMs) continue;
    if (ev.reason === 'network_or_sleep') counts24h.networkOrSleep += 1;
    else if (ev.reason === 'program_crash') counts24h.programCrash += 1;
    else if (ev.reason === 'hot_update') counts24h.hotUpdate += 1;
    else counts24h.processRestarted += 1;

    if (ev.kind === 'offline') {
      const clippedStart = Math.max(windowStartMs, ev.startMs);
      const clippedEnd = Math.min(safeNow, ev.endMs);
      const dur = Math.max(0, clippedEnd - clippedStart);
      if (dur > 0) {
        offlineMs24h += dur;
        offlineCount24h += 1;
        if (dur > longestOutageMs24h) longestOutageMs24h = dur;
      }
      recentOutages.push({
        startedAt: new Date(clippedStart).toISOString(),
        endedAt: new Date(clippedEnd).toISOString(),
        durationMs: dur,
        reason: ev.reason,
        category: ev.category,
      });
    } else {
      recentOutages.push({
        startedAt: new Date(ev.startMs).toISOString(),
        endedAt: new Date(ev.endMs).toISOString(),
        durationMs: 0,
        reason: ev.reason,
        category: ev.category,
      });
    }
  }

  if (!online && Number.isFinite(st.lastSeenMs) && safeNow > st.lastSeenMs) {
    const ongoingStart = Math.max(windowStartMs, st.lastSeenMs);
    const ongoingDur = Math.max(0, safeNow - ongoingStart);
    if (ongoingDur > 0) {
      offlineMs24h += ongoingDur;
      offlineCount24h += 1;
      if (ongoingDur > longestOutageMs24h) longestOutageMs24h = ongoingDur;
    }
  }

  const boundedOfflineMs = Math.min(observedWindowMs, offlineMs24h);
  const onlinePct24h = observedWindowMs > 0
    ? round1(Math.max(0, Math.min(100, ((observedWindowMs - boundedOfflineMs) / observedWindowMs) * 100)))
    : (online ? 100 : 0);

  // Robot 24h metrics over observed relay-online segments only
  let connectedMs = 0;
  let standbyMs = 0;
  let robotOfflineMs = 0;
  let robotOfflineCount = 0;
  let robotLongestOutageMs = 0;
  const lastSeg = st.robotSegments.length > 0 ? st.robotSegments[st.robotSegments.length - 1] : null;
  for (let i = 0; i < st.robotSegments.length; i += 1) {
    const seg = st.robotSegments[i];
    if (seg.state === 'unknown') continue;
    const rawEnd = (i === st.robotSegments.length - 1 && online) ? Math.max(seg.endMs, safeNow) : seg.endMs;
    const cs = Math.max(windowStartMs, seg.startMs);
    const ce = Math.min(safeNow, rawEnd);
    const dur = Math.max(0, ce - cs);
    if (seg.state === 'connected') connectedMs += dur;
    else if (seg.state === 'standby_reachable') standbyMs += dur;
    else if (seg.state === 'offline') {
      robotOfflineMs += dur;
      if (dur > 0 || (i === st.robotSegments.length - 1 && online)) robotOfflineCount += 1;
      if (dur > robotLongestOutageMs) robotLongestOutageMs = dur;
    }
  }
  const robotObservedMs = connectedMs + standbyMs + robotOfflineMs;
  const currentRobotState = lastSeg?.state || 'unknown';
  let connectedPct24h = null;
  let reachablePct24h = null;
  if (robotObservedMs > 0) {
    connectedPct24h = round1(Math.max(0, Math.min(100, (connectedMs / robotObservedMs) * 100)));
    reachablePct24h = round1(Math.max(0, Math.min(100, ((connectedMs + standbyMs) / robotObservedMs) * 100)));
  } else if (currentRobotState === 'connected') {
    connectedPct24h = 100;
    reachablePct24h = 100;
  } else if (currentRobotState === 'standby_reachable') {
    connectedPct24h = 0;
    reachablePct24h = 100;
  }

  const relay = {
    startedAt: st.startedAt,
    onlinePct24h,
    observedWindowMs,
    offlineCount24h,
    offlineMs24h: boundedOfflineMs,
    longestOutageMs24h,
    counts24h,
    lastRecovery: st.lastRecovery ? { ...st.lastRecovery } : null,
    recentOutages: recentOutages.slice(-MAX_RECENT_OUTAGES).reverse(),
  };
  const robot = {
    currentState: currentRobotState,
    connectedPct24h,
    reachablePct24h,
    observedWindowMs: robotObservedMs,
    offlineCount24h: robotOfflineCount,
    offlineMs24h: robotOfflineMs,
    longestOutageMs24h: robotLongestOutageMs,
  };
  const primaryAttribution = resolvePrimaryAttribution({ relay, robot, hardwareHealth, online });
  return { relay, robot, primaryAttribution };
}

function pickRelayAvailabilitySummary(record) {
  const rel = record?.diagnostics?.availability?.relay;
  if (!rel || typeof rel !== 'object') return {};
  return {
    ...(typeof rel.onlinePct24h === 'number' ? { onlinePct24h: rel.onlinePct24h } : {}),
    ...(rel.startedAt ? { startedAt: rel.startedAt } : {}),
    ...(rel.lastRecovery ? { lastRecovery: rel.lastRecovery } : {}),
  };
}

function isKnownRobotState(robot) {
  return Boolean(robot?.currentState) && robot.currentState !== 'unknown';
}

function isRobotObserved(robot) {
  if (!robot || typeof robot !== 'object') return false;
  return (Number(robot.observedWindowMs) || 0) > 0 || isKnownRobotState(robot);
}

function resolveLogicalAvailability(baseDiagnostics, stateHead, allSources, { hardwareHealth = null, online = true } = {}) {
  let base = stateHead?.diagnostics?.availability || baseDiagnostics?.availability || null;
  const sources = Array.isArray(allSources) ? allSources : [];
  if (!base) {
    for (const src of sources) {
      if (src?.diagnostics?.availability) {
        base = src.diagnostics.availability;
        break;
      }
    }
  }
  if (!base) return null;

  let effectiveRobot = base.robot || null;
  if (!isRobotObserved(effectiveRobot)) {
    let best = null;
    for (const src of sources) {
      const candidate = src?.diagnostics?.availability?.robot;
      if (!isRobotObserved(candidate)) continue;
      const candKnown = isKnownRobotState(candidate);
      const bestKnown = isKnownRobotState(best);
      if (!best
        || (candKnown && !bestKnown)
        || (candKnown === bestKnown && (Number(candidate.observedWindowMs) || 0) > (Number(best.observedWindowMs) || 0))) {
        best = candidate;
      }
    }
    if (best) effectiveRobot = best;
  }

  const effectiveHw = hardwareHealth || baseDiagnostics?.hardwareHealth || null;
  const primaryAttribution = resolvePrimaryAttribution({
    relay: base.relay,
    robot: effectiveRobot,
    hardwareHealth: effectiveHw,
    online,
  });
  return { ...base, robot: effectiveRobot, primaryAttribution };
}

function updateRecordAvailability({
  existing = null,
  body = null,
  connectedHardware = [],
  hardwareReachable = null,
  updateStatus = null,
  mergedHardwareHealth = null,
  now = Date.now(),
} = {}) {
  const incomingStartedAt = sanitizeIso(body?.startedAt) || sanitizeIso(mergedHardwareHealth?.relayStartedAt);
  const incomingBundleSha = cleanText(body?.bundleSha, 64);
  const availabilityState = updateDeviceAvailability(existing?.availabilityState, {
    now,
    prevSeenMs: Date.parse(existing?.lastSeenAt || '') || null,
    prevStartedAt: existing?.availabilityState?.startedAt || existing?.startedAt || '',
    prevBundleSha: existing?.availabilityState?.bundleSha || existing?.bundleSha || '',
    startedAt: incomingStartedAt,
    bundleSha: incomingBundleSha,
    relayLifecycle: body?.relayLifecycle,
    updateStatus,
    connectedCount: Array.isArray(connectedHardware) ? connectedHardware.length : 0,
    hardwareReachable,
  });
  return {
    nextStartedAt: availabilityState.startedAt || incomingStartedAt,
    nextBundleSha: availabilityState.bundleSha || incomingBundleSha,
    availabilityState,
  };
}

module.exports = {
  WINDOW_24H_MS,
  sanitizeRelayLifecycle,
  updateDeviceAvailability,
  updateRecordAvailability,
  projectDeviceAvailability,
  resolvePrimaryAttribution,
  pickRelayAvailabilitySummary,
  resolveLogicalAvailability,
};

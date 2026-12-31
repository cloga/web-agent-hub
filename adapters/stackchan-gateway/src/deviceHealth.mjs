import fs from 'node:fs';
import path from 'node:path';
import { createDeviceRebootHealth } from './deviceRebootHealth.mjs';

const WINDOW_24H_MS = 24 * 60 * 60 * 1000;
const RECENT_POWER_RESET_WINDOW_MINUTES = 60;
const POWER_REBOOT_BURST_WINDOW_MS = 10 * 60 * 1000;
const EARLY_BOOT_UPTIME_MAX_S = 15;
const MAX_PING_SAMPLES = 10;
const MAX_RECENT_EVENTS = 10;
const MAX_STORED_EVENTS = 1000;
const MAX_LOG_LINES = 1500;
const STATUS_PERSIST_MIN_INTERVAL_MS = 15 * 60 * 1000;

export const RESET_REASON_BY_CODE = Object.freeze({
  0: 'unknown',
  1: 'poweron',
  2: 'ext',
  3: 'sw',
  4: 'panic',
  5: 'int_wdt',
  6: 'task_wdt',
  7: 'wdt',
  8: 'deepsleep',
  9: 'brownout',
  10: 'sdio',
  11: 'usb',
  12: 'jtag',
  13: 'efuse',
  14: 'pwr_glitch',
  15: 'cpu_lockup',
});

const KNOWN_RESET_NAMES = new Set(Object.values(RESET_REASON_BY_CODE));
const BROWNOUT_REASONS = new Set(['brownout', 'pwr_glitch']);
const POWER_RESET_REASONS = new Set(['poweron', 'brownout', 'pwr_glitch']);
const CRASH_REASONS = new Set(['panic', 'int_wdt', 'task_wdt', 'wdt', 'cpu_lockup']);
const ALLOWED_DISCONNECT_INITIATORS = new Set([
  'local_ping_timeout', 'local_shutdown', 'local_close', 'remote_close_frame', 'remote_eof', 'tcp_error',
]);

function cleanStr(value, maxLen = 64) {
  return String(value ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, maxLen);
}

function normalizeDisconnectInitiator(raw) {
  const clean = cleanStr(raw, 32).toLowerCase();
  return ALLOWED_DISCONNECT_INITIATORS.has(clean) ? clean : '';
}

function cleanErrorCode(raw) {
  return cleanStr(raw, 48).replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 48);
}

function computeMaxBurstInWindow(timestamps, windowMs) {
  if (!Array.isArray(timestamps) || timestamps.length === 0) return 0;
  const sorted = [...timestamps].sort((a, b) => a - b);
  let maxBurst = 0;
  let left = 0;
  for (let right = 0; right < sorted.length; right += 1) {
    while (sorted[right] - sorted[left] > windowMs) left += 1;
    const span = right - left + 1;
    if (span > maxBurst) maxBurst = span;
  }
  return maxBurst;
}

function toFiniteInt(value, min, max) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  const r = Math.round(n);
  if (r < min || r > max) return null;
  return r;
}

function normalizeBattery(battery) {
  if (!battery || typeof battery !== 'object' || Array.isArray(battery)) return null;
  const vbusGood = battery.vbus_good ?? battery.vbusGood;
  const voltageMv = battery.voltage_mv ?? battery.voltageMv;
  return {
    level: toFiniteInt(battery.level, 0, 100),
    charging: typeof battery.charging === 'boolean' ? battery.charging : null,
    discharging: typeof battery.discharging === 'boolean' ? battery.discharging : null,
    vbusGood: typeof vbusGood === 'boolean' ? vbusGood : null,
    voltageMv: Number.isInteger(voltageMv) && voltageMv >= 2500 && voltageMv <= 5000 ? voltageMv : null,
  };
}

export function normalizeResetReason(rawName = '', rawCode = null) {
  const code = toFiniteInt(rawCode, 0, 32);
  let name = cleanStr(rawName, 32).toLowerCase();
  if (name.startsWith('esp_rst_')) name = name.slice(8);
  if (name && name !== 'unknown' && KNOWN_RESET_NAMES.has(name)) return name;
  if (code !== null && RESET_REASON_BY_CODE[code]) return RESET_REASON_BY_CODE[code];
  if (name && KNOWN_RESET_NAMES.has(name)) return name;
  return '';
}

export function deriveWifiSignal(rssi, explicitSignal = '') {
  const r = toFiniteInt(rssi, -127, -1);
  if (r !== null) return r >= -60 ? 'strong' : (r >= -70 ? 'medium' : 'weak');
  const sig = cleanStr(explicitSignal, 16).toLowerCase();
  return sig === 'strong' || sig === 'medium' || sig === 'weak' ? sig : '';
}

export function extractOtaSystemInfo(parsed, { deviceId = '', ip = '' } = {}) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const board = parsed.board && typeof parsed.board === 'object' ? parsed.board : {};
  const sys = parsed.system && typeof parsed.system === 'object' ? parsed.system : {};
  const rssi = toFiniteInt(board.rssi, -127, -1);
  const channel = toFiniteInt(board.channel, 1, 200);
  const resetReasonCode = toFiniteInt(sys.reset_reason_code ?? sys.resetReasonCode, 0, 32);
  const resetReason = normalizeResetReason(sys.reset_reason ?? sys.resetReason ?? '', resetReasonCode);
  const uptimeS = toFiniteInt(sys.uptime_s ?? sys.uptimeS, 0, 365 * 86400);
  const freeHeap = toFiniteInt(sys.free_heap ?? sys.freeHeap, 0, 64 * 1024 * 1024);
  const minFreeHeap = toFiniteInt(
    sys.min_free_heap ?? sys.minFreeHeap ?? parsed.minimum_free_heap_size,
    0,
    64 * 1024 * 1024,
  );
  return {
    deviceId: cleanStr(deviceId || board.mac || parsed.mac_address || '', 48),
    firmwareVersion: cleanStr(parsed.application?.version || '', 40),
    rssi,
    signal: deriveWifiSignal(rssi, board.signal),
    channel,
    ssid: cleanStr(board.ssid || '', 48),
    ip: cleanStr(board.ip || ip || '', 48),
    battery: normalizeBattery(parsed.battery),
    resetReason,
    resetReasonCode,
    uptimeS,
    freeHeap,
    minFreeHeap,
  };
}

export function extractMcpDeviceStatus(status, { deviceId = '' } = {}) {
  if (!status || typeof status !== 'object' || Array.isArray(status)) return null;
  const net = status.network && typeof status.network === 'object' ? status.network : {};
  const sys = status.system && typeof status.system === 'object' ? status.system : {};
  const rssi = toFiniteInt(net.rssi, -127, -1);
  const channel = toFiniteInt(net.channel, 1, 200);
  const resetReasonCode = toFiniteInt(sys.reset_reason_code ?? sys.resetReasonCode, 0, 32);
  const resetReason = normalizeResetReason(sys.reset_reason ?? sys.resetReason ?? '', resetReasonCode);
  return {
    deviceId: cleanStr(deviceId, 48),
    rssi,
    signal: deriveWifiSignal(rssi, net.signal),
    channel,
    ssid: cleanStr(net.ssid || '', 48),
    battery: normalizeBattery(status.battery),
    resetReason,
    resetReasonCode,
    uptimeS: toFiniteInt(sys.uptime_s ?? sys.uptimeS, 0, 365 * 86400),
    freeHeap: toFiniteInt(sys.free_heap ?? sys.freeHeap, 0, 64 * 1024 * 1024),
    minFreeHeap: toFiniteInt(sys.min_free_heap ?? sys.minFreeHeap, 0, 64 * 1024 * 1024),
  };
}

export function classifyHardwareHealthDiagnosis(metrics = {}) {
  const diagnosis = classifyPrimaryHardwareHealth(metrics);
  const battery = metrics.battery;
  if (battery?.level >= 95 && battery.vbusGood !== true &&
      (battery.vbusGood === false || (battery.charging === false && battery.discharging === true))) {
    const powerNote = battery.vbusGood === false
      ? '外接 5V 供电未检测到'
      : '电池正在放电，可能已断开外接 5V 供电';
    const summary = `电量 ${battery.level}%：${powerNote}；若仍插线，充电头或底座可能在接近满电时停止输出`;
    if (diagnosis.status === 'ok' || diagnosis.status === 'unknown') {
      return { status: 'warn', code: 'external_power_lost_at_full_charge', label: '高电量下外接供电中断', summary };
    }
    return { ...diagnosis, summary: `${diagnosis.summary} · ${summary}` };
  }
  return diagnosis;
}

function classifyPrimaryHardwareHealth(metrics) {
  const wifiRssi = toFiniteInt(metrics.wifiRssi, -120, 0);
  const rawSignal = cleanStr(metrics.wifiSignal, 16).toLowerCase();
  const wifiSignal = deriveWifiSignal(wifiRssi, rawSignal);
  const batteryLevel = toFiniteInt(metrics.batteryLevel, 0, 100);
  const batteryCharging = typeof metrics.batteryCharging === 'boolean' ? metrics.batteryCharging : null;
  const resetReason = normalizeResetReason(metrics.resetReason, metrics.resetReasonCode);
  const pingLossPct = toFiniteInt(metrics.pingLossPct ?? metrics.lanPingLossPct, 0, 100);
  const otaChecks24h = Math.max(0, Number(metrics.otaChecks24h ?? metrics.counts24h?.otaChecks ?? 0) || 0);
  const pingTimeouts24h = Math.max(0, Number(metrics.pingTimeouts24h ?? metrics.counts24h?.pingTimeouts ?? 0) || 0);
  const abnormalDisconnects24h = Math.max(0, Number(metrics.abnormalDisconnects24h ?? metrics.counts24h?.abnormalDisconnects ?? 0) || 0);
  const relayShutdowns24h = Math.max(0, Number(metrics.relayShutdowns24h ?? metrics.counts24h?.relayShutdowns ?? 0) || 0);
  const recentPowerResetBurst10m = metrics.recentPowerResetBurst10m ?? 0;
  const lastDisconnectInitiator = normalizeDisconnectInitiator(
    metrics.lastDisconnectInitiator ?? metrics.lastDisconnect?.initiator ?? '',
  );
  const relayUpdateState = cleanStr(metrics.relayUpdateState, 32).toLowerCase();

  if (BROWNOUT_REASONS.has(resetReason) || (batteryLevel !== null && batteryLevel <= 10 && batteryCharging === false && otaChecks24h >= 2)) {
    const parts = [];
    if (BROWNOUT_REASONS.has(resetReason)) parts.push(`ESP32 报告 ${resetReason} 欠压重启`);
    else parts.push(`低电量 (${batteryLevel}%) 伴随频繁重连`);
    if (batteryLevel !== null) parts.push(`电量 ${batteryLevel}%${batteryCharging ? ' 充电中' : ''}`);
    if (wifiRssi !== null) parts.push(`Wi-Fi ${wifiRssi} dBm`);
    return { status: 'critical', code: 'power_brownout', label: '欠压重启', summary: parts.join(' · ') };
  }

  if (CRASH_REASONS.has(resetReason)) {
    const parts = [`ESP32 报告 ${resetReason} 异常复位`];
    if (toFiniteInt(metrics.minFreeHeap, 0, 64 * 1024 * 1024) !== null) {
      parts.push(`最小空闲内存 ${Math.round(Number(metrics.minFreeHeap) / 1024)} KB`);
    }
    return { status: 'critical', code: 'firmware_crash', label: '固件异常重启', summary: parts.join(' · ') };
  }

  if (relayUpdateState === 'rolled_back' || relayUpdateState === 'failed' || relayShutdowns24h >= 3) {
    const summary = relayUpdateState === 'rolled_back' || relayUpdateState === 'failed'
      ? `中继热更新状态异常 (${relayUpdateState})`
      : `24h 中继主动断开 ${relayShutdowns24h} 次`;
    return { status: 'warn', code: 'relay_unstable', label: '中继异常', summary };
  }

  const hasPowerRebootLoop = recentPowerResetBurst10m >= 3
    || (recentPowerResetBurst10m >= 2 && metrics.recentUnexpectedDisconnects > 0);
  if (hasPowerRebootLoop) {
    const parts = [`当前固件最近 ${RECENT_POWER_RESET_WINDOW_MINUTES} 分钟内出现电源复位突发（10 分钟内 ${recentPowerResetBurst10m} 次，uptime≤${EARLY_BOOT_UPTIME_MAX_S}s）`];
    if (wifiRssi !== null) parts.push(`Wi-Fi ${wifiRssi} dBm${wifiRssi >= -65 ? ' 信号正常' : ''}`);
    if (abnormalDisconnects24h > 0) parts.push(`24h 异常断链 ${abnormalDisconnects24h} 次`);
    if (lastDisconnectInitiator) parts.push(`最近断连归因 ${lastDisconnectInitiator}`);
    parts.push('建议检查供电线/底座接触');
    return { status: 'warn', code: 'power_reboot_loop', label: '高频电源复位', summary: parts.join(' · ') };
  }

  const weakRssi = wifiRssi !== null && wifiRssi <= -75;
  const strongRssi = (wifiRssi !== null && wifiRssi >= -65) || (wifiRssi === null && wifiSignal === 'strong');
  const highLoss = pingLossPct !== null && pingLossPct >= 25;
  const frequentDrops = pingTimeouts24h >= 2 || abnormalDisconnects24h >= 3;
  if (weakRssi || (!strongRssi && wifiSignal === 'weak') || highLoss) {
    const parts = [];
    if (wifiRssi !== null) parts.push(`Wi-Fi ${wifiRssi} dBm`);
    else if (wifiSignal === 'weak') parts.push('Wi-Fi 信号弱');
    if (highLoss) parts.push(`LAN Ping 丢包 ${pingLossPct}%`);
    if (pingTimeouts24h > 0) parts.push(`24h 半开超时 ${pingTimeouts24h} 次`);
    if (abnormalDisconnects24h > 0) parts.push(`24h 异常断链 ${abnormalDisconnects24h} 次`);
    return { status: 'warn', code: 'wifi_weak', label: 'Wi-Fi 弱信号', summary: parts.join(' · ') || 'Wi-Fi 链路波动' };
  }
  if (frequentDrops) {
    if (strongRssi) {
      const parts = [wifiRssi !== null ? `Wi-Fi ${wifiRssi} dBm 信号正常，但 TCP 频繁异常中断` : 'Wi-Fi 信号正常，但 TCP 频繁异常中断'];
      if (pingTimeouts24h > 0) parts.push(`24h 半开超时 ${pingTimeouts24h} 次`);
      if (abnormalDisconnects24h > 0) parts.push(`24h 异常断链 ${abnormalDisconnects24h} 次`);
      if (lastDisconnectInitiator) parts.push(`最近断连归因 ${lastDisconnectInitiator}`);
      parts.push('非 Wi-Fi 弱信号，建议结合 WS 关闭归因与供电排查');
      return { status: 'warn', code: 'tcp_drop_strong_wifi', label: '强信号异常断链', summary: parts.join(' · ') };
    }
    const parts = [];
    if (wifiRssi !== null) parts.push(`Wi-Fi ${wifiRssi} dBm`);
    if (pingTimeouts24h > 0) parts.push(`24h 半开超时 ${pingTimeouts24h} 次`);
    if (abnormalDisconnects24h > 0) parts.push(`24h 异常断链 ${abnormalDisconnects24h} 次`);
    return { status: 'warn', code: 'wifi_weak', label: 'Wi-Fi 弱信号', summary: parts.join(' · ') || 'Wi-Fi 链路波动' };
  }

  if (batteryLevel !== null && batteryLevel <= 20 && batteryCharging !== true) {
    return {
      status: 'warn',
      code: 'battery_low',
      label: '低电量',
      summary: `当前电量 ${batteryLevel}%（未充电），建议尽快插电避免欠压重启`,
    };
  }

  const hasData = wifiRssi !== null || Boolean(wifiSignal) || batteryLevel !== null || Boolean(resetReason)
    || toFiniteInt(metrics.lanPingRttMs, 0, 10_000) !== null || otaChecks24h > 0;
  if (hasData) {
    const parts = [];
    if (wifiRssi !== null) parts.push(`Wi-Fi ${wifiRssi} dBm`);
    if (batteryLevel !== null) parts.push(`电量 ${batteryLevel}%${batteryCharging ? ' 充电中' : ''}`);
    if (resetReason) parts.push(`复位 ${resetReason}`);
    return { status: 'ok', code: 'healthy', label: '硬件与网络健康', summary: parts.join(' · ') || '链路与供电正常' };
  }

  return { status: 'unknown', code: 'unknown', label: '待采集', summary: '等待小机器人上报 OTA 或心跳状态' };
}

function classifyDisconnectBucket({ code, reason = '', initiator = '', isSleep = false }) {
  const cleanReason = cleanStr(reason, 80).toLowerCase();
  const cleanInitiator = normalizeDisconnectInitiator(initiator);
  if (isSleep || code === 1000) return 'sleep_normal';
  if ((!cleanInitiator || cleanInitiator === 'local_shutdown') && code === 1001
      && (cleanReason.includes('rolling update') || cleanReason.includes('rolling_drain'))) return 'rolling_update';
  if (
    cleanInitiator === 'local_shutdown'
    || code === 1012
    || (code === 1001 && (cleanReason.includes('shutting down') || cleanReason.includes('shutdown') || cleanReason.includes('standby')))
  ) {
    return 'relay_shutdown';
  }
  if (cleanInitiator === 'local_ping_timeout' || cleanReason.includes('ping timeout') || (code === 1001 && cleanReason.includes('timeout'))) {
    return 'ping_timeout';
  }
  return 'tcp_abnormal';
}

export function createDeviceHealthStore({
  logFile = '',
  windowMs = WINDOW_24H_MS,
  nowImpl = () => Date.now(),
  logger = console,
} = {}) {
  const safeWindowMs = Math.max(60_000, Number(windowMs) || WINDOW_24H_MS);
  const relayStartedAt = new Date(nowImpl()).toISOString();
  const state = {
    updatedAt: '',
    deviceId: '',
    firmwareVersion: '',
    firmwareDeviceId: '',
    wifiRssi: null,
    wifiSignal: '',
    wifiUpdatedAt: '',
    wifiDeviceId: '',
    wifiChannel: null,
    wifiSsid: '',
    deviceIp: '',
    batteryLevel: null,
    batteryCharging: null,
    batteryDischarging: null,
    battery: null,
    resetReason: '',
    resetReasonCode: null,
    uptimeS: null,
    freeHeap: null,
    minFreeHeap: null,
    lastDisconnect: null,
  };
  const events = [];
  const pingHistory = [];
  const { recordWifiSample, recordDeviceReboot, finishDeviceReboot, recordHello, getLatest: getLastDeviceReboot } = createDeviceRebootHealth(nowImpl);
  let lastPingRttMs = null;
  let diskLineCount = 0;
  let lastPersistedStatus = null;

  function pruneOld(nowMs) {
    const cutoff = nowMs - safeWindowMs;
    while (events.length > 0 && events[0].ts < cutoff) events.shift();
    if (events.length > MAX_STORED_EVENTS) {
      events.splice(0, events.length - MAX_STORED_EVENTS);
    }
  }

  function clearOfflinePingHistory() {
    if (pingHistory.length > 0 && !pingHistory.some(Boolean)) {
      pingHistory.length = 0;
    }
  }

  function resetLanPing() {
    pingHistory.length = 0;
  }

  function shouldPersistStatus(entry) {
    if (!lastPersistedStatus) return true;
    if (entry.ts - lastPersistedStatus.ts >= STATUS_PERSIST_MIN_INTERVAL_MS) return true;
    if (entry.resetReason !== lastPersistedStatus.resetReason) return true;
    if (entry.signal !== lastPersistedStatus.signal) return true;
    if ((entry.battery?.level ?? null) !== (lastPersistedStatus.battery?.level ?? null)) return true;
    if ((entry.battery?.charging ?? null) !== (lastPersistedStatus.battery?.charging ?? null)) return true;
    if ((entry.battery?.discharging ?? null) !== (lastPersistedStatus.battery?.discharging ?? null)) return true;
    if ((entry.battery?.vbusGood ?? null) !== (lastPersistedStatus.battery?.vbusGood ?? null)) return true;
    const voltage = entry.battery?.voltageMv ?? null;
    const lastVoltage = lastPersistedStatus.battery?.voltageMv ?? null;
    if ((voltage === null) !== (lastVoltage === null)) return true;
    if (voltage !== null && lastVoltage !== null && Math.abs(voltage - lastVoltage) >= 25) return true;
    if (entry.rssi !== null && lastPersistedStatus.rssi !== null && Math.abs(entry.rssi - lastPersistedStatus.rssi) >= 3) return true;
    if ((entry.rssi === null) !== (lastPersistedStatus.rssi === null)) return true;
    return false;
  }

  function applySampleFields(sample, isoAt) {
    state.updatedAt = isoAt;
    if (sample.deviceId) state.deviceId = cleanStr(sample.deviceId, 48);
    if (sample.firmwareVersion) {
      state.firmwareVersion = cleanStr(sample.firmwareVersion, 40);
      state.firmwareDeviceId = state.deviceId;
    }
    const rssi = toFiniteInt(sample.rssi, -127, -1);
    const sig = deriveWifiSignal(rssi, sample.signal);
    if ((rssi !== null || sig) && isoAt >= state.wifiUpdatedAt) {
      state.wifiRssi = rssi;
      state.wifiSignal = sig;
      state.wifiUpdatedAt = isoAt;
      state.wifiDeviceId = cleanStr(sample.deviceId, 48);
    }
    const ch = toFiniteInt(sample.channel, 1, 200);
    if (ch !== null) state.wifiChannel = ch;
    if (sample.ssid) state.wifiSsid = cleanStr(sample.ssid, 48);
    if (sample.ip) state.deviceIp = cleanStr(sample.ip, 48);
    state.battery = normalizeBattery(sample.battery);
    if (state.battery) {
      const { level, charging, discharging } = state.battery;
      if (level !== null) state.batteryLevel = level;
      if (charging !== null) state.batteryCharging = charging;
      if (discharging !== null) state.batteryDischarging = discharging;
    }
    const rrCode = toFiniteInt(sample.resetReasonCode, 0, 32);
    const rr = normalizeResetReason(sample.resetReason, rrCode);
    if (rrCode !== null) state.resetReasonCode = rrCode;
    if (rr) state.resetReason = rr;
    const up = toFiniteInt(sample.uptimeS, 0, 365 * 86400);
    if (up !== null) state.uptimeS = up;
    const fh = toFiniteInt(sample.freeHeap, 0, 64 * 1024 * 1024);
    if (fh !== null) state.freeHeap = fh;
    const mfh = toFiniteInt(sample.minFreeHeap, 0, 64 * 1024 * 1024);
    if (mfh !== null) state.minFreeHeap = mfh;
  }

  function appendEvent(entry, persist = true) {
    if (entry.kind === 'device_status') {
      for (let i = events.length - 1; i >= 0; i -= 1) {
        if (events[i].kind === 'device_status') events.splice(i, 1);
      }
    }
    events.push(entry);
    pruneOld(entry.ts);
    if (!persist || !logFile) return;
    try {
      const dir = path.dirname(logFile);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      diskLineCount += 1;
      if (diskLineCount > MAX_LOG_LINES) {
        const payload = events.map((e) => JSON.stringify(e)).join('\n') + (events.length ? '\n' : '');
        fs.writeFileSync(logFile, payload, { encoding: 'utf8', mode: 0o600 });
        diskLineCount = events.length;
      } else {
        fs.appendFileSync(logFile, `${JSON.stringify(entry)}\n`, { encoding: 'utf8', mode: 0o600 });
      }
    } catch (err) {
      logger?.warn?.(`[device-health] persist failed: ${err?.message || err}`);
    }
  }

  if (logFile && fs.existsSync(logFile)) {
    try {
      const nowMs = nowImpl();
      const cutoff = nowMs - safeWindowMs;
      const lines = fs.readFileSync(logFile, 'utf8').split(/\r?\n/).filter(Boolean);
      diskLineCount = lines.length;
      let latestStatusEvent = null;
      for (const line of lines) {
        try {
          const item = JSON.parse(line);
          if (!item || typeof item !== 'object') continue;
          const ts = Number(item.ts) || Date.parse(item.at || '') || 0;
          if (!ts || ts < cutoff) continue;
          const normalized = { ...item, ts, at: item.at || new Date(ts).toISOString() };
          if (normalized.kind === 'device_status') {
            latestStatusEvent = normalized;
            applySampleFields(normalized, normalized.at);
            recordWifiSample(normalized.deviceId, normalized);
            continue;
          }
          events.push(normalized);
          if (normalized.kind === 'ota_check') {
            applySampleFields(normalized, normalized.at);
            recordWifiSample(normalized.deviceId, normalized);
          } else if (normalized.kind === 'disconnect') {
            const ldInitiator = normalizeDisconnectInitiator(normalized.initiator);
            const ldErrCode = cleanErrorCode(normalized.errorCode);
            state.lastDisconnect = {
              at: normalized.at,
              code: normalized.code ?? null,
              reason: cleanStr(normalized.reason, 80),
              bucket: normalized.bucket || 'tcp_abnormal',
              ...(ldInitiator ? { initiator: ldInitiator } : {}),
              ...(ldErrCode ? { errorCode: ldErrCode } : {}),
            };
          }
        } catch { /* skip malformed line */ }
      }
      if (latestStatusEvent) {
        events.push(latestStatusEvent);
        events.sort((a, b) => a.ts - b.ts);
        lastPersistedStatus = latestStatusEvent;
      }
      pruneOld(nowMs);
    } catch (err) {
      logger?.warn?.(`[device-health] load failed: ${err?.message || err}`);
    }
  }

  function recordOtaCheck(info = {}) {
    if (!info || typeof info !== 'object') return getSnapshot();
    const ts = nowImpl();
    const at = new Date(ts).toISOString();
    clearOfflinePingHistory();
    applySampleFields(info, at);
    const entry = {
      ts,
      at,
      kind: 'ota_check',
      deviceId: state.deviceId,
      firmwareVersion: cleanStr(info.firmwareVersion, 40),
      rssi: toFiniteInt(info.rssi, -127, -1),
      signal: deriveWifiSignal(info.rssi, info.signal),
      channel: toFiniteInt(info.channel, 1, 200),
      battery: state.battery,
      resetReason: normalizeResetReason(info.resetReason, info.resetReasonCode),
      resetReasonCode: toFiniteInt(info.resetReasonCode, 0, 32),
      uptimeS: toFiniteInt(info.uptimeS, 0, 365 * 86400),
      freeHeap: toFiniteInt(info.freeHeap, 0, 64 * 1024 * 1024),
      minFreeHeap: toFiniteInt(info.minFreeHeap, 0, 64 * 1024 * 1024),
    };
    recordWifiSample(info.deviceId, entry);
    appendEvent(entry);
    return getSnapshot();
  }

  function recordDeviceStatus(info = {}) {
    if (!info || typeof info !== 'object') return getSnapshot();
    const ts = nowImpl();
    const at = new Date(ts).toISOString();
    clearOfflinePingHistory();
    applySampleFields(info, at);
    const entry = {
      ts,
      at,
      kind: 'device_status',
      deviceId: state.deviceId,
      rssi: toFiniteInt(info.rssi, -127, -1),
      signal: deriveWifiSignal(info.rssi, info.signal),
      channel: toFiniteInt(info.channel, 1, 200),
      battery: state.battery,
      resetReason: normalizeResetReason(info.resetReason, info.resetReasonCode),
      resetReasonCode: toFiniteInt(info.resetReasonCode, 0, 32),
      uptimeS: toFiniteInt(info.uptimeS, 0, 365 * 86400),
      freeHeap: toFiniteInt(info.freeHeap, 0, 64 * 1024 * 1024),
      minFreeHeap: toFiniteInt(info.minFreeHeap, 0, 64 * 1024 * 1024),
    };
    const persist = shouldPersistStatus(entry);
    recordWifiSample(info.deviceId, entry);
    if (persist) lastPersistedStatus = entry;
    appendEvent(entry, persist);
    return getSnapshot();
  }

  function recordDisconnect({ deviceId = '', code = null, reason = '', initiator = '', errorCode = '', isSleep = false } = {}) {
    const ts = nowImpl();
    const at = new Date(ts).toISOString();
    const numCode = toFiniteInt(code, 0, 4999);
    const cleanReason = cleanStr(reason, 80);
    const cleanInitiator = normalizeDisconnectInitiator(initiator);
    const safeErrorCode = cleanErrorCode(errorCode);
    const bucket = classifyDisconnectBucket({ code: numCode, reason: cleanReason, initiator: cleanInitiator, isSleep });
    state.updatedAt = at;
    if (deviceId) state.deviceId = cleanStr(deviceId, 48);
    state.lastDisconnect = {
      at,
      code: numCode,
      reason: cleanReason,
      bucket,
      ...(cleanInitiator ? { initiator: cleanInitiator } : {}),
      ...(safeErrorCode ? { errorCode: safeErrorCode } : {}),
    };
    appendEvent({
      ts,
      at,
      kind: 'disconnect',
      deviceId: state.deviceId,
      code: numCode,
      reason: cleanReason,
      bucket,
      ...(cleanInitiator ? { initiator: cleanInitiator } : {}),
      ...(safeErrorCode ? { errorCode: safeErrorCode } : {}),
    });
    return getSnapshot();
  }

  function recordConnect({ deviceId = '' } = {}) {
    const ts = nowImpl();
    const id = cleanStr(deviceId, 48);
    if (!id) return getSnapshot();
    let previous = events.findLast((ev) => ev.deviceId === id && (ev.kind === 'disconnect' || ev.kind === 'connect'));
    let fromDisk = false;
    if (logFile && fs.existsSync(logFile)) {
      try {
        const lines = fs.readFileSync(logFile, 'utf8').split(/\r?\n/).filter(Boolean).slice(-MAX_LOG_LINES).reverse();
        for (const line of lines) {
          let ev;
          try { ev = JSON.parse(line); } catch { continue; }
          if (!ev || typeof ev !== 'object' || ev.deviceId !== id || (ev.kind !== 'disconnect' && ev.kind !== 'connect')) continue;
          const evTs = Number(ev.ts) || Date.parse(ev.at || '') || 0;
          if (!evTs) continue;
          if (!previous || evTs > previous.ts) {
            previous = { ...ev, ts: evTs, at: ev.at || new Date(evTs).toISOString() };
            fromDisk = true;
          }
          break;
        }
      } catch (err) {
        logger?.warn?.(`[device-health] reconnect history load failed: ${err?.message || err}`);
      }
    }
    if (fromDisk && previous?.kind === 'disconnect') {
      const alreadyLoaded = events.some((ev) => ev.kind === 'disconnect' && ev.deviceId === id && ev.ts === previous.ts);
      if (!alreadyLoaded) {
        appendEvent(previous, false);
        const curLastTs = Date.parse(state.lastDisconnect?.at || '') || 0;
        if (!state.lastDisconnect || previous.ts >= curLastTs) {
          const prevInitiator = normalizeDisconnectInitiator(previous.initiator);
          const prevErrCode = cleanErrorCode(previous.errorCode);
          state.lastDisconnect = {
            at: previous.at,
            code: previous.code ?? null,
            reason: cleanStr(previous.reason, 80),
            bucket: previous.bucket || 'tcp_abnormal',
            ...(prevInitiator ? { initiator: prevInitiator } : {}),
            ...(prevErrCode ? { errorCode: prevErrCode } : {}),
          };
        }
      }
    }
    const rawDisconnectedMs = previous?.kind === 'disconnect' ? Math.max(0, ts - previous.ts) : null;
    const disconnectedMs = rawDisconnectedMs !== null ? Math.min(365 * 86400 * 1000, rawDisconnectedMs) : null;
    appendEvent({ ts, at: new Date(ts).toISOString(), kind: 'connect', deviceId: id, disconnectedMs });
    return getSnapshot();
  }

  function recordLanPing({ ok, rttMs = null } = {}) {
    const success = Boolean(ok);
    const cleanRtt = success ? toFiniteInt(rttMs, 0, 10_000) : null;
    if (cleanRtt !== null) lastPingRttMs = cleanRtt;
    pingHistory.push(success);
    if (pingHistory.length > MAX_PING_SAMPLES) pingHistory.shift();
  }

  function getSnapshot({ relayUpdateState = '' } = {}) {
    const now = nowImpl();
    pruneOld(now);
    const recentCutoff = now - RECENT_POWER_RESET_WINDOW_MINUTES * 60_000;
    const counts24h = {
      otaChecks: 0,
      pingTimeouts: 0,
      abnormalDisconnects: 0,
      relayShutdowns: 0,
      normalDisconnects: 0,
      powerResets: 0,
      powerResetBurst10m: 0,
    };
    const powerResetBootTs = [];
    const recentPowerResetBootTs = [];
    let recentUnexpectedDisconnects = 0;
    const reconnects = events.filter((ev) => ev.kind === 'connect' && ev.disconnectedMs !== null && ev.disconnectedMs !== undefined);
    for (const ev of events) {
      const recentForDevice = ev.deviceId === state.deviceId && ev.ts >= recentCutoff && ev.ts <= now;
      if (ev.kind === 'ota_check') {
        counts24h.otaChecks += 1;
        const evReset = normalizeResetReason(ev.resetReason, ev.resetReasonCode);
        const evUptime = toFiniteInt(ev.uptimeS, 0, 365 * 86400);
        if (POWER_RESET_REASONS.has(evReset) && evUptime !== null && evUptime <= EARLY_BOOT_UPTIME_MAX_S) {
          powerResetBootTs.push(ev.ts);
          if (recentForDevice && state.firmwareVersion && state.firmwareDeviceId === state.deviceId
              && ev.firmwareVersion === state.firmwareVersion) {
            recentPowerResetBootTs.push(ev.ts);
          }
        }
      } else if (ev.kind === 'disconnect') {
        if (recentForDevice && (ev.bucket === 'ping_timeout' || ev.bucket === 'tcp_abnormal')) {
          recentUnexpectedDisconnects += 1;
        }
        if (ev.bucket === 'ping_timeout') counts24h.pingTimeouts += 1;
        else if (ev.bucket === 'relay_shutdown') counts24h.relayShutdowns += 1;
        else if (ev.bucket === 'sleep_normal') counts24h.normalDisconnects += 1;
        else if (ev.bucket !== 'rolling_update') counts24h.abnormalDisconnects += 1;
      }
    }
    counts24h.powerResets = powerResetBootTs.length;
    counts24h.powerResetBurst10m = computeMaxBurstInWindow(powerResetBootTs, POWER_REBOOT_BURST_WINDOW_MS);
    const recentPowerResetBurst10m = computeMaxBurstInWindow(recentPowerResetBootTs, POWER_REBOOT_BURST_WINDOW_MS);
    const lanPingLossPct = pingHistory.length >= 2 && pingHistory.some(Boolean)
      ? Math.round((pingHistory.filter((ok) => !ok).length / pingHistory.length) * 100)
      : null;
    const diagnosis = classifyHardwareHealthDiagnosis({
      wifiRssi: state.wifiRssi,
      wifiSignal: state.wifiSignal,
      batteryLevel: state.batteryLevel,
      batteryCharging: state.batteryCharging,
      battery: state.battery,
      resetReason: state.resetReason,
      resetReasonCode: state.resetReasonCode,
      minFreeHeap: state.minFreeHeap,
      lanPingRttMs: lastPingRttMs,
      lanPingLossPct,
      counts24h,
      recentPowerResetBurst10m,
      recentUnexpectedDisconnects,
      lastDisconnect: state.lastDisconnect,
      relayUpdateState,
    });
    const recentEvents = events
      .filter((e) => e.kind === 'ota_check' || e.kind === 'disconnect')
      .slice(-MAX_RECENT_EVENTS)
      .reverse()
      .map((e) => {
        const evInitiator = normalizeDisconnectInitiator(e.initiator);
        const evErrorCode = cleanErrorCode(e.errorCode);
        const evUptime = toFiniteInt(e.uptimeS, 0, 365 * 86400);
        return {
          at: e.at,
          kind: e.kind,
          ...(e.rssi !== null && e.rssi !== undefined ? { rssi: e.rssi } : {}),
          ...(e.battery?.level !== null && e.battery?.level !== undefined ? { batteryLevel: e.battery.level } : {}),
          ...(e.resetReason ? { resetReason: e.resetReason } : {}),
          ...(evUptime !== null ? { uptimeS: evUptime } : {}),
          ...(e.bucket ? { bucket: e.bucket } : {}),
          ...(e.code !== null && e.code !== undefined ? { code: e.code } : {}),
          ...(evInitiator ? { initiator: evInitiator } : {}),
          ...(evErrorCode ? { errorCode: evErrorCode } : {}),
        };
      });

    return {
      updatedAt: state.updatedAt,
      deviceId: state.deviceId,
      firmwareVersion: state.firmwareVersion,
      wifiRssi: state.wifiRssi,
      wifiSignal: state.wifiSignal,
      wifiUpdatedAt: state.wifiUpdatedAt,
      wifiDeviceId: state.wifiDeviceId,
      wifiChannel: state.wifiChannel,
      wifiSsid: state.wifiSsid,
      deviceIp: state.deviceIp,
      batteryLevel: state.batteryLevel,
      batteryCharging: state.batteryCharging,
      batteryDischarging: state.batteryDischarging,
      battery: state.battery ? { ...state.battery } : null,
      resetReason: state.resetReason,
      resetReasonCode: state.resetReasonCode,
      uptimeS: state.uptimeS,
      freeHeap: state.freeHeap,
      minFreeHeap: state.minFreeHeap,
      lanPingRttMs: lastPingRttMs,
      lanPingLossPct,
      relayStartedAt,
      counts24h,
      recentPowerResetBurst10m,
      reconnects24h: reconnects.length,
      lastDisconnectDurationMs: reconnects.at(-1)?.disconnectedMs ?? null,
      lastDisconnect: state.lastDisconnect ? { ...state.lastDisconnect } : null,
      lastDeviceReboot: getLastDeviceReboot(),
      diagnosis,
      recentEvents,
    };
  }

  return { recordOtaCheck, recordDeviceStatus, recordDisconnect, recordConnect, recordHello, recordDeviceReboot, finishDeviceReboot, recordLanPing, resetLanPing, getSnapshot };
}

export function createDeviceHealthSampler({
  deviceHealth,
  getDeviceStatus,
  devices,
  initialDelayMs = 5000,
  intervalMs = 60_000,
  timeoutMs = 4000,
  onSample,
  logger = console,
} = {}) {
  const safeDelayMs = Math.max(10, Math.floor(Number(initialDelayMs) || 5000));
  const safeIntervalMs = Math.max(5000, Math.floor(Number(intervalMs) || 60_000));
  const pendingTimers = new Map();
  let pollTimer = null;

  const isDeviceIdle = (device) => Boolean(
    device
    && device.mcpSupported
    && device.conn?.readyState === 'open'
    && !device.listening
    && !device.activeTurnAbort
    && !device._speakingNow
    && !device.capturingPhotoCount
    && !device.sleepTransition,
  );

  async function sampleDevice(device) {
    if (!isDeviceIdle(device) || typeof getDeviceStatus !== 'function') return false;
    try {
      const res = await getDeviceStatus(device, { timeoutMs });
      if (!res?.ok || !res.status || devices.get(device.id) !== device || device.conn?.readyState !== 'open') return false;
      const parsed = extractMcpDeviceStatus(res.status, { deviceId: device.id });
      if (parsed) {
        const snapshot = deviceHealth.recordDeviceStatus(parsed);
        onSample?.(snapshot);
      }
      return true;
    } catch (err) {
      logger?.debug?.(`[device-health] get_device_status failed: ${err?.message || err}`);
      return false;
    }
  }

  function clearDevice(device) {
    const key = device?.id || '';
    const t = pendingTimers.get(key);
    if (t) { clearTimeout(t); pendingTimers.delete(key); }
  }

  function scheduleOnHello(device) {
    if (!device?.mcpSupported) return;
    clearDevice(device);
    const t = setTimeout(() => {
      pendingTimers.delete(device.id);
      void sampleDevice(device);
    }, safeDelayMs);
    t.unref?.();
    pendingTimers.set(device.id, t);
  }

  function start() {
    if (pollTimer) return;
    pollTimer = setInterval(() => {
      for (const dev of Array.from(devices?.values?.() || [])) {
        if (isDeviceIdle(dev)) void sampleDevice(dev);
      }
    }, safeIntervalMs);
    pollTimer.unref?.();
  }

  function stop() {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    for (const t of pendingTimers.values()) clearTimeout(t);
    pendingTimers.clear();
  }

  return { scheduleOnHello, clearDevice, sampleDevice, start, stop };
}

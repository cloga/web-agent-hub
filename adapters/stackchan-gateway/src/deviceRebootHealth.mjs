import { redactLogText } from './logRing.mjs';

const REBOOT_EVIDENCE_MS = 60_000;
const MAX_WIFI_DEVICES = 32;

function healthDeviceKey(deviceId) {
  const id = String(deviceId ?? '').trim();
  return /^(?:[a-f0-9]{2}:){5}[a-f0-9]{2}$/i.test(id) ? id.toLowerCase() : id;
}

export function createDeviceRebootHealth(now) {
  const wifiByDevice = new Map();
  let latest = null;
  let evidenceUntil = 0;
  let otaSample = null;

  const currentRebootFor = (id, ts) => ts <= evidenceUntil && latest?.deviceId === id ? latest : null;

  function applySample(reboot, { channel, rssi, resetReason }) {
    if (channel != null) reboot.afterChannel = channel;
    if (rssi != null) reboot.afterRssi = rssi;
    if (resetReason) reboot.afterResetReason = resetReason;
  }

  function recordWifiSample(deviceId, entry) {
    const id = healthDeviceKey(deviceId);
    if (!id) return;
    if (entry.channel != null || entry.rssi != null) {
      const previous = wifiByDevice.get(id);
      wifiByDevice.delete(id);
      wifiByDevice.set(id, { channel: entry.channel ?? previous?.channel ?? null, rssi: entry.rssi ?? previous?.rssi ?? null });
      if (wifiByDevice.size > MAX_WIFI_DEVICES) wifiByDevice.delete(wifiByDevice.keys().next().value);
    }
    const reboot = currentRebootFor(id, entry.ts);
    if (!reboot) return;
    if (reboot.reconnectedAt) applySample(reboot, entry);
    else if (entry.kind === 'ota_check') otaSample = entry;
  }

  function recordDeviceReboot({ deviceId, source, requestedBy = '', reason = '' }) {
    const id = healthDeviceKey(deviceId);
    const wifi = wifiByDevice.get(id);
    const ts = now();
    evidenceUntil = ts + REBOOT_EVIDENCE_MS;
    otaSample = null;
    latest = {
      deviceId: id, requestedAt: new Date(ts).toISOString(), source, requestedBy: redactLogText(requestedBy, 48),
      ...(reason ? { reason: redactLogText(reason, 120) } : {}),
      beforeChannel: wifi?.channel ?? null, beforeRssi: wifi?.rssi ?? null,
      reconnectedAt: null, afterChannel: null, afterRssi: null, afterResetReason: null,
      delivery: 'pending',
    };
    return latest;
  }

  function finishDeviceReboot(request, result) {
    if (request !== latest) return;
    request.delivery = result?.ok ? result.delivery : result?.uncertain ? 'uncertain' : 'failed';
    if (request.delivery === 'failed') {
      evidenceUntil = 0;
      otaSample = null;
      Object.assign(request, { reconnectedAt: null, afterChannel: null, afterRssi: null, afterResetReason: null });
    }
  }

  function recordHello({ deviceId } = {}) {
    const ts = now();
    const reboot = currentRebootFor(healthDeviceKey(deviceId), ts);
    if (!reboot || reboot.reconnectedAt) return;
    reboot.reconnectedAt = new Date(ts).toISOString();
    if (otaSample) applySample(reboot, otaSample);
    otaSample = null;
  }

  return { recordWifiSample, recordDeviceReboot, finishDeviceReboot, recordHello, getLatest: () => latest ? { ...latest } : null };
}

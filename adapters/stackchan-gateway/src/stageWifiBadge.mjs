export function getStageWifiBadge(hardware = {}, now = Date.now()) {
  const age = now - Date.parse(hardware.wifiUpdatedAt);
  const seenAge = now - Date.parse(hardware.lastSeenAt);
  const reconnecting = hardware.connectionState === 'reconnecting'
    && (!Number.isFinite(seenAge) || seenAge <= 300_000);
  const state = hardware.connected === true ? 'online'
    : hardware.connectionState === 'offline' || hardware.reachable === false ? 'offline'
      : hardware.reachable === true || reconnecting ? 'reconnecting' : 'offline';
  const fresh = state !== 'offline' && (state === 'online' || hardware.reachable === true) && age >= 0 && age <= 300_000;
  const rssi = fresh && Number.isInteger(hardware.wifiRssi) && hardware.wifiRssi < 0 && hardware.wifiRssi >= -127
    ? hardware.wifiRssi : null;
  const signal = fresh ? hardware.wifiSignal : '';
  const bars = rssi !== null ? (rssi >= -55 ? 4 : rssi >= -65 ? 3 : rssi >= -75 ? 2 : rssi >= -85 ? 1 : 0)
    : signal === 'strong' ? 4 : signal === 'medium' ? 3 : signal === 'weak' ? 1 : 0;
  const label = state === 'online' ? '在线' : state === 'reconnecting' ? '重连中' : '离线';
  return { state, label, rssi, bars };
}

export function renderStageWifiBadge(barsNode, rssiNode, hardware, now) {
  const badge = getStageWifiBadge(hardware, now);
  const text = badge.rssi === null ? '' : '−' + Math.abs(badge.rssi) + ' dBm';
  const bars = String(badge.bars);
  const hidden = badge.rssi === null && badge.bars === 0;
  if (barsNode.dataset.bars !== bars) barsNode.dataset.bars = bars;
  if (barsNode.hidden !== hidden) barsNode.hidden = hidden;
  if (rssiNode.textContent !== text) rssiNode.textContent = text;
  return badge;
}

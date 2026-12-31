export function toFiniteInt(value, min, max) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  const r = Math.round(n);
  if (r < min || r > max) return null;
  return r;
}

export function normalizeBattery(battery) {
  if (!battery || typeof battery !== 'object' || Array.isArray(battery)) return null;
  const vbusGood = battery.vbus_good ?? battery.vbusGood;
  const voltageMv = battery.voltage_mv ?? battery.voltageMv;
  const level = typeof battery.level === 'number' || (typeof battery.level === 'string' && battery.level.trim())
    ? toFiniteInt(battery.level, 0, 100) : null;
  const sample = {
    level,
    charging: typeof battery.charging === 'boolean' ? battery.charging : null,
    discharging: typeof battery.discharging === 'boolean' ? battery.discharging : null,
    vbusGood: typeof vbusGood === 'boolean' ? vbusGood : null,
    voltageMv: Number.isInteger(voltageMv) && voltageMv >= 2500 && voltageMv <= 5000 ? voltageMv : null,
  };
  return Object.values(sample).some((value) => value !== null) ? sample : null;
}

export function mergeBatterySample(previous, sample) {
  const next = normalizeBattery(sample);
  if (!next || !previous) return next ?? previous;
  return {
    ...next,
    level: next.level ?? previous.level,
    charging: next.charging ?? previous.charging,
    discharging: next.discharging ?? previous.discharging,
  };
}

export function batteryStatusChanged(current, previous) {
  const changed = ['level', 'charging', 'discharging', 'vbusGood']
    .some((key) => (current?.[key] ?? null) !== (previous?.[key] ?? null));
  const voltage = current?.voltageMv ?? null;
  const lastVoltage = previous?.voltageMv ?? null;
  return changed || (voltage === null) !== (lastVoltage === null)
    || (voltage !== null && lastVoltage !== null && Math.abs(voltage - lastVoltage) >= 25);
}

export function applyBatteryPowerDiagnosis(diagnosis, battery) {
  const full = battery?.level >= 95;
  const vbusMissing = battery?.vbusGood === false;
  const inferred = battery?.vbusGood !== true && battery?.charging === false && battery?.discharging === true;
  if (!full || (!vbusMissing && !inferred)) return diagnosis;
  const powerNote = vbusMissing
    ? '外接 5V 供电未检测到'
    : '电池正在放电，可能已断开外接 5V 供电';
  const summary = `电量 ${battery.level}%：${powerNote}；若仍插线，充电头或底座可能在接近满电时停止输出`;
  if (diagnosis.status === 'ok' || diagnosis.status === 'unknown') {
    return { status: 'warn', code: 'external_power_lost_at_full_charge', label: '高电量下外接供电中断', summary };
  }
  return { ...diagnosis, summary: `${diagnosis.summary} · ${summary}` };
}

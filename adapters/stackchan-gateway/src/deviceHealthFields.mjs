export function toFiniteInt(value, min, max) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  const r = Math.round(n);
  if (r < min || r > max) return null;
  return r;
}

const AXP2101_POWER_ON_CAUSES = ['poweron_key', 'irq_pin', 'vbus_insert', 'bat_charge', 'bat_insert', 'en_mode'];
const AXP2101_POWER_OFF_CAUSES = [
  'poweroff_key_long', 'sw_poweroff', 'vsys_uvlo', 'bat_over_discharge',
  'dcdc_ovp_uvp', 'die_over_temp', 'en_low', 'vbus_drop_or_reset',
];

function parsePmicByte(raw) {
  const value = typeof raw === 'string' && /^0x[0-9a-f]+$/i.test(raw.trim()) ? Number(raw) : raw;
  return Number.isInteger(value) && value >= 0 && value <= 255 ? value : null;
}

export function extractAxp2101ResetStatus(system, battery) {
  const pmicPowerOnStatus = parsePmicByte(system?.pmic_pwron_status ?? system?.pmicPowerOnStatus)
    ?? parsePmicByte(battery?.pmic_pwron_status ?? battery?.pmicPowerOnStatus);
  const pmicPowerOffStatus = parsePmicByte(system?.pmic_pwroff_status ?? system?.pmicPowerOffStatus)
    ?? parsePmicByte(battery?.pmic_pwroff_status ?? battery?.pmicPowerOffStatus);
  return {
    ...(pmicPowerOnStatus !== null ? { pmicPowerOnStatus } : {}),
    ...(pmicPowerOffStatus !== null ? { pmicPowerOffStatus } : {}),
  };
}

export function decodeAxp2101ResetCauses({ powerOnStatus, powerOffStatus } = {}) {
  const on = parsePmicByte(powerOnStatus);
  const off = parsePmicByte(powerOffStatus);
  if (on === null && off === null) return null;
  return {
    powerOn: on === null ? null : AXP2101_POWER_ON_CAUSES.filter((_, bit) => on & (1 << bit)),
    powerOff: off === null ? null : AXP2101_POWER_OFF_CAUSES.filter((_, bit) => off & (1 << bit)),
  };
}

export function applyAxp2101ResetDiagnosis(diagnosis, { pmicPowerOnStatus, pmicPowerOffStatus }) {
  const causes = decodeAxp2101ResetCauses({ powerOnStatus: pmicPowerOnStatus, powerOffStatus: pmicPowerOffStatus });
  const notes = [];
  if (causes?.powerOn?.length) notes.push(`AXP2101 上电 ${causes.powerOn.join(', ')}`);
  if (causes?.powerOff?.length) notes.push(`AXP2101 掉电 ${causes.powerOff.join(', ')}`);
  return notes.length ? { ...diagnosis, summary: [diagnosis.summary, ...notes].join(' · ') } : diagnosis;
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

export function staleBatteryDiagnosis(diagnosis, { battery, batteryLevel, batteryAgeMs = null }) {
  const level = toFiniteInt(batteryLevel ?? battery?.level, 0, 100);
  const voltage = toFiniteInt(battery?.voltageMv, 2500, 5000);
  const readings = [level !== null && `${level}%`, voltage !== null && `${voltage} mV`].filter(Boolean);
  const last = readings.length ? `（上次 ${readings.join('，')}）` : '';
  const age = Number.isFinite(batteryAgeMs) ? ` ${Math.max(1, Math.round(batteryAgeMs / 60_000))} 分钟` : '';
  return { ...diagnosis, summary: `${diagnosis.summary} · 电量快照已滞后${age}${last}，待重新采样` };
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

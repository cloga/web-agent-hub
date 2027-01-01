#!/usr/bin/env node
// Apply after patch-firmware-device-health.mjs, which owns the battery telemetry contract.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const PMIC_RESET_CAUSE_MARKER = 'STACKCHAN_PMIC_RESET_CAUSE_PATCHED';

function once(source, anchor, replacement) {
  if (!source.includes(anchor) || source.indexOf(anchor) !== source.lastIndexOf(anchor)) {
    throw new Error(`PMIC reset cause anchor missing or ambiguous: ${anchor}`);
  }
  return source.replace(anchor, replacement);
}

function patchStackChan(source) {
  const pmic = 'class Pmic : public Axp2101 {';
  let next = once(source, pmic, `${pmic}
    /* ${PMIC_RESET_CAUSE_MARKER} */
    int pmic_pwron_status_ = -1;
    int pmic_pwroff_status_ = -1;`);
  const ctor = `    Pmic(i2c_master_bus_handle_t i2c_bus, uint8_t addr) : Axp2101(i2c_bus, addr)
    {`;
  next = once(next, ctor, `${ctor}
        uint8_t status = 0;
        if (TryReadRegs(0x20, &status, 1) == ESP_OK) pmic_pwron_status_ = status;
        if (TryReadRegs(0x21, &status, 1) == ESP_OK) pmic_pwroff_status_ = status;
`);
  const read = '    Board::BatteryPowerTelemetry ReadBatteryPowerTelemetry()';
  next = once(next, read, `    void CopyResetCause(Board::BatteryPowerTelemetry& power) const
    {
        power.pmic_pwron_status = pmic_pwron_status_;
        power.pmic_pwroff_status = pmic_pwroff_status_;
    }

${read}`);
  // OTA can run before the first periodic voltage sample. Overlay immutable boot data in the getter.
  return once(next, '        return battery_power_;', `        auto power = battery_power_;
        pmic_->CopyResetCause(power);
        return power;`);
}

function patchHeader(source) {
  const telemetry = '    struct BatteryPowerTelemetry {';
  return once(source, telemetry, `${telemetry}
        /* ${PMIC_RESET_CAUSE_MARKER} */
        int pmic_pwron_status = -1;
        int pmic_pwroff_status = -1;`);
}

function patchBoard(source) {
  const power = '            const auto power = GetBatteryPowerTelemetry();';
  return once(source, power, `${power}
            /* ${PMIC_RESET_CAUSE_MARKER} */
            if (power.pmic_pwron_status >= 0) {
                json += R"(,"pmic_pwron_status":)" + std::to_string(power.pmic_pwron_status);
            }
            if (power.pmic_pwroff_status >= 0) {
                json += R"(,"pmic_pwroff_status":)" + std::to_string(power.pmic_pwroff_status);
            }`);
}

function patchWifiBoard(source) {
  const power = '        const auto power = board.GetBatteryPowerTelemetry();';
  return once(source, power, `${power}
        /* ${PMIC_RESET_CAUSE_MARKER} */
        if (power.pmic_pwron_status >= 0) {
            cJSON_AddNumberToObject(battery, "pmic_pwron_status", power.pmic_pwron_status);
        }
        if (power.pmic_pwroff_status >= 0) {
            cJSON_AddNumberToObject(battery, "pmic_pwroff_status", power.pmic_pwroff_status);
        }`);
}

const targets = new Map([
  ['board.h', patchHeader],
  ['board.cc', patchBoard],
  ['wifi_board.cc', patchWifiBoard],
  ['stackchan.cc', patchStackChan],
]);

export function patchPmicResetCauseSource(source, kind) {
  const edit = targets.get(kind);
  if (!edit) throw new Error(`Unknown PMIC reset cause target: ${kind}`);
  if (source.includes(PMIC_RESET_CAUSE_MARKER)) return { source, changed: false };
  if (!source.includes('STACKCHAN_BATTERY_POWER_PATCHED')) {
    throw new Error(`Battery telemetry anchor missing in ${kind}; apply patch-firmware-device-health.mjs first`);
  }
  const next = edit(source.replaceAll('\r\n', '\n'));
  return { source: source.includes('\r\n') ? next.replaceAll('\n', '\r\n') : next, changed: true };
}

export function patchPmicResetCauseFiles(firmwareDir) {
  const board = path.join(firmwareDir, 'xiaozhi-esp32', 'main', 'boards', 'common');
  const stack = path.join(firmwareDir, 'main', 'hal', 'board');
  const results = Array.from(targets.keys(), kind => {
    const filePath = path.join(kind === 'stackchan.cc' ? stack : board, kind);
    return { filePath, ...patchPmicResetCauseSource(fs.readFileSync(filePath, 'utf8'), kind) };
  });
  return results.map(({ filePath, source, changed }) => {
    if (changed) fs.writeFileSync(filePath, source);
    return { filePath, changed };
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  for (const r of patchPmicResetCauseFiles(path.resolve(process.argv[2] || '.'))) {
    console.log(`${r.changed ? 'Patched' : 'Already patched'} ${r.filePath}`);
  }
}

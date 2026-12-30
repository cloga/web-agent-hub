#!/usr/bin/env node
/**
 * Idempotent patcher for m5stack/StackChan `firmware/main/hal/board/stackchan.cc`:
 * Keeps ESP32-S3 Wi-Fi in PowerSaveLevel::PERFORMANCE (WIFI_PS_NONE) instead of
 * letting LOW_POWER enable Wi-Fi Modem-Sleep, eliminating 500-800ms LAN Ping RTT
 * spikes and spurious 1006/1001 WebSocket disconnects on 2.4GHz networks.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const WIFI_NO_SLEEP_MARKER = 'STACKCHAN_WIFI_NO_SLEEP_PATCHED';

export function patchWifiNoSleepSource(source) {
  const text = String(source || '').replace(/\r\n/g, '\n');
  if (!text.includes('SetPowerSaveLevel')) {
    throw new Error('Unexpected stackchan.cc: missing SetPowerSaveLevel.');
  }
  if (text.includes(WIFI_NO_SLEEP_MARKER)) {
    return { changed: false, source: text };
  }
  const anchor = '        WifiBoard::SetPowerSaveLevel(level);';
  if (!text.includes(anchor)) {
    throw new Error(`Expected anchor not found in stackchan.cc: ${anchor}`);
  }
  const replacement = `        /* ${WIFI_NO_SLEEP_MARKER}: keep Wi-Fi radio active (WIFI_PS_NONE) to prevent LAN RTT spikes & 1006 drops. */\n`
    + '        (void)level;\n'
    + '        WifiBoard::SetPowerSaveLevel(PowerSaveLevel::PERFORMANCE);';
  return { changed: true, source: text.replace(anchor, replacement) };
}

export function patchWifiNoSleepFile(firmwareDir) {
  const target = path.join(path.resolve(firmwareDir), 'main', 'hal', 'board', 'stackchan.cc');
  if (!fs.existsSync(target)) {
    throw new Error(`stackchan.cc not found at ${target}`);
  }
  const raw = fs.readFileSync(target, 'utf8');
  const res = patchWifiNoSleepSource(raw);
  if (res.changed) fs.writeFileSync(target, res.source, 'utf8');
  return { target, changed: res.changed };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = process.argv[2] || '.';
  const result = patchWifiNoSleepFile(dir);
  console.log(`[patch-firmware-wifi-ps] ${result.changed ? 'patched' : 'already patched'}: ${result.target}`);
}

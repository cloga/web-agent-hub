#!/usr/bin/env node
/**
 * Idempotent patcher for xiaozhi-esp32 hardware health telemetry on StackChan:
 *  1. Board::GetSystemInfoJson() (POST /xiaozhi/ota/):
 *     adds "system": { reset_reason, reset_reason_code, uptime_s, free_heap, min_free_heap }
 *     and optional "battery": { level, charging, discharging } alongside existing board.rssi/channel.
 *  2. WifiBoard::GetDeviceStatusJson() (MCP self.get_device_status):
 *     adds battery.discharging, numeric network.rssi & network.channel,
 *     and "system": { reset_reason, reset_reason_code, uptime_s, free_heap, min_free_heap }.
 *
 * Allows gateway heartbeat diagnostics and the Hub telemetry UI to distinguish weak 2.4GHz Wi-Fi
 * from AXP2101 / ESP32 brownout or watchdog resets at a glance.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const DEVICE_HEALTH_MARKER = 'STACKCHAN_DEVICE_HEALTH_PATCHED';

function replaceOnce(source, needle, replacement, label) {
  if (!source.includes(needle)) {
    throw new Error(`Expected anchor not found (${label}): ${needle}`);
  }
  return source.replace(needle, replacement);
}

function ensureIncludes(source, anchor, includes, label) {
  const missing = includes.filter((inc) => !source.includes(inc));
  if (missing.length === 0) return source;
  return replaceOnce(source, anchor, `${anchor}\n${missing.join('\n')}`, label);
}

export function patchBoardSystemInfoSource(source) {
  if (source.includes(DEVICE_HEALTH_MARKER)) {
    return { source, changed: false };
  }
  if (!source.includes('Board::GetSystemInfoJson()')) {
    throw new Error('Unexpected board.cc: missing Board::GetSystemInfoJson().');
  }

  let next = ensureIncludes(
    source,
    '#include <esp_chip_info.h>',
    ['#include <esp_system.h>', '#include <esp_timer.h>'],
    'board.cc includes',
  );

  const boardAnchor = '    json += R"("board":)" + GetBoardJson();';
  const injection = [
    `    /* ${DEVICE_HEALTH_MARKER} */`,
    '    {',
    '        auto reset_reason = esp_reset_reason();',
    '        const char* reset_name = "unknown";',
    '        switch (reset_reason) {',
    '            case ESP_RST_POWERON: reset_name = "poweron"; break;',
    '            case ESP_RST_EXT: reset_name = "ext"; break;',
    '            case ESP_RST_SW: reset_name = "sw"; break;',
    '            case ESP_RST_PANIC: reset_name = "panic"; break;',
    '            case ESP_RST_INT_WDT: reset_name = "int_wdt"; break;',
    '            case ESP_RST_TASK_WDT: reset_name = "task_wdt"; break;',
    '            case ESP_RST_WDT: reset_name = "wdt"; break;',
    '            case ESP_RST_DEEPSLEEP: reset_name = "deepsleep"; break;',
    '            case ESP_RST_BROWNOUT: reset_name = "brownout"; break;',
    '            case ESP_RST_SDIO: reset_name = "sdio"; break;',
    '            default: break;',
    '        }',
    '        int64_t uptime_s = esp_timer_get_time() / 1000000;',
    '        json += R"("system":{"reset_reason":")" + std::string(reset_name) +',
    '                R"(","reset_reason_code":)" + std::to_string(static_cast<int>(reset_reason)) +',
    '                R"(,"uptime_s":)" + std::to_string(uptime_s) +',
    '                R"(,"free_heap":)" + std::to_string(SystemInfo::GetFreeHeapSize()) +',
    '                R"(,"min_free_heap":)" + std::to_string(SystemInfo::GetMinimumFreeHeapSize()) +',
    '                R"(},)";',
    '        int bat_level = 0;',
    '        bool bat_charging = false;',
    '        bool bat_discharging = false;',
    '        if (GetBatteryLevel(bat_level, bat_charging, bat_discharging)) {',
    '            json += R"("battery":{"level":)" + std::to_string(bat_level) +',
    '                    R"(,"charging":)" + std::string(bat_charging ? "true" : "false") +',
    '                    R"(,"discharging":)" + std::string(bat_discharging ? "true" : "false") +',
    '                    R"(},)";',
    '        }',
    '    }',
    '',
    boardAnchor,
  ].join('\n');

  next = replaceOnce(next, boardAnchor, injection, 'board.cc GetSystemInfoJson board anchor');
  return { source: next, changed: true };
}

export function patchWifiBoardStatusSource(source) {
  if (source.includes(DEVICE_HEALTH_MARKER)) {
    return { source, changed: false };
  }
  if (!source.includes('WifiBoard::GetDeviceStatusJson()')) {
    throw new Error('Unexpected wifi_board.cc: missing WifiBoard::GetDeviceStatusJson().');
  }

  let next = ensureIncludes(
    source,
    '#include <esp_log.h>',
    ['#include <esp_system.h>', '#include <esp_timer.h>'],
    'wifi_board.cc includes',
  );

  next = replaceOnce(
    next,
    '        cJSON_AddBoolToObject(battery, "charging", charging);',
    '        cJSON_AddBoolToObject(battery, "charging", charging);\n        cJSON_AddBoolToObject(battery, "discharging", discharging);',
    'wifi_board.cc battery charging anchor',
  );

  next = replaceOnce(
    next,
    '    cJSON_AddStringToObject(network, "signal", signal);',
    '    cJSON_AddStringToObject(network, "signal", signal);\n    cJSON_AddNumberToObject(network, "rssi", rssi);\n    cJSON_AddNumberToObject(network, "channel", wifi.GetChannel());',
    'wifi_board.cc network signal anchor',
  );

  const printAnchor = '    auto str = cJSON_PrintUnformatted(root);';
  const sysBlock = [
    `    /* ${DEVICE_HEALTH_MARKER} */`,
    '    {',
    '        auto reset_reason = esp_reset_reason();',
    '        const char* reset_name = "unknown";',
    '        switch (reset_reason) {',
    '            case ESP_RST_POWERON: reset_name = "poweron"; break;',
    '            case ESP_RST_EXT: reset_name = "ext"; break;',
    '            case ESP_RST_SW: reset_name = "sw"; break;',
    '            case ESP_RST_PANIC: reset_name = "panic"; break;',
    '            case ESP_RST_INT_WDT: reset_name = "int_wdt"; break;',
    '            case ESP_RST_TASK_WDT: reset_name = "task_wdt"; break;',
    '            case ESP_RST_WDT: reset_name = "wdt"; break;',
    '            case ESP_RST_DEEPSLEEP: reset_name = "deepsleep"; break;',
    '            case ESP_RST_BROWNOUT: reset_name = "brownout"; break;',
    '            case ESP_RST_SDIO: reset_name = "sdio"; break;',
    '            default: break;',
    '        }',
    '        auto sys = cJSON_CreateObject();',
    '        cJSON_AddStringToObject(sys, "reset_reason", reset_name);',
    '        cJSON_AddNumberToObject(sys, "reset_reason_code", static_cast<int>(reset_reason));',
    '        cJSON_AddNumberToObject(sys, "uptime_s", static_cast<double>(esp_timer_get_time() / 1000000));',
    '        cJSON_AddNumberToObject(sys, "free_heap", static_cast<double>(SystemInfo::GetFreeHeapSize()));',
    '        cJSON_AddNumberToObject(sys, "min_free_heap", static_cast<double>(SystemInfo::GetMinimumFreeHeapSize()));',
    '        cJSON_AddItemToObject(root, "system", sys);',
    '    }',
    '',
    printAnchor,
  ].join('\n');

  next = replaceOnce(next, printAnchor, sysBlock, 'wifi_board.cc cJSON_PrintUnformatted anchor');
  return { source: next, changed: true };
}

export function patchDeviceHealthFiles(firmwareDir) {
  const targets = [
    { rel: path.join('xiaozhi-esp32', 'main', 'boards', 'common', 'board.cc'), fn: patchBoardSystemInfoSource },
    { rel: path.join('xiaozhi-esp32', 'main', 'boards', 'common', 'wifi_board.cc'), fn: patchWifiBoardStatusSource },
  ];
  return targets.map(({ rel, fn }) => {
    const filePath = path.join(firmwareDir, rel);
    const before = fs.readFileSync(filePath, 'utf8');
    const { source: after, changed } = fn(before);
    if (changed) fs.writeFileSync(filePath, after, 'utf8');
    return { filePath, changed };
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const firmwareDir = process.argv[2] ? path.resolve(process.argv[2]) : process.cwd();
  const results = patchDeviceHealthFiles(firmwareDir);
  for (const r of results) {
    console.log(`${r.changed ? 'Patched' : 'Already patched'} ${r.filePath}`);
  }
}

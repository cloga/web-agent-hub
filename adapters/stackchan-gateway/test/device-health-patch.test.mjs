import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEVICE_HEALTH_MARKER,
  patchBoardSystemInfoSource,
  patchWifiBoardStatusSource,
  patchDeviceHealthFiles,
} from '../scripts/patch-firmware-device-health.mjs';

const UPSTREAM_BOARD_CC = `#include "board.h"
#include "assets/lang_config.h"
#include "display/display.h"
#include "settings.h"
#include "system_info.h"

#include <esp_chip_info.h>
#include <esp_log.h>
#include <esp_ota_ops.h>
#include <esp_random.h>

#define TAG "Board"

std::string Board::GetSystemInfoJson() {
    std::string json = R"({"version":2,)";
    json += R"("ota":{"label":"ota_0"},)";
    json += R"("display":{"monochrome":false,"width":320,"height":240},)";

    json += R"("board":)" + GetBoardJson();

    // Close the JSON object
    json += R"(})";
    return json;
}
`;

const UPSTREAM_WIFI_BOARD_CC = `#include "wifi_board.h"
#include "display.h"
#include "application.h"
#include "system_info.h"
#include <esp_log.h>
#include <esp_mac.h>
#include <wifi_manager.h>

std::string WifiBoard::GetDeviceStatusJson() {
    auto& board = Board::GetInstance();
    auto root = cJSON_CreateObject();

    // Battery
    int level = 0;
    bool charging = false, discharging = false;
    if (board.GetBatteryLevel(level, charging, discharging)) {
        auto battery = cJSON_CreateObject();
        cJSON_AddNumberToObject(battery, "level", level);
        cJSON_AddBoolToObject(battery, "charging", charging);
        cJSON_AddItemToObject(root, "battery", battery);
    }

    // Network
    auto& wifi = WifiManager::GetInstance();
    auto network = cJSON_CreateObject();
    cJSON_AddStringToObject(network, "type", "wifi");
    cJSON_AddStringToObject(network, "ssid", wifi.GetSsid().c_str());
    int rssi = wifi.GetRssi();
    const char* signal = rssi >= -60 ? "strong" : (rssi >= -70 ? "medium" : "weak");
    cJSON_AddStringToObject(network, "signal", signal);
    cJSON_AddItemToObject(root, "network", network);

    // Chip temperature
    float temp = 0.0f;
    if (board.GetTemperature(temp)) {
        auto chip = cJSON_CreateObject();
        cJSON_AddNumberToObject(chip, "temperature", temp);
        cJSON_AddItemToObject(root, "chip", chip);
    }

    auto str = cJSON_PrintUnformatted(root);
    std::string result(str);
    cJSON_free(str);
    cJSON_Delete(root);
    return result;
}
`;

function countBraces(code) {
  let depth = 0;
  for (const ch of code) {
    if (ch === '{') depth += 1;
    else if (ch === '}') depth -= 1;
  }
  return depth;
}

test('patchBoardSystemInfoSource injects esp_reset_reason, uptime_s, heap, and battery into GetSystemInfoJson idempotently', () => {
  const first = patchBoardSystemInfoSource(UPSTREAM_BOARD_CC);
  assert.equal(first.changed, true);
  assert.ok(first.source.includes(`/* ${DEVICE_HEALTH_MARKER} */`));
  assert.ok(first.source.includes('#include <esp_system.h>'));
  assert.ok(first.source.includes('#include <esp_timer.h>'));
  assert.ok(first.source.includes('esp_reset_reason()'));
  assert.ok(first.source.includes('ESP_RST_BROWNOUT'));
  assert.ok(first.source.includes('"reset_reason"'));
  assert.ok(first.source.includes('"reset_reason_code"'));
  assert.ok(first.source.includes('"uptime_s"'));
  assert.ok(first.source.includes('"free_heap"'));
  assert.ok(first.source.includes('"min_free_heap"'));
  assert.ok(first.source.includes('GetBatteryLevel(bat_level, bat_charging, bat_discharging)'));
  assert.ok(first.source.includes('"battery"'));
  assert.equal(countBraces(first.source), 0);

  const second = patchBoardSystemInfoSource(first.source);
  assert.equal(second.changed, false);
  assert.equal(second.source, first.source);
});

test('patchWifiBoardStatusSource injects numeric rssi, channel, battery.discharging, and system reset_reason/uptime/heap idempotently', () => {
  const first = patchWifiBoardStatusSource(UPSTREAM_WIFI_BOARD_CC);
  assert.equal(first.changed, true);
  assert.ok(first.source.includes(`/* ${DEVICE_HEALTH_MARKER} */`));
  assert.ok(first.source.includes('#include <esp_system.h>'));
  assert.ok(first.source.includes('#include <esp_timer.h>'));
  assert.ok(first.source.includes('cJSON_AddBoolToObject(battery, "discharging", discharging)'));
  assert.ok(first.source.includes('cJSON_AddNumberToObject(network, "rssi", rssi)'));
  assert.ok(first.source.includes('cJSON_AddNumberToObject(network, "channel", wifi.GetChannel())'));
  assert.ok(first.source.includes('esp_reset_reason()'));
  assert.ok(first.source.includes('cJSON_AddStringToObject(sys, "reset_reason"'));
  assert.ok(first.source.includes('cJSON_AddNumberToObject(sys, "reset_reason_code"'));
  assert.ok(first.source.includes('cJSON_AddNumberToObject(sys, "uptime_s"'));
  assert.ok(first.source.includes('cJSON_AddItemToObject(root, "system", sys)'));
  assert.equal(countBraces(first.source), 0);

  const second = patchWifiBoardStatusSource(first.source);
  assert.equal(second.changed, false);
  assert.equal(second.source, first.source);
});

test('patchDeviceHealthFiles patches xiaozhi-esp32 board.cc and wifi_board.cc on disk idempotently', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stackchan-dev-health-patch-'));
  try {
    const commonDir = path.join(tmp, 'xiaozhi-esp32', 'main', 'boards', 'common');
    fs.mkdirSync(commonDir, { recursive: true });
    fs.writeFileSync(path.join(commonDir, 'board.cc'), UPSTREAM_BOARD_CC, 'utf8');
    fs.writeFileSync(path.join(commonDir, 'wifi_board.cc'), UPSTREAM_WIFI_BOARD_CC, 'utf8');

    const r1 = patchDeviceHealthFiles(tmp);
    assert.equal(r1.length, 2);
    assert.equal(r1.every((item) => item.changed === true), true);

    const r2 = patchDeviceHealthFiles(tmp);
    assert.equal(r2.every((item) => item.changed === false), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('build-stackchan-firmware.yml wires enable_device_health and STACKCHAN_DEVICE_HEALTH_PATCHED without L3 keywords', () => {
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const wfPath = path.resolve(testDir, '../../../.github/workflows/build-stackchan-firmware.yml');
  const wf = fs.readFileSync(wfPath, 'utf8');
  assert.match(wf, /enable_device_health:/);
  assert.match(wf, /ENABLE_DEVICE_HEALTH:\s*\$\{\{\s*github\.event\.inputs\.enable_device_health\s*\}\}/);
  assert.ok(wf.includes(DEVICE_HEALTH_MARKER));
  assert.ok(wf.includes('xiaozhi-esp32/main/boards/common/board.cc'));
  assert.ok(wf.includes('xiaozhi-esp32/main/boards/common/wifi_board.cc'));
  assert.ok(wf.includes('ESP_RST_BROWNOUT'));
  assert.ok(wf.includes('cJSON_AddNumberToObject(network, "rssi", rssi)'));
  const stepStart = wf.indexOf('- name: Apply optional device health telemetry patch');
  const stepEnd = wf.indexOf('- name: Write sdkconfig.defaults.local', stepStart);
  assert.ok(stepStart > 0 && stepEnd > stepStart, 'device health patch step must precede sdkconfig step');
  const stepBody = wf.slice(stepStart, stepEnd);
  assert.equal(stepBody.includes('permissions:'), false);
  assert.equal(stepBody.includes('secrets.'), false);
  assert.equal(stepBody.includes('pull_request_target'), false);
});

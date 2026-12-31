import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  DEVICE_HEALTH_MARKER,
  patchBoardSystemInfoSource,
  patchWifiBoardStatusSource,
  patchDeviceHealthFiles,
} from '../scripts/patch-firmware-device-health.mjs';
import { patchStackChanBoardSource } from '../scripts/patch-firmware-power-off.mjs';

// Anchors from xiaozhi-esp32 v2.5.2 and m5stack/StackChan 5832c481.
const UPSTREAM_BOARD_H = `class Board {
public:
    static Board& GetInstance();
    bool GetTemperature(float&);
    std::string GetBoardJson();
    virtual const char* GetNetworkStateIcon() = 0;
    virtual bool GetBatteryLevel(int &level, bool& charging, bool& discharging);
    virtual std::string GetSystemInfoJson();
};
`;

const UPSTREAM_STACKCHAN_CC = `class Pmic : public Axp2101 {
public:
    esp_err_t TryReadBatteryLevel(int& level)
    {
        return ESP_OK;
    }
};

class M5StackCoreS3Board : public WifiBoard {
private:
    static constexpr int kPowerSaveSleepDelaySeconds  = 300;
    static constexpr int kPowerStatePollIntervalMs    = 1000;

    std::mutex power_state_mutex_;
    PowerState power_state_;
    Pmic* pmic_;
    i2c_master_bus_handle_t i2c_bus_;
    PowerSaveTimer* power_save_timer_;
    hal_bridge::Config xiaozhi_config_;
    int64_t last_power_state_check_ms_;
    void RefreshPowerState();
    Display* GetDisplay();
    Backlight* GetBacklight();

    void PollPowerSaveState()
    {
        const int64_t now_ms = esp_timer_get_time() / 1000;
        if (last_power_state_check_ms_ != 0 && (now_ms - last_power_state_check_ms_) < kPowerStatePollIntervalMs) {
            return;
        }
        last_power_state_check_ms_ = now_ms;
        RefreshPowerState();
    }

    void InitializePowerSaveTimer()
    {
        xiaozhi_config_ = hal_bridge::get_xiaozhi_config();

        const int seconds_to_shutdown = xiaozhi_config_.idleShutdownTimeSeconds > 0
                                            ? static_cast<int>(xiaozhi_config_.idleShutdownTimeSeconds)
                                            : -1;
        const int seconds_to_sleep    = seconds_to_shutdown == -1
                                            ? kPowerSaveSleepDelaySeconds
                                            : std::min(kPowerSaveSleepDelaySeconds, seconds_to_shutdown);

        ESP_LOGI(TAG, "Init power save timer: sleep=%d s, shutdown=%d s, allow_shutdown_when_charging=%d",
                 seconds_to_sleep, seconds_to_shutdown, xiaozhi_config_.allowShutdownWhenCharging);

        power_save_timer_ = new PowerSaveTimer(-1, seconds_to_sleep, seconds_to_shutdown);
        power_save_timer_->OnEnterSleepMode([this]() {
            GetDisplay()->SetPowerSaveMode(true);
            // GetBacklight()->SetBrightness(10);
        });
        power_save_timer_->OnExitSleepMode([this]() {
            GetDisplay()->SetPowerSaveMode(false);
            GetBacklight()->RestoreBrightness();
        });
        power_save_timer_->OnShutdownRequest([this]() { pmic_->PowerOff(); });
        RefreshPowerState();
    }

public:
    virtual bool GetBatteryLevel(int& level, bool& charging, bool& discharging) override
    {
        return true;
    }

    i2c_master_bus_handle_t GetI2cBus()
    {
        return i2c_bus_;
    }
};

DECLARE_BOARD(M5StackCoreS3Board);
`;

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

function compilePatchedSource(t, dir, sources) {
  const stub = `#include <cstdint>
#include <mutex>
#include <string>
enum { ESP_OK, ESP_RST_POWERON, ESP_RST_EXT, ESP_RST_SW, ESP_RST_PANIC, ESP_RST_INT_WDT,
       ESP_RST_TASK_WDT, ESP_RST_WDT, ESP_RST_DEEPSLEEP, ESP_RST_BROWNOUT, ESP_RST_SDIO };
int esp_reset_reason();
int64_t esp_timer_get_time();
using esp_err_t = int;
struct SystemInfo { static int GetFreeHeapSize(); static int GetMinimumFreeHeapSize(); };
struct WifiManager {
    static WifiManager& GetInstance();
    std::string GetSsid();
    int GetRssi();
    int GetChannel();
};
struct cJSON;
cJSON* cJSON_CreateObject();
void cJSON_AddBoolToObject(cJSON*, const char*, bool);
void cJSON_AddNumberToObject(cJSON*, const char*, double);
void cJSON_AddStringToObject(cJSON*, const char*, const char*);
void cJSON_AddItemToObject(cJSON*, const char*, cJSON*);
char* cJSON_PrintUnformatted(cJSON*);
void cJSON_free(void*);
void cJSON_Delete(cJSON*);
struct Axp2101 { esp_err_t TryReadRegs(uint8_t, uint8_t*, size_t); void PowerOff(); };
struct Display { void SetPowerSaveMode(bool); };
struct Backlight { void RestoreBrightness(); };
struct PowerSaveTimer {
    PowerSaveTimer(int, int, int);
    template<class F> void OnEnterSleepMode(F) {}
    template<class F> void OnExitSleepMode(F) {}
};
struct PowerState {};
using i2c_master_bus_handle_t = void*;
namespace hal_bridge { struct Config { bool allowShutdownWhenCharging; }; Config get_xiaozhi_config(); void board_power_off(int); }
struct Application { static Application& GetInstance(); template<class F> void Schedule(F) {} };
#define ESP_LOGI(...)
#define ESP_LOGW(...)
#define DECLARE_BOARD(...)
#define pdMS_TO_TICKS(x) (x)
void vTaskDelay(int);
`;
  const [header, board, wifi, stackchan] = sources;
  const source = path.join(dir, 'patched.cpp');
  fs.writeFileSync(source, [stub, header,
    'class WifiBoard : public Board { public: std::string GetDeviceStatusJson(); };',
    board, wifi, stackchan,
  ].join('\n').replace(/^#include "(.*)"\s*$|^#include <esp_.*>\s*$/gm, '').replace(/^#include <wifi_manager\.h>$/m, ''));
  const compiler = process.env.CXX || (process.platform === 'win32' ? 'cl' : 'c++');
  const args = /(?:^|[\\/])cl(?:\.exe)?$/i.test(compiler)
    ? ['/nologo', '/std:c++20', '/Zs', source]
    : ['-std=c++20', '-fsyntax-only', source];
  const result = spawnSync(compiler, args, { encoding: 'utf8' });
  if (result.error?.code === 'ENOENT' && !process.env.CXX && process.platform === 'win32') {
    return t.skip('Run from a Visual Studio developer shell or set CXX');
  }
  assert.ifError(result.error);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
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
  assert.match(first.source, /GetBatteryPowerTelemetry\(\)[\s\S]*"vbus_good"[\s\S]*"voltage_mv"/);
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
  assert.match(first.source, /board\.GetBatteryPowerTelemetry\(\)[\s\S]*cJSON_AddBoolToObject\(battery, "vbus_good"[\s\S]*cJSON_AddNumberToObject\(battery, "voltage_mv"/);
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

test('power telemetry patches the upstream board and both serializers, composing with explicit power-off', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stackchan-dev-health-patch-'));
  try {
    const commonDir = path.join(tmp, 'xiaozhi-esp32', 'main', 'boards', 'common');
    const stackchanPath = path.join(tmp, 'main', 'hal', 'board', 'stackchan.cc');
    fs.mkdirSync(commonDir, { recursive: true });
    fs.mkdirSync(path.dirname(stackchanPath), { recursive: true });
    fs.writeFileSync(path.join(commonDir, 'board.h'), UPSTREAM_BOARD_H, 'utf8');
    fs.writeFileSync(path.join(commonDir, 'board.cc'), UPSTREAM_BOARD_CC, 'utf8');
    fs.writeFileSync(path.join(commonDir, 'wifi_board.cc'), UPSTREAM_WIFI_BOARD_CC, 'utf8');
    const powerOff = patchStackChanBoardSource(UPSTREAM_STACKCHAN_CC);
    fs.writeFileSync(stackchanPath, powerOff.source, 'utf8');

    const r1 = patchDeviceHealthFiles(tmp);
    assert.equal(r1.length, 4);
    assert.equal(r1.every((item) => item.changed === true), true);
    const header = fs.readFileSync(path.join(commonDir, 'board.h'), 'utf8');
    assert.match(header, /virtual BatteryPowerTelemetry GetBatteryPowerTelemetry\(\) \{ return \{\}; \}/);
    const patched = fs.readFileSync(stackchanPath, 'utf8');
    assert.match(patched, /TryReadRegs\(0x00, &status, 1\)/);
    assert.match(patched, /status & 0x20/);
    assert.match(patched, /TryReadRegs\(0x34, voltage, sizeof\(voltage\)\)/);
    assert.match(patched, /voltage\[0\] & 0x1F/);
    assert.match(patched, /PollPowerSaveState\(\)[\s\S]*pmic_->ReadBatteryPowerTelemetry\(\)/);
    assert.match(patched, /hal_bridge::board_power_off[\s\S]*board\.PowerOff\(\)/);
    assert.equal(patchStackChanBoardSource(patched).changed, false);
    assert.equal(countBraces(patched), 0);

    await t.test('generated C++ compiles against the upstream interfaces', (syntax) => {
      compilePatchedSource(syntax, tmp, [
        header,
        fs.readFileSync(path.join(commonDir, 'board.cc'), 'utf8'),
        fs.readFileSync(path.join(commonDir, 'wifi_board.cc'), 'utf8'),
        patched,
      ]);
    });

    const r2 = patchDeviceHealthFiles(tmp);
    assert.equal(r2.every((item) => item.changed === false), true);

    fs.writeFileSync(stackchanPath, UPSTREAM_STACKCHAN_CC, 'utf8');
    patchDeviceHealthFiles(tmp);
    assert.equal(patchStackChanBoardSource(fs.readFileSync(stackchanPath, 'utf8')).source, patched);

    fs.writeFileSync(stackchanPath, UPSTREAM_STACKCHAN_CC.replace('TryReadBatteryLevel', 'UnexpectedBatteryRead'));
    fs.writeFileSync(path.join(commonDir, 'board.cc'), UPSTREAM_BOARD_CC);
    assert.throws(() => patchDeviceHealthFiles(tmp), /stackchan\.cc.*TryReadBatteryLevel/);
    assert.equal(fs.readFileSync(path.join(commonDir, 'board.cc'), 'utf8'), UPSTREAM_BOARD_CC);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('v1 marker does not skip power telemetry or duplicate existing reset and discharging fields', () => {
  const legacyBoard = UPSTREAM_BOARD_CC.replace(
    '    json += R"("board":)" + GetBoardJson();',
    `    /* ${DEVICE_HEALTH_MARKER} */
    {
        if (GetBatteryLevel(bat_level, bat_charging, bat_discharging)) {
            json += R"("battery":{"level":)" + std::to_string(bat_level) +
                    R"(,"charging":)" + std::string(bat_charging ? "true" : "false") +
                    R"(,"discharging":)" + std::string(bat_discharging ? "true" : "false") +
                    R"(},)";
        }
    }
    json += R"("board":)" + GetBoardJson();`,
  );
  const legacyWifi = UPSTREAM_WIFI_BOARD_CC.replace(
    '        cJSON_AddItemToObject(root, "battery", battery);',
    '        cJSON_AddBoolToObject(battery, "discharging", discharging);\n        cJSON_AddItemToObject(root, "battery", battery);',
  ).replace('    auto str =', `    /* ${DEVICE_HEALTH_MARKER} */\n    auto str =`);
  for (const [patch, legacy] of [[patchBoardSystemInfoSource, legacyBoard], [patchWifiBoardStatusSource, legacyWifi]]) {
    const first = patch(legacy);
    assert.equal(first.changed, true);
    assert.match(first.source, /"vbus_good"/);
    assert.equal(first.source.match(/"discharging"/g)?.length, 1);
    assert.equal(first.source.split(DEVICE_HEALTH_MARKER).length, 2);
    assert.deepEqual(patch(first.source), { changed: false, source: first.source });
    assert.throws(() => patch(legacy.replaceAll('"discharging"', '"renamed"')), /anchor/i);
  }
});

test('build-stackchan-firmware.yml wires enable_device_health and invokes patch-firmware-device-health.mjs without L3 keywords', () => {
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const wfPath = path.resolve(testDir, '../../../.github/workflows/build-stackchan-firmware.yml');
  const wf = fs.readFileSync(wfPath, 'utf8');
  assert.match(wf, /enable_device_health:/);
  assert.match(wf, /ENABLE_DEVICE_HEALTH:\s*\$\{\{\s*github\.event\.inputs\.enable_device_health\s*\}\}/);
  const stepStart = wf.indexOf('- name: Apply optional device health telemetry patch');
  const stepEnd = wf.indexOf('- name: Write sdkconfig.defaults.local', stepStart);
  assert.ok(stepStart > 0 && stepEnd > stepStart, 'device health patch step must precede sdkconfig step');
  const stepBody = wf.slice(stepStart, stepEnd);
  assert.ok(
    stepBody.includes('node "$GITHUB_WORKSPACE/adapters/stackchan-gateway/scripts/patch-firmware-device-health.mjs" /tmp/stackchan/firmware'),
    'workflow must delegate to SSOT patch-firmware-device-health.mjs',
  );
  assert.equal(stepBody.includes('permissions:'), false);
  assert.equal(stepBody.includes('secrets.'), false);
  assert.equal(stepBody.includes('pull_request_target'), false);
});

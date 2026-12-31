import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  POWER_OFF_MARKER,
  patchHalBridgeHeader,
  patchStackChanBoardSource,
  patchHalMcpPowerOffSource,
  patchPowerOffFiles,
} from '../scripts/patch-firmware-power-off.mjs';
import { patchHalMcpSource } from '../scripts/patch-firmware-werewolf-hud.mjs';
import { patchHalMcpCameraStreamSource } from '../scripts/patch-firmware-camera-stream.mjs';

const UPSTREAM_HAL_BRIDGE_H = `#pragma once
#include <cstdint>
#include <string_view>

namespace hal_bridge {

void board_set_speaker_volume(uint8_t volume, bool permanent = false);
uint8_t board_get_speaker_volume();

void app_play_sound(const std::string_view& sound);

}  // namespace hal_bridge
`;

const UPSTREAM_STACKCHAN_CC = `#include "wifi_board.h"
#include "application.h"
#include "axp2101.h"
#include "hal_bridge.h"

#define TAG "M5Stack-StackChan-Board"

class M5StackCoreS3Board : public WifiBoard {
private:
    i2c_master_bus_handle_t i2c_bus_;
    Pmic* pmic_ = nullptr;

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
        power_save_timer_->OnEnterSleepMode([this]() { GetDisplay()->SetPowerSaveMode(true); });
        power_save_timer_->OnExitSleepMode([this]() { GetDisplay()->SetPowerSaveMode(false); });
        power_save_timer_->OnShutdownRequest([this]() { pmic_->PowerOff(); });
        RefreshPowerState();
    }

public:
    i2c_master_bus_handle_t GetI2cBus()
    {
        return i2c_bus_;
    }
};

DECLARE_BOARD(M5StackCoreS3Board);

i2c_master_bus_handle_t hal_bridge::board_get_i2c_bus()
{
    auto& board = (M5StackCoreS3Board&)Board::GetInstance();
    return board.GetI2cBus();
}
`;

const UPSTREAM_HAL_MCP = `#include "hal.h"
#include <mooncake_log.h>
#include <mcp_server.h>
#include <stackchan/stackchan.h>

static const std::string_view _tag = "HAL-MCP";

void Hal::xiaozhi_mcp_init()
{
    auto& mcp_server = McpServer::GetInstance();
    mcp_server.AddTool("self.robot.stop_reminder", "Stop a reminder by ID.",
                       PropertyList({Property("id", kPropertyTypeInteger, -1)}),
                       [this](const PropertyList& properties) -> ReturnValue {
                           return true;
                       });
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

test('patchHalBridgeHeader declares board_power_off idempotently', () => {
  const first = patchHalBridgeHeader(UPSTREAM_HAL_BRIDGE_H);
  assert.equal(first.changed, true);
  assert.ok(first.source.includes(`/* ${POWER_OFF_MARKER} */`));
  assert.ok(first.source.includes('uint8_t board_get_speaker_volume();\n/* STACKCHAN_POWER_OFF_PATCHED */\nvoid board_power_off(int delay_ms = 1000);'));
  assert.equal(countBraces(first.source), 0);

  const second = patchHalBridgeHeader(first.source);
  assert.equal(second.changed, false);
  assert.equal(second.source, first.source);
});

test('patchStackChanBoardSource adds PowerOff() and scheduled hal_bridge::board_power_off() idempotently', () => {
  const first = patchStackChanBoardSource(UPSTREAM_STACKCHAN_CC);
  assert.equal(first.changed, true);
  assert.ok(first.source.includes(`/* ${POWER_OFF_MARKER} */`));
  assert.ok(first.source.includes('void PowerOff()'));
  assert.ok(first.source.includes('if (pmic_ != nullptr) {\n            pmic_->PowerOff();\n        }'));
  assert.ok(first.source.includes('void hal_bridge::board_power_off(int delay_ms)'));
  assert.ok(first.source.includes('int clamped_ms = delay_ms < 0 ? 0 : (delay_ms > 10000 ? 10000 : delay_ms);'));
  assert.ok(first.source.includes('app.Schedule([clamped_ms]() {'));
  assert.ok(first.source.includes('vTaskDelay(pdMS_TO_TICKS(clamped_ms));'));
  assert.ok(first.source.includes('board.PowerOff();'));
  assert.ok(
    first.source.indexOf('DECLARE_BOARD(M5StackCoreS3Board);') < first.source.indexOf('void hal_bridge::board_power_off(int delay_ms)'),
    'board_power_off definition must appear below DECLARE_BOARD(M5StackCoreS3Board);',
  );
  assert.equal(countBraces(first.source), 0);

  const second = patchStackChanBoardSource(first.source);
  assert.equal(second.changed, false);
  assert.equal(second.source, first.source);
});

test('idle hard shutdown is disabled even if explicit MCP power-off was already installed', () => {
  const legacy = `${UPSTREAM_STACKCHAN_CC}\n/* ${POWER_OFF_MARKER} */\n`;
  const first = patchStackChanBoardSource(legacy);
  assert.equal(first.changed, true);
  assert.match(first.source, /new PowerSaveTimer\(-1, kPowerSaveSleepDelaySeconds, -1\)/);
  assert.match(first.source, /ESP_LOGI\(TAG, ".*idle shutdown disabled/i);
  assert.doesNotMatch(first.source, /OnShutdownRequest|idleShutdownTimeSeconds/);
  assert.match(first.source, /OnEnterSleepMode[\s\S]*SetPowerSaveMode\(true\)/);
  assert.match(first.source, /OnExitSleepMode[\s\S]*SetPowerSaveMode\(false\)/);
  assert.deepEqual(patchStackChanBoardSource(first.source), { changed: false, source: first.source });
  assert.throws(() => patchStackChanBoardSource(legacy.replace('OnShutdownRequest', 'UnexpectedShutdown')), /OnShutdownRequest/);
});

test('patchHalMcpPowerOffSource includes hal_bridge.h and registers self.system.power_off idempotently', () => {
  const first = patchHalMcpPowerOffSource(UPSTREAM_HAL_MCP);
  assert.equal(first.changed, true);
  assert.ok(first.source.includes(`/* ${POWER_OFF_MARKER} */`));
  assert.ok(first.source.includes('#include "hal.h"\n#include "board/hal_bridge.h"'));
  assert.ok(first.source.includes('"self.system.power_off"'));
  assert.ok(first.source.includes('Property("delay_ms", kPropertyTypeInteger, 1000, 0, 10000)'));
  assert.ok(first.source.includes('hal_bridge::board_power_off(delay_ms);'));
  assert.equal(countBraces(first.source), 0);

  const second = patchHalMcpPowerOffSource(first.source);
  assert.equal(second.changed, false);
  assert.equal(second.source, first.source);
});

test('patchHalMcpPowerOffSource composes cleanly with werewolf HUD and camera stream patches in both orders', () => {
  const orders = [
    ['werewolf-camera-poweroff', [patchHalMcpSource, patchHalMcpCameraStreamSource, patchHalMcpPowerOffSource]],
    ['poweroff-camera-werewolf', [patchHalMcpPowerOffSource, patchHalMcpCameraStreamSource, patchHalMcpSource]],
    ['poweroff-werewolf-camera', [patchHalMcpPowerOffSource, patchHalMcpSource, patchHalMcpCameraStreamSource]],
    ['camera-poweroff-werewolf', [patchHalMcpCameraStreamSource, patchHalMcpPowerOffSource, patchHalMcpSource]],
  ];

  for (const [label, pipeline] of orders) {
    let src = UPSTREAM_HAL_MCP;
    for (const fn of pipeline) {
      const res = fn(src);
      assert.equal(res.changed, true, `${label}: expected first pass to change source`);
      src = res.source;
    }

    const includeMatches = src.match(/#include "board\/hal_bridge\.h"/g) || [];
    assert.equal(includeMatches.length, 1, `${label}: hal_bridge.h must be included exactly once`);
    assert.ok(src.includes('"self.screen.set_werewolf_hud"'), `${label}: missing werewolf HUD tool`);
    assert.ok(src.includes('"self.camera.set_stream"'), `${label}: missing camera stream tool`);
    assert.ok(src.includes('"self.system.power_off"'), `${label}: missing power_off tool`);
    assert.equal(countBraces(src), 0, `${label}: braces must remain balanced`);

    for (const fn of pipeline) {
      const rerun = fn(src);
      assert.equal(rerun.changed, false, `${label}: expected second pass to be idempotent`);
      assert.equal(rerun.source, src);
    }
  }
});

test('patchPowerOffFiles patches all 3 firmware files on disk idempotently and throws on unexpected inputs', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stackchan-power-off-patch-'));
  try {
    const boardDir = path.join(tmpDir, 'main', 'hal', 'board');
    fs.mkdirSync(boardDir, { recursive: true });
    fs.writeFileSync(path.join(boardDir, 'hal_bridge.h'), UPSTREAM_HAL_BRIDGE_H, 'utf8');
    fs.writeFileSync(path.join(boardDir, 'stackchan.cc'), UPSTREAM_STACKCHAN_CC, 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'main', 'hal', 'hal_mcp.cpp'), UPSTREAM_HAL_MCP, 'utf8');

    const run1 = patchPowerOffFiles(tmpDir);
    assert.equal(run1.length, 3);
    assert.ok(run1.every((r) => r.changed === true));

    const run2 = patchPowerOffFiles(tmpDir);
    assert.equal(run2.length, 3);
    assert.ok(run2.every((r) => r.changed === false));

    const patchedHeader = fs.readFileSync(path.join(boardDir, 'hal_bridge.h'), 'utf8');
    const patchedBoard = fs.readFileSync(path.join(boardDir, 'stackchan.cc'), 'utf8');
    const patchedMcp = fs.readFileSync(path.join(tmpDir, 'main', 'hal', 'hal_mcp.cpp'), 'utf8');
    assert.ok(patchedHeader.includes(POWER_OFF_MARKER));
    assert.ok(patchedBoard.includes(POWER_OFF_MARKER));
    assert.ok(patchedMcp.includes(POWER_OFF_MARKER));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  assert.throws(() => patchHalBridgeHeader('int x;'), /missing namespace hal_bridge/);
  assert.throws(() => patchHalBridgeHeader('namespace hal_bridge {}'), /Could not locate board_get_speaker_volume/);
  assert.throws(() => patchStackChanBoardSource('int x;'), /missing class M5StackCoreS3Board/);
  assert.throws(
    () => patchStackChanBoardSource('class M5StackCoreS3Board {};'),
    /missing DECLARE_BOARD\(M5StackCoreS3Board\)/,
  );
  assert.throws(
    () => patchStackChanBoardSource(UPSTREAM_STACKCHAN_CC.replace('GetI2cBus', 'UnexpectedI2cAccessor')),
    /Could not locate GetI2cBus\(\)/,
  );
  assert.throws(() => patchHalMcpPowerOffSource('int x;'), /missing Hal::xiaozhi_mcp_init/);
  assert.throws(() => patchPowerOffFiles(path.join(os.tmpdir(), 'nonexistent-stackchan-fw-dir-1177')), /Required firmware file not found/);
});

test('build-stackchan-firmware.yml wires enable_power_off and invokes patch-firmware-power-off.mjs without L3 keywords', () => {
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const wfPath = path.resolve(testDir, '../../../.github/workflows/build-stackchan-firmware.yml');
  const wfText = fs.readFileSync(wfPath, 'utf8');

  assert.match(wfText, /enable_power_off:/);
  assert.match(wfText, /ENABLE_POWER_OFF:\s*\$\{\{\s*github\.event\.inputs\.enable_power_off\s*\}\}/);
  assert.ok(wfText.includes('Apply optional MCP power-off patch'));
  const stepStart = wfText.indexOf('- name: Apply optional MCP power-off patch');
  assert.ok(stepStart >= 0, 'Expected Apply optional MCP power-off patch step');
  const nextStep = wfText.indexOf('\n      - name:', stepStart + 1);
  const stepBlock = nextStep >= 0 ? wfText.slice(stepStart, nextStep) : wfText.slice(stepStart);
  assert.ok(
    stepBlock.includes('node "$GITHUB_WORKSPACE/adapters/stackchan-gateway/scripts/patch-firmware-power-off.mjs" /tmp/stackchan/firmware'),
    'workflow must delegate to SSOT patch-firmware-power-off.mjs',
  );
  assert.equal(stepBlock.includes('secrets.'), false);
  assert.equal(stepBlock.includes('permissions:'), false);
  assert.equal(stepBlock.includes('pull_request_target'), false);
});

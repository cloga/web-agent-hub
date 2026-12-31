#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const POWER_OFF_MARKER = 'STACKCHAN_POWER_OFF_PATCHED';
const IDLE_SHUTDOWN_MARKER = 'STACKCHAN_IDLE_SHUTDOWN_DISABLED';

const IDLE_SHUTDOWN_TIMER = `        const int seconds_to_shutdown = xiaozhi_config_.idleShutdownTimeSeconds > 0
                                            ? static_cast<int>(xiaozhi_config_.idleShutdownTimeSeconds)
                                            : -1;
        const int seconds_to_sleep    = seconds_to_shutdown == -1
                                            ? kPowerSaveSleepDelaySeconds
                                            : std::min(kPowerSaveSleepDelaySeconds, seconds_to_shutdown);

        ESP_LOGI(TAG, "Init power save timer: sleep=%d s, shutdown=%d s, allow_shutdown_when_charging=%d",
                 seconds_to_sleep, seconds_to_shutdown, xiaozhi_config_.allowShutdownWhenCharging);

        power_save_timer_ = new PowerSaveTimer(-1, seconds_to_sleep, seconds_to_shutdown);`;

const DISPLAY_ONLY_TIMER = `        /* ${IDLE_SHUTDOWN_MARKER} */
        ESP_LOGI(TAG, "Init power save timer: idle shutdown disabled, display sleep=%d s, allow sleep when charging=%d",
                 kPowerSaveSleepDelaySeconds, xiaozhi_config_.allowShutdownWhenCharging);

        power_save_timer_ = new PowerSaveTimer(-1, kPowerSaveSleepDelaySeconds, -1);`;

const HAL_BRIDGE_HEADER_DECL = `uint8_t board_get_speaker_volume();
/* ${POWER_OFF_MARKER} */
void board_power_off(int delay_ms = 1000);`;

const BOARD_GET_I2C_ANCHOR = `    i2c_master_bus_handle_t GetI2cBus()
    {
        return i2c_bus_;
    }
};`;

const BOARD_POWER_OFF_METHOD = `    i2c_master_bus_handle_t GetI2cBus()
    {
        return i2c_bus_;
    }

    void PowerOff()
    {
        if (pmic_ != nullptr) {
            pmic_->PowerOff();
        }
    }
};`;

const BOARD_POWER_OFF_BRIDGE_IMPL = `
/* ${POWER_OFF_MARKER} */
void hal_bridge::board_power_off(int delay_ms)
{
    int clamped_ms = delay_ms < 0 ? 0 : (delay_ms > 10000 ? 10000 : delay_ms);
    auto& app      = Application::GetInstance();
    app.Schedule([clamped_ms]() {
        ESP_LOGW(TAG, "Powering off via MCP request (delay=%d ms)", clamped_ms);
        if (clamped_ms > 0) {
            vTaskDelay(pdMS_TO_TICKS(clamped_ms));
        }
        auto& board = (M5StackCoreS3Board&)Board::GetInstance();
        board.PowerOff();
    });
}
`;

const HAL_MCP_POWER_OFF_TOOL = `
    /* ${POWER_OFF_MARKER} */
    mclog::tagInfo(_tag, "add system.power_off tool");
    mcp_server.AddTool(
        "self.system.power_off",
        "Power off the StackChan device via AXP2101 PMIC after a brief delay so the MCP response is delivered.",
        PropertyList({Property("delay_ms", kPropertyTypeInteger, 1000, 0, 10000)}),
        [](const PropertyList& properties) -> ReturnValue {
            int delay_ms = properties["delay_ms"].value<int>();
            mclog::tagWarn(_tag, "power_off requested via MCP (delay_ms={})", delay_ms);
            hal_bridge::board_power_off(delay_ms);
            return true;
        });
}`;

function replaceOnce(text, pattern, replacement, label) {
  if (!text.includes(pattern)) {
    throw new Error(`Could not locate ${label}.`);
  }
  return text.replace(pattern, replacement);
}

export function patchHalBridgeHeader(source) {
  const text = String(source || '');
  if (!text.includes('namespace hal_bridge')) {
    throw new Error('Unexpected hal_bridge.h: missing namespace hal_bridge.');
  }
  if (text.includes(POWER_OFF_MARKER)) {
    return { changed: false, source: text };
  }
  const patched = replaceOnce(
    text,
    'uint8_t board_get_speaker_volume();',
    HAL_BRIDGE_HEADER_DECL,
    'board_get_speaker_volume() in hal_bridge.h',
  );
  return { changed: true, source: patched };
}

export function patchStackChanBoardSource(source) {
  const text = String(source || '');
  if (!text.includes('class M5StackCoreS3Board')) {
    throw new Error('Unexpected stackchan.cc: missing class M5StackCoreS3Board.');
  }
  if (!text.includes('DECLARE_BOARD(M5StackCoreS3Board);')) {
    throw new Error('Unexpected stackchan.cc: missing DECLARE_BOARD(M5StackCoreS3Board).');
  }
  let patched = text;
  if (!patched.includes(IDLE_SHUTDOWN_MARKER)) {
    patched = replaceOnce(patched, IDLE_SHUTDOWN_TIMER, DISPLAY_ONLY_TIMER, 'power save timer setup in stackchan.cc');
    patched = replaceOnce(
      patched,
      '        power_save_timer_->OnShutdownRequest([this]() { pmic_->PowerOff(); });\n',
      '',
      'PowerSaveTimer OnShutdownRequest in stackchan.cc',
    );
  }
  if (!patched.includes(POWER_OFF_MARKER)) {
    patched = replaceOnce(
      patched,
      BOARD_GET_I2C_ANCHOR,
      BOARD_POWER_OFF_METHOD,
      'GetI2cBus() closing in stackchan.cc',
    );
    patched = `${patched.trimEnd()}\n${BOARD_POWER_OFF_BRIDGE_IMPL}`;
  }
  return { changed: patched !== text, source: patched };
}

export function patchHalMcpPowerOffSource(source) {
  const text = String(source || '');
  if (!text.includes('void Hal::xiaozhi_mcp_init()')) {
    throw new Error('Unexpected hal_mcp.cpp: missing Hal::xiaozhi_mcp_init().');
  }
  if (text.includes(POWER_OFF_MARKER)) {
    return { changed: false, source: text };
  }
  let patched = text;
  if (!patched.includes('#include "board/hal_bridge.h"')) {
    patched = replaceOnce(
      patched,
      '#include "hal.h"',
      '#include "hal.h"\n#include "board/hal_bridge.h"',
      '#include "hal.h" in hal_mcp.cpp',
    );
  }
  const lastBrace = patched.lastIndexOf('}');
  if (lastBrace < 0) {
    throw new Error('Could not locate closing brace of Hal::xiaozhi_mcp_init() in hal_mcp.cpp.');
  }
  patched = `${patched.slice(0, lastBrace).trimEnd()}\n${HAL_MCP_POWER_OFF_TOOL}\n`;
  return { changed: true, source: patched };
}

export function patchPowerOffFiles(firmwareDir) {
  const root = path.resolve(firmwareDir);
  const targets = [
    { file: path.join(root, 'main', 'hal', 'board', 'hal_bridge.h'), fn: patchHalBridgeHeader },
    { file: path.join(root, 'main', 'hal', 'board', 'stackchan.cc'), fn: patchStackChanBoardSource },
    { file: path.join(root, 'main', 'hal', 'hal_mcp.cpp'), fn: patchHalMcpPowerOffSource },
  ];
  const results = [];
  for (const { file, fn } of targets) {
    if (!fs.existsSync(file)) {
      throw new Error(`Required firmware file not found: ${file}`);
    }
    const raw = fs.readFileSync(file, 'utf8');
    const res = fn(raw);
    if (res.changed) {
      fs.writeFileSync(file, res.source, 'utf8');
    }
    results.push({ target: file, changed: res.changed });
  }
  return results;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = process.argv[2] || '.';
  for (const r of patchPowerOffFiles(dir)) {
    console.log(`[patch-firmware-power-off] ${r.changed ? 'patched' : 'already patched'}: ${r.target}`);
  }
}

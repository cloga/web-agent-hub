import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { patchScreenImageFiles } from '../scripts/firmware-screen-image.mjs';
import {
  WEREWOLF_HUD_MARKER,
  patchStackChanDisplayHeader,
  patchStackChanDisplaySource,
  patchHalMcpSource,
  patchWerewolfHudFiles,
} from '../scripts/patch-firmware-werewolf-hud.mjs';

const SAMPLE_HEADER = `#pragma once
#include <display/lvgl_display/lvgl_display.h>
#include <memory>

class StackChanAvatarDisplay : public LvglDisplay {
private:
    bool is_sleeping_ = false;
    void CreateIdleMotionModifier();

public:
    virtual ~StackChanAvatarDisplay();
    lv_disp_t* GetLvglDisplay();
};
`;

const SAMPLE_DISPLAY_CC = `#include "stackchan_display.h"
#define TAG "StackChanAvatarDisplay"

StackChanAvatarDisplay::~StackChanAvatarDisplay()
{
    if (preview_image_ != nullptr) {
        lv_obj_del(preview_image_);
    }
}

void StackChanAvatarDisplay::SetupUI()
{
    DisplayLockGuard lock(this);
    preview_image_ = lv_image_create(lv_screen_active());
    lv_obj_add_flag(preview_image_, LV_OBJ_FLAG_HIDDEN);
}

void StackChanAvatarDisplay::SetChatMessage(const char* role, const char* content)
{
    auto& stackchan = GetStackChan();
    if (!stackchan.hasAvatar()) {
        return;
    }
    DisplayLockGuard lock(this);
    if (strcmp(role, "system") == 0) {
        stackchan.avatar().setSpeech(content);
    }
}

void StackChanAvatarDisplay::SetTheme(Theme* theme)
{
    DisplayLockGuard lock(this);
    auto lvgl_theme = static_cast<LvglTheme*>(theme);
    auto text_font  = lvgl_theme->text_font()->font();
    stackchan.avatar().setSpeechTextFont((void*)text_font);
}

void StackChanAvatarDisplay::SetStatus(const char* status)
{
    auto& avatar = GetStackChan().avatar();
    // Clear sleep state
    if (is_sleeping_) {
        avatar.setSpeech("");
    }
}
`;

const SAMPLE_HAL_MCP = `#include "hal.h"
#include <mcp_server.h>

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

test('patchStackChanDisplayHeader adds string include, HUD members, and SetWerewolfHud idempotently', () => {
  const first = patchStackChanDisplayHeader(SAMPLE_HEADER);
  assert.equal(first.changed, true);
  assert.match(first.source, /#include <string>/);
  assert.ok(first.source.includes(WEREWOLF_HUD_MARKER));
  assert.match(first.source, /bool werewolf_hud_active_ = false;/);
  assert.match(first.source, /lv_obj_t\* hud_seat_chips_\[9\] = \{nullptr\};/);
  assert.match(first.source, /void CreateWerewolfHudUI\(\);/);
  assert.match(first.source, /void SetWerewolfHud\(bool active, const std::string& theme/);

  const second = patchStackChanDisplayHeader(first.source);
  assert.equal(second.changed, false);
  assert.equal(second.source, first.source);
});

test('patchStackChanDisplaySource fixes is_sleeping_, routes subtitles, updates theme fonts, and renders LVGL 9 HUD idempotently', () => {
  const first = patchStackChanDisplaySource(SAMPLE_DISPLAY_CC);
  assert.equal(first.changed, true);
  assert.ok(first.source.includes(WEREWOLF_HUD_MARKER));
  assert.match(first.source, /static StackChanAvatarDisplay\* s_active_stackchan_display = nullptr;/);
  assert.match(first.source, /is_sleeping_ = false;\s*avatar\.setSpeech\(""\);/);
  assert.match(first.source, /s_active_stackchan_display = this;\s*CreateWerewolfHudUI\(\);/);
  assert.match(first.source, /if \(s_active_stackchan_display == this\)/);
  assert.match(first.source, /lv_obj_del\(hud_top_bar_\);/);
  assert.match(first.source, /if \(werewolf_hud_active_ && hud_subtitle_label_ != nullptr/);
  assert.match(first.source, /hud_text_font_ = text_font;/);
  assert.match(first.source, /LV_LABEL_LONG_MODE_CLIP/);
  assert.match(first.source, /LV_LABEL_LONG_MODE_WRAP/);
  assert.match(first.source, /0x0F1E3D/);
  assert.match(first.source, /0x7F1D1D/);
  assert.match(first.source, /0x4C1D95/);
  assert.match(first.source, /0x8C5A00/);
  assert.match(first.source, /void stackchan_set_werewolf_hud\(/);

  const second = patchStackChanDisplaySource(first.source);
  assert.equal(second.changed, false);
  assert.equal(second.source, first.source);
});

test('patchHalMcpSource declares stackchan_set_werewolf_hud and registers self.screen.set_werewolf_hud idempotently', () => {
  const first = patchHalMcpSource(SAMPLE_HAL_MCP);
  assert.equal(first.changed, true);
  assert.ok(first.source.includes(WEREWOLF_HUD_MARKER));
  assert.match(first.source, /void stackchan_set_werewolf_hud\(/);
  assert.match(first.source, /"self\.screen\.set_werewolf_hud"/);
  assert.match(first.source, /Property\("alive_mask", kPropertyTypeInteger, 511, 0, 511\)/);
  assert.match(first.source, /Property\("speaking_seat", kPropertyTypeInteger, 0, 0, 9\)/);
  assert.match(first.source, /Property\("human_seat", kPropertyTypeInteger, 0, 0, 9\)/);

  const second = patchHalMcpSource(first.source);
  assert.equal(second.changed, false);
  assert.equal(second.source, first.source);
});

test('patchWerewolfHudFiles patches all 3 firmware files on disk and is idempotent', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'stackchan-werewolf-hud-'));
  try {
    const boardDir = path.join(tmpRoot, 'main', 'hal', 'board');
    fs.mkdirSync(boardDir, { recursive: true });
    fs.writeFileSync(path.join(boardDir, 'stackchan_display.h'), SAMPLE_HEADER, 'utf8');
    fs.writeFileSync(path.join(boardDir, 'stackchan_display.cc'), SAMPLE_DISPLAY_CC, 'utf8');
    fs.writeFileSync(path.join(tmpRoot, 'main', 'hal', 'hal_mcp.cpp'), SAMPLE_HAL_MCP, 'utf8');

    const firstRun = patchWerewolfHudFiles(tmpRoot);
    assert.equal(firstRun.length, 3);
    assert.ok(firstRun.every((r) => r.changed === true));

    const secondRun = patchWerewolfHudFiles(tmpRoot);
    assert.equal(secondRun.length, 3);
    assert.ok(secondRun.every((r) => r.changed === false));
    const display = path.join(boardDir, 'stackchan_display.cc');
    fs.appendFileSync(display, `
void StackChanAvatarDisplay::SetPreviewImage(std::unique_ptr<LvglImage> image)
{
}
void OnExpiry() { display->SetPreviewImage(nullptr); }
`);
    assert.ok(patchScreenImageFiles(tmpRoot).every((r) => r.changed));
    assert.ok(patchWerewolfHudFiles(tmpRoot).every((r) => !r.changed));
    assert.ok(patchScreenImageFiles(tmpRoot).every((r) => !r.changed));
    const cc = fs.readFileSync(display, 'utf8');
    assert.match(cc, /GetBodyLength\(\) != sizeof\(expected\) \+ bytes/);
    assert.match(cc, /memcmp\(header, expected[\s\S]*MALLOC_CAP_SPIRAM[\s\S]*read_exact\(data, bytes\)/);
    assert.match(cc, /http->Close\(\);[\s\S]*SetTimedPreview\(std::move\(image\), duration_ms\)/);
    assert.doesNotMatch(cc.slice(cc.indexOf('bool stackchan_show_image')), /DisplayLockGuard/);
    assert.match(cc, /SetTimedPreview\(nullptr, 0, true\)/);
    assert.match(cc, /lv_image_set_src\(preview_image_, nullptr\);\s+preview_image_cached_\.reset\(\)/);
    assert.match(cc, /clamp\(duration_ms, 3000, 30000\)/);
    assert.match(cc, /SetTimedPreview\(std::move\(image\), 6000\)/);
    assert.match(cc, /expiry && .*esp_timer_get_time\(\) < preview_deadline_us_/);
    const hal = fs.readFileSync(path.join(tmpRoot, 'main/hal/hal_mcp.cpp'), 'utf8');
    assert.equal(hal.match(/self\.screen\.show_image/g).length, 1);
    assert.match(hal, /Property\("duration_ms", kPropertyTypeInteger, 10000\)/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('patch functions throw descriptive errors on unexpected source', () => {
  assert.throws(() => patchStackChanDisplayHeader('struct Other {};'), /missing class StackChanAvatarDisplay/);
  assert.throws(() => patchStackChanDisplaySource('void Other() {}'), /missing StackChanAvatarDisplay::SetupUI/);
  assert.throws(() => patchHalMcpSource('void Other() {}'), /missing Hal::xiaozhi_mcp_init/);
});

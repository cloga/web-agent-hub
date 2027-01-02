#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const MARKER = 'STACKCHAN_WIFI_BADGE_PATCHED';

function replaceOnce(source, anchor, replace, label) {
  const match = typeof anchor === 'string' ? source.includes(anchor) : anchor.test(source);
  if (!match) throw new Error(`Could not locate ${label} for the StackChan Wi-Fi badge.`);
  return source.replace(anchor, replace);
}

function patch(source, edit) {
  if (source.includes(MARKER)) return { changed: false, source };
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  return { changed: true, source: edit(source.replaceAll('\r\n', '\n')).replaceAll('\n', eol) };
}

export function patchWifiBadgeDisplayHeader(source) {
  return patch(source, (text) => replaceOnce(text, '    void CreateIdleMotionModifier();', (anchor) => `${anchor}

    // ${MARKER}
    enum WifiBadgeLink { WifiUnknown, WifiOffline, WifiReconnecting, WifiGatewayDown, WifiStandby, WifiOnline };
    lv_obj_t* wifi_badge_ = nullptr;
    lv_obj_t* wifi_badge_dot_ = nullptr;
    lv_obj_t* wifi_badge_bars_[4] = {};
    lv_obj_t* wifi_badge_label_ = nullptr;
    int64_t wifi_badge_sample_at_ = -15000000;
    WifiBadgeLink wifi_badge_link_ = WifiUnknown;
    int wifi_badge_rssi_ = 0;
    bool wifi_badge_active_ = false;
    bool wifi_badge_refresh_pending_ = false;
    bool wifi_badge_visible_ = false;
    bool wifi_badge_compact_ = false;
    int wifi_badge_drawn_link_ = -1;
    int wifi_badge_drawn_bars_ = -1;
    int wifi_badge_drawn_bucket_ = 0;
    void CreateWifiBadge();
    void RenderWifiBadge();`, 'stackchan_display.h private display members'));
}

const BADGE_IMPLEMENTATION = String.raw`
void StackChanAvatarDisplay::CreateWifiBadge()
{
    auto rect = [](lv_obj_t* parent, int width, int height, int radius, uint32_t color, lv_opa_t opacity) {
        auto* obj = lv_obj_create(parent);
        lv_obj_remove_style_all(obj);
        lv_obj_remove_flag(obj, LV_OBJ_FLAG_SCROLLABLE);
        lv_obj_remove_flag(obj, LV_OBJ_FLAG_CLICKABLE);
        lv_obj_set_size(obj, width, height);
        lv_obj_set_style_radius(obj, radius, 0);
        lv_obj_set_style_bg_color(obj, lv_color_hex(color), 0);
        lv_obj_set_style_bg_opa(obj, opacity, 0);
        return obj;
    };
    wifi_badge_ = rect(lv_screen_active(), LV_SIZE_CONTENT, LV_SIZE_CONTENT, 7, 0x15202B, LV_OPA_80);
    lv_obj_align(wifi_badge_, LV_ALIGN_TOP_RIGHT, -6, 6);
    lv_obj_set_style_pad_hor(wifi_badge_, 7, 0);
    lv_obj_set_style_pad_ver(wifi_badge_, 3, 0);
    lv_obj_set_style_pad_column(wifi_badge_, 5, 0);
    lv_obj_set_flex_flow(wifi_badge_, LV_FLEX_FLOW_ROW);
    lv_obj_set_flex_align(wifi_badge_, LV_FLEX_ALIGN_START, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);
    auto* indicators = rect(wifi_badge_, 26, 14, 0, 0, LV_OPA_TRANSP);
    wifi_badge_dot_ = rect(indicators, 5, 5, LV_RADIUS_CIRCLE, 0xE2B357, LV_OPA_COVER);
    lv_obj_align(wifi_badge_dot_, LV_ALIGN_LEFT_MID, 0, 0);
    for (int i = 0; i < 4; ++i) {
        wifi_badge_bars_[i] = rect(indicators, 3, 4 + i * 2, 1, 0xECF5FB, LV_OPA_30);
        lv_obj_align(wifi_badge_bars_[i], LV_ALIGN_BOTTOM_LEFT, 8 + i * 5, -2);
    }
    wifi_badge_label_ = lv_label_create(wifi_badge_);
    lv_obj_remove_style_all(wifi_badge_label_);
    lv_obj_set_size(wifi_badge_label_, LV_SIZE_CONTENT, LV_SIZE_CONTENT);
    lv_label_set_long_mode(wifi_badge_label_, LV_LABEL_LONG_MODE_CLIP);
    lv_obj_set_style_text_font(wifi_badge_label_, &BUILTIN_TEXT_FONT, 0);
    lv_obj_set_style_text_color(wifi_badge_label_, lv_color_hex(0xECF5FB), 0);
    RenderWifiBadge();
}

void StackChanAvatarDisplay::RenderWifiBadge()
{
    if (!wifi_badge_) return;
    bool covered = is_sleeping_ || (preview_image_ && !lv_obj_has_flag(preview_image_, LV_OBJ_FLAG_HIDDEN));
    /* HUD_AVOIDANCE */
    const bool visible = !covered;
    auto& robot = GetStackChan();
    auto* bubble = robot.hasAvatar() ? robot.avatar().getKeyElements().speechBubble.get() : nullptr;
    // The persistent network alert is itself a bubble; keep the idle link status readable.
    const bool compact = wifi_badge_active_ ||
        ((wifi_badge_link_ == WifiOnline || wifi_badge_link_ == WifiStandby || wifi_badge_link_ == WifiUnknown) && bubble && bubble->getVisible());
    const int rssi = wifi_badge_rssi_;
    const int bars = rssi == 0 ? 0 : rssi >= -55 ? 4 : rssi >= -65 ? 3 : rssi >= -75 ? 2 : rssi >= -85 ? 1 : 0;
    const int bucket = (!compact && wifi_badge_link_ == WifiOnline) ? rssi / 3 : 0;
    if (visible == wifi_badge_visible_ && compact == wifi_badge_compact_ &&
        wifi_badge_link_ == wifi_badge_drawn_link_ && bars == wifi_badge_drawn_bars_ &&
        bucket == wifi_badge_drawn_bucket_) return;

    wifi_badge_visible_ = visible;
    wifi_badge_compact_ = compact;
    wifi_badge_drawn_link_ = wifi_badge_link_;
    wifi_badge_drawn_bars_ = bars;
    wifi_badge_drawn_bucket_ = bucket;
    if (!visible) {
        lv_obj_add_flag(wifi_badge_, LV_OBJ_FLAG_HIDDEN);
        return;
    }
    lv_obj_remove_flag(wifi_badge_, LV_OBJ_FLAG_HIDDEN);
    const uint32_t color = wifi_badge_link_ == WifiOnline ? 0x52DDAB
        : wifi_badge_link_ == WifiOffline ? 0xF47979
        : wifi_badge_link_ == WifiGatewayDown ? 0xF97316
        : wifi_badge_link_ == WifiStandby ? 0x8FA3B3 : 0xE2B357;
    lv_obj_set_style_bg_color(wifi_badge_dot_, lv_color_hex(color), 0);
    for (int i = 0; i < 4; ++i) {
        lv_obj_set_style_bg_opa(wifi_badge_bars_[i], i < bars ? LV_OPA_COVER : LV_OPA_30, 0);
    }
    if (compact) {
        lv_obj_add_flag(wifi_badge_label_, LV_OBJ_FLAG_HIDDEN);
        return;
    }
    lv_obj_remove_flag(wifi_badge_label_, LV_OBJ_FLAG_HIDDEN);
    const auto* font = lv_obj_get_style_text_font(wifi_badge_label_, LV_PART_MAIN);
    auto can_show = [font](uint32_t a, uint32_t b = 0, uint32_t c = 0, uint32_t d = 0) {
        lv_font_glyph_dsc_t glyph;
        return lv_font_get_glyph_dsc(font, &glyph, a, 0) && !glyph.is_placeholder &&
               (!b || (lv_font_get_glyph_dsc(font, &glyph, b, 0) && !glyph.is_placeholder)) &&
               (!c || (lv_font_get_glyph_dsc(font, &glyph, c, 0) && !glyph.is_placeholder)) &&
               (!d || (lv_font_get_glyph_dsc(font, &glyph, d, 0) && !glyph.is_placeholder));
    };
    if (wifi_badge_link_ == WifiOffline) {
        lv_label_set_text(wifi_badge_label_, can_show(U'\u65e0') ? "\xe6\x97\xa0WiFi" : "No WiFi");
    } else if (wifi_badge_link_ == WifiGatewayDown) {
        lv_label_set_text(wifi_badge_label_, can_show(U'\u7f51', U'\u5173', U'\u5931', U'\u8054') ? "\xe7\xbd\x91\xe5\x85\xb3\xe5\xa4\xb1\xe8\x81\x94" : "No GW");
    } else if (wifi_badge_link_ == WifiReconnecting) {
        lv_label_set_text(wifi_badge_label_, can_show(U'\u8fde', U'\u7f51', U'\u5173') ? "\xe8\xbf\x9e\xe7\xbd\x91\xe5\x85\xb3" : "Retry");
    } else if (wifi_badge_link_ == WifiStandby) {
        lv_label_set_text(wifi_badge_label_, can_show(U'\u5f85', U'\u673a') ? "\xe5\xbe\x85\xe6\x9c\xba" : "Standby");
    } else if (rssi != 0) {
        lv_label_set_text_fmt(wifi_badge_label_, "%d dBm", rssi);
    } else {
        lv_label_set_text(wifi_badge_label_, can_show(U'\u672a', U'\u77e5') ? "\xe6\x9c\xaa\xe7\x9f\xa5" : "Unknown");
    }
}

void StackChanAvatarDisplay::UpdateStatusBar(bool update_all)
{
    auto& app = Application::GetInstance();
    const auto state = app.GetDeviceState();
    const bool active = state == kDeviceStateListening || state == kDeviceStateSpeaking || state == kDeviceStateNotifying;
    auto link = WifiUnknown;
#if defined(CONFIG_ESP_WIFI_ENABLED) && __has_include(<wifi_manager.h>)
    if (!WifiManager::GetInstance().IsConnected()) link = WifiOffline;
    else if (app.IsStackChanAudioChannelReady() || state != kDeviceStateIdle) link = WifiOnline;
    else if (app.IsStackChanAudioChannelReconnecting()) link = app.GetStackChanAudioChannelReconnectFailures() >= 2 ? WifiGatewayDown : WifiReconnecting;
    else link = WifiStandby;
#endif
    const int64_t now = esp_timer_get_time();
    const bool changed = link != wifi_badge_link_ || active != wifi_badge_active_;
    const bool sample = update_all || changed || now - wifi_badge_sample_at_ >= 15000000 || wifi_badge_refresh_pending_;
    if (!sample) return;

    int rssi = 0;
#if defined(CONFIG_ESP_WIFI_ENABLED) && __has_include(<wifi_manager.h>)
    if ((link == WifiOnline || link == WifiStandby || link == WifiReconnecting || link == WifiGatewayDown) &&
        (esp_wifi_sta_get_rssi(&rssi) != ESP_OK || rssi >= 0 || rssi < -127)) rssi = 0;
#endif
    // esp_lvgl_port treats 0 as an infinite timeout. Retry on the existing clock if busy.
    if (!Lock(1)) {
        wifi_badge_refresh_pending_ = true;
        return;
    }
    wifi_badge_refresh_pending_ = false;
    wifi_badge_link_ = link;
    wifi_badge_active_ = active;
    wifi_badge_sample_at_ = now;
    wifi_badge_rssi_ = rssi;
    RenderWifiBadge();
    Unlock();
}`;

export function patchWifiBadgeDisplaySource(source) {
  return patch(source, (text) => {
    const hasHud = text.includes('STACKCHAN_WEREWOLF_HUD_PATCHED');
    let updated = replaceOnce(text, '#include "stackchan_display.h"', (anchor) => `${anchor}
/* ${MARKER} */
#include <application.h>
#include <sdkconfig.h>
#if defined(CONFIG_ESP_WIFI_ENABLED) && __has_include(<wifi_manager.h>)
#include <esp_wifi.h>
#include <wifi_manager.h>
#endif`, 'stackchan_display.h include');
    updated = replaceOnce(updated, '    if (preview_image_ != nullptr) {', (anchor) => `    if (wifi_badge_) {
        DisplayLockGuard lock(this);
        lv_obj_del(wifi_badge_);
        wifi_badge_ = nullptr;
    }
${anchor}`, 'display destructor preview cleanup');
    updated = replaceOnce(updated, '    lv_obj_add_flag(preview_image_, LV_OBJ_FLAG_HIDDEN);', (anchor) => `${anchor}\n    CreateWifiBadge();`, 'SetupUI preview initialization');
    updated = replaceOnce(updated, 'void StackChanAvatarDisplay::UpdateStatusBar(bool update_all)\n{\n}', () => BADGE_IMPLEMENTATION.trimStart().replace(
      '    /* HUD_AVOIDANCE */\n', hasHud ? '    covered = covered || werewolf_hud_active_;\n' : '',
    ), 'empty StackChanAvatarDisplay::UpdateStatusBar');
    for (const [anchor, label] of [
      ['        preview_image_cached_.reset();', 'preview clear'],
      ['    lv_obj_move_foreground(preview_image_);', 'preview show'],
      ['        is_sleeping_ = true;', 'enter sleep'],
      ['    stackchan.avatar().clearSpeech();', 'clear avatar bubble'],
    ]) {
      updated = replaceOnce(updated, anchor, (line) => `${line}\n${line.match(/^ +/)[0]}RenderWifiBadge();`, label);
    }
    updated = replaceOnce(updated, /\n}\n\nvoid StackChanAvatarDisplay::ClearChatMessages\(\)/,
      (anchor) => `\n    RenderWifiBadge();${anchor}`, 'SetChatMessage epilogue');
    if (!hasHud) {
      updated = replaceOnce(updated, '    // Clear sleep state\n    if (is_sleeping_) {',
        (anchor) => `${anchor}\n        is_sleeping_ = false;`, 'sleep reset');
    }
    updated = replaceOnce(updated, /\n}\n\nvoid StackChanAvatarDisplay::ShowNotification/,
      (anchor) => `\n    RenderWifiBadge();${anchor}`, 'SetStatus epilogue');
    updated = replaceOnce(updated, '    auto text_font  = lvgl_theme->text_font()->font();', (line) => `${line}
    if (wifi_badge_label_) {
        lv_obj_set_style_text_font(wifi_badge_label_, text_font, 0);
        wifi_badge_drawn_link_ = -1;
        RenderWifiBadge();
    }`, 'display theme font');
    updated = replaceOnce(updated, /\n}\n\nvoid StackChanAvatarDisplay::SetChatMessage/,
      (anchor) => `\n    RenderWifiBadge();${anchor}`, 'SetEmotion epilogue');
    if (hasHud) {
      updated = replaceOnce(updated, '    werewolf_hud_active_ = active;', (line) => `${line}\n    RenderWifiBadge();`, 'Werewolf HUD toggle');
    }
    return updated;
  });
}

export function patchWifiBadgeApplicationHeader(source) {
  return patch(source, (text) => replaceOnce(text, '    DeviceState GetDeviceState() const', (line) =>
    `    // ${MARKER}\n    bool IsStackChanAudioChannelReady() const;\n    bool IsStackChanAudioChannelReconnecting() const;\n    uint32_t GetStackChanAudioChannelReconnectFailures() const;\n${line}`, 'Application::GetDeviceState'));
}

export function patchWifiBadgeApplicationSource(source) {
  return patch(source, (text) => {
    const hasWsReconnect = text.includes('STACKCHAN_WS_RECONNECT_PATCHED');
    const reconnectingBody = hasWsReconnect
      ? 'return protocol_ && protocol_->IsAudioChannelReconnecting();'
      : 'return false;';
    const failuresBody = hasWsReconnect
      ? 'return protocol_ ? protocol_->GetAudioChannelReconnectFailures() : 0;'
      : 'return 0;';
    let updated = replaceOnce(text, 'void Application::HandleNetworkConnectedEvent() {', (line) => `/* ${MARKER} */
bool Application::IsStackChanAudioChannelReady() const {
    return protocol_ && protocol_->IsAudioChannelOpened();
}

bool Application::IsStackChanAudioChannelReconnecting() const {
    ${reconnectingBody}
}

uint32_t Application::GetStackChanAudioChannelReconnectFailures() const {
    ${failuresBody}
}

${line}`, 'Application network-connected handler');
    updated = replaceOnce(updated, '    protocol_->OnAudioChannelOpened([this, codec, &board]() {', (line) => `${line}
        Schedule([]() { Board::GetInstance().GetDisplay()->UpdateStatusBar(true); });`, 'audio-channel open callback');
    updated = replaceOnce(updated, /(protocol_->OnAudioChannelClosed\([\s\S]*?SetDeviceState\(kDeviceStateIdle\);)/,
      (line) => `${line}\n            display->UpdateStatusBar(true);`, 'audio-channel closed callback');
    return replaceOnce(updated, /\n}\n\nvoid Application::StartListeningAudio\(\)/,
      (line) => `\n    display->UpdateStatusBar();${line}`, 'device-state handler epilogue');
  });
}

export function patchWifiBadgeFiles(root) {
  const targets = [
    ['main/hal/board/stackchan_display.h', patchWifiBadgeDisplayHeader],
    ['main/hal/board/stackchan_display.cc', patchWifiBadgeDisplaySource],
    ['xiaozhi-esp32/main/application.h', patchWifiBadgeApplicationHeader],
    ['xiaozhi-esp32/main/application.cc', patchWifiBadgeApplicationSource],
  ].map(([name, edit]) => {
    const target = path.join(root, ...name.split('/'));
    return { target, ...edit(fs.readFileSync(target, 'utf8')) };
  });
  for (const { target, changed, source } of targets) if (changed) fs.writeFileSync(target, source);
  return targets.map(({ target, changed }) => ({ target, changed }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  for (const { target, changed } of patchWifiBadgeFiles(process.argv[2] || '.')) {
    console.log(`[patch-firmware-wifi-badge] ${changed ? 'patched' : 'already patched'}: ${target}`);
  }
}

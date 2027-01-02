import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  NATIVE_EMOTIONS_MARKER,
  patchEmotionsDisplayHeader,
  patchEmotionsDisplaySource,
  patchEmotionsMcpServerSource,
  patchNativeEmotionFiles,
} from '../scripts/patch-firmware-emotions.mjs';
import {
  WEREWOLF_HUD_MARKER,
  patchWerewolfHudFiles,
} from '../scripts/patch-firmware-werewolf-hud.mjs';
import { MINI_GAME_EMOTIONS } from '../scripts/firmware-mini-games.mjs';
import { writePhysicalFirmwareAnchors } from './fixtures/physical-firmware.mjs';

// Anchor excerpts from m5stack/StackChan@5832c4816a51861735958ec8332057be32db6083 (MIT).
const UPSTREAM_HEADER = `#pragma once
#include <display/lvgl_display/lvgl_display.h>
#include <esp_lcd_panel_io.h>
#include <esp_lcd_panel_ops.h>
#include <esp_timer.h>
#include <memory>

class StackChanAvatarDisplay : public LvglDisplay {
private:
    esp_lcd_panel_io_handle_t panel_io_ = nullptr;
    esp_lcd_panel_handle_t panel_       = nullptr;
    int speaking_modifier_id_           = -1;
    int idle_motion_modifier_id_        = -1;
    int idle_expression_modifier_id_    = -1;
    int blink_modifier_id_              = -1;
    bool is_sleeping_                   = false;
    uint8_t idle_motion_level_          = 2;

    lv_obj_t* preview_image_                         = nullptr;
    esp_timer_handle_t preview_timer_                = nullptr;
    std::unique_ptr<LvglImage> preview_image_cached_ = nullptr;

    void CreateIdleMotionModifier();

public:
    virtual ~StackChanAvatarDisplay();
    virtual void SetEmotion(const char* emotion) override;
    virtual void SetChatMessage(const char* role, const char* content) override;
    virtual void ClearChatMessages() override;
    virtual void SetupUI() override;
    virtual void SetTheme(Theme* theme) override;
    virtual void SetStatus(const char* status) override;
    lv_disp_t* GetLvglDisplay();
};
`;

const UPSTREAM_DISPLAY_CC = `#include "stackchan_display.h"
#include <stackchan/stackchan.h>
#include <assets/lang_config.h>
#include <hal/hal.h>

using namespace stackchan;
using namespace stackchan::avatar;

#define TAG "StackChanAvatarDisplay"

StackChanAvatarDisplay::~StackChanAvatarDisplay()
{
    if (preview_image_ != nullptr) {
        lv_obj_del(preview_image_);
    }

    auto& stackchan = GetStackChan();
    if (stackchan.hasAvatar()) {
        stackchan.resetAvatar();
    }
}

void StackChanAvatarDisplay::SetupUI()
{
    DisplayLockGuard lock(this);

    auto avatar = std::make_unique<DefaultAvatar>();
    avatar->init(lv_screen_active());
    avatar->getPanel()->onClick().connect([]() {
        static uint32_t last_toggle_tick = 0;
        const uint32_t now               = GetHAL().millis();
        if (last_toggle_tick != 0 && now - last_toggle_tick < 2000) {
            return;
        }

        if (hal_bridge::is_xiaozhi_ready()) {
            last_toggle_tick = now;
            hal_bridge::toggle_xiaozhi_chat_state();
        }
    });

    stackchan.attachAvatar(std::move(avatar));
    stackchan.addModifier(std::make_unique<BreathModifier>());
    blink_modifier_id_ = stackchan.addModifier(std::make_unique<BlinkModifier>());
    stackchan.addModifier(std::make_unique<HeadPetModifier>());
    stackchan.addModifier(std::make_unique<ImuEventModifier>());

    preview_image_ = lv_image_create(lv_screen_active());
    lv_obj_add_flag(preview_image_, LV_OBJ_FLAG_HIDDEN);
}

void StackChanAvatarDisplay::SetEmotion(const char* emotion)
{
    auto& stackchan = GetStackChan();

    if (!stackchan.hasAvatar() || !emotion) {
        return;
    }

    DisplayLockGuard lock(this);

    auto& avatar = stackchan.avatar();

    // Map emotion string to stackchan::Emotion
    if (strcmp(emotion, "neutral") == 0) {
        avatar.setEmotion(Emotion::Neutral);
    } else if (strcmp(emotion, "happy") == 0) {
        avatar.setEmotion(Emotion::Happy);
    } else if (strcmp(emotion, "laughing") == 0) {
        avatar.setEmotion(Emotion::Happy);
    } else if (strcmp(emotion, "angry") == 0) {
        avatar.setEmotion(Emotion::Angry);
    } else if (strcmp(emotion, "sad") == 0) {
        avatar.setEmotion(Emotion::Sad);
    } else if (strcmp(emotion, "crying") == 0) {
        avatar.setEmotion(Emotion::Sad);
    } else if (strcmp(emotion, "sleepy") == 0) {
        avatar.setEmotion(Emotion::Sleepy);
        avatar.setSpeech("Zzz…");
        is_sleeping_ = true;
    } else if (strcmp(emotion, "doubtful") == 0) {
        avatar.setEmotion(Emotion::Doubt);
    } else {
        ESP_LOGW(TAG, "Unknown emotion: %s, using NEUTRAL", emotion);
        avatar.setEmotion(Emotion::Neutral);
    }

    // Resync blink modifier base eye weights
    auto blink_modifier = static_cast<BlinkModifier*>(stackchan.getModifier(blink_modifier_id_));
    if (blink_modifier) {
        blink_modifier->resyncEyeWeights();
    }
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
    } else if (strcmp(role, "assistant") == 0) {
        stackchan.avatar().setSpeech(content);
    }
}

void StackChanAvatarDisplay::ClearChatMessages()
{
    auto& stackchan = GetStackChan();
    if (!stackchan.hasAvatar()) {
        return;
    }

    DisplayLockGuard lock(this);

    stackchan.avatar().clearSpeech();

    ESP_LOGI(TAG, "Chat messages cleared");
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
    auto& stackchan = GetStackChan();
    if (!stackchan.hasAvatar()) {
        return;
    }

    auto& avatar = stackchan.avatar();
    DisplayLockGuard lock(this);

    if (strcmp(status, Lang::Strings::LISTENING) == 0) {
        if (speaking_modifier_id_ >= 0) {
            stackchan.removeModifier(speaking_modifier_id_);
            avatar.mouth().setWeight(0);
            speaking_modifier_id_ = -1;
        }

        GetHAL().setRgbColor(0, 0, 50, 0);
        GetHAL().refreshRgb();

    } else if (strcmp(status, Lang::Strings::STANDBY) == 0) {
        _is_xiaozhi_ready = true;

        if (speaking_modifier_id_ >= 0) {
            stackchan.removeModifier(speaking_modifier_id_);
            avatar.mouth().setWeight(0);
            speaking_modifier_id_ = -1;
        }

        GetHAL().setRgbColor(0, 0, 0, 0);
        GetHAL().refreshRgb();

    } else if (strcmp(status, Lang::Strings::SPEAKING) == 0) {
        if (speaking_modifier_id_ < 0) {
            speaking_modifier_id_ = stackchan.addModifier(std::make_unique<SpeakingModifier>(0, 180, false));
        }

        GetHAL().setRgbColor(0, 0, 0, 50);
        GetHAL().refreshRgb();
    } else {
        avatar.setSpeech(status);
    }

    // Clear sleep state
    if (is_sleeping_) {
        avatar.setSpeech("");
    }
}
`;

const UPSTREAM_HAL_MCP = `#include "hal.h"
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

// Initialize response anchor from 78/xiaozhi-esp32@v2.5.2, pinned by firmware/repos.json.
const UPSTREAM_MCP_SERVER_CC = `#include "mcp_server.h"
#include <esp_app_desc.h>

void McpServer::ParseMessage(const cJSON* json, ResponseSender response_sender) {
    if (method_str == "initialize") {
        auto app_desc = esp_app_get_description();
        std::string message =
            "{\\"protocolVersion\\":\\"2024-11-05\\",\\"capabilities\\":{\\"tools\\":{}},\\"serverInfo\\":{"
            "\\"name\\":\\"" BOARD_NAME "\\",\\"version\\":\\"";
        message += app_desc->version;
        message += "\\"}}";
        ReplyResult(id_int, message, response_sender);
    }
}
`;

test('physical emotions use the shared overlay and the native touch/IMU anchors', () => {
  const { source } = patchEmotionsDisplaySource(UPSTREAM_DISPLAY_CC);
  assert.match(source, /LV_EVENT_SHORT_CLICKED/);
  assert.match(source, /LV_EVENT_LONG_PRESSED/);
  assert.match(source, /custom_emotion_ == "game_eat_menu"/);
  assert.match(source, /if \(werewolf_hud_active_\) return true;/);
  assert.match(source, /GetHAL\(\)\.getImuSample\(\)/);
  assert.match(source, /ImuMotionEvent::Shake/);
  assert.doesNotMatch(source, /std::make_unique<ImuEventModifier>/);
  assert.match(source, /std::make_unique<HeadPetModifier>/);
  assert.match(source, /make_unique<AngryDecorator>/);
  assert.match(source, /ApplyPhysicalEmotion\(emotion\)/);
  assert.match(source, /RemovePhysicalInteraction\(\);[\s\S]*StopCustomEmotionVisuals\(\);[\s\S]*resetAvatar\(\);/);
  const mcp = patchEmotionsMcpServerSource(UPSTREAM_MCP_SERVER_CC).source;
  for (const expression of ['poke_angry', 'fall_cry', 'fall_dizzy']) assert.ok(mcp.includes(`\\"${expression}\\"`));
  assert.deepEqual(patchEmotionsDisplaySource(source), { source, changed: false });
  assert.throws(() => patchEmotionsDisplaySource(`${UPSTREAM_DISPLAY_CC}\n/* STACKCHAN_NATIVE_EMOTIONS_V8_PATCHED */`), /original upstream/);
});

test('physical dizzy reuses the firmware choice and tears down the native face without riddle glasses', () => {
  const { source } = patchEmotionsDisplaySource(UPSTREAM_DISPLAY_CC);
  const physical = source.split('bool StackChanAvatarDisplay::IsPhysicalEmotion() const')[1].split('void StackChanAvatarDisplay::SetEmotion(')[0];
  assert.match(source, /#include <esp_random.h>/);
  assert.match(source, /esp_random\(\) & 1/);
  assert.match(physical, /custom_emotion_ == "fall_dizzy"/);
  assert.match(source, /PhysicalUiCovered\(\) && \([^;]*strcmp\(emotion, "fall_dizzy"\) == 0/);
  assert.match(physical, /physical_holds_motion_ = true;[\s\S]*yawServo\(\).setPhysicalHold\(true\);[\s\S]*pitchServo\(\).setPhysicalHold\(true\);/);
  assert.match(physical, /FallRecovered[\s\S]*physical_holds_motion_ = false;[\s\S]*yawServo\(\).setPhysicalHold\(false\);[\s\S]*pitchServo\(\).setPhysicalHold\(false\);/);
  assert.doesNotMatch(physical, /goHome|DrawRoundGlasses|StumpedMouthModifier/);
  assert.match(physical, /fall_emotion = state.fallEmotionName\(\);[\s\S]*!PhysicalUiCovered\(\)[\s\S]*custom_emotion_\.empty\(\)[\s\S]*SetEmotion\(fall_emotion\);/);
  assert.match(physical, /HardShake\) physical_visual_started_ = state.reaction_started;/);
  for (const event of ['fall_tipped', 'hard_shake']) {
    assert.ok(physical.includes(`SendStackChanDeviceEvent("${event}", fall_emotion)`));
  }
  assert.match(physical, /avatar.setModifyLock\(true\);[\s\S]*leftEye\(\).setVisible\(false\);[\s\S]*rightEye\(\).setVisible\(false\);/);
  for (const decorator of ['DizzyDecorator>(overlay, 0, 300)', 'ShyDecorator>(overlay, 0)']) {
    assert.ok(physical.includes(`custom_decorator_ids_.push_back(avatar.addDecorator(std::make_unique<${decorator}));`));
  }
  assert.match(physical, /game_modifier_id_ = robot.addModifier\(std::make_unique<[^>]*Dizzy[^>]*>/);
  const wobble = source.split('class FallDizzyMouthModifier')[1].split('\n};')[0];
  assert.match(wobble, /now - last_toggle_ < 600[\s\S]*rotation_ == -25 \? 25 : -25/);
  assert.match(wobble, /mouth.setRotation\(rotation_\);\s*mouth.setWeight\(65\);/);
  assert.match(physical, /avatar.setSpeech\("头好晕呀…"\);/);
  const cleanup = source.split('void StackChanAvatarDisplay::StopCustomEmotionVisuals()')[1].split('bool StackChanAvatarDisplay::ApplyPhotoPose')[0];
  assert.match(cleanup, /removeModifier\(game_modifier_id_\)[\s\S]*mouth\(\).setRotation\(0\)[\s\S]*mouth\(\).setWeight\(0\)/);
});

test('native photo geometry and decorator ownership are present for all advertised poses', () => {
  const source = patchEmotionsDisplaySource(UPSTREAM_DISPLAY_CC).source;
  const mcp = patchEmotionsMcpServerSource(UPSTREAM_MCP_SERVER_CC).source;
  for (const suffix of ['sunglasses', 'heart', 'wink', 'peace', 'puffy', 'star']) {
    assert.ok(source.includes(`"photo_${suffix}"`), suffix);
    assert.ok(mcp.includes(`\\"photo_${suffix}\\"`), suffix);
  }
  assert.match(source, /avatar\.addDecorator\(/);
  assert.match(source, /avatar\.removeDecorator\(/);
  assert.match(source, /lv_obj_delete\(custom_overlay_\)/);
});

test('stumped keeps native rotating eyes visible in clear round glasses and owns the wave, sweat and bubble', () => {
  const { source } = patchEmotionsDisplaySource(UPSTREAM_DISPLAY_CC);
  const glasses = source.split('void DrawRoundGlasses')[1].split('class StumpedMouthModifier')[0];
  assert.match(glasses, /PoseShape\(overlay, 0, -16, 60, 6/);
  assert.match(glasses, /for \(int x : \{-70, 70\}\)[\s\S]*x, -16, 86, 86, LV_RADIUS_CIRCLE/);
  assert.match(glasses, /lv_obj_set_style_bg_opa\(rim, LV_OPA_TRANSP, 0\)/);
  assert.match(glasses, /lv_obj_set_style_border_width\(rim, 5, 0\)/);
  assert.match(glasses, /x < 0 \? -126 : 126/);
  assert.match(glasses, /x - 19, -42, 7, 7, LV_RADIUS_CIRCLE, 0xFFFFFF/);
  assert.match(source, /class StumpedMouthModifier : public Modifier[\s\S]*PoseLine\(overlay, wave,[\s\S]*lv_obj_set_x\(mouth_, offsets\[GetHAL\(\).millis/);
  const apply = source.split('strcmp(emotion, "stumped_dizzy") == 0')[1].split('return;')[0];
  assert.match(apply, /custom_emotion_ = emotion;[\s\S]*custom_overlay_ = CreateCustomOverlay/);
  for (const part of ['leftEye', 'rightEye', 'mouth']) assert.ok(apply.includes(`avatar.${part}().setVisible(false);`));
  assert.match(apply, /custom_decorator_ids_\.push_back\(avatar.addDecorator\(std::make_unique<DizzyDecorator>\(overlay, 0, 90\)\)\);[\s\S]*DrawRoundGlasses\(overlay\);/);
  assert.match(apply, /custom_decorator_ids_\.push_back\(avatar.addDecorator\(std::make_unique<SweatDecorator>\(overlay, 0, 180\)\)\);/);
  assert.match(apply, /game_modifier_id_ = stackchan.addModifier\(std::make_unique<StumpedMouthModifier>\(overlay\)\)/);
  assert.match(apply, /avatar.setSpeech\("难住我了…"\);\s*thinking_bubble_active_ = true/);
  assert.match(source, /custom_emotion_ == "stumped_dizzy" && !thinking_bubble_active_[\s\S]*?avatar.setSpeech\("难住我了…"\)/);
  assert.match(source, /removeModifier\(game_modifier_id_\)[\s\S]*avatar.removeDecorator\(id\)[\s\S]*avatar.clearSpeech\(\)[\s\S]*lv_obj_delete\(custom_overlay_\)/);
  assert.deepEqual(patchEmotionsDisplaySource(source), { source, changed: false });
  assert.throws(() => patchEmotionsDisplaySource(`${UPSTREAM_DISPLAY_CC}\n/* STACKCHAN_NATIVE_EMOTIONS_V6_PATCHED */`), /original upstream/);
});

test('game companion adds corner-only controller and wolf art and reuses the glasses and cleanup', () => {
  const { source } = patchEmotionsDisplaySource(UPSTREAM_DISPLAY_CC);
  assert.match(source, /"game_companion_idle", GameCompanionPose::Idle/);
  assert.match(source, /"game_wolf_clap", GameCompanionPose::WolfClap/);
  assert.match(source, /"game_sunglasses_mock", GameCompanionPose::SunglassesMock/);
  assert.match(source, /LV_ALIGN_BOTTOM_RIGHT/);
  assert.match(source, /DrawGamepad\(corner\)/);
  assert.match(source, /DrawClappingWolf\(corner\)/);
  assert.match(source, /0xFF85B3/);
  assert.match(source, /class WolfClapModifier : public Modifier[\s\S]*?lv_obj_set_x\(_leftPaw,[\s\S]*?lv_obj_set_x\(_rightPaw,[\s\S]*?LV_OBJ_FLAG_HIDDEN/);
  assert.match(source, /class SunglassesLaughModifier : public Modifier[\s\S]*?lv_obj_set_height\(_mouth,/);
  assert.match(source, /case PhotoPose::Sunglasses:\s*DrawSunglasses\(overlay\)/);
  assert.match(source, /ApplyGameCompanion\(emotion\)/);
  assert.match(source, /stackchan\.removeModifier\(game_modifier_id_\);[\s\S]*?lv_obj_delete\(custom_overlay_\);/);
  const second = patchEmotionsDisplaySource(source);
  assert.deepEqual(second, { source, changed: false });
});

const postcards = ['Beijing', 'Shanghai', 'Beach', 'Mountain', 'Snow', 'Paris', 'Amusement', 'Desert', 'Space', 'Town'];

test('all ten postcards draw inside a clipped bottom-right frame clear of the full speaking face', () => {
  const { source } = patchEmotionsDisplaySource(UPSTREAM_DISPLAY_CC);
  const draw = source.slice(source.indexOf('DrawPostcard('), source.indexOf('return std::make_unique<PostcardModifier>'));
  for (const theme of postcards) {
    assert.ok(source.includes(`{"place_${theme.toLowerCase()}", Scenery::${theme}}`));
    const branch = draw.split(`case Scenery::${theme}:`)[1]?.split('break;')[0];
    assert.ok(branch?.includes('PoseShape(sky,') && !branch.includes('case Scenery::'), theme);
  }
  assert.match(source, /lv_obj_align\(corner, LV_ALIGN_BOTTOM_RIGHT, -inset, -inset\)/);
  const [, w, h, inset] = draw.match(/CreateGameCorner\(overlay, (\d+), (\d+), (\d+)\)/).map(Number);
  assert.ok(inset >= 6 && inset <= 8 && Math.abs(w - 124) <= 2 && Math.abs(h - 86) <= 2);
  assert.match(draw, /lv_obj_set_style_radius\(frame, 12, 0\)/);
  assert.match(draw, /lv_obj_set_style_clip_corner\(sky, true, 0\)/);
  assert.doesNotMatch(draw, /Pose(?:Shape|Sparkle|Line)\(overlay/);
  const apply = source.split('bool StackChanAvatarDisplay::ApplyPlaceScenery')[1].split('return false;')[0];
  assert.match(apply, /avatar\.setModifyLock\(true\);\s*avatar\.setEmotion\(Emotion::Happy\);/);
  assert.doesNotMatch(apply, /setVisible\(false\)/);
  for (const part of ['leftEye', 'rightEye', 'mouth']) assert.ok(apply.includes(`avatar.${part}().setPosition({-100, 0})`));
  // DefaultMouth is widest when closed; speaking only decreases width. Allow
  // full vertical travel plus half a rotated 32px eye container's diagonal.
  assert.ok(320 - inset - w > 160 - 16 + 90 / 2);
  assert.ok(240 - inset - h > 120 - 16 + 16 + Math.ceil(16 * Math.SQRT2));
  assert.match(apply, /game_modifier_id_ = stackchan.addModifier\(DrawPostcard\(custom_overlay_, entry.theme\)\)/);
  assert.match(source, /class PostcardModifier : public Modifier[\s\S]*lv_obj_set_x\(cloud_,[\s\S]*lv_obj_set_style_bg_opa\(glow_,/);
  assert.match(source, /StopCustomEmotionVisuals\(\)[\s\S]*removeModifier\(game_modifier_id_\)[\s\S]*mouth\(\).setPosition\(\{0, 0\}\)[\s\S]*custom_emotion_\.clear\(\)[\s\S]*lv_obj_delete\(custom_overlay_\)/);
  assert.match(source, /else if \(ApplyPlaceScenery\(emotion\)\) \{\s*return;/);
  assert.deepEqual(patchEmotionsDisplaySource(source), { changed: false, source });
  assert.throws(() => patchEmotionsDisplaySource(`${UPSTREAM_DISPLAY_CC}\n/* STACKCHAN_NATIVE_EMOTIONS_V5_PATCHED */`), /original upstream/);
});

test('birthday scenes own the candles, delayed touch prompt, smoke and outward falling confetti', () => {
  const { source } = patchEmotionsDisplaySource(UPSTREAM_DISPLAY_CC);
  const animation = source.split('class BirthdayCakeModifier : public Modifier')[1]?.split('}  // namespace')[0];
  assert.ok(animation);
  assert.match(animation, /i < 3;[\s\S]*flame[\s\S]*smoke/);
  assert.match(animation, /elapsed >= 1500[\s\S]*lv_obj_remove_flag\(badge_, LV_OBJ_FLAG_HIDDEN\)[\s\S]*lv_obj_set_style_opa\(badge_/);
  assert.match(animation, /PoseSparkle[\s\S]*lv_obj_set_pos\(.*particle/);
  const apply = source.split('bool StackChanAvatarDisplay::ApplyBirthdayCake')[1].split('\n}\n')[0];
  assert.match(apply, /CreateCustomOverlay[\s\S]*setModifyLock\(true\)/);
  assert.match(apply, /game_modifier_id_ = stackchan.addModifier/);
  assert.match(apply, /custom_decorator_ids_\.push_back\(avatar.addDecorator/);
  assert.match(apply, /HeartDecorator/);
  assert.match(apply, /game_timer_ = lv_timer_create/);
  const [, litMs, confettiMs] = apply.match(/lit \? (\d+) : (\d+), this\)/) || [];
  assert.equal(Number(litMs), 24000);
  assert.ok(Number(confettiMs) >= 16000 && Number(confettiMs) > 6000, `confetti failsafe ${confettiMs}ms must exceed 6000ms post-TTS hold`);
  assert.match(source, /removeModifier\(game_modifier_id_\)[\s\S]*removeDecorator\(id\)[\s\S]*lv_obj_delete\(custom_overlay_\)/);
  assert.deepEqual(patchEmotionsDisplaySource(source), { changed: false, source });
  assert.throws(() => patchEmotionsDisplaySource(`${UPSTREAM_DISPLAY_CC}\n/* STACKCHAN_NATIVE_EMOTIONS_V7_PATCHED */`), /original upstream/);
});

test('birthday badge owns the entire gesture and blows locally before notifying the gateway', () => {
  const source = patchEmotionsDisplaySource(UPSTREAM_DISPLAY_CC).source;
  const apply = source.split('bool StackChanAvatarDisplay::ApplyBirthdayCake')[1]?.split('\n}\n')[0];
  assert.ok(apply);
  for (const target of ['overlay', 'badge']) {
    assert.ok(apply.includes(`lv_obj_add_flag(${target}, LV_OBJ_FLAG_CLICKABLE)`));
    for (const flag of ['EVENT_BUBBLE', 'GESTURE_BUBBLE']) {
      assert.ok(apply.includes(`lv_obj_remove_flag(${target}, LV_OBJ_FLAG_${flag})`));
    }
  }
  assert.match(apply, /lv_obj_remove_flag\(label, LV_OBJ_FLAG_CLICKABLE\)/);
  assert.match(apply, /lv_obj_set_style_text_font\(label, .*current_theme_.*text_font\(\)->font\(\)/);
  assert.match(apply, /lv_label_set_text\(label, "吹"\)/);
  assert.match(apply, /lv_event_stop_bubbling\(event\)[\s\S]*lv_event_stop_processing\(event\)[\s\S]*display->StopCustomEmotionVisuals\(\);[\s\S]*display->ApplyBirthdayCake\("birthday_cake_confetti"\);[\s\S]*notifications\/stackchan\/birthday_blow/);
  assert.doesNotMatch(apply, /toggle_xiaozhi_chat_state|onClick\(/);
});

test('feeding patch isolates six big touch cards and starts each food locally before its MCP notification', () => {
  const source = patchEmotionsDisplaySource(UPSTREAM_DISPLAY_CC).source;
  const menu = source.slice(source.indexOf('bool StackChanAvatarDisplay::ApplyMiniGame'), source.indexOf('void StackChanAvatarDisplay::SetEmotion'));
  assert.match(menu, /GameGroup\(avatar\.getPanel\(\)->get\(\), 320, 240\)/);
  assert.match(menu, /LV_OBJ_FLAG_CLICKABLE/);
  for (const object of ['overlay', 'card']) {
    for (const flag of ['EVENT_BUBBLE', 'GESTURE_BUBBLE']) {
      assert.ok(menu.includes(`lv_obj_remove_flag(${object}, LV_OBJ_FLAG_${flag});`));
    }
  }
  assert.doesNotMatch(source, /lv_obj_(?:add|remove)_flag\([^;\n]*\|/, 'LVGL C++ APIs require typed individual enum flags');
  assert.match(menu, /lv_event_stop_bubbling\(event\)/);
  assert.match(menu, /lv_event_stop_processing\(event\)/);
  assert.match(menu, /i < 6/);
  assert.match(menu, /94, 76, 16/);
  assert.match(menu, /current_theme_\)->text_font\(\)->font\(\)/);
  assert.match(menu, /lv_obj_set_style_text_font\(label, font, 0\)/);
  assert.match(menu, /display->StopCustomEmotionVisuals\(\);[\s\S]*display->ApplyMiniGame\(name\);[\s\S]*notifications\/stackchan\/mini_game/);
  assert.match(menu, /menu \? 20000 : 5600/);
  assert.doesNotMatch(menu, /ToggleChatState|onClick\(\)|lv_obj_add_flag\([^;\n]*LV_OBJ_FLAG_EVENT_BUBBLE/);
});

test('all foods share hand travel and chewing, then branch into hearts/blush or squint/sweat/shake', () => {
  const source = patchEmotionsDisplaySource(UPSTREAM_DISPLAY_CC).source;
  for (const name of ['Latiao', 'Bread', 'Cake', 'Chili', 'Bittermelon']) {
    assert.match(source, new RegExp(`case MiniGame::${name}:`));
  }
  const modifier = source.slice(source.indexOf('class MiniGameModifier'), source.indexOf('}  // namespace'));
  assert.match(modifier, /Palm, wrist, thumb and three tiny fingers/);
  assert.match(modifier, /elapsed < 2800/);
  assert.match(modifier, /p \* \(4400 - p\) \/ 2200/);
  assert.match(modifier, /120 - eased \* 112 \/ 2200, 80 - eased \* 42 \/ 2200/);
  assert.match(modifier, /elapsed \/ 180 % 2 \? 22 : 8/);
  assert.match(modifier, /const bool bad = _game == MiniGame::Chili \|\| _game == MiniGame::Bittermelon/);
  assert.match(modifier, /if \(bad\)[\s\S]*make_unique<SweatDecorator>[\s\S]*else[\s\S]*make_unique<HeartDecorator>[\s\S]*make_unique<ShyDecorator>/);
  assert.match(modifier, /if \(bad\) PoseLine\(_reaction, squint/);
  assert.match(modifier, /if \(bad\) PoseLine\(_reaction, wave/);
  assert.match(modifier, /elapsed \/ 90 % 2 \? -3 : 3/);
  assert.doesNotMatch(modifier, /motion\(\)|setRgbColor|setSleeping|power_off/);
});

test('water, pretend nap and magic are geometric animations in the same cleanup generation', () => {
  const source = patchEmotionsDisplaySource(UPSTREAM_DISPLAY_CC).source;
  for (const name of MINI_GAME_EMOTIONS) {
    assert.ok(source.includes(`"${name}"`), name);
    assert.ok(patchEmotionsMcpServerSource(UPSTREAM_MCP_SERVER_CC).source.includes(`\\"${name}\\"`), name);
  }
  assert.match(source, /case MiniGame::Water:[\s\S]*0x83DBFF/);
  assert.match(source, /case MiniGame::Nap:[\s\S]*LV_RADIUS_CIRCLE/);
  assert.match(source, /lv_label_set_text\(zzz, "Z z"\)/);
  assert.match(source, /case MiniGame::Magic:[\s\S]*0x856AE8/);
  assert.match(source, /PoseSparkle\(_extra/);
  const cleanup = source.slice(source.indexOf('void StackChanAvatarDisplay::StopCustomEmotionVisuals'), source.indexOf('bool StackChanAvatarDisplay::ApplyPhotoPose'));
  assert.match(cleanup, /lv_timer_delete\(game_timer_\);[\s\S]*game_timer_ = nullptr/);
  assert.match(cleanup, /removeModifier\(game_modifier_id_\);[\s\S]*game_modifier_id_ = -1/);
  assert.ok(cleanup.indexOf('removeModifier(game_modifier_id_)') < cleanup.indexOf('avatar.removeDecorator(id)'));
  assert.ok(cleanup.indexOf('avatar.removeDecorator(id)') < cleanup.indexOf('lv_obj_delete(custom_overlay_)'));
  assert.match(source, /if \(custom_overlay_ && custom_emotion_ == emotion\) \{[\s\S]*?return;\s*\}\s*if \(PhysicalUiCovered\(\)/);
  assert.deepEqual(patchEmotionsDisplaySource(source), { changed: false, source });
  assert.throws(() => patchEmotionsDisplaySource(`${UPSTREAM_DISPLAY_CC}\n/* STACKCHAN_NATIVE_EMOTIONS_V2_PATCHED */`), /original upstream/);
});

function writeFirmwareFixture(root) {
  const boardDir = path.join(root, 'main', 'hal', 'board');
  const xiaozhiMainDir = path.join(root, 'xiaozhi-esp32', 'main');
  fs.mkdirSync(boardDir, { recursive: true });
  fs.mkdirSync(xiaozhiMainDir, { recursive: true });
  fs.writeFileSync(path.join(boardDir, 'stackchan_display.h'), UPSTREAM_HEADER, 'utf8');
  fs.writeFileSync(path.join(boardDir, 'stackchan_display.cc'), UPSTREAM_DISPLAY_CC, 'utf8');
  fs.writeFileSync(path.join(root, 'main', 'hal', 'hal_mcp.cpp'), UPSTREAM_HAL_MCP, 'utf8');
  fs.writeFileSync(path.join(xiaozhiMainDir, 'mcp_server.cc'), UPSTREAM_MCP_SERVER_CC, 'utf8');
  writePhysicalFirmwareAnchors(root);
}

function countBraces(code) {
  let depth = 0;
  for (const ch of code) {
    if (ch === '{') depth += 1;
    else if (ch === '}') depth -= 1;
  }
  return depth;
}

test('patchEmotionsDisplayHeader adds custom visual ownership idempotently', () => {
  const first = patchEmotionsDisplayHeader(UPSTREAM_HEADER);
  assert.equal(first.changed, true);
  assert.ok(first.source.includes(NATIVE_EMOTIONS_MARKER));
  assert.ok(first.source.indexOf(NATIVE_EMOTIONS_MARKER) > first.source.indexOf('int blink_modifier_id_'));
  assert.match(first.source, /int thinking_modifier_id_\s*=\s*-1;/);
  assert.match(first.source, /bool thinking_bubble_active_\s*=\s*false;/);
  assert.match(first.source, /void StopCustomEmotionVisuals\(\);/);
  assert.match(first.source, /std::vector<int> custom_decorator_ids_;/);

  const second = patchEmotionsDisplayHeader(first.source);
  assert.equal(second.changed, false);
  assert.equal(second.source, first.source);

  assert.throws(() => patchEmotionsDisplayHeader('struct Other {};'), /missing class StackChanAvatarDisplay/);
  assert.throws(
    () => patchEmotionsDisplayHeader('class StackChanAvatarDisplay { private: bool is_sleeping_ = false; };'),
    /Could not locate blink_modifier_id_/,
  );
});

test('patchEmotionsDisplaySource adds ThinkingExpressionModifier, native thinking/curious, and full lifecycle cleanup idempotently', () => {
  const first = patchEmotionsDisplaySource(UPSTREAM_DISPLAY_CC);
  assert.equal(first.changed, true);
  assert.ok(first.source.includes(NATIVE_EMOTIONS_MARKER));
  assert.equal(countBraces(first.source), 0, 'patched C++ must keep balanced braces');

  // ThinkingExpressionModifier
  assert.match(first.source, /class ThinkingExpressionModifier : public Modifier/);
  assert.match(first.source, /ThinkingExpressionModifier\(uint32_t step_interval_ms = 550\)/);
  assert.match(first.source, /kEyeX\[4\]\s*=\s*\{-55, 0, 55, 0\};/);
  assert.match(first.source, /kEyeY\[4\]\s*=\s*\{-68, -80, -68, -75\};/);
  assert.match(first.source, /kMouthR\[4\]\s*=\s*\{3570, 0, 30, 0\};/);

  assert.match(first.source, /void StackChanAvatarDisplay::StopCustomEmotionVisuals\(\)/);
  assert.match(first.source, /stackchan\.removeModifier\(thinking_modifier_id_\);\s*thinking_modifier_id_ = -1;/);
  assert.match(first.source, /avatar\.leftEye\(\)\.setPosition\(\{0, 0\}\);/);
  assert.match(first.source, /avatar\.rightEye\(\)\.setPosition\(\{0, 0\}\);/);
  assert.match(first.source, /avatar\.leftEye\(\)\.setSize\(0\);/);
  assert.match(first.source, /avatar\.rightEye\(\)\.setSize\(0\);/);
  assert.match(first.source, /avatar\.mouth\(\)\.setRotation\(0\);/);
  assert.match(first.source, /avatar\.leftEye\(\)\.setVisible\(true\);\s*avatar\.rightEye\(\)\.setVisible\(true\);/);
  assert.match(first.source, /if \(thinking_bubble_active_\)\s*\{\s*thinking_bubble_active_ = false;\s*avatar\.clearSpeech\(\);\s*\}/);

  // Native "thinking" (idempotent guard + "思考中…")
  assert.match(first.source, /if \(strcmp\(emotion, "thinking"\) == 0\)/);
  assert.match(first.source, /if \(thinking_modifier_id_ < 0\)/);
  assert.match(first.source, /avatar\.setEmotion\(Emotion::Doubt\);/);
  assert.match(first.source, /avatar\.leftEye\(\)\.setPosition\(\{-55, -68\}\);/);
  assert.match(first.source, /avatar\.rightEye\(\)\.setPosition\(\{-55, -68\}\);/);
  assert.match(first.source, /avatar\.mouth\(\)\.setRotation\(3570\);/);
  assert.match(first.source, /thinking_modifier_id_ = stackchan\.addModifier\(std::make_unique<ThinkingExpressionModifier>\(\)\);/);
  assert.match(first.source, /if \(!thinking_bubble_active_\)\s*\{\s*avatar\.setSpeech\("思考中…"\);\s*thinking_bubble_active_ = true;\s*\}/);

  // Native "curious" (wide eyes)
  assert.match(first.source, /else if \(strcmp\(emotion, "curious"\) == 0\)/);
  assert.match(first.source, /avatar\.leftEye\(\)\.setSize\(45\);/);
  assert.match(first.source, /avatar\.rightEye\(\)\.setSize\(45\);/);
  assert.match(first.source, /avatar\.leftEye\(\)\.setWeight\(100\);/);
  assert.match(first.source, /avatar\.rightEye\(\)\.setWeight\(100\);/);
  assert.match(first.source, /avatar\.leftEye\(\)\.setPosition\(\{0, -18\}\);/);
  assert.match(first.source, /avatar\.rightEye\(\)\.setPosition\(\{0, -18\}\);/);

  assert.match(first.source, /if \(strcmp\(emotion, "thinking"\) != 0 \|\| thinking_modifier_id_ < 0\)\s*\{\s*StopCustomEmotionVisuals\(\);\s*\}/);
  assert.match(first.source, /avatar\.setModifyLock\(true\);/);
  assert.match(first.source, /if \(photo_owns_modify_lock_\) \{\s*avatar\.setModifyLock\(false\);/);
  assert.match(first.source, /else if \(ApplyPhotoPose\(emotion\)\) \{\s*return;/);
  assert.match(first.source, /blink_modifier->resyncEyeWeights\(\);/);

  // Destructor cleanup before resetAvatar()
  assert.match(
    first.source,
    /DisplayLockGuard lock\(this\);\s*RemovePhysicalInteraction\(\);\s*StopCustomEmotionVisuals\(\);\s*auto& stackchan = GetStackChan\(\);\s*if \(stackchan\.hasAvatar\(\)\) \{\s*stackchan\.resetAvatar\(\);\s*\}/,
  );

  // SetChatMessage clears thinking_bubble_active_ for non-empty system/assistant text
  assert.match(
    first.source,
    /if \(role != nullptr && content != nullptr && content\[0\] != '\\0' &&\s*\(strcmp\(role, "system"\) == 0 \|\| strcmp\(role, "assistant"\) == 0\)\) \{\s*thinking_bubble_active_ = false;\s*\}/,
  );

  // ClearChatMessages clears thinking_bubble_active_
  assert.match(
    first.source,
    /ClearChatMessages\(\)[\s\S]*?stackchan\.avatar\(\)\.clearSpeech\(\);\s*thinking_bubble_active_ = false;/,
  );

  // Xiaozhi can deliver SPEAKING after the pose packet in the same scheduled batch.
  assert.match(first.source, /if \(thinking_modifier_id_ >= 0 \|\| thinking_bubble_active_ \|\| custom_overlay_\) \{\s*StopCustomEmotionVisuals\(\);\s*\}\s*GetHAL\(\)\.setRgbColor\(0, 0, 50, 0\);/);
  assert.match(first.source, /StopCustomEmotionVisuals\(\);\s*GetHAL\(\)\.setRgbColor\(0, 0, 0, 0\);/);
  assert.match(first.source, /if \(\(thinking_modifier_id_ >= 0 \|\| thinking_bubble_active_ \|\| IsPhysicalEmotion\(\)\) && custom_emotion_ != "stumped_dizzy"\) \{\s*StopCustomEmotionVisuals\(\);\s*\}\s*GetHAL\(\)\.setRgbColor\(0, 0, 0, 50\);/);

  const second = patchEmotionsDisplaySource(first.source);
  assert.equal(second.changed, false);
  assert.equal(second.source, first.source);

  assert.throws(() => patchEmotionsDisplaySource('void Other() {}'), /missing StackChanAvatarDisplay::SetEmotion/);
  assert.throws(
    () => patchEmotionsDisplaySource('void StackChanAvatarDisplay::SetEmotion(const char* emotion) {}'),
    /Could not locate ~StackChanAvatarDisplay\(\) resetAvatar\(\)/,
  );
});

test('patchEmotionsMcpServerSource advertises native emotions capability as valid JSON idempotently', () => {
  const first = patchEmotionsMcpServerSource(UPSTREAM_MCP_SERVER_CC);
  assert.equal(first.changed, true);
  assert.ok(first.source.includes(`/* ${NATIVE_EMOTIONS_MARKER} */`));

  // Verify the resulting C++ literal concatenates to valid JSON with capabilities.emotions
  const literalMatch = first.source.match(
    /"(\{\\"protocolVersion\\"(?:\\.|[^"\\])+)"\s*\n\s*"(\\"name\\"(?:\\.|[^"\\])+)" BOARD_NAME "((?:\\.|[^"\\])+)"/,
  );
  assert.ok(literalMatch, 'expected intact C++ string literal concatenation');
  const unescapeCpp = (raw) => raw.replace(/\\"/g, '"');
  const jsonText =
    `${unescapeCpp(literalMatch[1])}${unescapeCpp(literalMatch[2])}StackChan${unescapeCpp(literalMatch[3])}1.0.0"}}`;
  const parsed = JSON.parse(jsonText);
  assert.equal(parsed.protocolVersion, '2024-11-05');
  assert.deepEqual(parsed.capabilities, { tools: {}, emotions: [
    'thinking', 'curious', 'photo_sunglasses', 'photo_heart', 'photo_wink', 'photo_peace', 'photo_puffy', 'photo_star',
    ...MINI_GAME_EMOTIONS, 'game_companion_idle', 'game_wolf_clap', 'game_sunglasses_mock', 'poke_angry', 'fall_cry', 'fall_dizzy',
    ...postcards.map((theme) => `place_${theme.toLowerCase()}`), 'stumped_dizzy', 'birthday_cake_lit', 'birthday_cake_confetti',
  ] });
  assert.ok(parsed.capabilities.emotions.length <= 64, 'gateway only consumes the first 64 capabilities');
  assert.deepEqual(parsed.serverInfo, { name: 'StackChan', version: '1.0.0' });

  const second = patchEmotionsMcpServerSource(first.source);
  assert.equal(second.changed, false);
  assert.equal(second.source, first.source);

  assert.throws(() => patchEmotionsMcpServerSource('void Other() {}'), /missing McpServer::ParseMessage/);
  assert.throws(
    () => patchEmotionsMcpServerSource('void McpServer::ParseMessage() { return; }'),
    /Could not locate MCP initialize capabilities string/,
  );
});

test('patchNativeEmotionFiles and patchWerewolfHudFiles compose cleanly in BOTH orders on disk', () => {
  const runOrder = (order) => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `stackchan-emotions-${order}-`));
    try {
      writeFirmwareFixture(tmpRoot);

      if (order === 'hud-then-emotions') {
        const hudRun = patchWerewolfHudFiles(tmpRoot);
        assert.equal(hudRun.length, 3);
        assert.ok(hudRun.every((r) => r.changed));

        const emoRun = patchNativeEmotionFiles(tmpRoot);
        assert.equal(emoRun.filter((r) => r.changed).length, 11);
      } else {
        const emoRun = patchNativeEmotionFiles(tmpRoot);
        assert.equal(emoRun.filter((r) => r.changed).length, 11);

        const hudRun = patchWerewolfHudFiles(tmpRoot);
        assert.equal(hudRun.length, 3);
        assert.ok(hudRun.every((r) => r.changed));
      }

      // Second pass of both patchers is strictly idempotent
      assert.ok(patchWerewolfHudFiles(tmpRoot).every((r) => !r.changed));
      assert.ok(patchNativeEmotionFiles(tmpRoot).every((r) => !r.changed));

      const header = fs.readFileSync(path.join(tmpRoot, 'main', 'hal', 'board', 'stackchan_display.h'), 'utf8');
      const displayCc = fs.readFileSync(path.join(tmpRoot, 'main', 'hal', 'board', 'stackchan_display.cc'), 'utf8');
      const halMcp = fs.readFileSync(path.join(tmpRoot, 'main', 'hal', 'hal_mcp.cpp'), 'utf8');
      const mcpServer = fs.readFileSync(path.join(tmpRoot, 'xiaozhi-esp32', 'main', 'mcp_server.cc'), 'utf8');

      // Both markers present in shared files
      assert.ok(header.includes(WEREWOLF_HUD_MARKER));
      assert.ok(header.includes(NATIVE_EMOTIONS_MARKER));
      assert.ok(displayCc.includes(WEREWOLF_HUD_MARKER));
      assert.ok(displayCc.includes(NATIVE_EMOTIONS_MARKER));
      assert.ok(halMcp.includes(WEREWOLF_HUD_MARKER));
      assert.ok(mcpServer.includes(NATIVE_EMOTIONS_MARKER));

      // Balanced braces and both feature sets intact in stackchan_display.cc
      assert.equal(countBraces(header), 0);
      assert.equal(countBraces(displayCc), 0);
      assert.match(displayCc, /werewolf_hud_active_ && hud_subtitle_label_ != nullptr/);
      assert.match(displayCc, /thinking_bubble_active_ = false;/);
      assert.match(displayCc, /is_sleeping_ = false;\s*avatar\.setSpeech\(""\);/);
      assert.match(displayCc, /ThinkingExpressionModifier/);
      assert.match(header, /bool ApplyPlaceScenery\(const char\* emotion\);/);
      assert.match(displayCc, /DrawPostcard\(custom_overlay_, entry.theme\)/);
      assert.match(displayCc, /void stackchan_set_werewolf_hud\(/);
      assert.match(displayCc, /if \(active && IsPhysicalEmotion\(\)\) StopCustomEmotionVisuals\(\);/);

      const read = (...parts) => fs.readFileSync(path.join(tmpRoot, ...parts), 'utf8');
      const ws = read('xiaozhi-esp32', 'main', 'protocols', 'websocket_protocol.cc');
      assert.match(ws, /!stackchan_device_events_\.load\(\) \|\| !IsAudioChannelOpened\(\)/);
      assert.match(ws, /websocket_->Send\(event\)/);
      const app = read('xiaozhi-esp32', 'main', 'application.cc');
      assert.match(app, /\\\"type\\\":\\\"device_event\\\"/);
      assert.match(app, /Schedule\(\[this, payload = std::move\(payload\)\]\(\) \{/);
      const pet = read('main', 'stackchan', 'modifiers', 'head_pet.h');
      assert.match(pet, /_physical_suppressed\(\)[\s\S]*removeDecorator\(_heart_decorator_id\)[\s\S]*return;/);
      assert.match(pet, /_event_swipe = false;\s*_event_release = false;/,
        'ESP GCC rejects consuming the result of an assignment to an upstream volatile event flag');
      const servo = read('main', 'stackchan', 'motion', 'servo.cpp');
      assert.match(servo, /stop_motion_at_angle\(getCurrentAngle\(\)\);[\s\S]*if \(_physical_hold\) return;/);

      return { header, displayCc, halMcp, mcpServer };
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  };

  const hudFirst = runOrder('hud-then-emotions');
  const emotionsFirst = runOrder('emotions-then-hud');

  // Verify order independence produces identical patched sources
  assert.equal(hudFirst.header, emotionsFirst.header);
  assert.equal(hudFirst.displayCc, emotionsFirst.displayCc);
  assert.equal(hudFirst.halMcp, emotionsFirst.halMcp);
  assert.equal(hudFirst.mcpServer, emotionsFirst.mcpServer);
});

#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { MINI_GAME_EMOTIONS, MINI_GAME_HELPERS, APPLY_MINI_GAME_IMPL } from './firmware-mini-games.mjs';
import { GAME_COMPANION_EMOTIONS, GAME_COMPANION_HELPERS, APPLY_GAME_COMPANION_IMPL } from './firmware-game-companion.mjs';
import { PLACE_EMOTIONS, PLACE_HELPERS, APPLY_PLACE_IMPL } from './firmware-place-scenery.mjs';
import { BIRTHDAY_EMOTIONS, BIRTHDAY_HELPERS, APPLY_BIRTHDAY_IMPL } from './firmware-birthday-cake.mjs';
import { PHYSICAL_EMOTIONS, PHYSICAL_FIELDS, PHYSICAL_HELPERS, PHYSICAL_DISPLAY_IMPL } from './firmware-physical-interaction.mjs';
import { physicalFirmwareTargets } from './firmware-physical-wire.mjs';

export const NATIVE_EMOTIONS_MARKER = 'STACKCHAN_NATIVE_EMOTIONS_V9_PATCHED';
const LEGACY_EMOTIONS_MARKER = 'STACKCHAN_NATIVE_EMOTIONS_PATCHED';
const PHOTO_POSES = ['Sunglasses', 'Heart', 'Wink', 'Peace', 'Puffy', 'Star'];

const CUSTOM_EMOTIONS_IMPL = `/* ${NATIVE_EMOTIONS_MARKER} */
namespace {

class ThinkingExpressionModifier : public Modifier {
public:
    ThinkingExpressionModifier(uint32_t step_interval_ms = 550)
        : _step_interval_ms(step_interval_ms)
    {
        _next_tick = GetHAL().millis() + _step_interval_ms;
    }

    void _update(Modifiable& stackchan) override
    {
        if (!stackchan.hasAvatar() || stackchan.avatar().isModifyLocked()) {
            return;
        }
        uint32_t now = GetHAL().millis();
        if (now < _next_tick) {
            return;
        }
        _next_tick = now + _step_interval_ms;
        auto& avatar = stackchan.avatar();
        // Coordinate conventions verified in DefaultEyes::setPosition & Element::setRotation:
        // x in [-100..100] (-left/+right), y in [-100..100] (-up/+down), rotation in [0..3600]
        static constexpr int kEyeX[4]   = {-55, 0, 55, 0};
        static constexpr int kEyeY[4]   = {-68, -80, -68, -75};
        static constexpr int kMouthR[4] = {3570, 0, 30, 0};
        _step = (_step + 1) % 4;
        avatar.leftEye().setPosition({kEyeX[_step], kEyeY[_step]});
        avatar.rightEye().setPosition({kEyeX[_step], kEyeY[_step]});
        avatar.mouth().setRotation(kMouthR[_step]);
    }

private:
    uint32_t _step_interval_ms;
    uint32_t _next_tick = 0;
    int _step           = 0;
};

enum class PhotoPose { ${PHOTO_POSES.join(', ')} };
constexpr struct { const char* name; PhotoPose pose; } kPhotoPoses[] = {
${PHOTO_POSES.map((pose) => `    {"photo_${pose.toLowerCase()}", PhotoPose::${pose}},`).join('\n')}
};

lv_obj_t* PoseShape(lv_obj_t* parent, int x, int y, int width, int height, int radius, uint32_t color, int rotation = 0)
{
    auto* shape = lv_obj_create(parent);
    lv_obj_remove_style_all(shape);
    lv_obj_remove_flag(shape, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_remove_flag(shape, LV_OBJ_FLAG_CLICKABLE);
    lv_obj_set_size(shape, width, height);
    lv_obj_align(shape, LV_ALIGN_CENTER, x, y);
    lv_obj_set_style_bg_color(shape, lv_color_hex(color), 0);
    lv_obj_set_style_bg_opa(shape, LV_OPA_COVER, 0);
    lv_obj_set_style_radius(shape, radius, 0);
    if (rotation != 0) {
        lv_obj_set_style_transform_pivot_x(shape, width / 2, 0);
        lv_obj_set_style_transform_pivot_y(shape, height / 2, 0);
        lv_obj_set_style_transform_rotation(shape, rotation, 0);
    }
    return shape;
}

template <size_t N>
lv_obj_t* PoseLine(lv_obj_t* parent, const lv_point_precise_t (&points)[N], int x, int y, int width, uint32_t color)
{
    auto* line = lv_line_create(parent);
    lv_obj_remove_flag(line, LV_OBJ_FLAG_CLICKABLE);
    lv_line_set_points(line, points, N);
    lv_obj_set_style_line_width(line, width, 0);
    lv_obj_set_style_line_color(line, lv_color_hex(color), 0);
    lv_obj_set_style_line_rounded(line, true, 0);
    lv_obj_align(line, LV_ALIGN_CENTER, x, y);
    return line;
}

void PoseSparkle(lv_obj_t* parent, int x, int y, int size, uint32_t color)
{
    PoseShape(parent, x, y, size, size / 5, LV_RADIUS_CIRCLE, color);
    PoseShape(parent, x, y, size / 5, size, LV_RADIUS_CIRCLE, color);
    PoseShape(parent, x, y, size / 2, size / 2, 2, color, 450);
}

lv_obj_t* CreateCustomOverlay(lv_obj_t* panel)
{
    auto* overlay = lv_obj_create(panel);
    lv_obj_remove_style_all(overlay);
    lv_obj_remove_flag(overlay, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_remove_flag(overlay, LV_OBJ_FLAG_CLICKABLE);
    lv_obj_set_size(overlay, lv_pct(100), lv_pct(100));
    lv_obj_center(overlay);
    return overlay;
}

void DrawSunglasses(lv_obj_t* overlay)
{
    PoseShape(overlay, 0, -16, 86, 7, 4, 0x6CE1FF);
    for (int x : {-70, 70}) {
        PoseShape(overlay, x, -16, 73, 43, 13, 0x6CE1FF);
        PoseShape(overlay, x, -16, 65, 35, 10, 0x101725);
        PoseShape(overlay, x - 9, -17, 26, 4, 2, 0xFFF3E7, -350);
        PoseShape(overlay, x + 7, -15, 12, 3, 2, 0xFFF3E7, -350);
    }
}

void DrawRoundGlasses(lv_obj_t* overlay)
{
    // DizzyDecorator rotates two 33x36 images around (+/-70, -16).
    constexpr uint32_t frame = 0x70D5FF;
    PoseShape(overlay, 0, -16, 60, 6, 3, frame);
    for (int x : {-70, 70}) {
        auto* rim = PoseShape(overlay, x, -16, 86, 86, LV_RADIUS_CIRCLE, frame);
        lv_obj_set_style_bg_opa(rim, LV_OPA_TRANSP, 0);
        lv_obj_set_style_border_width(rim, 5, 0);
        lv_obj_set_style_border_color(rim, lv_color_hex(frame), 0);
        PoseShape(overlay, x < 0 ? -126 : 126, -20, 34, 6, 3, frame, x < 0 ? 150 : -150);
        PoseShape(overlay, x - 19, -42, 7, 7, LV_RADIUS_CIRCLE, 0xFFFFFF);
        PoseShape(overlay, x - 10, -47, 4, 4, LV_RADIUS_CIRCLE, 0xFFFFFF);
    }
}

class StumpedMouthModifier : public Modifier {
public:
    explicit StumpedMouthModifier(lv_obj_t* overlay)
    {
        static constexpr lv_point_precise_t wave[] = {{0, 10}, {9, 2}, {18, 8}, {27, 0}, {36, 8}, {45, 2}, {54, 10}};
        mouth_ = PoseLine(overlay, wave, 0, 44, 5, 0xFFF3E7);
    }

    void _update(Modifiable&) override
    {
        static constexpr int offsets[] = {-4, 0, 4, 0};
        lv_obj_set_x(mouth_, offsets[GetHAL().millis() / 90 % 4]);
    }

private:
    lv_obj_t* mouth_;
};

${MINI_GAME_HELPERS}
${GAME_COMPANION_HELPERS}
${PLACE_HELPERS}
${BIRTHDAY_HELPERS}
${PHYSICAL_HELPERS}

}  // namespace

void StackChanAvatarDisplay::StopCustomEmotionVisuals()
{
    auto& stackchan = GetStackChan();
    if (game_timer_) {
        lv_timer_delete(game_timer_);
        game_timer_ = nullptr;
    }
    if (game_modifier_id_ >= 0) {
        stackchan.removeModifier(game_modifier_id_);
        game_modifier_id_ = -1;
    }
    if (thinking_modifier_id_ >= 0) {
        stackchan.removeModifier(thinking_modifier_id_);
        thinking_modifier_id_ = -1;
    }
    if (stackchan.hasAvatar()) {
        auto& avatar = stackchan.avatar();
        if (custom_emotion_.compare(0, 6, "place_") == 0) avatar.mouth().setPosition({0, 0});
        // Decorators own their LVGL children, so destroy them before the parent overlay.
        for (auto id : custom_decorator_ids_) {
            avatar.removeDecorator(id);
        }
        avatar.leftEye().setPosition({0, 0});
        avatar.rightEye().setPosition({0, 0});
        avatar.leftEye().setSize(0);
        avatar.rightEye().setSize(0);
        avatar.mouth().setRotation(0);
        if (custom_emotion_ == "fall_dizzy") avatar.mouth().setWeight(0);
        if (custom_overlay_) {
            avatar.leftEye().setVisible(true);
            avatar.rightEye().setVisible(true);
            avatar.mouth().setVisible(true);
            avatar.setEmotion(Emotion::Neutral);
            if (auto* blink = static_cast<BlinkModifier*>(stackchan.getModifier(blink_modifier_id_))) {
                blink->resyncEyeWeights();
            }
            if (photo_owns_modify_lock_) {
                avatar.setModifyLock(false);
            }
        }
        if (thinking_bubble_active_) {
            thinking_bubble_active_ = false;
            avatar.clearSpeech();
        }
    } else {
        thinking_bubble_active_ = false;
    }
    custom_emotion_.clear();
    custom_decorator_ids_.clear();
    if (custom_overlay_) {
        lv_obj_delete(custom_overlay_);
        custom_overlay_ = nullptr;
    }
    photo_owns_modify_lock_ = false;
}

bool StackChanAvatarDisplay::ApplyPhotoPose(const char* emotion)
{
    for (const auto& entry : kPhotoPoses) {
        if (strcmp(emotion, entry.name) != 0) {
            continue;
        }
        auto& avatar = static_cast<DefaultAvatar&>(GetStackChan().avatar());
        auto* overlay = custom_overlay_ = CreateCustomOverlay(avatar.getPanel()->get());

        // The default skin centers its eyes at (+/-70, -16). Freeze modifiers
        // that honor the avatar lock (including Blink) while using those anchors.
        photo_owns_modify_lock_ = !avatar.isModifyLocked();
        avatar.setModifyLock(true);
        const auto pose = entry.pose;
        avatar.setEmotion(pose == PhotoPose::Puffy || pose == PhotoPose::Wink ? Emotion::Neutral : Emotion::Happy);
        const bool overlayEyes = pose == PhotoPose::Sunglasses || pose == PhotoPose::Heart || pose == PhotoPose::Star;
        avatar.leftEye().setVisible(!overlayEyes);
        avatar.rightEye().setVisible(!overlayEyes && pose != PhotoPose::Wink);
        avatar.mouth().setVisible(false);

        constexpr uint32_t white = 0xFFF3E7;
        constexpr uint32_t pink = 0xFF779D;
        constexpr uint32_t gold = 0xFFD545;
        static constexpr lv_point_precise_t smile[] = {{0, 0}, {8, 8}, {20, 12}, {32, 8}, {40, 0}};
        static constexpr lv_point_precise_t wink[] = {{0, 8}, {7, 2}, {15, 0}, {23, 2}, {30, 8}};

        switch (pose) {
            case PhotoPose::Sunglasses:
                DrawSunglasses(overlay);
                PoseLine(overlay, smile, 6, 40, 5, white);
                break;
            case PhotoPose::Heart:
                for (int x : {-70, 70}) {
                    auto heart = std::make_unique<HeartDecorator>(overlay, 0, 0);
                    heart->setPosition(x, -16);
                    heart->setRotation(0);
                    custom_decorator_ids_.push_back(avatar.addDecorator(std::move(heart)));
                }
                custom_decorator_ids_.push_back(avatar.addDecorator(std::make_unique<ShyDecorator>(overlay)));
                PoseLine(overlay, smile, 0, 40, 7, white);
                break;
            case PhotoPose::Wink:
                avatar.leftEye().setSize(72);
                PoseShape(overlay, -74, -20, 7, 7, LV_RADIUS_CIRCLE, 0x171C33);
                PoseLine(overlay, wink, 70, -16, 6, white);
                custom_decorator_ids_.push_back(avatar.addDecorator(std::make_unique<ShyDecorator>(overlay)));
                PoseLine(overlay, smile, 0, 40, 7, white);
                break;
            case PhotoPose::Peace:
                for (auto* eye : {&avatar.leftEye(), &avatar.rightEye()}) {
                    eye->setSize(60);
                }
                PoseShape(overlay, 125, 53, 26, 25, 9, gold);
                PoseShape(overlay, 116, 35, 10, 38, 5, gold, -280);
                PoseShape(overlay, 134, 33, 10, 42, 5, gold, 230);
                PoseSparkle(overlay, 120, -6, 16, white);
                PoseLine(overlay, smile, 0, 40, 8, white);
                break;
            case PhotoPose::Puffy:
                for (auto* eye : {&avatar.leftEye(), &avatar.rightEye()}) {
                    eye->setSize(88);
                    eye->setPosition({0, -38});
                }
                for (int x : {-85, 85}) {
                    PoseShape(overlay, x, 28, 46, 34, LV_RADIUS_CIRCLE, pink);
                    PoseShape(overlay, x - 7, 21, 12, 6, LV_RADIUS_CIRCLE, 0xFFBDCF);
                }
                PoseShape(overlay, 0, 45, 16, 12, LV_RADIUS_CIRCLE, pink);
                PoseShape(overlay, 0, 45, 6, 4, LV_RADIUS_CIRCLE, 0x661A40);
                break;
            case PhotoPose::Star:
                for (int x : {-70, 70}) {
                    PoseSparkle(overlay, x, -16, 45, gold);
                    PoseShape(overlay, x - 3, -19, 9, 9, LV_RADIUS_CIRCLE, white);
                    PoseSparkle(overlay, x + (x < 0 ? -30 : 30), -40, 16, white);
                }
                PoseShape(overlay, 0, 42, 39, 20, LV_RADIUS_CIRCLE, white);
                PoseShape(overlay, 0, 45, 24, 8, LV_RADIUS_CIRCLE, pink);
                break;
        }
        return true;
    }
    return false;
}

${APPLY_MINI_GAME_IMPL}
${APPLY_GAME_COMPANION_IMPL}
${APPLY_PLACE_IMPL}
${APPLY_BIRTHDAY_IMPL}
${PHYSICAL_DISPLAY_IMPL}

void StackChanAvatarDisplay::SetEmotion(const char* emotion)`;

const SET_EMOTION_OPEN_REPLACEMENT = `    if (PhysicalUiCovered() && (${PHYSICAL_EMOTIONS.map((name) => `strcmp(emotion, "${name}") == 0`).join(' || ')})) return;
    if (strcmp(emotion, "thinking") != 0 || thinking_modifier_id_ < 0) {
        StopCustomEmotionVisuals();
    }
    if (strcmp(emotion, "thinking") == 0) {
        bool started_thinking = false;
        if (thinking_modifier_id_ < 0) {
            avatar.setEmotion(Emotion::Doubt);
            avatar.leftEye().setPosition({-55, -68});
            avatar.rightEye().setPosition({-55, -68});
            avatar.mouth().setRotation(3570);
            thinking_modifier_id_ = stackchan.addModifier(std::make_unique<ThinkingExpressionModifier>());
            started_thinking      = true;
        }
        if (!thinking_bubble_active_) {
            avatar.setSpeech("思考中…");
            thinking_bubble_active_ = true;
        }
        if (!started_thinking) {
            return;
        }
    } else if (strcmp(emotion, "curious") == 0) {
        avatar.setEmotion(Emotion::Neutral);
        avatar.leftEye().setSize(45);
        avatar.rightEye().setSize(45);
        avatar.leftEye().setWeight(100);
        avatar.rightEye().setWeight(100);
        avatar.leftEye().setPosition({0, -18});
        avatar.rightEye().setPosition({0, -18});
    } else if (strcmp(emotion, "stumped_dizzy") == 0) {
        custom_emotion_ = emotion;
        auto* overlay = custom_overlay_ = CreateCustomOverlay(static_cast<DefaultAvatar&>(avatar).getPanel()->get());
        photo_owns_modify_lock_ = !avatar.isModifyLocked();
        avatar.setModifyLock(true);
        avatar.setEmotion(Emotion::Doubt);
        avatar.leftEye().setVisible(false);
        avatar.rightEye().setVisible(false);
        avatar.mouth().setVisible(false);
        custom_decorator_ids_.push_back(avatar.addDecorator(std::make_unique<DizzyDecorator>(overlay, 0, 90)));
        DrawRoundGlasses(overlay);
        custom_decorator_ids_.push_back(avatar.addDecorator(std::make_unique<SweatDecorator>(overlay, 0, 180)));
        game_modifier_id_ = stackchan.addModifier(std::make_unique<StumpedMouthModifier>(overlay));
        avatar.setSpeech("难住我了…");
        thinking_bubble_active_ = true;
        return;
    } else if (ApplyPhysicalEmotion(emotion)) {
        return;
    } else if (ApplyMiniGame(emotion)) {
        return;
    } else if (ApplyGameCompanion(emotion)) {
        return;
    } else if (ApplyPlaceScenery(emotion)) {
        return;
    } else if (ApplyBirthdayCake(emotion)) {
        return;
    } else if (ApplyPhotoPose(emotion)) {
        return;
    } else if (strcmp(emotion, "neutral") == 0) {`;

const MCP_INIT_CAPABILITIES_RAW =
  '"{\\"protocolVersion\\":\\"2024-11-05\\",\\"capabilities\\":{\\"tools\\":{}},\\"serverInfo\\":{"';
const MCP_INIT_CAPABILITIES_PATCHED =
  MCP_INIT_CAPABILITIES_RAW.replace('{}', () => `{},\\"emotions\\":${JSON.stringify([
    'thinking', 'curious', ...PHOTO_POSES.map((pose) => `photo_${pose.toLowerCase()}`),
    ...MINI_GAME_EMOTIONS, ...GAME_COMPANION_EMOTIONS, ...PHYSICAL_EMOTIONS, ...PLACE_EMOTIONS, 'stumped_dizzy', ...BIRTHDAY_EMOTIONS,
  ]).replaceAll('"', '\\"')}`);

function replaceOnce(text, pattern, replacement, label) {
  if (typeof pattern === 'string') {
    if (!text.includes(pattern)) {
      throw new Error(`Could not locate ${label}.`);
    }
    return text.replace(pattern, () => replacement);
  }
  if (!pattern.test(text)) {
    throw new Error(`Could not locate ${label}.`);
  }
  return text.replace(pattern, replacement);
}

function isPatched(text) {
  if (text.includes(NATIVE_EMOTIONS_MARKER)) return true;
  if (text.includes(LEGACY_EMOTIONS_MARKER) || /STACKCHAN_NATIVE_EMOTIONS_V[2345678]_PATCHED/.test(text)) {
    throw new Error('Legacy native emotion patch found; apply this patch to the original upstream files.');
  }
  return false;
}

export function patchEmotionsDisplayHeader(source) {
  const text = String(source || '');
  if (!text.includes('class StackChanAvatarDisplay')) {
    throw new Error('Unexpected stackchan_display.h: missing class StackChanAvatarDisplay.');
  }
  if (isPatched(text)) {
    return { changed: false, source: text };
  }
  const patched = replaceOnce(
    text,
    /^(([ \t]*)int\s+blink_modifier_id_\s*=\s*-1;)/m,
    (_match, fullLine, indent) =>
      `${fullLine}\n`
      + `${indent}/* ${NATIVE_EMOTIONS_MARKER} */\n`
      + `${indent}int thinking_modifier_id_           = -1;\n`
      + `${indent}bool thinking_bubble_active_        = false;\n`
      + `${indent}lv_obj_t* custom_overlay_           = nullptr;\n`
      + `${indent}std::vector<int> custom_decorator_ids_;\n`
      + `${indent}bool photo_owns_modify_lock_        = false;\n`
      + `${indent}int game_modifier_id_              = -1;\n`
      + `${indent}lv_timer_t* game_timer_            = nullptr;\n`
      + `${indent}std::string custom_emotion_;\n`
      + `${indent}void StopCustomEmotionVisuals();\n`
      + `${indent}bool ApplyMiniGame(const char* emotion);\n`
      + `${indent}bool ApplyGameCompanion(const char* emotion);\n`
      + `${indent}bool ApplyPlaceScenery(const char* emotion);\n`
      + `${indent}bool ApplyBirthdayCake(const char* emotion);\n`
      + `${indent}bool ApplyPhotoPose(const char* emotion);\n${PHYSICAL_FIELDS}`,
    'blink_modifier_id_ in stackchan_display.h',
  );
  let withIncludes = replaceOnce(patched, '#pragma once',
    '#pragma once\n#include <vector>\n#define STACKCHAN_PHYSICAL_INTERACTION 1', 'pragma in stackchan_display.h');
  if (!withIncludes.includes('#include <string>')) {
    withIncludes = replaceOnce(withIncludes, '#include <memory>', '#include <memory>\n#include <string>', 'memory include in stackchan_display.h');
  }
  return {
    changed: true,
    source: withIncludes,
  };
}

export function patchEmotionsDisplaySource(source) {
  const text = String(source || '');
  if (!text.includes('StackChanAvatarDisplay::SetEmotion(')) {
    throw new Error('Unexpected stackchan_display.cc: missing StackChanAvatarDisplay::SetEmotion().');
  }
  if (isPatched(text)) {
    return { changed: false, source: text };
  }

  let patched = text;

  patched = replaceOnce(
    patched,
    /([ \t]*)auto&\s+stackchan\s*=\s*GetStackChan\(\);\r?\n[ \t]*if\s*\(stackchan\.hasAvatar\(\)\)\s*\{\r?\n[ \t]*stackchan\.resetAvatar\(\);\r?\n[ \t]*\}/,
    (_match, indent) =>
      `${indent}DisplayLockGuard lock(this);\n`
      + `${indent}RemovePhysicalInteraction();\n`
      + `${indent}StopCustomEmotionVisuals();\n`
      + `${indent}auto& stackchan = GetStackChan();\n`
      + `${indent}if (stackchan.hasAvatar()) {\n`
      + `${indent}    stackchan.resetAvatar();\n`
      + `${indent}}`,
    '~StackChanAvatarDisplay() resetAvatar() cleanup in stackchan_display.cc',
  );
  patched = replaceOnce(patched, '#include "stackchan_display.h"',
    '#include "stackchan_display.h"\n#include <application.h>\n#include <atomic>\n#include <cmath>\n#include <esp_random.h>\n#include <functional>', 'display include');
  patched = replaceOnce(patched, /[ \t]*avatar->getPanel\(\)->onClick\(\)\.connect\(\[\]\(\) \{[\s\S]*?hal_bridge::toggle_xiaozhi_chat_state\(\);[\s\S]*?^    \}\);\r?\n/m, '',
    'avatar panel native click/toggle callback');
  patched = replaceOnce(patched, /    stackchan\.addModifier\(std::make_unique<HeadPetModifier>\(\)\);\r?\n    stackchan\.addModifier\(std::make_unique<ImuEventModifier>\(\)\);/,
    '    InstallPhysicalInteraction();', 'native HeadPetModifier and ImuEventModifier registration');
  patched = replaceOnce(patched, 'auto lvgl_theme = static_cast<LvglTheme*>(theme);',
    'current_theme_ = theme;\n    auto lvgl_theme = static_cast<LvglTheme*>(theme);', 'SetTheme current font');

  patched = replaceOnce(
    patched,
    'void StackChanAvatarDisplay::SetEmotion(const char* emotion)',
    CUSTOM_EMOTIONS_IMPL,
    'StackChanAvatarDisplay::SetEmotion() definition in stackchan_display.cc',
  );

  patched = replaceOnce(
    patched,
    /^[ \t]*if\s*\(\s*strcmp\s*\(\s*emotion\s*,\s*"neutral"\s*\)\s*==\s*0\s*\)\s*\{/m,
    () => `    if (custom_overlay_ && custom_emotion_ == emotion) {
        // TTS captions may have replaced the bubble without resetting the overlay.
        if (custom_emotion_ == "stumped_dizzy" && !thinking_bubble_active_) {
            avatar.setSpeech("难住我了…");
            thinking_bubble_active_ = true;
        }
        return;
    }
${SET_EMOTION_OPEN_REPLACEMENT}`,
    'SetEmotion() neutral dispatch start in stackchan_display.cc',
  );

  patched = replaceOnce(
    patched,
    /^(([ \t]*)if\s*\(\s*strcmp\s*\(\s*role\s*,\s*"system"\s*\)\s*==\s*0\s*\)\s*\{)/m,
    (_match, fullLine, indent) =>
      `${indent}if (role != nullptr && content != nullptr && content[0] != '\\0' &&\n`
      + `${indent}    (strcmp(role, "system") == 0 || strcmp(role, "assistant") == 0)) {\n`
      + `${indent}    thinking_bubble_active_ = false;\n`
      + `${indent}}\n\n`
      + `${fullLine}`,
    'SetChatMessage() system role branch in stackchan_display.cc',
  );

  patched = replaceOnce(
    patched,
    /(\bvoid\s+StackChanAvatarDisplay::ClearChatMessages\s*\(\s*\)\s*\{[\s\S]*?)(([ \t]*)stackchan\.avatar\(\)\.clearSpeech\(\);)/,
    (_match, prefix, clearLine, indent) =>
      `${prefix}${clearLine}\n${indent}thinking_bubble_active_ = false;`,
    'ClearChatMessages() clearSpeech() in stackchan_display.cc',
  );

  const thinkingActive = 'thinking_modifier_id_ >= 0 || thinking_bubble_active_';
  for (const [label, pattern, condition] of [
    ['LISTENING', /^(([ \t]*)GetHAL\(\)\.setRgbColor\(0,\s*0,\s*50,\s*0\);)/m, `${thinkingActive} || custom_overlay_`],
    ['STANDBY', /^(([ \t]*)GetHAL\(\)\.setRgbColor\(0,\s*0,\s*0,\s*0\);)/m, ''],
    // The deferred SPEAKING status can arrive after SetEmotion(photo_*).
    ['SPEAKING', /^(([ \t]*)GetHAL\(\)\.setRgbColor\(0,\s*0,\s*0,\s*50\);)/m, `(${thinkingActive} || IsPhysicalEmotion()) && custom_emotion_ != "stumped_dizzy"`],
  ]) {
    patched = replaceOnce(
      patched,
      pattern,
      (_match, fullLine, indent) => (
        condition
          ? `${indent}if (${condition}) {\n${indent}    StopCustomEmotionVisuals();\n${indent}}\n${fullLine}`
          : `${indent}StopCustomEmotionVisuals();\n${fullLine}`
      ),
      `SetStatus() ${label} RGB anchor in stackchan_display.cc`,
    );
  }

  return { changed: true, source: patched };
}

export function patchEmotionsMcpServerSource(source) {
  const text = String(source || '');
  if (!text.includes('McpServer::ParseMessage')) {
    throw new Error('Unexpected mcp_server.cc: missing McpServer::ParseMessage.');
  }
  if (isPatched(text)) {
    return { changed: false, source: text };
  }
  const idx = text.indexOf(MCP_INIT_CAPABILITIES_RAW);
  if (idx < 0) {
    throw new Error('Could not locate MCP initialize capabilities string in mcp_server.cc.');
  }
  const lineStart = text.lastIndexOf('\n', idx) + 1;
  const linePrefix = text.slice(lineStart, idx);
  const indent = /^[ \t]*$/.test(linePrefix) ? linePrefix : '';
  const patched =
    `${text.slice(0, idx)}`
    + `/* ${NATIVE_EMOTIONS_MARKER} */\n`
    + `${indent}${MCP_INIT_CAPABILITIES_PATCHED}`
    + `${text.slice(idx + MCP_INIT_CAPABILITIES_RAW.length)}`;
  return { changed: true, source: patched };
}

export function patchNativeEmotionFiles(firmwareDir) {
  const root = path.resolve(firmwareDir);
  const targets = [
    {
      file: path.join(root, 'main', 'hal', 'board', 'stackchan_display.h'),
      fn: patchEmotionsDisplayHeader,
    },
    {
      file: path.join(root, 'main', 'hal', 'board', 'stackchan_display.cc'),
      fn: patchEmotionsDisplaySource,
    },
    {
      file: path.join(root, 'xiaozhi-esp32', 'main', 'mcp_server.cc'),
      fn: patchEmotionsMcpServerSource,
    },
    ...physicalFirmwareTargets(replaceOnce, NATIVE_EMOTIONS_MARKER).map(({ file, fn }) => ({ file: path.join(root, ...file), fn })),
  ];
  const results = targets.map(({ file, fn }) => {
    if (!fs.existsSync(file)) {
      throw new Error(`Required firmware file not found: ${file}`);
    }
    return { target: file, ...fn(fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n')) };
  });
  return results.map(({ target, changed, source }) => {
    if (changed) fs.writeFileSync(target, source, 'utf8');
    return { target, changed };
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = process.argv[2] || '.';
  for (const r of patchNativeEmotionFiles(dir)) {
    console.log(`[patch-firmware-emotions] ${r.changed ? 'patched' : 'already patched'}: ${r.target}`);
  }
}

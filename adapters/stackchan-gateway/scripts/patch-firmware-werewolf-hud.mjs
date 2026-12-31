#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { patchScreenImageFiles } from './firmware-screen-image.mjs';

export const WEREWOLF_HUD_MARKER = 'STACKCHAN_WEREWOLF_HUD_PATCHED';

const HEADER_PRIVATE_SNIPPET = `    void CreateIdleMotionModifier();

#define STACKCHAN_HAS_WEREWOLF_HUD 1
    /* ${WEREWOLF_HUD_MARKER} */
    bool werewolf_hud_active_ = false;
    const lv_font_t* hud_text_font_ = nullptr;
    lv_obj_t* hud_top_bar_ = nullptr;
    lv_obj_t* hud_phase_label_ = nullptr;
    lv_obj_t* hud_speaker_pill_ = nullptr;
    lv_obj_t* hud_speaker_label_ = nullptr;
    lv_obj_t* hud_seats_row_ = nullptr;
    lv_obj_t* hud_seat_chips_[9] = {nullptr};
    lv_obj_t* hud_subtitle_box_ = nullptr;
    lv_obj_t* hud_subtitle_label_ = nullptr;
    void CreateWerewolfHudUI();`;

const HEADER_PUBLIC_SNIPPET = `    lv_disp_t* GetLvglDisplay();
    void SetWerewolfHud(bool active, const std::string& theme, const std::string& phase_title,
                        const std::string& speaker, int alive_mask, int speaking_seat, int human_seat,
                        const std::string& subtitle);`;

const DISPLAY_HUD_IMPL = `
void StackChanAvatarDisplay::CreateWerewolfHudUI()
{
    if (current_theme_ != nullptr) {
        auto lvgl_theme = static_cast<LvglTheme*>(current_theme_);
        if (lvgl_theme->text_font() != nullptr) hud_text_font_ = lvgl_theme->text_font()->font();
    }
    auto init_box = [](lv_obj_t* obj, int32_t w, int32_t h, lv_align_t align, int32_t x, int32_t y, int32_t r,
                       uint32_t bg, lv_opa_t opa, int32_t bw, uint32_t bc) {
        lv_obj_set_size(obj, w, h);
        lv_obj_align(obj, align, x, y);
        lv_obj_set_style_radius(obj, r, 0);
        lv_obj_set_style_bg_color(obj, lv_color_hex(bg), 0);
        lv_obj_set_style_bg_opa(obj, opa, 0);
        lv_obj_set_style_border_width(obj, bw, 0);
        if (bw > 0) lv_obj_set_style_border_color(obj, lv_color_hex(bc), 0);
        lv_obj_remove_flag(obj, LV_OBJ_FLAG_SCROLLABLE);
        lv_obj_add_flag(obj, LV_OBJ_FLAG_HIDDEN);
    };

    lv_obj_t* scr = lv_screen_active();

    hud_top_bar_ = lv_obj_create(scr);
    init_box(hud_top_bar_, 320, 28, LV_ALIGN_TOP_MID, 0, 0, 0, 0x0F1E3D, LV_OPA_COVER, 0, 0);
    lv_obj_set_style_pad_all(hud_top_bar_, 0, 0);
    lv_obj_set_style_pad_hor(hud_top_bar_, 8, 0);

    hud_phase_label_ = lv_label_create(hud_top_bar_);
    lv_obj_set_width(hud_phase_label_, 304);
    lv_label_set_long_mode(hud_phase_label_, LV_LABEL_LONG_MODE_CLIP);
    lv_obj_set_style_text_color(hud_phase_label_, lv_color_hex(0xFFFFFF), 0);
    if (hud_text_font_ != nullptr) lv_obj_set_style_text_font(hud_phase_label_, hud_text_font_, 0);
    lv_obj_align(hud_phase_label_, LV_ALIGN_LEFT_MID, 0, 0);
    lv_label_set_text(hud_phase_label_, "");

    hud_speaker_pill_ = lv_obj_create(scr);
    init_box(hud_speaker_pill_, LV_SIZE_CONTENT, 24, LV_ALIGN_TOP_RIGHT, -6, 32, 12, 0x1E293B, LV_OPA_COVER, 1, 0x38BDF8);
    lv_obj_set_style_max_width(hud_speaker_pill_, 156, 0);
    lv_obj_set_style_pad_ver(hud_speaker_pill_, 2, 0);
    lv_obj_set_style_pad_hor(hud_speaker_pill_, 8, 0);

    hud_speaker_label_ = lv_label_create(hud_speaker_pill_);
    lv_label_set_long_mode(hud_speaker_label_, LV_LABEL_LONG_MODE_CLIP);
    lv_obj_set_style_max_width(hud_speaker_label_, 138, 0);
    lv_obj_set_style_text_color(hud_speaker_label_, lv_color_hex(0xF8FAFC), 0);
    if (hud_text_font_ != nullptr) lv_obj_set_style_text_font(hud_speaker_label_, hud_text_font_, 0);
    lv_obj_align(hud_speaker_label_, LV_ALIGN_CENTER, 0, 0);
    lv_label_set_text(hud_speaker_label_, "");

    hud_seats_row_ = lv_obj_create(scr);
    init_box(hud_seats_row_, 312, 24, LV_ALIGN_BOTTOM_MID, 0, -60, 0, 0x000000, LV_OPA_TRANSP, 0, 0);
    lv_obj_set_style_pad_all(hud_seats_row_, 0, 0);

    for (int i = 0; i < 9; ++i) {
        lv_obj_t* chip = lv_obj_create(hud_seats_row_);
        lv_obj_set_size(chip, 30, 22);
        lv_obj_set_pos(chip, i * 34 + 3, 1);
        lv_obj_set_style_radius(chip, 6, 0);
        lv_obj_set_style_border_width(chip, 0, 0);
        lv_obj_set_style_bg_color(chip, lv_color_hex(0x166534), 0);
        lv_obj_set_style_bg_opa(chip, LV_OPA_COVER, 0);
        lv_obj_set_style_pad_all(chip, 0, 0);
        lv_obj_remove_flag(chip, LV_OBJ_FLAG_SCROLLABLE);

        lv_obj_t* num_label = lv_label_create(chip);
        char num_text[2] = {static_cast<char>('1' + i), '\\0'};
        lv_label_set_text(num_label, num_text);
        lv_obj_set_style_text_color(num_label, lv_color_hex(0xFFFFFF), 0);
        lv_obj_center(num_label);
        hud_seat_chips_[i] = chip;
    }

    hud_subtitle_box_ = lv_obj_create(scr);
    init_box(hud_subtitle_box_, 312, 54, LV_ALIGN_BOTTOM_MID, 0, -4, 10, 0x0B1220, 235, 1, 0x334155);
    lv_obj_set_style_pad_ver(hud_subtitle_box_, 4, 0);
    lv_obj_set_style_pad_hor(hud_subtitle_box_, 8, 0);

    hud_subtitle_label_ = lv_label_create(hud_subtitle_box_);
    lv_obj_set_width(hud_subtitle_label_, 296);
    lv_label_set_long_mode(hud_subtitle_label_, LV_LABEL_LONG_MODE_WRAP);
    lv_obj_set_style_text_color(hud_subtitle_label_, lv_color_hex(0xFFFFFF), 0);
    if (hud_text_font_ != nullptr) lv_obj_set_style_text_font(hud_subtitle_label_, hud_text_font_, 0);
    lv_obj_align(hud_subtitle_label_, LV_ALIGN_TOP_LEFT, 0, 0);
    lv_label_set_text(hud_subtitle_label_, "");
}

void StackChanAvatarDisplay::SetWerewolfHud(bool active, const std::string& theme, const std::string& phase_title,
                                            const std::string& speaker, int alive_mask, int speaking_seat,
                                            int human_seat, const std::string& subtitle)
{
    DisplayLockGuard lock(this);
#ifdef STACKCHAN_PHYSICAL_INTERACTION
    if (active && IsPhysicalEmotion()) StopCustomEmotionVisuals();
#endif
    werewolf_hud_active_ = active;
    if (!hud_top_bar_ || !hud_speaker_pill_ || !hud_seats_row_ || !hud_subtitle_box_) return;

    if (!active) {
        lv_obj_add_flag(hud_top_bar_, LV_OBJ_FLAG_HIDDEN);
        lv_obj_add_flag(hud_speaker_pill_, LV_OBJ_FLAG_HIDDEN);
        lv_obj_add_flag(hud_seats_row_, LV_OBJ_FLAG_HIDDEN);
        lv_obj_add_flag(hud_subtitle_box_, LV_OBJ_FLAG_HIDDEN);
        return;
    }

    auto& stackchan = GetStackChan();
    if (stackchan.hasAvatar()) stackchan.avatar().clearSpeech();

    uint32_t bar_hex = (theme == "night") ? 0x0F1E3D : (theme == "vote") ? 0x7F1D1D : (theme == "review") ? 0x4C1D95 : 0x8C5A00;
    lv_obj_set_style_bg_color(hud_top_bar_, lv_color_hex(bar_hex), 0);
    lv_label_set_text(hud_phase_label_, phase_title.c_str());
    lv_obj_remove_flag(hud_top_bar_, LV_OBJ_FLAG_HIDDEN);
    lv_obj_move_foreground(hud_top_bar_);

    if (speaker.empty()) {
        lv_obj_add_flag(hud_speaker_pill_, LV_OBJ_FLAG_HIDDEN);
    } else {
        lv_label_set_text(hud_speaker_label_, speaker.c_str());
        lv_obj_remove_flag(hud_speaker_pill_, LV_OBJ_FLAG_HIDDEN);
        lv_obj_move_foreground(hud_speaker_pill_);
    }

    for (int i = 0; i < 9; ++i) {
        lv_obj_t* chip = hud_seat_chips_[i];
        if (!chip) continue;
        int seat = i + 1;
        bool alive = ((alive_mask >> i) & 1) != 0;
        lv_color_t text_col = lv_color_hex(alive ? 0xFFFFFF : 0x94A3B8);
        lv_obj_set_style_bg_color(chip, lv_color_hex(alive ? 0x166534 : 0x334155), 0);
        lv_obj_set_style_text_color(chip, text_col, 0);
        if (lv_obj_t* lbl = lv_obj_get_child(chip, 0); lbl != nullptr) lv_obj_set_style_text_color(lbl, text_col, 0);
        if (seat == speaking_seat) {
            lv_obj_set_style_border_width(chip, 2, 0);
            lv_obj_set_style_border_color(chip, lv_color_hex(0x38BDF8), 0);
        } else if (seat == human_seat) {
            lv_obj_set_style_border_width(chip, 2, 0);
            lv_obj_set_style_border_color(chip, lv_color_hex(0xF59E0B), 0);
        } else {
            lv_obj_set_style_border_width(chip, 0, 0);
        }
    }
    lv_obj_remove_flag(hud_seats_row_, LV_OBJ_FLAG_HIDDEN);
    lv_obj_move_foreground(hud_seats_row_);

    if (!subtitle.empty()) lv_label_set_text(hud_subtitle_label_, subtitle.c_str());
    lv_obj_remove_flag(hud_subtitle_box_, LV_OBJ_FLAG_HIDDEN);
    lv_obj_move_foreground(hud_subtitle_box_);
}

void stackchan_set_werewolf_hud(bool active, const std::string& theme, const std::string& phase_title,
                                const std::string& speaker, int alive_mask, int speaking_seat, int human_seat,
                                const std::string& subtitle)
{
    if (s_active_stackchan_display != nullptr) {
        s_active_stackchan_display->SetWerewolfHud(active, theme, phase_title, speaker, alive_mask, speaking_seat,
                                                   human_seat, subtitle);
    }
}
`;

const HAL_MCP_FORWARD_DECL = `/* ${WEREWOLF_HUD_MARKER} */
void stackchan_set_werewolf_hud(bool active, const std::string& theme, const std::string& phase_title,
                                const std::string& speaker, int alive_mask, int speaking_seat, int human_seat,
                                const std::string& subtitle);

void Hal::xiaozhi_mcp_init()`;

const HAL_MCP_TOOL_REG = `
    mclog::tagInfo(_tag, "add screen.set_werewolf_hud tool");
    mcp_server.AddTool(
        "self.screen.set_werewolf_hud",
        "Render or hide the Werewolf game HUD overlay (phase bar, speaker pill, 9-seat status row, 2-line subtitle).",
        PropertyList({Property("active", kPropertyTypeBoolean, false),
                      Property("theme", kPropertyTypeString, std::string("day")),
                      Property("phase_title", kPropertyTypeString, std::string("")),
                      Property("speaker", kPropertyTypeString, std::string("")),
                      Property("alive_mask", kPropertyTypeInteger, 511, 0, 511),
                      Property("speaking_seat", kPropertyTypeInteger, 0, 0, 9),
                      Property("human_seat", kPropertyTypeInteger, 0, 0, 9),
                      Property("subtitle", kPropertyTypeString, std::string(""))}),
        [](const PropertyList& properties) -> ReturnValue {
            bool active             = properties["active"].value<bool>();
            std::string theme       = properties["theme"].value<std::string>();
            std::string phase_title = properties["phase_title"].value<std::string>();
            std::string speaker     = properties["speaker"].value<std::string>();
            int alive_mask          = properties["alive_mask"].value<int>();
            int speaking_seat       = properties["speaking_seat"].value<int>();
            int human_seat          = properties["human_seat"].value<int>();
            std::string subtitle    = properties["subtitle"].value<std::string>();
            stackchan_set_werewolf_hud(active, theme, phase_title, speaker, alive_mask, speaking_seat, human_seat,
                                       subtitle);
            return true;
        });
}`;

function replaceOnce(text, pattern, replacement, label) {
  if (typeof pattern === 'string') {
    if (!text.includes(pattern)) {
      throw new Error(`Could not locate ${label}.`);
    }
    return text.replace(pattern, replacement);
  }
  if (!pattern.test(text)) {
    throw new Error(`Could not locate ${label}.`);
  }
  return text.replace(pattern, replacement);
}

export function patchStackChanDisplayHeader(source) {
  const text = String(source || '');
  if (!text.includes('class StackChanAvatarDisplay')) {
    throw new Error('Unexpected stackchan_display.h: missing class StackChanAvatarDisplay.');
  }
  if (text.includes(WEREWOLF_HUD_MARKER)) {
    return { changed: false, source: text };
  }
  let patched = text;
  if (!patched.includes('#include <string>')) {
    patched = replaceOnce(
      patched,
      '#include <memory>',
      '#include <memory>\n#include <string>',
      '#include <memory> in stackchan_display.h',
    );
  }
  patched = replaceOnce(
    patched,
    '    void CreateIdleMotionModifier();',
    HEADER_PRIVATE_SNIPPET,
    'CreateIdleMotionModifier() in stackchan_display.h',
  );
  patched = replaceOnce(
    patched,
    '    lv_disp_t* GetLvglDisplay();',
    HEADER_PUBLIC_SNIPPET,
    'GetLvglDisplay() in stackchan_display.h',
  );
  return { changed: true, source: patched };
}

export function patchStackChanDisplaySource(source) {
  const text = String(source || '');
  if (!text.includes('StackChanAvatarDisplay::SetupUI()')) {
    throw new Error('Unexpected stackchan_display.cc: missing StackChanAvatarDisplay::SetupUI().');
  }
  if (text.includes(WEREWOLF_HUD_MARKER)) {
    return { changed: false, source: text };
  }
  let patched = text;
  patched = replaceOnce(
    patched,
    '#define TAG "StackChanAvatarDisplay"',
    '#define TAG "StackChanAvatarDisplay"\n\nstatic StackChanAvatarDisplay* s_active_stackchan_display = nullptr;',
    'TAG macro in stackchan_display.cc',
  );
  patched = replaceOnce(
    patched,
    '    if (preview_image_ != nullptr) {\n        lv_obj_del(preview_image_);\n    }',
    `    if (s_active_stackchan_display == this) s_active_stackchan_display = nullptr;
    if (hud_top_bar_ != nullptr) lv_obj_del(hud_top_bar_);
    if (hud_speaker_pill_ != nullptr) lv_obj_del(hud_speaker_pill_);
    if (hud_seats_row_ != nullptr) lv_obj_del(hud_seats_row_);
    if (hud_subtitle_box_ != nullptr) lv_obj_del(hud_subtitle_box_);

    if (preview_image_ != nullptr) {
        lv_obj_del(preview_image_);
    }`,
    '~StackChanAvatarDisplay() preview_image_ cleanup in stackchan_display.cc',
  );
  patched = replaceOnce(
    patched,
    '    lv_obj_add_flag(preview_image_, LV_OBJ_FLAG_HIDDEN);',
    '    lv_obj_add_flag(preview_image_, LV_OBJ_FLAG_HIDDEN);\n\n    s_active_stackchan_display = this;\n    CreateWerewolfHudUI();',
    'SetupUI() preview_image_ setup in stackchan_display.cc',
  );
  patched = replaceOnce(
    patched,
    /(\bvoid\s+StackChanAvatarDisplay::SetChatMessage[\s\S]*?DisplayLockGuard\s+lock\(this\);)/,
    `$1
    if (werewolf_hud_active_ && hud_subtitle_label_ != nullptr && content != nullptr && role != nullptr &&
        (strcmp(role, "assistant") == 0 || strcmp(role, "system") == 0)) {
        lv_label_set_text(hud_subtitle_label_, content);
        return;
    }`,
    'SetChatMessage() lock guard in stackchan_display.cc',
  );
  patched = replaceOnce(
    patched,
    '    stackchan.avatar().setSpeechTextFont((void*)text_font);',
    `    stackchan.avatar().setSpeechTextFont((void*)text_font);
    hud_text_font_ = text_font;
    if (hud_text_font_ != nullptr) {
        if (hud_phase_label_) lv_obj_set_style_text_font(hud_phase_label_, hud_text_font_, 0);
        if (hud_speaker_label_) lv_obj_set_style_text_font(hud_speaker_label_, hud_text_font_, 0);
        if (hud_subtitle_label_) lv_obj_set_style_text_font(hud_subtitle_label_, hud_text_font_, 0);
    }`,
    'SetTheme() setSpeechTextFont in stackchan_display.cc',
  );
  patched = replaceOnce(
    patched,
    /\/\/\s*Clear sleep state\r?\n\s*if\s*\(is_sleeping_\)\s*\{\r?\n\s*avatar\.setSpeech\(""\);\r?\n\s*\}/,
    `// Clear sleep state (${WEREWOLF_HUD_MARKER})
    if (is_sleeping_) {
        is_sleeping_ = false;
        avatar.setSpeech("");
    }`,
    'is_sleeping_ block in stackchan_display.cc',
  );
  patched = `${patched.trimEnd()}\n${DISPLAY_HUD_IMPL}`;
  return { changed: true, source: patched };
}

export function patchHalMcpSource(source) {
  const text = String(source || '');
  if (!text.includes('void Hal::xiaozhi_mcp_init()')) {
    throw new Error('Unexpected hal_mcp.cpp: missing Hal::xiaozhi_mcp_init().');
  }
  if (text.includes(WEREWOLF_HUD_MARKER)) {
    return { changed: false, source: text };
  }
  let patched = replaceOnce(
    text,
    'void Hal::xiaozhi_mcp_init()',
    HAL_MCP_FORWARD_DECL,
    'Hal::xiaozhi_mcp_init() signature in hal_mcp.cpp',
  );
  const lastBrace = patched.lastIndexOf('}');
  if (lastBrace < 0) {
    throw new Error('Could not locate closing brace of Hal::xiaozhi_mcp_init() in hal_mcp.cpp.');
  }
  patched = `${patched.slice(0, lastBrace).trimEnd()}\n${HAL_MCP_TOOL_REG}\n`;
  return { changed: true, source: patched };
}

export function patchWerewolfHudFiles(firmwareDir) {
  const root = path.resolve(firmwareDir);
  const targets = [
    {
      file: path.join(root, 'main', 'hal', 'board', 'stackchan_display.h'),
      fn: patchStackChanDisplayHeader,
    },
    {
      file: path.join(root, 'main', 'hal', 'board', 'stackchan_display.cc'),
      fn: patchStackChanDisplaySource,
    },
    {
      file: path.join(root, 'main', 'hal', 'hal_mcp.cpp'),
      fn: patchHalMcpSource,
    },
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
  for (const r of [...patchWerewolfHudFiles(dir), ...patchScreenImageFiles(dir)]) {
    console.log(`[patch-firmware-werewolf-hud] ${r.changed ? 'patched' : 'already patched'}: ${r.target}`);
  }
}

#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const NATIVE_EMOTIONS_MARKER = 'STACKCHAN_NATIVE_EMOTIONS_PATCHED';

const THINKING_HELPERS_IMPL = `/* ${NATIVE_EMOTIONS_MARKER} */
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

}  // namespace

void StackChanAvatarDisplay::StopThinkingVisuals()
{
    auto& stackchan = GetStackChan();
    if (thinking_modifier_id_ >= 0) {
        stackchan.removeModifier(thinking_modifier_id_);
        thinking_modifier_id_ = -1;
    }
    if (stackchan.hasAvatar()) {
        auto& avatar = stackchan.avatar();
        avatar.leftEye().setPosition({0, 0});
        avatar.rightEye().setPosition({0, 0});
        avatar.leftEye().setSize(0);
        avatar.rightEye().setSize(0);
        avatar.mouth().setRotation(0);
        if (thinking_bubble_active_) {
            thinking_bubble_active_ = false;
            avatar.clearSpeech();
        }
    } else {
        thinking_bubble_active_ = false;
    }
}

void StackChanAvatarDisplay::SetEmotion(const char* emotion)`;

const SET_EMOTION_OPEN_REPLACEMENT = `    if (strcmp(emotion, "thinking") == 0) {
        bool started_thinking = false;
        if (thinking_modifier_id_ < 0) {
            StopThinkingVisuals();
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
        StopThinkingVisuals();
        avatar.setEmotion(Emotion::Neutral);
        avatar.leftEye().setSize(45);
        avatar.rightEye().setSize(45);
        avatar.leftEye().setWeight(100);
        avatar.rightEye().setWeight(100);
        avatar.leftEye().setPosition({0, -18});
        avatar.rightEye().setPosition({0, -18});
    } else {
        StopThinkingVisuals();
        if (strcmp(emotion, "neutral") == 0) {`;

const MCP_INIT_CAPABILITIES_RAW =
  '"{\\"protocolVersion\\":\\"2024-11-05\\",\\"capabilities\\":{\\"tools\\":{}},\\"serverInfo\\":{"';
const MCP_INIT_CAPABILITIES_PATCHED =
  '"{\\"protocolVersion\\":\\"2024-11-05\\",\\"capabilities\\":{\\"tools\\":{},\\"emotions\\":[\\"thinking\\",\\"curious\\"]},\\"serverInfo\\":{"';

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

export function patchEmotionsDisplayHeader(source) {
  const text = String(source || '');
  if (!text.includes('class StackChanAvatarDisplay')) {
    throw new Error('Unexpected stackchan_display.h: missing class StackChanAvatarDisplay.');
  }
  if (text.includes(NATIVE_EMOTIONS_MARKER)) {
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
      + `${indent}void StopThinkingVisuals();`,
    'blink_modifier_id_ in stackchan_display.h',
  );
  return { changed: true, source: patched };
}

export function patchEmotionsDisplaySource(source) {
  const text = String(source || '');
  if (!text.includes('StackChanAvatarDisplay::SetEmotion(')) {
    throw new Error('Unexpected stackchan_display.cc: missing StackChanAvatarDisplay::SetEmotion().');
  }
  if (text.includes(NATIVE_EMOTIONS_MARKER)) {
    return { changed: false, source: text };
  }

  let patched = text;

  patched = replaceOnce(
    patched,
    /([ \t]*)auto&\s+stackchan\s*=\s*GetStackChan\(\);\r?\n[ \t]*if\s*\(stackchan\.hasAvatar\(\)\)\s*\{\r?\n[ \t]*stackchan\.resetAvatar\(\);\r?\n[ \t]*\}/,
    (_match, indent) =>
      `${indent}auto& stackchan = GetStackChan();\n`
      + `${indent}if (thinking_modifier_id_ >= 0) {\n`
      + `${indent}    stackchan.removeModifier(thinking_modifier_id_);\n`
      + `${indent}    thinking_modifier_id_ = -1;\n`
      + `${indent}}\n`
      + `${indent}thinking_bubble_active_ = false;\n`
      + `${indent}if (stackchan.hasAvatar()) {\n`
      + `${indent}    stackchan.resetAvatar();\n`
      + `${indent}}`,
    '~StackChanAvatarDisplay() resetAvatar() cleanup in stackchan_display.cc',
  );

  patched = replaceOnce(
    patched,
    'void StackChanAvatarDisplay::SetEmotion(const char* emotion)',
    THINKING_HELPERS_IMPL,
    'StackChanAvatarDisplay::SetEmotion() definition in stackchan_display.cc',
  );

  patched = replaceOnce(
    patched,
    /^[ \t]*if\s*\(\s*strcmp\s*\(\s*emotion\s*,\s*"neutral"\s*\)\s*==\s*0\s*\)\s*\{/m,
    () => SET_EMOTION_OPEN_REPLACEMENT,
    'SetEmotion() neutral dispatch start in stackchan_display.cc',
  );

  patched = replaceOnce(
    patched,
    /(\}\s*else\s+if\s*\(\s*strcmp\s*\(\s*emotion\s*,\s*"doubtful"\s*\)\s*==\s*0\s*\)\s*\{\s*avatar\.setEmotion\s*\(\s*Emotion::Doubt\s*\);\s*\}\s*else\s*\{\s*(?:ESP_LOGW\([^\n]*\);\s*)?avatar\.setEmotion\s*\(\s*Emotion::Neutral\s*\);\s*\})/,
    (match) => `${match}\n    }`,
    'SetEmotion() doubtful/else tail in stackchan_display.cc',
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

  for (const [label, pattern, guarded] of [
    ['SetStatus() LISTENING RGB anchor in stackchan_display.cc', /^(([ \t]*)GetHAL\(\)\.setRgbColor\(0,\s*0,\s*50,\s*0\);)/m, true],
    ['SetStatus() STANDBY RGB anchor in stackchan_display.cc', /^(([ \t]*)GetHAL\(\)\.setRgbColor\(0,\s*0,\s*0,\s*0\);)/m, false],
    ['SetStatus() SPEAKING RGB anchor in stackchan_display.cc', /^(([ \t]*)GetHAL\(\)\.setRgbColor\(0,\s*0,\s*0,\s*50\);)/m, true],
  ]) {
    patched = replaceOnce(
      patched,
      pattern,
      (_match, fullLine, indent) => (
        guarded
          ? `${indent}if (thinking_modifier_id_ >= 0 || thinking_bubble_active_) {\n${indent}    StopThinkingVisuals();\n${indent}}\n${fullLine}`
          : `${indent}StopThinkingVisuals();\n${fullLine}`
      ),
      label,
    );
  }

  return { changed: true, source: patched };
}

export function patchEmotionsMcpServerSource(source) {
  const text = String(source || '');
  if (!text.includes('McpServer::ParseMessage')) {
    throw new Error('Unexpected mcp_server.cc: missing McpServer::ParseMessage.');
  }
  if (text.includes(NATIVE_EMOTIONS_MARKER)) {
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
  for (const r of patchNativeEmotionFiles(dir)) {
    console.log(`[patch-firmware-emotions] ${r.changed ? 'patched' : 'already patched'}: ${r.target}`);
  }
}

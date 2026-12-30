"""Opt in to StackChan's hardware AEC and an interruptible playback queue."""

import sys
from pathlib import Path


def patch(root):
    replacements = (
        (
            "main/Kconfig.projbuild",
            "depends on USE_AUDIO_PROCESSOR && (BOARD_TYPE_ESP32_S3_BOX_3",
            "depends on USE_AUDIO_PROCESSOR && (BOARD_TYPE_M5STACK_STACK_CHAN || BOARD_TYPE_ESP32_S3_BOX_3",
        ),
        (
            "xiaozhi-esp32/main/protocols/websocket_protocol.cc",
            '    cJSON_AddBoolToObject(features, "mcp", true);',
            '#if CONFIG_USE_DEVICE_AEC\n'
            '    cJSON_AddBoolToObject(features, "stackchan_barge_in", true);\n'
            '#endif\n'
            '    cJSON_AddBoolToObject(features, "mcp", true);',
        ),
        (
            "xiaozhi-esp32/main/application.cc",
            "    audio_service_.Initialize(codec);\n",
            "    audio_service_.Initialize(codec);\n"
            "#if CONFIG_USE_DEVICE_AEC\n"
            "    audio_service_.EnableDeviceAec(codec->input_reference());\n"
            "#endif\n",
        ),
        (
            "xiaozhi-esp32/main/application.cc",
            '            } else if (strcmp(state->valuestring, "stop") == 0) {\n'
            '#ifdef CONFIG_STACKCHAN_AI_AUDIO_METRICS\n'
            '                audio_service_.EndReplyMetrics("stop");\n'
            '#endif\n'
            '                Schedule([this]() {\n'
            '                    if (GetDeviceState() == kDeviceStateSpeaking) {',
            '            } else if (strcmp(state->valuestring, "stop") == 0) {\n'
            '                const bool interrupt = cJSON_IsTrue(cJSON_GetObjectItem(root, "interrupt"));\n'
            '#ifdef CONFIG_STACKCHAN_AI_AUDIO_METRICS\n'
            '                audio_service_.EndReplyMetrics("stop");\n'
            '#endif\n'
            '                Schedule([this, interrupt]() {\n'
            '                    if (GetDeviceState() == kDeviceStateSpeaking) {\n'
            '                        if (interrupt) audio_service_.ResetDecoder();',
        ),
    )
    edits = {}
    for relative, old, new in replacements:
        target = root / relative
        text = edits[target] if target in edits else target.read_text(encoding="utf-8")
        if text.count(new) == 1:
            continue
        if text.count(old) != 1:
            raise ValueError(f"StackChan barge-in patch anchor changed: {relative}")
        edits[target] = text.replace(old, new, 1)
    for target, text in edits.items():
        target.write_text(text, encoding="utf-8")


if __name__ == "__main__":
    patch(Path(sys.argv[1]))

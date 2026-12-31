import fs from 'node:fs';
import path from 'node:path';

// Anchor excerpts from m5stack/StackChan@5832c481 and its pinned Xiaozhi v2.5.2 dependency.
export const HAL_IMU = `enum class ImuMotionEvent { None = 0, Shake, PickUp };

struct ImuSample {
    float accel_x    = 0;
    float accel_y    = 0;
    float accel_z    = 0;
    uint32_t millis  = 0;
    bool valid       = false;
};

class Hal {
    uitk::Signal<ImuMotionEvent> onImuMotionEvent;
    ImuSample getImuSample();
};
`;

const anchors = new Map([
  ['main/hal/hal.h', HAL_IMU],
  ['main/stackchan/modifiers/head_pet.h', `#include <memory>
class HeadPetModifier : public Modifier {
public:
    HeadPetModifier(uint32_t restoreDelayMs = 3000) : _restore_delay_ms(restoreDelayMs)
    {
    }

    void _update(Modifiable& stackchan) override
    {
        uint32_t now = GetHAL().millis();
    }

    int _heart_decorator_id = -1;
};
`],
  ['main/stackchan/motion/servo.h', `class Servo {
    void move(int angle);
    void update_angle_anim_target(int angle);
};
`],
  ['main/stackchan/motion/servo.cpp', `void Servo::update_angle_anim_target(int angle)
{
    angle = uitk::clamp(angle, _angle_limit.x, _angle_limit.y);
}
`],
  ['xiaozhi-esp32/main/application.h', `#ifndef _APPLICATION_H_
#define _APPLICATION_H_

class Application {
    void SendMcpMessage(const std::string& payload);
    std::unique_ptr<Protocol> protocol_;
};
#endif
`],
  ['xiaozhi-esp32/main/application.cc', `void Application::Initialize() {
    protocol_->OnIncomingAudio([this, prefer_websocket](std::unique_ptr<AudioStreamPacket> packet) {
        const bool speaking = GetDeviceState() == kDeviceStateSpeaking;
#ifdef CONFIG_STACKCHAN_AI_AUDIO_METRICS
        audio_service_.ObserveReplyPacket(*packet, speaking);
#endif
        if (speaking) {
            audio_service_.PushPacketToDecodeQueue(std::move(packet), prefer_websocket);
        }
    });
    protocol_->OnAudioChannelClosed([this, &board]() {
        board.SetPowerSaveLevel(PowerSaveLevel::LOW_POWER);
    });
    protocol_->OnIncomingJson([this, display](const cJSON* root) {
        if (strcmp(type->valuestring, "tts") == 0) {
            if (strcmp(state->valuestring, "start") == 0) {
#ifdef CONFIG_STACKCHAN_AI_AUDIO_METRICS
                audio_service_.BeginReplyMetrics();
#endif
                Schedule([this]() {
                    aborted_ = false;
                    SetDeviceState(kDeviceStateSpeaking);
                });
            } else if (strcmp(state->valuestring, "stop") == 0) {
#ifdef CONFIG_STACKCHAN_AI_AUDIO_METRICS
                audio_service_.EndReplyMetrics("stop");
#endif
                Schedule([this]() {
                    if (GetDeviceState() == kDeviceStateSpeaking) {
                        SetDeviceState(kDeviceStateIdle);
                    }
                });
            }
        }
    });
}
void Application::SendMcpMessage(const std::string& payload) {
}
`],
  ['xiaozhi-esp32/main/protocols/protocol.h', '    virtual bool IsAudioChannelOpened() const = 0;\n'],
  ['xiaozhi-esp32/main/protocols/websocket_protocol.h', `#include "protocol.h"
    bool IsAudioChannelOpened() const override;
    std::unique_ptr<WebSocket> websocket_;
`],
  ['xiaozhi-esp32/main/protocols/websocket_protocol.cc', `bool WebsocketProtocol::SendText(const std::string& text) {
    return true;
}
void WebsocketProtocol::ParseServerHello(const cJSON* root) {
}
`],
]);

export function writePhysicalFirmwareAnchors(root) {
  for (const [file, contents] of anchors) {
    const target = path.join(root, ...file.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, contents);
  }
}

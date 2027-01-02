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
public:
    void Initialize();
    bool SetDeviceState(DeviceState state);
    DeviceState GetDeviceState() const { return state_machine_.state; }
    void SendMcpMessage(const std::string& payload);
    void Schedule(std::function<void()> fn) { scheduled.push_back(std::move(fn)); }
    StateMachine state_machine_;
    AudioService audio_service_;
    Board board_;
    bool aborted_ = false;
    std::vector<std::function<void()>> scheduled;
    std::unique_ptr<Protocol> protocol_;
};
#endif
`],
  ['xiaozhi-esp32/main/application.cc', `bool Application::SetDeviceState(DeviceState state) { return state_machine_.TransitionTo(state); }

void Application::Initialize() {
    bool prefer_websocket = true;
    auto& board = board_;
    int display = 0;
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
        auto state = cJSON_GetObjectItem(root, "state");
        if (state) {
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

export function physicalAudioProgram(header, implementation) {
  return `#include <cassert>
#include <cstring>
#include <functional>
#include <memory>
#include <string>
#include <vector>
#define CONFIG_STACKCHAN_AI_AUDIO_METRICS 1
enum DeviceState { kDeviceStateIdle, kDeviceStateListening, kDeviceStateSpeaking };
struct StateMachine {
    DeviceState state = kDeviceStateIdle;
    bool TransitionTo(DeviceState next) { state = next; return true; }
};
struct cJSON { const char* valuestring; bool physical = false, interrupt = false; };
const cJSON* cJSON_GetObjectItem(const cJSON* root, const char* key) {
    if (strcmp(key, "state") == 0) return root;
    static cJSON yes{"true"};
    return (strcmp(key, "physical_feedback") == 0 ? root->physical : root->interrupt) ? &yes : nullptr;
}
bool cJSON_IsTrue(const cJSON* item) { return item != nullptr; }
enum class PowerSaveLevel { LOW_POWER };
struct Board { void SetPowerSaveLevel(PowerSaveLevel) {} };
struct AudioStreamPacket {};
struct AudioService {
    int resets = 0, queued = 0, normal = 0;
    void ResetDecoder() { ++resets; }
    void BeginReplyMetrics() {}
    void EndReplyMetrics(const char*) {}
    void ObserveReplyPacket(const AudioStreamPacket&, bool speaking) { normal += speaking; }
    void PushPacketToDecodeQueue(std::unique_ptr<AudioStreamPacket>, bool) { ++queued; }
};
struct Protocol {
    std::function<void(const cJSON*)> json;
    std::function<void()> close;
    std::function<void(std::unique_ptr<AudioStreamPacket>)> audio;
    void OnIncomingJson(decltype(json) fn) { json = fn; }
    void OnAudioChannelClosed(decltype(close) fn) { close = fn; }
    void OnIncomingAudio(decltype(audio) fn) { audio = fn; }
    std::vector<std::string> events;
    void SendStackChanDeviceEvent(const std::string& event) { events.push_back(event); }
};
${header}
${implementation}
int main() {
    Application app;
    app.protocol_ = std::make_unique<Protocol>();
    app.Initialize();
    auto& decoder = app.audio_service_;
    const auto json = [&](const char* command, bool physical = true, bool interrupt = false) {
        const cJSON message{command, physical, interrupt};
        app.protocol_->json(&message);
    };
    const auto packet = [&] { app.protocol_->audio(std::make_unique<AudioStreamPacket>()); };
    const auto runScheduled = [&] {
        for (auto& fn : app.scheduled) fn();
        app.scheduled.clear();
    };

    app.SendStackChanDeviceEvent("screen_poke");
    app.SendStackChanDeviceEvent("fall_tipped", "fall_dizzy");
    app.SendStackChanDeviceEvent("fall_recovered", "");
    app.SendStackChanDeviceEvent("hard_shake", "fall_cry");
    app.SendStackChanDeviceEvent("screen_poke", "fall_dizzy");
    app.SendStackChanDeviceEvent("hard_shake", "stumped_dizzy");
    runScheduled();
    assert((app.protocol_->events == std::vector<std::string>{
        R"({"type":"device_event","event":"screen_poke"})",
        R"({"type":"device_event","event":"fall_tipped","emotion":"fall_dizzy"})",
        R"({"type":"device_event","event":"fall_recovered"})",
        R"({"type":"device_event","event":"hard_shake","emotion":"fall_cry"})",
        R"({"type":"device_event","event":"screen_poke"})",
        R"({"type":"device_event","event":"hard_shake"})"
    }));

    app.SetDeviceState(kDeviceStateSpeaking);
    json("start"); runScheduled(); packet();
    assert(decoder.normal == 1 && decoder.queued == 1 && decoder.resets == 0);
    app.SetDeviceState(kDeviceStateIdle);
    packet();
    assert(decoder.queued == 1);
    json("start"); json("start"); packet();
    assert(app.scheduled.empty() && decoder.queued == 2 && decoder.resets == 1);
    json("stop"); packet();
    assert(decoder.queued == 2 && decoder.resets == 1); // Let a completed cue drain.

    json("start"); json("stop", true, true); packet();
    assert(decoder.queued == 2 && decoder.resets == 3);
    json("start"); app.SetDeviceState(kDeviceStateListening);
    json("start"); app.SetDeviceState(kDeviceStateIdle); runScheduled(); packet();
    assert(decoder.queued == 2 && decoder.resets == 5);
    json("start"); json("stop", false); runScheduled(); packet();
    assert(decoder.queued == 2 && decoder.resets == 7);
    json("start"); app.protocol_->close(); runScheduled(); packet();
    assert(decoder.queued == 2 && decoder.resets == 9);
    json("start"); json("start", false); runScheduled();
    json("stop", true, true); packet();
    assert(decoder.normal == 2 && decoder.queued == 3 && decoder.resets == 11);
}
`;
}

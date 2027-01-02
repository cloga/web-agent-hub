export function physicalFirmwareTargets(replace, marker) {
  const patch = (file, edits) => ({
    file,
    fn(source) {
      if (source.includes(marker)) return { changed: false, source };
      for (const [anchor, replacement] of edits) source = replace(source, anchor, replacement, file.join('/'));
      return { changed: true, source: `/* ${marker} */\n${source}` };
    },
  });
  const xiaozhi = (...file) => ['xiaozhi-esp32', 'main', ...file];
  return [
    { file: ['main', 'hal', 'hal.h'], fn(source) {
      const sample = source.match(/struct ImuSample\s*\{([^}]+)\}/)?.[1] || '';
      if (!['x', 'y', 'z'].every((axis) => new RegExp(`\\bfloat accel_${axis}\\b`).test(sample))
          || !/\buint32_t millis\b/.test(sample) || !/\bbool valid\b/.test(sample)
          || !/ImuSample getImuSample\(\)/.test(source) || !/Signal<ImuMotionEvent> onImuMotionEvent/.test(source)) {
        throw new Error('Unsupported hal.h IMU sample or signal contract.');
      }
      return { changed: false, source };
    } },
    patch(['main', 'stackchan', 'modifiers', 'head_pet.h'], [
      ['#include <memory>', '#include <memory>\n#include <functional>'],
      [/HeadPetModifier\(uint32_t restoreDelayMs = 3000\)\s*: _restore_delay_ms\(restoreDelayMs\)/,
        'HeadPetModifier(uint32_t restoreDelayMs = 3000, std::function<bool()> suppressed = {})\n'
        + '        : _restore_delay_ms(restoreDelayMs), _physical_suppressed(std::move(suppressed))'],
      ['        uint32_t now = GetHAL().millis();', `        if (_physical_suppressed && _physical_suppressed()) {
            _event_swipe = false;
            _event_release = false;
            _is_waiting_restore = _in_happy_state = false;
            stackchan.avatar().removeDecorator(_heart_decorator_id);
            stackchan.avatar().removeDecorator(_shy_decorator_id);
            _heart_decorator_id = _shy_decorator_id = -1;
            return;
        }
        uint32_t now = GetHAL().millis();`],
      ['    int _heart_decorator_id', '    std::function<bool()> _physical_suppressed;\n    int _heart_decorator_id'],
    ]),
    patch(['main', 'stackchan', 'motion', 'servo.h'], [
      ['    void move(int angle);', '    void move(int angle);\n    void setPhysicalHold(bool held);'],
      ['    void update_angle_anim_target(int angle);', '    bool _physical_hold = false;\n    void update_angle_anim_target(int angle);'],
    ]),
    patch(['main', 'stackchan', 'motion', 'servo.cpp'], [
      ['void Servo::update_angle_anim_target(int angle)\n{', `void Servo::setPhysicalHold(bool held)
{
    if (_physical_hold == held) return;
    _physical_hold = held;
    if (held) stop_motion_at_angle(getCurrentAngle());
}

void Servo::update_angle_anim_target(int angle)
{
    if (_physical_hold) return;`],
    ]),
    patch(xiaozhi('application.h'), [
      ['#define _APPLICATION_H_', '#define _APPLICATION_H_\n#include <mutex>'],
      ['    void SendMcpMessage(const std::string& payload);', '    void SendMcpMessage(const std::string& payload);\n'
        + '    void SendStackChanDeviceEvent(const char* event, const char* emotion = nullptr);'],
      ['    std::unique_ptr<Protocol> protocol_;', '    std::unique_ptr<Protocol> protocol_;\n'
        + '    std::mutex physical_feedback_mutex_;\n    bool physical_feedback_ = false;\n'
        + '    void ClearPhysicalFeedbackLocked(bool interrupt);\n    void StopPhysicalFeedback();'],
    ]),
    patch(xiaozhi('application.cc'), [
      ['bool Application::SetDeviceState(DeviceState state) { return state_machine_.TransitionTo(state); }',
        `bool Application::SetDeviceState(DeviceState state) {
    std::lock_guard<std::mutex> lock(physical_feedback_mutex_);
    if (!state_machine_.TransitionTo(state)) return false;
    if (state != kDeviceStateIdle) ClearPhysicalFeedbackLocked(true);
    return true;
}

void Application::ClearPhysicalFeedbackLocked(bool interrupt) {
    if (!physical_feedback_) return;
    physical_feedback_ = false;
    if (interrupt) audio_service_.ResetDecoder();
}

void Application::StopPhysicalFeedback() {
    std::lock_guard<std::mutex> lock(physical_feedback_mutex_);
    ClearPhysicalFeedbackLocked(true);
}`],
      ['        const bool speaking = GetDeviceState() == kDeviceStateSpeaking;',
        `        bool speaking;
        {
            std::lock_guard<std::mutex> lock(physical_feedback_mutex_);
            const auto device_state = GetDeviceState();
            if (device_state == kDeviceStateIdle && physical_feedback_) {
                audio_service_.PushPacketToDecodeQueue(std::move(packet), false);
                return;
            }
            speaking = device_state == kDeviceStateSpeaking;
        }`],
      ['    protocol_->OnAudioChannelClosed([this, &board]() {',
        '    protocol_->OnAudioChannelClosed([this, &board]() {\n        StopPhysicalFeedback();'],
      ['            if (strcmp(state->valuestring, "start") == 0) {',
        `            const bool start = strcmp(state->valuestring, "start") == 0;
            const bool stop = strcmp(state->valuestring, "stop") == 0;
            if (cJSON_IsTrue(cJSON_GetObjectItem(root, "physical_feedback"))) {
                // Apply the envelope in WebSocket order, before its binary packets.
                std::lock_guard<std::mutex> lock(physical_feedback_mutex_);
                if (start && GetDeviceState() == kDeviceStateIdle && !physical_feedback_) {
                    audio_service_.ResetDecoder();
                    physical_feedback_ = true;
                } else if (stop) {
                    ClearPhysicalFeedbackLocked(cJSON_IsTrue(cJSON_GetObjectItem(root, "interrupt")));
                }
                return;
            }
            if (start || stop) StopPhysicalFeedback();
            if (strcmp(state->valuestring, "start") == 0) {`],
      ['void Application::SendMcpMessage(const std::string& payload) {', String.raw`void Application::SendStackChanDeviceEvent(const char* event, const char* emotion) {
    std::string payload = std::string("{\"type\":\"device_event\",\"event\":\"") + event + "\"";
    if (emotion && (strcmp(event, "fall_tipped") == 0 || strcmp(event, "hard_shake") == 0)
            && (strcmp(emotion, "fall_cry") == 0 || strcmp(emotion, "fall_dizzy") == 0)) {
        payload += ",\"emotion\":\"";
        payload += emotion;
        payload += "\"";
    }
    payload += "}";
    Schedule([this, payload = std::move(payload)]() {
        if (protocol_) protocol_->SendStackChanDeviceEvent(payload);
    });
}

void Application::SendMcpMessage(const std::string& payload) {`],
    ]),
    patch(xiaozhi('protocols', 'protocol.h'), [
      ['    virtual bool IsAudioChannelOpened() const = 0;',
        '    virtual bool IsAudioChannelOpened() const = 0;\n    virtual void SendStackChanDeviceEvent(const std::string&) {}'],
    ]),
    patch(xiaozhi('protocols', 'websocket_protocol.h'), [
      ['#include "protocol.h"', '#include "protocol.h"\n#include <atomic>'],
      ['    bool IsAudioChannelOpened() const override;',
        '    bool IsAudioChannelOpened() const override;\n    void SendStackChanDeviceEvent(const std::string& event) override;'],
      ['    std::unique_ptr<WebSocket> websocket_;',
        '    std::unique_ptr<WebSocket> websocket_;\n    std::atomic<bool> stackchan_device_events_{false};'],
    ]),
    patch(xiaozhi('protocols', 'websocket_protocol.cc'), [
      ['bool WebsocketProtocol::SendText(const std::string& text) {', String.raw`void WebsocketProtocol::SendStackChanDeviceEvent(const std::string& event) {
    if (!stackchan_device_events_.load() || !IsAudioChannelOpened()) return;
    if (!websocket_->Send(event)) {
        ESP_LOGW(TAG, "Could not report StackChan physical interaction");
    }
}

bool WebsocketProtocol::SendText(const std::string& text) {`],
      ['void WebsocketProtocol::ParseServerHello(const cJSON* root) {',
        `void WebsocketProtocol::ParseServerHello(const cJSON* root) {
    const auto* features = cJSON_GetObjectItem(root, "features");
    stackchan_device_events_.store(cJSON_IsTrue(cJSON_GetObjectItem(features, "stackchan_device_events")));`],
    ]),
  ];
}

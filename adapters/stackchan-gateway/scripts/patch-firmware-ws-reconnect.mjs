#!/usr/bin/env node
/**
 * Idempotent patcher for xiaozhi-esp32 WebSocket remote-disconnect & post-reset auto-reconnect on StackChan:
 *  - Upstream xiaozhi-esp32 v2.5.2 WebsocketProtocol::Start() connects only on demand, and
 *    OnDisconnected -> OnAudioChannelClosed returns Application to kDeviceStateIdle with zero
 *    automatic reconnect regardless of server close code (1001, 1012, TCP drop, or power reset).
 *  - This patch arms silent background connect on Start() (recovering from cold boot / unexpected
 *    poweron/brownout resets without staying Idle offline) and schedules a silent background
 *    reconnect on the Application main task clock tick (never inside the WebSocket receive
 *    callback) after unexpected remote disconnects:
 *      1s initial delay, then bounded exponential backoff (2s -> 4s -> 8s -> 16s -> 30s cap),
 *      suppressing on_network_error_ during background retries so outages never spam error chimes,
 *      and invoking on_connected_() upon recovery to dismiss any stale alert.
 *  - Intentional local CloseAudioChannel() and server {"type":"goodbye"} (sent before gateway
 *    sleep/night_sleep) disable auto-reconnect until the next explicit OpenAudioChannel(), while
 *    preserving upstream on_incoming_json_ delivery for goodbye frames (never swallowing goodbye).
 *  - A monotonic connection_gen_ counter prevents stale socket teardown callbacks from corrupting
 *    a newer connection's reconnect state.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const WS_RECONNECT_MARKER = 'STACKCHAN_WS_RECONNECT_PATCHED';

function replaceOnce(source, anchor, replacement) {
  if (!source.includes(anchor)) {
    throw new Error(`WebSocket reconnect patch anchor missing: ${anchor}`);
  }
  return source.replace(anchor, replacement);
}

export function patchWsReconnectSource(source, kind) {
  if (source.includes(WS_RECONNECT_MARKER)) return { source, changed: false };
  let next = source;
  if (kind === 'protocol') {
    const anchor = '    virtual bool IsAudioChannelOpened() const = 0;';
    next = replaceOnce(
      next,
      anchor,
      `${anchor}\n    /* ${WS_RECONNECT_MARKER} */\n    virtual void PollAudioChannelReconnect() {}\n    virtual bool IsAudioChannelReconnecting() const { return false; }\n    virtual uint32_t GetAudioChannelReconnectFailures() const { return 0; }`,
    );
  } else if (kind === 'header') {
    const headerIncludes = ['#include "protocol.h"'];
    if (!next.includes('#include <atomic>')) headerIncludes.push('#include <atomic>');
    if (!next.includes('#include <chrono>')) headerIncludes.push('#include <chrono>');
    if (!next.includes('#include <cstdint>')) headerIncludes.push('#include <cstdint>');
    next = replaceOnce(next, '#include "protocol.h"', headerIncludes.join('\n'));
    const anchor = '    bool IsAudioChannelOpened() const override;';
    next = replaceOnce(
      next,
      anchor,
      `${anchor}\n    void PollAudioChannelReconnect() override;\n    bool IsAudioChannelReconnecting() const override { return reconnect_enabled_.load() && !IsAudioChannelOpened(); }\n    uint32_t GetAudioChannelReconnectFailures() const override { return reconnect_failures_.load(); }`,
    );
    next = replaceOnce(
      next,
      'private:',
      `private:\n    /* ${WS_RECONNECT_MARKER} */\n`
      + '    std::atomic<bool> reconnect_enabled_{false};\n'
      + '    std::atomic<bool> reconnect_pending_{false};\n'
      + '    std::atomic<int64_t> reconnect_at_ms_{0};\n'
      + '    std::atomic<int32_t> reconnect_delay_ms_{1000};\n'
      + '    std::atomic<uint32_t> reconnect_failures_{0};\n'
      + '    std::atomic<uint32_t> connection_gen_{0};',
    );
  } else if (kind === 'websocket') {
    const startPattern = /bool WebsocketProtocol::Start\(\)\s*\{\r?\n[ \t]*\/\/ Only connect to server when audio channel is needed\r?\n[ \t]*return true;\r?\n\}/;
    if (!startPattern.test(next)) {
      throw new Error('WebSocket reconnect patch anchor missing: WebsocketProtocol::Start()');
    }
    next = next.replace(
      startPattern,
      'bool WebsocketProtocol::Start() {\n'
      + '    // Arm silent background connect after boot or unexpected power reset\n'
      + '    reconnect_enabled_ = true;\n'
      + '    reconnect_delay_ms_ = 1000;\n'
      + '    reconnect_failures_ = 0;\n'
      + '    reconnect_at_ms_ = std::chrono::duration_cast<std::chrono::milliseconds>(\n'
      + '        std::chrono::steady_clock::now().time_since_epoch()).count() + 1000;\n'
      + '    reconnect_pending_ = true;\n'
      + '    return true;\n'
      + '}',
    );
    next = replaceOnce(
      next,
      '    websocket_.reset();',
      '    reconnect_enabled_ = false;\n'
      + '    reconnect_pending_ = false;\n'
      + '    reconnect_failures_ = 0;\n'
      + '    connection_gen_.fetch_add(1);\n'
      + '    websocket_.reset();',
    );
    next = replaceOnce(
      next,
      '    websocket_ = network->CreateWebSocket(1);',
      '    const uint32_t conn_gen = connection_gen_.fetch_add(1) + 1;\n'
      + '    websocket_ = network->CreateWebSocket(1);',
    );
    next = replaceOnce(
      next,
      '                if (strcmp(type->valuestring, "hello") == 0) {',
      '                if (strcmp(type->valuestring, "goodbye") == 0) {\n'
      + '                    reconnect_enabled_ = false;\n'
      + '                    reconnect_pending_ = false;\n'
      + '                    reconnect_failures_ = 0;\n'
      + '                }\n'
      + '                if (strcmp(type->valuestring, "hello") == 0) {',
    );
    next = replaceOnce(
      next,
      '    websocket_->OnDisconnected([this]() {\n        ESP_LOGI(TAG, "Websocket disconnected");',
      '    websocket_->OnDisconnected([this, conn_gen]() {\n'
      + '        ESP_LOGI(TAG, "Websocket disconnected");\n'
      + '        if (reconnect_enabled_.load() && connection_gen_.load() == conn_gen) {\n'
      + '            const auto delay_ms = reconnect_delay_ms_.load();\n'
      + '            reconnect_at_ms_ = std::chrono::duration_cast<std::chrono::milliseconds>(\n'
      + '                std::chrono::steady_clock::now().time_since_epoch()).count() + delay_ms;\n'
      + '            reconnect_pending_ = true;\n'
      + '        }',
    );
    const anchor = '    if (on_audio_channel_opened_ != nullptr) {';
    next = replaceOnce(
      next,
      anchor,
      '    reconnect_enabled_ = true;\n'
      + '    reconnect_pending_ = false;\n'
      + '    reconnect_delay_ms_ = 1000;\n'
      + '    reconnect_failures_ = 0;\n'
      + anchor,
    );
    next += `
/* ${WS_RECONNECT_MARKER} */
void WebsocketProtocol::PollAudioChannelReconnect() {
    if (!reconnect_enabled_.load() || !reconnect_pending_.load()) return;
    if (IsAudioChannelOpened()) {
        reconnect_pending_ = false;
        return;
    }
    const auto now_ms = std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::steady_clock::now().time_since_epoch()).count();
    if (now_ms < reconnect_at_ms_.load()) return;
    reconnect_pending_ = false;
    ESP_LOGI(TAG, "Reconnecting Websocket after remote disconnect");
    auto saved_error_cb = std::move(on_network_error_);
    on_network_error_ = nullptr;
    const bool opened = OpenAudioChannel();
    on_network_error_ = std::move(saved_error_cb);
    if (opened) {
        reconnect_delay_ms_ = 1000;
        reconnect_failures_ = 0;
        if (on_connected_ != nullptr) {
            on_connected_();
        }
        return;
    }
    if (reconnect_enabled_.load()) {
        reconnect_failures_.fetch_add(1);
        const int32_t prev_delay = reconnect_delay_ms_.load();
        const int32_t next_delay = prev_delay < 15000 ? prev_delay * 2 : 30000;
        reconnect_delay_ms_ = next_delay > 30000 ? 30000 : next_delay;
        reconnect_at_ms_ = std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::steady_clock::now().time_since_epoch()).count() + reconnect_delay_ms_.load();
        reconnect_pending_ = true;
    }
}
`;
  } else if (kind === 'application') {
    const anchor = '            clock_ticks_++;';
    next = replaceOnce(
      next,
      anchor,
      `${anchor}\n`
      + `            /* ${WS_RECONNECT_MARKER}: reconnect on the main task, never the receive callback. */\n`
      + '            if (protocol_ && GetDeviceState() == kDeviceStateIdle) {\n'
      + '                protocol_->PollAudioChannelReconnect();\n'
      + '            }',
    );
  } else {
    throw new Error(`Unknown WebSocket reconnect patch target: ${kind}`);
  }
  return { source: next, changed: true };
}

export function patchWsReconnectFiles(firmwareDir) {
  const base = path.join(firmwareDir, 'xiaozhi-esp32', 'main');
  const targets = [
    ['protocols/protocol.h', 'protocol'],
    ['protocols/websocket_protocol.h', 'header'],
    ['protocols/websocket_protocol.cc', 'websocket'],
    ['application.cc', 'application'],
  ];
  const patches = targets.map(([rel, kind]) => {
    const filePath = path.join(base, rel);
    return { filePath, ...patchWsReconnectSource(fs.readFileSync(filePath, 'utf8'), kind) };
  });
  for (const { filePath, source, changed } of patches) {
    if (changed) fs.writeFileSync(filePath, source);
  }
  return patches.map(({ filePath, changed }) => ({ filePath, changed }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  for (const result of patchWsReconnectFiles(path.resolve(process.argv[2] || '.'))) {
    console.log(`${result.changed ? 'Patched' : 'Already patched'} ${result.filePath}`);
  }
}

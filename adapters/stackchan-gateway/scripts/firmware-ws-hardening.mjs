#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const WS_HARDENING_MARKER = 'STACKCHAN_WS_HARDENING_PATCHED';

function once(source, anchor, replacement) {
  if (!source.includes(anchor) || source.indexOf(anchor) !== source.lastIndexOf(anchor)) {
    throw new Error(`WebSocket hardening anchor missing or ambiguous: ${anchor}`);
  }
  return source.replace(anchor, replacement);
}

// Upstream methods have a column-zero closing brace. Never patch a matching block in another method.
function method(source, signature, edit) {
  const start = source.indexOf(signature);
  const end = source.indexOf('\n}', start);
  if (start < 0 || start !== source.lastIndexOf(signature) || end < 0) {
    throw new Error(`WebSocket hardening method anchor missing or ambiguous: ${signature}`);
  }
  return source.slice(0, start) + edit(source.slice(start, end)) + source.slice(end);
}

function patch(source, edit) {
  if (source.includes(WS_HARDENING_MARKER)) return { source, changed: false };
  const next = edit(source.replaceAll('\r\n', '\n'));
  return { source: source.includes('\r\n') ? next.replaceAll('\n', '\r\n') : next, changed: true };
}

export function patchEspTcpSendSource(source) {
  const loop = `    while (total_sent < data_size) {
        int ret = send(tcp_fd_, data_ptr + total_sent, data_size - total_sent, 0);

        if (ret <= 0) {`;
  const failure = `            ESP_LOGE(TAG, "Send failed: ret=%d, errno=%d", ret, errno);
            return ret;`;
  return patch(source, text => method(text, 'int EspTcp::Send(const std::string& data) {', body =>
    once(body, `${loop}\n${failure}`, `${loop}
            /* ${WS_HARDENING_MARKER} */
            const bool was_connected = connected_.exchange(false);
            ESP_LOGW(TAG, "Send failed: ret=%d, errno=%d after %zu/%zu bytes; shutting down TCP",
                     ret, errno, total_sent, data_size);
            // Wake the receiver but leave the fd reserved until Disconnect joins it.
            if (tcp_fd_ != -1) shutdown(tcp_fd_, SHUT_RDWR);
            if (was_connected && disconnect_callback_) {
                disconnect_callback_();
            }
            return -1;`)));
}

function patchHeader(source) {
  const include = '#include "protocol.h"';
  const includes = ['#include <memory>', '#include <mutex>'].filter(line => !source.includes(line));
  const next = once(source, include, [include, ...includes].join('\n'));
  return once(next, '    std::unique_ptr<WebSocket> websocket_;', `    /* ${WS_HARDENING_MARKER} */
    mutable std::mutex websocket_mutex_;
    std::shared_ptr<WebSocket> websocket_;

    std::shared_ptr<WebSocket> GetWebSocket() const {
        std::lock_guard<std::mutex> lock(websocket_mutex_);
        return websocket_;
    }

    void SetWebSocket(std::shared_ptr<WebSocket> next) {
        std::lock_guard<std::mutex> lock(websocket_mutex_);
        // Destruction can join the receive task. Release the old socket after unlocking.
        websocket_.swap(next);
    }`);
}

function patchSender(body) {
  const guard = '    if (websocket_ == nullptr || !websocket_->IsConnected()) {';
  const next = once(body, guard, `    const auto ws = GetWebSocket();
    if (!ws || !ws->IsConnected()) {`);
  if (!next.includes('websocket_->Send(')) throw new Error('WebSocket hardening anchor missing: Send');
  return next.replaceAll('websocket_->Send(', 'ws->Send(');
}

function patchOpen(body) {
  let next = once(body, '    websocket_ = network->CreateWebSocket(1);',
    `    std::shared_ptr<WebSocket> ws = network->CreateWebSocket(1);
    SetWebSocket(ws);`);
  next = once(next, '    if (websocket_ == nullptr) {', '    if (!ws) {');
  const disconnect = '    websocket_->OnDisconnected(';
  next = once(next, disconnect, `    /* ${WS_HARDENING_MARKER} */
    std::weak_ptr<WebSocket> weak = ws;
    ws->OnPing([weak](const char* data, size_t len) {
        Application::GetInstance().Schedule([weak, payload = len ? std::string(data, len) : std::string{}]() {
            if (auto live = weak.lock(); live && live->IsConnected()) {
                if (!live->SendPong(payload.data(), payload.size())) ESP_LOGW(TAG, "Failed to send Pong");
            }
        });
    });

${disconnect}`);
  // Send the hello on the socket we connected, not a replacement installed during Connect.
  next = once(next, '    if (!SendText(message)) {', `    if (GetWebSocket() != ws || !ws->IsConnected()) return false;
    if (!ws->Send(message)) {
        SetError(Lang::Strings::SERVER_ERROR);`);
  const opened = next.includes('    reconnect_enabled_ = true;')
    ? '    reconnect_enabled_ = true;' : '    if (on_audio_channel_opened_ != nullptr) {';
  next = once(next, opened, `    if (GetWebSocket() != ws || !ws->IsConnected()) return false;\n${opened}`);
  return next.replaceAll('websocket_->', 'ws->');
}

function patchProtocol(source) {
  let next = method(source, 'bool WebsocketProtocol::SendAudio(std::unique_ptr<AudioStreamPacket> packet) {', patchSender);
  next = method(next, 'bool WebsocketProtocol::SendText(const std::string& text) {', patchSender);
  next = method(next, 'bool WebsocketProtocol::IsAudioChannelOpened() const {', body =>
    once(body, '    return websocket_ != nullptr && websocket_->IsConnected()', `    const auto ws = GetWebSocket();
    return ws && ws->IsConnected()`));
  if (next.includes('WebsocketProtocol::SendStackChanDeviceEvent(')) {
    next = method(next, 'void WebsocketProtocol::SendStackChanDeviceEvent(const std::string& event) {', body =>
      once(body, '    if (!stackchan_device_events_.load() || !IsAudioChannelOpened()) return;',
        `    const auto ws = GetWebSocket();
    if (!stackchan_device_events_.load() || !ws || !ws->IsConnected() || error_occurred_ || IsTimeout()) return;`)
        .replace('websocket_->Send(', 'ws->Send('));
  }
  next = method(next, 'void WebsocketProtocol::CloseAudioChannel(bool send_goodbye) {', body =>
    once(body, '    websocket_.reset();', '    SetWebSocket(nullptr);'));
  next = method(next, 'bool WebsocketProtocol::OpenAudioChannel() {', patchOpen);
  if (/\bwebsocket_\b/.test(next)) throw new Error('Unrecognized websocket_ access outside hardened anchors');
  return next;
}

export function patchWebsocketProtocolHardeningSource(source, kind) {
  if (kind === 'header') return patch(source, patchHeader);
  if (kind === 'websocket') return patch(source, patchProtocol);
  throw new Error(`Unknown WebSocket hardening patch target: ${kind}`);
}

export function patchWsHardeningFiles(firmwareDir, { requireManagedComponent = false } = {}) {
  const base = path.join(firmwareDir, 'xiaozhi-esp32', 'main', 'protocols');
  const managed = path.join(firmwareDir, 'managed_components', '78__esp-ml307', 'src', 'esp', 'esp_tcp.cc');
  const targets = [
    [path.join(base, 'websocket_protocol.h'), source => patchWebsocketProtocolHardeningSource(source, 'header')],
    [path.join(base, 'websocket_protocol.cc'), source => patchWebsocketProtocolHardeningSource(source, 'websocket')],
  ];
  if (requireManagedComponent || fs.existsSync(managed)) targets.push([managed, patchEspTcpSendSource]);
  const results = targets.map(([filePath, fn]) => ({ filePath, ...fn(fs.readFileSync(filePath, 'utf8')) }));
  return results.map(({ filePath, source, changed }) => {
    if (changed) fs.writeFileSync(filePath, source);
    return { filePath, changed };
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const requireManagedComponent = process.argv.includes('--require-managed-component');
  const root = process.argv.slice(2).find(arg => arg !== '--require-managed-component') || '.';
  const results = patchWsHardeningFiles(path.resolve(root), { requireManagedComponent });
  if (results.length === 2) console.warn('esp_tcp.cc not present; rerun with --require-managed-component after dependency resolution.');
  for (const r of results) console.log(`${r.changed ? 'Patched' : 'Already patched'} ${r.filePath}`);
}

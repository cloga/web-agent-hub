import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { WS_RECONNECT_MARKER, patchWsReconnectFiles, patchWsReconnectSource } from '../scripts/patch-firmware-ws-reconnect.mjs';

const fixtures = {
  protocol: `class Protocol {
public:
    virtual bool Start() = 0;
    virtual bool IsAudioChannelOpened() const = 0;
    void OnNetworkError(std::function<void(const std::string&)> cb) { on_network_error_ = std::move(cb); }
    void OnConnected(std::function<void()> cb) { on_connected_ = std::move(cb); }
protected:
    std::function<void(const std::string&)> on_network_error_;
    std::function<void()> on_connected_;
    std::function<void()> on_audio_channel_opened_;
    std::function<void()> on_audio_channel_closed_;
    void SetError(const std::string& msg) {
        if (on_network_error_ != nullptr) on_network_error_(msg);
    }
};`,
  header: `#include "protocol.h"
class WebsocketProtocol : public Protocol {
public:
    bool Start() override;
    bool IsAudioChannelOpened() const override;
private:
};`,
  websocket: `bool WebsocketProtocol::Start() {
    // Only connect to server when audio channel is needed
    return true;
}
void WebsocketProtocol::CloseAudioChannel(bool send_goodbye) {
    (void)send_goodbye;
    websocket_.reset();
}
void WebsocketProtocol::OnJson(const char* type_value) {
    auto type = &type_value_;
    type->valuestring = type_value;
                if (strcmp(type->valuestring, "hello") == 0) {
                    hello_count_++;
                } else {
                    other_json_count_++;
                }
}
bool WebsocketProtocol::OpenAudioChannel() {
    attempts_++;
    websocket_ = network->CreateWebSocket(1);
    websocket_->OnDisconnected([this]() {
        ESP_LOGI(TAG, "Websocket disconnected");
        if (on_audio_channel_closed_ != nullptr) {
            on_audio_channel_closed_();
        }
    });
    if (!next_success_) {
        SetError("server_not_connected");
        return false;
    }
    connected_ = true;
    if (on_audio_channel_opened_ != nullptr) {
        on_audio_channel_opened_();
    }
    return true;
}`,
  application: `void RunTick() {
            clock_ticks_++;
}`,
};

test('firmware reconnect patch is idempotent, documents exact backoff progression, and rejects incompatible source before writing', () => {
  const scriptSrc = fs.readFileSync(new URL('../scripts/patch-firmware-ws-reconnect.mjs', import.meta.url), 'utf8');
  assert.match(scriptSrc, /2s -> 4s -> 8s -> 16s -> 30s/);
  for (const [kind, fixture] of Object.entries(fixtures)) {
    const first = patchWsReconnectSource(fixture, kind);
    assert.equal(first.changed, true);
    assert.ok(first.source.includes(WS_RECONNECT_MARKER));
    assert.deepEqual(patchWsReconnectSource(first.source, kind), { source: first.source, changed: false });
    assert.throws(() => patchWsReconnectSource('incompatible source', kind), /anchor missing/);
  }
});

test('patched C++ callbacks silently retry with bounded backoff, guard stale sockets, dismiss alerts on recovery, and respect goodbye/local close', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stackchan-reconnect-cpp-'));
  const protocol = patchWsReconnectSource(fixtures.protocol, 'protocol').source;
  const header = patchWsReconnectSource(fixtures.header, 'header').source
    .replace('#include "protocol.h"', '')
    .replace('private:', `public:
    struct JsonType { const char* valuestring = ""; } type_value_;
    std::shared_ptr<FakeNetwork> network = std::make_shared<FakeNetwork>();
    std::shared_ptr<FakeSocket> websocket_;
    bool next_success_ = true;
    bool connected_ = false;
    int attempts_ = 0, hello_count_ = 0, other_json_count_ = 0, error_alerts_ = 0, connected_callbacks_ = 0;
    void CloseAudioChannel(bool);
    bool OpenAudioChannel();
    void OnJson(const char*);`);
  const websocket = patchWsReconnectSource(fixtures.websocket, 'websocket').source;
  const source = `
#include <atomic>
#include <cassert>
#include <chrono>
#include <cstdint>
#include <cstring>
#include <functional>
#include <memory>
#include <string>
#define ESP_LOGI(...) ((void)0)
struct FakeSocket {
    std::function<void()> disconnected;
    void OnDisconnected(std::function<void()> fn) { disconnected = fn; }
};
struct FakeNetwork {
    std::shared_ptr<FakeSocket> CreateWebSocket(int) { return std::make_shared<FakeSocket>(); }
};
${protocol}
${header}
bool WebsocketProtocol::IsAudioChannelOpened() const { return connected_; }
${websocket}
int64_t Now() {
    return std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::steady_clock::now().time_since_epoch()).count();
}
int main() {
    WebsocketProtocol ws;
    ws.OnNetworkError([&](const std::string&) { ws.error_alerts_++; });
    ws.OnConnected([&]() { ws.connected_callbacks_++; });

    // 0. Cold boot / poweron reset: Start() arms silent background connect (1s delay) without waiting for manual wake
    assert(ws.Start());
    assert(ws.reconnect_enabled_);
    assert(ws.reconnect_pending_);
    assert(ws.IsAudioChannelReconnecting());
    assert(ws.reconnect_delay_ms_ == 1000);
    assert(ws.reconnect_at_ms_ >= Now() + 950);
    ws.reconnect_at_ms_ = 0;
    ws.PollAudioChannelReconnect();
    assert(ws.attempts_ == 1);
    assert(!ws.reconnect_pending_);
    assert(!ws.IsAudioChannelReconnecting());
    assert(ws.connected_callbacks_ == 1);
    assert(ws.error_alerts_ == 0);

    // 1. Remote disconnect schedules 1s retry (not inside callback)
    auto sock1 = ws.websocket_;
    ws.connected_ = false;
    sock1->disconnected();
    assert(ws.attempts_ == 1);
    assert(ws.reconnect_pending_);
    assert(ws.IsAudioChannelReconnecting());
    assert(ws.reconnect_at_ms_ >= Now() + 950);
    ws.PollAudioChannelReconnect();
    assert(ws.attempts_ == 1);

    // 2. Background retry failure is SILENT (zero error_alerts_), increments failure counter, and applies exponential backoff (2s -> 4s -> 8s -> 16s -> 30s cap)
    const int expected_delays[] = {2000, 4000, 8000, 16000, 30000, 30000};
    ws.next_success_ = false;
    uint32_t expected_failures = 0;
    for (int d : expected_delays) {
        ws.reconnect_at_ms_ = 0;
        ws.PollAudioChannelReconnect();
        expected_failures++;
        assert(ws.error_alerts_ == 0);
        assert(ws.reconnect_pending_);
        assert(ws.reconnect_delay_ms_ == d);
        assert(ws.GetAudioChannelReconnectFailures() == expected_failures);
    }

    // 3. Recovery resets backoff to 1s, clears pending & failure counter, and invokes on_connected_ (DismissAlert)
    ws.reconnect_at_ms_ = 0;
    ws.next_success_ = true;
    ws.PollAudioChannelReconnect();
    assert(!ws.reconnect_pending_);
    assert(ws.reconnect_delay_ms_ == 1000);
    assert(ws.GetAudioChannelReconnectFailures() == 0);
    assert(ws.connected_callbacks_ == 2);
    assert(ws.error_alerts_ == 0);

    // 4. Stale socket disconnect callback from sock1 must NOT arm reconnect on newer socket
    sock1->disconnected();
    assert(!ws.reconnect_pending_);

    // 5. Explicit foreground OpenAudioChannel failure still reports on_network_error_
    ws.connected_ = false;
    ws.next_success_ = false;
    assert(!ws.OpenAudioChannel());
    assert(ws.error_alerts_ == 1);
    ws.next_success_ = true;
    assert(ws.OpenAudioChannel());

    // 6. Gateway goodbye before sleep disables auto-reconnect AND is still delivered (not swallowed)
    auto sock_sleep = ws.websocket_;
    const int before_other_json = ws.other_json_count_;
    ws.OnJson("goodbye");
    assert(ws.other_json_count_ == before_other_json + 1);
    ws.connected_ = false;
    sock_sleep->disconnected();
    ws.reconnect_at_ms_ = 0;
    ws.PollAudioChannelReconnect();
    assert(!ws.reconnect_pending_);
    assert(!ws.IsAudioChannelReconnecting());

    // 7. Intentional local CloseAudioChannel disables auto-reconnect
    assert(ws.OpenAudioChannel());
    auto sock_local = ws.websocket_;
    ws.CloseAudioChannel(true);
    ws.connected_ = false;
    sock_local->disconnected();
    ws.reconnect_at_ms_ = 0;
    ws.PollAudioChannelReconnect();
    assert(!ws.reconnect_pending_);
    assert(!ws.IsAudioChannelReconnecting());
}
`;
  try {
    fs.writeFileSync(path.join(root, 'test.cc'), source);
    const compiled = spawnSync('g++', ['-std=c++17', '-Wall', '-Wextra', '-Werror', path.join(root, 'test.cc'), '-o', path.join(root, 'test')], { encoding: 'utf8' });
    if (compiled.error?.code === 'ENOENT' && !process.env.CI) {
      t.skip('g++ not installed locally');
      return;
    }
    assert.equal(compiled.status, 0, compiled.error?.message || compiled.stderr);
    const executed = spawnSync(path.join(root, 'test'), [], { encoding: 'utf8' });
    assert.equal(executed.status, 0, executed.error?.message || executed.stderr);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('patchWsReconnectFiles patches all 4 xiaozhi-esp32 files on disk atomically and idempotently', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stackchan-ws-reconn-files-'));
  try {
    const base = path.join(tmp, 'xiaozhi-esp32', 'main');
    fs.mkdirSync(path.join(base, 'protocols'), { recursive: true });
    fs.writeFileSync(path.join(base, 'protocols', 'protocol.h'), fixtures.protocol);
    fs.writeFileSync(path.join(base, 'protocols', 'websocket_protocol.h'), fixtures.header);
    fs.writeFileSync(path.join(base, 'protocols', 'websocket_protocol.cc'), fixtures.websocket);
    fs.writeFileSync(path.join(base, 'application.cc'), fixtures.application);

    const r1 = patchWsReconnectFiles(tmp);
    assert.equal(r1.length, 4);
    assert.equal(r1.every((item) => item.changed), true);

    const r2 = patchWsReconnectFiles(tmp);
    assert.equal(r2.every((item) => !item.changed), true);

    for (const rel of ['protocols/protocol.h', 'protocols/websocket_protocol.h', 'protocols/websocket_protocol.cc', 'application.cc']) {
      const text = fs.readFileSync(path.join(base, rel), 'utf8');
      assert.ok(text.includes(WS_RECONNECT_MARKER), `${rel} must contain marker`);
    }

    // Fail-closed: if one file lacks its anchor, no partial writes occur to earlier files
    const tmpFail = fs.mkdtempSync(path.join(os.tmpdir(), 'stackchan-ws-reconn-fail-'));
    try {
      const failBase = path.join(tmpFail, 'xiaozhi-esp32', 'main');
      fs.mkdirSync(path.join(failBase, 'protocols'), { recursive: true });
      fs.writeFileSync(path.join(failBase, 'protocols', 'protocol.h'), fixtures.protocol);
      fs.writeFileSync(path.join(failBase, 'protocols', 'websocket_protocol.h'), fixtures.header);
      fs.writeFileSync(path.join(failBase, 'protocols', 'websocket_protocol.cc'), fixtures.websocket);
      fs.writeFileSync(path.join(failBase, 'application.cc'), 'no clock tick anchor here');
      assert.throws(() => patchWsReconnectFiles(tmpFail), /anchor missing/);
      assert.equal(fs.readFileSync(path.join(failBase, 'protocols', 'protocol.h'), 'utf8'), fixtures.protocol);
    } finally {
      fs.rmSync(tmpFail, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('build-stackchan-firmware.yml wires enable_ws_reconnect by default and invokes patch-firmware-ws-reconnect.mjs without L3 keywords', () => {
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const wfPath = path.resolve(testDir, '../../../.github/workflows/build-stackchan-firmware.yml');
  const wf = fs.readFileSync(wfPath, 'utf8');
  assert.match(wf, /enable_ws_reconnect:[\s\S]{0,200}default:\s*true/);
  assert.match(wf, /ENABLE_WS_RECONNECT:\s*\$\{\{\s*github\.event\.inputs\.enable_ws_reconnect\s*\}\}/);
  const stepStart = wf.indexOf('- name: Apply optional WebSocket auto-reconnect patch');
  const stepEnd = wf.indexOf('- name: Write sdkconfig.defaults.local', stepStart);
  assert.ok(stepStart > 0 && stepEnd > stepStart, 'ws-reconnect patch step must precede sdkconfig step');
  const stepBody = wf.slice(stepStart, stepEnd);
  assert.ok(
    stepBody.includes('node "$GITHUB_WORKSPACE/adapters/stackchan-gateway/scripts/patch-firmware-ws-reconnect.mjs" /tmp/stackchan/firmware'),
    'workflow must delegate to SSOT patch-firmware-ws-reconnect.mjs',
  );
  assert.equal(stepBody.includes('permissions:'), false);
  assert.equal(stepBody.includes('secrets.'), false);
  assert.equal(stepBody.includes('pull_request_target'), false);
});

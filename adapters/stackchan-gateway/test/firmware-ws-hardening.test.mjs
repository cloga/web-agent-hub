import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { patchDeviceHealthFiles } from '../scripts/patch-firmware-device-health.mjs';
import { patchWsReconnectSource } from '../scripts/patch-firmware-ws-reconnect.mjs';
import { physicalFirmwareTargets } from '../scripts/firmware-physical-wire.mjs';
import {
  patchEspTcpSendSource, patchWebsocketProtocolHardeningSource, patchWsHardeningFiles,
} from '../scripts/firmware-ws-hardening.mjs';
import { patchPmicResetCauseFiles } from '../scripts/firmware-pmic-reset-cause.mjs';

function fixture(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stackchan-firmware-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [name, source] of Object.entries(files)) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, source);
  }
  return root;
}

// 78/esp-ml307@39638f2: preserve the exact send loop, not just the error log.
const tcp = `int EspTcp::Send(const std::string& data) {
    if (!connected_) {
        ESP_LOGE(TAG, "Not connected");
        return -1;
    }

    size_t total_sent = 0;
    size_t data_size = data.size();
    const char* data_ptr = data.data();

    while (total_sent < data_size) {
        int ret = send(tcp_fd_, data_ptr + total_sent, data_size - total_sent, 0);

        if (ret <= 0) {
            ESP_LOGE(TAG, "Send failed: ret=%d, errno=%d", ret, errno);
            return ret;
        }

        total_sent += ret;
    }

    return total_sent;
}`;

test('failed writes retire the stream, never closing or joining it from Send', () => {
  const decoy = tcp.replace('EspTcp::Send', 'Other::Send');
  const first = patchEspTcpSendSource(decoy + '\n' + tcp);
  assert.equal(first.changed, true);
  assert.ok(first.source.startsWith(decoy));
  assert.match(first.source, /STACKCHAN_WS_HARDENING_PATCHED/);
  assert.match(first.source, /connected_\.exchange\(false\)/);
  assert.match(first.source, /if \(tcp_fd_ != -1\)[\s{]*shutdown\(tcp_fd_, SHUT_RDWR\)/);
  assert.doesNotMatch(first.source, /\b(?:close|Disconnect)\s*\(/);
  assert.deepEqual(patchEspTcpSendSource(first.source), { source: first.source, changed: false });
  for (const broken of [decoy, tcp.replace('total_sent <', 'total_sent <='), tcp.replace('Send failed:', 'Failed:')]) {
    assert.throws(() => patchEspTcpSendSource(broken), /anchor/i);
  }
});

// Reduced 78/xiaozhi-esp32@v2.5.2 protocol with all socket access paths.
const header = `#include "protocol.h"
class WebsocketProtocol : public Protocol {
public:
    bool Start() override;
    bool SendAudio(std::unique_ptr<AudioStreamPacket> packet) override;
    bool OpenAudioChannel() override;
    void CloseAudioChannel(bool send_goodbye = true) override;
    bool IsAudioChannelOpened() const override;
private:
    std::unique_ptr<WebSocket> websocket_;
    bool SendText(const std::string& text) override;
};`;
const websocket = `#include "websocket_protocol.h"
#include "application.h"
bool WebsocketProtocol::Start() {
    // Only connect to server when audio channel is needed
    return true;
}
bool WebsocketProtocol::SendAudio(std::unique_ptr<AudioStreamPacket> packet) {
    if (websocket_ == nullptr || !websocket_->IsConnected()) {
        return false;
    }
    return websocket_->Send(packet->payload.data(), packet->payload.size(), true);
}
bool WebsocketProtocol::SendText(const std::string& text) {
    if (websocket_ == nullptr || !websocket_->IsConnected()) {
        return false;
    }
    return websocket_->Send(text);
}
bool WebsocketProtocol::IsAudioChannelOpened() const {
    return websocket_ != nullptr && websocket_->IsConnected() && !error_occurred_ && !IsTimeout();
}
void WebsocketProtocol::CloseAudioChannel(bool send_goodbye) {
    websocket_.reset();
}
bool WebsocketProtocol::OpenAudioChannel() {
    auto network = Board::GetInstance().GetNetwork();
    websocket_ = network->CreateWebSocket(1);
    if (websocket_ == nullptr) {
        return false;
    }
    websocket_->OnData([this](const char* data, size_t len, bool binary) {
                if (strcmp(type->valuestring, "hello") == 0) {
                }
    });
    websocket_->OnDisconnected([this]() {
        ESP_LOGI(TAG, "Websocket disconnected");
    });
    if (auto connected = websocket_->Connect(url.c_str()); !connected) return false;
    if (!SendText(message)) {
        return false;
    }
    if (on_audio_channel_opened_ != nullptr) {}
    return true;
}
void WebsocketProtocol::ParseServerHello(const cJSON* root) {
}`;

for (const composed of [false, true]) {
  test(`shared snapshots and scheduled Pong ${composed ? 'after device events and reconnect' : 'on upstream'}`, () => {
    const physical = physicalFirmwareTargets((s, a, b) => s.replace(a, b), 'PHYSICAL_TEST');
    for (const [kind, file, original] of [['header', 'websocket_protocol.h', header], ['websocket', 'websocket_protocol.cc', websocket]]) {
      const input = composed ? patchWsReconnectSource(physical.find(p => p.file.at(-1) === file).fn(original).source, kind).source : original;
      const patch = s => patchWebsocketProtocolHardeningSource(s, kind);
      const { source, changed } = patch(input);
      assert.equal(changed, true);
      assert.match(source, /STACKCHAN_WS_HARDENING_PATCHED/);
      assert.deepEqual(patch(source), { source, changed: false });
      assert.throws(() => patch('incompatible'), /anchor/i);
      if (kind === 'header') {
        assert.match(source, /mutable std::mutex websocket_mutex_/);
        assert.match(source, /std::shared_ptr<WebSocket> websocket_;/);
        assert.match(source, /lock_guard<std::mutex> \w+\(websocket_mutex_\)/);
        assert.match(source, /websocket_\.swap\(/);
      } else {
        assert.doesNotMatch(source, /\bwebsocket_\b/);
        assert.match(source, /std::weak_ptr<WebSocket>[\s\S]*->OnPing\([\s\S]*Application::GetInstance\(\)\.Schedule\([\s\S]*\.lock\(\)[\s\S]*->SendPong\(/);
        for (const method of ['SendAudio', 'SendText', 'IsAudioChannelOpened', ...(composed ? ['SendStackChanDeviceEvent'] : [])]) {
          const body = source.split(`WebsocketProtocol::${method}(`)[1].split('\n}')[0];
          assert.match(body, /auto ws = GetWebSocket\(\);[\s\S]*ws->IsConnected\(\)/);
          if (method !== 'IsAudioChannelOpened') assert.match(body, /ws->Send\(/);
        }
        if (composed) assert.match(source, /connection_gen_\.load\(\) == conn_gen/);
      }
    }
  });
}

test('optional managed source can arrive later; required or drifted inputs fail before any write', (t) => {
  const protocol = 'xiaozhi-esp32/main/protocols/websocket_protocol';
  const root = fixture(t, { [`${protocol}.h`]: header, [`${protocol}.cc`]: websocket });
  const managed = path.join(root, 'managed_components/78__esp-ml307/src/esp/esp_tcp.cc');
  const required = () => patchWsHardeningFiles(root, { requireManagedComponent: true });
  assert.throws(required, /esp_tcp\.cc/);
  fs.mkdirSync(path.dirname(managed), { recursive: true });
  fs.writeFileSync(managed, 'drift');
  assert.throws(() => patchWsHardeningFiles(root), /anchor/i);
  assert.equal(fs.readFileSync(path.join(root, `${protocol}.h`), 'utf8'), header);
  fs.unlinkSync(managed);
  assert.equal(patchWsHardeningFiles(root).filter(r => r.changed).length, 2);
  fs.writeFileSync(managed, tcp.replaceAll('\n', '\r\n'));
  assert.deepEqual(required().filter(r => r.changed).map(r => r.filePath), [managed]);
  assert.ok(required().every(r => !r.changed));
});

const boardDir = 'xiaozhi-esp32/main/boards/common';
const stackFile = 'main/hal/board/stackchan.cc';
// m5stack/StackChan@5832c481 constructor, poll and GetBatteryLevel anchors.
const healthFiles = {
  [`${boardDir}/board.h`]: `class Board {
public:
    virtual bool GetBatteryLevel(int &level, bool& charging, bool& discharging);
};`,
  [`${boardDir}/board.cc`]: `#include <esp_chip_info.h>
std::string Board::GetSystemInfoJson() {
    json += R"("board":)" + GetBoardJson();
}`,
  [`${boardDir}/wifi_board.cc`]: `#include <esp_log.h>
std::string WifiBoard::GetDeviceStatusJson() {
    if (board.GetBatteryLevel(level, charging, discharging)) {
        auto battery = cJSON_CreateObject();
        cJSON_AddBoolToObject(battery, "charging", charging);
        cJSON_AddItemToObject(root, "battery", battery);
    }
    cJSON_AddStringToObject(network, "signal", signal);
    auto str = cJSON_PrintUnformatted(root);
}`,
  [stackFile]: `class Pmic : public Axp2101 {
public:
    Pmic(i2c_master_bus_handle_t i2c_bus, uint8_t addr) : Axp2101(i2c_bus, addr)
    {
        uint8_t data = ReadReg(0x90);
    }
    esp_err_t TryReadBatteryLevel(int& level) { return ESP_OK; }
};
class M5StackCoreS3Board : public WifiBoard {
    PowerState power_state_;
    void PollPowerSaveState()
    {
        last_power_state_check_ms_ = now_ms;
        RefreshPowerState();
    }
    virtual bool GetBatteryLevel(int& level, bool& charging, bool& discharging) override { return true; }
};`,
};

test('device health composition caches both boot bytes, emitting only valid numbers in both battery objects', (t) => {
  const root = fixture(t, healthFiles);
  assert.throws(() => patchPmicResetCauseFiles(root), /patch-firmware-device-health/);
  patchDeviceHealthFiles(root);
  assert.equal(patchPmicResetCauseFiles(root).filter(r => r.changed).length, 4);
  const read = name => fs.readFileSync(path.join(root, name), 'utf8');
  const stack = read(stackFile);
  const ctor = stack.split('    Pmic(')[1].split('ReadReg(0x90)')[0];
  assert.doesNotMatch(stack, /WriteReg/);
  assert.match(stack, /auto power = battery_power_;\s+pmic_->CopyResetCause\(power\);\s+return power;/);
  for (const [reg, key] of [['0x20', 'pmic_pwron_status'], ['0x21', 'pmic_pwroff_status']]) {
    assert.equal(stack.split(`TryReadRegs(${reg},`).length, 2);
    assert.ok(ctor.includes(`TryReadRegs(${reg},`));
    assert.ok(read(`${boardDir}/board.h`).includes(`int ${key} = -1;`));
    const ota = read(`${boardDir}/board.cc`);
    const mcp = read(`${boardDir}/wifi_board.cc`);
    assert.ok(ota.includes(`R"(,"${key}":)" + std::to_string(power.${key})`));
    assert.ok(mcp.includes(`cJSON_AddNumberToObject(battery, "${key}", power.${key});`));
    for (const source of [ota, mcp]) assert.ok(source.includes(`if (power.${key} >= 0)`));
  }
  const before = Object.keys(healthFiles).map(read);
  assert.ok(before.every(s => s.includes('STACKCHAN_PMIC_RESET_CAUSE_PATCHED')));
  assert.ok(patchPmicResetCauseFiles(root).every(r => !r.changed));
  assert.deepEqual(Object.keys(healthFiles).map(read), before);
});

test('constructor drift rejects the PMIC patch set without editing any file', (t) => {
  const root = fixture(t, { ...healthFiles, [stackFile]: healthFiles[stackFile].replace('Pmic(', 'Other(') });
  patchDeviceHealthFiles(root);
  const snapshot = () => Object.keys(healthFiles).map(name => fs.readFileSync(path.join(root, name), 'utf8'));
  const before = snapshot();
  assert.throws(() => patchPmicResetCauseFiles(root), /anchor.*Pmic/i);
  assert.deepEqual(snapshot(), before);
});

test('native probes: send fences, queued binary Pong lifetime and independent read-once boot bytes', (t) => {
  const root = fixture(t, healthFiles);
  patchDeviceHealthFiles(root);
  patchPmicResetCauseFiles(root);
  const stack = fs.readFileSync(path.join(root, stackFile), 'utf8');
  const protocol = patchWebsocketProtocolHardeningSource(websocket, 'websocket').source;
  fs.writeFileSync(path.join(root, 'probe.cpp'), `#include <atomic>
#include <cassert>
#include <cstdint>
#include <functional>
#include <memory>
#include <string>
#define ESP_LOGE(...)
#define ESP_LOGW(...)
constexpr int SHUT_RDWR = 2;
int writes = 0, shutdowns = 0, callbacks = 0, failure = 0;
int send(int, const char*, size_t, int) { return ++writes == 1 ? 1 : failure; }
void shutdown(int fd, int how) { assert(fd == 7 && how == SHUT_RDWR); ++shutdowns; }
struct EspTcp {
    std::atomic<bool> connected_{true};
    int tcp_fd_ = 7;
    std::function<void()> disconnect_callback_ = [this] { assert(!connected_); ++callbacks; };
    int Send(const std::string&);
};
${patchEspTcpSendSource(tcp).source}
std::function<void()> queued;
struct Application {
    static Application GetInstance() { return {}; }
    void Schedule(std::function<void()>&& fn) { queued = std::move(fn); }
};
std::string pong;
struct WebSocket {
    std::function<void(const char*, size_t)> ping;
    void OnPing(decltype(ping) fn) { ping = fn; }
    bool IsConnected() const { return true; }
    bool SendPong(const char* p, size_t n) { pong.assign(p, n); return true; }
};
using i2c_master_bus_handle_t = int;
using esp_err_t = int;
constexpr int ESP_OK = 0;
struct Axp2101 {
    int failed, reads = 0;
    Axp2101(int fail, uint8_t) : failed(fail) {}
    int ReadReg(int) { return 0; }
    int TryReadRegs(int reg, uint8_t* out, int n) {
        assert(n == 1 && reg == 0x20 + reads++);
        *out = reg == 0x20 ? 0 : 255;
        return reg == failed ? -1 : ESP_OK;
    }
};
${fs.readFileSync(path.join(root, boardDir, 'board.h'), 'utf8')}
${stack.slice(0, stack.indexOf('class M5StackCoreS3Board'))}
int main() {
    auto ws = std::make_shared<WebSocket>();
    ${protocol.slice(protocol.indexOf('std::weak_ptr'), protocol.indexOf('ws->OnDisconnected'))}
    char data[] = "a\\0b";
    ws->ping(data, 3); data[0] = 'c'; assert(pong.empty());
    queued(); assert(pong == std::string("a\\0b", 3));
    ws->ping(nullptr, 0); queued(); assert(pong.empty());
    ws->ping(data, 3); ws.reset(); queued(); assert(weak.expired() && pong.empty());
    for (int fail : {0, 0x20, 0x21}) {
        Pmic chip(fail, 0);
        Board::BatteryPowerTelemetry power;
        chip.CopyResetCause(power); chip.CopyResetCause(power);
        assert(chip.reads == 2 && power.pmic_pwron_status == (fail == 0x20 ? -1 : 0));
        assert(power.pmic_pwroff_status == (fail == 0x21 ? -1 : 255));
    }
    for (int result : {-1, 0, 1}) {
        failure = result;
        EspTcp stream;
        writes = shutdowns = callbacks = 0;
        if (result == 1) {
            assert(stream.Send("ab") == 2 && stream.connected_ && !shutdowns && !callbacks);
            continue;
        }
        assert(stream.Send("ab") < 0 && !stream.connected_);
        assert(stream.Send("next") < 0 && writes == 2 && shutdowns == 1 && callbacks == 1);
        EspTcp fresh;
        assert(fresh.Send("ab") < 0 && !fresh.connected_ && callbacks == 2);
    }
}`);
  const compiler = process.env.CXX || (process.platform === 'win32' ? 'cl' : 'c++');
  const args = /(?:^|[\\/])cl(?:\.exe)?$/i.test(compiler)
    ? ['/nologo', '/std:c++17', '/EHsc', 'probe.cpp'] : ['-std=c++17', 'probe.cpp', '-o', 'probe'];
  const build = spawnSync(compiler, args, { cwd: root, encoding: 'utf8' });
  if (build.error?.code === 'ENOENT' && !process.env.CXX && process.platform === 'win32') return t.skip('Requires a C++ developer shell');
  assert.ifError(build.error);
  assert.equal(build.status, 0, build.stdout + build.stderr);
  const run = spawnSync(path.join(root, process.platform === 'win32' ? 'probe.exe' : 'probe'), [], { cwd: root, timeout: 5000 });
  assert.ifError(run.error);
  assert.equal(run.status, 0, run.stderr.toString());
});

test('build-stackchan-firmware workflow wires PMIC reset cause after device health and WS hardening after idf.py set-target (#1563)', () => {
  const workflowPath = path.resolve(import.meta.dirname, '..', '..', '..', '.github', 'workflows', 'build-stackchan-firmware.yml');
  const yml = fs.readFileSync(workflowPath, 'utf8');
  assert.match(yml, /adapters\/stackchan-gateway\/scripts\/firmware-ws-hardening\.mjs/);
  assert.match(yml, /adapters\/stackchan-gateway\/scripts\/firmware-pmic-reset-cause\.mjs/);
  assert.match(yml, /enable_ws_hardening:/);
  assert.match(yml, /enable_pmic_reset_cause:/);
  assert.match(yml, /"wsHardening":\s*env_bool\("ENABLE_WS_HARDENING",\s*True\)/);
  assert.match(yml, /"pmicResetCause":\s*env_bool\("ENABLE_DEVICE_HEALTH",\s*True\)\s+and\s+env_bool\("ENABLE_PMIC_RESET_CAUSE",\s*True\)/);

  const healthIdx = yml.indexOf('patch-firmware-device-health.mjs');
  const pmicIdx = yml.indexOf('firmware-pmic-reset-cause.mjs', healthIdx);
  assert.ok(healthIdx > 0 && pmicIdx > healthIdx, 'firmware-pmic-reset-cause.mjs must run after patch-firmware-device-health.mjs');

  const setTargetIdx = yml.indexOf('idf.py set-target esp32s3');
  const wsHardeningCmd = 'firmware-ws-hardening.mjs" /tmp/stackchan/firmware --require-managed-component';
  const wsIdx = yml.indexOf(wsHardeningCmd);
  const buildIdx = yml.indexOf('idf.py build');
  assert.ok(setTargetIdx > 0 && wsIdx > setTargetIdx && buildIdx > wsIdx,
    'firmware-ws-hardening.mjs --require-managed-component must run after idf.py set-target esp32s3 and before idf.py build');
});


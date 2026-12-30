import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isNetworkError,
  createNetworkAlertController,
  OFFLINE_ALERT_LED,
  CLEAR_ALERT_LED,
  OFFLINE_ALERT_BUBBLES,
} from '../src/networkAlert.mjs';
import { createHubDeviceSync } from '../src/hubDeviceSync.mjs';
import {
  patchNetworkAlertDisplaySource,
  patchNetworkAlertApplicationSource,
  NETWORK_ALERT_MARKER,
} from '../scripts/patch-firmware-network-alert.mjs';

function makeMockDevice(id = 'robot-1') {
  const jsonSent = [];
  const binarySent = [];
  return {
    id,
    audioFormat: 'opus',
    audioSampleRate: 16000,
    audioChannels: 1,
    audioFrameDurationMs: 60,
    mcpSupported: true,
    usesStackChanFrames: true,
    listening: false,
    _speakingNow: false,
    audioEpoch: 0,
    conn: {
      readyState: 'open',
      sendJson: (msg) => jsonSent.push(msg),
      sendBinary: (buf) => binarySent.push(buf),
    },
    jsonSent,
    binarySent,
  };
}

function makeMockSpeechAndCodec() {
  const synthesized = [];
  const speechProvider = {
    configured: true,
    provider: 'volcengine',
    getTtsProvider: () => 'volcengine',
    getVoice: () => 'test-voice',
    getSpeed: () => 1,
    getPitch: () => 0,
    synthesize: async (text) => {
      synthesized.push(text);
      const wavHeader = Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ', 'binary');
      return { audio: Buffer.concat([wavHeader, Buffer.from(text)]), format: 'wav' };
    },
  };
  const audioCodec = {
    available: true,
    encodeAudioToOpus: async () => [Buffer.from([0x11, 0x22, 0x33]), Buffer.from([0x44, 0x55, 0x66])],
  };
  return { speechProvider, audioCodec, synthesized };
}

test('isNetworkError: classifies connectivity/5xx errors vs 4xx auth errors', () => {
  assert.equal(isNetworkError(Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' })), true);
  assert.equal(isNetworkError(new Error('fetch failed')), true);
  assert.equal(isNetworkError(Object.assign(new Error('aborted'), { name: 'AbortError' })), true);
  assert.equal(isNetworkError('HTTP 503', 503), true);
  assert.equal(isNetworkError('HTTP 502', 502), true);
  assert.equal(isNetworkError('Unauthorized', 401), false);
  assert.equal(isNetworkError('Forbidden', 403), false);
  assert.equal(isNetworkError('Not Found', 404), false);
});

test('networkAlert: triggers offline LED + cached audio after threshold and clears on recovery', async () => {
  const device = makeMockDevice();
  const { speechProvider, audioCodec } = makeMockSpeechAndCodec();
  const ledCalls = [];
  const subtitles = [];
  let clock = 1_000_000;

  const ctrl = createNetworkAlertController({
    speechProvider,
    audioCodec,
    getDevices: () => [device],
    setLed: (args) => ledCalls.push(args),
    stage: { updateSubtitle: (s) => subtitles.push(s) },
    cacheDir: '',
    offlineThreshold: 3,
    speakCooldownMs: 60_000,
    downlinkPacing: false,
    now: () => clock,
    logger: { info() {}, warn() {}, debug() {} },
  });

  await ctrl.warmUp({ device });
  assert.deepEqual(ctrl.getState().cachedCues, { offline: true, recovered: true });

  // Cold-start OK does not trigger recovery notification
  ctrl.recordHeartbeatResult({ ok: true, status: 200 });
  assert.equal(ledCalls.length, 0);
  assert.equal(device.binarySent.length, 0);

  // 401 auth error is not treated as network disconnect
  ctrl.recordHeartbeatResult({ ok: false, status: 401, error: 'Unauthorized' });
  assert.equal(ctrl.getState().consecutiveFailures, 0);
  assert.equal(ctrl.getState().online, true);

  // 2 consecutive network errors stay below threshold (3)
  ctrl.recordHeartbeatResult({ ok: false, error: new Error('fetch failed') });
  ctrl.recordHeartbeatResult({ ok: false, error: new Error('fetch failed') });
  assert.equal(ctrl.getState().online, true);
  assert.equal(ctrl.getState().consecutiveFailures, 2);
  assert.equal(ledCalls.length, 0);

  // 3rd consecutive network error triggers offline alert
  ctrl.recordHeartbeatResult({ ok: false, error: new Error('fetch failed') });
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(ctrl.getState().online, false);
  assert.equal(ctrl.getState().alertActive, true);
  assert.deepEqual(ledCalls[0], { ...OFFLINE_ALERT_LED, deviceId: 'robot-1' });
  assert.ok(ledCalls.length >= 2 && ledCalls.at(-1).red === OFFLINE_ALERT_LED.red, 'expected offline LED re-applied after tts:stop');
  assert.ok(device.binarySent.length >= 2, 'expected cached offline Opus frames to be sent');
  const lastStopIdx = device.jsonSent.findLastIndex((m) => m.type === 'tts' && m.state === 'stop');
  const lastSadIdx = device.jsonSent.findLastIndex((m) => m.type === 'llm' && m.emotion === 'sad');
  assert.ok(lastSadIdx > lastStopIdx, 'expected sad emotion re-applied after tts:stop');
  assert.equal(subtitles.at(-1)?.text, OFFLINE_ALERT_BUBBLES.offline);

  // Recovery clears LED, sends happy emotion, plays recovered audio
  const prevBinaryCount = device.binarySent.length;
  ctrl.recordHeartbeatResult({ ok: true, status: 200 });
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(ctrl.getState().online, true);
  assert.equal(ctrl.getState().alertActive, false);
  assert.deepEqual(ledCalls.at(-1), { ...CLEAR_ALERT_LED, deviceId: 'robot-1' });
  assert.ok(device.binarySent.length > prevBinaryCount, 'expected cached recovery Opus frames to be sent');
  assert.ok(device.jsonSent.some((m) => m.type === 'llm' && m.emotion === 'happy'));
});

test('networkAlert: persists cached cues to disk for offline boot and syncs reconnecting devices', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stackchan-offline-cue-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const device1 = makeMockDevice('robot-1');
  const { speechProvider, audioCodec } = makeMockSpeechAndCodec();

  const warmCtrl = createNetworkAlertController({
    speechProvider,
    audioCodec,
    getDevices: () => [device1],
    cacheDir: tmpDir,
    downlinkPacing: false,
    logger: { info() {}, warn() {}, debug() {} },
  });
  await warmCtrl.warmUp({ device: device1 });

  // Second instance starts with speechProvider unconfigured (offline boot)
  const device2 = makeMockDevice('robot-2');
  const ledCalls = [];
  const coldCtrl = createNetworkAlertController({
    speechProvider: { configured: false },
    audioCodec,
    getDevices: () => [device2],
    setLed: (args) => ledCalls.push(args),
    cacheDir: tmpDir,
    offlineThreshold: 1,
    downlinkPacing: false,
    logger: { info() {}, warn() {}, debug() {} },
  });
  assert.deepEqual(coldCtrl.getState().cachedCues, { offline: true, recovered: true });

  const turnRes = await coldCtrl.notifyTurnNetworkError(device2, { error: new Error('ENOTFOUND') });
  assert.equal(turnRes.ok, true);
  assert.equal(turnRes.spoke, true);
  assert.ok(device2.binarySent.length >= 2);
  assert.deepEqual(ledCalls[0], { ...OFFLINE_ALERT_LED, deviceId: 'robot-2' });

  // Reconnecting device during active outage gets LED + bubble without speaking
  const device3 = makeMockDevice('robot-3');
  coldCtrl.onDeviceConnected(device3);
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(ledCalls.at(-1), { ...OFFLINE_ALERT_LED, deviceId: 'robot-3' });
  assert.equal(device3.binarySent.length, 0);
  assert.ok(device3.jsonSent.some((m) => m.type === 'tts' && m.state === 'sentence_start' && m.text === OFFLINE_ALERT_BUBBLES.offline));
});

test('hubDeviceSync: reports heartbeat success and network failures to gateway.recordHubHeartbeatResult', async () => {
  const events = [];
  const gateway = {
    getStatus: () => ({ connectedDevices: [] }),
    recordHubHeartbeatResult: (ev) => events.push(ev),
  };

  let mode = 'throw';
  const sync = createHubDeviceSync({
    hubUrl: 'https://hub.example.invalid',
    hostToken: 'test-token',
    deviceId: 'stackchan-test',
    gateway,
    fetchImpl: async () => {
      if (mode === 'throw') throw new Error('fetch failed');
      if (mode === '503') return { ok: false, status: 503, text: async () => 'Service Unavailable' };
      return { ok: true, status: 200, json: async () => ({ commands: [] }) };
    },
    logger: { info() {}, warn() {}, debug() {} },
  });

  await sync.beat();
  mode = '503';
  await sync.beat();
  mode = 'ok';
  await sync.beat();

  assert.equal(events.length, 3);
  assert.equal(events[0].ok, false);
  assert.equal(events[1].ok, false);
  assert.equal(events[1].status, 503);
  assert.equal(events[2].ok, true);
  assert.equal(events[2].status, 200);
});

test('patch-firmware-network-alert: patches stackchan_display.cc and application.cc idempotently', () => {
  const sampleDisplay = `
void StackChanAvatarDisplay::SetStatus(const char* status)
{
    } else if (strcmp(status, Lang::Strings::SPEAKING) == 0) {
        if (speaking_modifier_id_ < 0) {
            speaking_modifier_id_ = stackchan.addModifier(std::make_unique<SpeakingModifier>(0, 180, false));
        }

        GetHAL().setRgbColor(0, 0, 0, 50);
        GetHAL().refreshRgb();
    } else {
        avatar.setSpeech(status);
    }
}
`;
  const d1 = patchNetworkAlertDisplaySource(sampleDisplay);
  assert.equal(d1.changed, true);
  assert.ok(d1.source.includes(NETWORK_ALERT_MARKER));
  assert.ok(d1.source.includes('strcmp(status, Lang::Strings::ERROR) == 0'));
  assert.ok(d1.source.includes('GetHAL().setRgbColor(0, 168, 36, 0);'));
  assert.equal(patchNetworkAlertDisplaySource(d1.source).changed, false);

  const sampleApp = `
void Application::HandleNetworkConnectedEvent() {
    ESP_LOGI(TAG, "Network connected");
    auto display = Board::GetInstance().GetDisplay();
    display->UpdateStatusBar(true);
}

void Application::HandleNetworkDisconnectedEvent() {
    auto state = GetDeviceState();
    auto display = Board::GetInstance().GetDisplay();
    display->UpdateStatusBar(true);
}
`;
  const a1 = patchNetworkAlertApplicationSource(sampleApp);
  assert.equal(a1.changed, true);
  assert.ok(a1.source.includes(NETWORK_ALERT_MARKER));
  assert.ok(a1.source.includes('s_stackchan_net_disconnected_alert = true;'));
  assert.ok(a1.source.includes('last_error_message_ = '));
  assert.ok(a1.source.includes('Alert(Lang::Strings::ERROR, last_error_message_.c_str(),'));
  assert.ok(a1.source.includes('DismissAlert();'));
  assert.ok(a1.source.includes('OGG_SUCCESS'));
  assert.equal(patchNetworkAlertApplicationSource(a1.source).changed, false);
});

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Script } from 'node:vm';
import { patchNetworkAlertApplicationSource, patchNetworkAlertDisplaySource } from '../scripts/patch-firmware-network-alert.mjs';
import { patchStackChanDisplayHeader, patchStackChanDisplaySource } from '../scripts/patch-firmware-werewolf-hud.mjs';
import { createDeviceHealthStore, createDeviceHealthSampler } from '../src/deviceHealth.mjs';
import { createStageHub } from '../src/stageHub.mjs';
import { renderStageHtml, renderStageJs } from '../src/stagePage.mjs';

const patch = () => import('../scripts/patch-firmware-wifi-badge.mjs');
const header = `#include <memory>
class StackChanAvatarDisplay : public LvglDisplay {
    void CreateIdleMotionModifier();
public:
    lv_disp_t* GetLvglDisplay();
};`;
const display = `#include "stackchan_display.h"
#define TAG "StackChanAvatarDisplay"
LV_FONT_DECLARE(BUILTIN_TEXT_FONT);
StackChanAvatarDisplay::~StackChanAvatarDisplay()
{
    if (preview_image_ != nullptr) {
        lv_obj_del(preview_image_);
    }
}
void StackChanAvatarDisplay::SetupUI()
{
    lv_obj_add_flag(preview_image_, LV_OBJ_FLAG_HIDDEN);
}

void StackChanAvatarDisplay::SetEmotion(const char* emotion)
{
    if (sleepy) {
        is_sleeping_ = true;
    }
}

void StackChanAvatarDisplay::SetChatMessage(const char* role, const char* content)
{
    DisplayLockGuard lock(this);
}

void StackChanAvatarDisplay::ClearChatMessages()
{
    stackchan.avatar().clearSpeech();
}
void StackChanAvatarDisplay::SetPreviewImage(std::unique_ptr<LvglImage> image)
{
    if (!image) {
        preview_image_cached_.reset();
        return;
    }
    lv_obj_move_foreground(preview_image_);
}
void StackChanAvatarDisplay::UpdateStatusBar(bool update_all)
{
}
void StackChanAvatarDisplay::SetTheme(Theme* theme)
{
    auto text_font  = lvgl_theme->text_font()->font();
    stackchan.avatar().setSpeechTextFont((void*)text_font);
}
void StackChanAvatarDisplay::SetStatus(const char* status)
{
    if (speaking) {
        GetHAL().setRgbColor(0, 0, 0, 50);
        GetHAL().refreshRgb();
    } else {
        avatar.setSpeech(status);
    }
    // Clear sleep state
    if (is_sleeping_) {
        avatar.setSpeech("");
    }
}

void StackChanAvatarDisplay::ShowNotification(const char* notification, int duration_ms)
{
}`;
const application = `#include "application.h"
void Application::HandleNetworkConnectedEvent() {
    display->UpdateStatusBar(true);
}
void Application::HandleNetworkDisconnectedEvent() {
    display->UpdateStatusBar(true);
}
void Application::StartProtocol() {
    protocol_->OnAudioChannelOpened([this, codec, &board]() {
        board.SetPowerSaveLevel(PowerSaveLevel::PERFORMANCE);
    });
    protocol_->OnAudioChannelClosed([this, &board]() {
        Schedule([this]() {
            auto display = Board::GetInstance().GetDisplay();
            display->SetChatMessage("system", "");
            SetDeviceState(kDeviceStateIdle);
        });
    });
}
void Application::HandleStateChangedEvent() {
    switch (new_state) {
        default: break;
    }
}

void Application::StartListeningAudio() {}`;

test('firmware badge stacks with network alert and the optional HUD and is idempotent', async () => {
  const { patchWifiBadgeDisplaySource, patchWifiBadgeDisplayHeader, patchWifiBadgeApplicationSource } = await patch();
  const alertDisplay = patchNetworkAlertDisplaySource(display).source;
  for (const withHud of [false, true]) {
    const source = withHud ? patchStackChanDisplaySource(alertDisplay).source : alertDisplay;
    const patched = patchWifiBadgeDisplaySource(source);
    assert.match(patched.source, /LV_ALIGN_TOP_RIGHT, -6, 6/);
    assert.match(patched.source, /lv_obj_get_style_text_font\(wifi_badge_label_, LV_PART_MAIN\)/);
    assert.match(patched.source, /lv_obj_del\(wifi_badge_\)/);
    assert.match(patched.source, /is_sleeping_.*preview_image_/s);
    assert.equal(patched.source.includes('covered = covered || werewolf_hud_active_'), withHud);
    assert.deepEqual(patchWifiBadgeDisplaySource(patched.source), { changed: false, source: patched.source });
    const patchedHeader = patchWifiBadgeDisplayHeader(withHud ? patchStackChanDisplayHeader(header).source : header);
    assert.match(patchedHeader.source, /wifi_badge_bars_\[4\]/);
    assert.equal(patchWifiBadgeDisplayHeader(patchedHeader.source).changed, false);
  }
  const app = patchWifiBadgeApplicationSource(patchNetworkAlertApplicationSource(application).source);
  assert.match(app.source, /protocol_ && protocol_->IsAudioChannelOpened\(\)/);
  assert.match(app.source, /IsStackChanAudioChannelReconnecting\(\) const \{\s*return false;/);
  assert.match(app.source, /GetStackChanAudioChannelReconnectFailures\(\) const \{\s*return 0;/);
  const appWithReconnect = patchWifiBadgeApplicationSource(`${patchNetworkAlertApplicationSource(application).source}\n/* STACKCHAN_WS_RECONNECT_PATCHED */`);
  assert.match(appWithReconnect.source, /IsStackChanAudioChannelReconnecting\(\) const \{\s*return protocol_ && protocol_->IsAudioChannelReconnecting\(\);/);
  assert.match(appWithReconnect.source, /GetStackChanAudioChannelReconnectFailures\(\) const \{\s*return protocol_ \? protocol_->GetAudioChannelReconnectFailures\(\) : 0;/);
  assert.match(app.source, /OnAudioChannelOpened[\s\S]*?Schedule\([\s\S]*?UpdateStatusBar\(true\)/);
  assert.match(app.source, /OnAudioChannelClosed[\s\S]*?SetDeviceState\(kDeviceStateIdle\);\s+display->UpdateStatusBar\(true\);/);
  assert.equal(patchWifiBadgeApplicationSource(app.source).changed, false);
  assert.throws(() => patchWifiBadgeDisplaySource(display.replace('UpdateStatusBar', 'ChangedUpstream')), /UpdateStatusBar/);
});

test('firmware lays out RSSI, CJK statuses and ASCII fallbacks at their actual font size', async () => {
  const { patchWifiBadgeDisplaySource } = await patch();
  const { source } = patchWifiBadgeDisplaySource(display);
  const setup = source.split('void StackChanAvatarDisplay::CreateWifiBadge()')[1].split('void StackChanAvatarDisplay::RenderWifiBadge()')[0];
  assert.match(source, /lv_obj_set_style_text_font\(wifi_badge_label_, text_font, 0\)/, 'the 20px CJK theme must survive SetTheme');
  assert.match(setup, /wifi_badge_ = rect\(lv_screen_active\(\), LV_SIZE_CONTENT, LV_SIZE_CONTENT,/);
  assert.match(setup, /lv_obj_set_flex_flow\(wifi_badge_, LV_FLEX_FLOW_ROW\)/);
  assert.match(setup, /lv_obj_set_style_pad_hor\(wifi_badge_, [1-9]\d*, 0\)/);
  assert.match(setup, /lv_obj_set_style_pad_ver\(wifi_badge_, [1-9]\d*, 0\)/);
  assert.match(setup, /lv_obj_set_size\(wifi_badge_label_, LV_SIZE_CONTENT, LV_SIZE_CONTENT\)/);
  assert.doesNotMatch(source, /lv_obj_set_(?:size|width|height)\(wifi_badge_,/);
});

test('idle disconnect and reconnect labels survive the default alert bubble without blocking other overlays', async () => {
  const { patchWifiBadgeDisplaySource, patchWifiBadgeApplicationSource } = await patch();
  const app = patchWifiBadgeApplicationSource(patchNetworkAlertApplicationSource(application).source).source;
  assert.match(app, /HandleNetworkDisconnectedEvent\(\)[\s\S]*?UpdateStatusBar\(true\);[\s\S]*?Alert\(Lang::Strings::ERROR,/);
  for (const withAlert of [true, false]) {
    const displayWithHud = patchStackChanDisplaySource(display).source;
    const { source } = patchWifiBadgeDisplaySource(withAlert ? patchNetworkAlertDisplaySource(displayWithHud).source : displayWithHud);
    const compactWhen = source.match(/const bool compact = ([\s\S]+?);/)[1];
    const policy = new Script(compactWhen.replace('bubble->getVisible()', 'bubble.visible'));
    for (const link of ['online', 'standby', 'unknown', 'offline', 'reconnecting', 'gwdown']) {
      for (const active of [false, true]) {
        for (const bubble of [null, { visible: false }, { visible: true }]) {
          const expected = active || (['online', 'standby', 'unknown'].includes(link) && Boolean(bubble?.visible));
          assert.equal(Boolean(policy.runInNewContext({
            wifi_badge_active_: active, wifi_badge_link_: link, bubble,
            WifiOnline: 'online', WifiStandby: 'standby', WifiUnknown: 'unknown', WifiOffline: 'offline', WifiReconnecting: 'reconnecting', WifiGatewayDown: 'gwdown',
          })), expected, `${link} active=${active} bubble=${Boolean(bubble?.visible)} alert=${withAlert}`);
        }
      }
    }
    assert.match(source, /else if \(app\.IsStackChanAudioChannelReady\(\) \|\| state != kDeviceStateIdle\) link = WifiOnline;/);
    assert.match(source, /else if \(app\.IsStackChanAudioChannelReconnecting\(\)\) link = app\.GetStackChanAudioChannelReconnectFailures\(\) >= 2 \? WifiGatewayDown : WifiReconnecting;\s*else link = WifiStandby;/);
    assert.match(source, /wifi_badge_link_ == WifiOffline[\s\S]*?"No WiFi"/);
    assert.match(source, /wifi_badge_link_ == WifiGatewayDown[\s\S]*?"No GW"/);
    assert.match(source, /wifi_badge_link_ == WifiReconnecting[\s\S]*?"Retry"/);
    assert.match(source, /wifi_badge_link_ == WifiStandby[\s\S]*?"Standby"/);
    assert.match(source, /if \(!visible\) \{\s*lv_obj_add_flag\(wifi_badge_, LV_OBJ_FLAG_HIDDEN\);\s*return;/);
    assert.match(source, /StackChanAvatarDisplay::SetChatMessage\([\s\S]*?RenderWifiBadge\(\);\s*\}\s*void StackChanAvatarDisplay::ClearChatMessages/);
  }
});

test('firmware uses the same RSSI thresholds as Stage and throttles only routine samples', async () => {
  const { patchWifiBadgeDisplaySource } = await patch();
  const { getStageWifiBadge } = await import('../src/stageWifiBadge.mjs');
  const source = patchWifiBadgeDisplaySource(display).source;
  const thresholds = [...source.matchAll(/rssi >= (-\d+) \? (\d)/g)].map(([, rssi, bars]) => [Number(rssi), Number(bars)]);
  assert.deepEqual(thresholds, [[-55, 4], [-65, 3], [-75, 2], [-85, 1]]);
  for (const [rssi, bars] of [...thresholds, [-86, 0]]) {
    assert.equal(getStageWifiBadge({ connected: true, wifiRssi: rssi, wifiUpdatedAt: new Date().toISOString() }).bars, bars);
  }
  assert.match(source, /update_all \|\| changed \|\| now - wifi_badge_sample_at_ >= 15000000/);
  assert.match(source, /if \(visible == wifi_badge_visible_ && compact == wifi_badge_compact_ &&/);
  assert.match(source, /esp_wifi_sta_get_rssi\(/);
});

test('firmware workflow defaults to the SSOT badge patch after HUD and reconnect', () => {
  const workflow = readFileSync(new URL('../../../.github/workflows/build-stackchan-firmware.yml', import.meta.url), 'utf8');
  assert.match(workflow, /enable_wifi_badge:[\s\S]*?default: true\s+type: boolean/);
  assert.match(workflow, /ENABLE_WIFI_BADGE: \$\{\{ github.event.inputs.enable_wifi_badge \}\}/);
  assert.match(workflow, /if \[ "\$\{ENABLE_WIFI_BADGE:-true\}" = "true" \]; then\s+node "\$GITHUB_WORKSPACE\/adapters\/stackchan-gateway\/scripts\/patch-firmware-wifi-badge.mjs" \/tmp\/stackchan\/firmware/);
  for (const prior of ['werewolf-hud', 'network-alert', 'ws-reconnect']) {
    assert.ok(workflow.indexOf(`scripts/patch-firmware-${prior}.mjs`) < workflow.indexOf('scripts/patch-firmware-wifi-badge.mjs'));
  }
});

test('Stage broadcasts a new signal timestamp, preserves it on legacy calls and clears it offline', () => {
  const hub = createStageHub();
  const conn = Object.assign(new EventEmitter(), { readyState: 'open', sent: [], sendJson(msg) { this.sent.push(msg); }, close() {} });
  hub.attachClient(conn);
  const at = '2026-12-30T00:00:00.000Z';
  hub.updateHardwareStatus({ connected: true, wifiRssi: -65, wifiSignal: 'medium', wifiUpdatedAt: at });
  assert.equal(conn.sent.at(-1).hardware.wifiRssi, -65);
  assert.equal(conn.sent.at(-1).hardware.connectionState, 'online');
  const later = '2026-12-30T00:01:00.000Z';
  hub.updateHardwareStatus({ connected: true, wifiUpdatedAt: later });
  assert.equal(conn.sent.at(-1).hardware.wifiUpdatedAt, later);
  assert.equal(hub.updateHardwareStatus({ connected: true }).changed, false);
  assert.equal(hub.getState().hardware.wifiSignal, 'medium');
  hub.updateHardwareStatus({ connected: false, reachable: true });
  assert.equal(conn.sent.at(-1).hardware.connectionState, 'reconnecting');
  hub.updateHardwareStatus({ connected: false, reachable: false });
  assert.equal(conn.sent.at(-1).hardware.connectionState, 'offline');
  assert.equal(conn.sent.at(-1).hardware.wifiRssi, null);
  hub.close();
});

test('existing health telemetry does not renew RSSI on battery-only reports and ignores superseded MCP replies', async () => {
  let now = Date.parse('2026-12-30T00:00:00.000Z');
  const health = createDeviceHealthStore({ nowImpl: () => now });
  const at = health.recordOtaCheck({ deviceId: 'robot', rssi: -70 }).wifiUpdatedAt;
  assert.equal(at, new Date(now).toISOString());
  now += 60_000;
  assert.equal(health.recordDeviceStatus({ deviceId: 'robot', battery: { level: 20 } }).wifiUpdatedAt, at);
  const device = { id: 'robot', conn: { readyState: 'open' }, mcpSupported: true };
  const devices = new Map([[device.id, device]]);
  const reply = Promise.withResolvers();
  const sampler = createDeviceHealthSampler({ deviceHealth: health, devices, getDeviceStatus: () => reply.promise });
  const pending = sampler.sampleDevice(device);
  devices.set(device.id, { ...device });
  reply.resolve({ ok: true, status: { network: { rssi: -42 } } });
  assert.equal(await pending, false);
  assert.equal(health.getSnapshot().wifiRssi, -70);
});

test('Stage renders translated connection states and hides stale, offline or unconfirmed signal', async () => {
  const { getStageWifiBadge, renderStageWifiBadge } = await import('../src/stageWifiBadge.mjs');
  const now = Date.parse('2026-12-30T00:05:00.000Z');
  const hardware = { connected: true, wifiRssi: -49, wifiUpdatedAt: new Date(now - 300_000).toISOString() };
  assert.deepEqual(getStageWifiBadge(hardware, now), { state: 'online', label: '在线', bars: 4, rssi: -49 });
  assert.equal(getStageWifiBadge(hardware, now + 1).rssi, null);
  assert.equal(getStageWifiBadge({ ...hardware, connected: false, reachable: true }, now).label, '重连中');
  assert.equal(getStageWifiBadge({ ...hardware, connected: false, reachable: false }, now).label, '离线');
  assert.equal(getStageWifiBadge({ ...hardware, connected: false, connectionState: 'reconnecting' }, now).rssi, null);
  const bars = { hidden: true, dataset: {} }, text = {};
  renderStageWifiBadge(bars, text, { ...hardware, wifiRssi: -85 }, now);
  assert.equal(text.textContent, '−85 dBm');
  assert.equal(bars.dataset.bars, '1');
  renderStageWifiBadge(bars, text, hardware, now + 1);
  assert.equal(text.textContent, '');
  assert.equal(bars.hidden, true);
  assert.match(renderStageHtml(), /id="wifi-bars"/);
  assert.match(renderStageJs(), /renderStageWifiBadge\(wifiBars, wifiRssi,/);
});

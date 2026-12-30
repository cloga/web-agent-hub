'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  isPrivateLanUrl,
  toWebSocketUrl,
  normalizeBoardId,
  selectEdgeRelayTarget,
  selectStackChanRelayTarget,
  resolveRelayRoutingForDevice,
  buildHubOtaResponse,
} = require('../src/lib/deviceOtaRouter');
const { isEdgeRelayDevice, isStackChanRelayDevice } = require('../src/lib/deviceRelayProjection');
const { handleDeviceOtaBootstrap, handlePostDeviceHeartbeat } = require('../src/functions/devices');
const { recordDeviceHeartbeat, enqueueDeviceCommand, dispatchDeviceCommand, listDevices, sanitizeCommandPayload } = require('../src/lib/deviceRegistry');
const { MemoryStore, resetStoreForTest } = require('../src/lib/store');

test('isPrivateLanUrl accepts RFC1918 and .local but rejects loopback and public URLs', () => {
  assert.equal(isPrivateLanUrl('http://192.168.1.50:18790'), true);
  assert.equal(isPrivateLanUrl('http://10.0.0.12:18790'), true);
  assert.equal(isPrivateLanUrl('http://172.16.4.9:18790'), true);
  assert.equal(isPrivateLanUrl('http://dell-7400.local:18790'), true);
  assert.equal(isPrivateLanUrl('http://127.0.0.1:18790'), false);
  assert.equal(isPrivateLanUrl('http://localhost:18790'), false);
  assert.equal(isPrivateLanUrl('https://stackchan-gateway.eastasia.azurecontainerapps.io'), false);
});

test('toWebSocketUrl converts http/https to ws/wss, appends /ws once, and rejects loopback/unspecified hosts', () => {
  assert.equal(toWebSocketUrl('http://192.168.1.50:18790'), 'ws://192.168.1.50:18790/ws');
  assert.equal(toWebSocketUrl('http://192.168.1.50:18790/ws'), 'ws://192.168.1.50:18790/ws');
  assert.equal(toWebSocketUrl('https://gw.example.com/base/'), 'wss://gw.example.com/base/ws');
  assert.equal(toWebSocketUrl('wss://gw.example.com/ws?secret=1'), 'wss://gw.example.com/ws');
  assert.equal(toWebSocketUrl('https://127.0.0.1:18790'), '');
  assert.equal(toWebSocketUrl('https://localhost:18790'), '');
  assert.equal(toWebSocketUrl('https://[::1]:18790'), '');
  assert.equal(toWebSocketUrl('ws://0.0.0.0:18790/ws'), '');
});

test('selectStackChanRelayTarget implements 3-tier routing: bound_host_lan -> sibling_lan -> cloud_fallback', () => {
  const devices = [
    {
      deviceId: 'stackchan-cloud',
      hostId: 'cloud-host',
      kind: 'stackchan',
      online: true,
      lanUrl: 'https://stackchan.eastasia.azurecontainerapps.io',
      lastSeenAt: '2026-12-27T10:00:00.000Z',
      computeBinding: { hostId: 'home-desktop', sessionId: 's_1' },
    },
    {
      deviceId: 'stackchan-dell',
      hostId: 'home-dell-7400',
      kind: 'stackchan',
      online: true,
      lanUrl: 'http://192.168.1.50:18790',
      lastSeenAt: '2026-12-27T10:01:00.000Z',
    },
    {
      deviceId: 'stackchan-desktop',
      hostId: 'home-desktop',
      kind: 'stackchan',
      online: true,
      lanUrl: 'http://192.168.1.60:18790',
      lastSeenAt: '2026-12-27T10:00:30.000Z',
    },
  ];

  // Tier 1: prefers bound host's own LAN relay even when another LAN relay was seen more recently
  const t1 = selectStackChanRelayTarget({ devices });
  assert.equal(t1.ok, true);
  assert.equal(t1.tier, 'bound_host_lan');
  assert.equal(t1.wsUrl, 'ws://192.168.1.60:18790/ws');
  assert.equal(t1.relayHostId, 'home-desktop');

  // Tier 2: when bound host is a remote corporate PC without LAN relay, uses online sibling LAN relay
  const t2 = selectStackChanRelayTarget({ devices, requestedHostId: 'corp-cpc-lochen' });
  assert.equal(t2.ok, true);
  assert.equal(t2.tier, 'sibling_lan');
  assert.equal(t2.wsUrl, 'ws://192.168.1.50:18790/ws');
  assert.equal(t2.relayHostId, 'home-dell-7400');

  // Tier 3: when all LAN relays are offline, falls back to cloudWsUrl or online public https relay
  const offlineLan = devices.map((d) => (d.hostId.startsWith('home-') ? { ...d, online: false } : d));
  const t3Explicit = selectStackChanRelayTarget({
    devices: offlineLan,
    cloudWsUrl: 'wss://fallback.example.com/ws',
  });
  assert.equal(t3Explicit.ok, true);
  assert.equal(t3Explicit.tier, 'cloud_fallback');
  assert.equal(t3Explicit.wsUrl, 'wss://fallback.example.com/ws');

  const t3PublicRelay = selectStackChanRelayTarget({ devices: offlineLan });
  assert.equal(t3PublicRelay.ok, true);
  assert.equal(t3PublicRelay.tier, 'cloud_fallback');
  assert.equal(t3PublicRelay.wsUrl, 'wss://stackchan.eastasia.azurecontainerapps.io/ws');

  // Loopback https relay or loopback cloudWsUrl must never be returned to hardware
  const loopbackOnly = selectStackChanRelayTarget({
    devices: [{ deviceId: 'dev-loop', hostId: 'local', kind: 'stackchan', online: true, lanUrl: 'https://127.0.0.1:18790' }],
    cloudWsUrl: 'ws://localhost:18790/ws',
  });
  assert.equal(loopbackOnly.ok, false);
});

test('handleDeviceOtaBootstrap enforces token, MAC allowlist, and returns xiaozhi-esp32 OTA payload', async () => {
  const store = new MemoryStore();
  const now = Date.parse('2026-12-27T12:00:00.000Z');
  await recordDeviceHeartbeat(store, {
    hostId: 'home-dell-7400',
    body: {
      deviceId: 'stackchan-dell',
      kind: 'stackchan',
      lanUrl: 'http://192.168.1.88:18790',
      computeBinding: { hostId: 'home-dell-7400', sessionId: 's_abc' },
    },
    now,
  });

  const env = {
    HUB_STACKCHAN_OTA_TOKEN: 'ota-secret-123',
    HUB_STACKCHAN_ALLOWED_MACS: 'AA:BB:CC:DD:EE:FF',
    HUB_STACKCHAN_LAN_DEVICE_TOKEN: 'lan-dev-tok',
    HUB_STACKCHAN_CLOUD_DEVICE_TOKEN: 'cloud-dev-tok',
    HUB_STACKCHAN_FIRMWARE_VERSION: '0.2.0',
  };

  // Missing token -> 401
  const unauth = await handleDeviceOtaBootstrap({ url: 'https://hub.test/api/devices/ota', headers: {} }, { store, env, now });
  assert.equal(unauth.status, 401);

  // Disallowed MAC -> 403
  const badMac = await handleDeviceOtaBootstrap({
    url: 'https://hub.test/api/devices/ota?token=ota-secret-123',
    headers: { 'device-id': '11:22:33:44:55:66' },
  }, { store, env, now });
  assert.equal(badMac.status, 403);

  // Authorized via ?token= even when Azure SWA proxy injects an internal Authorization Bearer header
  const swaInjectedAuthOk = await handleDeviceOtaBootstrap({
    url: 'https://hub.test/api/devices/ota?token=ota-secret-123',
    headers: { authorization: 'Bearer swa-internal-jwt', 'device-id': 'aa:bb:cc:dd:ee:ff' },
  }, { store, env, now });
  assert.equal(swaInjectedAuthOk.status, 200);
  assert.equal(swaInjectedAuthOk.jsonBody.websocket.url, 'ws://192.168.1.88:18790/ws');

  // Authorized via X-Hub-Ota-Token header
  const headerTokOk = await handleDeviceOtaBootstrap({
    url: 'https://hub.test/api/devices/ota',
    headers: { 'x-hub-ota-token': 'ota-secret-123', 'device-id': 'aa:bb:cc:dd:ee:ff' },
  }, { store, env, now });
  assert.equal(headerTokOk.status, 200);

  // Authorized -> 200 with LAN relay ws URL and LAN device token
  const ok = await handleDeviceOtaBootstrap({
    url: 'https://hub.test/api/devices/ota',
    headers: { authorization: 'Bearer ota-secret-123', 'device-id': 'aa:bb:cc:dd:ee:ff' },
  }, { store, env, now });
  assert.equal(ok.status, 200);
  assert.equal(ok.jsonBody.websocket.url, 'ws://192.168.1.88:18790/ws');
  assert.equal(ok.jsonBody.lan_ota_url, 'http://192.168.1.88:18790/xiaozhi/ota/');
  assert.equal(ok.jsonBody.websocket.token, 'lan-dev-tok');
  assert.equal(ok.jsonBody.routing.tier, 'bound_host_lan');
  assert.equal(ok.jsonBody.firmware.version, '0.2.0');
  assert.equal(ok.jsonBody.server_time.timestamp, now);

  // Bare 12-hex MAC in allowlist is accepted; malformed non-empty allowlist fails closed (403)
  const bareMacOk = await handleDeviceOtaBootstrap({
    url: 'https://hub.test/api/devices/ota?token=ota-secret-123',
    headers: { 'device-id': 'aa:bb:cc:dd:ee:ff' },
  }, { store, env: { ...env, HUB_STACKCHAN_ALLOWED_MACS: 'AABBCCDDEEFF' }, now });
  assert.equal(bareMacOk.status, 200);

  const malformedMacDeny = await handleDeviceOtaBootstrap({
    url: 'https://hub.test/api/devices/ota?token=ota-secret-123',
    headers: { 'device-id': 'aa:bb:cc:dd:ee:ff' },
  }, { store, env: { ...env, HUB_STACKCHAN_ALLOWED_MACS: 'not-a-valid-mac' }, now });
  assert.equal(malformedMacDeny.status, 403);

  // buildHubOtaResponse uses cloud token for cloud_fallback
  const cloudPayload = buildHubOtaResponse({
    target: { tier: 'cloud_fallback', relayMode: 'lan', wsUrl: 'wss://cloud.test/ws', relayDeviceId: '', relayHostId: '', targetHostId: '' },
    env,
    now,
  });
  assert.equal(cloudPayload.websocket.token, 'cloud-dev-tok');
  assert.equal(cloudPayload.routing.relayMode, 'lan');
});

test('set_relay_mode defaults to lan and lets user switch to cloud relay as alternative', async () => {
  const store = new MemoryStore();
  const now = Date.parse('2026-12-27T12:00:00.000Z');
  await recordDeviceHeartbeat(store, {
    hostId: 'home-dell-7400',
    body: {
      deviceId: 'stackchan-dell',
      kind: 'stackchan',
      lanUrl: 'http://192.168.1.88:18790',
      computeBinding: { hostId: 'home-dell-7400', sessionId: 's_abc' },
    },
    now,
  });

  // Invalid relay mode is rejected
  const invalid = sanitizeCommandPayload('set_relay_mode', { mode: 'invalid' });
  assert.equal(invalid.ok, false);

  // Defaults to lan
  const initialDevices = await listDevices(store, { now });
  assert.equal(initialDevices[0].relayMode, 'lan');

  const env = {
    HUB_STACKCHAN_OTA_TOKEN: 'ota-secret-123',
    HUB_STACKCHAN_CLOUD_WS_URL: 'wss://cloud.example.test/ws',
    HUB_STACKCHAN_LAN_DEVICE_TOKEN: 'lan-tok',
    HUB_STACKCHAN_CLOUD_DEVICE_TOKEN: 'cloud-tok',
  };

  // Switch to cloud via set_relay_mode
  const enq = await enqueueDeviceCommand(store, {
    deviceId: 'stackchan-dell',
    action: 'set_relay_mode',
    payload: { mode: 'cloud' },
    requestedBy: 'owner',
    now,
  });
  assert.equal(enq.ok, true);

  const cloudBoot = await handleDeviceOtaBootstrap({
    url: 'https://hub.test/api/devices/ota?token=ota-secret-123',
    headers: {},
  }, { store, env, now });
  assert.equal(cloudBoot.status, 200);
  assert.equal(cloudBoot.jsonBody.routing.relayMode, 'cloud');
  assert.equal(cloudBoot.jsonBody.routing.tier, 'cloud_selected');
  assert.equal(cloudBoot.jsonBody.websocket.url, 'wss://cloud.example.test/ws');
  assert.equal(cloudBoot.jsonBody.lan_ota_url, '');
  assert.equal(cloudBoot.jsonBody.websocket.token, 'cloud-tok');

  // Switch back to lan
  await enqueueDeviceCommand(store, {
    deviceId: 'stackchan-dell',
    action: 'set_relay_mode',
    payload: { mode: 'lan' },
    requestedBy: 'owner',
    now,
  });
  const lanBoot = await handleDeviceOtaBootstrap({
    url: 'https://hub.test/api/devices/ota?token=ota-secret-123',
    headers: {},
  }, { store, env, now });
  assert.equal(lanBoot.status, 200);
  assert.equal(lanBoot.jsonBody.routing.relayMode, 'lan');
  assert.equal(lanBoot.jsonBody.routing.tier, 'bound_host_lan');
  assert.equal(lanBoot.jsonBody.websocket.url, 'ws://192.168.1.88:18790/ws');
  assert.equal(lanBoot.jsonBody.websocket.token, 'lan-tok');

  // Unbound device (no computeBinding.hostId) still honors persisted relayMode: 'cloud'
  const unboundStore = new MemoryStore();
  await recordDeviceHeartbeat(unboundStore, {
    hostId: 'home-dell-7400',
    body: { deviceId: 'stackchan-unbound', kind: 'stackchan', lanUrl: 'http://192.168.1.88:18790' },
    now,
  });
  await enqueueDeviceCommand(unboundStore, {
    deviceId: 'stackchan-unbound',
    action: 'set_relay_mode',
    payload: { mode: 'cloud' },
    requestedBy: 'owner',
    now,
  });
  const unboundCloud = await handleDeviceOtaBootstrap({
    url: 'https://hub.test/api/devices/ota?token=ota-secret-123',
    headers: {},
  }, { store: unboundStore, env, now });
  assert.equal(unboundCloud.status, 200);
  assert.equal(unboundCloud.jsonBody.routing.relayMode, 'cloud');
  assert.equal(unboundCloud.jsonBody.routing.tier, 'cloud_selected');

  // When relayMode is 'cloud' but no cloud URL/relay is configured, gracefully falls back to LAN
  const cloudNoUrl = await handleDeviceOtaBootstrap({
    url: 'https://hub.test/api/devices/ota?token=ota-secret-123',
    headers: {},
  }, { store: unboundStore, env: { ...env, HUB_STACKCHAN_CLOUD_WS_URL: '' }, now });
  assert.equal(cloudNoUrl.status, 200);
  assert.equal(cloudNoUrl.jsonBody.routing.relayMode, 'cloud');
  assert.equal(cloudNoUrl.jsonBody.routing.tier, 'sibling_lan');
  assert.equal(cloudNoUrl.jsonBody.websocket.url, 'ws://192.168.1.88:18790/ws');
});

test('selectStackChanRelayTarget honors preferredRelayHostId (preferred_lan) and clears it on cloud switch', async () => {
  const store = new MemoryStore();
  const now = Date.parse('2026-12-28T07:00:00.000Z');
  await recordDeviceHeartbeat(store, {
    hostId: 'cloud-host',
    body: { deviceId: 'stackchan', displayName: 'StackChan', kind: 'stackchan', role: 'device' },
    now: now - 120_000,
  });
  await recordDeviceHeartbeat(store, {
    hostId: 'dell-7400',
    body: { deviceId: 'stackchan-dell-7400', displayName: 'StackChan (dell-7400 LAN)', kind: 'stackchan', role: 'relay', lanUrl: 'http://192.168.1.50:18790' },
    now: now - 5000,
  });
  await recordDeviceHeartbeat(store, {
    hostId: 'home-pc',
    body: { deviceId: 'stackchan-home-pc', displayName: 'StackChan (home-pc LAN)', kind: 'stackchan', role: 'relay', lanUrl: 'http://192.168.1.60:18790' },
    now,
  });

  // Pin preferred LAN relay to dell-7400 even though home-pc was seen more recently
  const pin = await enqueueDeviceCommand(store, {
    deviceId: 'stackchan',
    action: 'set_relay_mode',
    payload: { mode: 'lan', relayHostId: 'dell-7400' },
    requestedBy: 'owner',
    now,
  });
  assert.equal(pin.ok, true);
  const raw = await listDevices(store, { now });
  const target = selectStackChanRelayTarget({ devices: raw, cloudWsUrl: 'wss://cloud.example.test/ws' });
  assert.equal(target.ok, true);
  assert.equal(target.tier, 'preferred_lan');
  assert.equal(target.relayHostId, 'dell-7400');
  assert.equal(target.wsUrl, 'ws://192.168.1.50:18790/ws');

  // Switching to cloud clears preferredRelayHostId and selects cloud
  await enqueueDeviceCommand(store, {
    deviceId: 'stackchan',
    action: 'set_relay_mode',
    payload: { mode: 'cloud', relayHostId: '' },
    requestedBy: 'owner',
    now,
  });
  const afterCloud = await listDevices(store, { now });
  const canonical = afterCloud.find((d) => d.deviceId === 'stackchan');
  assert.equal(canonical.relayMode, 'cloud');
  assert.equal(canonical.preferredRelayHostId, '');
  const cloudTarget = selectStackChanRelayTarget({ devices: afterCloud, cloudWsUrl: 'wss://cloud.example.test/ws' });
  assert.equal(cloudTarget.tier, 'cloud_selected');
});

test('buildHubOtaResponse auto-advertises cached LAN relay firmware app.bin when HUB_STACKCHAN_FIRMWARE_URL is unset', async () => {
  const store = new MemoryStore();
  const now = Date.parse('2026-12-28T09:00:00.000Z');
  const validSha = 'a'.repeat(64);
  await recordDeviceHeartbeat(store, {
    hostId: 'dell-7400',
    body: {
      deviceId: 'stackchan-dell-7400',
      kind: 'stackchan',
      role: 'relay',
      lanUrl: 'http://192.168.1.50:18790',
      cachedFirmware: { version: '1.6.2.42', sha256: validSha, size: 123456 },
    },
    now,
  });
  const boot = await handleDeviceOtaBootstrap({
    url: 'https://hub.test/api/devices/ota?token=ota-secret',
    headers: {},
  }, {
    store,
    env: { HUB_STACKCHAN_OTA_TOKEN: 'ota-secret', HUB_STACKCHAN_LAN_DEVICE_TOKEN: 'lan-tok' },
    now,
  });
  assert.equal(boot.status, 200);
  assert.equal(boot.jsonBody.firmware.version, '1.6.2.42');
  assert.equal(boot.jsonBody.firmware.url, 'http://192.168.1.50:18790/xiaozhi/ota/app.bin');
  assert.equal(boot.jsonBody.firmware.force, undefined);
});

test('resolveRelayRoutingForDevice and handlePostDeviceHeartbeat compute authoritative otaStandby across LAN/cloud switches and fallback', async (t) => {
  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => resetStoreForTest());

  const now = Date.now();
  const cloudWsUrl = 'wss://cloud-gw.example.test/ws';

  // Register cloud canonical device + two online LAN relays
  await recordDeviceHeartbeat(store, {
    hostId: 'cloud-host',
    body: { deviceId: 'stackchan', displayName: 'StackChan', kind: 'stackchan', role: 'device' },
    now,
  });
  await recordDeviceHeartbeat(store, {
    hostId: 'dell-7400',
    body: { deviceId: 'stackchan-dell-7400', kind: 'stackchan', role: 'relay', lanUrl: 'http://192.168.31.150:18790' },
    now,
  });
  await recordDeviceHeartbeat(store, {
    hostId: 'home-pc',
    body: { deviceId: 'stackchan-home-pc', kind: 'stackchan', role: 'relay', lanUrl: 'http://192.168.31.200:18790' },
    now,
  });

  // 1. Pin preferred LAN relay to home-pc -> dell-7400 becomes otaStandby=true, home-pc stays selected=true, cloud never enters otaStandby
  await dispatchDeviceCommand(store, {
    deviceId: 'stackchan',
    action: 'set_relay_mode',
    payload: { mode: 'lan', relayHostId: 'home-pc' },
    requestedBy: 'owner',
    now,
  });
  const devicesPref = await listDevices(store, { now });
  const dellPref = resolveRelayRoutingForDevice({ devices: devicesPref, device: devicesPref.find((d) => d.deviceId === 'stackchan-dell-7400'), cloudWsUrl });
  const homePref = resolveRelayRoutingForDevice({ devices: devicesPref, device: devicesPref.find((d) => d.deviceId === 'stackchan-home-pc'), cloudWsUrl });
  const cloudPref = resolveRelayRoutingForDevice({ devices: devicesPref, device: devicesPref.find((d) => d.deviceId === 'stackchan'), cloudWsUrl });

  assert.deepEqual(dellPref, {
    selected: false,
    otaStandby: true,
    relayMode: 'lan',
    tier: 'preferred_lan',
    selectedRelayDeviceId: 'stackchan-home-pc',
    selectedRelayHostId: 'home-pc',
  });
  assert.deepEqual(homePref, {
    selected: true,
    otaStandby: false,
    relayMode: 'lan',
    tier: 'preferred_lan',
    selectedRelayDeviceId: 'stackchan-home-pc',
    selectedRelayHostId: 'home-pc',
  });
  assert.equal(cloudPref.selected, false);
  assert.equal(cloudPref.otaStandby, false);

  // 2. When preferred home-pc goes offline, dell-7400 automatically becomes active fallback (selected=true, otaStandby=false)
  const later = now + 90_000;
  await recordDeviceHeartbeat(store, {
    hostId: 'dell-7400',
    body: { deviceId: 'stackchan-dell-7400', kind: 'stackchan', role: 'relay', lanUrl: 'http://192.168.31.150:18790' },
    now: later,
  });
  const devicesFallback = await listDevices(store, { now: later });
  const dellFallback = resolveRelayRoutingForDevice({ devices: devicesFallback, device: devicesFallback.find((d) => d.deviceId === 'stackchan-dell-7400'), cloudWsUrl });
  assert.equal(dellFallback.selected, true);
  assert.equal(dellFallback.otaStandby, false);
  assert.equal(dellFallback.tier, 'sibling_lan');

  // 3. Switching to cloud marks all LAN relays otaStandby=true and cloud selected=true
  await dispatchDeviceCommand(store, {
    deviceId: 'stackchan',
    action: 'set_relay_mode',
    payload: { mode: 'cloud', relayHostId: '' },
    requestedBy: 'owner',
    now,
  });
  const devicesCloud = await listDevices(store, { now });
  const dellCloud = resolveRelayRoutingForDevice({ devices: devicesCloud, device: devicesCloud.find((d) => d.deviceId === 'stackchan-dell-7400'), cloudWsUrl });
  const cloudSelected = resolveRelayRoutingForDevice({ devices: devicesCloud, device: devicesCloud.find((d) => d.deviceId === 'stackchan'), cloudWsUrl });
  assert.equal(dellCloud.selected, false);
  assert.equal(dellCloud.otaStandby, true);
  assert.equal(dellCloud.tier, 'cloud_selected');
  assert.equal(cloudSelected.selected, true);
  assert.equal(cloudSelected.otaStandby, false);

  // 4. End-to-end handlePostDeviceHeartbeat emits relayRouting alongside drained set_relay_mode command
  const prevTokens = process.env.HUB_HOST_TOKENS_JSON;
  const prevCloudUrl = process.env.HUB_STACKCHAN_CLOUD_WS_URL;
  process.env.HUB_HOST_TOKENS_JSON = JSON.stringify({ 'dell-7400': 'tok-dell', 'home-pc': 'tok-home' });
  process.env.HUB_STACKCHAN_CLOUD_WS_URL = cloudWsUrl;
  t.after(() => {
    if (prevTokens === undefined) delete process.env.HUB_HOST_TOKENS_JSON; else process.env.HUB_HOST_TOKENS_JSON = prevTokens;
    if (prevCloudUrl === undefined) delete process.env.HUB_STACKCHAN_CLOUD_WS_URL; else process.env.HUB_STACKCHAN_CLOUD_WS_URL = prevCloudUrl;
  });
  const hbRes = await handlePostDeviceHeartbeat({
    headers: { 'x-hub-host-id': 'dell-7400', 'x-hub-host-token': 'tok-dell' },
    json: async () => ({ deviceId: 'stackchan-dell-7400', kind: 'stackchan', role: 'relay', lanUrl: 'http://192.168.31.150:18790' }),
  });
  assert.equal(hbRes.status, 200);
  assert.equal(hbRes.jsonBody.relayRouting.selected, false);
  assert.equal(hbRes.jsonBody.relayRouting.otaStandby, true);
  assert.equal(hbRes.jsonBody.relayRouting.tier, 'cloud_selected');
  assert.ok(hbRes.jsonBody.commands.some((c) => c.action === 'set_relay_mode' && c.payload.mode === 'cloud'));

  // 5. Private-LAN gateways with role='device' or custom non-'stackchan-*' deviceId align with selectStackChanRelayTarget
  const roleDeviceLan = {
    deviceId: 'stackchan',
    hostId: 'lan-canonical',
    kind: 'stackchan',
    role: 'device',
    lanUrl: 'http://192.168.31.150:18790',
    online: true,
    relayMode: 'lan',
    preferredRelayHostId: '',
    lastSeenAt: new Date(now).toISOString(),
  };
  const customLan = {
    deviceId: 'livingroom-bot',
    hostId: 'livingroom',
    kind: 'stackchan',
    lanUrl: 'http://192.168.31.160:18790',
    online: true,
    relayMode: 'lan',
    preferredRelayHostId: '',
    lastSeenAt: new Date(now - 5000).toISOString(),
  };
  const publicHttpsCloud = {
    deviceId: 'cloud-gw',
    hostId: 'aca-eastasia',
    kind: 'stackchan',
    role: 'device',
    lanUrl: 'https://cloud-gw.example.test',
    online: true,
    relayMode: 'lan',
    preferredRelayHostId: '',
    lastSeenAt: new Date(now).toISOString(),
  };
  const mixedLan = [roleDeviceLan, customLan, publicHttpsCloud];
  const rRoleDevLan = resolveRelayRoutingForDevice({ devices: mixedLan, device: roleDeviceLan, cloudWsUrl });
  const rCustomLan = resolveRelayRoutingForDevice({ devices: mixedLan, device: customLan, cloudWsUrl });
  const rPubLan = resolveRelayRoutingForDevice({ devices: mixedLan, device: publicHttpsCloud, cloudWsUrl });
  // In LAN mode, one private-LAN gateway is selected (otaStandby=false), the other private-LAN gateway yields (otaStandby=true), and public HTTPS cloud is never otaStandby
  assert.equal(rRoleDevLan.selected || rCustomLan.selected, true);
  assert.equal(rRoleDevLan.selected && rCustomLan.selected, false);
  assert.equal(rRoleDevLan.otaStandby, !rRoleDevLan.selected);
  assert.equal(rCustomLan.otaStandby, !rCustomLan.selected);
  assert.equal(rPubLan.selected, false);
  assert.equal(rPubLan.otaStandby, false);

  // In cloud mode, BOTH private-LAN gateways (even role='device' / custom id) enter otaStandby=true while public HTTPS cloud stays selected=true, otaStandby=false
  const mixedCloud = mixedLan.map((d) => ({ ...d, relayMode: 'cloud' }));
  assert.equal(resolveRelayRoutingForDevice({ devices: mixedCloud, device: mixedCloud[0], cloudWsUrl }).otaStandby, true);
  assert.equal(resolveRelayRoutingForDevice({ devices: mixedCloud, device: mixedCloud[0], cloudWsUrl }).selected, false);
  assert.equal(resolveRelayRoutingForDevice({ devices: mixedCloud, device: mixedCloud[1], cloudWsUrl }).otaStandby, true);
  assert.equal(resolveRelayRoutingForDevice({ devices: mixedCloud, device: mixedCloud[1], cloudWsUrl }).selected, false);
  assert.equal(resolveRelayRoutingForDevice({ devices: mixedCloud, device: mixedCloud[2], cloudWsUrl }).selected, true);
  assert.equal(resolveRelayRoutingForDevice({ devices: mixedCloud, device: mixedCloud[2], cloudWsUrl }).otaStandby, false);
});

test('Host x Transport Path (auto/lan/cloud): per-relay publicUrl, server-only egressIp privacy, and dual-factor same-network auto-routing (#1237)', async (t) => {
  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => resetStoreForTest());
  const now = Date.parse('2026-12-29T15:30:00.000Z');
  const env = {
    HUB_STACKCHAN_OTA_TOKEN: 'ota-secret-1237',
    HUB_STACKCHAN_LAN_DEVICE_TOKEN: 'lan-tok-1237',
    HUB_STACKCHAN_CLOUD_DEVICE_TOKEN: 'pub-tok-1237',
    HUB_STACKCHAN_CLOUD_WS_URL: 'wss://legacy-fallback.example.test/ws',
  };

  // Register two LAN relays: dell-7400 (LAN + public Tunnel URL, home egress IP) and home-pc (LAN only, same home egress IP)
  await recordDeviceHeartbeat(store, {
    hostId: 'home-dell-7400-copilot',
    egressIp: '203.0.113.10',
    body: {
      deviceId: 'stackchan-dell-7400',
      displayName: 'StackChan (dell-7400 LAN)',
      kind: 'stackchan',
      role: 'relay',
      lanUrl: 'http://192.168.31.150:18790',
      publicUrl: 'https://sc.cloga.cc',
      cachedFirmware: { version: '1.6.2.14', sha256: 'b'.repeat(64), size: 12345 },
    },
    now,
  });
  await recordDeviceHeartbeat(store, {
    hostId: 'home-copilot',
    egressIp: '203.0.113.10',
    body: {
      deviceId: 'stackchan-home-pc',
      displayName: 'StackChan (home-pc LAN)',
      kind: 'stackchan',
      role: 'relay',
      lanUrl: 'http://192.168.31.80:18790',
    },
    now: now - 1000,
  });

  // Privacy invariant: JSON serialization of listDevices MUST NEVER expose server-side egressIp
  const rawList = await listDevices(store, { now });
  const serialized = JSON.stringify(rawList);
  assert.equal(serialized.includes('203.0.113.10'), false, 'egressIp must never serialize to API responses');
  const dell = rawList.find((d) => d.deviceId === 'stackchan-dell-7400');
  assert.equal(dell.publicUrl, 'https://sc.cloga.cc');

  // Set orthogonal preference: host = home-dell-7400-copilot, transport = auto
  const setAuto = await enqueueDeviceCommand(store, {
    deviceId: 'stackchan-dell-7400',
    action: 'set_relay_mode',
    payload: { mode: 'auto', relayHostId: 'home-dell-7400-copilot' },
    requestedBy: 'owner',
    now,
  });
  assert.equal(setAuto.ok, true);

  // 1. At home (same egress IP 203.0.113.10 AND same /24 subnet 192.168.31.81) -> auto_lan -> ws://192.168.31.150:18790/ws + lan_ota_url
  const atHome = await handleDeviceOtaBootstrap({
    url: 'https://ai.cloga.cc/api/devices/ota?token=ota-secret-1237',
    headers: { 'x-azure-clientip': '203.0.113.10' },
    json: async () => ({ network: { ip: '192.168.31.81' } }),
  }, { store, env, now });
  assert.equal(atHome.status, 200);
  assert.equal(atHome.jsonBody.websocket.url, 'ws://192.168.31.150:18790/ws');
  assert.equal(atHome.jsonBody.websocket.token, 'lan-tok-1237');
  assert.equal(atHome.jsonBody.lan_ota_url, 'http://192.168.31.150:18790/xiaozhi/ota/');
  assert.equal(atHome.jsonBody.routing.tier, 'auto_lan');
  assert.equal(atHome.jsonBody.routing.transport, 'lan');
  assert.equal(atHome.jsonBody.routing.sameNetwork, true);

  // 2. Away on mobile hotspot (different egress IP 198.51.100.77 & hotspot subnet 172.20.10.2) -> auto_public -> wss://sc.cloga.cc/ws
  const awayHotspot = await handleDeviceOtaBootstrap({
    url: 'https://ai.cloga.cc/api/devices/ota?token=ota-secret-1237',
    headers: { 'x-azure-clientip': '198.51.100.77' },
    json: async () => ({ network: { ip: '172.20.10.2' } }),
  }, { store, env, now });
  assert.equal(awayHotspot.status, 200);
  assert.equal(awayHotspot.jsonBody.websocket.url, 'wss://sc.cloga.cc/ws');
  assert.equal(awayHotspot.jsonBody.websocket.token, 'pub-tok-1237');
  assert.equal(awayHotspot.jsonBody.lan_ota_url, '');
  assert.equal(awayHotspot.jsonBody.routing.tier, 'auto_public');
  assert.equal(awayHotspot.jsonBody.routing.transport, 'public');
  assert.equal(awayHotspot.jsonBody.routing.sameNetwork, false);
  assert.equal(awayHotspot.jsonBody.routing.relayDeviceId, 'stackchan-dell-7400');

  // 3. Same ISP CGNAT egress IP (203.0.113.10) BUT different /24 subnet via real firmware board.ip (10.0.5.12) -> dual-factor rejects LAN -> auto_public
  const cgnatDifferentLan = await handleDeviceOtaBootstrap({
    url: 'https://ai.cloga.cc/api/devices/ota?token=ota-secret-1237',
    headers: { 'x-azure-clientip': '203.0.113.10' },
    json: async () => ({ board: { type: 'm5stack-stackchan', ip: '10.0.5.12' } }),
  }, { store, env, now });
  assert.equal(cgnatDifferentLan.status, 200);
  assert.equal(cgnatDifferentLan.jsonBody.websocket.url, 'wss://sc.cloga.cc/ws');
  assert.equal(cgnatDifferentLan.jsonBody.routing.tier, 'auto_public');
  assert.equal(cgnatDifferentLan.jsonBody.routing.sameNetwork, false);

  // 4. In auto mode, selected host (dell-7400) keeps LAN OTA active (otaStandby=false), while non-selected host (home-pc) enters standby (otaStandby=true)
  const refreshed = await listDevices(store, { now });
  const rDellAuto = resolveRelayRoutingForDevice({ devices: refreshed, device: refreshed.find((d) => d.deviceId === 'stackchan-dell-7400'), cloudWsUrl: env.HUB_STACKCHAN_CLOUD_WS_URL });
  const rHomeAuto = resolveRelayRoutingForDevice({ devices: refreshed, device: refreshed.find((d) => d.deviceId === 'stackchan-home-pc'), cloudWsUrl: env.HUB_STACKCHAN_CLOUD_WS_URL });
  assert.equal(rDellAuto.selected, true);
  assert.equal(rDellAuto.otaStandby, false);
  assert.equal(rHomeAuto.selected, false);
  assert.equal(rHomeAuto.otaStandby, true);

  // 5. Pin LAN-only host (home-pc) in auto mode: at home -> home-pc LAN; away -> falls back to sibling public host; resolveRelayRoutingForDevice keeps home-pc active (otaStandby=false) and dell-7400 standby (otaStandby=true)
  await enqueueDeviceCommand(store, {
    deviceId: 'stackchan-dell-7400',
    action: 'set_relay_mode',
    payload: { mode: 'auto', relayHostId: 'home-copilot' },
    requestedBy: 'owner',
    now,
  });
  const pinnedHomeList = await listDevices(store, { now });
  const rHomePinned = resolveRelayRoutingForDevice({ devices: pinnedHomeList, device: pinnedHomeList.find((d) => d.deviceId === 'stackchan-home-pc'), cloudWsUrl: env.HUB_STACKCHAN_CLOUD_WS_URL });
  const rDellWhenHomePinned = resolveRelayRoutingForDevice({ devices: pinnedHomeList, device: pinnedHomeList.find((d) => d.deviceId === 'stackchan-dell-7400'), cloudWsUrl: env.HUB_STACKCHAN_CLOUD_WS_URL });
  assert.equal(rHomePinned.selected, true);
  assert.equal(rHomePinned.otaStandby, false);
  assert.equal(rDellWhenHomePinned.selected, false);
  assert.equal(rDellWhenHomePinned.otaStandby, true);
  // Single LAN-only relay with global HUB_STACKCHAN_CLOUD_WS_URL in auto mode also stays active (otaStandby=false)
  const lanOnlyDevices = [pinnedHomeList.find((d) => d.deviceId === 'stackchan-home-pc')];
  const rSingleLanAuto = resolveRelayRoutingForDevice({ devices: lanOnlyDevices, device: lanOnlyDevices[0], cloudWsUrl: env.HUB_STACKCHAN_CLOUD_WS_URL });
  assert.equal(rSingleLanAuto.selected, true);
  assert.equal(rSingleLanAuto.otaStandby, false);

  const homePcAtHome = await handleDeviceOtaBootstrap({
    url: 'https://ai.cloga.cc/api/devices/ota?token=ota-secret-1237',
    headers: { 'x-azure-clientip': '203.0.113.10' },
    json: async () => ({ board: { ip: '192.168.31.81' } }),
  }, { store, env, now });
  assert.equal(homePcAtHome.jsonBody.websocket.url, 'ws://192.168.31.80:18790/ws');
  assert.equal(homePcAtHome.jsonBody.routing.tier, 'auto_lan');
  const homePcAway = await handleDeviceOtaBootstrap({
    url: 'https://ai.cloga.cc/api/devices/ota?token=ota-secret-1237',
    headers: { 'x-azure-clientip': '198.51.100.77' },
    json: async () => ({ board: { ip: '172.20.10.2' } }),
  }, { store, env, now });
  assert.equal(homePcAway.jsonBody.websocket.url, 'wss://sc.cloga.cc/ws');
  assert.equal(homePcAway.jsonBody.routing.tier, 'auto_public');
  assert.equal(homePcAway.jsonBody.routing.relayDeviceId, 'stackchan-dell-7400');

  // 5b. Auto online priority (preferredRelayHostId='') with pure-cloud canonical 'stackchan' AND online LAN relay prefers same-network LAN relay over lexicographically earlier 'stackchan'
  const canonicalPlusLan = [
    { deviceId: 'stackchan', hostId: 'cloud-host', kind: 'stackchan', role: 'device', online: true, publicUrl: 'https://aca.example.com', relayMode: 'auto', preferredRelayHostId: '', lastSeenAt: new Date(now).toISOString() },
    { deviceId: 'stackchan-dell-7400', hostId: 'home-dell-7400-copilot', kind: 'stackchan', role: 'relay', online: true, lanUrl: 'http://192.168.31.150:18790', publicUrl: 'https://sc.cloga.cc', _egressIp: '203.0.113.10', relayMode: 'auto', preferredRelayHostId: '', lastSeenAt: new Date(now).toISOString() },
  ];
  const autoAtHomeWithCloudPrimary = selectStackChanRelayTarget({
    devices: canonicalPlusLan,
    clientEgressIp: '203.0.113.10',
    deviceLanIp: '192.168.31.81',
  });
  assert.equal(autoAtHomeWithCloudPrimary.ok, true);
  assert.equal(autoAtHomeWithCloudPrimary.tier, 'auto_lan');
  assert.equal(autoAtHomeWithCloudPrimary.wsUrl, 'ws://192.168.31.150:18790/ws');
  assert.equal(autoAtHomeWithCloudPrimary.sameNetwork, true);

  // 5c. toRelaySummary strips non-private/loopback lanUrl so pure-public relays never misreport LAN+public
  const { toRelaySummary } = require('../src/lib/deviceRelayProjection');
  const legacyPubSummary = toRelaySummary({ deviceId: 'stackchan-pub1', hostId: 'pub1', lanUrl: 'https://pub1.example.com', online: true });
  assert.equal(legacyPubSummary.lanUrl, '');
  assert.equal(legacyPubSummary.publicUrl, 'https://pub1.example.com');
  const loopbackPubSummary = toRelaySummary({ deviceId: 'stackchan-pub2', hostId: 'pub2', lanUrl: 'http://127.0.0.1:18790', publicUrl: 'https://pub2.example.com', online: true });
  assert.equal(loopbackPubSummary.lanUrl, '');
  assert.equal(loopbackPubSummary.publicUrl, 'https://pub2.example.com');

  // 5d. When a LAN-only relay is selected in auto mode alongside a pure-cloud primary, the cloud primary receives selected=false (so cloud->auto handoff triggers reboot) while keeping otaStandby=false
  const cloudPrimaryPlusLanOnly = [
    { deviceId: 'stackchan', hostId: 'cloud-host', kind: 'stackchan', role: 'device', online: true, publicUrl: 'https://aca.example.com', relayMode: 'auto', preferredRelayHostId: 'home-copilot', lastSeenAt: new Date(now).toISOString() },
    { deviceId: 'stackchan-home-pc', hostId: 'home-copilot', kind: 'stackchan', role: 'relay', online: true, lanUrl: 'http://192.168.31.80:18790', relayMode: 'auto', preferredRelayHostId: 'home-copilot', lastSeenAt: new Date(now).toISOString() },
  ];
  const rCloudInAuto = resolveRelayRoutingForDevice({ devices: cloudPrimaryPlusLanOnly, device: cloudPrimaryPlusLanOnly[0], cloudWsUrl: env.HUB_STACKCHAN_CLOUD_WS_URL });
  const rLanInAuto = resolveRelayRoutingForDevice({ devices: cloudPrimaryPlusLanOnly, device: cloudPrimaryPlusLanOnly[1], cloudWsUrl: env.HUB_STACKCHAN_CLOUD_WS_URL });
  assert.equal(rCloudInAuto.selected, false);
  assert.equal(rCloudInAuto.otaStandby, false);
  assert.equal(rCloudInAuto.selectedRelayDeviceId, 'stackchan-home-pc');
  assert.equal(rLanInAuto.selected, true);
  assert.equal(rLanInAuto.otaStandby, false);

  // 5e. In cloud mode with a pinned publicUrl relay alongside an online canonical cloud primary (no live hw), standby commands route to the pinned publicUrl relay
  const { selectRelayCommandTargets } = require('../src/lib/deviceRelayProjection');
  const cloudTargets = selectRelayCommandTargets({
    existing: { deviceId: 'stackchan', hostId: 'cloud-host', kind: 'stackchan', role: 'device', online: true, connectedHardware: [], desiredConfig: { relayMode: 'cloud', preferredRelayHostId: 'home-dell-7400-copilot' } },
    siblingRelays: [{ deviceId: 'stackchan-dell-7400', hostId: 'home-dell-7400-copilot', kind: 'stackchan', role: 'relay', online: true, lanUrl: 'http://192.168.31.150:18790', publicUrl: 'https://sc.cloga.cc', connectedHardware: [] }],
    action: 'get_diagnostics',
    payload: {},
    isOnline: (r) => Boolean(r.online),
    sanitizeDeviceId: (v) => String(v || '').trim(),
    sanitizeSafeId: (v) => String(v || '').trim(),
  });
  assert.deepEqual(cloudTargets, ['stackchan-dell-7400']);

  // 6. Orthogonal cloud mode preserves pinned preferredRelayHostId and prefers that host's publicUrl over global cloudWsUrl
  await enqueueDeviceCommand(store, {
    deviceId: 'stackchan-dell-7400',
    action: 'set_relay_mode',
    payload: { mode: 'cloud', relayHostId: 'home-dell-7400-copilot' },
    requestedBy: 'owner',
    now,
  });
  const forcedPublic = await handleDeviceOtaBootstrap({
    url: 'https://ai.cloga.cc/api/devices/ota?token=ota-secret-1237',
    headers: { 'x-azure-clientip': '203.0.113.10' },
    json: async () => ({ network: { ip: '192.168.31.81' } }),
  }, { store, env, now });
  assert.equal(forcedPublic.jsonBody.websocket.url, 'wss://sc.cloga.cc/ws');
  assert.equal(forcedPublic.jsonBody.routing.tier, 'preferred_public');
  assert.equal(forcedPublic.jsonBody.routing.relayDeviceId, 'stackchan-dell-7400');
  const afterCloudPin = await listDevices(store, { now });
  assert.equal(afterCloudPin.find((d) => d.deviceId === 'stackchan-dell-7400').preferredRelayHostId, 'home-dell-7400-copilot');
});

test('Slice 3B golden compatibility: legacy StackChan OTA call (no device_class) produces exact expected response', async () => {
  const store = new MemoryStore();
  const now = Date.parse('2026-12-30T08:00:00.000Z');
  await recordDeviceHeartbeat(store, {
    hostId: 'home-dell-7400',
    egressIp: '203.0.113.10',
    body: {
      deviceId: 'stackchan-dell-7400',
      displayName: 'StackChan (dell-7400 LAN)',
      kind: 'stackchan',
      role: 'relay',
      lanUrl: 'http://192.168.31.150:18790',
      computeBinding: { hostId: 'home-dell-7400', sessionId: 's_golden' },
    },
    now,
  });

  const env = {
    HUB_STACKCHAN_OTA_TOKEN: 'golden-ota-tok',
    HUB_STACKCHAN_LAN_DEVICE_TOKEN: 'golden-lan-tok',
    HUB_STACKCHAN_FIRMWARE_VERSION: '1.2.3',
    HUB_STACKCHAN_FIRMWARE_URL: 'https://fw.example.com/stackchan-1.2.3.bin',
  };

  const res = await handleDeviceOtaBootstrap({
    url: 'https://ai.cloga.cc/api/devices/ota?token=golden-ota-tok',
    headers: { 'x-azure-clientip': '203.0.113.10' },
    json: async () => ({ board: { ip: '192.168.31.81' } }),
  }, { store, env, now });

  assert.equal(res.status, 200);
  assert.deepEqual(res.jsonBody, {
    websocket: {
      url: 'ws://192.168.31.150:18790/ws',
      token: 'golden-lan-tok',
    },
    lan_ota_url: 'http://192.168.31.150:18790/xiaozhi/ota/',
    server_time: { timestamp: now, timezone_offset: 480 },
    firmware: {
      version: '1.2.3',
      url: 'https://fw.example.com/stackchan-1.2.3.bin',
    },
    routing: {
      tier: 'bound_host_lan',
      relayMode: 'lan',
      transport: 'lan',
      relayDeviceId: 'stackchan-dell-7400',
      relayHostId: 'home-dell-7400',
      targetHostId: 'home-dell-7400',
    },
  });
});

test('Slice 3B cross-kind isolation: camera OTA selects only camera or supportedKinds relays and never stackchan relays', async () => {
  const now = Date.parse('2026-12-30T09:00:00.000Z');
  const nowIso = new Date(now).toISOString();

  // isEdgeRelayDevice generalizes beyond stackchan while preserving isStackChanRelayDevice
  const camRelay = {
    deviceId: 'camera-dell-7400',
    hostId: 'home-dell-7400',
    displayName: 'Camera (dell-7400 LAN)',
    kind: 'camera',
    role: 'relay',
    online: true,
    lanUrl: 'http://192.168.31.151:18800',
    publicUrl: 'https://cam.cloga.cc',
    _egressIp: '203.0.113.10',
    relayMode: 'auto',
    lastSeenAt: nowIso,
  };
  const scRelay = {
    deviceId: 'stackchan-dell-7400',
    hostId: 'home-dell-7400',
    displayName: 'StackChan (dell-7400 LAN)',
    kind: 'stackchan',
    role: 'relay',
    online: true,
    lanUrl: 'http://192.168.31.150:18790',
    publicUrl: 'https://sc.cloga.cc',
    _egressIp: '203.0.113.10',
    relayMode: 'auto',
    lastSeenAt: nowIso,
  };
  assert.equal(isEdgeRelayDevice(camRelay), true);
  assert.equal(isStackChanRelayDevice(camRelay), false);
  assert.equal(isEdgeRelayDevice(scRelay), true);
  assert.equal(isStackChanRelayDevice(scRelay), true);

  // When only stackchan relay exists, camera selection fails closed (never hijacked by stackchan)
  const noCam = selectEdgeRelayTarget({
    devices: [scRelay],
    deviceKind: 'camera',
    clientEgressIp: '203.0.113.10',
    deviceLanIp: '192.168.31.88',
  });
  assert.equal(noCam.ok, false);

  // When only camera relay exists, legacy selectStackChanRelayTarget fails closed
  const noSc = selectStackChanRelayTarget({
    devices: [camRelay],
    clientEgressIp: '203.0.113.10',
    deviceLanIp: '192.168.31.88',
  });
  assert.equal(noSc.ok, false);

  // When both exist: camera picks camera relay with dual-factor LAN-first + public fallback
  const camLan = selectEdgeRelayTarget({
    devices: [scRelay, camRelay],
    deviceKind: 'camera',
    clientEgressIp: '203.0.113.10',
    deviceLanIp: '192.168.31.88',
  });
  assert.equal(camLan.ok, true);
  assert.equal(camLan.tier, 'auto_lan');
  assert.equal(camLan.relayDeviceId, 'camera-dell-7400');
  assert.equal(camLan.wsUrl, 'ws://192.168.31.151:18800/ws');

  const camPub = selectEdgeRelayTarget({
    devices: [scRelay, camRelay],
    deviceKind: 'camera',
    clientEgressIp: '198.51.100.77',
    deviceLanIp: '172.20.10.2',
  });
  assert.equal(camPub.ok, true);
  assert.equal(camPub.tier, 'auto_public');
  assert.equal(camPub.relayDeviceId, 'camera-dell-7400');
  assert.equal(camPub.wsUrl, 'wss://cam.cloga.cc/ws');

  // Shared relay advertising supportedKinds: ['camera'] is selected for camera, never for stackchan
  const sharedCamOnlyRelay = {
    deviceId: 'edge-shared-1',
    hostId: 'home-shared',
    kind: 'stackchan',
    supportedKinds: ['camera'],
    role: 'relay',
    online: true,
    lanUrl: 'http://192.168.31.160:18800',
    lastSeenAt: nowIso,
  };
  const camViaSupported = selectEdgeRelayTarget({ devices: [scRelay, sharedCamOnlyRelay], deviceKind: 'camera' });
  assert.equal(camViaSupported.ok, true);
  assert.equal(camViaSupported.relayDeviceId, 'edge-shared-1');
  const scIgnoresCamOnlySupported = selectStackChanRelayTarget({ devices: [sharedCamOnlyRelay] });
  assert.equal(scIgnoresCamOnlySupported.ok, false);

  // HTTP endpoint: device_class=camera does not fall back to HUB_STACKCHAN_CLOUD_WS_URL
  const store = new MemoryStore();
  await recordDeviceHeartbeat(store, {
    hostId: 'home-dell-7400',
    body: { deviceId: 'stackchan-dell-7400', kind: 'stackchan', role: 'relay', lanUrl: 'http://192.168.31.150:18790' },
    now,
  });
  const otaNoCam = await handleDeviceOtaBootstrap({
    url: 'https://ai.cloga.cc/api/devices/ota?token=ota-secret&device_class=camera',
    headers: {},
  }, {
    store,
    env: {
      HUB_STACKCHAN_OTA_TOKEN: 'ota-secret',
      HUB_STACKCHAN_CLOUD_WS_URL: 'wss://sc-cloud.example.com/ws',
    },
    now,
  });
  assert.equal(otaNoCam.status, 503);
});

test('Slice 3B multi-class manifest: mobile_robot resolves valid sha256 from HUB_EDGE_OTA_MANIFESTS_JSON and rejects malformed sha256', async () => {
  const store = new MemoryStore();
  const now = Date.parse('2026-12-30T10:00:00.000Z');
  const validSha = 'a'.repeat(64);
  const canarySha = 'b'.repeat(64);
  const cachedSha = 'c'.repeat(64);

  await recordDeviceHeartbeat(store, {
    hostId: 'home-dell-7400',
    egressIp: '203.0.113.10',
    body: {
      deviceId: 'mobile-robot-dell-7400',
      displayName: 'SmartCar (dell-7400 LAN)',
      kind: 'mobile_robot',
      role: 'relay',
      lanUrl: 'http://192.168.31.170:18810',
    },
    now,
  });

  const manifests = {
    mobile_robot: {
      'esp32s3-car': {
        stable: {
          version: '2.1.0',
          url: 'https://fw.example.com/esp32s3-car-2.1.0.bin',
          sha256: validSha.toUpperCase(),
        },
        canary: {
          version: '2.2.0-rc1',
          url: 'https://fw.example.com/esp32s3-car-2.2.0-rc1.bin',
          sha256: canarySha,
          force: true,
        },
      },
      'esp32s3-badsha': {
        stable: {
          version: '2.1.1',
          url: 'https://fw.example.com/esp32s3-car-bad.bin',
          sha256: 'not-a-64-char-hex',
        },
      },
      'esp32s3-nosha': {
        stable: {
          version: '2.1.2',
          url: 'https://fw.example.com/esp32s3-car-nosha.bin',
        },
      },
    },
  };
  const env = {
    HUB_STACKCHAN_OTA_TOKEN: 'ota-secret',
    HUB_STACKCHAN_LAN_DEVICE_TOKEN: 'lan-dev-tok',
    HUB_EDGE_OTA_MANIFESTS_JSON: JSON.stringify(manifests),
  };

  // Stable channel via JSON body
  const okStable = await handleDeviceOtaBootstrap({
    url: 'https://ai.cloga.cc/api/devices/ota?token=ota-secret',
    headers: {},
    json: async () => ({ device_class: 'mobile_robot', board: 'esp32s3-car', channel: 'stable' }),
  }, { store, env, now });
  assert.equal(okStable.status, 200);
  assert.equal(okStable.jsonBody.websocket.url, 'ws://192.168.31.170:18810/ws');
  assert.equal(okStable.jsonBody.firmware.version, '2.1.0');
  assert.equal(okStable.jsonBody.firmware.url, 'https://fw.example.com/esp32s3-car-2.1.0.bin');
  assert.equal(okStable.jsonBody.firmware.sha256, validSha);
  assert.equal(okStable.jsonBody.firmware.force, undefined);

  // Canary channel via query params
  const okCanary = await handleDeviceOtaBootstrap({
    url: 'https://ai.cloga.cc/api/devices/ota?token=ota-secret&device_class=mobile_robot&board=esp32s3-car&channel=canary',
    headers: {},
  }, { store, env, now });
  assert.equal(okCanary.status, 200);
  assert.equal(okCanary.jsonBody.firmware.version, '2.2.0-rc1');
  assert.equal(okCanary.jsonBody.firmware.url, 'https://fw.example.com/esp32s3-car-2.2.0-rc1.bin');
  assert.equal(okCanary.jsonBody.firmware.sha256, canarySha);
  assert.equal(okCanary.jsonBody.firmware.force, 1);

  // Malformed sha256 fails closed: binary URL must NOT be served
  const badShaRes = await handleDeviceOtaBootstrap({
    url: 'https://ai.cloga.cc/api/devices/ota?token=ota-secret&device_class=mobile_robot&board=esp32s3-badsha',
    headers: {},
  }, { store, env, now });
  assert.equal(badShaRes.status, 200);
  assert.equal(badShaRes.jsonBody.firmware.url, '');
  assert.equal(badShaRes.jsonBody.firmware.sha256, undefined);

  // Missing sha256 fails closed: binary URL must NOT be served
  const noShaRes = await handleDeviceOtaBootstrap({
    url: 'https://ai.cloga.cc/api/devices/ota?token=ota-secret&device_class=mobile_robot&board=esp32s3-nosha',
    headers: {},
  }, { store, env, now });
  assert.equal(noShaRes.status, 200);
  assert.equal(noShaRes.jsonBody.firmware.url, '');
  assert.equal(noShaRes.jsonBody.firmware.sha256, undefined);

  // LAN relay cachedFirmware keyed by deviceClass/board works when valid sha256 is present
  const cachedRes = buildHubOtaResponse({
    target: {
      tier: 'sibling_lan',
      relayMode: 'lan',
      wsUrl: 'ws://192.168.31.170:18810/ws',
      relayDeviceId: 'mobile-robot-dell-7400',
      relayHostId: 'home-dell-7400',
      targetHostId: '',
      cachedFirmware: {
        byTarget: {
          'mobile_robot/esp32s3-car': { version: '2.0.5', sha256: cachedSha },
        },
      },
    },
    deviceClass: 'mobile_robot',
    board: 'esp32s3-car',
    channel: 'stable',
    env: { HUB_STACKCHAN_LAN_DEVICE_TOKEN: 'lan-dev-tok' },
    now,
  });
  assert.equal(cachedRes.firmware.version, '2.0.5');
  assert.equal(cachedRes.firmware.url, 'http://192.168.31.170:18810/xiaozhi/ota/app.bin');
  assert.equal(cachedRes.firmware.sha256, cachedSha);
});

test('Slice 3B security: prototype keys (__proto__, constructor, prototype) are rejected and never resolve manifest entries', () => {
  const now = Date.parse('2026-12-30T11:00:00.000Z');
  const validSha = 'a'.repeat(64);
  assert.equal(normalizeBoardId('__proto__'), '');
  assert.equal(normalizeBoardId('constructor'), '');
  assert.equal(normalizeBoardId('prototype'), '');

  const manifests = {
    mobile_robot: {
      stable: { version: '2.0.0', url: 'https://fw.example.com/fallback.bin', sha256: validSha },
      'esp32s3-car': { stable: { version: '2.1.0', url: 'https://fw.example.com/car.bin', sha256: validSha } },
    },
  };
  const target = {
    tier: 'sibling_lan',
    relayMode: 'lan',
    wsUrl: 'ws://192.168.31.170:18810/ws',
    relayDeviceId: 'mobile-robot-dell-7400',
    relayHostId: 'home-dell-7400',
    targetHostId: '',
  };
  const env = { HUB_EDGE_OTA_MANIFESTS_JSON: JSON.stringify(manifests) };

  const protoClass = buildHubOtaResponse({ target, env, now, deviceClass: '__proto__', board: 'esp32s3-car', channel: 'stable' });
  assert.deepEqual(protoClass.firmware, { version: '0.0.0', url: '' });

  const ctorBoard = buildHubOtaResponse({ target, env, now, deviceClass: 'mobile_robot', board: 'constructor', channel: 'stable' });
  assert.deepEqual(ctorBoard.firmware, { version: '0.0.0', url: '' });

  const protoBoard = buildHubOtaResponse({ target, env, now, deviceClass: 'mobile_robot', board: 'prototype', channel: 'stable' });
  assert.deepEqual(protoBoard.firmware, { version: '0.0.0', url: '' });
});

test('Slice 3B end-to-end: recordDeviceHeartbeat preserves byTarget cachedFirmware and handleDeviceOtaBootstrap serves cached LAN firmware', async () => {
  const store = new MemoryStore();
  const now = Date.parse('2026-12-30T11:30:00.000Z');
  const cachedSha = 'c'.repeat(64);

  const rec = await recordDeviceHeartbeat(store, {
    hostId: 'home-dell-7400',
    egressIp: '203.0.113.10',
    body: {
      deviceId: 'mobile-robot-dell-7400',
      displayName: 'SmartCar (dell-7400 LAN)',
      kind: 'mobile_robot',
      role: 'relay',
      lanUrl: 'http://192.168.31.170:18810',
      cachedFirmware: {
        byTarget: {
          'mobile_robot/esp32s3-car': { version: '2.0.5', sha256: cachedSha },
          constructor: { version: '9.9.9', sha256: 'd'.repeat(64) },
          'mobile_robot/prototype': { version: '9.9.9', sha256: 'e'.repeat(64) },
        },
      },
    },
    now,
  });
  assert.deepEqual(rec.device.cachedFirmware, {
    byTarget: {
      'mobile_robot/esp32s3-car': { version: '2.0.5', sha256: cachedSha },
    },
  });

  const res = await handleDeviceOtaBootstrap({
    url: 'https://ai.cloga.cc/api/devices/ota?token=ota-secret&device_class=mobile_robot&board=esp32s3-car',
    headers: {},
  }, {
    store,
    env: {
      HUB_STACKCHAN_OTA_TOKEN: 'ota-secret',
      HUB_STACKCHAN_LAN_DEVICE_TOKEN: 'lan-dev-tok',
    },
    now,
  });
  assert.equal(res.status, 200);
  assert.equal(res.jsonBody.firmware.version, '2.0.5');
  assert.equal(res.jsonBody.firmware.url, 'http://192.168.31.170:18810/xiaozhi/ota/app.bin');
  assert.equal(res.jsonBody.firmware.sha256, cachedSha);
  assert.equal(res.jsonBody.server_time.timezone_offset, 480);

  // Explicit HUB_DEVICE_TIMEZONE_OFFSET_MINUTES override & out-of-range fallback
  const target = { ok: true, tier: 'bound_host_lan', relayMode: 'lan', wsUrl: 'ws://192.168.31.150:18790/ws', relayDeviceId: 'sc-1', relayHostId: 'h1', targetHostId: 'h1' };
  assert.equal(buildHubOtaResponse({ target, env: { HUB_DEVICE_TIMEZONE_OFFSET_MINUTES: '-300' }, now }).server_time.timezone_offset, -300);
  assert.equal(buildHubOtaResponse({ target, env: { HUB_DEVICE_TIMEZONE_OFFSET_MINUTES: '0' }, now }).server_time.timezone_offset, 0);
  assert.equal(buildHubOtaResponse({ target, env: { HUB_DEVICE_TIMEZONE_OFFSET_MINUTES: '9999' }, now }).server_time.timezone_offset, 480);
  assert.equal(buildHubOtaResponse({ target, env: { HUB_DEVICE_TIMEZONE_OFFSET_MINUTES: 'abc' }, now }).server_time.timezone_offset, 480);
});




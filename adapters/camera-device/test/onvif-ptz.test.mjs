import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  assertSafeLanPtzUrl,
  buildContinuousMoveXml,
  buildPtzStopXml,
  buildWsSecurityHeader,
  createOnvifPtzController,
  loadPtzConfig,
  validatePtzPayload,
} from '../src/onvifPtz.mjs';
import { createCameraDeviceClient } from '../src/index.mjs';

describe('ONVIF PTZ config and payload validation', () => {
  it('accepts localhost and private RFC1918 IPv4 URLs and rejects public, non-HTTP, credentialed, or query URLs', () => {
    assert.equal(assertSafeLanPtzUrl(''), '');
    assert.equal(assertSafeLanPtzUrl('http://192.168.31.210/onvif/Ptz'), 'http://192.168.31.210/onvif/Ptz');
    assert.equal(assertSafeLanPtzUrl('http://127.0.0.1:8080/onvif/Ptz'), 'http://127.0.0.1:8080/onvif/Ptz');
    assert.equal(assertSafeLanPtzUrl('http://10.0.0.9/onvif/Ptz'), 'http://10.0.0.9/onvif/Ptz');
    assert.equal(assertSafeLanPtzUrl('http://172.16.0.5/onvif/Ptz'), 'http://172.16.0.5/onvif/Ptz');
    assert.equal(assertSafeLanPtzUrl('https://localhost/onvif/Ptz'), 'https://localhost/onvif/Ptz');
    for (const bad of [
      'http://8.8.8.8/onvif/Ptz',
      'http://169.254.169.254/latest/meta-data',
      'http://camera.example.com/onvif/Ptz',
      'rtsp://192.168.31.210/onvif/Ptz',
      'http://admin:secret@192.168.31.210/onvif/Ptz',
      'http://192.168.31.210/onvif/Ptz?token=1',
      'http://192.168.31.210/onvif/Ptz#frag',
    ]) {
      assert.throws(() => assertSafeLanPtzUrl(bad), /CAMERA_PTZ_URL/);
    }
  });

  it('loads optional PTZ config cleanly and defaults to disabled when CAMERA_PTZ_URL is absent', () => {
    assert.equal(loadPtzConfig({}), null);
    const cfg = loadPtzConfig({
      CAMERA_PTZ_URL: 'http://192.168.31.210/onvif/Ptz',
      CAMERA_PTZ_PROFILE_TOKEN: 'profile_1',
      CAMERA_PTZ_USERNAME: 'admin',
      CAMERA_PTZ_PASSWORD: 'fixture-password',
      CAMERA_PTZ_INVERT_PAN: 'true',
      CAMERA_PTZ_INVERT_TILT: '1',
      CAMERA_PTZ_TIMEOUT_MS: '4500',
    });
    assert.equal(cfg.url, 'http://192.168.31.210/onvif/Ptz');
    assert.equal(cfg.profileToken, 'profile_1');
    assert.equal(cfg.invertPan, true);
    assert.equal(cfg.invertTilt, true);
    assert.equal(cfg.timeoutMs, 4500);
    assert.throws(() => loadPtzConfig({ CAMERA_PTZ_URL: 'http://192.168.31.210/onvif/Ptz', CAMERA_PTZ_PROFILE_TOKEN: '<bad>' }), /PROFILE_TOKEN/);
  });

  it('validates ptz_control direction, speed, and durationMs strictly', () => {
    assert.deepEqual(validatePtzPayload({ move: 'stop' }), { move: 'stop' });
    assert.deepEqual(validatePtzPayload({ move: 'left' }), { move: 'left', ptzSpeed: 0.5, durationMs: 400 });
    assert.deepEqual(validatePtzPayload({ move: 'up', ptzSpeed: 0.75, durationMs: 1000 }), { move: 'up', ptzSpeed: 0.75, durationMs: 1000 });
    for (const invalid of [
      {}, { move: 'spin' }, { move: 'stop', durationMs: 400 }, { move: 'stop', ptzSpeed: 0.5 },
      { move: 'left', ptzSpeed: 0.05 }, { move: 'left', ptzSpeed: 1.1 }, { move: 'left', ptzSpeed: '0.5' },
      { move: 'right', durationMs: 50 }, { move: 'right', durationMs: 2500 }, { move: 'right', durationMs: 300.5 },
      { move: 'down', extra: true },
    ]) {
      assert.throws(() => validatePtzPayload(invalid));
    }
  });

  it('builds valid ONVIF SOAP ContinuousMove, Stop, and WS-Security PasswordDigest XML', () => {
    const header = buildWsSecurityHeader('admin', 'fixture-pass', {
      nonceBytes: Buffer.from('0123456789abcdef'),
      created: '2027-01-02T00:00:00.000Z',
    });
    assert.match(header, /PasswordDigest/);
    assert.match(header, /<Username>admin<\/Username>/);
    assert.doesNotMatch(header, /fixture-pass/);

    const moveXml = buildContinuousMoveXml({ profileToken: 'profile_0', x: -0.5, y: 0, timeoutSec: 1.1 });
    assert.match(moveXml, /<tptz:ContinuousMove>/);
    assert.match(moveXml, /<tptz:ProfileToken>profile_0<\/tptz:ProfileToken>/);
    assert.match(moveXml, /x="-0.5" y="0"/);
    assert.match(moveXml, /<tptz:Timeout>PT1\.10S<\/tptz:Timeout>/);

    const stopXml = buildPtzStopXml({ profileToken: 'profile_0' });
    assert.match(stopXml, /<tptz:Stop>/);
    assert.match(stopXml, /<tptz:PanTilt>true<\/tptz:PanTilt>/);
  });
});

describe('createOnvifPtzController and camera-device integration', () => {
  it('sends ContinuousMove then Stop with axis inversion and safe redirect/fault handling', async () => {
    const requests = [];
    const slept = [];
    const ptz = createOnvifPtzController(
      { url: 'http://192.168.31.210/onvif/Ptz', profileToken: 'profile_0', invertPan: true },
      {
        fetchImpl: async (url, init) => {
          requests.push({ url, init });
          return { ok: true, status: 200, text: async () => '<s:Envelope><s:Body><tptz:Response/></s:Body></s:Envelope>' };
        },
        sleepImpl: async (ms) => { slept.push(ms); },
      },
    );

    const res = await ptz.execute({ move: 'left', ptzSpeed: 0.6, durationMs: 350 });
    assert.deepEqual(res, { move: 'left', ptzSpeed: 0.6, durationMs: 350, stopped: true });
    assert.deepEqual(slept, [350]);
    assert.equal(requests.length, 2);
    assert.equal(requests[0].init.redirect, 'error');
    assert.match(requests[0].init.body, /x="0.6" y="0"/, 'invertPan flips left x from -0.6 to +0.6');
    assert.match(requests[1].init.body, /<tptz:Stop>/);

    const failPtz = createOnvifPtzController(
      { url: 'http://192.168.31.210/onvif/Ptz' },
      { fetchImpl: async () => ({ ok: true, status: 200, text: async () => '<s:Fault>Denied</s:Fault>' }) },
    );
    await assert.rejects(() => failPtz.stop(), /SOAP fault/);
  });

  it('advertises ptz_control only when configured, blocks under privacy mode, and delivers sanitized command receipts', async (t) => {
    const beatsWithoutPtz = [];
    const noPtzClient = createCameraDeviceClient({
      hubUrl: 'https://hub.example.test', hostToken: 'tok', deviceId: 'cam-uvc',
      fetchImpl: async (_url, init) => {
        beatsWithoutPtz.push(JSON.parse(init.body));
        return Response.json({ ok: true, commands: [] });
      },
      logger: { info() {}, warn() {} },
    });
    t.after(() => noPtzClient.stop());
    await noPtzClient.beat();
    assert.equal(beatsWithoutPtz[0].supportedCommands.includes('ptz_control'), false);
    assert.equal(beatsWithoutPtz[0].health.ptzSupported, false);

    const ptzCalls = [];
    const beatsWithPtz = [];
    const queued = [
      { commandId: 'cmd_1111111111111111', action: 'ptz_control', payload: { move: 'right', ptzSpeed: 0.5, durationMs: 300 } },
      { commandId: 'cmd_2222222222222222', action: 'privacy_mode', payload: { enabled: true } },
      { commandId: 'cmd_3333333333333333', action: 'ptz_control', payload: { move: 'up', ptzSpeed: 0.5, durationMs: 300 } },
    ];
    const ptzClient = createCameraDeviceClient({
      hubUrl: 'https://hub.example.test', hostToken: 'tok', deviceId: 'camera-rover-eye',
      ptzController: {
        supported: true,
        async execute(payload) { ptzCalls.push({ op: 'execute', payload }); return { ...payload, stopped: true }; },
        async stop() { ptzCalls.push({ op: 'stop' }); return { move: 'stop', stopped: true }; },
      },
      fetchImpl: async (_url, init) => {
        beatsWithPtz.push(JSON.parse(init.body));
        return Response.json({ ok: true, commands: queued.splice(0) });
      },
      logger: { info() {}, warn() {} },
    });
    t.after(() => ptzClient.stop());
    const beat1 = await ptzClient.beat();
    assert.equal(beatsWithPtz[0].supportedCommands.includes('ptz_control'), true);
    assert.equal(beatsWithPtz[0].health.ptzSupported, true);
    // privacy_mode(true) in the same batch immediately engages privacy and stops PTZ, so both PTZ commands see privacy mode
    assert.equal(ptzCalls.some((c) => c.op === 'stop'), true);
    assert.equal(beat1.results[0].result.ok, false);
    assert.match(beat1.results[0].result.error, /privacy/i);

    // Disable privacy and execute a clean PTZ move
    queued.push(
      { commandId: 'cmd_4444444444444444', action: 'privacy_mode', payload: { enabled: false } },
      { commandId: 'cmd_5555555555555555', action: 'ptz_control', payload: { move: 'right', ptzSpeed: 0.5, durationMs: 300 } },
    );
    const beat2 = await ptzClient.beat();
    assert.equal(beat2.results[1].result.ok, true);
    assert.deepEqual(beat2.results[1].result.data, { move: 'right', ptzSpeed: 0.5, durationMs: 300, stopped: true });

    // Next beat flushes the structured commandResults receipt
    await ptzClient.beat();
    const flushed = beatsWithPtz[2].commandResults.find((r) => r.commandId === 'cmd_5555555555555555');
    assert.equal(flushed.ok, true);
    assert.deepEqual(flushed.data, { move: 'right', ptzSpeed: 0.5, durationMs: 300, stopped: true });
  });
});

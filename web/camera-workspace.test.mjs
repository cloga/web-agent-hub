import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const SRC_PATH = path.join(DIR, 'camera-workspace.js');

function makeElement(tag = 'div') {
  const attrs = new Map();
  const listeners = new Map();
  const el = {
    tagName: String(tag).toUpperCase(),
    className: '',
    textContent: '',
    value: '',
    src: '',
    href: '',
    alt: '',
    type: '',
    disabled: false,
    dataset: {},
    children: [],
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.get(k); },
    appendChild(child) { el.children.push(child); return child; },
    append(...items) { for (const item of items) el.children.push(item); },
    addEventListener(ev, fn) { listeners.set(ev, fn); },
    trigger(ev) { listeners.get(ev)?.(); },
  };
  return el;
}

function loadCameraWorkspaceUi() {
  const docListeners = new Map();
  const document = {
    hidden: false,
    createElement: (tag) => makeElement(tag),
    createElementNS: (_ns, tag) => makeElement(tag),
    addEventListener: (ev, fn) => docListeners.set(ev, fn),
    dispatchVisibility: (hidden) => {
      document.hidden = hidden;
      docListeners.get('visibilitychange')?.();
    },
  };
  const window = {};
  const ctx = {
    window,
    document,
    globalThis: {},
    setTimeout,
    clearTimeout,
    AbortController,
    Date,
    Map,
    Array,
    Number,
    String,
    Boolean,
    Math,
    Object,
    Promise,
    encodeURIComponent,
  };
  ctx.globalThis = ctx;
  vm.runInNewContext(fs.readFileSync(SRC_PATH, 'utf8'), ctx, { filename: 'camera-workspace.js' });
  return { ui: window.CameraWorkspaceUi, document };
}

function findAll(root, predicate, out = []) {
  if (!root || typeof root !== 'object') return out;
  if (predicate(root)) out.push(root);
  for (const child of root.children || []) findAll(child, predicate, out);
  return out;
}

test('camera-workspace.js enforces zero innerHTML and validates attachment URLs strictly', () => {
  const src = fs.readFileSync(SRC_PATH, 'utf8');
  assert.equal(/innerHTML|outerHTML|insertAdjacentHTML/.test(src), false, 'must not use innerHTML');

  const { ui } = loadCameraWorkspaceUi();
  assert.equal(ui.sanitizeAttachmentUrl('/api/attachments/owner/abc123.jpg'), '/api/attachments/owner/abc123.jpg');
  assert.equal(ui.sanitizeAttachmentUrl('javascript:alert(1)'), '');
  assert.equal(ui.sanitizeAttachmentUrl('https://evil.example/a.jpg'), '');
  assert.equal(ui.sanitizeAttachmentUrl('/api/attachments/owner/../secret'), '');
  assert.equal(ui.sanitizeAttachmentUrl(''), '');
});

test('captureOnce dispatches capture_photo with resolution, polls until completed, and records frame history', async () => {
  const { ui } = loadCameraWorkspaceUi();
  const calls = [];
  let pollCount = 0;

  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : null });
    if (init.method === 'POST') {
      return {
        ok: true,
        status: 202,
        json: async () => ({ ok: true, deviceOnline: true, command: { commandId: 'cmd_cam_1' } }),
      };
    }
    pollCount += 1;
    if (pollCount === 1) {
      return { ok: true, status: 200, json: async () => ({ ok: true, status: 'in_progress' }) };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        status: 'completed',
        result: {
          ok: true,
          frameCount: 1,
          completedAt: '2026-12-31T02:45:00.000Z',
          attachments: [{
            attachmentId: 'att_99',
            filename: 'desk.jpg',
            mime: 'image/jpeg',
            size: 5581,
            url: '/api/attachments/owner/att_99.jpg',
          }],
        },
      }),
    };
  };

  const device = {
    deviceId: 'camera-dell-7400',
    displayName: 'Dell-7400 Camera',
    kind: 'camera',
    online: true,
    version: '0.1.0',
    health: { uptimeS: 120, rssBytes: 42 * 1024 * 1024, sourceType: 'uvc' },
    connectedHardware: [{ id: '/dev/video0', mode: 'uvc' }],
    activeSession: { sessionId: 's_voice_1' },
  };

  const st = ui.getState(device.deviceId);
  st.resolution = '1920x1080';

  const res = await ui.captureOnce(device, {
    fetchImpl,
    pollIntervalMs: 5,
    captureTimeoutMs: 2000,
    getBoundSessionId: (d) => d.activeSession?.sessionId || '',
  });

  assert.equal(res.ok, true);
  assert.equal(res.frame.url, '/api/attachments/owner/att_99.jpg');
  assert.equal(res.frame.requestedResolution, '1920x1080');
  assert.equal(calls[0].url, '/api/devices/camera-dell-7400/command');
  assert.deepEqual(calls[0].body, {
    action: 'capture_photo',
    payload: { sessionId: 's_voice_1', resolution: '1920x1080', uploadToHub: true },
  });
  assert.equal(calls[1].url, '/api/devices/camera-dell-7400/commands/cmd_cam_1');

  const card = ui.renderCameraCard(device, {
    getBoundSessionId: (d) => d.activeSession?.sessionId || '',
    openBoundSession: () => {},
  });
  assert.equal(card.dataset.cameraWorkspace, 'camera-dell-7400');
  assert.equal(findAll(card, (n) => n.tagName === 'IMG' && n.src === '/api/attachments/owner/att_99.jpg').length, 2, 'frame must appear in viewfinder and filmstrip');
  assert.equal(findAll(card, (n) => n.dataset?.camCapture === 'camera-dell-7400').length, 1);
  assert.equal(findAll(card, (n) => n.dataset?.camStreamToggle === 'camera-dell-7400').length, 1);
  assert.equal(findAll(card, (n) => n.dataset?.camResolution === 'camera-dell-7400').length, 1);
  assert.equal(findAll(card, (n) => n.dataset?.camInterval === 'camera-dell-7400').length, 1);
  assert.equal(findAll(card, (n) => n.dataset?.camTelemetry === 'camera-dell-7400').length, 1);
  assert.equal(findAll(card, (n) => n.textContent === '在线升级').length, 0, 'camera card must not show unsupported OTA button');
});

test('captureOnce reports clear error when no session is available and stopAll halts live streaming on tab hide', async () => {
  const { ui, document } = loadCameraWorkspaceUi();
  const device = { deviceId: 'cam-unbound', displayName: 'Unbound Cam', kind: 'camera', online: true };

  const res = await ui.captureOnce(device, {
    getBoundSessionId: () => '',
    getActiveSessionId: () => '',
    sessions: [],
  });
  assert.equal(res.ok, false);
  assert.match(res.error, /绑定/);

  const st = ui.getState('cam-unbound');
  st.streaming = true;
  assert.equal(ui.isLiveStreaming('cam-unbound'), true);
  document.dispatchVisibility(true);
  assert.equal(ui.isLiveStreaming('cam-unbound'), false, 'hiding tab must stop live preview');
});

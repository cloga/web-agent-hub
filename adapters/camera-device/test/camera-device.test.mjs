import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildFfmpegCaptureArgs, captureSingleFrame, captureFrames, redactRtspText, redactRtspUrl } from '../src/capture.mjs';
import { createCameraDeviceClient, loadCameraConfig } from '../src/index.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const ADAPTER_DIR = path.resolve(TEST_DIR, '..');
const VALID_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);

describe('on-demand bounded burst capture', () => {
  it('clamps to 1..3 with 500ms gaps and retains single-frame defaults', async () => {
    for (const [maxFrames, expected] of [[undefined, 1], [0, 1], [-2, 1], [2, 2], [3, 3], [99, 3], [2.9, 2]]) {
      const gaps = [];
      const frames = await captureFrames({ maxFrames, source: '/dev/video2' }, {
        async captureFrame(options) { assert.equal(options.source, '/dev/video2'); return { buffer: VALID_JPEG }; },
        async delay(ms) { gaps.push(ms); },
      });
      assert.equal(frames.length, expected);
      assert.deepEqual(gaps, Array(expected - 1).fill(500));
    }
  });

  it('uploads every burst frame, includes all refs in an optional turn and does not capture on the next empty heartbeat', async (t) => {
    const uploads = [];
    const turns = [];
    let captures = 0;
    let beats = 0;
    const client = createCameraDeviceClient({
      hubUrl: 'https://hub.example.test', hostToken: 'fixture', authHeader: 'Bearer member',
      defaultSessionId: 'session', deviceId: 'camera', logger: { warn() {} },
      async captureFrame() { captures += 1; return { buffer: VALID_JPEG, size: VALID_JPEG.length, capturedAt: new Date().toISOString() }; },
      async fetchImpl(url, options) {
        if (url.endsWith('/heartbeat')) {
          return Response.json({ ok: true, protocol: 2, commands: beats++ === 0
            ? [{ commandId: 'burst', action: 'capture_photo', requestedBy: 'owner', payload: { maxFrames: 3, prompt: 'Describe', filename: 'desk.jpg' } }]
            : [] });
        }
        if (url.endsWith('/attachments')) {
          uploads.push(options);
          return Response.json({ attachmentId: `image-${uploads.length}`, url: `/api/attachments/owner/image-${uploads.length}` });
        }
        if (url.endsWith('/turns')) { turns.push(JSON.parse(options.body)); return Response.json({ ok: true }); }
        throw new Error(`Unexpected request ${url}`);
      },
    });
    t.after(() => client.stop());
    const result = (await client.beat()).results[0].result;
    assert.equal(result.frameCount, 3);
    assert.equal(result.attachments.length, 3);
    assert.equal(result.turnPosted, true);
    assert.deepEqual(result.attachments.map((image) => image.filename), ['desk-1.jpg', 'desk-2.jpg', 'desk-3.jpg']);
    assert.deepEqual(turns[0].attachments, result.attachments);
    assert.equal(uploads.length, 3);
    await client.beat();
    assert.equal(captures, 3);
  });
});

describe('buildFfmpegCaptureArgs', () => {
  it('builds Linux V4L2 args for /dev/video0 and defaults when source is empty', () => {
    const args = buildFfmpegCaptureArgs({ source: '/dev/video0', platform: 'linux', resolution: '1280x720' });
    assert.deepEqual(args, [
      '-hide_banner', '-loglevel', 'error',
      '-f', 'v4l2', '-video_size', '1280x720', '-i', '/dev/video0',
      '-vf', 'select=gte(n\\,8)', '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'mjpeg', '-q:v', '2', 'pipe:1',
    ]);

    const mjpegArgs = buildFfmpegCaptureArgs({ source: '/dev/video0', platform: 'linux', resolution: '1280x720', inputFormat: 'mjpeg' });
    assert.deepEqual(mjpegArgs.slice(3, 9), ['-f', 'v4l2', '-input_format', 'mjpeg', '-video_size', '1280x720']);
    assert.throws(() => buildFfmpegCaptureArgs({ platform: 'linux', inputFormat: 'bad format' }), /Invalid inputFormat/i);

    const defaultArgs = buildFfmpegCaptureArgs({ platform: 'linux' });
    assert.equal(defaultArgs[defaultArgs.indexOf('-i') + 1], '/dev/video0');
    assert.equal(defaultArgs[defaultArgs.indexOf('-vf') + 1], 'select=gte(n\\,8)');
  });

  it('allows explicit warmup including zero, and rejects values outside 0..60', () => {
    const disabled = buildFfmpegCaptureArgs({ platform: 'linux', warmupFrames: 0 });
    assert.equal(disabled.includes('-vf'), false);
    const explicit = buildFfmpegCaptureArgs({ platform: 'linux', warmupFrames: 60 });
    assert.deepEqual(explicit.slice(explicit.indexOf('-vf'), explicit.indexOf('-frames:v')), ['-vf', 'select=gte(n\\,60)']);
    for (const warmupFrames of [-1, 2.5, 61, NaN, '8']) {
      assert.throws(() => buildFfmpegCaptureArgs({ platform: 'linux', warmupFrames }), /warmupFrames/i);
    }
  });

  it('builds Windows DirectShow args for camera names', () => {
    const args = buildFfmpegCaptureArgs({ source: 'Integrated Camera', platform: 'win32', resolution: '1920x1080' });
    assert.deepEqual(args, [
      '-hide_banner', '-loglevel', 'error',
      '-f', 'dshow', '-video_size', '1920x1080', '-i', 'video=Integrated Camera',
      '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'mjpeg', '-q:v', '2', 'pipe:1',
    ]);
  });

  it('builds macOS AVFoundation args with default index 0', () => {
    const args = buildFfmpegCaptureArgs({ platform: 'darwin', resolution: '1280x720' });
    assert.deepEqual(args, [
      '-hide_banner', '-loglevel', 'error',
      '-f', 'avfoundation', '-framerate', '30', '-video_size', '1280x720', '-i', '0',
      '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'mjpeg', '-q:v', '2', 'pipe:1',
    ]);
  });

  it('builds RTSP args for rtsp:// and rtsps:// URLs', () => {
    const args = buildFfmpegCaptureArgs({ source: 'rtsp://camera.local:554/stream1', platform: 'linux' });
    assert.deepEqual(args, [
      '-hide_banner', '-loglevel', 'error',
      '-rtsp_transport', 'tcp', '-i', 'rtsp://camera.local:554/stream1',
      '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'mjpeg', '-q:v', '2', 'pipe:1',
    ]);

    const tlsArgs = buildFfmpegCaptureArgs({ source: 'rtsps://camera.local:322/live', rtspTransport: 'udp' });
    assert.equal(tlsArgs[tlsArgs.indexOf('-rtsp_transport') + 1], 'udp');

    const queryUrl = 'rtsp://192.168.31.210:554/stream1?username=admin&password=fake_fixture_hash&channel=1';
    const queryArgs = buildFfmpegCaptureArgs({ source: queryUrl, platform: 'linux' });
    assert.equal(queryArgs[queryArgs.indexOf('-i') + 1], queryUrl);

    const source = 'rtsp://camera.test:8554/hub-camera/live';
    const snapshot = buildFfmpegCaptureArgs({ source });
    assert.deepEqual(snapshot.slice(5, 13), ['-probesize', '32', '-analyzeduration', '1', '-threads', '1', '-i', source]);
    assert.ok(!buildFfmpegCaptureArgs({ source, streamFps: 5 }).includes('-probesize'));
  });

  it('rejects unsafe, non-RTSP, and invalid device sources and redacts RTSP credentials in errors', async () => {
    assert.throws(() => buildFfmpegCaptureArgs({ source: '; rm -rf /', platform: 'linux' }), /metacharacters/i);
    assert.throws(() => buildFfmpegCaptureArgs({ source: 'file:///etc/passwd', platform: 'linux' }), /Unsupported URL protocol/i);
    assert.throws(() => buildFfmpegCaptureArgs({ source: '/dev/sda', platform: 'linux' }), /Invalid Linux V4L2 device/i);
    assert.throws(() => buildFfmpegCaptureArgs({ source: '-i /etc/passwd', platform: 'linux' }), /must not start with "-"/i);
    assert.throws(() => buildFfmpegCaptureArgs({ source: '-rtsp://camera.local:554/stream1', platform: 'linux' }), /must not start with "-"/i);
    assert.throws(() => buildFfmpegCaptureArgs({ source: 'cam\nname', platform: 'win32' }), /control characters/i);
    assert.throws(() => buildFfmpegCaptureArgs({ source: '/dev/video0', platform: 'linux', resolution: 'bad' }), /Invalid resolution/i);
    assert.throws(() => buildFfmpegCaptureArgs({ source: 'rtsp://camera.local:554/stream1;id', platform: 'linux' }), /unsafe characters/i);
    assert.throws(() => buildFfmpegCaptureArgs({ source: 'rtsp://camera.local:554/stream1#frag', platform: 'linux' }), /fragments/i);
    assert.throws(() => buildFfmpegCaptureArgs({ source: 'rtsp://camera.local:554/stream1#', platform: 'linux' }), /fragments/i);
    assert.throws(() => buildFfmpegCaptureArgs({ source: 'rtsp://camera.local:554/stream1?a=1&b=2#', platform: 'linux' }), /fragments/i);
    assert.throws(() => buildFfmpegCaptureArgs({ source: 'rtsp://camera.local:554/stream1 extra', platform: 'linux' }), /unsafe characters/i);
    for (const badChar of ["'", '"', '(', ')']) {
      assert.throws(() => buildFfmpegCaptureArgs({ source: `rtsp://admin:p${badChar}s@camera.local:554/stream1`, platform: 'linux' }), /unsafe characters/i);
      assert.throws(() => buildFfmpegCaptureArgs({ source: `rtsp://camera.local:554/stream1?password=p${badChar}s`, platform: 'linux' }), /unsafe characters/i);
    }

    let badUrlErr = null;
    try {
      buildFfmpegCaptureArgs({ source: 'rtsp://user:supersecret@:badport/stream1?password=supersecret', platform: 'linux' });
    } catch (err) {
      badUrlErr = err;
    }
    assert.ok(badUrlErr instanceof Error);
    assert.doesNotMatch(badUrlErr.message, /supersecret|user/i);

    assert.equal(
      redactRtspUrl('rtsp://admin:topsecret@192.168.31.210:554/stream1?username=admin&password=topsecret'),
      'rtsp://192.168.31.210:554/stream1?[redacted]',
    );
    assert.equal(
      redactRtspText('Error opening rtsp://admin:topsecret@192.168.31.210:554/stream1?password=topsecret: 401'),
      'Error opening rtsp://192.168.31.210:554/stream1?[redacted] 401',
    );
    const specialRedacted = redactRtspText("Error opening rtsp://admin:p'q\"(r)@192.168.31.210:554/stream1?password=s(t)'u\"v failed");
    assert.doesNotMatch(specialRedacted, /admin|p'q|password|s\(t\)|u"v/);

    const rtspQuerySource = 'rtsp://192.168.31.210:554/stream1?username=admin&password=fixture_secret';
    await assert.rejects(
      () => captureSingleFrame({
        source: rtspQuerySource,
        platform: 'linux',
        execFileImpl: (_bin, args, _opts, cb) => {
          cb(
            new Error(`Command failed: ffmpeg -i ${args[args.indexOf('-i') + 1]}`),
            Buffer.alloc(0),
            Buffer.from(`${args[args.indexOf('-i') + 1]}: Server returned 401 Unauthorized`),
          );
        },
      }),
      (err) => {
        assert.match(err.message, /rtsp:\/\/192\.168\.31\.210:554\/stream1\?\[redacted\]/);
        assert.doesNotMatch(err.message, /fixture_secret|username=admin/);
        return true;
      },
    );

    await assert.rejects(
      () => captureSingleFrame({
        source: rtspQuerySource,
        platform: 'linux',
        execFileImpl: async (_bin, args) => {
          const err = new Error(`Command failed: ffmpeg -i ${args[args.indexOf('-i') + 1]}`);
          err.stderr = Buffer.from(`401 for ${args[args.indexOf('-i') + 1]}`);
          throw err;
        },
      }),
      (err) => {
        assert.match(err.message, /rtsp:\/\/192\.168\.31\.210:554\/stream1\?\[redacted\]/);
        assert.doesNotMatch(err.message, /fixture_secret|username=admin/);
        return true;
      },
    );
  });
});

describe('captureSingleFrame', () => {
  it('redacts RTSP userinfo from stderr, command errors and malformed URLs', async () => {
    const source = 'rtsp://cam:private%40value@camera.test:8554/live';
    const error = `${source} RTSPS://cam:private@camera.test/other?token=private`;
    for (const execFileImpl of [
      (_bin, _args, _opts, done) => done(new Error('exit'), null, Buffer.from(error)),
      (_bin, _args, _opts, done) => done(new Error(error)),
      async () => { throw new Error(error); },
    ]) {
      await assert.rejects(captureSingleFrame({ source, execFileImpl }), (err) => {
        assert.doesNotMatch(err.message, /private|cam:/);
        assert.match(err.message, /rtsp:\/\/\[REDACTED\]@camera\.test:8554\/live rtsps:\/\/\[REDACTED\]@camera\.test\/other\?\[redacted\]/);
        return true;
      });
    }
    assert.throws(() => buildFfmpegCaptureArgs({ source: 'rtsp://cam:private@[' }), /^Error: Invalid RTSP URL\.$/);
  });

  it('validates JPEG magic bytes and returns frame metadata', async () => {
    let seenCall = null;
    const mockExecFile = (bin, args, opts, cb) => {
      seenCall = { bin, args, opts };
      cb(null, VALID_JPEG, Buffer.alloc(0));
    };

    const result = await captureSingleFrame({
      source: '/dev/video0',
      platform: 'linux',
      resolution: '1280x720',
      warmupFrames: 3,
      execFileImpl: mockExecFile,
    });

    assert.equal(seenCall.bin, 'ffmpeg');
    assert.equal(seenCall.args[seenCall.args.indexOf('-input_format') + 1], 'mjpeg');
    assert.equal(seenCall.args[seenCall.args.indexOf('-vf') + 1], 'select=gte(n\\,3)');
    assert.equal(seenCall.opts.encoding, 'buffer');
    assert.equal(seenCall.opts.maxBuffer, 8 * 1024 * 1024);
    assert.equal(result.mime, 'image/jpeg');
    assert.equal(result.size, VALID_JPEG.length);
    assert.deepEqual(result.buffer, VALID_JPEG);
    assert.ok(Number.isFinite(Date.parse(result.capturedAt)));
  });

  it('falls back to default V4L2 format when MJPEG input fails on Linux', async () => {
    const calls = [];
    const result = await captureSingleFrame({
      source: '/dev/video2',
      platform: 'linux',
      resolution: '1280x720',
      execFileImpl: (_bin, args, _opts, cb) => {
        calls.push(args);
        if (args.includes('-input_format')) {
          cb(new Error('mjpeg unsupported'), Buffer.alloc(0), Buffer.from('Cannot find a proper format'));
          return;
        }
        cb(null, VALID_JPEG, Buffer.alloc(0));
      },
    });
    assert.equal(calls.length, 2);
    assert.equal(calls[0].includes('-input_format'), true);
    assert.equal(calls[1].includes('-input_format'), false);
    assert.deepEqual(result.buffer, VALID_JPEG);
  });

  it('rejects non-JPEG and empty buffers', async () => {
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    await assert.rejects(
      () => captureSingleFrame({
        source: '/dev/video0',
        platform: 'linux',
        execFileImpl: (_bin, _args, _opts, cb) => cb(null, pngBytes, Buffer.alloc(0)),
      }),
      /not a valid JPEG/i,
    );

    await assert.rejects(
      () => captureSingleFrame({
        source: '/dev/video0',
        platform: 'linux',
        execFileImpl: async () => ({ stdout: Buffer.alloc(0) }),
      }),
      /empty or not a valid JPEG/i,
    );
  });
});

describe('createCameraDeviceClient', () => {
  it('loads defaults cleanly from environment variables', () => {
    const cfg = loadCameraConfig({
      HUB_URL: 'https://hub.example.test/',
      HUB_HOST_TOKEN: 'host-cred-placeholder',
      CAMERA_SOURCE: '/dev/video2',
    });
    assert.equal(cfg.hubUrl, 'https://hub.example.test');
    assert.equal(cfg.displayName, 'USB Camera');
    assert.equal(cfg.source, '/dev/video2');
    assert.equal(cfg.resolution, '1280x720');
    assert.equal(cfg.intervalMs, 5000);
    assert.ok(cfg.deviceId.startsWith('camera-'));
  });

  it('loads explicit warmup counts including zero without accepting partial or out-of-range values', () => {
    assert.equal(loadCameraConfig({}).warmupFrames, undefined);
    assert.equal(loadCameraConfig({ CAMERA_WARMUP_FRAMES: '0' }).warmupFrames, 0);
    assert.equal(loadCameraConfig({ CAMERA_WARMUP_FRAMES: '60' }).warmupFrames, 60);
    for (const value of ['-1', '1.5', '9frames', '61']) {
      assert.throws(() => loadCameraConfig({ CAMERA_WARMUP_FRAMES: value }), /CAMERA_WARMUP_FRAMES/);
    }
  });

  it('retries results and acknowledges at most eight per beat without losing the unsent tail', async () => {
    const sent = [];
    const commands = Array.from({ length: 16 }, (_, i) => ({
      commandId: `cmd_${i}`, action: 'bind_session', payload: { sessionId: `sess_${i}` },
    }));
    commands[0] = { commandId: 'cmd_0', action: 'capture_photo', requestedBy: 'owner', payload: { prompt: 'Describe it' } };
    commands[1] = { commandId: 'cmd_1', action: 'capture_photo', requestedBy: 'owner' };
    const next = { commandId: 'cmd_next', action: 'bind_session', payload: { sessionId: 'sess_next' } };
    const attachment = { attachmentId: 'att_1', url: '/api/attachments/owner/att_1', filename: 'frame.jpg', mime: 'image/jpeg', size: VALID_JPEG.length };
    const capturedWith = [];
    const client = createCameraDeviceClient({
      hubUrl: 'https://hub.example.test', hostToken: 'placeholder', authHeader: 'Bearer placeholder',
      defaultSessionId: 'sess_original', platform: 'linux', warmupFrames: 0,
      logger: { warn() {} },
      async captureFrame(options) {
        capturedWith.push(options);
        return { buffer: VALID_JPEG, size: VALID_JPEG.length };
      },
      async fetchImpl(url, init) {
        if (url.endsWith('/attachments')) return Response.json(attachment);
        if (url.endsWith('/turns')) return Response.json({ turnId: 'new_turn' });
        assert.ok(url.endsWith('/api/devices/heartbeat'));
        sent.push(JSON.parse(init.body).commandResults);
        if (sent.length === 1) return Response.json({ ok: true, commands });
        if (sent.length === 2) return Response.json({ ok: false }, { status: 503 });
        if (sent.length === 3) return Response.json({ ok: false });
        if (sent.length === 4) return Response.json({ ok: true, commands: [next] });
        return Response.json({ ok: true });
      },
    });
    const first = await client.beat();
    assert.equal(first.results[0].result.turn?.ok, true);
    assert.deepEqual(first.results[0].result.attachment, attachment);
    assert.equal(first.results[0].result.turnPosted, true);
    assert.equal(first.results[1].result.turnPosted, false);
    assert.deepEqual(capturedWith.map(({ platform, warmupFrames }) => [platform, warmupFrames]), [['linux', 0], ['linux', 0]]);
    assert.equal((await client.beat()).ok, false);
    assert.equal((await client.beat()).ok, false);
    for (let i = 0; i < 4; i++) assert.equal((await client.beat()).ok, true);
    assert.deepEqual(sent.map((batch) => batch?.map(({ commandId }) => commandId)), [
      undefined, commands.slice(0, 8).map(({ commandId }) => commandId),
      commands.slice(0, 8).map(({ commandId }) => commandId),
      commands.slice(0, 8).map(({ commandId }) => commandId),
      commands.slice(8).map(({ commandId }) => commandId), [next.commandId], undefined,
    ]);
    assert.deepEqual(sent[1], sent[2], 'retry the exact failed batch including original timestamps');
    assert.deepEqual(sent[2], sent[3], 'an HTTP 200 without acknowledgement must not dequeue');
    const { completedAt, ...captureResult } = sent[1][0];
    assert.ok(Number.isFinite(Date.parse(completedAt)));
    assert.deepEqual(captureResult, {
      commandId: 'cmd_0', action: 'capture_photo', ok: true, sessionId: 'sess_original',
      frameCount: 1, attachments: [attachment], turnPosted: true,
    });
    assert.equal(sent[1][1].turnPosted, false);
  });

  it('sends camera heartbeat with X-Hub-Host-Token and never captures without capture_photo', async () => {
    const calls = [];
    let captureCount = 0;

    const client = createCameraDeviceClient({
      hubUrl: 'https://hub.example.test',
      hostToken: 'host-cred-placeholder',
      deviceId: 'camera-lab-1',
      displayName: 'SJCAM Desk',
      source: '/dev/video0',
      captureFrame: async () => {
        captureCount += 1;
        return { buffer: VALID_JPEG, mime: 'image/jpeg', size: VALID_JPEG.length, capturedAt: new Date().toISOString() };
      },
      fetchImpl: async (url, init) => {
        calls.push({ url, init, body: JSON.parse(init.body) });
        return { ok: true, status: 200, json: async () => ({ ok: true, commands: [] }) };
      },
    });

    const res = await client.beat();
    assert.equal(res.ok, true);
    assert.equal(captureCount, 0);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://hub.example.test/api/devices/heartbeat');
    assert.equal(calls[0].init.headers['X-Hub-Host-Token'], 'host-cred-placeholder');
    assert.equal(calls[0].body.kind, 'camera');
    assert.equal(calls[0].body.deviceId, 'camera-lab-1');
    assert.equal(calls[0].body.displayName, 'SJCAM Desk');
    assert.equal(calls[0].body.activeSession, null);
    assert.equal(calls[0].body.connectedHardware[0].id, '/dev/video0');
    assert.equal(calls[0].body.connectedHardware[0].mode, 'uvc');
    assert.equal(calls[0].body.connectedHardware[0].listening, false);
  });

  it('handles bind_session and capture_photo uploading JPEG and optional turn prompt', async () => {
    const calls = [];
    let captureCount = 0;
    let heartbeatIndex = 0;

    const client = createCameraDeviceClient({
      hubUrl: 'https://hub.example.test',
      hostToken: 'host-cred-placeholder',
      authHeader: 'Bearer member-demo-val',
      deviceId: 'camera-lab-2',
      source: '/dev/video0',
      captureFrame: async () => {
        captureCount += 1;
        return { buffer: VALID_JPEG, mime: 'image/jpeg', size: VALID_JPEG.length, capturedAt: '2026-12-27T10:00:00.000Z' };
      },
      fetchImpl: async (url, init) => {
        const body = JSON.parse(init.body);
        calls.push({ url, headers: init.headers, body });
        if (url.endsWith('/api/devices/heartbeat')) {
          heartbeatIndex += 1;
          if (heartbeatIndex === 1) {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                ok: true,
                commands: [
                  { id: 'c0', type: 'bind_session', payload: { sessionId: '..' } },
                  { commandId: 'c1', action: 'bind_session', payload: { sessionId: 'sess_abc123' } },
                  { commandId: 'c2', action: 'capture_photo', requestedBy: 'm_owner', payload: { prompt: 'Describe the desk.', uploadToHub: true } },
                ],
              }),
            };
          }
          return { ok: true, status: 200, json: async () => ({ ok: true, commands: [] }) };
        }
        if (url.includes('/attachments')) {
          return { ok: true, status: 200, json: async () => ({ attachmentId: 'att_1', url: '/api/attachments/m_owner/att_1' }) };
        }
        if (url.includes('/turns')) {
          return { ok: true, status: 200, json: async () => ({ turnId: 'turn_1' }) };
        }
        return { ok: false, status: 404, json: async () => ({ error: 'not found' }) };
      },
    });

    const res1 = await client.beat();
    assert.equal(res1.ok, true);
    assert.equal(res1.results[0].result.ok, false);
    assert.equal(res1.results[1].result.ok, true);
    assert.equal(res1.results[2].result.ok, true);
    assert.equal(captureCount, 1);
    assert.equal(res1.results[2].result.frameCount, 1);
    assert.equal(res1.results[2].result.attachments[0].url, '/api/attachments/m_owner/att_1');
    assert.equal(res1.results[2].result.attachments[0].mime, 'image/jpeg');
    assert.equal(res1.results[2].result.attachments[0].size, VALID_JPEG.length);

    const uploadCall = calls.find((c) => c.url.includes('/attachments'));
    assert.ok(uploadCall);
    assert.equal(uploadCall.url, 'https://hub.example.test/api/sessions/sess_abc123/attachments');
    assert.equal(uploadCall.body.memberId, 'm_owner');
    assert.equal(uploadCall.body.mime, 'image/jpeg');
    assert.equal(uploadCall.body.dataBase64, VALID_JPEG.toString('base64'));

    const turnCall = calls.find((c) => c.url.includes('/turns'));
    assert.ok(turnCall);
    assert.equal(turnCall.url, 'https://hub.example.test/api/sessions/sess_abc123/turns');
    assert.equal(turnCall.headers.Authorization, 'Bearer member-demo-val');
    assert.equal(turnCall.body.prompt, 'Describe the desk.');
    assert.equal(turnCall.body.attachments[0].attachmentId, 'att_1');

    await client.beat();
    const secondHeartbeat = calls.filter((c) => c.url.endsWith('/api/devices/heartbeat'))[1];
    assert.deepEqual(secondHeartbeat.body.activeSession, { sessionId: 'sess_abc123', alias: '' });
    assert.equal(captureCount, 1);
    const commandResults = secondHeartbeat.body.commandResults;
    assert.equal(Array.isArray(commandResults), true);
    assert.deepEqual(commandResults.map((r) => r.commandId), ['c0', 'c1', 'c2']);
    assert.equal(commandResults[0].ok, false);
    assert.equal(commandResults[0].error, 'Invalid sessionId.');
    assert.equal(commandResults[1].ok, true);
    assert.equal(commandResults[1].action, 'bind_session');
    assert.equal(commandResults[1].sessionId, 'sess_abc123');
    assert.equal(commandResults[2].action, 'capture_photo');
    assert.equal(commandResults[2].ok, true);
    assert.equal(commandResults[2].frameCount, 1);
    assert.equal(commandResults[2].sessionId, 'sess_abc123');
    assert.equal(commandResults[2].attachments[0].attachmentId, 'att_1');
    assert.equal(commandResults[2].attachments[0].url, '/api/attachments/m_owner/att_1');

    await client.beat();
    const thirdHeartbeat = calls.filter((c) => c.url.endsWith('/api/devices/heartbeat'))[2];
    assert.equal('commandResults' in thirdHeartbeat.body, false, 'acknowledged command results must not be re-sent');
  });

  it('skips /turns without member authHeader and skips capture when memberId or session is missing', async () => {
    const calls = [];
    let captureCount = 0;
    const client = createCameraDeviceClient({
      hubUrl: 'https://hub.example.test',
      hostToken: 'host-cred-placeholder',
      deviceId: 'camera-lab-3',
      defaultSessionId: 'sess_only_host',
      captureFrame: async () => {
        captureCount += 1;
        return { buffer: VALID_JPEG, mime: 'image/jpeg', size: VALID_JPEG.length, capturedAt: new Date().toISOString() };
      },
      fetchImpl: async (url, init) => {
        calls.push({ url, body: JSON.parse(init.body) });
        if (url.endsWith('/api/devices/heartbeat')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              commands: [
                { id: 'c1', action: 'capture_photo', payload: { sessionId: 'sess_only_host' } },
                { id: 'c2', action: 'capture_photo', requestedBy: 'm_owner', payload: { sessionId: 'sess_only_host', prompt: 'Hello' } },
              ],
            }),
          };
        }
        return { ok: true, status: 200, json: async () => ({ attachmentId: 'att_2' }) };
      },
    });

    const res = await client.beat();
    assert.equal(res.ok, true);
    assert.equal(res.results[0].result.ok, false, 'missing memberId must fail before capture');
    assert.equal(res.results[1].result.ok, true);
    assert.equal(res.results[1].result.turnSkipped, 'member_auth_required');
    assert.equal(captureCount, 1);
    assert.equal(calls.some((c) => c.url.includes('/turns')), false, 'must not call /turns without member auth');
  });

  it('includes stable ISO startedAt and lightweight health metadata (uptimeS, freeMemBytes, rssBytes, sourceType) in heartbeats', async () => {
    const cases = [
      { source: 'rtsp://cam.local:554/stream1', platform: 'linux', expectedSourceType: 'rtsp' },
      { source: '/dev/video0', platform: 'linux', expectedSourceType: 'uvc' },
      { source: 'Integrated Camera', platform: 'win32', expectedSourceType: 'dshow' },
      { source: '0', platform: 'darwin', expectedSourceType: 'avfoundation' },
    ];

    for (const { source, platform, expectedSourceType } of cases) {
      const payloads = [];
      const client = createCameraDeviceClient({
        hubUrl: 'https://hub.example.test',
        hostToken: 'host-cred-placeholder',
        deviceId: `camera-${expectedSourceType}`,
        source,
        platform,
        fetchImpl: async (_url, init) => {
          payloads.push(JSON.parse(init.body));
          return { ok: true, status: 200, json: async () => ({ ok: true, commands: [] }) };
        },
      });

      const r1 = await client.beat();
      const r2 = await client.beat();
      assert.equal(r1.ok, true);
      assert.equal(r2.ok, true);
      assert.equal(payloads.length, 2);

      const first = payloads[0];
      const second = payloads[1];
      assert.equal(typeof first.startedAt, 'string');
      assert.ok(Number.isFinite(Date.parse(first.startedAt)), 'startedAt must be a valid ISO timestamp');
      assert.equal(second.startedAt, first.startedAt, 'startedAt must stay stable across heartbeats');

      assert.equal(typeof first.health, 'object');
      assert.ok(first.health !== null);
      assert.equal(typeof first.health.uptimeS, 'number');
      assert.ok(first.health.uptimeS >= 0);
      assert.equal(typeof first.health.freeMemBytes, 'number');
      assert.ok(first.health.freeMemBytes >= 0);
      assert.equal(typeof first.health.rssBytes, 'number');
      assert.ok(first.health.rssBytes > 0);
      assert.equal(first.health.sourceType, expectedSourceType);
    }
  });

  it('retains capture results when the acknowledgement heartbeat fails and clears them after success', async () => {
    const heartbeats = [];
    let heartbeatIndex = 0;

    const client = createCameraDeviceClient({
      hubUrl: 'https://hub.example.test',
      hostToken: 'host-cred-placeholder',
      deviceId: 'camera-lab-retry',
      source: '/dev/video0',
      defaultSessionId: 'sess_retry',
      captureFrame: async () => ({ buffer: VALID_JPEG, mime: 'image/jpeg', size: VALID_JPEG.length, capturedAt: '2026-12-27T10:00:00.000Z' }),
      fetchImpl: async (url, init) => {
        const body = JSON.parse(init.body);
        if (url.endsWith('/api/devices/heartbeat')) {
          heartbeatIndex += 1;
          heartbeats.push(body);
          if (heartbeatIndex === 1) {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                ok: true,
                commands: [{ commandId: 'cmd_capture_retry', action: 'capture_photo', requestedBy: 'm_owner', payload: {} }],
              }),
            };
          }
          if (heartbeatIndex === 2) {
            return { ok: false, status: 503, json: async () => ({ error: 'temporarily unavailable' }) };
          }
          return { ok: true, status: 200, json: async () => ({ ok: true, commands: [] }) };
        }
        return { ok: true, status: 200, json: async () => ({ attachmentId: 'att_retry', url: '/api/attachments/m_owner/att_retry' }) };
      },
    });

    const first = await client.beat();
    assert.equal(first.ok, true);
    assert.equal(first.results[0].result.ok, true);
    assert.equal('commandResults' in heartbeats[0], false);

    const failedAck = await client.beat();
    assert.equal(failedAck.ok, false);
    assert.equal(failedAck.status, 503);
    assert.equal(heartbeats[1].commandResults.length, 1);
    assert.equal(heartbeats[1].commandResults[0].commandId, 'cmd_capture_retry');
    assert.equal(heartbeats[1].commandResults[0].attachments[0].url, '/api/attachments/m_owner/att_retry');

    const retried = await client.beat();
    assert.equal(retried.ok, true);
    assert.equal(heartbeats[2].commandResults.length, 1, 'unacknowledged results must be retried');
    assert.equal(heartbeats[2].commandResults[0].commandId, 'cmd_capture_retry');

    const cleared = await client.beat();
    assert.equal(cleared.ok, true);
    assert.equal('commandResults' in heartbeats[3], false, 'successful heartbeat must clear acknowledged results');
  });

  it('batches commandResults to at most 8 per heartbeat and flushes immediately when running via start()', async () => {
    const heartbeats = [];
    let beatIndex = 0;
    const tenCommands = Array.from({ length: 10 }, (_, i) => ({
      commandId: `cmd_batch_${i}`,
      action: 'bind_session',
      payload: { sessionId: `sess_${i}` },
    }));
    const client = createCameraDeviceClient({
      hubUrl: 'https://hub.example.test',
      hostToken: 'host-cred-placeholder',
      deviceId: 'camera-lab-batch',
      source: '/dev/video0',
      intervalMs: 60_000,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init.body);
        heartbeats.push(body);
        beatIndex += 1;
        if (beatIndex === 1) {
          return { ok: true, status: 200, json: async () => ({ ok: true, commands: tenCommands }) };
        }
        return { ok: true, status: 200, json: async () => ({ ok: true, commands: [] }) };
      },
    });

    client.start();
    try {
      const deadline = Date.now() + 2000;
      while (heartbeats.length < 2 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(heartbeats.length >= 2, true, 'start() must immediately flush commandResults without waiting for 60s interval');
      assert.equal(heartbeats[1].commandResults.length, 8, 'each heartbeat must cap commandResults to 8 (matching Hub sanitizer)');
      assert.equal(heartbeats[1].commandResults[0].commandId, 'cmd_batch_0');
      assert.equal(heartbeats[1].commandResults[7].commandId, 'cmd_batch_7');

      await client.beat();
      assert.equal(heartbeats[2].commandResults.length, 2, 'remaining 2 commandResults must be sent on the next beat');
      assert.deepEqual(heartbeats[2].commandResults.map((r) => r.commandId), ['cmd_batch_8', 'cmd_batch_9']);
    } finally {
      client.stop();
    }
  });
});

describe('standalone camera-device process', () => {
  it('keeps heartbeating across intervals instead of exiting after the first beat', async () => {
    let beats = 0;
    const server = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/api/devices/heartbeat') {
        beats += 1;
        req.resume();
        req.on('end', () => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, commands: [] }));
        });
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const env = {
      ...process.env,
      HUB_URL: `http://127.0.0.1:${address.port}`,
      HUB_HOST_TOKEN: 'host-token-placeholder',
      CAMERA_DEVICE_ID: 'camera-process-test',
      CAMERA_SOURCE: '/dev/video0',
      CAMERA_POLL_INTERVAL_MS: '1000',
    };
    for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) delete env[key];
    env.NO_PROXY = '127.0.0.1,localhost';

    const child = spawn(process.execPath, [path.join(ADAPTER_DIR, 'src', 'index.mjs')], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    let exited = false;
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    child.on('exit', () => { exited = true; });

    try {
      const deadline = Date.now() + 8000;
      while (beats < 2 && !exited && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      assert.equal(beats >= 2, true, `expected at least two heartbeats, got ${beats}; child output: ${output}`);
      assert.equal(exited, false, `camera process exited after ${beats} heartbeat(s); child output: ${output}`);
    } finally {
      child.kill('SIGTERM');
      await new Promise((resolve) => {
        let finished = false;
        let timer = null;
        const finish = () => {
          if (finished) return;
          finished = true;
          if (timer) clearTimeout(timer);
          resolve();
        };
        timer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch { /* already gone */ }
          finish();
        }, 2000);
        if (exited) finish();
        else child.once('exit', finish);
      });
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('install-ubuntu-systemd.sh', () => {
  const bash = process.platform === 'win32' ? path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'bin', 'bash.exe') : 'bash';
  it('isolates instance configuration and preserves it on reinstall', {
    skip: process.platform === 'win32' && !fs.existsSync(bash),
  }, () => {
    const script = `
      set -eu
      HOME="$(mktemp -d)"
      export HOME USER=fixture
      cleanup() {
        rm -f "$HOME"/.web-agent-hub/camera-device{,-phone}.env "$HOME"/calls
        rm -f "$HOME"/.config/systemd/user/camera-device{,-phone}.service
        rmdir "$HOME"/.web-agent-hub "$HOME"/.config/systemd/user "$HOME"/.config/systemd "$HOME"/.config "$HOME"
      }
      trap cleanup EXIT
      systemctl() { echo "$*" >> "$HOME/calls"; }
      export -f systemctl
      install() { bash scripts/install-ubuntu-systemd.sh "$@"; }
      install --hub-url https://hub.test --host-token fixture
      base="$HOME/.web-agent-hub/camera-device"
      original="$(cat "$base.env")"
      install --instance phone --source rtsp://cam:private@phone.test/live --stream-port 18793
      phone="$(cat "$base-phone.env")"
      install --instance phone
      test "$original" = "$(cat "$base.env")"
      test "$phone" = "$(cat "$base-phone.env")"
      grep -q '^CAMERA_STREAM_PORT=18793$' "$base-phone.env"
      grep -q '^CAMERA_STREAM_PORT=18792$' "$base.env"
      for key in CAMERA_DEVICE_ID CAMERA_STREAM_TOKEN; do
        test "$(grep "^$key=" "$base.env")" != "$(grep "^$key=" "$base-phone.env")"
      done
      grep -q 'enable --now camera-device-phone.service' "$HOME/calls"
      grep -q 'EnvironmentFile=.*camera-device-phone.env' "$HOME/.config/systemd/user/camera-device-phone.service"
      if install --instance ../invalid || install --stream-port 65536 || install --stream-port 0; then exit 1; fi
    `;
    // Git Bash emulates each fork; several installs can exceed 30s during parallel Windows verification.
    const result = spawnSync(bash, ['-c', script], {
      cwd: ADAPTER_DIR, encoding: 'utf8', timeout: process.platform === 'win32' ? 120_000 : 30_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout + result.stderr, /private/);
  });

  it('uses LF line endings and puts ffmpeg locations on the service PATH', () => {
    const script = fs.readFileSync(path.join(ADAPTER_DIR, 'scripts', 'install-ubuntu-systemd.sh'), 'utf8');
    assert.equal(script.includes('\r'), false, 'installer must use LF line endings');
    assert.match(script, /Environment=PATH=.*%h\/\.local\/bin/);
  });
});

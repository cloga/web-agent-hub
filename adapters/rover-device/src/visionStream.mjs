import { spawn } from 'node:child_process';
import { WIDTH, HEIGHT } from './visionCalibration.mjs';

const maxJpeg = 8 * 1024 * 1024;
const frameBytes = WIDTH * HEIGHT * 3;

function decoder({ frame, stop }, signal) {
  // mpjpeg honors Slice 1's Content-Length, so a complete frame need not wait for the next SOI.
  const child = spawn('ffmpeg', [
    '-loglevel', 'error', '-xerror', '-probesize', '32', '-analyzeduration', '1', '-threads', '1',
    '-f', 'mpjpeg', '-i', 'pipe:0', '-vf', `scale=${WIDTH}:${HEIGHT}`,
    '-threads', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-flush_packets', '1', 'pipe:1',
  ], {
    stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
  });
  const timestamps = [];
  const failed = () => { if (!signal.aborted) stop('decoder_estop'); };
  child.on('error', failed);
  child.stdin.on('error', failed);
  child.stdout.on('error', failed);
  child.once('close', failed);
  signal.addEventListener('abort', () => child.kill(), { once: true });
  let buffer = Buffer.alloc(0);
  child.stdout.on('data', chunk => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= frameBytes) {
      if (!timestamps.length) return failed();
      frame({ rgb: buffer.subarray(0, frameBytes), timestamp: timestamps.shift() });
      buffer = buffer.subarray(frameBytes);
    }
  });
  return (part, timestamp) => {
    if (timestamps.length >= 2) return failed();
    timestamps.push(timestamp);
    child.stdin.write(part);
  };
}

export async function consumeCamera({ cameraPort, cameraToken, decodeJpeg }, controller, signal) {
  try {
    const response = await fetch(`http://127.0.0.1:${cameraPort}/stream.mjpeg`, {
      signal, redirect: 'error', headers: { Authorization: `Bearer ${cameraToken}` },
    });
    if (response.status === 401 || response.status === 403) return controller.stop('camera_auth_estop');
    if (!response.ok || response.headers.get('content-type') !== 'multipart/x-mixed-replace; boundary=frame') {
      return controller.stop('stream_estop');
    }
    if (signal.aborted) return;
    const send = decodeJpeg ? null : decoder(controller, signal);
    let bytes = Buffer.alloc(0), timestamp, first = true;
    for await (const chunk of response.body) {
      const received = performance.now();
      if (!bytes.length) timestamp = received;
      bytes = Buffer.concat([bytes, chunk]);
      while (bytes.length) {
        const boundary = bytes.indexOf('\r\n\r\n');
        if (boundary > 256 || (boundary < 0 && bytes.length > 256)) throw new Error('Invalid part');
        if (boundary < 0) break;
        const header = bytes.toString('latin1', 0, boundary);
        const match = /^--frame\r\nContent-Type: image\/jpeg\r\nContent-Length: (\d+)$/.exec(header);
        const size = Number(match?.[1]);
        if (!(size > 4 && size <= maxJpeg)) throw new Error('Invalid JPEG size');
        const end = boundary + 4 + size;
        if (bytes.length < end + 2) break;
        const jpeg = bytes.subarray(boundary + 4, end);
        if (jpeg.readUInt16BE() !== 0xffd8 || jpeg.readUInt16BE(size - 2) !== 0xffd9
          || bytes.readUInt16BE(end) !== 0x0d0a) throw new Error('Invalid JPEG part');
        // Slice 1 can immediately replay a cached snapshot up to three seconds old.
        if (!first) {
          if (decodeJpeg) controller.frame({ rgb: decodeJpeg(jpeg), timestamp });
          else send(bytes.subarray(0, end + 2), timestamp);
        }
        first = false;
        bytes = bytes.subarray(end + 2);
        timestamp = received;
      }
    }
    if (!signal.aborted) return controller.stop('stream_estop');
  } catch {
    if (!signal.aborted) return controller.stop('stream_estop');
  }
}

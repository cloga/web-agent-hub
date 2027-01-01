import { createHash, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { loadCalibration, saveCalibration } from './visionCalibration.mjs';
import { createVisionController } from './visionController.mjs';
import { consumeCamera } from './visionStream.mjs';
import { createWaveshareRoverClient } from './waveshare.mjs';

const digest = value => createHash('sha256').update(value).digest();
const validToken = value => typeof value === 'string' && /^\S+$/.test(value);
const validPort = port => Number.isInteger(port) && port >= 1 && port <= 65535;

function stopServer(token, stop) {
  const expected = digest(token);
  return createServer({ headersTimeout: 2000, requestTimeout: 3000 }, (req, res) => {
    res.setHeader('Connection', 'close');
    if (req.url !== '/stop') return res.writeHead(404).end();
    if (req.method !== 'POST') return res.writeHead(405, { Allow: 'POST' }).end();
    const match = /^Bearer (\S+)$/i.exec(req.headers.authorization || '');
    if (!match || req.headersDistinct.authorization.length !== 1 || !timingSafeEqual(expected, digest(match[1]))) {
      return res.writeHead(401, { 'WWW-Authenticate': 'Bearer' }).end();
    }
    stop();
    res.writeHead(202).end();
  });
}

export async function runVision({
  calibration, goal, dryRun = true, baseUrl, stopToken, stopPort = 18793,
  cameraPort = 18792, cameraToken, decodeJpeg, onDecision,
}) {
  if (!validPort(cameraPort) || !validToken(cameraToken)) throw new Error('Invalid camera configuration');
  if (!dryRun && (!validToken(stopToken) || stopToken === cameraToken || (stopPort !== 0 && !validPort(stopPort)))) {
    throw new Error('Invalid local stop configuration');
  }
  const rover = dryRun ? undefined : createWaveshareRoverClient({
    baseUrl, protocol: 't13', invertTurn: false, // Keep the closed loop's calibrated angular response.
    fetchImpl: (url, options) => fetch(url, {
      ...options, redirect: 'error', signal: AbortSignal.any([options.signal, AbortSignal.timeout(160)]),
    }),
  });
  const controller = createVisionController({ calibration, goal, rover, dryRun, onDecision });
  const cancel = new AbortController();
  const server = dryRun ? null : stopServer(stopToken, controller.stop);
  const interrupt = () => controller.stop();
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  const done = controller.done.finally(() => {
    cancel.abort();
    server?.close();
    server?.closeAllConnections();
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
  });
  if (server) {
    try {
      server.listen(stopPort, '127.0.0.1');
      await once(server, 'listening');
      server.on('error', () => controller.stop('stop_listener_estop'));
      await rover.stop();
    } catch {
      await controller.stop('startup_estop');
    }
  }
  if (controller.state === 'running') {
    void consumeCamera({ cameraPort, cameraToken, decodeJpeg }, controller, cancel.signal);
  }
  return { done, stop: controller.stop, stopPort: server?.address()?.port };
}

export async function main(args, env = process.env) {
  const [mode, a, b] = args;
  if (mode === '--calibrate' && args.length === 2) {
    await saveCalibration(JSON.parse(await readFile(a, 'utf8')), env.ROVER_VISION_FILE);
    return;
  }
  if (!['--run', '--dry-run'].includes(mode) || args.length !== 3 || !a.trim() || !b.trim()) {
    throw new Error('Expected --calibrate INPUT.json | --dry-run X Y | --run X Y');
  }
  const dryRun = mode === '--dry-run';
  const stopPort = Number(env.ROVER_STOP_PORT ?? 18793);
  if (!dryRun && !validPort(stopPort)) throw new Error('Invalid ROVER_STOP_PORT');
  const loop = await runVision({
    calibration: await loadCalibration(env.ROVER_VISION_FILE), goal: [Number(a), Number(b)], dryRun,
    baseUrl: env.ROVER_BASE_URL, cameraToken: env.CAMERA_STREAM_TOKEN, stopToken: env.ROVER_STOP_TOKEN,
    cameraPort: Number(env.CAMERA_STREAM_PORT ?? 18792), stopPort,
    onDecision: dryRun ? event => console.log(JSON.stringify(event)) : undefined,
  });
  const result = await loop.done;
  console.log(JSON.stringify(result));
  if (result.state === 'estop_latched') process.exitCode = 1;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main(process.argv.slice(2)).catch(() => {
    console.error('Vision startup failed. Check calibration, local settings and --calibrate INPUT.json | --dry-run X Y | --run X Y.');
    process.exitCode = 1;
  });
}

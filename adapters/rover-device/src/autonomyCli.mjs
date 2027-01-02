import { createHash, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { networkInterfaces } from 'node:os';
import { pathToFileURL } from 'node:url';
import { createAutonomyController } from './autonomyControl.mjs';
import { replayFrames, runSimulation } from './autonomyReplay.mjs';
import { consumeCamera } from './visionStream.mjs';
import { createWaveshareRoverClient } from './waveshare.mjs';

const validToken = value => typeof value === 'string' && /^\S+$/.test(value);
const validPort = port => Number.isInteger(port) && port >= 1 && port <= 65535;
const digest = value => createHash('sha256').update(value).digest();

function createStopListener(token, stop) {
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

export async function runAutonomy({
  mode, config, dryRun = true, baseUrl, cameraToken, cameraPort = 18792, stopToken, stopPort = 18793,
  onDecision, decodeJpeg,
}) {
  if (!validToken(cameraToken) || !validPort(cameraPort)) throw new Error('Invalid camera configuration');
  if (!dryRun && (!validToken(stopToken) || stopToken === cameraToken || (stopPort !== 0 && !validPort(stopPort)))) {
    throw new Error('Invalid stop configuration');
  }
  const rover = dryRun ? undefined : createWaveshareRoverClient({
    baseUrl, protocol: 't13', invertTurn: false,
    fetchImpl: (url, options) => fetch(url, {
      ...options, signal: AbortSignal.any([options.signal, AbortSignal.timeout(160)]),
    }),
  });
  const controller = createAutonomyController({ mode, config, dryRun, rover, onDecision });
  const cancel = new AbortController();
  const server = dryRun ? null : createStopListener(stopToken, controller.stop);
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
      const loopback = Object.values(networkInterfaces()).flat().find(n => n.internal && n.family === 'IPv4');
      if (!loopback) throw new Error('Missing loopback interface');
      server.listen(stopPort, loopback.address);
      await once(server, 'listening');
      server.on('error', () => controller.stop('stop_listener_estop'));
      await rover.stop();
    } catch {
      await controller.stop('startup_estop');
    }
  }
  if (controller.state === 'running') {
    void consumeCamera({ cameraToken, cameraPort, decodeJpeg }, controller, cancel.signal);
  }
  return { done, stop: controller.stop, stopPort: server?.address()?.port };
}

export async function main(args, env = process.env) {
  const [action, mode, goal, path] = args;
  const offline = action === '--replay';
  if (!['--simulate', '--replay', '--dry-run', '--run'].includes(action)
    || args.length !== (offline ? 4 : 3) || !Number.isFinite(Number(goal))) {
    throw new Error('Expected action, mode, numeric goal and optional replay file');
  }
  const config = mode === 'turn' ? { turnDeg: Number(goal) } : { distanceM: Number(goal) };
  if (action === '--simulate') return runSimulation({ mode, config });
  if (offline) {
    const data = JSON.parse(await readFile(path, 'utf8'));
    const frames = data.map(({ timestamp, telemetry, rgb }) => ({ timestamp, telemetry, rgb: Buffer.from(rgb, 'base64') }));
    return replayFrames({ mode, config, frames });
  }
  const dryRun = action === '--dry-run';
  const stopPort = Number(env.ROVER_STOP_PORT ?? 18793);
  if (!dryRun && !validPort(stopPort)) throw new Error('Invalid stop port');
  const loop = await runAutonomy({
    mode, config, dryRun, baseUrl: env.ROVER_BASE_URL, cameraToken: env.CAMERA_STREAM_TOKEN,
    cameraPort: Number(env.CAMERA_STREAM_PORT ?? 18792), stopToken: env.ROVER_STOP_TOKEN,
    stopPort,
    onDecision: dryRun ? decision => console.log(JSON.stringify(decision)) : undefined,
  });
  return loop.done;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main(process.argv.slice(2)).then(result => {
    const { decisions, ...summary } = result;
    console.log(JSON.stringify(summary));
    if (summary.state !== 'arrived') process.exitCode = 1;
  }).catch(() => {
    console.error('Autonomy failed. Check local settings and action, mode, goal and optional replay file.');
    process.exitCode = 1;
  });
}

#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import zlib from 'node:zlib';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_GATEWAY_DIR = path.resolve(__dirname, '..');
const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

export const GATEWAY_BUNDLE_FILES = Object.freeze([
  'package.json',
  'src/ambientGate.mjs',
  'src/asrCircuitBreaker.mjs',
  'src/asrTelemetry.mjs',
  'src/audioCodec.mjs',
  'src/audioFocus.mjs',
  'src/audioFrontend.mjs',
  'src/cameraStream.mjs',
  'src/capabilityUsageTracker.mjs',
  'src/continuationWatch.mjs',
  'src/controlSpeak.mjs',
  'src/deviceHealth.mjs',
  'src/deviceMcpClient.mjs',
  'src/deviceSpeaker.mjs',
  'src/directSpeech.mjs',
  'src/downlinkBuffer.mjs',
  'src/e2eTelemetry.mjs',
  'src/firmwareCache.mjs',
  'src/gateway.mjs',
  'src/gatewayAsrTurn.mjs',
  'src/homeworkBridge.mjs',
  'src/homeworkWiring.mjs',
  'src/httpHelpers.mjs',
  'src/httpSecurity.mjs',
  'src/hubClient.mjs',
  'src/hubDeviceSync.mjs',
  'src/hubPubSub.mjs',
  'src/index.mjs',
  'src/lanPresence.mjs',
  'src/logRing.mjs',
  'src/mcpServer.mjs',
  'src/musicPlayer.mjs',
  'src/networkAlert.mjs',
  'src/onnxPosture.mjs',
  'src/onnxVoiceprint.mjs',
  'src/pipelineMode.mjs',
  'src/playbackBargeIn.mjs',
  'src/protocol.mjs',
  'src/sessionRouter.mjs',
  'src/smartSpeakerCommands.mjs',
  'src/speakerGaze.mjs',
  'src/speakerProfile.mjs',
  'src/speakerVolume.mjs',
  'src/speech.mjs',
  'src/speechErrors.mjs',
  'src/speechTokenManager.mjs',
  'src/speedPresets.mjs',
  'src/spokenFilter.mjs',
  'src/stageHomeworkFragment.mjs',
  'src/stageHub.mjs',
  'src/stagePage.mjs',
  'src/streamingAsr.mjs',
  'src/streamingAsrUplink.mjs',
  'src/streamingDenoise.mjs',
  'src/streamingSpeaker.mjs',
  'src/streamingTtsPipe.mjs',
  'src/supervisor.mjs',
  'src/supervisorDrain.mjs',
  'src/supervisorProxy.mjs',
  'src/thinkingCue.mjs',
  'src/turnTrace.mjs',
  'src/vad.mjs',
  'src/visionBuffer.mjs',
  'src/voiceCommands.mjs',
  'src/voiceprintAdaptive.mjs',
  'src/volcengineEndpoints.mjs',
  'src/volcengineStreamingAsr.mjs',
  'src/volcengineTts3Ws.mjs',
  'src/werewolfBridge.mjs',
  'src/werewolfClient.mjs',
  'src/werewolfHelpers.mjs',
  'src/wsServer.mjs',
]);

function resolveGatewayDir(repoRoot = DEFAULT_REPO_ROOT) {
  const nested = path.join(repoRoot, 'adapters', 'stackchan-gateway');
  if (fs.existsSync(path.join(nested, 'package.json'))) return nested;
  if (fs.existsSync(path.join(repoRoot, 'package.json'))) return repoRoot;
  return DEFAULT_GATEWAY_DIR;
}

export function buildGatewayBundle(repoRoot = DEFAULT_REPO_ROOT) {
  const gatewayDir = resolveGatewayDir(repoRoot);
  const sortedFiles = [...GATEWAY_BUNDLE_FILES].sort();
  const files = {};

  for (const relPath of sortedFiles) {
    const absPath = path.join(gatewayDir, relPath);
    const content = fs.readFileSync(absPath, 'utf8').replace(/\r\n/g, '\n');
    files[relPath] = content;
  }

  const pkg = JSON.parse(files['package.json']);
  const version = String(pkg.version || '0.1.0').trim();
  const payload = {
    format: 'web-agent-hub-stackchan-gateway-bundle-v1',
    version,
    entry: 'src/index.mjs',
    files,
  };

  const raw = Buffer.from(JSON.stringify(payload), 'utf8');
  const buffer = zlib.gzipSync(raw, { level: 9 });
  buffer[9] = 0x03; // Canonical RFC 1952 OS byte for cross-OS determinism.
  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');

  return {
    version,
    sha256,
    bytes: buffer.length,
    buffer,
    fileCount: sortedFiles.length,
  };
}

function parseOutDir(argv) {
  const idx = argv.indexOf('--out');
  if (idx >= 0 && argv[idx + 1]) return path.resolve(argv[idx + 1]);
  return path.join(DEFAULT_GATEWAY_DIR, 'dist-release');
}

function main(argv = process.argv.slice(2)) {
  const outDir = parseOutDir(argv);
  const bundle = buildGatewayBundle(DEFAULT_REPO_ROOT);
  const manifest = {
    version: bundle.version,
    sha256: bundle.sha256,
    bytes: bundle.bytes,
    bundleUrl: 'bundle.bin',
    generatedAt: new Date().toISOString(),
  };

  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'bundle.bin'), bundle.buffer);
  fs.writeFileSync(path.join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  console.log(`[stackchan-gateway] built release v${bundle.version} (${bundle.bytes} bytes, sha256=${bundle.sha256.slice(0, 12)}) -> ${outDir}`);
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main();
}

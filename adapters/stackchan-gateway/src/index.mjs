import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createStackChanGateway } from './gateway.mjs';
import { createSpeechProvider } from './speech.mjs';
import { createHubClient } from './hubClient.mjs';
import { createHubDeviceSync } from './hubDeviceSync.mjs';
import { createStackChanMcpServer, createHttpControlClient } from './mcpServer.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function readPackageVersion(fallback = '0.1.0') {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'package.json'), 'utf8'));
    return String(pkg.version || fallback).trim() || fallback;
  } catch {
    return fallback;
  }
}

function parseJsonEnv(raw, fallback = {}) {
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
}

export function loadConfigFromEnv(env = process.env) {
  const defaultStateFile = path.join(os.homedir(), '.web-agent-hub', 'stackchan-session.json');
  const azureSpeechKey = env.AZURE_SPEECH_KEY || '';
  const hubUrl = env.HUB_URL || '';
  const explicitSpeechProvider = String(env.STACKCHAN_SPEECH_PROVIDER || '').trim();
  const speechProvider = explicitSpeechProvider || (hubUrl && !azureSpeechKey ? 'hub' : 'azure');
  const port = Number(env.STACKCHAN_PORT || env.PORT || 18790);
  return {
    host: env.STACKCHAN_HOST || '127.0.0.1',
    port,
    deviceToken: env.STACKCHAN_DEVICE_TOKEN || '',
    controlToken: env.STACKCHAN_CONTROL_TOKEN || '',
    otaToken: env.STACKCHAN_OTA_TOKEN || '',
    allowedDeviceMacs: env.STACKCHAN_ALLOWED_MACS || '',
    publicBaseUrl: env.STACKCHAN_PUBLIC_URL || '',
    firmwareVersion: env.STACKCHAN_FIRMWARE_VERSION || '',
    firmwareUrl: env.STACKCHAN_FIRMWARE_URL || '',
    firmwareForce: String(env.STACKCHAN_FIRMWARE_FORCE || '').trim().toLowerCase() === 'true' || String(env.STACKCHAN_FIRMWARE_FORCE || '').trim() === '1',
    controlUrl: env.STACKCHAN_CONTROL_URL || `http://127.0.0.1:${port}`,
    deviceId: env.STACKCHAN_DEVICE_ID || '',
    displayName: env.STACKCHAN_DISPLAY_NAME || '',
    lanUrl: env.STACKCHAN_LAN_URL || '',
    bundleSha: env.STACKCHAN_BUNDLE_SHA || '',
    updateStatus: parseJsonEnv(env.STACKCHAN_UPDATE_STATUS, null),
    hubSyncIntervalMs: Number(env.STACKCHAN_HUB_SYNC_INTERVAL_MS || 5000),
    defaultSessionId: env.STACKCHAN_DEFAULT_SESSION_ID || '',
    sessionAliases: parseJsonEnv(env.STACKCHAN_SESSION_ALIASES, {}),
    sessionStateFile: env.STACKCHAN_SESSION_STATE_FILE || defaultStateFile,
    stageMediaDir: env.STACKCHAN_MEDIA_DIR || '',
    pipelineMode: env.STACKCHAN_PIPELINE_MODE || 'agent',
    vad: {
      ...(env.STACKCHAN_VAD_SILENCE_MS ? { silenceDurationMs: Number(env.STACKCHAN_VAD_SILENCE_MS) } : {}),
      ...(env.STACKCHAN_VAD_RMS_THRESHOLD ? { speechRmsThreshold: Number(env.STACKCHAN_VAD_RMS_THRESHOLD) } : {}),
      ...(env.STACKCHAN_VAD_MAX_UTTERANCE_MS ? { maxUtteranceMs: Number(env.STACKCHAN_VAD_MAX_UTTERANCE_MS) } : {}),
      ...(env.STACKCHAN_VAD_NO_SPEECH_MS ? { noSpeechTimeoutMs: Number(env.STACKCHAN_VAD_NO_SPEECH_MS) } : {}),
      ...(env.STACKCHAN_VAD_INACTIVITY_MS ? { inactivityTimeoutMs: Number(env.STACKCHAN_VAD_INACTIVITY_MS) } : {}),
    },
    speechProvider,
    hubSpeechProvider: env.STACKCHAN_HUB_SPEECH_PROVIDER || 'auto',
    azureSpeechKey,
    azureSpeechRegion: env.AZURE_SPEECH_REGION || '',
    azureSpeechVoice: env.AZURE_SPEECH_VOICE || 'zh-CN-XiaoxiaoNeural',
    azureSpeechLanguage: env.AZURE_SPEECH_LANGUAGE || 'zh-CN',
    hubUrl,
    hubAuthHeader: env.HUB_AUTH_HEADER || '',
    hubHostToken: env.HUB_HOST_TOKEN || '',
  };
}

export async function runCli(argv = process.argv.slice(2), env = process.env) {
  const config = loadConfigFromEnv(env);
  const mcpMode = argv.includes('--mcp');

  if (mcpMode) {
    const client = createHttpControlClient({
      baseUrl: config.controlUrl,
      controlToken: config.controlToken,
    });
    const server = createStackChanMcpServer({ client });
    server.start();
    const shutdown = () => {
      server.stop();
      process.exit(0);
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
    return { mode: 'mcp', server };
  }

  const speechProvider = createSpeechProvider({
    provider: config.speechProvider,
    key: config.azureSpeechKey,
    region: config.azureSpeechRegion,
    ttsVoice: config.speechProvider === 'hub' ? String(env.AZURE_SPEECH_VOICE || '').trim() : config.azureSpeechVoice,
    sttLanguage: config.azureSpeechLanguage,
    hubUrl: config.hubUrl,
    authHeader: config.hubAuthHeader,
    hostToken: config.hubHostToken,
    speechProvider: config.hubSpeechProvider,
  });

  const hubClient = createHubClient({
    hubUrl: config.hubUrl,
    authHeader: config.hubAuthHeader,
    hostToken: config.hubHostToken,
  });

  const version = readPackageVersion();
  const gateway = createStackChanGateway({
    host: config.host,
    port: config.port,
    deviceToken: config.deviceToken,
    controlToken: config.controlToken,
    otaToken: config.otaToken,
    allowedDeviceMacs: config.allowedDeviceMacs,
    publicBaseUrl: config.publicBaseUrl,
    firmwareVersion: config.firmwareVersion,
    firmwareUrl: config.firmwareUrl,
    firmwareForce: config.firmwareForce,
    defaultSessionId: config.defaultSessionId,
    sessionAliases: config.sessionAliases,
    sessionStateFile: config.sessionStateFile,
    stageMediaDir: config.stageMediaDir,
    pipelineMode: config.pipelineMode,
    vad: config.vad,
    hubUrl: config.hubUrl,
    authHeader: config.hubAuthHeader,
    hostToken: config.hubHostToken,
    lanUrl: config.lanUrl,
    version,
    updateStatus: config.updateStatus,
    speechProvider,
    hubClient,
  });

  const addr = await gateway.start();
  const bindHost = typeof addr === 'object' && addr ? addr.address : config.host;
  const bindPort = typeof addr === 'object' && addr ? addr.port : config.port;
  const resolvedLanUrl = config.lanUrl || `http://${bindHost}:${bindPort}`;

  const deviceSync = createHubDeviceSync({
    hubUrl: config.hubUrl,
    hostToken: config.hubHostToken,
    deviceId: config.deviceId,
    displayName: config.displayName,
    version,
    bundleSha: config.bundleSha,
    lanUrl: resolvedLanUrl,
    gateway,
    intervalMs: config.hubSyncIntervalMs,
  });
  if (deviceSync.configured) {
    deviceSync.start();
  }

  console.log(`[stackchan-gateway] listening on http://${bindHost}:${bindPort} (ws: /ws, /stackChan/ws, /stage/ws; stage: /stage; ota: /xiaozhi/ota/)`);

  const shutdown = async () => {
    console.log('[stackchan-gateway] shutting down...');
    deviceSync.stop();
    await gateway.stop();
    process.exit(0);
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  return { mode: 'gateway', gateway, deviceSync };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  runCli().catch((err) => {
    console.error(`[stackchan-gateway] fatal: ${err?.message || err}`);
    process.exit(1);
  });
}

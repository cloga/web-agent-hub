import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createStackChanGateway } from './gateway.mjs';
import { createSpeechProvider } from './speech.mjs';
import { createHubClient } from './hubClient.mjs';
import { createStackChanMcpServer, createHttpControlClient } from './mcpServer.mjs';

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
  return {
    host: env.STACKCHAN_HOST || '127.0.0.1',
    port: Number(env.STACKCHAN_PORT || 18790),
    deviceToken: env.STACKCHAN_DEVICE_TOKEN || '',
    controlToken: env.STACKCHAN_CONTROL_TOKEN || '',
    controlUrl: env.STACKCHAN_CONTROL_URL || `http://127.0.0.1:${env.STACKCHAN_PORT || 18790}`,
    defaultSessionId: env.STACKCHAN_DEFAULT_SESSION_ID || '',
    sessionAliases: parseJsonEnv(env.STACKCHAN_SESSION_ALIASES, {}),
    sessionStateFile: env.STACKCHAN_SESSION_STATE_FILE || defaultStateFile,
    stageMediaDir: env.STACKCHAN_MEDIA_DIR || '',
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

  const gateway = createStackChanGateway({
    host: config.host,
    port: config.port,
    deviceToken: config.deviceToken,
    controlToken: config.controlToken,
    defaultSessionId: config.defaultSessionId,
    sessionAliases: config.sessionAliases,
    sessionStateFile: config.sessionStateFile,
    stageMediaDir: config.stageMediaDir,
    hubUrl: config.hubUrl,
    authHeader: config.hubAuthHeader,
    hostToken: config.hubHostToken,
    speechProvider,
    hubClient,
  });

  const addr = await gateway.start();
  const bindHost = typeof addr === 'object' && addr ? addr.address : config.host;
  const bindPort = typeof addr === 'object' && addr ? addr.port : config.port;
  console.log(`[stackchan-gateway] listening on http://${bindHost}:${bindPort} (ws: /ws, /stackChan/ws, /stage/ws; stage: /stage)`);

  const shutdown = async () => {
    console.log('[stackchan-gateway] shutting down...');
    await gateway.stop();
    process.exit(0);
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  return { mode: 'gateway', gateway };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  runCli().catch((err) => {
    console.error(`[stackchan-gateway] fatal: ${err?.message || err}`);
    process.exit(1);
  });
}

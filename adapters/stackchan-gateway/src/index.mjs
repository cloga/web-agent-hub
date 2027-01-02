import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createStackChanGateway } from './gateway.mjs';
import { buildHubFirmwareManifestUrl, createFirmwareCache, DEFAULT_FIRMWARE_MANIFEST_URL } from './firmwareCache.mjs';
import { createSpeechProvider } from './speech.mjs';
import { createHubClient, resolveTurnLeaseConfig, resolveVoiceBgHandoffMs } from './hubClient.mjs';
import { resolveSlowProgressCueMs, resolveToolWaitCueMs } from './thinkingCue.mjs';
import { createHubDeviceSync, resolveGatewayDeviceId } from './hubDeviceSync.mjs';
import { createStackChanMcpServer, createHttpControlClient } from './mcpServer.mjs';
import { createRollingStatusController, forwardControlToDrainingChild } from './supervisorDrain.mjs';
import { resolveGatewayLivenessOptions } from './wsLiveness.mjs';
import { resolvePendingTurnOptions } from './pendingTurnRecovery.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function readPackageVersion(fallback = '0.1.1') {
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

function isLoopbackHost(host) {
  const h = String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return !h || h === '127.0.0.1' || h === 'localhost' || h === '::1';
}

function isWildcardBindHost(host) {
  const h = String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return h === '0.0.0.0' || h === '::';
}

export function detectLanUrl({ port = 18790, networkInterfaces = os.networkInterfaces } = {}) {
  let ifaces;
  try { ifaces = networkInterfaces(); } catch { return ''; }
  if (!ifaces || typeof ifaces !== 'object') return '';
  const candidates = [];
  for (const [name, addrs] of Object.entries(ifaces)) {
    if (!Array.isArray(addrs)) continue;
    const isVirtual = /^(?:docker|br-|veth|lo|tun|tap|utun|tailscale|wg|wsl|vEthernet)/i.test(name);
    for (const info of addrs) {
      if (!info || info.internal || (info.family !== 'IPv4' && info.family !== 4)) continue;
      const ip = String(info.address || '').trim();
      if (!ip || ip.startsWith('127.') || ip.startsWith('169.254.')) continue;
      let rank = 50;
      if (ip.startsWith('192.168.')) rank = 10;
      else if (ip.startsWith('10.')) rank = 20;
      else if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(ip)) rank = ip.startsWith('172.17.') ? 40 : 30;
      else continue;
      if (isVirtual) rank += 30;
      candidates.push({ ip, rank });
    }
  }
  candidates.sort((a, b) => a.rank - b.rank || a.ip.localeCompare(b.ip));
  return candidates.length > 0 ? `http://${candidates[0].ip}:${port}` : '';
}

function isPrivateLanUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  try {
    const u = new URL(rawUrl.trim());
    const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (!h || h === 'localhost' || h.startsWith('127.') || h === '::1' || h === '0.0.0.0') return false;
    if (h.endsWith('.local') || h.endsWith('.lan') || h.endsWith('.home.arpa')) return true;
    const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (!m) return false;
    const [a, b] = [Number(m[1]), Number(m[2])];
    return a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
  } catch {
    return false;
  }
}

export function loadConfigFromEnv(env = process.env, { networkInterfaces = os.networkInterfaces } = {}) {
  const defaultStateFile = path.join(os.homedir(), '.web-agent-hub', 'stackchan-session.json');
  const defaultE2eTelemetryFile = path.join(os.homedir(), '.web-agent-hub', 'stackchan-e2e-telemetry.jsonl');
  const defaultTurnTraceFile = path.join(os.homedir(), '.web-agent-hub', 'stackchan-turn-trace.jsonl');
  const defaultAsrTelemetryFile = path.join(os.homedir(), '.web-agent-hub', 'stackchan-asr-telemetry.jsonl');
  const defaultAudioDiagDir = path.join(os.homedir(), '.web-agent-hub', 'stackchan-audio-diag');
  const defaultDeviceHealthFile = path.join(os.homedir(), '.web-agent-hub', 'stackchan-device-health.jsonl');
  const defaultVoiceprintFile = path.join(os.homedir(), '.web-agent-hub', 'stackchan-voiceprints.json');
  const rawAsrFile = env.STACKCHAN_ASR_TELEMETRY_FILE;
  const asrTelemetryFile = rawAsrFile === undefined
    ? defaultAsrTelemetryFile
    : (['0', 'false', 'off', 'none', 'no'].includes(String(rawAsrFile).trim().toLowerCase()) ? '' : String(rawAsrFile).trim());
  const rawAudioDiagDir = env.STACKCHAN_AUDIO_DIAG_DIR;
  const audioDiagDir = rawAudioDiagDir === undefined
    ? defaultAudioDiagDir
    : (['0', 'false', 'off', 'none', 'no'].includes(String(rawAudioDiagDir).trim().toLowerCase()) ? '' : String(rawAudioDiagDir).trim());
  const audioDiagMode = String(env.STACKCHAN_AUDIO_DIAG_MODE || 'anomalies').trim().toLowerCase();
  const rawE2eFile = env.STACKCHAN_E2E_TELEMETRY_FILE;
  const e2eTelemetryFile = rawE2eFile === undefined
    ? defaultE2eTelemetryFile
    : (['0', 'false', 'off', 'none', 'no'].includes(String(rawE2eFile).trim().toLowerCase()) ? '' : String(rawE2eFile).trim());
  const rawTurnTraceFile = env.STACKCHAN_TURN_TRACE_FILE;
  const turnTraceFile = rawTurnTraceFile === undefined
    ? defaultTurnTraceFile
    : (['0', 'false', 'off', 'none', 'no'].includes(String(rawTurnTraceFile).trim().toLowerCase()) ? '' : String(rawTurnTraceFile).trim());
  const rawDeviceHealthFile = env.STACKCHAN_DEVICE_HEALTH_FILE;
  const deviceHealthFile = rawDeviceHealthFile === undefined
    ? defaultDeviceHealthFile
    : (['0', 'false', 'off', 'none', 'no'].includes(String(rawDeviceHealthFile).trim().toLowerCase()) ? '' : String(rawDeviceHealthFile).trim());
  const rawVoiceprintFile = env.STACKCHAN_VOICEPRINT_PATH;
  const voiceprintStorePath = rawVoiceprintFile === undefined
    ? defaultVoiceprintFile
    : (['0', 'false', 'off', 'none', 'no'].includes(String(rawVoiceprintFile).trim().toLowerCase()) ? '' : String(rawVoiceprintFile).trim());
  const azureSpeechKey = env.AZURE_SPEECH_KEY || '';
  const hubUrl = env.HUB_URL || '';
  const hubHostToken = env.HUB_HOST_TOKEN || '';
  const hasExplicitFirmwareManifestUrl = env.STACKCHAN_FIRMWARE_MANIFEST_URL !== undefined;
  const hubFirmwareManifestUrl = (hubUrl && hubHostToken) ? buildHubFirmwareManifestUrl(hubUrl) : '';
  const firmwareManifestUrl = hasExplicitFirmwareManifestUrl
    ? env.STACKCHAN_FIRMWARE_MANIFEST_URL
    : (hubFirmwareManifestUrl || DEFAULT_FIRMWARE_MANIFEST_URL);
  const firmwareFallbackManifestUrls = (!hasExplicitFirmwareManifestUrl && hubFirmwareManifestUrl)
    ? [DEFAULT_FIRMWARE_MANIFEST_URL]
    : [];
  const explicitSpeechProvider = String(env.STACKCHAN_SPEECH_PROVIDER || '').trim();
  const speechProvider = explicitSpeechProvider || (hubUrl ? 'hub' : 'azure');
  const rawPort = env.STACKCHAN_PORT !== undefined && String(env.STACKCHAN_PORT).trim() !== ''
    ? Number(env.STACKCHAN_PORT)
    : Number(env.PORT || 18790);
  const port = Number.isFinite(rawPort) && rawPort >= 0 ? rawPort : 18790;
  const host = env.STACKCHAN_HOST || '127.0.0.1';
  const externalHost = String(env.STACKCHAN_EXTERNAL_HOST || host).trim() || host;
  const rawExternalPort = env.STACKCHAN_EXTERNAL_PORT !== undefined && String(env.STACKCHAN_EXTERNAL_PORT).trim() !== ''
    ? Number(env.STACKCHAN_EXTERNAL_PORT)
    : port;
  const externalPort = Number.isFinite(rawExternalPort) && rawExternalPort > 0 ? rawExternalPort : (port || 18790);
  const rollingStandby = ['1', 'true', 'yes'].includes(String(env.STACKCHAN_ROLLING_STANDBY || '').trim().toLowerCase());
  const publicBaseUrl = env.STACKCHAN_PUBLIC_URL || '';
  const explicitLanUrl = String(env.STACKCHAN_LAN_URL || '').trim();
  const autoLanUrl = (!publicBaseUrl && !isLoopbackHost(externalHost))
    ? (isWildcardBindHost(externalHost)
      ? detectLanUrl({ port: externalPort, networkInterfaces })
      : `http://${externalHost.includes(':') && !externalHost.startsWith('[') ? `[${externalHost}]` : externalHost}:${externalPort}`)
    : '';
  const lanUrl = explicitLanUrl || autoLanUrl;
  const rawRole = String(env.STACKCHAN_GATEWAY_ROLE || '').trim().toLowerCase();
  const gatewayRole = rawRole === 'relay' || rawRole === 'device'
    ? rawRole
    : (isPrivateLanUrl(lanUrl) ? 'relay' : 'device');
  return {
    host,
    port,
    externalHost,
    externalPort,
    rollingStandby,
    androidPhone: {
      adbBin: String(env.STACKCHAN_ANDROID_ADB_BIN || 'adb').trim(),
      serial: String(env.STACKCHAN_ANDROID_SERIAL || '').trim(),
      allowedApps: String(env.STACKCHAN_ANDROID_ALLOWED_APPS || '').split(',').map(pkg => pkg.trim()).filter(Boolean),
    },
    deviceToken: env.STACKCHAN_DEVICE_TOKEN || '',
    controlToken: env.STACKCHAN_CONTROL_TOKEN || '',
    mobileToken: env.STACKCHAN_MOBILE_TOKEN || '',
    otaToken: env.STACKCHAN_OTA_TOKEN || '',
    allowedDeviceMacs: env.STACKCHAN_ALLOWED_MACS || '',
    publicBaseUrl,
    firmwareVersion: env.STACKCHAN_FIRMWARE_VERSION || '',
    firmwareUrl: env.STACKCHAN_FIRMWARE_URL || '',
    firmwareForce: String(env.STACKCHAN_FIRMWARE_FORCE || '').trim().toLowerCase() === 'true' || String(env.STACKCHAN_FIRMWARE_FORCE || '').trim() === '1',
    firmwareManifestUrl,
    firmwareFallbackManifestUrls,
    firmwareCacheDir: env.STACKCHAN_FIRMWARE_CACHE_DIR || '',
    firmwareTimeoutMs: (() => {
      const n = Number(env.STACKCHAN_FIRMWARE_TIMEOUT_MS);
      return Number.isFinite(n) && n >= 1000 ? n : 60_000;
    })(),
    controlUrl: env.STACKCHAN_CONTROL_URL || `http://127.0.0.1:${externalPort}`,
    deviceId: env.STACKCHAN_DEVICE_ID || '',
    displayName: env.STACKCHAN_DISPLAY_NAME || '',
    gatewayRole,
    lanUrl,
    bundleSha: env.STACKCHAN_BUNDLE_SHA || '',
    updateStatus: parseJsonEnv(env.STACKCHAN_UPDATE_STATUS, null),
    relayLifecycle: parseJsonEnv(env.STACKCHAN_RELAY_LIFECYCLE, null),
    hubSyncIntervalMs: Number(env.STACKCHAN_HUB_SYNC_INTERVAL_MS || 5000),
    defaultSessionId: env.STACKCHAN_DEFAULT_SESSION_ID || '',
    sessionAliases: parseJsonEnv(env.STACKCHAN_SESSION_ALIASES, {}),
    sessionStateFile: env.STACKCHAN_SESSION_STATE_FILE || defaultStateFile,
    voiceprintStorePath,
    stageMediaDir: env.STACKCHAN_MEDIA_DIR || '',
    musicDir: env.STACKCHAN_MUSIC_DIR || '',
    neteaseApiUrl: env.STACKCHAN_NETEASE_API_URL || '',
    neteaseAuthFile: env.STACKCHAN_NETEASE_AUTH_FILE || '',
    ytdlpBin: env.STACKCHAN_YTDLP_BIN || '',
    ytdlpEnabled: env.STACKCHAN_YTDLP_ENABLED,
    maUrl: env.STACKCHAN_MA_URL || '',
    maToken: env.STACKCHAN_MA_TOKEN || '',
    maAuthFile: env.STACKCHAN_MA_AUTH_FILE || '',
    haUrl: env.STACKCHAN_HA_URL || '',
    haToken: env.STACKCHAN_HA_TOKEN || '',
    haAuthFile: env.STACKCHAN_HA_AUTH_FILE || '',
    haAllowedSwitches: env.STACKCHAN_HA_ALLOWED_SWITCHES || '',
    haDenyKeywords: env.STACKCHAN_HA_DENY_KEYWORDS || '',
    haAllowAll: ['1', 'true', 'yes', 'on'].includes(String(env.STACKCHAN_HA_ALLOW_ALL || '').trim().toLowerCase()),
    pipelineMode: env.STACKCHAN_PIPELINE_MODE || 'agent',
    ...resolveGatewayLivenessOptions({}, env),
    voicePromptHint: !['0', 'false', 'off', 'no'].includes(String(env.STACKCHAN_VOICE_PROMPT_HINT ?? 'true').trim().toLowerCase()),
    deepModel: String(env.STACKCHAN_DEEP_MODEL || '').trim(),
    thinkingCue: ['1', 'true', 'on', 'yes'].includes(String(env.STACKCHAN_THINKING_CUE ?? 'false').trim().toLowerCase()),
    toolCue: ['1', 'true', 'on', 'yes'].includes(String(env.STACKCHAN_TOOL_CUE ?? 'false').trim().toLowerCase()),
    directSpeech: !['0', 'false', 'off', 'no'].includes(String(env.STACKCHAN_DIRECT_SPEECH ?? 'true').trim().toLowerCase()),
    ...(env.STACKCHAN_THINKING_CUE_DELAY_MS !== undefined && String(env.STACKCHAN_THINKING_CUE_DELAY_MS).trim() !== ''
      ? { thinkingCueDelayMs: Number(env.STACKCHAN_THINKING_CUE_DELAY_MS) }
      : {}),
    slowProgressCueMs: resolveSlowProgressCueMs(env.STACKCHAN_SLOW_PROGRESS_CUE_MS),
    toolWaitCueMs: resolveToolWaitCueMs(env.STACKCHAN_TOOL_WAIT_CUE_MS),
    vad: {
      ...(env.STACKCHAN_VAD_SILENCE_MS ? { silenceDurationMs: Number(env.STACKCHAN_VAD_SILENCE_MS) } : {}),
      ...(env.STACKCHAN_VAD_COMPLETE_SILENCE_MS ? { completeSilenceMs: Number(env.STACKCHAN_VAD_COMPLETE_SILENCE_MS) } : {}),
      ...(env.STACKCHAN_VAD_LONG_SILENCE_MS ? { longUtteranceSilenceMs: Number(env.STACKCHAN_VAD_LONG_SILENCE_MS) } : {}),
      ...(env.STACKCHAN_VAD_INCOMPLETE_SILENCE_MS ? { incompleteSilenceMs: Number(env.STACKCHAN_VAD_INCOMPLETE_SILENCE_MS) } : {}),
      ...(env.STACKCHAN_VAD_LONG_INCOMPLETE_SILENCE_MS ? { longIncompleteSilenceMs: Number(env.STACKCHAN_VAD_LONG_INCOMPLETE_SILENCE_MS) } : {}),
      ...(env.STACKCHAN_VAD_RMS_THRESHOLD ? { speechRmsThreshold: Number(env.STACKCHAN_VAD_RMS_THRESHOLD) } : {}),
      ...(env.STACKCHAN_PLAYBACK_TTS_RMS ? { playbackTtsRms: Number(env.STACKCHAN_PLAYBACK_TTS_RMS) } : {}),
      ...(env.STACKCHAN_PLAYBACK_MUSIC_RMS ? { playbackMusicRms: Number(env.STACKCHAN_PLAYBACK_MUSIC_RMS) } : {}),
      ...(env.STACKCHAN_CONTINUATION_RMS_THRESHOLD ? { continuationRmsThreshold: Number(env.STACKCHAN_CONTINUATION_RMS_THRESHOLD) } : {}),
      ...(env.STACKCHAN_CONTINUATION_MIN_SPEECH_FRAMES ? { continuationMinSpeechFrames: Number(env.STACKCHAN_CONTINUATION_MIN_SPEECH_FRAMES) } : {}),
      ...(env.STACKCHAN_CONTINUATION_IGNORE_FRAMES !== undefined && String(env.STACKCHAN_CONTINUATION_IGNORE_FRAMES).trim() !== ''
        ? { continuationIgnoreFrames: Number(env.STACKCHAN_CONTINUATION_IGNORE_FRAMES) }
        : {}),
      ...(env.STACKCHAN_VAD_MAX_UTTERANCE_MS ? { maxUtteranceMs: Number(env.STACKCHAN_VAD_MAX_UTTERANCE_MS) } : {}),
      ...(env.STACKCHAN_VAD_NO_SPEECH_MS ? { noSpeechTimeoutMs: Number(env.STACKCHAN_VAD_NO_SPEECH_MS) } : {}),
      ...(env.STACKCHAN_VAD_INACTIVITY_MS ? { inactivityTimeoutMs: Number(env.STACKCHAN_VAD_INACTIVITY_MS) } : {}),
    },
    continuationCapture: !['0', 'false', 'off', 'no'].includes(String(env.STACKCHAN_CONTINUATION_CAPTURE ?? 'true').trim().toLowerCase()),
    audioFrontendConfig: {
      ...(env.STACKCHAN_AUDIO_HIGHPASS_HZ !== undefined ? { highpassHz: Number(env.STACKCHAN_AUDIO_HIGHPASS_HZ) } : {}),
      ...(env.STACKCHAN_ONNX_DENOISE !== undefined ? { denoiseEnabled: !['0', 'false', 'off', 'no'].includes(String(env.STACKCHAN_ONNX_DENOISE).trim().toLowerCase()) } : {}),
      ...(env.STACKCHAN_STREAMING_DENOISE !== undefined ? { streamingDenoiseEnabled: env.STACKCHAN_STREAMING_DENOISE } : {}),
      ...(env.STACKCHAN_DENOISE_MODEL ? { denoiseModelPath: env.STACKCHAN_DENOISE_MODEL } : {}),
      ...(env.STACKCHAN_DENOISE_MODEL_TYPE ? { denoiseModelType: env.STACKCHAN_DENOISE_MODEL_TYPE } : {}),
      ...(env.STACKCHAN_DENOISE_ATTENUATION_DB ? { denoiseAttenuationDb: Number(env.STACKCHAN_DENOISE_ATTENUATION_DB) } : {}),
      ...(env.STACKCHAN_SILERO_VAD !== undefined ? { sileroVadEnabled: !['0', 'false', 'off', 'no'].includes(String(env.STACKCHAN_SILERO_VAD).trim().toLowerCase()) } : {}),
      ...(env.STACKCHAN_SILERO_VAD_MODEL ? { sileroVadModelPath: env.STACKCHAN_SILERO_VAD_MODEL } : {}),
      ...(env.STACKCHAN_SILERO_VAD_THRESHOLD ? { sileroVadThreshold: Number(env.STACKCHAN_SILERO_VAD_THRESHOLD) } : {}),
    },
    speechProvider,
    hubSpeechProvider: env.STACKCHAN_HUB_SPEECH_PROVIDER || 'auto',
    volcengineAsr: {
      apiKey: env.STACKCHAN_VOLCENGINE_ASR_API_KEY || env.VOLCENGINE_SPEECH_API_KEY || '',
      endpoint: env.STACKCHAN_VOLCENGINE_ASR_URL || '',
      model: env.STACKCHAN_VOLCENGINE_ASR_MODEL || '',
      delay: env.STACKCHAN_VOLCENGINE_ASR_DELAY || '',
      mode: env.STACKCHAN_VOLCENGINE_ASR_MODE || '',
      turnDetection: env.STACKCHAN_VOLCENGINE_ASR_TURN_DETECTION,
      vadSilenceMs: env.STACKCHAN_VOLCENGINE_ASR_VAD_SILENCE_MS,
      maxUncommittedMs: env.STACKCHAN_VOLCENGINE_ASR_MAX_SEGMENT_MS,
      scenario: env.STACKCHAN_VOLCENGINE_ASR_SCENARIO || '',
      noiseSuppression: env.STACKCHAN_VOLCENGINE_ASR_NOISE_SUPPRESSION ?? env.VOLCENGINE_ASR_NOISE_SUPPRESSION,
      keywords: env.STACKCHAN_VOLCENGINE_ASR_KEYWORDS || '',
    },
    asrTelemetryFile,
    asrDebugCapture: String(env.STACKCHAN_ASR_DEBUG_CAPTURE || '').trim().toLowerCase() === 'true',
    audioDiagDir,
    audioDiagMode,
    e2eTelemetryFile,
    turnTraceFile,
    pendingTurnRecovery: resolvePendingTurnOptions({}, env),
    voiceBgHandoffMs: resolveVoiceBgHandoffMs(env.STACKCHAN_VOICE_BG_HANDOFF_MS),
    deviceHealthFile,
    onnxPosture: !['0', 'false', 'off', 'no'].includes(String(env.STACKCHAN_ONNX_POSTURE ?? 'true').trim().toLowerCase()),
    postureModelPath: env.STACKCHAN_POSTURE_MODEL || '',
    gazeArbitration: String(env.STACKCHAN_GAZE_ARBITRATION || '').trim().toLowerCase(),
    azureSpeechKey,
    azureSpeechRegion: env.AZURE_SPEECH_REGION || '',
    azureSpeechVoice: env.AZURE_SPEECH_VOICE || 'zh-CN-XiaoxiaoNeural',
    azureSpeechLanguage: env.AZURE_SPEECH_LANGUAGE || 'zh-CN',
    hubUrl,
    hubAuthHeader: env.HUB_AUTH_HEADER || '',
    ...resolveTurnLeaseConfig({
      turnTimeoutMs: env.STACKCHAN_TURN_TIMEOUT_MS,
      turnMaxTimeoutMs: env.STACKCHAN_TURN_MAX_TIMEOUT_MS,
      turnLeaseExtendMs: env.STACKCHAN_TURN_LEASE_EXTEND_MS,
    }),
    hubHostToken,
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
    directSpeech: config.directSpeech,
  });

  const hubClient = createHubClient({
    hubUrl: config.hubUrl,
    deviceId: resolveGatewayDeviceId(config.deviceId),
    authHeader: config.hubAuthHeader,
    hostToken: config.hubHostToken,
    turnTimeoutMs: config.baseTimeoutMs,
    turnMaxTimeoutMs: config.maxTimeoutMs,
    turnLeaseExtendMs: config.leaseExtendMs,
    persistentPubSub: true,
  });

  const firmwareCache = createFirmwareCache({
    manifestUrl: config.firmwareManifestUrl,
    fallbackManifestUrls: config.firmwareFallbackManifestUrls,
    hubUrl: config.hubUrl,
    hubHostToken: config.hubHostToken,
    timeoutMs: config.firmwareTimeoutMs,
    ...(config.firmwareCacheDir ? { cacheDir: config.firmwareCacheDir } : {}),
  });
  const version = readPackageVersion();
  const rollingStatus = createRollingStatusController(config.updateStatus, config.relayLifecycle);
  const gateway = createStackChanGateway({
    androidPhone: config.androidPhone,
    host: config.host,
    port: config.port,
    externalPort: config.externalPort,
    deviceToken: config.deviceToken,
    controlToken: config.controlToken,
    mobileToken: config.mobileToken,
    otaToken: config.otaToken,
    allowedDeviceMacs: config.allowedDeviceMacs,
    publicBaseUrl: config.publicBaseUrl,
    firmwareVersion: config.firmwareVersion,
    firmwareUrl: config.firmwareUrl,
    firmwareForce: config.firmwareForce,
    getCachedFirmware: firmwareCache.getCachedFirmware,
    defaultSessionId: config.defaultSessionId,
    sessionAliases: config.sessionAliases,
    sessionStateFile: config.sessionStateFile,
    voiceprintStorePath: config.voiceprintStorePath,
    stageMediaDir: config.stageMediaDir,
    ...(config.musicDir ? { musicDir: config.musicDir } : {}),
    ...(config.neteaseApiUrl ? { neteaseApiUrl: config.neteaseApiUrl } : {}),
    ...(config.neteaseAuthFile ? { neteaseAuthFile: config.neteaseAuthFile } : {}),
    ...(config.ytdlpBin ? { ytdlpBin: config.ytdlpBin } : {}),
    ...(config.ytdlpEnabled !== undefined ? { ytdlpEnabled: config.ytdlpEnabled } : {}),
    ...(config.maUrl ? { maUrl: config.maUrl } : {}),
    ...(config.maToken ? { maToken: config.maToken } : {}),
    ...(config.maAuthFile ? { maAuthFile: config.maAuthFile } : {}),
    ...(config.haUrl ? { haUrl: config.haUrl } : {}),
    ...(config.haToken ? { haToken: config.haToken } : {}),
    ...(config.haAuthFile ? { haAuthFile: config.haAuthFile } : {}),
    ...(config.haAllowedSwitches ? { haAllowedSwitches: config.haAllowedSwitches } : {}),
    ...(config.haDenyKeywords ? { haDenyKeywords: config.haDenyKeywords } : {}),
    ...(config.haAllowAll ? { haAllowAll: true } : {}),
    pipelineMode: config.pipelineMode,
    wsPingIntervalMs: config.wsPingIntervalMs,
    wsMaxMissedPongs: config.wsMaxMissedPongs,
    inactivityProbeTimeoutMs: config.inactivityProbeTimeoutMs,
    inactivityProbeAttempts: config.inactivityProbeAttempts,
    voicePromptHint: config.voicePromptHint,
    ...(config.deepModel ? { deepModel: config.deepModel } : {}),
    thinkingCue: config.thinkingCue,
    toolCue: config.toolCue,
    ...(config.thinkingCueDelayMs !== undefined ? { thinkingCueDelayMs: config.thinkingCueDelayMs } : {}),
    slowProgressCueMs: config.slowProgressCueMs,
    toolWaitCueMs: config.toolWaitCueMs,
    vad: config.vad,
    continuationCapture: config.continuationCapture,
    audioFrontendConfig: config.audioFrontendConfig,
    volcengineAsr: config.volcengineAsr,
    asrTelemetryFile: config.asrTelemetryFile,
    asrDebugCapture: config.asrDebugCapture,
    audioDiagDir: config.audioDiagDir,
    audioDiagMode: config.audioDiagMode,
    e2eTelemetryFile: config.e2eTelemetryFile,
    turnTraceFile: config.turnTraceFile,
    pendingTurnRecovery: config.pendingTurnRecovery,
    voiceBgHandoffMs: config.voiceBgHandoffMs,
    deviceHealthFile: config.deviceHealthFile,
    onnxPosture: config.onnxPosture,
    ...(config.postureModelPath ? { postureModelPath: config.postureModelPath } : {}),
    ...(config.gazeArbitration ? { gazeArbitration: config.gazeArbitration } : {}),
    hubUrl: config.hubUrl,
    authHeader: config.hubAuthHeader,
    hostToken: config.hubHostToken,
    lanUrl: config.lanUrl,
    version,
    updateStatus: config.updateStatus,
    getUpdateStatus: rollingStatus.getUpdateStatus,
    getPreservedDevices: rollingStatus.getPreservedDevices,
    forwardToDraining: (controlPath, payload, request) => forwardControlToDrainingChild({
      ...request,
      drainingBackend: rollingStatus.getDrainingBackend(),
      controlPath,
      payload,
      controlToken: config.controlToken,
      // Image download (10s), conversion (8s) and firmware acknowledgement (12s).
      timeoutMs: controlPath === '/control/show-image' ? 35_000 : controlPath === '/control/photo' ? 15_000 : 25_000,
    }),
    speechProvider,
    hubClient,
  });

  const addr = await gateway.start();
  const bindHost = typeof addr === 'object' && addr ? addr.address : config.host;
  const bindPort = typeof addr === 'object' && addr ? addr.port : config.port;
  const resolvedLanUrl = config.lanUrl || (config.publicBaseUrl ? '' : `http://${bindHost}:${config.externalPort || bindPort}`);

  const deviceSync = createHubDeviceSync({
    hubUrl: config.hubUrl,
    hostToken: config.hubHostToken,
    deviceId: config.deviceId,
    displayName: config.displayName,
    role: config.gatewayRole,
    version,
    bundleSha: config.bundleSha,
    startedAt: new Date().toISOString(),
    relayLifecycle: config.relayLifecycle,
    getRelayLifecycle: rollingStatus.getRelayLifecycle,
    lanUrl: resolvedLanUrl,
    publicUrl: config.publicBaseUrl,
    gateway,
    usageTracker: speechProvider?.usageTracker || null,
    intervalMs: config.hubSyncIntervalMs,
  });

  let activated = false;
  const activateServices = ({ startDeviceSync = true } = {}) => {
    if (!activated) {
      activated = true;
      firmwareCache.start({ deferInitialRefresh: config.rollingStandby });
      if ((config.thinkingCue || config.toolCue || config.toolWaitCueMs) && speechProvider?.configured) {
        void Promise.resolve(gateway.warmThinkingCues?.()).catch(() => {});
      }
      if (speechProvider?.configured) {
        void Promise.resolve(gateway.warmOfflineAlertCues?.()).catch(() => {});
      }
    }
    if (startDeviceSync && deviceSync.configured) deviceSync.start();
  };

  if (!config.rollingStandby) {
    activateServices();
  }

  console.log(`[stackchan-gateway] listening on http://${bindHost}:${bindPort}${config.rollingStandby ? ' [standby]' : ''} (ws: /ws, /stackChan/ws, /stage/ws; stage: /stage; ota: /xiaozhi/ota/)`);

  if (typeof process.send === 'function') {
    try {
      process.send({
        type: 'gateway_ready',
        host: bindHost,
        port: bindPort,
        pid: process.pid,
        version,
        sha256: config.bundleSha || '',
        standby: Boolean(config.rollingStandby),
      });
    } catch { /* ignore */ }
  }

  let shuttingDown = false;
  const shutdown = async (reason = 'signal', drainTimeoutMs = 30_000) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[stackchan-gateway] shutting down (${reason})...`);
    firmwareCache.stop();
    deviceSync.stop();
    await gateway.stop({ reason, drainTimeoutMs });
    process.exit(0);
  };

  if (typeof process.send === 'function') {
    process.on('message', (msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'query_activity') {
        try {
          process.send({
            type: 'activity_state',
            requestId: msg.requestId || '',
            ...(typeof gateway.getActivityState === 'function' ? gateway.getActivityState() : { busy: false, reasons: [] }),
          });
        } catch { /* ignore */ }
      } else if (msg.type === 'activate') {
        rollingStatus.apply(msg);
        activateServices({ startDeviceSync: !msg.deferDeviceSync });
        try { process.send({ type: 'gateway_activated', pid: process.pid, port: bindPort }); } catch { /* ignore */ }
      } else if (msg.type === 'drain_and_shutdown') {
        void shutdown('rolling_drain', msg.drainTimeoutMs);
      } else if (msg.type === 'begin_retirement') {
        activated = false;
        gateway.closeAsrAudioCapture();
        try { firmwareCache.stop(); } catch { /* ignore */ }
        try { deviceSync.stop(); } catch { /* ignore */ }
      } else if (msg.type === 'rolling_state') {
        const applied = rollingStatus.apply(msg);
        if (activated && msg.startDeviceSync && deviceSync.configured && (applied || !msg.seq || msg.seq >= rollingStatus.getLastSeq())) {
          deviceSync.start();
        }
      }
    });
  }

  process.once('SIGINT', () => { void shutdown('SIGINT'); });
  process.once('SIGTERM', () => { void shutdown('SIGTERM'); });
  return { mode: 'gateway', gateway, deviceSync, activateServices };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  runCli().catch((err) => {
    const code = err?.code ? ` [${err.code}]` : '';
    const detail = err?.stack || err?.message || String(err);
    const ctx = `host=${process.env.STACKCHAN_HOST || '127.0.0.1'} port=${process.env.STACKCHAN_PORT || process.env.PORT || 18790} hub=${process.env.HUB_URL ? 'configured' : 'unset'} speech=${process.env.STACKCHAN_SPEECH_PROVIDER || (process.env.HUB_URL ? 'hub' : 'azure')}`;
    console.error(`[stackchan-gateway] fatal startup error${code} (${ctx}): ${detail}`);
    process.exit(1);
  });
}

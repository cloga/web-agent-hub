'use strict';

const { resolveSpeechEnvWithVault } = require('./capabilityVault');
const { escapeXml, resolveSpeechConfig, synthesizeSpeech } = require('./speechBroker');
const { ALLOWED_AZURE_VOICES, MODERATOR_VOICE } = require('./gameEngine');

const ALLOWED_AZURE_VOICE_SET = new Set(ALLOWED_AZURE_VOICES);

function buildAzureTtsSsml({ text, voice = MODERATOR_VOICE, rate = '+5%' }) {
  const safeVoice = ALLOWED_AZURE_VOICE_SET.has(voice) ? voice : MODERATOR_VOICE;
  const safeRate = /^[+-]?\d{1,2}%$/.test(String(rate || '')) ? String(rate) : '+5%';
  const escaped = escapeXml(String(text || '').trim().slice(0, 300));
  return `<speak version="1.0" xml:lang="zh-CN"><voice name="${safeVoice}"><prosody rate="${safeRate}">${escaped}</prosody></voice></speak>`;
}

async function isGameAzureTtsConfigured(store, env = process.env) {
  try {
    const effectiveEnv = await resolveSpeechEnvWithVault(store, env);
    if (effectiveEnv.__speechVaultError) return false;
    const config = resolveSpeechConfig(effectiveEnv);
    return Boolean(config.azure.configured && config.azure.capabilities.tts !== false);
  } catch {
    return false;
  }
}

async function synthesizeGameVaultTts({ store, env = process.env, text, voice, rate, fetchImpl = global.fetch }) {
  const effectiveEnv = await resolveSpeechEnvWithVault(store, env);
  if (effectiveEnv.__speechVaultError) {
    const ve = effectiveEnv.__speechVaultError;
    return {
      status: ve.status || 503,
      jsonBody: {
        error: ve.error,
        code: ve.code || 'VAULT_READ_FAILED',
        hint: ve.hint || '请前往「设置 → 云能力密钥」检查 Azure Speech 配置。',
      },
    };
  }

  const speechConfig = resolveSpeechConfig(effectiveEnv);
  if (!speechConfig.azure.configured) {
    return {
      status: 503,
      jsonBody: {
        error: 'Azure Speech TTS 尚未在云能力密钥库中配置。',
        code: 'TTS_NOT_CONFIGURED',
        hint: '请前往「设置 → 云能力密钥」添加并验真 Azure Speech 密钥。',
      },
    };
  }
  if (speechConfig.azure.capabilities.tts === false) {
    return {
      status: 503,
      jsonBody: {
        error: `Azure Speech TTS 不可用：${speechConfig.azure.verified?.checks?.sts?.message || '当前密钥未通过验真'}`,
        code: 'SPEECH_CAPABILITY_UNAVAILABLE',
        hint: '请前往「设置 → 云能力密钥」重新测试或更新 Azure Speech 密钥。',
      },
    };
  }

  const safeVoice = ALLOWED_AZURE_VOICE_SET.has(voice) ? voice : MODERATOR_VOICE;
  const safeRate = /^[+-]?\d{1,2}%$/.test(String(rate || '')) ? String(rate) : '+5%';
  const ttsResult = await synthesizeSpeech(
    { text, provider: 'azure', voice: safeVoice, lang: 'zh-CN', rate: safeRate },
    { env: effectiveEnv, fetchImpl },
  );
  if (!ttsResult.ok) {
    return {
      status: ttsResult.status || 502,
      jsonBody: {
        error: ttsResult.error || 'Azure Speech 合成失败。',
        code: ttsResult.code || 'SPEECH_UPSTREAM_ERROR',
        provider: ttsResult.provider || 'azure',
        ...(ttsResult.upstreamStatus !== undefined ? { upstreamStatus: ttsResult.upstreamStatus } : {}),
        hint: ttsResult.hint || '请前往「设置 → 云能力密钥」检查并重新验真 Azure Speech 密钥。',
      },
    };
  }

  return {
    status: 200,
    headers: {
      'Content-Type': ttsResult.contentType || 'audio/mpeg',
      'Cache-Control': 'private, max-age=3600',
    },
    body: ttsResult.audio,
  };
}

module.exports = {
  buildAzureTtsSsml,
  isGameAzureTtsConfigured,
  synthesizeGameVaultTts,
};

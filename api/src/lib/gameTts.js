'use strict';

const { resolveSpeechEnvWithVault } = require('./capabilityVault');
const { recordCapabilityUsageSafe } = require('./capabilityUsage');
const { evaluateCapabilityBudget, budgetStatusHeaderValue } = require('./capabilityGovernance');
const { resolveSpeechConfig, synthesizeSpeech } = require('./speechBroker');
const { buildAzureSsml } = require('./speechBrokerHelpers');
const {
  AZURE_MODERATOR_VOICE,
  MODERATOR_VOICE,
  mapGameVoiceToProvider,
} = require('./gameEngine');

const GAME_TTS_PROVIDER_ORDER = Object.freeze(['volcengine', 'azure']);

function buildAzureTtsSsml({ text, voice = AZURE_MODERATOR_VOICE, rate = '+5%' } = {}) {
  const safeVoice = mapGameVoiceToProvider(voice, 'azure');
  const safeRate = /^[+-]?\d{1,2}%$/.test(String(rate || '')) ? String(rate) : '+5%';
  return buildAzureSsml(String(text || '').trim().slice(0, 300), {
    voice: safeVoice,
    lang: 'zh-CN',
    rate: safeRate,
  });
}

function resolveGameTtsProviders(speechConfig) {
  return GAME_TTS_PROVIDER_ORDER.filter((name) => Boolean(
    speechConfig?.[name]?.configured && speechConfig[name].capabilities?.tts !== false,
  ));
}

async function isGameTtsConfigured(store, env = process.env) {
  try {
    const effectiveEnv = await resolveSpeechEnvWithVault(store, env);
    if (effectiveEnv.__speechVaultError) return false;
    const config = resolveSpeechConfig(effectiveEnv);
    return resolveGameTtsProviders(config).length > 0;
  } catch {
    return false;
  }
}

async function synthesizeGameVaultTts({ store, env = process.env, text, voice = MODERATOR_VOICE, rate, fetchImpl = global.fetch, nowImpl }) {
  const effectiveEnv = await resolveSpeechEnvWithVault(store, env);
  if (effectiveEnv.__speechVaultError) {
    const ve = effectiveEnv.__speechVaultError;
    return {
      status: ve.status || 503,
      jsonBody: {
        error: ve.error,
        code: ve.code || 'VAULT_READ_FAILED',
        hint: ve.hint || '请前往「设置 → 云能力密钥」检查语音服务配置。',
      },
    };
  }

  const speechConfig = resolveSpeechConfig(effectiveEnv);
  const providers = resolveGameTtsProviders(speechConfig);
  if (providers.length === 0) {
    const anyConfigured = Boolean(speechConfig.volcengine?.configured || speechConfig.azure?.configured);
    if (!anyConfigured) {
      return {
        status: 503,
        jsonBody: {
          error: '游戏语音合成（火山 3.0 / Azure Speech TTS）尚未在云能力密钥库中配置。',
          code: 'TTS_NOT_CONFIGURED',
          hint: '请前往「设置 → 云能力密钥」添加并验真火山豆包语音或 Azure Speech 密钥。',
        },
      };
    }
    const disabledProvider = speechConfig.volcengine?.configured ? speechConfig.volcengine : speechConfig.azure;
    const label = speechConfig.volcengine?.configured ? '火山豆包 3.0 TTS' : 'Azure Speech TTS';
    const detail = disabledProvider?.verified?.checks?.tts?.message
      || disabledProvider?.verified?.checks?.sts?.message
      || '当前密钥未通过验真';
    return {
      status: 503,
      jsonBody: {
        error: `${label} 不可用：${detail}`,
        code: 'SPEECH_CAPABILITY_UNAVAILABLE',
        hint: '请前往「设置 → 云能力密钥」重新测试或更新语音服务密钥。',
      },
    };
  }

  const safeRate = /^[+-]?\d{1,2}%$/.test(String(rate || '')) ? String(rate) : '+5%';
  const getNow = typeof nowImpl === 'function' ? nowImpl : Date.now;
  const startedAt = getNow();
  const budget = await evaluateCapabilityBudget(store, { env, now: startedAt });
  const budgetHeaderValue = budgetStatusHeaderValue(budget);
  const budgetHeaders = budgetHeaderValue ? { 'X-Capability-Budget-Status': budgetHeaderValue } : {};
  if (!budget.allowed) {
    return {
      status: 429,
      headers: { 'Cache-Control': 'no-store', ...budgetHeaders },
      jsonBody: {
        ok: false,
        code: 'CAPABILITY_BUDGET_EXCEEDED',
        error: `今日云能力费用预算（¥${budget.budgetCny}）已达上限（已估算 ¥${budget.spentCny}），已触发预算保护。`,
        budget: {
          status: budget.status,
          spentCny: budget.spentCny,
          budgetCny: budget.budgetCny,
        },
      },
    };
  }
  const ttsResult = await synthesizeSpeech(
    {
      text,
      provider: 'auto',
      lang: 'zh-CN',
      rate: safeRate,
      fallback: true,
      fallbackOrder: GAME_TTS_PROVIDER_ORDER,
      featureTag: 'game_tts',
      resolveVoiceForProvider: (provider) => mapGameVoiceToProvider(voice, provider),
      resolveOutputFormatForProvider: (provider) => (provider === 'volcengine' ? 'mp3' : ''),
    },
    { env: effectiveEnv, fetchImpl, ...(nowImpl ? { nowImpl } : {}) },
  );
  const finishedAt = getNow();
  const latencyMs = Math.max(0, finishedAt - startedAt);
  const textLen = typeof text === 'string' ? text.length : 0;

  if (ttsResult.ok) {
    await recordCapabilityUsageSafe(store, {
      capability: 'speech.tts',
      provider: ttsResult.provider,
      model: ttsResult.provider === 'volcengine' ? 'doubao-seed-tts-3.0' : 'azure-neural',
      featureTag: 'game_tts',
      consumer: 'game_tts',
      calls: 1,
      errors: 0,
      fallbacks: ttsResult.fallbackUsed ? 1 : 0,
      units: textLen,
      latencyMs,
    }, { now: finishedAt });
    return {
      status: 200,
      headers: {
        'Content-Type': ttsResult.contentType || 'audio/mpeg',
        'Cache-Control': 'private, max-age=3600',
        'X-Speech-Provider': ttsResult.provider,
        ...(ttsResult.fallbackUsed ? { 'X-Speech-Fallback': '1' } : {}),
        ...budgetHeaders,
      },
      body: ttsResult.audio,
    };
  }

  const failedProvider = ttsResult.provider || providers[0] || 'volcengine';
  await recordCapabilityUsageSafe(store, {
    capability: 'speech.tts',
    provider: failedProvider,
    featureTag: 'game_tts',
    consumer: 'game_tts',
    calls: 1,
    errors: 1,
    fallbacks: 0,
    units: 0,
    latencyMs,
  }, { now: finishedAt });
  const label = failedProvider === 'volcengine' ? '火山豆包 3.0' : 'Azure Speech';
  return {
    status: ttsResult.status || 502,
    ...(Object.keys(budgetHeaders).length > 0 ? { headers: { 'Cache-Control': 'no-store', ...budgetHeaders } } : {}),
    jsonBody: {
      error: ttsResult.error || `${label} 合成失败。`,
      code: ttsResult.code || 'SPEECH_UPSTREAM_ERROR',
      provider: failedProvider,
      ...(ttsResult.upstreamStatus !== undefined ? { upstreamStatus: ttsResult.upstreamStatus } : {}),
      hint: ttsResult.hint || '请前往「设置 → 云能力密钥」检查并重新验真语音服务密钥。',
    },
  };
}

module.exports = {
  buildAzureTtsSsml,
  resolveGameTtsProviders,
  isGameTtsConfigured,
  isGameAzureTtsConfigured: isGameTtsConfigured,
  synthesizeGameVaultTts,
};

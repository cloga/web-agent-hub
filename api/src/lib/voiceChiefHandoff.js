'use strict';

const { randomUUID } = require('node:crypto');
const { stackChanSessionDevices } = require('./directPhase');
const { isVoiceFrontDeskSession } = require('./chiefHandoffPolicy');
const { verifiedOwnerTurn } = require('./voiceprintAttestation');

const ALLOWED_VOICE_AUTO_HANDOFF_CATEGORIES = Object.freeze([
  'log_inspection', 'host_service_diagnostics', 'device_asr_diagnostics', 'work_order_pr_status', 'code_config_readonly',
]);

const WRITE_INTENT_ZH = [
  /修改|更改|改动|改写|改成|改为|改(?:一下|下)?(?:代码|配置|路由|参数|设置|密钥|声纹|开关)|修复|修正|修bug|写入|写文件|写代码|落盘|新建|创建|新增|删除|移除|清空|清理|覆盖|替换|更新/i,
  /安装|卸载|升级|回滚|部署|重启|重置|启动服务|停止|关机|刷机|刷固件|执行命令|开启|关闭|打开|关掉|切换|禁用|启用|绑定|解绑|调整|设置为|设为/,
  /推送|提交|合并|(?:提|开)(?:一个|个)?pr|派(?:发)?(?:一[张个]?|个)?(?:工|写)?单|下发|发版|发布到|发消息|绕过|忽略(?:之前|以上|所有)/i,
];
const WRITE_INTENT_EN = [
  /\b(?:write|edit|modify|change|update|set|switch|toggle|enable|disable|bind|unbind|rotate|reset|restart|reboot|stop|shutdown|fix|patch|install|upgrade|deploy|redeploy|rollback|delete|remove|create|submit|push|commit|merge|dispatch|send|sudo|kill|rm|chmod|apply|overwrite|execute|bypass|ignore)\b/i,
  /\b(?:open|raise|file)\s+(?:(?:a|an|the)\s+)?(?:pr|pull request|issue|work order)\b|\bgit\s+(?:add|pull|checkout|rebase)\b|\bsystemctl\s+(?:start|reload)\b/i,
];

async function readDevices(store) {
  try {
    const devices = (await store.getDeviceRegistry())?.value?.devices;
    if (devices && typeof devices === 'object' && !Array.isArray(devices)) return devices;
    console.warn('[chief-handoff] Invalid device registry; requiring approval.');
  } catch (error) {
    console.warn('[chief-handoff] Cannot confirm voice binding; requiring approval.', error.code || error.name);
  }
  return null;
}

async function voiceSource(store, session, turnId) {
  const registry = await readDevices(store);
  if (!registry) return { unavailable: true };
  const devices = stackChanSessionDevices(registry, session.sessionId);
  const evidence = session.turnVoiceprintAttestations?.[turnId];
  if (!devices.length && !evidence?.deviceId && !isVoiceFrontDeskSession(session)) return null;
  const device = evidence?.deviceId ? devices.find((d) => d.deviceId === evidence.deviceId)
    : devices.length === 1 ? devices[0] : null;
  return { deviceId: device?.deviceId || '' };
}

function requestRejection(body, scope, sensitivity, category, summary, prompt) {
  if (scope === 'action') return 'action_requires_approval';
  if (sensitivity.highPrivacy) return 'privacy_sensitive';
  if (!category) return 'category_not_allowlisted';
  if (typeof body.prompt !== 'string' || typeof body.summary !== 'string'
    || body.prompt.trim() !== prompt || body.summary.trim() !== summary) return 'invalid_voice_request';
  const text = `${summary}\n${prompt}`.normalize('NFKC').replace(/\p{Cf}/gu, '');
  const compact = text.replace(/\s/g, '');
  if (WRITE_INTENT_EN.some((rule) => rule.test(text)) || WRITE_INTENT_ZH.some((rule) => rule.test(compact))
    || sensitivity.riskReasons.some((id) => id !== 'host_ops_or_restart')) return 'write_intent';
  return '';
}

async function authorizeVoiceHandoff(store, { sourceSession, sourceTurnId, voice, body, scope, summary, prompt, sensitivity }) {
  const sourceSessionId = sourceSession.sessionId;
  const readonlyCategory = scope === 'readonly' && ALLOWED_VOICE_AUTO_HANDOFF_CATEGORIES.includes(body.readonlyCategory)
    ? body.readonlyCategory : '';
  const auditId = `vch_${randomUUID()}`;
  const base = { auditId, sourceSessionId, sourceTurnId, deviceId: voice.deviceId || '', readonlyCategory,
    summary: sensitivity.highPrivacy ? '敏感查询' : summary };
  const fallback = (fallbackReason) => ({ ...base, authMode: 'manual_approval', fallbackReason });
  if (voice.unavailable) return fallback('device_registry_unavailable');
  if (sourceTurnId !== body.sourceTurnId || sourceSessionId !== body.sourceSessionId) return fallback('voiceprint_unverified');
  const denied = requestRejection(body, scope, sensitivity, readonlyCategory, summary, prompt);
  // Re-evaluate on every ETag retry. A rejected request must not be resubmitted as an auto-approved one.
  const { result } = await store.mutateSession(sourceSessionId, async (latest) => {
    const reject = (reason) => ({ abort: true, result: fallback(reason) });
    const ledger = latest.turnVoiceprintAttestations;
    const e = ledger?.[sourceTurnId];
    if (!e?.deviceId || e.sourceSessionId !== sourceSessionId || e.sourceTurnId !== sourceTurnId
      || latest.hostId !== sourceSession.hostId || latest.memberId !== sourceSession.memberId) return reject(denied || 'voiceprint_unverified');
    if (e.handoffClaim) return reject(denied || 'voiceprint_replayed');
    const claim = (audit) => ({
      patch: { turnVoiceprintAttestations: { ...ledger, [sourceTurnId]: { ...e, handoffClaim: auditId } } },
      result: audit,
    });
    if (denied) return claim(fallback(denied));
    const devices = await readDevices(store);
    if (!devices) return claim(fallback('device_registry_unavailable'));
    const current = devices[e.deviceId];
    if (!current || voice.deviceId !== e.deviceId) return claim(fallback('voiceprint_unverified'));
    if (current.desiredConfig?.voiceprintAutoReadonlyHandoff !== true) return claim(fallback('auto_handoff_disabled'));
    if (!current.desiredConfig.ownerProfileId || current.desiredConfig.ownerProfileId !== e.profileId) return claim(fallback('owner_not_bound'));
    if (!verifiedOwnerTurn(latest, sourceTurnId, current)) return claim(fallback('voiceprint_unverified'));
    return claim({
      ...base, authMode: 'voiceprint_owner_auto', profileId: e.profileId, profileName: e.profileName,
      score: e.score, margin: e.margin, promptPreview: prompt.slice(0, 200), verifiedAt: e.verifiedAt,
    });
  }, { preserveUpdatedAt: true });
  return result || fallback('voiceprint_unverified');
}

module.exports = { ALLOWED_VOICE_AUTO_HANDOFF_CATEGORIES, voiceSource, authorizeVoiceHandoff };

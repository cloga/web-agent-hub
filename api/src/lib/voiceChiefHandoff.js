'use strict';

const { randomUUID } = require('node:crypto');
const { stackChanSessionDevices } = require('./directPhase');
const { isVoiceFrontDeskSession } = require('./chiefHandoffPolicy');
const { verifiedOwnerTurn } = require('./voiceprintAttestation');

const ALLOWED_VOICE_AUTO_HANDOFF_CATEGORIES = Object.freeze([
  'log_inspection', 'host_service_diagnostics', 'device_asr_diagnostics', 'work_order_pr_status', 'code_config_readonly',
]);

const DEV_INTAKE = 'dev_requirement_intake';
const WRITE_INTENT_ZH = new RegExp([
  /修改|更改|改动|改写|改成|改为|改(?:一下|下)?(?:代码|配置|路由|参数|设置|密钥|声纹|开关)|修复|修正|修bug|写入|写文件|写代码|写操作|落盘|新建|创建|新增|删除|移除|清空|清理|覆盖|替换|更新/,
  /安装|卸载|升级|回滚|部署|重启|重置|启动服务|停止|关机|刷机|刷固件|执行命令|开启|关闭|打开|关掉|切换|禁用|启用|绑定|解绑|调整|设置为|设为/,
  /推送|提交|合并|(?:提|开)(?:一个|个)?pr|派(?:发)?(?:一[张个]?|个)?(?:工|写)?单|下发|发版|发布到|绕过|忽略(?:之前|以上|所有)/,
  /下单|购买|付款|支付|强推|发帖|发(?:送)?(?:消息|邮件|微信|飞书)/,
].map(rule => rule.source).join('|'), 'gi');
const WRITE_INTENT_EN = /(?:^|[;,:.!?&]|\b(?:please|then|and|also|now|just|immediately|(?:can|could|will|would)\s+you|help\s+me|to)\b)\s*(?:write|edit|modify|change|update|set|switch|toggle|enable|disable|bind|unbind|rotate|reset|restart|reboot|stop|shutdown|fix|patch|install|upgrade|deploy|redeploy|rollback|delete|remove|create|submit|push|commit|merge|dispatch|send|apply|overwrite|execute|bypass|ignore|(?:open|raise|file)\s+(?:(?:a|an|the)\s+)?(?:pr|pull request|issue|work order))\b(?!\s+(?:status|history|logs?|progress|time|results?)\b)/im;
const WRITE_COMMAND = /\b(?:sudo|kill|rm|chmod|chown|Remove-Item|Set-Content|Restart-Service)\s+|\b(?:git\s+(?:add|pull|push|commit|merge|checkout|rebase|reset|clean)|systemctl\s+(?:start|stop|restart|reload|enable|disable)|kubectl\s+(?:apply|delete|rollout)|npm\s+(?:install|uninstall|publish)|drop\s+(?:table|database))\b/i;
const DEVELOPMENT = /研发|开发|功能|组件|界面|页面|按钮|侧栏|主题|实现|新增|优化|改进|修复|缺陷|重构|适配|代码|测试|单测|提(?:交)?\s*PR|\b(?:feature|bug|fix|implement|develop|refactor|tests?|code|PR)\b/i;

function requestsWrite(text) {
  if (WRITE_COMMAND.test(text) || WRITE_INTENT_EN.test(text)) return true;
  for (const clause of text.split(/[，,。；;！!？?\n]/)) {
    const compact = clause.replace(/\s/g, '');
    for (const match of compact.matchAll(WRITE_INTENT_ZH)) {
      const before = compact.slice(Math.max(0, match.index - 48), match.index);
      const end = match.index + match[0].length;
      const after = compact.slice(end, end + 48);
      if (/(?:不要|不用|不必|无需|禁止|不得|别|不)(?:再|去|执行|任何|进行|直接|实际)*$/.test(before)) continue;
      if (/(?:帮我|请你?|直接|马上|立即|现在|按需|然后|顺便|再|并且?|执行|进行|先|并将|务必)$/.test(before)) return true;
      if (/^(?:过|了|的|记录|历史|时间|状态|日志|进度|进展|结果|情况|失败|成功|原因|了吗|没|吗)/.test(after)
        || /(?:是否|有没有|有无|已经|已|之前|上次|最近|何时|什么时候|查询|查看|检查|核实|确认)/.test(before)
        || /(?:了吗|了没|没有|过吗|如何|怎么样|状态|进度|进展|情况|日志|记录)$/.test(after)) continue;
      return true;
    }
  }
  return false;
}

const reasons = {
  auto_handoff_disabled: '未开启只读直转开关，请先在网页设备面板开启',
  dev_intake_disabled: '未开启纯研发需求直转，请先在网页设备面板开启',
  owner_not_bound: 'Owner 声纹未绑定或绑定已变更',
  voiceprint_unverified: '本轮声纹未通过、已过期或存在多人混音',
  voiceprint_replayed: '本轮声纹证明已使用',
  device_registry_unavailable: '暂时无法确认设备绑定',
  invalid_voice_request: '转交格式或长度不符合要求',
  action_requires_approval: '该操作不属于纯研发需求立项',
  category_not_allowlisted: '查询不在只读诊断白名单内',
  write_intent: '只读请求含执行或变更指令',
  privacy_sensitive: '涉及隐私，请勿公放',
  cost_or_financial: '涉及花钱、云资源或支付',
  financial_or_trading: '涉及金融或实盘交易',
  personal_phone: '涉及个人手机控制或数据',
  corp_or_private_repo: '涉及公司机密或私有数据',
  personal_comms_or_pii: '涉及个人隐私或通信记录',
  credentials_or_secrets: '涉及凭据或密钥',
  host_ops_or_restart: '涉及主机运维、部署重启或上线',
  destructive_or_irreversible: '涉及删除、强推或不可逆变更',
  external_communication: '涉及对外通信或公开发布',
  l3_policy_or_auth: '涉及审批、权限或安全护栏',
};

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
  if (scope === 'action' && !category) return 'action_requires_approval';
  if (sensitivity.highPrivacy) return scope === 'readonly' ? 'privacy_sensitive' : sensitivity.privacyReasons[0];
  if (!category) return 'category_not_allowlisted';
  if (typeof body.prompt !== 'string' || typeof body.summary !== 'string'
    || body.prompt.trim() !== prompt || body.summary.trim() !== summary) return 'invalid_voice_request';
  const text = `${summary}\n${prompt}`.normalize('NFKC').replace(/\p{Cf}/gu, '');
  if (scope === 'readonly') return requestsWrite(text) ? 'write_intent' : '';
  const risks = sensitivity.riskReasons;
  if (risks.includes('l3_policy_or_auth')) return 'l3_policy_or_auth';
  if (risks.includes('destructive_or_irreversible')) return 'destructive_or_irreversible';
  if (risks.length) return risks[0];
  return DEVELOPMENT.test(prompt.normalize('NFKC')) && !WRITE_COMMAND.test(text) ? '' : 'action_requires_approval';
}

async function authorizeVoiceHandoff(store, { sourceSession, sourceTurnId, voice, body, scope, summary, prompt, sensitivity }) {
  const sourceSessionId = sourceSession.sessionId;
  const readonlyCategory = scope === 'readonly' && ALLOWED_VOICE_AUTO_HANDOFF_CATEGORIES.includes(body.readonlyCategory)
    ? body.readonlyCategory : '';
  const devIntake = scope === 'action' && body.actionCategory === DEV_INTAKE;
  const auditId = `vch_${randomUUID()}`;
  const base = { auditId, sourceSessionId, sourceTurnId, deviceId: voice.deviceId || '',
    ...(devIntake ? { actionCategory: DEV_INTAKE } : { readonlyCategory }),
    summary: sensitivity.highPrivacy ? '敏感请求' : devIntake ? '纯研发需求立项' : scope === 'readonly' ? '只读诊断' : '操作请求' };
  const fallback = (fallbackReason) => ({ ...base, authMode: 'manual_approval', fallbackReason,
    decisionExplanation: `${reasons[fallbackReason]}，本次须在网页「待你拍板」确认。` });
  if (voice.unavailable) return fallback('device_registry_unavailable');
  if (sourceTurnId !== body.sourceTurnId || sourceSessionId !== body.sourceSessionId) return fallback('voiceprint_unverified');
  const denied = requestRejection(body, scope, sensitivity, devIntake || readonlyCategory, summary, prompt);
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
    if (devIntake ? current.desiredConfig?.voiceprintAutoDevIntakeHandoff !== true
      : current.desiredConfig?.voiceprintAutoReadonlyHandoff !== true) {
      return claim(fallback(devIntake ? 'dev_intake_disabled' : 'auto_handoff_disabled'));
    }
    if (!current.desiredConfig.ownerProfileId || current.desiredConfig.ownerProfileId !== e.profileId) return claim(fallback('owner_not_bound'));
    if (!verifiedOwnerTurn(latest, sourceTurnId, current, scope)) return claim(fallback('voiceprint_unverified'));
    return claim({
      ...base, authMode: devIntake ? 'voiceprint_owner_dev_intake_auto' : 'voiceprint_owner_auto',
      decisionExplanation: devIntake
        ? '已通过 Owner 声纹验证且已开启纯研发需求直转，本次免审立项（仍走 PR、CI 与独立审校）。'
        : '已通过 Owner 声纹验证，属于只读诊断白名单，本次免审直通。',
      score: e.score, margin: e.margin, verifiedAt: e.verifiedAt,
    });
  }, { preserveUpdatedAt: true });
  return result || fallback('voiceprint_unverified');
}

module.exports = { ALLOWED_VOICE_AUTO_HANDOFF_CATEGORIES, DEV_INTAKE, voiceSource, authorizeVoiceHandoff };

'use strict';

const PRIVACY_RULES = Object.freeze([
  {
    id: 'personal_phone',
    regex: /\bphone_(?:action|snapshot|screenshot|status)\b|手机(?:屏幕|截图|画面|界面)|(?:查看|操作|控制|打开|读取)(?:我的|一下)?手机|\b(?:control|read|view|capture|check) (?:my |the )?phone\b/i,
  },
  {
    id: 'financial_or_trading',
    regex: /\b(?:trinity[-_ ]?alpha|brokerage|portfolio|trading\s+account|bank\s+account)\b|实盘|持仓|盈亏|券商|交易账户|银行卡|转账|账户余额|财务数据/i,
  },
  {
    id: 'corp_or_private_repo',
    regex: /\b(?:desktop-corp|corp[-_ ]?laptop|confidential)\b|公司电脑|公司代码|内部机密|薪资|工资条|报销单/i,
  },
  {
    id: 'personal_comms_or_pii',
    regex: /私人邮件|聊天记录|微信记录|私信内容|通讯录|身份证号?|手机号|家庭住址|银行密码/i,
  },
  {
    id: 'credentials_or_secrets',
    regex: /\b(?:api[-_ ]?key|access[-_ ]?token|auth[-_ ]?token|ssh[-_ ]?key|private[-_ ]?key|client[-_ ]?secret|password|cookie)\b|密钥|凭据|口令文件|令牌/i,
  },
]);

const HIGH_RISK_RULES = Object.freeze([
  {
    id: 'host_ops_or_restart',
    regex: /\b(?:host[- ]ops|systemctl|reboot|sudo|ota|firmware|deploy|restart\s+(?:service|gateway|host|worker))\b|宿主机运维|重启服务|重启宿主|刷机|刷固件|部署生产/i,
  },
  {
    id: 'destructive_or_irreversible',
    regex: /\b(?:rm\s+-rf|drop\s+table|force[- ]push|reset\s+--hard|truncate\s+table)\b|永久删除|清空数据库|强制推送|回滚生产/i,
  },
  {
    id: 'external_communication',
    regex: /\b(?:send\s+(?:email|mail|message)|slack|teams\s+message|post\s+public)\b|发邮件|发消息给|发微信|发飞书|发帖|对外发布/i,
  },
  {
    id: 'l3_policy_or_auth',
    regex: /\b(?:AGENTS\.md|humanBoundaryGate|superMaster\.js|superMasterVerifier\.js|permission\s+policy)\b|修改审批策略|改权限策略|绕过审批/i,
  },
]);

const PUBLIC_REPO_REDACTION_GUARDRAIL = '[隐私脱敏护栏] 来自客厅开放语音：向公开仓库（如 GitHub Issue/PR）写入时，仅提炼抽象技术需求，严禁原样粘贴口语原文、家人姓名、住址、账号、内网 IP 或个人隐私。';

function isVoiceFrontDeskSession(sourceSession) {
  if (!sourceSession || typeof sourceSession !== 'object') return false;
  if (sourceSession.deviceGateway === true || sourceSession.isVoiceSession === true) return true;
  if (String(sourceSession.phaseProfile || '').trim().toLowerCase() === 'stackchan') return true;
  const title = String(sourceSession.title || '').trim();
  if (/^stackchan\b/i.test(title)) return true;
  return false;
}

function matchRules(text, rules) {
  const hits = [];
  for (const rule of rules) {
    if (rule.regex.test(text)) hits.push(rule.id);
  }
  return hits;
}

function classifyChiefHandoffSensitivity({
  summary = '',
  prompt = '',
  sourceSession = null,
  isVoice: explicitIsVoice = null,
  scope = 'action',
  member = null,
  env = process.env,
} = {}) {
  const combined = `${String(summary || '')}\n${String(prompt || '')}`.slice(0, 8250);
  const privacyReasons = matchRules(combined, PRIVACY_RULES);
  const riskReasons = matchRules(combined, HIGH_RISK_RULES);
  const highPrivacy = privacyReasons.length > 0;
  const highRisk = riskReasons.length > 0;
  const isVoice = typeof explicitIsVoice === 'boolean' ? explicitIsVoice : isVoiceFrontDeskSession(sourceSession);

  // Voice front-desk readonly queries that touch high-privacy domains (financial/corp/PII/secrets)
  // must NOT auto-execute and read sensitive details aloud in a shared room.
  const voicePrivacyGateRequired = scope === 'readonly' && isVoice && highPrivacy;

  // Opt-in direct auto-approval for authenticated non-voice Owner sessions on low-risk,
  // non-private code/PR handoffs (still protected downstream by isolated worktree + CI + Critic + L3 gate).
  const autoApproveFlag = String(env?.HUB_AUTO_APPROVE_OWNER_LOW_RISK_HANDOFF || '').trim() === '1';
  const autoApproveEligible = scope === 'action'
    && autoApproveFlag
    && !isVoice
    && member?.role === 'owner'
    && !highPrivacy
    && !highRisk;

  return {
    isVoice,
    highPrivacy,
    highRisk,
    privacyReasons,
    riskReasons,
    voicePrivacyGateRequired,
    autoApproveEligible,
  };
}

function buildPublicRepoRedactionGuardrail(sourceSession, { isVoice = null } = {}) {
  const voice = typeof isVoice === 'boolean' ? isVoice : isVoiceFrontDeskSession(sourceSession);
  return voice ? PUBLIC_REPO_REDACTION_GUARDRAIL : '';
}

module.exports = {
  PUBLIC_REPO_REDACTION_GUARDRAIL,
  isVoiceFrontDeskSession,
  classifyChiefHandoffSensitivity,
  buildPublicRepoRedactionGuardrail,
};

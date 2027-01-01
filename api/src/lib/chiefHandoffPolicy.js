'use strict';

const PRIVACY_RULES = Object.freeze([
  {
    id: 'personal_phone',
    regex: /\bphone_(?:action|snapshot|screenshot|status)\b|手机(?:屏幕|截图|画面|界面|控制|操作)|(?:查看|操作|控制|打开|读取|远程操控)(?:我的|一下)?手机|\b(?:control|read|view|capture|check) (?:my |the )?phone\b/i,
  },
  {
    id: 'financial_or_trading',
    regex: /\b(?:trinity[-_ ]?alpha|brokerage|portfolio|live trading|trading\s+account|bank\s+account|trade stocks)\b|实盘|持仓|盈亏|券商|交易账户|金融交易|买入|卖出|银行卡|转账|账户余额|财务数据/i,
  },
  {
    id: 'corp_or_private_repo',
    regex: /\b(?:desktop-corp|corp[-_ ]?laptop|confidential|private repo(?:sitory)?)\b|公司(?:电脑|代码|机密|内部)|内部机密|私有仓库|薪资|工资条|报销单/i,
  },
  {
    id: 'personal_comms_or_pii',
    regex: /\b(?:personal data|private messages?|pii|phone number)\b|个人(?:隐私|信息|数据)|私人邮件|聊天记录|微信记录|私信内容|通讯录|身份证号?|手机号|家庭住址|银行密码/i,
  },
  {
    id: 'credentials_or_secrets',
    regex: /\b(?:api[-_ ]?key|access[-_ ]?token|auth[-_ ]?token|ssh[-_ ]?key|private[-_ ]?key|client[-_ ]?secret|secrets?|credentials?|password|cookie)\b|密钥|私钥|凭据|密码|口令|令牌/i,
  },
]);

const HIGH_RISK_RULES = Object.freeze([
  {
    id: 'cost_or_financial',
    regex: /\b(?:spend|pay|payment|purchase|buy|paid|billing|place (?:an? )?order|cloud (?:resources?|servers?|instances?)|provision|subscribe)\b|花钱|费用|付费|收费|扣费|充值|支付|付款|下单|购买|采购|续费|开通|云资源|云服务器|云主机|云实例|扩容/i,
  },
  {
    id: 'host_ops_or_restart',
    regex: /\b(?:host[- ]ops|cross[- ]host|systemctl|system service|reboot|sudo|ota|firmware|(?:re)?deploy(?:ment)?|restart|shutdown|production|kubectl|ssh|release|merge|git push)\b|运维|跨(?:主机|机器)|重启|部署|刷机|刷(?:写)?固件|生产(?:环境|配置|服务|参数)|系统服务|启停|停机|关机|停服|(?:启动|停止|关闭|升级)(?:网关|主机|服务)|上线|发版|合并/i,
  },
  {
    id: 'destructive_or_irreversible',
    regex: /\b(?:delete|remove|erase|wipe|irreversible|rm\s+-\w+|drop\s+(?:table|database)|force[- ]push|push\b[^\n;]*(?:--force|-f)|reset\s+--hard|truncate\s+table)\b|删除|清空|删库|删掉|抹除|强推|强制推送|不可逆|回滚生产/i,
  },
  {
    id: 'external_communication',
    regex: /\b(?:send|email|slack|teams\s+message|post\s+public\w*|publish|tweet|external communication)\b|(?:发|发送|群发)(?:一封|一条|个)?(?:邮件|消息|短信|微信|飞书)|发帖|外联|对外(?:发布|通信|沟通|发送)|公开(?:表态|发言|发布)/i,
  },
  {
    id: 'l3_policy_or_auth',
    regex: /\b(?:AGENTS\.md|humanBoundaryGate|superMaster\w*\.js|human-approval-paths|permissions?|approval|authorization|authentication|auth|guardrails?|protected paths?|security|bypass|skip (?:CI|critic))\b|\.github[\\/]workflows|\.copilot[\\/]|审批|权限|鉴权|认证|安全(?:护栏|策略|规则|边界)|保护路径|门禁|绕过|跳过(?:CI|审校|Critic)/i,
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
  const combined = `${String(summary || '')}\n${String(prompt || '')}`.slice(0, 8250)
    .normalize('NFKC').replace(/\p{Cf}/gu, '').replace(/(?<=\p{Script=Han})[ \t]+(?=\p{Script=Han})/gu, '');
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

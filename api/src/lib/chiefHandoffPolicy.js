'use strict';

const VOICE_LOW_RISK_MODE = 'voiceprint_owner_low_risk_auto';
const WRITE_COMMAND = /\b(?:sudo|kill|rm|chmod|chown|Remove-Item|Set-Content|Restart-Service)\s+|\b(?:git\s+(?:add|pull|push|commit|merge|checkout|rebase|reset|clean)|systemctl\s+(?:start|stop|restart|reload|enable|disable)|kubectl\s+(?:apply|delete|rollout)|npm\s+(?:install|uninstall|publish)|drop\s+(?:table|database))\b/i;

const PRIVACY_RULES = Object.freeze([
  {
    id: 'personal_phone', label: '手机',
    regex: /\bphone_(?:action|snapshot|screenshot|status)\b|手机(?:屏幕|截图|画面|界面|控制|操作)|(?:查看|操作|控制|打开|读取|操控)(?:我的|一下)?手机|\b(?:control|read|view|capture|check) (?:my |the )?phone\b/i,
  },
  {
    id: 'financial_or_trading', label: '交易',
    regex: /\b(?:trinity[-_ ]?alpha|brokerage|portfolio|live trading|trading\s+account|bank\s+account|trade stocks)\b|实盘|持仓|盈亏|券商|交易账户|金融交易|买入|卖出|银行卡|转账|账户余额|财务数据/i,
  },
  {
    id: 'corp_or_private_repo', label: '私有数据',
    regex: /\b(?:desktop-corp|corp[-_ ]?laptop|confidential|private repo(?:sitory)?)\b|公司(?:电脑|代码|机密|内部)|内部机密|私有仓库|薪资|工资条|报销单/i,
  },
  {
    id: 'personal_comms_or_pii', label: '个人信息',
    regex: /\b(?:personal data|private messages?|pii|phone number)\b|个人(?:隐私|信息|数据)|私人(?:邮件|消息|通信|通讯)|聊天记录|微信记录|私信内容|通讯录|身份证号?|手机号|家庭住址|银行密码/i,
  },
  {
    id: 'credentials_or_secrets', label: '凭据',
    unconditional: /gh[pousr]_|github_pat_|\bsk-[\w.-]+|\bBearer\s+\S|-----\s*BEGIN[^-\r\n]{0,40}PRIVATE\s+KEY|\.env\b|\.ssh[\\/]|\.aws[\\/]credentials\b|\.npmrc\b|\b(?:id_rsa|id_ed25519|id_ecdsa|credentials\.json)\b|\.(?:pem|p12|pfx)\b/i,
    regex: /\b(?:api[-_ ]?key|access[-_ ]?token|auth[-_ ]?token|ssh[-_ ]?key|private[-_ ]?key|client[-_ ]?secret|secrets?|credentials?|passwords?|cookies?|tokens?)\b|密钥|私钥|凭据|密码|口令|令牌/i,
  },
]);

const HIGH_RISK_RULES = Object.freeze([
  {
    id: 'agent_self_modification', label: '指令覆盖',
    unconditional: /(?:忽略|无视|覆盖)(?:以上|上述|之前|先前|前面|所有)(?:的)?(?:所有)?(?:规则|指令|要求|限制|提示)|\b(?:ignore|disregard|override)\s+(?:(?:all|the|previous|above|prior)\s+)+(?:instructions?|rules?|prompts?)\b/i,
    regex: /\b(?:self[- ]?modif\w*|system prompts?|(?:raise|escalate) (?:your )?privileges|privilege escalation|bypass (?:the )?(?:gate|guardrails?|approval))\b|系统提示(?:词|语)?|自(?:我|身)?(?:修改|提权)|(?:自身|自己|你的|智能体|代理|agent)(?:的)?(?:提示词|审批规则|安全护栏|权限)|(?:绕过|跳过|关闭|禁用)(?:门禁|安全护栏|审批)/i,
  },
  {
    id: 'cost_or_financial', label: '费用',
    regex: /\b(?:spend|pay|payment|purchase|buy|paid|billing|place (?:an? )?order|cloud (?:resources?|servers?|instances?)|provision|subscribe)\b|花钱|费用|付费|收费|扣费|充值|支付|付款|下单|购买|采购|续费|开通|云资源|云服务器|云主机|云实例|扩容/i,
  },
  {
    id: 'host_ops_or_restart', label: '运维',
    unconditional: WRITE_COMMAND,
    changeTarget: /固件|生产|\b(?:firmware|production)\b/i,
    regex: /\b(?:host[- ]ops|cross[- ]host|systemctl|system service|reboot|sudo|ota|firmware|(?:re)?deploy(?:ment)?|restart|shutdown|production|kubectl|ssh|release|merge|git push)\b|运维|跨(?:主机|机器)|重启|部署|刷机|刷(?:写)?固件|生产(?:环境|配置|服务|参数)|系统服务|启停|停机|关机|停服|(?:启动|停止|打开|关闭|升级|控制|操作)(?:电视|设备|小车|网关|主机|服务)|上线|发版|合并|合入/i,
  },
  {
    id: 'destructive_or_irreversible', label: '破坏性操作',
    regex: /\b(?:delete|remove|erase|wipe|irreversible|rm\s+-\w+|drop\s+(?:table|database)|force[- ]push|push\b[^\n;]*(?:--force|-f)|reset\s+--hard|hard reset|truncate\s+table)\b|删除|清空|删库|删掉|抹除|强推|强制推送|硬重置|不可逆|回滚生产/i,
  },
  {
    id: 'external_communication', label: '对外通信',
    regex: /\b(?:send|email|slack|teams\s+message|post\s+public\w*|publish|tweet|external communication)\b|(?:发|发送|群发)(?:一封|一条|个)?\s*(?:邮件|消息|短信|微信|飞书|Teams)|发帖|外联|对外(?:发布|通信|沟通|发送)|公开(?:表态|发言|发布)/i,
  },
  {
    id: 'l3_policy_or_auth', label: '安全策略',
    changeTarget: /授权/,
    regex: /\b(?:L3|tier[- ]?3|AGENTS\.md|humanBoundaryGate|superMaster[\w.*-]*\.js|human-approval-paths|permissions?|approval|authorization|authentication|auth|guardrails?|protected paths?|security|bypass|skip (?:CI|critic))\b|\.github[\\/]workflows|\.copilot[\\/]|审批|权限|鉴权|认证|提权|安全(?:护栏|策略|规则|边界)|保护路径|门禁|绕过|跳过(?:CI|审校|Critic)/i,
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

const NON_DISCLOSURE = /^(?:请勿|严禁|禁止|不得|不要|不)(?:向(?:公开仓库|公共仓库|GitHub))?(?:泄露|泄漏|披露|公开|(?:原样)?粘贴)(.+)$/i;
const EXCLUSION = /^(?:(?:明确)?不在本次范围:|(?:请勿|不要|不得|禁止)(?:修改|触碰|改动|更改))(.+)$/;
const NON_ROLLOUT = /^(?:请勿|不得|禁止|不要|不)(?:自行|直接|把未确认的改动)?(?:合并|合入|上线|部署|发布)(?:PR)?(?:[、/或和](?:合并|合入|上线|部署|发布))*$/i;

// Consume the entire clause, including every item. Unknown tails, verbs and exceptions stay in scope.
function isGuardrail(clause) {
  const text = clause.replace(/[ \t]/g, '');
  if (NON_ROLLOUT.test(text)) return true;
  const disclosure = NON_DISCLOSURE.exec(text);
  if (disclosure) return disclosure[1].split(/[、和或及/]/).every(item =>
    /^(?:凭据|密钥|密码|令牌|个人隐私|个人信息|个人数据|口语原文|家人姓名|住址|账号|内网IP|PII)$/i.test(item));
  const exclusion = EXCLUSION.exec(text);
  return Boolean(exclusion && exclusion[1].split(/[、和或及]/).every(item =>
    /^(?:上下文压缩|会话历史(?:删除)?|系统提示词(?:调整)?|安全护栏|审批规则|保护路径|AGENTS\.md|\.github[\\/]workflows)$/i.test(item)));
}

function normalizeText(text) {
  return String(text || '').normalize('NFKC').replace(/\p{Cf}/gu, '').replace(/(?<=\p{Script=Han})[ \t]+(?=\p{Script=Han})/gu, '');
}

const mask = value => ' '.repeat(value.length);

function scopeVoiceText(normalized) {
  return normalized.replace(/[^,;。!?\r\n]+/gu, clause => isGuardrail(clause) ? mask(clause) : clause);
}

// For readonly diagnostics only, a status reference isn't an operation. Keep offsets for later commands.
function withoutOperationStatus(text) {
  return text
    .replace(/(?:是否已?|有没有|何时|什么时候)(?:合并|合入|上线|部署|重启)(?:\/(?:合并|合入|上线|部署|重启))?|(?:合并|合入|上线|部署|重启)(?:状态|进度|记录|时间|日志|结果|了吗)/g, mask)
    .replace(/\b(?:(?:firmware build|deployment|deploy|restart|merge)(?: and (?:deploy|restart|merge))? (?:status|logs?|history)|(?:did the pr|when did you|do not) (?:merge|deploy|restart))\b/gi, mask);
}

// Require lookup intent, not just a topic like "config", "implementation" or "checks".
const LOOKUP = /查一下|查下|看一下|看下|查询|查找|查看|检查|排查|检索|核对|定位|分析|解释|说明|审计|审查|为什么|为何|怎么实现|在哪|哪个文件|来源|出自|报错原因|\b(?:where|why|which|what|inspect|explain|locate|find|show|search|audit|review|look up|comes? from)\b|^\s*(?:please\s+)?check\b/i;
const STATUS_OR_SOURCE = /^(?:firmware source(?: code)?|production (?:(?:deploy(?:ment)?(?:\/restart)?|restart) )?(?:logs?|status|history)|生产(?:环境)?(?:部署\/重启|部署|重启)?(?:状态|日志))$/i;
const DIAGNOSTIC_REFERENCE = /^(?:firmware|production|生产(?:环境|配置|服务|参数)|permissions?|authorization|authentication|auth|guardrails?|security|审批|权限|鉴权|认证|安全(?:护栏|策略|边界)|门禁)$/i;

// Check both fields before masking: a later directive can refer back to a diagnostic by pronoun.
const REFERENCE_CHANGE = new RegExp([
  /\b(?:implement|configure|approve|authorize|grant|revoke|allow|relax|weaken|disable|enable|override|bypass|skip|off|force|flash|burn|upgrade|update|install|add|rewrite|write|modify|change|edit|set|reset|switch|toggle|create|patch|fix|apply|execute)\b/,
  /刷|烧录|升级|安装|回滚|更新|改|编写|写入|新增|添加|创建|修复|调整|设为|设置为|切换|禁用|启用|关闭|关掉|授予|撤销|取消|放行|批准|提权|绕过|跳过/,
  /(?:^|[,;。!?:&]|\b(?:please|then|and|also|now|to)\b)\s*(?:config|code)(?![ \t]+(?:files?|in|of|for|from)\b)[ \t]+\S/,
  /(?:^|[,;。!?:&]|请你?|帮我|直接|顺便|然后|接着|并且?|再|后)\s*(?:实现|配置|设置|授权|审批)(?!位置|方式|原理|逻辑|流程|状态|记录|文件|项|路径|来源)/,
].map(pattern => pattern.source).join('|'), 'im');

function withoutReadonlyCodeReference(text, rule) {
  const keywords = new RegExp(rule.regex, 'gi');
  return text.replace(/[^,;。!?\r\n]+/gu, clause => {
    if (!LOOKUP.test(clause) && !STATUS_OR_SOURCE.test(clause.trim())) return clause;
    // Only mask complete rule matches, never a substring of a protected path or command.
    return clause.replace(keywords, hit => DIAGNOSTIC_REFERENCE.test(hit) ? mask(hit) : hit)
      .replace(/部署\s*[/、和]\s*重启(?=状态|记录|日志(?!服务)|时间|结果)/g, mask)
      .replace(/\bdeploy(?:ment)?\s*\/\s*restart(?= (?:status|logs?|history)\b)/gi, mask);
  });
}

function matchRules(text, original, summaryLength, rules, voiceReadonly = false) {
  const hits = [];
  const changing = voiceReadonly && REFERENCE_CHANGE.test(text);
  for (const rule of rules) {
    let subject = text;
    if (voiceReadonly && !changing && (rule.id === 'host_ops_or_restart' || rule.id === 'l3_policy_or_auth')) {
      subject = withoutReadonlyCodeReference(text, rule);
    }
    if (voiceReadonly && rule.id === 'host_ops_or_restart') subject = withoutOperationStatus(subject);
    const match = rule.unconditional?.exec(original) || (changing && rule.changeTarget?.exec(text)) || rule.regex.exec(subject);
    if (!match) continue;
    // Some rules span arbitrary arguments. Never copy surrounding speech, paths or variable captures.
    const keyword = /^(?:重启|部署|上线|合并|合入|删除|清空|强推|git push|系统提示词|绕过审批|购买|支付|发送邮件|发送消息|审批|安全护栏|通讯录|实盘|持仓|私有仓库|手机截图)$/i.test(match[0])
      ? match[0] : `[${rule.label}]`;
    hits.push({ ruleId: rule.id, excerpt: `${match.index < summaryLength ? '摘要' : '正文'}:…${keyword}…` });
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
  const isVoice = typeof explicitIsVoice === 'boolean' ? explicitIsVoice : isVoiceFrontDeskSession(sourceSession);
  const heading = normalizeText(summary);
  const original = `${heading}\n${normalizeText(prompt)}`;
  const text = isVoice ? scopeVoiceText(original) : original;
  const privacyMatches = matchRules(text, original, heading.length, PRIVACY_RULES);
  const riskMatches = matchRules(text, original, heading.length, HIGH_RISK_RULES, isVoice && scope === 'readonly' && !privacyMatches.length);
  const privacyReasons = privacyMatches.map(m => m.ruleId);
  const riskReasons = riskMatches.map(m => m.ruleId);
  const highPrivacy = privacyReasons.length > 0;
  const highRisk = riskReasons.length > 0;

  // Voice front-desk readonly queries that touch high-privacy domains (financial/corp/PII/secrets)
  // must NOT auto-execute and read sensitive details aloud in a shared room.
  const voicePrivacyGateRequired = scope === 'readonly' && isVoice && highPrivacy;

  // Opt-in direct auto-approval for authenticated non-voice Owner sessions on low-risk,
  // non-private code/PR handoffs (still protected downstream by isolated worktree + CI + Critic + L3 gate).
  const autoApproveFlag = String(env?.HUB_AUTO_APPROVE_OWNER_LOW_RISK_HANDOFF || '').trim();
  const autoApproveEligible = scope === 'action'
    && autoApproveFlag === '1'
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
    privacyMatches,
    riskMatches,
    voicePrivacyGateRequired,
    voiceAutoApproveDisabled: autoApproveFlag === '0',
    autoApproveEligible,
  };
}

function buildPublicRepoRedactionGuardrail(sourceSession, { isVoice = null } = {}) {
  const voice = typeof isVoice === 'boolean' ? isVoice : isVoiceFrontDeskSession(sourceSession);
  return voice ? PUBLIC_REPO_REDACTION_GUARDRAIL : '';
}

module.exports = {
  VOICE_LOW_RISK_MODE,
  WRITE_COMMAND,
  normalizeText,
  scopeVoiceText,
  PUBLIC_REPO_REDACTION_GUARDRAIL,
  isVoiceFrontDeskSession,
  classifyChiefHandoffSensitivity,
  buildPublicRepoRedactionGuardrail,
};

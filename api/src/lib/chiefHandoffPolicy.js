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
    // Prefer the actual operation over an earlier topic in the audit excerpt.
    readonlyCommand: /重启|部署|合并|合入|上线|(?:刷(?!新)(?:写|入)?|烧录)(?:一下|下|个)?[\p{Script=Han}\w-]{0,8}固件|(?:^|[,;。!?:]|请|帮我|并|然后|顺便)[ \t]*(?:实现|配置|升级|更新)(?:一下)?(?:设备|原厂)?固件/mu,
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
    readonlyCommand: /授权为(?!什么|何)|(?:^|[,;。!?:]|请|帮我|并|然后|顺便)[ \t]*(?:配置|设置)(?:一下)?授权/m,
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

// A sentence boundary ends lookup scope; a dot inside a filename does not.
const CLAUSE = /(?:[^,;:。!?\r\n.]|\.(?!\s|$))+/gu;
const STATUS_OR_SOURCE = /^(?:firmware source(?: code)?|production (?:(?:deploy(?:ment)?(?:\/restart)?|restart) )?(?:logs?|status|history)|生产(?:环境)?(?:部署\/重启|部署|重启)?(?:状态|日志))$/i;
// These status and non-write forms must consume a whole clause, never a command prefix.
const STATUS_CLAUSE = new RegExp([
  /(?:提交|部署|重启|合并)(?:记录|日志|状态|进度)(?:[和与、](?:提交|部署|重启|合并)(?:记录|日志|状态|进度))*/,
  /(?:之前|此前|上次|最近)?提交过的(?:需求|工单|任务)(?:进展|进度|状态)(?:如何|怎样|怎么样)/,
  /(?:这个|该|那个)?\s*(?:bug|问题|故障)\s*修复了(?:吗|没)/,
  /(?:是否已|有没有)(?:更新|停止|升级|开启|关闭)(?:[、和或](?:更新|停止|升级|开启|关闭))*/,
  /(?:不要|无需|请勿)(?:执行|进行)?(?:任何)?写操作/,
  /(?:PR|服务|设备)\s*(?:是否已?|有没有|何时|什么时候)(?:合并|合入|上线|部署|重启)(?:\/(?:合并|合入|上线|部署|重启))?/,
  /when did you (?:merge|deploy|restart) (?:the )?(?:service|server|gateway|pr)/,
].map(pattern => `^(?:${pattern.source})$`).join('|'), 'i');

function withoutDiagnosticStatus(text) {
  return withoutOperationStatus(text
    .replace(CLAUSE, clause => STATUS_CLAUSE.test(clause.trim()) || STATUS_OR_SOURCE.test(clause.trim()) ? mask(clause) : clause)
    .replace(/部署[ \t]*[/、和][ \t]*重启(?=状态|记录|日志(?!服务)|时间|结果)/g, mask)
    .replace(/\bdeploy(?:ment)?[ \t]*\/[ \t]*restart(?= (?:status|logs?|history)\b)/gi, mask));
}

// Require lookup intent, not just a topic like "config", "implementation" or "checks".
const LOOKUP = /查一下|查下|看一下|看下|查询|查找|查看|检查|排查|检索|核对|核查|对比|定位|分析|解释|说明|审计|审查|为什么|为何|怎么实现|如何实现|在哪|哪个文件|来源|出自|报错原因|^刷新固件更新日志$|^查.{0,32}(?:日志|状态|情况|进度|报错|断链|时间线)$|\b(?:where|why|how|which|what|inspect|explain|locate|find|show|search|audit|review|look up|comes? from)\b|^\s*(?:please\s+)?check\b/i;
const NEUTRAL_HEADING = /^(?:只读诊断|只读查询|只读检查|只读分析|readonly\s+diagnostics?)$/i;
const DIAGNOSTIC_REFERENCE = /^(?:firmware|production|生产(?:环境|配置|服务|参数)|permissions?|authorization|authentication|auth|guardrails?|security|审批|权限|鉴权|认证|安全(?:护栏|策略|边界)|门禁)$/i;

// A lookup in one field cannot excuse a directive in the other, even if its object is implicit.
const DIRECTIVE = new RegExp([
  /[把将]|改|修正|修bug|写入|写文件|写代码|写操作|落盘|新建|创建|删除|删掉|移除|去掉|清空|清理|覆盖|替换/,
  /安装|卸载|回滚|部署|重启|重置|启动|停止|关机|刷(?!新)|烧录|执行|开启|关闭|打开|关掉|停用|停掉|切换|禁用|启用|绑定|解绑|调整|设置为|设为/,
  /推送|提交|合并|合入|上线|(?:提|开)(?:一个|个)?pr|派发|派(?:一[张个]?|个)?(?:工|写)?单|下发|发版|发布|绕过|忽略|下单|购买|付款|支付|强推|发帖|发送|发(?:消息|邮件|微信|飞书)/,
  /批准|放行|授予|撤销|取消|提权|跳过|编写|添加|重构|解锁|放开|放宽|弱化|加白|白名单|黑名单|拉黑|打补丁|热修|热更/,
  /通过|同意|允许|准许|许可|批复|免审|豁免|松绑|指派|分配|赋予|重载|重新加载|拉起|终止|暂停|恢复|回退|还原|更换|迁移|导入|导出|保存|处理(?:掉|它|一下|这个|此事)/,
  /下线|停服|开服|切流|吊销|轮换|签发|驳回|拒绝|作废|注销|销毁|重建|覆写|调低|调高|调宽|收紧|解禁|解封|封禁|设定|指定/,
  /\b(?:write|rewrite|edit|modify|change|update(?![ \t]+(?:logs?|history|status|notes?)\b)|set|switch|toggle|enable|disable|activate|deactivate|bind|unbind|rotate|reset|restart|reboot|stop|shutdown|fix|patch|refactor|install|reinstall|uninstall|upgrade|downgrade|deploy|redeploy|rollback|revert)\b/,
  /\b(?:delete|remove|erase|wipe|drop|clear|purge|create|add|insert|append|submit|push|commit|merge|dispatch|send|apply|overwrite|execute|run|invoke|trigger|bypass|circumvent|ignore|disregard|skip|approve|authorize|grant|revoke|allow|permit|forbid|deny|relax|weaken|override|force)\b/,
  /\b(?:setup|set\s+up|adjust|tweak|tune|alter|turn\s+(?:on|off)|turn\s+(?:[\w-]+\s+){1,5}(?:on|off))\b/,
  /\b(?:start|reload|launch|boot|pause|resume|scale|migrate|drain|recover|restore|rebuild|recreate|flush|sync|prune|clean|cleanup|mount|unmount|register|unregister|publish|unpublish|release|demote|cancel|abort|retry|rerun|schedule|queue|kill|terminate)\b/,
  /\b(?:replace|swap|substitute|assign|reassign|unset|rename|move|copy|clone|generate|save|store|persist|upload|download|import|export|expose|hide|archive|mute|silence|make|do\s+(?:it|this|that|so))\b/,
  /\b(?:loosen|tighten|accept|confirm|pass|agree|reject|ban|unban|waive|exempt|lift|lower)\b/,
  /\b(?:flash|reflash|burn|unlock|lock|whitelist|allowlist|blacklist|blocklist|denylist|unblock|provision|reconfigure|promote|elevate|escalate|open|close|shut\s+down|roll\s+back|(?:raise|file)\s+(?:(?:a|an|the)\s+)?(?:pr|pull request|issue|work order))\b/,
].map(pattern => pattern.source).join('|'), 'i');

const ACTION_SEQUENCE = /请你?|帮我?|麻烦|直接|顺便|顺手|同时|自行|自动|按需|后(?!端|台)|接着|并且?|再|立即|马上|立刻|现在(?!的)|先|去|重新|手工|手动|给|(?<!因)为(?!什么|何)|把|将|(?<![核比配])对(?!比|应|象)|向|往|私下|悄悄|偷偷|秘密|暗中|另行|尽快|强行|强制|临时|一并|顺带|顺势|继续|尝试|准备|打算|单独|批量|\b(?:then|and|also|now|please)\b/i;
const NOUN_CONTEXT = /(?:^|的|安全护栏|生产|权限|鉴权|认证|授权|审批|固件|设备|默认|当前|现有|系统|服务|网络|路由|日志|环境|里|中|查看|检查|查询|分析|说明|定位|核对|查一下|查下|看一下|看下)$/;
// Consume the whole object: even a noun like 参数 can introduce an assignment (参数为 1).
const CONFIG_DESCRIPTION = /^(?:(?:的|和|与|、)?(?:文件|项|路径|位置|来源|说明|结构|格式|参数|内容|字段|值|差异|对比|列表|读取|加载|校验|检查|报错|错误|出现错误|日志|状态|记录|历史|更新)){1,5}$/;
const CONFIG_QUESTION = /^(?:文件|项|参数|值|路径|位置|来源)?(?:的(?:路径|位置|来源))?(?:在哪(?:里|儿|个文件|个目录|一行)?(?:读取|加载|定义)?|(?:为什么|为何|怎么|如何|是否|有没有)(?:报错|出错|读取|加载|生效|失败|变化)|吗)$/;
const APPROVAL_DESCRIPTION = /^(?:门禁|流程|规则|策略|边界|机制|逻辑|代码|源码|校验|检查|配置|设置|状态|记录|历史|日志|更新|列表|条件|来源|方式|原因)(?:(?:的|和|与|、)?(?:安全边界|安全护栏|权限|配置|设置|规则|记录|历史|日志|状态|列表|来源|原因)){0,4}(?:是(?:怎么|如何)实现的|在哪(?:里|个文件)?|吗)?$/;
const HISTORY_DESCRIPTION = /^(?:的?(?:日志|记录|历史|时间|状态|进度|结果|失败|成功|原因|内容|说明|列表|问题|变化|差异)(?:原因|时间|记录|日志|列表)?|(?:了|过)(?:什么|哪些)(?:问题|内容|功能|表情|变化)?|了(?:吗|没)|过吗)$/;

function isReadonlyUsage(word, before, after) {
  if (ACTION_SEQUENCE.test(before) || ACTION_SEQUENCE.test(after)) return false;
  const noun = NOUN_CONTEXT.test(before);
  if (word === '实现') {
    if (/(?:怎么|如何)$/.test(before)) return /^(?:的|的呢)?$/.test(after);
    return noun && /^(?:的)?(?:位置|方式|原理|逻辑|流程|代码|源码|细节|机制|在哪)(?:在哪(?:里|个文件)?|(?:和|与|、)(?:审批|授权)(?:记录|状态|流程))?$/.test(after);
  }
  if (word === '配置' || word === '设置') {
    return noun && (!after || CONFIG_DESCRIPTION.test(after) || CONFIG_QUESTION.test(after));
  }
  if (word === '审批' || word === '授权') {
    if (!noun && !/(?:和|与|、)$/.test(before)) return false;
    return APPROVAL_DESCRIPTION.test(after) || /^(?:和|与|、)权限(?:设置|配置)在哪(?:里|个文件)(?:读取|加载)?$/.test(after)
      || (before.endsWith('的') && /^(?:为什么|为何|$)/.test(after));
  }
  return (noun || /(?:配置|设置|和|与|、)$/.test(before)) && HISTORY_DESCRIPTION.test(after);
}

// Match the entire prefix of this predicate, not a question word followed by an arbitrary token gap.
const QUESTION_SUBJECT = /^(?:(?:the|this|that|our|these|those)\s+)?(?:(?:auth|security|permissions?|firmware|production|authentication|authorization)\s+)?(?:files?|modules?|services?|routers?|handlers?|functions?|methods?|classes|class|components?|systems?|applications?|apps?|code|config)$/i;
function isQuestionPredicate(before) {
  const question = /^(?:(which|what)|(?:where|how|why)\s+(?:does|do|did))\s+(.+)$/i.exec(before.trim());
  if (!question) return false;
  const [, determinative, subject] = question;
  return QUESTION_SUBJECT.test(subject) || (!determinative && /^(?:we|it|they)$/i.test(subject));
}

const SECOND_ACTION = /\b(?:so\s+(?:you|we|it)\s+can|to\s+go|go\s+(?:ahead|config|code)|help\s+me|let(?:['’]s|\s+us)|then|also|now|just|immediately|(?:can|could|will|would|should|must)\s+you)\b/i;
const COMMAND_LEAD = /(?:^|[:&]|\s\/\s|\b(?:please|go|to|can|could|will|would|should|must)\b)[ \t]*$/i;
const NOUN_MODIFIER = /\b(?:the|this|that|our|its|my|current|default|existing|production|firmware|auth|security|guardrails?|permissions?|authentication|authorization|device|system|service|network|router|source|custom|stock|power-off|sign-off|which|what)\s+$/i;
const NOUN_SUFFIX = /^\s+(?:in|of|from|under|at|inside|within|is|are|was|were|returns?|handles?|lives?)\b/i;
const NOUN_CONTINUATION = /^\s+(?:and|or|that|which|for|implements?|configures?|files?|paths?|locations?|checks?)\b/i;
const ENGLISH_ACTION = /\b(?:implements?|configures?|config|code)\b/gi;
const CHINESE_ACTION = /实现|配置|设置|授权|审批|更新|升级|修复|新增/g;
const COORDINATED_NOUN = /^(?:(?:auth(?:entication|orization)?|permissions?|security|guardrails?|(?:stock\s+)?firmware|production|deployment|restart|approval)(?:\s+(?:checks?|logs?|status|history|rules?|guardrails?|code|config))?|(?:code|config)\s+(?:in|under|from|at|inside|within)\s+[`'"\w./-]+(?:\s+for\s+(?:GET|HEAD)\s+\S+)?|[`'"]?[\w./-]+\.\w+[`'"]?)$/i;

function isReadonlyNoun(word, before, after) {
  if (before.endsWith('.') || /^\.\w/.test(after)) return true;
  if (COMMAND_LEAD.test(before)) return false;
  if (NOUN_MODIFIER.test(before)) return !after.trim() || NOUN_SUFFIX.test(after) || NOUN_CONTINUATION.test(after);
  if (!NOUN_SUFFIX.test(after)) return false;
  if (/^\s*(?:please\s+)?(?:show|check|inspect|review|find|locate|explain|audit|look up)\s+$/i.test(before)) return true;
  return /^code$/i.test(word) ? /\bconfig\s+and\s+$/i.test(before) : /\bcode\s+and\s+$/i.test(before);
}

function hasWriteOrDirectiveIntent(clause, heading) {
  if (NEUTRAL_HEADING.test(clause)) return !heading;
  if (!LOOKUP.test(clause) && !STATUS_OR_SOURCE.test(clause)) return true;
  // A quoted source path can contain a verb (e.g. `src/boot`), not a free-form quoted instruction.
  const prose = clause.replace(/`(?:[\w.-]+[\\/])+[\w.-]+`/g, mask);
  if (DIRECTIVE.test(prose) || SECOND_ACTION.test(clause) || /并且?|然后|接着|顺便|顺手|同时/.test(clause)) return true;
  for (const tail of clause.split(/\b(?:and|or)\b|&/i).slice(1)) {
    const next = tail.trim();
    if (next && !COORDINATED_NOUN.test(next) && !/^(?:check|inspect|review|show|explain|find|locate|audit|search|look up)\b/i.test(next)) return true;
  }
  for (const { 0: word, index } of clause.matchAll(CHINESE_ACTION)) {
    if (!isReadonlyUsage(word, clause.slice(0, index).trimEnd(), clause.slice(index + word.length).trimStart())) return true;
  }
  for (const { 0: word, index } of clause.matchAll(ENGLISH_ACTION)) {
    const before = clause.slice(0, index);
    if (/^(?:code|config)$/i.test(word)) {
      if (!isReadonlyNoun(word, before, clause.slice(index + word.length))) return true;
    } else if (!isQuestionPredicate(before)) return true;
  }
  return false;
}

function rejectedClauseIndex(text, summaryLength) {
  for (const [field, offset] of [[text.slice(0, summaryLength), 0], [text.slice(summaryLength + 1), summaryLength + 1]]) {
    for (const { 0: raw, index } of withoutDiagnosticStatus(field).matchAll(CLAUSE)) {
      const clause = raw.trim();
      if (clause && hasWriteOrDirectiveIntent(clause, offset === 0)) return offset + index;
    }
  }
  return -1;
}

function withoutReadonlyCodeReference(text, rule) {
  const keywords = new RegExp(rule.regex, 'giu');
  return text.replace(CLAUSE, clause => {
    if (!LOOKUP.test(clause) && !STATUS_OR_SOURCE.test(clause.trim())) return clause;
    // Only mask complete rule matches, never a substring of a protected path or command.
    return clause.replace(keywords, hit => DIAGNOSTIC_REFERENCE.test(hit) ? mask(hit) : hit);
  });
}

function matchRules(text, original, summaryLength, rules, voiceReadonly = false) {
  const hits = [];
  const rejected = voiceReadonly ? rejectedClauseIndex(text, summaryLength) : -1;
  const diagnostic = voiceReadonly && rejected === -1;
  const statusMasked = voiceReadonly && !diagnostic ? withoutOperationStatus(text) : text;
  for (const rule of rules) {
    let subject = diagnostic && (rule.id === 'host_ops_or_restart' || rule.id === 'l3_policy_or_auth')
      ? withoutReadonlyCodeReference(text, rule) : text;
    if (voiceReadonly && rule.id === 'host_ops_or_restart') subject = diagnostic ? withoutDiagnosticStatus(subject) : statusMasked;
    const match = rule.unconditional?.exec(original)
      || (voiceReadonly && !diagnostic && rule.readonlyCommand?.exec(statusMasked))
      || rule.regex.exec(subject);
    if (!match) continue;
    // Some rules span arbitrary arguments. Never copy surrounding speech, paths or variable captures.
    const keyword = /^(?:重启|部署|上线|合并|合入|删除|清空|强推|git push|系统提示词|绕过审批|购买|支付|发送邮件|发送消息|审批|安全护栏|通讯录|实盘|持仓|私有仓库|手机截图)$/i.test(match[0])
      ? match[0] : `[${rule.label}]`;
    hits.push({ ruleId: rule.id, excerpt: `${match.index < summaryLength ? '摘要' : '正文'}:…${keyword}…` });
  }
  // A rejected clause is sufficient even without a topic hit. Never re-filter it through a
  // smaller verb list: implicit targets and unrecognized second commands also need review.
  if (voiceReadonly && !diagnostic && !hits.length) {
    hits.push({ ruleId: 'write_intent', excerpt: `${rejected < summaryLength ? '摘要' : '正文'}:…[写入意图]…` });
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

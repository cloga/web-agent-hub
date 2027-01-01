'use strict';

const HOST_OPS_TASK_TYPES = new Set(['host_ops', 'ops', 'operation', 'maintenance']);
const HOST_OPS_TITLE_RE = /^(?:\[(?:自治改派|故障改派|超时续跑|接力合入|派单|重试|续跑)\]\s*)*\[Host\s+Ops\]/i;
const HOST_OPS_SUBJECT_RE = /\b(?:host[- ]ops|systemd|home\s+assistant|gateway|service)\b|宿主机运维|宿主运维|运维操作/i;
const HOST_OPS_NO_CODE_RE = /\b(?:no[- ]code(?: changes)?|(?:do not|must not|never)\s+(?:modify|edit|change)\s+(?:any\s+)?(?:git|repo(?:sitory)?|code|files))\b|(?:严禁|禁止|不得|不要)修改(?:任何\s*)?(?:git\s*)?(?:仓库)?代码/gi;
const HOST_OPS_WRITE_SCOPE_RE = /\b(?:implement|refactor|patch)\b|\b(?:add|update|modify)\s+(?:the\s+)?(?:code|source|repo|tests?)\b|(?:实现|重构|修改)(?:代码|适配器|源码)/i;

const UNFULFILLABLE_READONLY_GAP_RE = /未被持久化|未落盘|未持久化|仅在内存|内存缓冲|in-memory\s+buffer|not\s+persisted|物理.{0,8}(?:离线|断网|不可达)|physically\s+offline|无法(?:在只读|通过只读)/i;
const NEGATION_CLAUSE_RE = /(?:严禁|禁止|不得|不要|不可|do\s+not|must\s+not|never)[^\n。；;]{0,36}/gi;
const READONLY_IMPOSSIBLE_SIGNALS = Object.freeze([
  { id: 'local_ha_api', regex: /127\.0\.0\.1:8123|localhost:8123|\bandroidtv\.adb_command\b|home-assistant-auth\.json/i },
  { id: 'host_service_cli', regex: /\b(?:systemctl|journalctl|adb\s+(?:shell|connect)|sudo)\b/i },
  { id: 'local_credential_file', regex: /~\/\.web-agent-hub\/[^\s]*\.(?:env|json)|\.web-agent-hub\/[^\s]*auth\.json/i },
]);

function isHostOpsWorkOrder({ taskType = '', title = '', prompt = '' } = {}) {
  const cleanType = String(taskType || '').trim().toLowerCase();
  if (HOST_OPS_TASK_TYPES.has(cleanType)) return true;
  if (HOST_OPS_TITLE_RE.test(String(title || '').trim())) return true;
  const scope = String(prompt || '').slice(0, 1200);
  if (!scope || !HOST_OPS_SUBJECT_RE.test(scope)) return false;
  if (!scope.match(HOST_OPS_NO_CODE_RE)) return false;
  return !HOST_OPS_WRITE_SCOPE_RE.test(scope.replace(HOST_OPS_NO_CODE_RE, ''));
}

function isUnfulfillableReadonlyGap(order) {
  if (!order || typeof order !== 'object') return false;
  const parts = [
    order.blockedReason,
    order.failureReason,
    order.resultPreview,
    ...Object.values(order.nodes || {}).map((n) => `${n?.error || ''}\n${n?.resultPreview || ''}`),
    ...(Array.isArray(order.appends) ? order.appends.map((a) => `${a?.error || ''}\n${a?.resultPreview || ''}`) : []),
  ];
  const combined = parts.filter(Boolean).join('\n').slice(0, 4000);
  return UNFULFILLABLE_READONLY_GAP_RE.test(combined);
}

function detectReadonlyDispatchContradiction({
  executionMode = '',
  taskType = '',
  title = '',
  prompt = '',
  acceptanceCriteria = [],
} = {}) {
  if (String(executionMode || '').trim().toLowerCase() !== 'readonly') return { contradictory: false };
  if (String(taskType || '').trim().toLowerCase() === 'review') return { contradictory: false };
  const raw = [title, prompt, ...(Array.isArray(acceptanceCriteria) ? acceptanceCriteria : [])]
    .filter((v) => typeof v === 'string' && v.trim())
    .join('\n')
    .slice(0, 6000);
  if (!raw) return { contradictory: false };
  const positive = raw.replace(NEGATION_CLAUSE_RE, ' ');
  const matchedSignals = [];
  for (const sig of READONLY_IMPOSSIBLE_SIGNALS) {
    if (sig.regex.test(positive)) matchedSignals.push(sig.id);
  }
  if (matchedSignals.length === 0) return { contradictory: false };
  return {
    contradictory: true,
    code: 'READONLY_EXECUTION_CONTRADICTION',
    matchedSignals,
    error: `只读模式 (executionMode=readonly) 禁止执行宿主机命令行或读取本地凭据文件（命中：${matchedSignals.join(', ')}）。请改用内置零密钥只读工具（smart_home_list / tv_capture_screen / device_get_diagnostics / ask_host_readonly），或按实际需要以允许执行模式重新派单。`,
    hint: '优先使用内置零密钥只读工具核验；若确需执行本机 CLI，请首次派单即使用允许执行模式。',
  };
}

module.exports = {
  isHostOpsWorkOrder,
  isUnfulfillableReadonlyGap,
  detectReadonlyDispatchContradiction,
};

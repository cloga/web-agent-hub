'use strict';

const HOST_OPS_TASK_TYPES = new Set(['host_ops', 'ops', 'operation', 'maintenance']);
const HOST_OPS_TITLE_RE = /^(?:\[(?:自治改派|故障改派|超时续跑|接力合入|派单|重试|续跑)\]\s*)*\[Host\s+Ops\]/i;
const HOST_OPS_SUBJECT_RE = /\b(?:host[- ]ops|systemd|home\s+assistant|gateway|service)\b|宿主机运维|宿主运维|运维操作/i;
const HOST_OPS_NO_CODE_RE = /\b(?:no[- ]code(?: changes)?|(?:do not|must not|never)\s+(?:modify|edit|change)\s+(?:any\s+)?(?:git|repo(?:sitory)?|code|files))\b|(?:严禁|禁止|不得|不要)修改(?:任何\s*)?(?:git\s*)?(?:仓库)?代码/gi;
const HOST_OPS_WRITE_SCOPE_RE = /\b(?:implement|refactor|patch)\b|\b(?:add|update|modify)\s+(?:the\s+)?(?:code|source|repo|tests?)\b|(?:实现|重构|修改)(?:代码|适配器|源码)/i;

const UNFULFILLABLE_READONLY_GAP_RE = /未被持久化|未落盘|未持久化|仅在内存|内存缓冲|in-memory\s+buffer|not\s+persisted|物理.{0,8}(?:离线|断网|不可达)|physically\s+offline|无法(?:在只读|通过只读)/i;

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

module.exports = {
  isHostOpsWorkOrder,
  isUnfulfillableReadonlyGap,
};

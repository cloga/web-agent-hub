'use strict';

const POLICY_PATH = 'config/human-approval-paths.json';
const MAX_APPROVAL_REASON = 500;
const SELF_PROTECTED = [POLICY_PATH, 'scripts/agent-risk-tier.mjs', '.github/workflows/ci.yml', '.github/workflows/deploy-swa.yml'];
const REQUIRED_KEYWORDS = ['permissions:', 'secrets.', 'pull_request_target'];
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const policyPath = (value) => typeof value === 'string' && !/[\u0000-\u001f\u007f:\\]/u.test(value)
  && value.trim() && value.split('/').every((part) => part && part !== '.' && part !== '..');

function parseApprovalPolicy(text) {
  let policy;
  try {
    policy = JSON.parse(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return null;
  }
  const { groups, dynamic_escalations: dynamic } = policy || {};
  const keywords = dynamic?.workflow_secret_or_permission_keywords;
  if (policy?.schema_version !== 1 || policy.policy !== 'opt-in' || !object(groups) || !Object.hasOwn(groups, 'owner_protected')
    || !Object.values(groups).every((group) => object(group)
      && Array.isArray(group.exact_paths) && group.exact_paths.every(policyPath)
      && Array.isArray(group.prefixes) && group.prefixes.every((prefix) => typeof prefix === 'string'
        && prefix.endsWith('/') && policyPath(prefix.slice(0, -1))))
    || !SELF_PROTECTED.every((path) => groups.approval_policy_self?.exact_paths.includes(path))
    || !Array.isArray(keywords) || !keywords.every((key) => typeof key === 'string' && key.trim() && !/[\r\n]/.test(key))
    || !REQUIRED_KEYWORDS.every((key) => keywords.includes(key))) return null;
  return { groups: Object.values(groups), keywords };
}

function patchAdditions(file) {
  if (file.additions === 0) return [];
  if (!Number.isSafeInteger(file.additions) || !Number.isSafeInteger(file.deletions) || typeof file.patch !== 'string') return null;
  const lines = [];
  let inHunk = false;
  let deletions = 0;
  for (const line of file.patch.split('\n')) {
    if (/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/.test(line)) inHunk = true;
    else if (inHunk && line.startsWith('+')) lines.push(line.slice(1));
    else if (inHunk && line.startsWith('-')) deletions++;
  }
  // GitHub can omit or truncate patches. Never treat a partial patch as clean.
  return lines.length === file.additions && deletions === file.deletions ? lines : null;
}

async function matchApprovalPolicy(files, policies, readBlob) {
  const groups = policies.flatMap((policy) => policy.groups);
  const keywords = [...new Set(policies.flatMap((policy) => policy.keywords))].sort();
  const matchedPaths = new Set();
  const workflowMatches = new Set();
  let unavailable;
  for (const file of files) {
    for (const path of [file.filename, file.previous_filename].filter(Boolean)) {
      if (groups.some(({ exact_paths, prefixes }) => exact_paths.includes(path)
        || prefixes.some((prefix) => path.startsWith(prefix)))) matchedPaths.add(path);
    }
    if (!file.filename.startsWith('.github/workflows/') || file.status === 'removed') continue;
    // The local classifier disables rename detection, so a renamed workflow's
    // destination is an addition even when GitHub reports zero added lines.
    const lines = file.previous_filename
      ? (await readBlob(file.sha))?.split('\n') : patchAdditions(file);
    if (!lines) {
      unavailable ||= `Could not verify the added workflow lines for ${file.filename}.`;
      continue;
    }
    const matchedKeywords = keywords.filter((keyword) => lines.some((line) => line.includes(keyword)));
    if (matchedKeywords.length) {
      matchedPaths.add(file.filename);
      for (const keyword of matchedKeywords) workflowMatches.add(keyword);
    }
  }
  if (matchedPaths.size) {
    return { status: 'verified', matchedPaths: [...matchedPaths].sort(),
      reason: workflowMatches.size ? `Matched added workflow approval keywords (${[...workflowMatches].sort().join(', ')}).`
        : 'PR changed one or more Opt-In protected paths.' };
  }
  return unavailable ? { status: 'unavailable', reason: unavailable } : { status: 'verified', matchedPaths: [] };
}

function normalizeApprovalReason(value) {
  if (typeof value !== 'string') return '';
  const reason = value.trim().replace(/\s+/g, ' ');
  return [...reason].slice(0, MAX_APPROVAL_REASON).join('');
}

function concreteApprovalReason(reason) {
  // A tier label, generic request for approval, or a /spec checkpoint is not a boundary.
  return [
    /\b(?:provision|purchase|allocate|increase|enable|create|add|pay|incur|new|paid)\w*\b.*\b(?:cloud|azure|aws|gcp|quota|billing|cost|budget|subscription|resource|database|vm)\b/i,
    /\b(?:disable|weaken|bypass|remove|grant|expose|publish|share)\w*\b.*\b(?:auth|authentication|acl|access|permission|privacy|security|encryption|private|customer data|personal data)\b/i,
    /\b(?:delete|drop|purge|destroy|overwrite|force.push|wipe)\w*\b.*\b(?:database|table|production|data|branch|bucket|volume|resource|backup|history)\b/i,
    /\b(?:decide|choose|change|approve|confirm|change in)\w*\b.*\b(?:product direction|product policy|safety policy|pricing|retention policy)\b/i,
    /\b(?:enter|complete|perform|supply|rotate|issue|create|provide|requires?)\w*\b.*\b(?:interactive (?:auth|login|oauth)|2fa|mfa|new (?:secret|credential|token)|(?:api|signing) key)\b/i,
    /(?:采购|开通|新增|扩容|付费).*(?:云资源|配额|预算|数据库|费用)|(?:放宽|关闭|绕过|公开).*(?:认证|权限|隐私|安全|用户数据)|(?:删除|销毁|清空).*(?:生产|数据库|数据|资源|备份)|(?:决定|变更|选择).*(?:产品方向|安全政策|定价)|(?:完成|提供|申请|轮换).*(?:交互登录|双重验证|新密钥|新凭据)/u,
  ].some((pattern) => pattern.test(reason));
}

function resolveApproval(pr, policy) {
  const { riskTier, requiresHumanApproval, approvalReason = '' } = pr;
  const trigger = (source, riskTier, reason, matchedPaths = []) => ({ source, riskTier, matchedPaths, reason });
  if (policy?.matchedPaths?.length) return trigger('protected_path', 'L3', policy.reason, policy.matchedPaths);
  if (riskTier === 'L3') return trigger('risk_tier_l3', 'L3', approvalReason || 'Delivery is classified L3.');
  if (policy?.status !== 'verified') return trigger('verification_unavailable', riskTier,
    policy?.reason || 'The Hub could not independently verify the GitHub PR diff and approval policy.');
  if (requiresHumanApproval && concreteApprovalReason(approvalReason)) return trigger('worker_explicit_reason', riskTier, approvalReason);
  return null;
}

module.exports = { POLICY_PATH, parseApprovalPolicy, matchApprovalPolicy, normalizeApprovalReason, resolveApproval };

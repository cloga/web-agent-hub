'use strict';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}(?:T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d))?$/;
const COPILOT_LOGIN_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9._-]{0,62}[a-zA-Z0-9])?$/;

function sanitizeCopilotAccountLogin(raw) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.trim().replace(/^@/, '');
  return COPILOT_LOGIN_RE.test(cleaned) ? cleaned : '';
}

function sanitizeCopilotAccountHost(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return 'https://github.com';
  try {
    const u = new URL(raw.includes('://') ? raw.trim() : `https://${raw.trim()}`);
    if (u.protocol !== 'https:' || u.username || u.password) return 'https://github.com';
    return `${u.protocol}//${u.hostname.toLowerCase()}`;
  } catch {
    return 'https://github.com';
  }
}

function sanitizeCopilotAccounts(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const activeAccount = sanitizeCopilotAccountLogin(raw.activeAccount);
  const rawList = Array.isArray(raw.accounts) ? raw.accounts : [];
  const seen = new Map();
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const login = sanitizeCopilotAccountLogin(item.login);
    if (!login) continue;
    const key = login.toLowerCase();
    if (!seen.has(key)) seen.set(key, { login, host: sanitizeCopilotAccountHost(item.host) });
    if (seen.size >= 12) break;
  }
  if (activeAccount && !seen.has(activeAccount.toLowerCase()) && seen.size < 12) {
    seen.set(activeAccount.toLowerCase(), { login: activeAccount, host: 'https://github.com' });
  }
  const accounts = [...seen.values()];
  if (!activeAccount && !accounts.length) return null;
  return { activeAccount, accounts };
}

function isoDate(raw) {
  if (typeof raw !== 'string' || raw.length > 35 || !ISO_DATE.test(raw)) return null;
  const day = raw.slice(0, 10);
  const calendarDate = new Date(day);
  const time = Date.parse(raw);
  if (!Number.isFinite(time) || !Number.isFinite(calendarDate.getTime())
    || !calendarDate.toISOString().startsWith(day)) return null;
  return new Date(time).toISOString();
}

function sanitizeSingleQuotaEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const fetchedAt = typeof raw.fetchedAt === 'string' && raw.fetchedAt.includes('T') && isoDate(raw.fetchedAt);
  const source = raw.quotaSnapshots;
  if (!fetchedAt || !source || typeof source !== 'object' || Array.isArray(source)) return null;
  const quotaSnapshots = {};
  for (const key of ['premium_interactions', 'chat', 'completions']) {
    const bucket = source[key];
    if (!bucket || typeof bucket !== 'object' || Array.isArray(bucket)) continue;
    const out = {};
    for (const flag of ['isUnlimitedEntitlement', 'overageAllowedWithExhaustedQuota', 'usageAllowedWithExhaustedQuota']) {
      if (typeof bucket[flag] === 'boolean') out[flag] = bucket[flag];
    }
    const { remainingPercentage, entitlementRequests, usedRequests } = bucket;
    if (Number.isFinite(remainingPercentage) && remainingPercentage >= 0 && remainingPercentage <= 100) {
      out.remainingPercentage = remainingPercentage;
    }
    if ((Number.isFinite(entitlementRequests) && entitlementRequests >= 0 && entitlementRequests <= 1e9)
      || (entitlementRequests === -1 && out.isUnlimitedEntitlement === true)) {
      out.entitlementRequests = entitlementRequests;
    }
    if (Number.isFinite(usedRequests) && usedRequests >= 0 && usedRequests <= 1e9) out.usedRequests = usedRequests;
    const resetDate = isoDate(bucket.resetDate);
    if (resetDate) out.resetDate = resetDate;
    if (Object.keys(out).length) quotaSnapshots[key] = out;
  }
  return Object.keys(quotaSnapshots).length ? { fetchedAt, quotaSnapshots } : null;
}

function sanitizeCopilotQuota(raw) {
  const base = sanitizeSingleQuotaEntry(raw);
  if (!base) return null;
  const account = sanitizeCopilotAccountLogin(raw.account);
  const byAccount = {};
  if (raw.byAccount && typeof raw.byAccount === 'object' && !Array.isArray(raw.byAccount)) {
    let count = 0;
    for (const [rawLogin, entry] of Object.entries(raw.byAccount)) {
      if (count >= 8) break;
      const login = sanitizeCopilotAccountLogin(rawLogin);
      if (!login) continue;
      const cleanEntry = sanitizeSingleQuotaEntry(entry);
      if (!cleanEntry) continue;
      byAccount[login] = cleanEntry;
      count += 1;
    }
  }
  return {
    ...base,
    ...(account ? { account } : {}),
    ...(Object.keys(byAccount).length > 0 ? { byAccount } : {}),
  };
}

function parseSessionCopilotAccountPatch(body, memberRole, sessionKind = '') {
  if (!Object.hasOwn(body, 'copilotAccount')) return null;
  if (memberRole !== 'owner') return { status: 403, error: '仅管理员可切换会话 Copilot 账号。' };
  if (sessionKind === 'room') return { status: 400, error: '群聊不支持单独设置会话 Copilot 账号。' };
  const cleanAcct = sanitizeCopilotAccountLogin(body.copilotAccount);
  if (body.copilotAccount && !cleanAcct) return { status: 400, error: '无效的 Copilot 账号名称。' };
  return { copilotAccount: cleanAcct };
}

function redactCopilotAccountForMember(member, { session = null, sessions = null, messages = null } = {}) {
  if (!member || member.role === 'owner') return { session, sessions, messages };
  const stripSess = (s) => {
    if (!s || !Object.hasOwn(s, 'copilotAccount')) return s;
    const { copilotAccount: _drop, ...rest } = s;
    return rest;
  };
  const stripMsg = (m) => {
    if (!m?.reasoningMeta || !Object.hasOwn(m.reasoningMeta, 'copilotAccount')) return m;
    const { copilotAccount: _drop, ...restMeta } = m.reasoningMeta;
    return { ...m, reasoningMeta: restMeta };
  };
  return {
    session: session ? stripSess(session) : session,
    sessions: Array.isArray(sessions) ? sessions.map(stripSess) : sessions,
    messages: Array.isArray(messages) ? messages.map(stripMsg) : messages,
  };
}

function resolveEffectiveCopilotAccount(session, nodeMap, hostMap) {
  const targetNode = nodeMap?.get?.(session?.hostId);
  const targetHost = hostMap?.get?.(session?.hostId);
  const adapter = targetNode?.adapterType || targetHost?.adapterType || session?.agentType;
  if (adapter !== 'copilot-cli' && session?.agentType !== 'copilot') return '';
  return sanitizeCopilotAccountLogin(session?.copilotAccount || targetNode?.defaultCopilotAccount || '');
}

module.exports = {
  sanitizeCopilotQuota,
  sanitizeCopilotAccounts,
  sanitizeCopilotAccountLogin,
  parseSessionCopilotAccountPatch,
  redactCopilotAccountForMember,
  resolveEffectiveCopilotAccount,
};

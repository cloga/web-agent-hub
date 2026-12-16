'use strict';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}(?:T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d))?$/;

function isoDate(raw) {
  if (typeof raw !== 'string' || raw.length > 35 || !ISO_DATE.test(raw)) return null;
  const day = raw.slice(0, 10);
  const calendarDate = new Date(day);
  const time = Date.parse(raw);
  if (!Number.isFinite(time) || !Number.isFinite(calendarDate.getTime())
    || !calendarDate.toISOString().startsWith(day)) return null;
  return new Date(time).toISOString();
}

function sanitizeCopilotQuota(raw) {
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

module.exports = { sanitizeCopilotQuota };

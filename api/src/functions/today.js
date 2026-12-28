'use strict';

const { app } = require('@azure/functions');
const {
  authenticateMemberRequest,
  canMemberAccessAgentNode,
  canMemberAccessSession,
} = require('../lib/auth');
const { isHostOnline } = require('../lib/hostCapacity');
const { LEAD_TRIAGE_ROLE } = require('../lib/leadTriage');
const { ROUTED_FOLLOWUP_ROLE } = require('../lib/protocol');
const { loadNodeAndHostMaps } = require('../lib/roomParticipants');
const { getStore } = require('../lib/store');
const { VERIFIER_ROLE } = require('../lib/superMasterVerifier');
const { buildTodayDigest, parseTodayRange } = require('../lib/todayDigest');

const MAX_WORK_ORDER_SESSIONS = 40;
const WORK_ORDERS_PER_SESSION_LIMIT = 100;
const INTERNAL_SESSION_ROLES = new Set([VERIFIER_ROLE, LEAD_TRIAGE_ROLE, ROUTED_FOLLOWUP_ROLE]);

const jsonResponse = (status, jsonBody) => ({
  status,
  headers: { 'Cache-Control': 'no-store' },
  jsonBody,
});

function parseQueryParams(request) {
  const query = request.query || new URL(request.url || 'http://localhost/api/today').searchParams;
  const dateParam = query.get('date');
  const daysParam = query.get('days');
  const tzParam = query.get('tz');

  let days = 1;
  if (daysParam !== null && daysParam !== '') {
    if (!/^\d{1,2}$/.test(daysParam)) {
      return { error: 'Supply days=1..31.' };
    }
    days = Number(daysParam);
    if (days < 1 || days > 31) {
      return { error: 'Supply days=1..31.' };
    }
  }

  let tz = 0;
  if (tzParam !== null && tzParam !== '') {
    if (!/^-?\d{1,4}$/.test(tzParam)) {
      return { error: 'Supply tz offset minutes between -840 and 840.' };
    }
    tz = Number(tzParam);
    if (tz < -840 || tz > 840) {
      return { error: 'Supply tz offset minutes between -840 and 840.' };
    }
  }

  try {
    const range = parseTodayRange(dateParam || undefined, days, tz, Date.now());
    return { range };
  } catch (err) {
    return { error: err?.message || 'Invalid date/days/tz parameters.' };
  }
}

async function handleTodayDigest(request, context) {
  const member = authenticateMemberRequest(request);
  if (!member) return jsonResponse(401, { error: 'Unauthorized' });

  const parsed = parseQueryParams(request);
  if (parsed.error) return jsonResponse(400, { error: parsed.error });
  const { range } = parsed;

  const abortSignal = AbortSignal.timeout(12_000);
  try {
    const store = getStore();
    const [allSessions, { hostMap, nodeMap }] = await Promise.all([
      store.listSessionsForMember(member.memberId, true, { abortSignal }),
      loadNodeAndHostMaps(store),
    ]);

    const nowMs = range.now;
    const accessibleSessions = (Array.isArray(allSessions) ? allSessions : [])
      .filter((s) => (
        s
        && !s.hidden
        && !INTERNAL_SESSION_ROLES.has(s.sessionRole)
        && canMemberAccessSession(member, s, nodeMap.get(s.hostId) || null, nodeMap)
      ))
      .map((s) => {
        if (s.kind === 'room') return s;
        const host = hostMap.get(s.hostId);
        const hostActive = Boolean(
          host
          && isHostOnline(host, nowMs)
          && Array.isArray(host.activeSessionIds)
          && host.activeSessionIds.includes(s.sessionId),
        );
        return hostActive ? { ...s, busy: true } : s;
      });

    // Collect work orders from accessible rooms / coordinators (newest-updated first, bounded).
    const woContainers = accessibleSessions
      .filter((s) => s.kind === 'room' || s.isSuperMaster || s.sessionRole === 'project_lead')
      .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
      .slice(0, MAX_WORK_ORDER_SESSIONS);

    const workOrders = [];
    if (typeof store.listWorkOrders === 'function' && woContainers.length > 0) {
      for (let i = 0; i < woContainers.length; i += 6) {
        const batch = woContainers.slice(i, i + 6);
        const lists = await Promise.all(batch.map((session) => (
          store.listWorkOrders(session.sessionId, WORK_ORDERS_PER_SESSION_LIMIT, {
            includeAll: true,
            projection: 'summary',
            abortSignal,
          }).catch(() => [])
        )));
        for (let j = 0; j < lists.length; j += 1) {
          const parentSession = batch[j];
          for (const wo of (Array.isArray(lists[j]) ? lists[j] : [])) {
            if (!wo) continue;
            const targets = Array.isArray(wo.targetHostIds) && wo.targetHostIds.length > 0
              ? wo.targetHostIds
              : (wo.hostId ? [wo.hostId] : []);
            const targetsAllowed = targets.every((hid) => (
              canMemberAccessAgentNode(member, hid, nodeMap.get(hid) || null)
            ));
            if (!targetsAllowed) continue;
            workOrders.push({
              ...wo,
              roomId: wo.roomId || parentSession.sessionId,
            });
          }
        }
      }
    }

    const digest = buildTodayDigest({
      sessions: accessibleSessions,
      workOrders,
      approvals: [],
      range,
    });

    return jsonResponse(200, {
      ok: true,
      date: range.date,
      days: range.days,
      tz: range.tzOffsetMin,
      ...digest,
    });
  } catch (error) {
    context?.error?.('Could not build today digest.', error?.name || error);
    return jsonResponse(503, { error: 'Today digest unavailable.' });
  }
}

app.http('todayDigest', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'today',
  handler: handleTodayDigest,
});

module.exports = { handleTodayDigest };

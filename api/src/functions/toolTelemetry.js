'use strict';

const { app } = require('@azure/functions');
const { authenticateMemberRequest, canMemberAccessAgentNode, canMemberAccessSession } = require('../lib/auth');
const { getRoomHostIds } = require('../lib/groupChat');
const { ROLES, ROUTED_FOLLOWUP_ROLE, sanitizeId } = require('../lib/protocol');
const { getStore } = require('../lib/store');
const { MAX_REPORT_BYTES, summarizeToolTelemetry } = require('../lib/toolTelemetry');

const CANDIDATE_LIMIT = 128;
const SESSION_LIMIT = 20;
const ROW_LIMIT = 40;
const SCOPED_ROW_LIMIT = 400;
const INTERNAL_ROLES = ['super_master_verifier', 'super_master_lead_triage', ROUTED_FOLLOWUP_ROLE];
const response = (status, jsonBody) => ({ status, headers: { 'Cache-Control': 'no-store' }, jsonBody });

async function handleToolTelemetry(request, context) {
  const member = authenticateMemberRequest(request);
  if (!member) return response(401, { error: 'Unauthorized' });

  const query = request.query || new URL(request.url).searchParams;
  const sessionId = query.get('sessionId');
  const hostId = query.get('hostId');
  const hours = query.get('windowHours') ?? '24';
  const windowHours = Number(hours);
  if (!/^\d{1,3}$/.test(hours) || windowHours < 1 || windowHours > 168
    || [sessionId, hostId].some((id) => id !== null && (!id || sanitizeId(id) !== id))) {
    return response(400, { error: 'Supply windowHours=1..168 and valid optional sessionId/hostId.' });
  }
  const now = Date.now();
  const until = new Date(now).toISOString();
  const since = new Date(now - windowHours * 3600000).toISOString();
  const abortSignal = AbortSignal.timeout(12000);
  try {
    const store = getStore();
    const nodeCache = new Map();
    const readNode = (id) => {
      if (!id || member.role === ROLES.OWNER) return null;
      if (!nodeCache.has(id)) nodeCache.set(id, store.getAgentNode(id, { readOnly: true, abortSignal }));
      return nodeCache.get(id);
    };
    if (hostId && !canMemberAccessAgentNode(member, hostId, await readNode(hostId))) {
      return response(403, { error: 'Forbidden' });
    }
    const candidates = sessionId
      ? [await store.getSession(sessionId, { readOnly: true, abortSignal })]
      : await store.listToolTelemetrySessions(since, CANDIDATE_LIMIT + 1, abortSignal);
    let truncated = candidates.length > CANDIDATE_LIMIT;
    const sessions = [];
    for (const session of candidates.slice(0, CANDIDATE_LIMIT)
      .sort((a, b) => String(b?.updatedAt || '').localeCompare(String(a?.updatedAt || '')))) {
      if (!session || session.hidden || INTERNAL_ROLES.includes(session.sessionRole)) continue;
      const hosts = new Set((session.kind === 'room' ? getRoomHostIds(session) : [session.hostId]).filter(Boolean));
      if (hostId && !hosts.has(hostId)) continue;
      const nodeMap = new Map(await Promise.all(Array.from(hosts, async (id) => [id, await readNode(id)])));
      if (!canMemberAccessSession(member, session, nodeMap.get(session.hostId), nodeMap)) continue;
      if (sessions.length === SESSION_LIMIT) {
        truncated = true;
        break;
      }
      sessions.push({ session, hosts });
    }
    if (sessionId && !sessions.length) return response(403, { error: 'Forbidden' });
    let scannedMessages = 0;
    const projections = [];
    const limit = sessionId ? SCOPED_ROW_LIMIT : ROW_LIMIT;
    for (let i = 0; i < sessions.length; i += 4) {
      const pages = await Promise.all(sessions.slice(i, i + 4).map(async ({ session, hosts }) => ({
        hosts, rows: await store.listToolTelemetryMessages(session.sessionId, limit + 1, abortSignal),
      })));
      for (const { hosts, rows } of pages) {
        if (rows.length > limit) truncated = true;
        scannedMessages += Math.min(rows.length, limit);
        projections.push(...rows.slice(0, limit).filter((row) => (row.toolTelemetryJson || row.subagentToolTelemetryJson)
          && hosts.has(row.toolTelemetryHost) && (!hostId || row.toolTelemetryHost === hostId)
          && row.createdAt >= since && row.createdAt <= until));
      }
    }
    const summary = summarizeToolTelemetry(projections);
    const body = { windowHours, since, until, scannedSessions: sessions.length, scannedMessages, truncated, ...summary };
    if (Buffer.byteLength(JSON.stringify(body)) > MAX_REPORT_BYTES) throw new RangeError('Tool telemetry response budget exceeded');
    return response(200, body);
  } catch (error) {
    context?.error?.('Could not read tool telemetry.', error.name);
    return response(503, { error: 'Tool telemetry unavailable.' });
  }
}

app.http('toolTelemetry', { methods: ['GET'], authLevel: 'anonymous', route: 'tool-telemetry', handler: handleToolTelemetry });
module.exports = { handleToolTelemetry };

'use strict';

const { app } = require('@azure/functions');
const { resolveTelemetryMember } = require('./hostTelemetry');
const { canMemberSeeWorkOrder } = require('./today');
const { filterWorkspaceTreeForMember } = require('./hosts');
const { getStore } = require('../lib/store');
const { ROUTED_FOLLOWUP_ROLE } = require('../lib/protocol');
const { canMemberAccessAgentNode, canMemberAccessSession } = require('../lib/auth');
const { normalizeGithubRepo } = require('../lib/githubRepoAddress');
const { listDevices } = require('../lib/deviceRegistry');
const { MAX_TELEMETRY_TURNS, TURN_RETENTION_MS } = require('../lib/turnTelemetryLedger');
const { summaryCache, TTL } = require('../lib/quickSummaryCache');
const { sessionStats, routingStats } = require('../lib/quickSummaryStats');
const { deviceSection, disconnectTrace } = require('../lib/quickSummaryLive');
const { workOrdersAndPrs } = require('../lib/quickSummaryOrders');
const { allowsOrderDetails } = require('../lib/quickSummaryVoice');

const respond = (status, jsonBody) => ({ status, jsonBody, headers: { 'Cache-Control': 'private, no-store' } });
const MAX_BYTES = 5800;
const DETAIL_BYTES = 12000;
const bytes = obj => Buffer.byteLength(JSON.stringify(obj));

function orderFilters(params) {
  const workOrderStatus = params.get('workOrderStatus');
  const workOrderId = params.get('workOrderId');
  const sourceTurnId = params.get('sourceTurnId');
  const keyword = params.get('query')?.replace(/[\p{Cc}\p{Cf}]/gu, '').replace(/\s+/g, ' ').trim();
  const limit = params.get('limit') ?? '10';
  const prState = params.get('prState') ?? 'open';
  const prNumber = params.get('prNumber');
  const includeDetails = params.get('includeDetails') ?? '0';
  if ((workOrderStatus !== null && !['all', 'active', 'pending', 'blocked', 'closed'].includes(workOrderStatus))
    || [sourceTurnId, workOrderId].some(id => id !== null && !/^[\w.-]{1,80}$/.test(id))
    || (params.has('query') && (!keyword || keyword.length > 64))
    || !/^(?:[1-9]|1\d|20)$/.test(limit) || !['open', 'closed', 'all'].includes(prState)
    || (prNumber !== null && !/^[1-9]\d{0,5}$/.test(prNumber)) || !['0', '1'].includes(includeDetails)) return null;
  const detailRequested = Boolean(workOrderStatus || workOrderId || keyword || prNumber || prState !== 'open' || includeDetails === '1');
  return { workOrderStatus, workOrderId, keyword: keyword?.toLowerCase(), limit: Number(limit),
    prState, prNumber: prNumber ? Number(prNumber) : null, includeDetails: includeDetails === '1', detailRequested, sourceTurnId };
}

function parseQuery(params) {
  const preset = params.get('preset');
  const list = params.getAll('sections').concat(params.getAll('sections[]')).flatMap(s => s.split(','));
  if (preset && list.length) return null;
  const names = preset === 'all' ? Object.keys(TTL) : preset ? [preset] : list;
  if (!names.length || names.length > 6 || names.some(n => !Object.hasOwn(TTL, n))) return null;
  const sessionId = params.get('sessionId') || '';
  const targetSessionId = params.get('targetSessionId') ?? sessionId;
  const deviceId = params.get('deviceId') || '';
  const hostId = params.get('hostId') || '';
  const repo = normalizeGithubRepo(params.get('repo'));
  const turns = Number(params.get('turns') ?? 20);
  const windowHours = Number(params.get('windowHours') ?? 24);
  if (![sessionId, targetSessionId, hostId].every(id => /^[\w.-]{0,64}$/.test(id))
    || !/^[\w.:-]{0,80}$/.test(deviceId) || (params.has('repo') && !repo)
    || !Number.isInteger(turns) || turns < 1 || turns > 100
    || !Number.isInteger(windowHours) || windowHours < 1 || windowHours > 168) return null;
  const filters = names.includes('work_orders_prs') ? orderFilters(params) : {};
  if (!filters) return null;
  return { names: [...new Set(names)].sort(), sessionId, targetSessionId, deviceId, hostId, repo, turns, windowHours, ...filters };
}

function once(load) {
  let pending;
  return () => pending ??= Promise.resolve().then(load);
}

function sources(store, member, query, nodes, now) {
  const allowedHost = id => nodes.get(id)?.enabled !== false && !nodes.get(id)?.disabled
    && canMemberAccessAgentNode(member, id, nodes.get(id));
  const visible = s => s && !s.hidden && !['super_master_verifier', 'super_master_lead_triage', ROUTED_FOLLOWUP_ROLE].includes(s.sessionRole)
    && (member.role === 'owner' || s.memberId === member.memberId)
    && canMemberAccessSession(member, s, nodes.get(s.hostId), nodes);
  const sessions = once(async () => new Map((await store.listSessionsForMember(member.memberId, member.role === 'owner'))
    .filter(visible).map(s => [s.sessionId, s])));
  const devices = once(async () => (await listDevices(store, { now }))
    .filter(d => allowedHost(d.hostId) && (!query.deviceId || query.deviceId === d.deviceId)));
  const includeSession = query.names.includes('session_stats');
  const combined = query.names.includes('model_routing') && includeSession;
  const turns = once(() => store.listTelemetryTurns({
    windowHours: includeSession ? TURN_RETENTION_MS / 3600000 : query.windowHours, now,
    ...(!combined && includeSession ? { sessionId: query.targetSessionId, limit: query.turns } : { limit: MAX_TELEMETRY_TURNS }),
  }));
  return { member, query, now, nodes, allowedHost, visible, store, sessions, devices, turns,
    hosts: once(() => store.listHosts()), canMemberSeeWorkOrder, filterWorkspaceTreeForMember };
}

async function loadSection(name, ctx) {
  const { query, now, allowedHost } = ctx;
  switch (name) {
    case 'device_health':
    case 'voice_e2e': return deviceSection(name, await ctx.devices(), ctx);
    case 'disconnect_trace': return disconnectTrace(ctx);
    case 'session_stats': {
      const turns = await ctx.turns();
      return sessionStats(turns.filter(t => t.sessionId === query.targetSessionId && (!t.hostId || allowedHost(t.hostId)))
        .slice(0, query.turns));
    }
    case 'model_routing': {
      const [sessions, turns] = await Promise.all([ctx.sessions(), ctx.turns()]);
      const since = now - query.windowHours * 3600000;
      return routingStats(turns.filter(t => sessions.has(t.sessionId) && Date.parse(t.recordedAt) >= since
        && (!t.hostId || allowedHost(t.hostId))), query.windowHours);
    }
    case 'work_orders_prs': return workOrdersAndPrs(ctx);
  }
}

function compact(body, maxBytes) {
  if (bytes(body) <= maxBytes) return body;
  body.truncated = true;
  const sections = Object.values(body.sections);
  // Trim ranked tails first; never byte-slice JSON or a SHA.
  const arrays = sections.flatMap(s => [s.devices, s.hosts, s.workOrders?.top, s.pullRequests,
    ...(s.pullRequests || []).map(p => p.items), s.failureClusters, s.escalation?.switches]).filter(Array.isArray);
  while (bytes(body) > maxBytes && arrays.some(a => a.length > 1)) {
    arrays.sort((a, b) => b.length - a.length)[0].pop();
  }
  const orders = body.sections.work_orders_prs?.workOrders;
  // Preserve the requested list for long, multi-byte titles and blockers.
  if (orders?.items && bytes(body) > maxBytes) {
    for (const item of orders.items) {
      item.title = Array.from(item.title).slice(0, 32).join('');
      if (item.blocker) item.blocker = Array.from(item.blocker).slice(0, 32).join('');
    }
  }
  while (bytes(body) > maxBytes && orders?.items?.length > 1) {
    orders.items.pop();
    orders.truncated = true;
  }
  while (bytes(body) > maxBytes) {
    const largest = sections.sort((a, b) => bytes(b) - bytes(a))[0];
    for (const key of Object.keys(largest)) delete largest[key];
    Object.assign(largest, { sectionStatus: 'unavailable', truncated: true });
  }
  return body;
}

async function handleQuickSummary(request) {
  const store = getStore();
  const auth = await resolveTelemetryMember(request, store);
  if (!auth.ok) return respond(auth.status, { ok: false, code: auth.code });
  const params = request.query instanceof URLSearchParams ? request.query
    : request.query ? new URLSearchParams(request.query) : new URL(request.url).searchParams;
  const parsed = parseQuery(params);
  if (!parsed) return respond(400, { ok: false, code: 'INVALID_SUMMARY_QUERY' });
  const { sourceTurnId, ...query } = parsed;
  const { member } = auth;
  const now = Date.now();
  if (query.detailRequested && !await allowsOrderDetails(store, auth, { sessionId: query.sessionId, sourceTurnId }, now)) {
    return respond(200, { ok: true, sections: {
      work_orders_prs: { sectionStatus: 'forbidden', code: 'VOICEPRINT_REQUIRED' },
    }, cache: { hit: false, ageMs: 0, ttlMs: 0, generatedAt: new Date(now).toISOString() } });
  }
  const cache = summaryCache(store);
  const context = once(async () => {
    const nodes = new Map((await store.listAgentNodes()).map(n => [n.agentId, n]));
    const ctx = sources(store, member, query, nodes, now);
    const acl = [...nodes].map(([id, node]) => [id, ctx.allowedHost(id), node.hiddenWorkspaces?.[member.memberId]]);
    const scope = [member.memberId, member.role, member.allowedHosts, acl, query];
    return { ctx, scope };
  });
  const results = await Promise.all(query.names.map(async name => {
    try {
      const { ctx, scope } = await context();
      if (name === 'work_orders_prs' && query.detailRequested && auth.viaHost && !ctx.visible(auth.session)) {
        return { data: { sectionStatus: 'forbidden' }, at: now, hit: false };
      }
      if (name === 'session_stats' && (!query.targetSessionId
        || !ctx.visible(await store.getSession(query.targetSessionId, { readOnly: true })))) {
        return { data: { sectionStatus: 'forbidden' }, at: now, hit: false };
      }
      return await cache.read(scope, name, now, async () => ({ sectionStatus: 'ok', ...await loadSection(name, ctx) }));
    } catch {
      return { data: { sectionStatus: 'unavailable' }, at: now, hit: false };
    }
  }));
  const at = Math.min(...results.map(r => r.at));
  const sections = Object.fromEntries(query.names.map((name, i) => {
    const section = structuredClone(results[i].data);
    for (const row of [...(section.devices || []), ...(section.hosts || [])]) {
      if (row.observedAt) row.ageMs = Math.max(0, now - Date.parse(row.observedAt));
    }
    return [name, section];
  }));
  return respond(200, compact({ ok: true, sections, cache: {
    hit: results.every(r => r.hit), ageMs: now - at, ttlMs: Math.min(...query.names.map(n => TTL[n])),
    generatedAt: new Date(at).toISOString(),
  } }, query.detailRequested ? DETAIL_BYTES : MAX_BYTES));
}

app.http('quickSummary', { methods: ['GET'], authLevel: 'anonymous', route: 'readonly/quick-summary', handler: handleQuickSummary });
module.exports = { handleQuickSummary };

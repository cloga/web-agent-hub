'use strict';

const { app } = require('@azure/functions');
const { authenticateHostRequestAsync, authenticateMemberRequest } = require('../lib/auth');
const { ROLES, sanitizeId } = require('../lib/protocol');
const { getStore } = require('../lib/store');
const {
  ADAPTER_TYPES,
  sanitizeTurnTelemetryRecord,
  sanitizeClientTelemetryEvents,
  buildTelemetrySummary,
  formatTelemetryExport,
} = require('../lib/turnTelemetryLedger');

const respond = (status, jsonBody) => ({
  status,
  headers: { 'Cache-Control': 'no-store' },
  jsonBody,
});

function parseWindowHours(params) {
  const raw = params.get('windowHours') ?? '24';
  const n = Number(raw);
  if (!/^\d{1,3}$/.test(raw) || !Number.isInteger(n) || n < 1 || n > 168) {
    return null;
  }
  return n;
}

async function handlePostTelemetryTurn(request, { store = null, env = process.env, now = Date.now() } = {}) {
  const activeStore = store || getStore(env);
  const hostAuth = await authenticateHostRequestAsync(request, activeStore, env);
  const member = hostAuth ? null : authenticateMemberRequest(request, env);
  if (!hostAuth && !member) {
    return respond(401, { ok: false, error: 'Unauthorized' });
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return respond(400, { ok: false, error: 'Invalid JSON body.' });
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return respond(400, { ok: false, error: 'JSON body must be an object.' });
  }

  const input = hostAuth ? { ...body, hostId: hostAuth.hostId } : body;
  const record = sanitizeTurnTelemetryRecord(input, now);
  const saved = await activeStore.appendTelemetryTurn(record, now);
  return respond(200, { ok: true, traceId: (saved || record).traceId });
}

async function handlePostTelemetryEvents(request, { store = null, env = process.env, now = Date.now() } = {}) {
  const member = authenticateMemberRequest(request, env);
  if (!member) {
    return respond(401, { ok: false, error: 'Unauthorized' });
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return respond(400, { ok: false, error: 'Invalid JSON body.' });
  }
  const rawEvents = Array.isArray(body) ? body : (body && Array.isArray(body.events) ? body.events : null);
  if (!rawEvents) {
    return respond(400, { ok: false, error: 'Body must be an array of events or { events: [...] }.' });
  }

  const activeStore = store || getStore(env);
  const sanitized = sanitizeClientTelemetryEvents(rawEvents, now);
  const saved = await activeStore.appendTelemetryEvents(sanitized, now);
  return respond(200, { ok: true, accepted: saved.length });
}

async function handleGetTelemetrySummary(request, { store = null, env = process.env, now = Date.now() } = {}) {
  const member = authenticateMemberRequest(request, env);
  if (!member) {
    return respond(401, { ok: false, error: 'Unauthorized' });
  }

  const params = request.query || new URL(request.url, 'http://localhost').searchParams;
  const windowHours = parseWindowHours(params);
  const hostId = params.get('hostId');
  const adapterType = params.get('adapterType');
  if (windowHours === null
    || (hostId !== null && (!hostId || sanitizeId(hostId) !== hostId))
    || (adapterType !== null && !ADAPTER_TYPES.includes(adapterType))) {
    return respond(400, {
      ok: false,
      error: `Supply windowHours=1..168, optional valid hostId, and optional adapterType (${ADAPTER_TYPES.join('|')}).`,
    });
  }

  const activeStore = store || getStore(env);
  const [turns, events] = await Promise.all([
    activeStore.listTelemetryTurns({
      windowHours,
      hostId: hostId || undefined,
      adapterType: adapterType || undefined,
      now,
    }),
    activeStore.listTelemetryEvents({ windowHours, now }),
  ]);

  const filteredEvents = events.filter((ev) => (!hostId || ev.hostId === hostId)
    && (!adapterType || ev.adapterType === adapterType));
  const summary = buildTelemetrySummary(turns, filteredEvents, { windowHours, now });
  return respond(200, { ok: true, ...summary });
}

async function handleGetTelemetryExport(request, { store = null, env = process.env, now = Date.now() } = {}) {
  const member = authenticateMemberRequest(request, env);
  if (!member) {
    return respond(401, { ok: false, error: 'Unauthorized' });
  }
  if (member.role !== ROLES.OWNER) {
    return respond(403, { ok: false, error: 'Only an owner may export telemetry ledger data.' });
  }

  const params = request.query || new URL(request.url, 'http://localhost').searchParams;
  const windowHours = parseWindowHours(params);
  const format = params.get('format') || 'jsonl';
  if (windowHours === null || (format !== 'jsonl' && format !== 'otel')) {
    return respond(400, { ok: false, error: 'Supply windowHours=1..168 and format=jsonl|otel.' });
  }

  const activeStore = store || getStore(env);
  const [turns, events] = await Promise.all([
    activeStore.listTelemetryTurns({ windowHours, now }),
    activeStore.listTelemetryEvents({ windowHours, now }),
  ]);

  const exported = formatTelemetryExport(turns, events, format);
  if (format === 'jsonl') {
    return {
      status: 200,
      headers: {
        'Cache-Control': 'no-store',
        'Content-Type': 'application/x-ndjson; charset=utf-8',
      },
      body: exported,
    };
  }
  return {
    status: 200,
    headers: {
      'Cache-Control': 'no-store',
      'Content-Type': 'application/json; charset=utf-8',
    },
    jsonBody: exported,
  };
}

app.http('telemetryTurnPost', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'telemetry/turn',
  handler: (request) => handlePostTelemetryTurn(request),
});

app.http('telemetryEventsPost', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'telemetry/events',
  handler: (request) => handlePostTelemetryEvents(request),
});

app.http('telemetrySummaryGet', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'telemetry/summary',
  handler: (request) => handleGetTelemetrySummary(request),
});

app.http('telemetryExportGet', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'telemetry/export',
  handler: (request) => handleGetTelemetryExport(request),
});

module.exports = {
  handlePostTelemetryTurn,
  handlePostTelemetryEvents,
  handleGetTelemetrySummary,
  handleGetTelemetryExport,
};

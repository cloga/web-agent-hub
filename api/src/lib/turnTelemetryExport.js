'use strict';

const crypto = require('node:crypto');

function otelAttr(key, value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'boolean') return { key, value: { boolValue: value } };
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Number.isInteger(value)
      ? { key, value: { intValue: String(value) } }
      : { key, value: { doubleValue: value } };
  }
  return { key, value: { stringValue: String(value) } };
}

function hexId(seed, bytes) {
  return crypto.createHash('sha256').update(String(seed)).digest('hex').slice(0, bytes * 2);
}

function toUnixNano(isoString, offsetMs = 0) {
  const ms = Date.parse(isoString);
  const safeMs = Number.isFinite(ms) ? Math.max(0, ms + offsetMs) : 0;
  return `${BigInt(Math.round(safeMs)) * 1000000n}`;
}

function mapEventToOtelSpanEvent(ev) {
  const attrs = [
    otelAttr('gen_ai.evaluation.name', ev.type),
    otelAttr('hub.event.type', ev.type),
    otelAttr('hub.event.id', ev.eventId),
    otelAttr('hub.adapter.type', ev.adapterType),
    otelAttr('gen_ai.response.model', ev.model),
  ];
  for (const [k, v] of Object.entries(ev.meta || {})) {
    attrs.push(otelAttr(`hub.event.meta.${k}`, v));
  }
  return {
    timeUnixNano: toUnixNano(ev.recordedAt),
    name: 'gen_ai.evaluation.result',
    attributes: attrs.filter(Boolean),
  };
}

function formatTelemetryExport(turns = [], events = [], format = 'jsonl') {
  const safeTurns = Array.isArray(turns) ? turns : [];
  const safeEvents = Array.isArray(events) ? events : [];
  if (format === 'jsonl') {
    const lines = [
      ...safeTurns.map((t) => JSON.stringify({ kind: 'turn', ...t })),
      ...safeEvents.map((e) => JSON.stringify({ kind: 'event', ...e })),
    ];
    return lines.length ? `${lines.join('\n')}\n` : '';
  }

  const eventsByTrace = new Map();
  const eventsByTurn = new Map();
  const attachedEventIds = new Set();
  for (const ev of safeEvents) {
    if (ev.traceId) {
      const list = eventsByTrace.get(ev.traceId) || [];
      list.push(ev);
      eventsByTrace.set(ev.traceId, list);
    }
    if (ev.turnId) {
      const list = eventsByTurn.get(ev.turnId) || [];
      list.push(ev);
      eventsByTurn.set(ev.turnId, list);
    }
  }

  const spans = safeTurns.map((t) => {
    const matched = [];
    for (const ev of [...(eventsByTrace.get(t.traceId) || []), ...(eventsByTurn.get(t.turnId) || [])]) {
      if (!attachedEventIds.has(ev.eventId)) {
        attachedEventIds.add(ev.eventId);
        matched.push(ev);
      }
    }
    const totalMs = Number.isFinite(t.latencyBreakdown?.totalMs) ? t.latencyBreakdown.totalMs : 0;
    const endNano = toUnixNano(t.recordedAt);
    const startNano = toUnixNano(t.recordedAt, -totalMs);
    const attributes = [
      otelAttr('gen_ai.conversation.id', t.sessionId),
      otelAttr('gen_ai.operation.name', 'invoke_agent'),
      otelAttr('gen_ai.request.model', t.modelRequested),
      otelAttr('gen_ai.response.model', t.modelObserved),
      otelAttr('gen_ai.usage.input_tokens', t.tokenUsage?.inputTokens),
      otelAttr('gen_ai.usage.output_tokens', t.tokenUsage?.outputTokens),
      otelAttr('gen_ai.usage.cache_read.input_tokens', t.tokenUsage?.cachedInputTokens),
      otelAttr('hub.adapter.type', t.adapterType),
      otelAttr('hub.storage.mode', t.storageMode),
      otelAttr('hub.finish.reason', t.finishReason),
      otelAttr('hub.error.kind', t.errorKind),
      otelAttr('hub.host.id', t.hostId),
      otelAttr('hub.turn.id', t.turnId),
      otelAttr('hub.trace.id', t.traceId),
      otelAttr('hub.latency.ttft_ms', t.latencyBreakdown?.ttftMs),
      otelAttr('hub.latency.total_ms', t.latencyBreakdown?.totalMs),
      otelAttr('hub.session.journal_bytes', t.journalBytes),
      otelAttr('hub.tool.calls', t.toolSummary?.calls),
      otelAttr('hub.tool.failures', t.toolSummary?.failures),
    ].filter(Boolean);

    return {
      traceId: hexId(t.traceId || t.turnId || t.recordedAt, 16),
      spanId: hexId(`${t.traceId}:${t.turnId || 'span'}`, 8),
      name: 'invoke_agent',
      kind: 1,
      startTimeUnixNano: startNano,
      endTimeUnixNano: endNano,
      attributes,
      events: matched.map(mapEventToOtelSpanEvent),
      status: {
        code: t.finishReason === 'completed' ? 1 : (t.finishReason === 'failed' || t.finishReason === 'timed_out' ? 2 : 0),
        ...(t.errorKind ? { message: t.errorKind } : {}),
      },
    };
  });

  const orphanEvents = safeEvents.filter((ev) => !attachedEventIds.has(ev.eventId));
  if (orphanEvents.length) {
    spans.push({
      traceId: hexId(`orphans:${orphanEvents[0].eventId}`, 16),
      spanId: hexId(`orphans-span:${orphanEvents.length}`, 8),
      name: 'client_friction_events',
      kind: 1,
      startTimeUnixNano: toUnixNano(orphanEvents[orphanEvents.length - 1].recordedAt),
      endTimeUnixNano: toUnixNano(orphanEvents[0].recordedAt),
      attributes: [
        otelAttr('gen_ai.operation.name', 'client_friction_events'),
        otelAttr('hub.event.count', orphanEvents.length),
      ].filter(Boolean),
      events: orphanEvents.map(mapEventToOtelSpanEvent),
      status: { code: 0 },
    });
  }

  return {
    resourceSpans: [
      {
        resource: {
          attributes: [
            otelAttr('service.name', 'web-agent-hub'),
            otelAttr('telemetry.schema', 'turn-telemetry-ledger.v1'),
          ].filter(Boolean),
        },
        scopeSpans: [
          {
            scope: { name: 'web-agent-hub.telemetry', version: '1.0.0' },
            spans,
          },
        ],
      },
    ],
  };
}

module.exports = { formatTelemetryExport };

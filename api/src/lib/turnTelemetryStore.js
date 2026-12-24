'use strict';

const {
  TURN_RETENTION_MS,
  EVENT_RETENTION_MS,
  MAX_TELEMETRY_TURNS,
  MAX_TELEMETRY_EVENTS,
  normalizeAdapterType,
  sanitizeTurnTelemetryRecord,
  sanitizeClientTelemetryEvents,
} = require('./turnTelemetryLedger');

const TURN_PARTITION = 'telemetry_turn';
const EVENT_PARTITION = 'telemetry_event';
const MAX_TS_MS = 9999999999999;

function buildReverseRowKey(recordedAt, id) {
  const ms = Date.parse(recordedAt);
  const safeMs = Number.isFinite(ms) ? Math.min(Math.max(0, ms), MAX_TS_MS) : 0;
  const inv = String(MAX_TS_MS - safeMs).padStart(13, '0');
  const suffix = String(id || '').replace(/[^a-zA-Z0-9_.:-]/g, '').slice(0, 80);
  return `${inv}_${suffix}`;
}

function clampWindowMs(windowHours, maxMs) {
  const hours = Number(windowHours);
  const safeHours = Number.isFinite(hours) && hours > 0 ? hours : 24;
  return Math.min(safeHours * 3600000, maxMs);
}

function clampLimit(limit, fallback, max) {
  const n = Number(limit);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(Math.floor(n), max);
}

function pruneMapByRetentionAndCap(map, retentionMs, maxRecords, now) {
  const cutoff = now - retentionMs;
  const sorted = [...map.entries()].sort((a, b) => String(b[1].recordedAt || '').localeCompare(String(a[1].recordedAt || '')));
  for (let i = 0; i < sorted.length; i += 1) {
    const [key, rec] = sorted[i];
    if (i >= maxRecords || Date.parse(rec.recordedAt) < cutoff) {
      map.delete(key);
    }
  }
}

const memoryTelemetryMethods = {
  async appendTelemetryTurn(record, now = Date.now()) {
    try {
      this.telemetryTurns ||= new Map();
      const clean = sanitizeTurnTelemetryRecord(record, now);
      this.telemetryTurns.set(clean.traceId, clean);
      pruneMapByRetentionAndCap(this.telemetryTurns, TURN_RETENTION_MS, MAX_TELEMETRY_TURNS, now);
      return structuredClone(clean);
    } catch {
      return null;
    }
  },

  async listTelemetryTurns({ windowHours = 24, hostId, adapterType, sessionId, limit = 1000, now = Date.now() } = {}) {
    const cutoff = now - clampWindowMs(windowHours, TURN_RETENTION_MS);
    const maxRows = clampLimit(limit, 1000, MAX_TELEMETRY_TURNS);
    const normAdapter = adapterType ? normalizeAdapterType(adapterType) : '';
    const rows = [...(this.telemetryTurns || new Map()).values()]
      .filter((r) => Date.parse(r.recordedAt) >= cutoff
        && (!hostId || r.hostId === hostId)
        && (!normAdapter || r.adapterType === normAdapter)
        && (!sessionId || r.sessionId === sessionId))
      .sort((a, b) => String(b.recordedAt || '').localeCompare(String(a.recordedAt || '')))
      .slice(0, maxRows);
    return structuredClone(rows);
  },

  async appendTelemetryEvents(events, now = Date.now()) {
    try {
      this.telemetryEvents ||= new Map();
      const clean = sanitizeClientTelemetryEvents(events, now);
      if (!clean.length) return [];
      for (const ev of clean) {
        this.telemetryEvents.set(ev.eventId, ev);
      }
      pruneMapByRetentionAndCap(this.telemetryEvents, EVENT_RETENTION_MS, MAX_TELEMETRY_EVENTS, now);
      return structuredClone(clean);
    } catch {
      return [];
    }
  },

  async listTelemetryEvents({ windowHours = 24, turnId, type, limit = 2000, now = Date.now() } = {}) {
    const cutoff = now - clampWindowMs(windowHours, EVENT_RETENTION_MS);
    const maxRows = clampLimit(limit, 2000, MAX_TELEMETRY_EVENTS);
    const rows = [...(this.telemetryEvents || new Map()).values()]
      .filter((r) => Date.parse(r.recordedAt) >= cutoff
        && (!turnId || r.turnId === turnId)
        && (!type || r.type === type))
      .sort((a, b) => String(b.recordedAt || '').localeCompare(String(a.recordedAt || '')))
      .slice(0, maxRows);
    return structuredClone(rows);
  },
};

async function pruneAzurePartition(table, partitionKey, retentionMs, maxRecords, now) {
  const cutoff = now - retentionMs;
  const rows = [];
  for await (const row of table.listEntities({ queryOptions: { filter: `PartitionKey eq '${partitionKey}'` } })) {
    try {
      rows.push({ row, record: JSON.parse(row.payloadJson) });
    } catch {
      rows.push({ row, record: { recordedAt: '' } });
    }
  }
  rows.sort((a, b) => String(b.record.recordedAt || '').localeCompare(String(a.record.recordedAt || '')));
  for (let i = 0; i < rows.length; i += 1) {
    const { row, record } = rows[i];
    if (i < maxRecords && Date.parse(record.recordedAt) >= cutoff) continue;
    try {
      await table.deleteEntity(partitionKey, row.rowKey, row.etag ? { etag: row.etag } : undefined);
    } catch (error) {
      if (![404, 412].includes(error?.statusCode)) throw error;
    }
  }
}

const azureTelemetryMethods = {
  async appendTelemetryTurn(record, now = Date.now()) {
    try {
      await this._ensureInit();
      const clean = sanitizeTurnTelemetryRecord(record, now);
      const rowKey = buildReverseRowKey(clean.recordedAt, clean.traceId);
      await this.sessionsTable.upsertEntity({
        partitionKey: TURN_PARTITION,
        rowKey,
        payloadJson: JSON.stringify(clean),
      }, 'Replace');
      await pruneAzurePartition(this.sessionsTable, TURN_PARTITION, TURN_RETENTION_MS, MAX_TELEMETRY_TURNS, now);
      return clean;
    } catch {
      return null;
    }
  },

  async listTelemetryTurns({ windowHours = 24, hostId, adapterType, sessionId, limit = 1000, now = Date.now() } = {}) {
    await this._ensureInit();
    const cutoff = now - clampWindowMs(windowHours, TURN_RETENTION_MS);
    const maxRows = clampLimit(limit, 1000, MAX_TELEMETRY_TURNS);
    const normAdapter = adapterType ? normalizeAdapterType(adapterType) : '';
    const records = [];
    for await (const row of this.sessionsTable.listEntities({
      queryOptions: { filter: `PartitionKey eq '${TURN_PARTITION}'` },
    })) {
      try {
        const rec = JSON.parse(row.payloadJson);
        if (Date.parse(rec.recordedAt) < cutoff) continue;
        if (hostId && rec.hostId !== hostId) continue;
        if (normAdapter && rec.adapterType !== normAdapter) continue;
        if (sessionId && rec.sessionId !== sessionId) continue;
        records.push(rec);
      } catch {
        // Skip malformed telemetry entity.
      }
    }
    records.sort((a, b) => String(b.recordedAt || '').localeCompare(String(a.recordedAt || '')));
    return records.slice(0, maxRows);
  },

  async appendTelemetryEvents(events, now = Date.now()) {
    try {
      await this._ensureInit();
      const clean = sanitizeClientTelemetryEvents(events, now);
      if (!clean.length) return [];
      for (const ev of clean) {
        const rowKey = buildReverseRowKey(ev.recordedAt, ev.eventId);
        await this.sessionsTable.upsertEntity({
          partitionKey: EVENT_PARTITION,
          rowKey,
          payloadJson: JSON.stringify(ev),
        }, 'Replace');
      }
      await pruneAzurePartition(this.sessionsTable, EVENT_PARTITION, EVENT_RETENTION_MS, MAX_TELEMETRY_EVENTS, now);
      return clean;
    } catch {
      return [];
    }
  },

  async listTelemetryEvents({ windowHours = 24, turnId, type, limit = 2000, now = Date.now() } = {}) {
    await this._ensureInit();
    const cutoff = now - clampWindowMs(windowHours, EVENT_RETENTION_MS);
    const maxRows = clampLimit(limit, 2000, MAX_TELEMETRY_EVENTS);
    const records = [];
    for await (const row of this.sessionsTable.listEntities({
      queryOptions: { filter: `PartitionKey eq '${EVENT_PARTITION}'` },
    })) {
      try {
        const rec = JSON.parse(row.payloadJson);
        if (Date.parse(rec.recordedAt) < cutoff) continue;
        if (turnId && rec.turnId !== turnId) continue;
        if (type && rec.type !== type) continue;
        records.push(rec);
      } catch {
        // Skip malformed telemetry entity.
      }
    }
    records.sort((a, b) => String(b.recordedAt || '').localeCompare(String(a.recordedAt || '')));
    return records.slice(0, maxRows);
  },
};

module.exports = {
  TURN_PARTITION,
  EVENT_PARTITION,
  memoryTelemetryMethods,
  azureTelemetryMethods,
};

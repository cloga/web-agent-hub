'use strict';

const { getRow, ordinal, readRange, writeConflict } = require('./tablePagination');
const { sanitizeEscalationMeta } = require('./adaptiveModelEscalation');
const { sanitizeAdmission } = require('./turnEscalationPolicy');
const { storedChiefCallbackFields } = require('./callbackReceipts');

const STATE = '!m1';
const FORWARD = '!m1f';
const BACKWARD = '!m1r';
const ID = '!m1i';
const MIGRATION_BATCH = 30;

const sequence = (value) => Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : 0;
const timestamp = (message) => String(message.createdAt || '').slice(0, 64);
const sortableText = (value) => {
  const text = String(value || '');
  let encoded = '';
  for (let i = 0; i < text.length; i++) encoded += (text.charCodeAt(i) + 1).toString(16).padStart(5, '0');
  return `${encoded}00000`;
};
const idKey = (id) => `${ID}${id}`;

function compareMessages(a, b) {
  return sequence(a.seq) - sequence(b.seq)
    || ordinal(timestamp(a), timestamp(b))
    || ordinal(String(a.messageId), String(b.messageId));
}

function queuedMessageCreatedAt(createdAt, precedingCreatedAt) {
  return new Date(Math.max(Date.now(), Date.parse(createdAt) || 0, (Date.parse(precedingCreatedAt) || 0) + 1)).toISOString();
}

function queuedMessageFields(message) {
  const escalationMeta = message.role === 'user' && sanitizeEscalationMeta(message.escalationMeta);
  const midTurnPolicy = message.role === 'user' && sanitizeAdmission(message.midTurnPolicy);
  return {
    ...(midTurnPolicy ? { midTurnPolicy } : {}),
    ...(escalationMeta ? { escalationMeta } : {}),
    ...(message.enqueuedAt ? { enqueuedAt: message.enqueuedAt } : {}),
    ...storedChiefCallbackFields(message),
    ...(message.hidden === true && message.callbackMeta ? { callbackMeta: message.callbackMeta } : {}),
  };
}

function indexRows(partitionKey, message, fields) {
  const { messageId, seq, createdAt } = message;
  const key = String(sequence(seq)).padStart(16, '0') + sortableText(timestamp(message)) + sortableText(messageId);
  const forward = `${FORWARD}${key}`;
  // Full-key complement (including terminators) reverses order even for prefix IDs.
  const backward = `${BACKWARD}${key.replace(/[0-9a-f]/g, (digit) => (15 - parseInt(digit, 16)).toString(16))}`;
  // Sequences are decimal strings in Table metadata; untyped integers would be Edm.Int32.
  const wireSeq = String(sequence(seq));
  const data = { partitionKey, messageId, seq: wireSeq, createdAt, ...fields };
  return [
    { ...data, rowKey: forward },
    { ...data, rowKey: backward },
    { partitionKey, rowKey: idKey(messageId), forward, backward, seq: wireSeq },
  ];
}

function stateWrite(state, patch) {
  const { partitionKey, rowKey, count, lastSeq, after, ready, etag } = { ...state, ...patch };
  return ['update', { partitionKey, rowKey, count, lastSeq: String(lastSeq), after, ready }, 'Replace', { etag }];
}

function payloadFields(row) {
  return Object.fromEntries(Object.entries(row).filter(([key]) => key.startsWith('payload') || key === 'recoveryMetaJson'));
}

async function ensureIndex(table, partitionKey, legacyMetadata) {
  let checkExisting = false;
  for (let conflicts = 0; conflicts < 32;) {
    let state = await getRow(table, partitionKey, STATE);
    if (state?.ready) return state;
    try {
      if (!state) {
        await table.createEntity({ partitionKey, rowKey: STATE, count: 0, lastSeq: '0', ready: false, after: '' });
        continue;
      }
      const legacy = await readRange(table, partitionKey, { ge: '-', gt: state.after }, MIGRATION_BATCH);
      const actions = [];
      const seen = new Set();
      let after = state.after;
      let lastSeq = sequence(state.lastSeq);
      let bytes = 0;
      for (const row of legacy) {
        const message = row.messageId ? row : { ...row, ...await legacyMetadata(row) };
        const rows = indexRows(partitionKey, message, payloadFields(row));
        const physicalBytes = Buffer.byteLength(JSON.stringify(rows));
        // The entire Azure transaction (not just each entity) must fit in 4 MiB.
        if (actions.length && bytes + physicalBytes > 3 * 1024 * 1024) break;
        after = row.rowKey;
        lastSeq = Math.max(lastSeq, sequence(message.seq));
        if (seen.has(message.messageId) || (checkExisting && await getRow(table, partitionKey, idKey(message.messageId)))) continue;
        seen.add(message.messageId);
        actions.push(...rows.map((entry) => ['create', entry]));
        bytes += physicalBytes;
      }
      await table.submitTransaction([
        stateWrite(state, { after, lastSeq, count: state.count + seen.size, ready: !legacy.length }),
        ...actions,
      ]);
      conflicts = 0;
      checkExisting = false;
    } catch (error) {
      if (!writeConflict(error)) throw error;
      // Reusing a legacy messageId at another timestamp is possible. Only probe IDs on conflict.
      checkExisting = error.statusCode === 409;
      conflicts++;
    }
  }
  throw new Error('Concurrent message index initialization exceeded retries.');
}

async function readMessage(table, partitionKey, messageId) {
  const pointer = await getRow(table, partitionKey, idKey(messageId));
  if (!pointer) return null;
  const message = await getRow(table, partitionKey, pointer.forward);
  if (message) return message;
  // A concurrent replacement can move a timestamp-tied row.
  const latest = await getRow(table, partitionKey, idKey(messageId));
  if (latest?.forward !== pointer.forward && latest) return table.getEntity(partitionKey, latest.forward);
  throw new Error('Message index points to a missing row.');
}

async function annotateRecovery(table, partitionKey, { messageId, createdAt, seq }, recoveryMetaJson, options) {
  const readCopies = async () => {
    const pointer = await getRow(table, partitionKey, idKey(messageId));
    return pointer ? Promise.all([pointer.forward, pointer.backward].map((key) => getRow(table, partitionKey, key))) : [];
  };
  const matches = (row) => row?.messageId === messageId && row.createdAt === createdAt
    && (seq == null || Number(row.seq) === seq);
  const annotated = (rows) => rows.length === 2 && rows.every((row) => matches(row) && row.recoveryMetaJson === recoveryMetaJson);
  const rows = await readCopies();
  if (rows.length !== 2 || !rows.every(matches)) throw new Error('Recovery receipt not found.');
  if (rows.some((row) => !row.etag)) throw new Error('Recovery receipt ETag is missing.');
  if (annotated(rows)) return;
  // Both covering rows must expose the same annotation without extra page reads.
  try {
    await table.submitTransaction(rows.map(({ rowKey, etag }) => [
      'update', { partitionKey, rowKey, recoveryMetaJson }, 'Merge', { etag },
    ]), options);
  } catch (error) {
    if (error.statusCode !== 412 || !annotated(await readCopies())) throw error;
  }
}

async function readPage(table, partitionKey, state, { limit, before, after }) {
  const prefix = after ? FORWARD : BACKWARD;
  const range = { ge: prefix, lt: `${prefix}g` };
  const cursor = before || after;
  if (cursor) {
    const pointer = await getRow(table, partitionKey, idKey(cursor));
    if (!pointer) return null;
    range.gt = after ? pointer.forward : pointer.backward;
  }
  const rows = await readRange(table, partitionKey, range, limit + 1);
  const hasMore = rows.length > limit;
  if (hasMore) rows.pop();
  if (!after) rows.reverse();
  return { rows, count: state.count, hasMore };
}

function readLegacyPage(table, partitionKey, limit) {
  // Same key range as the index backfill, but without writes or an unbounded walk.
  return readRange(table, partitionKey, { ge: '-' }, limit);
}

async function appendIndexedMessage(table, partitionKey, messageId, explicitSeq, insertOnly, minSeq, build, queued = false) {
  for (let attempt = 0; attempt < 32; attempt++) {
    const [state, pointer] = await Promise.all([
      getRow(table, partitionKey, STATE), getRow(table, partitionKey, idKey(messageId)),
    ]);
    if (!state?.ready) throw new Error('Message index is not ready.');
    if (pointer && insertOnly) return { existing: await readMessage(table, partitionKey, messageId) };
    const lastSeq = sequence(state.lastSeq);
    const seq = sequence(pointer?.seq) || explicitSeq || Math.max(lastSeq, state.count, minSeq) + 1;
    // Use the same index ETag for the timestamp floor and the sequence. Retry both if an append wins.
    const preceding = queued && !pointer && state.count > 0
      ? (await readRange(table, partitionKey, { ge: BACKWARD, lt: `${BACKWARD}g` }, 1))[0] : null;
    const existing = queued && pointer ? await getRow(table, partitionKey, pointer.forward) : null;
    const { message, fields, discard } = await build(seq, { preceding, existing });
    const [forward, backward, id] = indexRows(partitionKey, message, fields);
    const actions = [stateWrite(state, {
      count: state.count + (pointer ? 0 : 1), lastSeq: Math.max(lastSeq, seq),
    })];
    if (pointer) {
      for (const [row, oldKey] of [[forward, pointer.forward], [backward, pointer.backward]]) {
        if (row.rowKey !== oldKey) actions.push(['delete', { partitionKey, rowKey: oldKey }]);
      }
    }
    actions.push(...[forward, backward, id].map((row) => ['upsert', row, 'Replace']));
    try {
      await table.submitTransaction(actions);
      return { message, count: state.count + (pointer ? 0 : 1), inserted: !pointer };
    } catch (error) {
      if (!writeConflict(error)) throw error;
      if (discard) {
        const winner = await readMessage(table, partitionKey, messageId);
        if (winner?.payloadBlobKey === fields.payloadBlobKey) {
          return { message, count: state.count + (pointer ? 0 : 1), inserted: !pointer };
        }
        await discard();
      }
    }
  }
  throw new Error('Concurrent message publication exceeded retries.');
}

async function getIndexState(table, partitionKey) {
  return getRow(table, partitionKey, STATE);
}

function readToolTelemetry(table, partitionKey, limit, abortSignal) {
  return readRange(table, partitionKey, { ge: BACKWARD, lt: `${BACKWARD}g` }, limit, {
    select: [
      'createdAt',
      'toolTelemetryHost',
      'toolTelemetryJson',
      'toolTelemetryPartial',
      'subagentToolTelemetryJson',
      'subagentToolTelemetryPartial',
    ],
    abortSignal,
  });
}

module.exports = {
  annotateRecovery, appendIndexedMessage, compareMessages, ensureIndex, getIndexState, readMessage, readPage,
  readLegacyPage, readToolTelemetry, queuedMessageCreatedAt, queuedMessageFields,
};

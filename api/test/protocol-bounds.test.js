'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  EVENT_TYPES,
  TOOL_PAYLOAD_MAX_BYTES,
  MESSAGE_PAYLOAD_MAX_BYTES,
  PRESERVED_SHORT_STRING_BYTES,
  boundPayloadSize,
  boundEventPayload,
  isKnownEventType,
  safeFilterKnownVariants,
  buildEnvelope,
} = require('../src/lib/protocol');

test('boundPayloadSize leaves payloads within budget untouched', () => {
  const input = { id: 'tool_1', label: 'Running tests', output: 'ok' };
  const result = boundPayloadSize(input, { maxBytes: TOOL_PAYLOAD_MAX_BYTES });
  assert.strictEqual(result, input);
});

test('boundPayloadSize truncates oversized tool output, preserves <= 1 KiB fields, and is idempotent', () => {
  const input = {
    toolCallId: 'tc_12345',
    path: 'api/src/lib/protocol.js',
    stdout: 'A'.repeat(120 * 1024),
    stderr: 'B'.repeat(40 * 1024),
  };
  const bounded = boundEventPayload(EVENT_TYPES.TURN_TOOL, input);
  const bytes = Buffer.byteLength(JSON.stringify(bounded), 'utf8');
  assert.ok(bytes <= TOOL_PAYLOAD_MAX_BYTES, `expected <= ${TOOL_PAYLOAD_MAX_BYTES}, got ${bytes}`);
  assert.equal(bounded.toolCallId, 'tc_12345');
  assert.equal(bounded.path, 'api/src/lib/protocol.js');
  assert.match(bounded.stdout, /…\[truncated /);
  // Idempotent on second pass
  const boundedAgain = boundEventPayload(EVENT_TYPES.TURN_TOOL, bounded);
  assert.deepEqual(boundedAgain, bounded);
});

test('boundPayloadSize replaces oversized data URLs and trims oversized arrays without breaking schema', () => {
  const input = {
    id: 'msg_1',
    preview: `data:image/png;base64,${'x'.repeat(300 * 1024)}`,
    items: Array.from({ length: 400 }, (_, i) => ({ id: `i_${i}`, text: 'z'.repeat(900) })),
  };
  const bounded = boundPayloadSize(input, { maxBytes: MESSAGE_PAYLOAD_MAX_BYTES });
  const bytes = Buffer.byteLength(JSON.stringify(bounded), 'utf8');
  assert.ok(bytes <= MESSAGE_PAYLOAD_MAX_BYTES, `expected <= ${MESSAGE_PAYLOAD_MAX_BYTES}, got ${bytes}`);
  assert.equal(bounded.id, 'msg_1');
  assert.match(bounded.preview, /^…\[truncated data URL:/);
  assert.ok(Array.isArray(bounded.items));
  assert.ok(bounded.items.length < 400);
  assert.ok(bounded.items.every((item) => item && typeof item.id === 'string' && typeof item.text === 'string'));
  assert.deepEqual(boundPayloadSize(bounded, { maxBytes: MESSAGE_PAYLOAD_MAX_BYTES }), bounded);
});

test('buildEnvelope bounds turn.tool payload automatically and preserves short strings', () => {
  const env = buildEnvelope(EVENT_TYPES.TURN_TOOL, {
    callId: 'c1',
    output: 'x'.repeat(100 * 1024),
  });
  assert.equal(env.payload.callId, 'c1');
  assert.ok(Buffer.byteLength(JSON.stringify(env.payload), 'utf8') <= TOOL_PAYLOAD_MAX_BYTES);
  assert.equal(PRESERVED_SHORT_STRING_BYTES, 1024);
});

test('isKnownEventType and safeFilterKnownVariants drop unknown variants safely', () => {
  assert.equal(isKnownEventType(EVENT_TYPES.TURN_DELTA), true);
  assert.equal(isKnownEventType('future.unrecognized_event'), false);

  const mixed = [
    { type: 'turn.delta', delta: 'hi' },
    { type: 'future.v2.widget', data: 123 },
    { type: 'turn.done', length: 2 },
  ];
  const filtered = safeFilterKnownVariants(mixed, new Set([EVENT_TYPES.TURN_DELTA, EVENT_TYPES.TURN_DONE]));
  assert.deepEqual(filtered, [
    { type: 'turn.delta', delta: 'hi' },
    { type: 'turn.done', length: 2 },
  ]);
});

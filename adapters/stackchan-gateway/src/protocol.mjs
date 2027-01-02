/**
 * StackChan binary frame protocol and xiaozhi-esp32 v2 JSON protocol helpers.
 */

export const STACKCHAN_MSG = Object.freeze({
  OPUS: 0x01,
  JPEG: 0x02,
  CONTROL_AVATAR: 0x03,
  CONTROL_MOTION: 0x04,
  ON_CAMERA: 0x05,
  OFF_CAMERA: 0x06,
  TEXT_MESSAGE: 0x07,
  PING: 0x10,
  PONG: 0x11,
  ON_AUDIO: 0x18,
  OFF_AUDIO: 0x19,
  AIMED_TAKE_PHOTO: 0x1a,
});

const LISTEN_STATES = new Set(['start', 'stop', 'detect']);
const CAMERA_ACTIONS = new Set(['on', 'off', 'photo']);
const DEVICE_EVENTS = new Set(['screen_poke', 'fall_tipped', 'fall_recovered', 'hard_shake']);

function toPayloadBuffer(payload) {
  if (payload === undefined || payload === null) {
    return Buffer.alloc(0);
  }
  if (Buffer.isBuffer(payload)) {
    return payload;
  }
  if (payload instanceof Uint8Array) {
    return Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);
  }
  if (typeof payload === 'string') {
    return Buffer.from(payload, 'utf8');
  }
  if (typeof payload === 'object') {
    return Buffer.from(JSON.stringify(payload), 'utf8');
  }
  throw new TypeError('StackChan payload must be a Buffer, string, or plain object');
}

/**
 * Encode a StackChan binary frame: 1B msgType + 4B big-endian uint32 length + payload.
 */
export function encodeStackChanFrame(msgType, payload = Buffer.alloc(0)) {
  if (!Number.isInteger(msgType) || msgType < 0 || msgType > 0xff) {
    throw new RangeError(`Invalid StackChan msgType: ${msgType}`);
  }
  const payloadBuf = toPayloadBuffer(payload);
  const frame = Buffer.allocUnsafe(5 + payloadBuf.length);
  frame[0] = msgType;
  frame.writeUInt32BE(payloadBuf.length, 1);
  if (payloadBuf.length > 0) {
    payloadBuf.copy(frame, 5);
  }
  return frame;
}

/**
 * Decode a StackChan binary frame. Returns null if malformed, truncated, or length-mismatched.
 */
export function decodeStackChanFrame(buf) {
  const input = Buffer.isBuffer(buf)
    ? buf
    : buf instanceof Uint8Array
      ? Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength)
      : null;

  if (!input || input.length < 5) {
    return null;
  }

  const msgType = input[0];
  const declaredLength = input.readUInt32BE(1);
  if (input.length !== 5 + declaredLength) {
    return null;
  }

  return {
    msgType,
    payload: input.subarray(5),
  };
}

/**
 * Parse and normalize an inbound xiaozhi-esp32 v2 JSON message.
 * Returns null on invalid JSON, non-object values, or missing/invalid required fields.
 */
export function parseXiaozhiJson(rawText) {
  const text = Buffer.isBuffer(rawText)
    ? rawText.toString('utf8')
    : typeof rawText === 'string'
      ? rawText
      : null;

  if (text === null) {
    return null;
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }
  if (typeof parsed.type !== 'string' || parsed.type.length === 0) {
    return null;
  }

  const sessionId =
    typeof parsed.session_id === 'string'
      ? parsed.session_id
      : typeof parsed.sessionId === 'string'
        ? parsed.sessionId
        : null;

  switch (parsed.type) {
    case 'hello':
      return {
        type: 'hello',
        version: typeof parsed.version === 'number' ? parsed.version : 2,
        transport: typeof parsed.transport === 'string' ? parsed.transport : 'websocket',
        audioParams:
          parsed.audio_params && typeof parsed.audio_params === 'object'
            ? parsed.audio_params
            : parsed.audioParams && typeof parsed.audioParams === 'object'
              ? parsed.audioParams
              : null,
        features:
          parsed.features && typeof parsed.features === 'object' ? parsed.features : null,
        pipelineMode:
          typeof parsed.pipeline_mode === 'string'
            ? parsed.pipeline_mode
            : typeof parsed.pipelineMode === 'string'
              ? parsed.pipelineMode
              : null,
        raw: parsed,
      };

    case 'listen': {
      if (typeof parsed.state !== 'string' || !LISTEN_STATES.has(parsed.state)) {
        return null;
      }
      return {
        type: 'listen',
        state: parsed.state,
        mode: typeof parsed.mode === 'string' ? parsed.mode : null,
        text: typeof parsed.text === 'string' ? parsed.text : '',
        sessionId,
        raw: parsed,
      };
    }

    case 'abort':
      return {
        type: 'abort',
        reason: typeof parsed.reason === 'string' ? parsed.reason : '',
        sessionId,
        raw: parsed,
      };

    case 'device_event': {
      const { event, emotion } = parsed;
      if (!DEVICE_EVENTS.has(event)) return null;
      if ((event === 'fall_tipped' || event === 'hard_shake') && (emotion === 'fall_cry' || emotion === 'fall_dizzy')) {
        return { type: 'device_event', event, emotion };
      }
      return { type: 'device_event', event };
    }

    case 'mcp':
      return {
        type: 'mcp',
        payload:
          parsed.payload && typeof parsed.payload === 'object' && !Array.isArray(parsed.payload)
            ? parsed.payload
            : null,
        sessionId,
        raw: parsed,
      };

    case 'session':
      return {
        type: 'session',
        action: typeof parsed.action === 'string' ? parsed.action : '',
        sessionId,
        alias: typeof parsed.alias === 'string' ? parsed.alias : null,
        raw: parsed,
      };

    case 'camera': {
      if (typeof parsed.action !== 'string' || !CAMERA_ACTIONS.has(parsed.action)) {
        return null;
      }
      return {
        type: 'camera',
        action: parsed.action,
        raw: parsed,
      };
    }

    default:
      return {
        type: parsed.type,
        sessionId,
        raw: parsed,
      };
  }
}

export function buildHelloReply({
  sessionId,
  version = 2,
  deviceEvents = false,
  audioParams = {
    format: 'opus',
    sample_rate: 16000,
    channels: 1,
    frame_duration: 60,
  },
} = {}) {
  const safeVersion = Number.isInteger(Number(version)) && Number(version) > 0 ? Number(version) : 2;
  return {
    type: 'hello',
    transport: 'websocket',
    version: safeVersion,
    ...(deviceEvents ? { features: { stackchan_device_events: true } } : {}),
    ...(sessionId ? { session_id: sessionId } : {}),
    audio_params: audioParams,
  };
}

export function buildTtsState(state, text = '') {
  return {
    type: 'tts',
    state,
    ...(text ? { text } : {}),
  };
}

export function buildSttMessage(text) {
  return {
    type: 'stt',
    text: String(text ?? ''),
  };
}

export function buildEmotionMessage(emotion, text = '') {
  return {
    type: 'llm',
    emotion,
    ...(text ? { text } : {}),
  };
}

export function buildMcpRequest(id, method, params = {}) {
  return {
    type: 'mcp',
    payload: {
      jsonrpc: '2.0',
      id,
      method,
      params,
    },
  };
}

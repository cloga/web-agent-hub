export const A2A_PROTOCOL_VERSION = 'a2a-payload-v1';
export const A2A_DEFAULT_PAGE_BYTES = 8192;
export const A2A_MAX_PAGE_BYTES = 32768;
const A2A_MIN_PAGE_BYTES = 256;

function parseFiniteNumber(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export function extractA2aPayloadFields(data) {
  if (!data || typeof data !== 'object') return {};
  const totalChars = parseFiniteNumber(data.totalChars);
  const totalBytes = parseFiniteNumber(data.totalBytes);
  return {
    ...(data.truncated ? { truncated: true } : {}),
    ...(totalChars !== null ? { totalChars } : {}),
    ...(totalBytes !== null ? { totalBytes } : {}),
    ...(data.payloadRef && typeof data.payloadRef === 'object' && !Array.isArray(data.payloadRef)
      ? { payloadRef: data.payloadRef }
      : {}),
  };
}

export function buildReadA2aPayloadTool(bridge, {
  sessionId,
  signal = null,
  onTool = null,
} = {}) {
  const sid = String(sessionId || '').trim();
  const notify = (text) => { if (typeof onTool === 'function') onTool(text); };

  return {
    name: 'read_a2a_payload',
    description: 'Read UTF-8 byte-paged chunks of any large A2A result (using payloadRef returned by ask_host_readonly, run_host_action, read_host_action_result, read_chief_handoff_result, ask_agents, etc.) by sessionId, artifactId, offset, and limit (up to 32768 bytes per page).',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['sessionId', 'artifactId'],
      properties: {
        sessionId: {
          type: 'string',
          minLength: 1,
          description: 'Owning Hub sessionId from payloadRef.sessionId.',
        },
        artifactId: {
          type: 'string',
          minLength: 1,
          description: 'A2A payload artifactId from payloadRef.artifactId (must start with "a2a_").',
        },
        offset: {
          type: 'number',
          minimum: 0,
          default: 0,
          description: 'Optional 0-based UTF-8 byte offset (default 0).',
        },
        limit: {
          type: 'number',
          minimum: A2A_MIN_PAGE_BYTES,
          maximum: A2A_MAX_PAGE_BYTES,
          default: A2A_DEFAULT_PAGE_BYTES,
          description: 'Optional page size in bytes (256..32768, default 8192).',
        },
      },
    },
    async execute({
      sessionId: targetSessionId = '',
      artifactId = '',
      offset = 0,
      limit = A2A_DEFAULT_PAGE_BYTES,
    } = {}) {
      if (!sid) {
        return {
          ok: false,
          httpStatus: 400,
          code: 'MISSING_SESSION_ID',
          error: 'Active sessionId is required to read A2A payloads.',
        };
      }
      const cleanSessionId = String(targetSessionId || '').trim();
      const cleanArtifactId = String(artifactId || '').trim();
      if (!cleanSessionId || !cleanArtifactId) {
        return {
          ok: false,
          httpStatus: 400,
          code: 'INVALID_A2A_PAYLOAD_ARGS',
          error: 'sessionId and artifactId are required.',
        };
      }
      if (!cleanArtifactId.startsWith('a2a_')) {
        return {
          ok: false,
          httpStatus: 400,
          code: 'INVALID_A2A_ARTIFACT_ID',
          error: 'artifactId must start with "a2a_".',
        };
      }

      const rawOffset = Number(offset);
      const safeOffset = Number.isFinite(rawOffset) && rawOffset >= 0 ? Math.floor(rawOffset) : 0;
      const rawLimit = Number(limit);
      const safeLimit = Number.isFinite(rawLimit) && rawLimit > 0
        ? Math.max(A2A_MIN_PAGE_BYTES, Math.min(A2A_MAX_PAGE_BYTES, Math.floor(rawLimit)))
        : A2A_DEFAULT_PAGE_BYTES;

      notify(`分页读取 A2A 大结果（${cleanArtifactId} · offset=${safeOffset}）…`);
      const res = await bridge._hubApiRequest(
        'GET',
        '/api/a2a/payloads/' + encodeURIComponent(cleanSessionId) + '/' + encodeURIComponent(cleanArtifactId)
          + '/page?sourceSessionId=' + encodeURIComponent(sid)
          + '&offset=' + safeOffset
          + '&limit=' + safeLimit,
        null,
        { signal, timeoutMs: 15_000 },
      );

      if (!res?.ok || res.data?.ok === false) {
        return {
          ok: false,
          httpStatus: res?.httpStatus || 500,
          code: res?.data?.code || res?.code || 'A2A_PAYLOAD_READ_FAILED',
          error: res?.data?.error || res?.error || 'Failed to read A2A payload page.',
        };
      }

      const data = res.data && typeof res.data === 'object' ? res.data : {};
      const content = String(data.content ?? '');
      const parsedOffset = parseFiniteNumber(data.offset);
      const parsedLimit = parseFiniteNumber(data.limit);
      const parsedBytesReturned = parseFiniteNumber(data.bytesReturned);
      const parsedTotalBytes = parseFiniteNumber(data.totalBytes);
      const parsedNextOffset = parseFiniteNumber(data.nextOffset);

      return {
        ok: true,
        protocol: String(data.protocol || A2A_PROTOCOL_VERSION),
        sessionId: String(data.sessionId || cleanSessionId),
        artifactId: String(data.artifactId || cleanArtifactId),
        offset: parsedOffset !== null ? parsedOffset : safeOffset,
        limit: parsedLimit !== null ? parsedLimit : safeLimit,
        bytesReturned: parsedBytesReturned !== null ? parsedBytesReturned : Buffer.byteLength(content, 'utf8'),
        totalBytes: parsedTotalBytes !== null ? parsedTotalBytes : 0,
        nextOffset: parsedNextOffset !== null ? parsedNextOffset : null,
        eof: Boolean(data.eof),
        content,
      };
    },
  };
}

import { extractA2aPayloadFields } from './a2a-payload.mjs';

const DEFAULT_WAIT_SECONDS = 45;
const MAX_WAIT_SECONDS = 90;
const DEFAULT_POLL_INTERVAL_MS = 1000;
const TERMINAL_STATUSES = new Set(['completed', 'failed', 'timeout', 'cancelled', 'error']);

function sleepAbortable(ms, signal) {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    };
    const onAbort = () => {
      clearTimeout(timer);
      done();
    };
    const timer = setTimeout(done, ms);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

export function buildAskHostReadonlyTool(bridge, {
  sessionId,
  signal = null,
  onTool = null,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
} = {}) {
  const sid = String(sessionId || '').trim();
  const notify = (text) => { if (typeof onTool === 'function') onTool(text); };

  return {
    name: 'ask_host_readonly',
    description: 'Directly ask another accessible online host a read-only question (1-hop peer-to-peer, strictly readonly & zero write permissions, bypassing Chief). The target host can read files and run safe allowlisted zero-shell diagnostics (inspect_host_readonly: binary versions, systemd/service status & redacted logs, allowlisted .env key names without values, directory metadata, listening ports, redacted process list, host resources). Prefer device_get_diagnostics or get_host_telemetry for structured telemetry/logs first; use ask_host_readonly when deeper read-only host inspection is needed.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        hostId: {
          type: 'string',
          minLength: 1,
          description: 'Target hostId to query (e.g. home-dell-7400-copilot or home-copilot).',
        },
        question: {
          type: 'string',
          minLength: 1,
          maxLength: 4000,
          description: 'Concise read-only diagnostic or inspection question for the target host.',
        },
        timeoutSeconds: {
          type: 'number',
          minimum: 5,
          maximum: MAX_WAIT_SECONDS,
          description: 'Max seconds to wait synchronously for the target host reply (default 45, max 90).',
        },
      },
      required: ['hostId', 'question'],
    },
    async execute({ hostId = '', question = '', timeoutSeconds = DEFAULT_WAIT_SECONDS } = {}) {
      const targetHost = String(hostId || '').trim();
      const cleanQuestion = String(question || '').trim().slice(0, 4000);
      if (!targetHost || !cleanQuestion) {
        return { ok: false, error: 'hostId and question are required.' };
      }
      if (!sid) {
        return { ok: false, error: 'Active sessionId is required for direct readonly ask.' };
      }
      const rawSec = Number(timeoutSeconds);
      const waitSec = Number.isFinite(rawSec) && rawSec > 0
        ? Math.max(5, Math.min(MAX_WAIT_SECONDS, Math.floor(rawSec)))
        : DEFAULT_WAIT_SECONDS;

      notify(`直连向 ${targetHost} 发起只读问询（跳过 Chief）…`);
      const started = await bridge._hubApiRequest(
        'POST',
        `/api/hosts/${encodeURIComponent(targetHost)}/readonly-ask`,
        {
          sourceSessionId: sid,
          question: cleanQuestion,
          timeoutSeconds: waitSec,
          hopCount: 0,
        },
        { signal, timeoutMs: 12_000 },
      );
      if (!started?.ok || !started.data?.runId) {
        return {
          ok: false,
          httpStatus: started?.httpStatus || 500,
          code: started?.data?.code || started?.code || 'READONLY_ASK_FAILED',
          error: started?.data?.error || started?.error || `Failed to dispatch readonly ask to ${targetHost}.`,
        };
      }

      const runId = String(started.data.runId);
      const deadline = Date.now() + waitSec * 1000;
      const interval = Math.max(50, Number(pollIntervalMs) || DEFAULT_POLL_INTERVAL_MS);
      const pollPath = `/api/hosts/readonly-ask/${encodeURIComponent(runId)}?sourceSessionId=${encodeURIComponent(sid)}`;

      while (true) {
        if (signal?.aborted) {
          return { ok: false, runId, targetHostId: targetHost, status: 'aborted', error: 'Aborted while waiting for target host reply.' };
        }
        const res = await bridge._hubApiRequest('GET', pollPath, null, { signal, timeoutMs: 10_000 });
        if (!res?.ok) {
          return {
            ok: false,
            runId,
            targetHostId: targetHost,
            httpStatus: res?.httpStatus || 500,
            error: res?.data?.error || res?.error || 'Failed to read direct readonly ask result.',
          };
        }
        const status = String(res.data?.status || 'running');
        if (TERMINAL_STATUSES.has(status)) {
          return {
            ok: status === 'completed',
            runId,
            targetHostId: res.data?.targetHostId || targetHost,
            targetDisplayName: res.data?.targetDisplayName || '',
            status,
            answer: String(res.data?.answer || ''),
            sources: Array.isArray(res.data?.sources) ? res.data.sources : [],
            ...extractA2aPayloadFields(res.data),
            ...(res.data?.error ? { error: String(res.data.error) } : {}),
          };
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          return {
            ok: false,
            timedOut: true,
            runId,
            targetHostId: targetHost,
            status: 'running',
            error: `Timed out after ${waitSec}s waiting for ${targetHost} readonly reply.`,
          };
        }
        await sleepAbortable(Math.min(interval, remaining), signal);
      }
    },
  };
}

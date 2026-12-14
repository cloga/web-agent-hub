import { withAbortSignal } from '../../shared/abortable.mjs';

export async function probeCopilotAuth(createClient, signal = AbortSignal.timeout(10000)) {
  let client;
  try {
    if (signal.aborted) return 'indeterminate';
    client = createClient();
    if (typeof client?.start !== 'function' || typeof client.getAuthStatus !== 'function') return 'unsupported';
    await withAbortSignal(() => client.start(), signal);
    const status = await withAbortSignal(() => client.getAuthStatus(), signal);
    if (typeof status?.isAuthenticated !== 'boolean') return 'indeterminate';
    if (status.authType && status.authType !== 'user') {
      return ['env', 'gh-cli', 'hmac', 'api-key', 'token'].includes(status.authType) ? 'alternate_auth' : 'indeterminate';
    }
    if (!status.isAuthenticated) return 'not_authenticated';
    return status.authType === 'user' ? 'reported_authenticated' : 'indeterminate';
  } catch {
    return 'indeterminate';
  } finally {
    if (typeof client?.stop === 'function') {
      try {
        await withAbortSignal(() => client.stop(), AbortSignal.timeout(2000));
      } catch {
        if (typeof client.forceStop === 'function') {
          try { await withAbortSignal(() => client.forceStop(), AbortSignal.timeout(2000)); }
          catch { /* Do not forward SDK diagnostics from auth probes. */ }
        }
      }
    }
  }
}

export function createCopilotProbeReceiver({ hubUrl, hostId, hostToken, fetchImpl, check, logger, getStartedAt }) {
  const lifecycle = new AbortController();
  const url = `${hubUrl.replace(/\/+$/, '')}/api/hosts/copilot-auth`;
  const post = (route, body) => fetchImpl(`${url}/${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Hub-Host-Id': hostId, 'X-Hub-Host-Token': hostToken },
    body: JSON.stringify(body),
    signal: AbortSignal.any([lifecycle.signal, AbortSignal.timeout(6000)]),
  });
  return {
    stop: () => lifecycle.abort(),
    async receive(envelope) {
      const { operationId } = envelope.payload || {};
      const startedAt = getStartedAt();
      if (lifecycle.signal.aborted || envelope.hostId !== hostId
        || !startedAt || envelope.payload?.startedAt !== startedAt
        || typeof operationId !== 'string' || !/^[a-f0-9-]{36}$/.test(operationId)) return;
      try {
        const claim = await post('claim', { operationId, startedAt });
        if ([401, 403, 404, 409].includes(claim.status)) return;
        if (!claim.ok) throw new Error('Probe claim failed');
        const command = await claim.json();
        const remaining = Date.parse(command.expiresAt) - Date.now();
        if (command.operationId !== operationId || !(remaining > 0) || lifecycle.signal.aborted) return;
        const signal = AbortSignal.any([lifecycle.signal, AbortSignal.timeout(Math.min(10000, remaining))]);
        const status = await check(signal);
        if (lifecycle.signal.aborted || Date.parse(command.expiresAt) <= Date.now()) return;
        const result = await post('result', { operationId, startedAt, status });
        if (!result.ok && ![401, 403, 404, 409].includes(result.status)) throw new Error('Probe result failed');
      } catch {
        if (!lifecycle.signal.aborted) logger.warn('[copilot-worker] Authentication status check could not be delivered.');
      }
    },
  };
}

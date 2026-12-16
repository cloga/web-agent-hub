export const fullCommit = (value) => typeof value === 'string' && value.length === 40 && /^(?!0{40}$)[a-f0-9]{40}$/i.test(value);

export async function fetchLiveJson(origin, path, { fetchImpl = globalThis.fetch, headers, body, signal, expected = 200 } = {}) {
  let response;
  const timeout = AbortSignal.timeout(10000);
  try {
    response = await fetchImpl(new URL(path, origin), {
      method: body === undefined ? 'GET' : 'POST',
      headers: { accept: 'application/json', ...headers, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: 'no-store', redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch (error) {
    throw new Error(['AbortError', 'TimeoutError'].includes(error.name) ? 'Probe request timed out.' : 'Probe request failed.');
  }
  if (response.status !== expected) {
    await response.body?.cancel();
    throw new Error(`Unexpected HTTP ${response.status} (expected ${expected}).`);
  }
  if (expected === 403) {
    await response.body?.cancel();
    return null;
  }
  try {
    return await response.json();
  } catch {
    throw new Error('Probe response was not valid JSON.');
  }
}

export async function verifyLiveDeployment(origin, deployedCommit, fetchImpl) {
  const health = await fetchLiveJson(origin, '/api/health', { fetchImpl });
  if (!fullCommit(deployedCommit) || health?.service !== 'web-agent-hub-api'
    || health.ok !== true || health.deployedCommit !== deployedCommit.toLowerCase()) {
    throw new Error('Live Hub health did not confirm the requested deployment commit.');
  }
}

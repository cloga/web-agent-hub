import { setTimeout as sleep } from 'node:timers/promises';
import { http1Fetch } from './http1Fetch.mjs';

const VERIFY_URI = 'https://github.com/login/device';
const TOKEN_URL = 'https://github.com/login/oauth/access_token';
const USER_AGENT = 'web-agent-hub';
const REQUEST_TIMEOUT_MS = 15000;
const SETUP_ERRORS = ['device_flow_disabled', 'incorrect_client_credentials'];
const PERMANENT_REFRESH_ERRORS = new Set([
  'bad_refresh_token', 'incorrect_client_credentials', 'invalid_grant', 'access_denied', 'expired_token',
]);
const validSeconds = (value) => Number.isSafeInteger(value) && value > 0;
const validToken = (value) => typeof value === 'string' && /^[a-zA-Z0-9_]{20,255}$/.test(value);
const failure = (code, httpStatus) => Object.assign(new Error('GitHub device authorization failed.'), { code, httpStatus });
function tokenResult(body, previousRefreshToken) {
  if (body?.token_type !== 'bearer' || !validToken(body.access_token)
    || (Object.hasOwn(body, 'refresh_token') && !validToken(body.refresh_token))) return null;
  const refreshToken = body.refresh_token ?? previousRefreshToken;
  return {
    token: body.access_token,
    ...(refreshToken ? { refreshToken } : {}),
    ...(validSeconds(body.expires_in) ? { expiresIn: body.expires_in } : {}),
    ...(validSeconds(body.refresh_token_expires_in) ? { refreshTokenExpiresIn: body.refresh_token_expires_in } : {}),
  };
}

export function isGitHubDeviceLoginConfigured(value) {
  if (typeof value !== 'string') return false;
  const id = value.trim();
  return /^[a-zA-Z0-9._-]{8,80}$/.test(id) && !/^(?:gh[pousr]_|github_pat_|[a-f0-9]{40}$)/i.test(id);
}

export async function authorizeGitHubDevice({
  clientId, signal, expiresAt, onCode, fetchImpl = http1Fetch, wait = sleep,
}) {
  if (!isGitHubDeviceLoginConfigured(clientId)) throw failure('device_login_unconfigured');
  const request = async (url, init, oauthErrors = []) => {
    const reqTimeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    let response;
    try {
      response = await fetchImpl(url, {
        ...init,
        headers: { 'User-Agent': USER_AGENT, ...(init?.headers || {}) },
        redirect: 'error',
        signal: AbortSignal.any([signal, reqTimeout]),
      });
    } catch (error) {
      if (signal?.aborted) throw failure('cancelled');
      if (reqTimeout.aborted || error?.name === 'TimeoutError') throw failure('timeout');
      throw failure('login_failed');
    }
    const httpStatus = response.status;
    if (response.ok) {
      try { return { body: await response.json(), httpStatus }; } catch { throw failure('login_failed', httpStatus); }
    }
    if (oauthErrors.length) {
      const body = await response.json().catch(() => null);
      if (SETUP_ERRORS.includes(body?.error)
        || ([400, 401, 403, 404].includes(httpStatus) && oauthErrors.includes(body?.error))) return { body, httpStatus };
    }
    throw failure('login_failed', httpStatus);
  };
  const post = async (url, params, oauthErrors = []) => {
    const { body, httpStatus } = await request(url, {
      method: 'POST', headers: { Accept: 'application/json' },
      body: new URLSearchParams({ client_id: clientId.trim(), ...params }),
    }, oauthErrors.length ? oauthErrors : SETUP_ERRORS);
    if (SETUP_ERRORS.includes(body?.error)) throw failure('device_login_unconfigured', httpStatus);
    return body;
  };
  const device = await post('https://github.com/login/device/code', { scope: 'repo workflow' });
  if (device?.verification_uri !== VERIFY_URI || !/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(device?.user_code || '')
    || !/^[a-zA-Z0-9]{40}$/.test(device?.device_code || '') || !validSeconds(device.interval)
    || !validSeconds(device.expires_in)) throw failure('login_failed');
  const deadline = Math.min(expiresAt, Date.now() + device.expires_in * 1000);
  if (deadline <= Date.now()) throw failure('timeout');
  onCode({ verificationUri: VERIFY_URI, userCode: device.user_code, expiresAt: new Date(deadline).toISOString() });
  let interval = device.interval;
  let pollTimeouts = 0;
  for (;;) {
    await wait(Math.max(0, Math.min(interval * 1000, deadline - Date.now())), undefined, { signal });
    signal.throwIfAborted();
    if (Date.now() >= deadline) throw failure('timeout');
    let result;
    try {
      result = await post(TOKEN_URL, {
        device_code: device.device_code, grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      }, ['authorization_pending', 'slow_down', 'expired_token', 'access_denied']);
      pollTimeouts = 0;
    } catch (error) {
      if (error?.code === 'timeout' && !signal?.aborted && Date.now() < deadline && ++pollTimeouts < 3) continue;
      throw error;
    }
    if (result?.error === 'authorization_pending') continue;
    if (result?.error === 'slow_down') {
      interval = Math.max(interval + 5, validSeconds(result.interval) ? result.interval : 0);
      continue;
    }
    if (result?.error === 'expired_token') throw failure('timeout');
    if (result?.error === 'access_denied') throw failure('cancelled');
    const credentials = tokenResult(result);
    if (!credentials) throw failure('login_failed');
    const { body: user, httpStatus } = await request('https://api.github.com/user', {
      headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${credentials.token}` },
    });
    return { login: user?.login, clientId: clientId.trim(), ...credentials,
      ...(Number.isInteger(httpStatus) ? { httpStatus } : {}) };
  }
}

export async function refreshGitHubAccessToken({ clientId, refreshToken, signal, fetchImpl = http1Fetch }) {
  const failure = (code, permanent = false, httpStatus) => Object.assign(new Error('GitHub OAuth refresh failed.'), {
    code, permanent, httpStatus,
  });
  if (!isGitHubDeviceLoginConfigured(clientId) || !validToken(refreshToken)) throw failure('invalid_refresh_configuration');
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let response, body;
  try {
    requestSignal.throwIfAborted();
    response = await fetchImpl(TOKEN_URL, {
      method: 'POST', headers: { Accept: 'application/json', 'User-Agent': USER_AGENT }, redirect: 'error', signal: requestSignal,
      body: new URLSearchParams({ grant_type: 'refresh_token', client_id: clientId.trim(), refresh_token: refreshToken }),
    });
    if (response.status !== 429 && !(response.status >= 500)) body = await response.json();
  } catch (error) {
    if (signal?.aborted) throw failure('cancelled');
    if (timeout.aborted || error?.name === 'TimeoutError') throw failure('GITHUB_TIMEOUT');
    throw failure('github_refresh_unavailable', false, response?.status);
  }
  if ((response.ok || [400, 401, 403].includes(response.status)) && PERMANENT_REFRESH_ERRORS.has(body?.error)) {
    throw failure(body.error, true, response.status);
  }
  const credentials = response.ok && !body?.error && tokenResult(body, refreshToken);
  if (!credentials) throw failure('github_refresh_unavailable', false, response.status);
  return { ...credentials, ...(Number.isInteger(response.status) ? { httpStatus: response.status } : {}) };
}

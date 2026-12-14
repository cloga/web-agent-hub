import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import timers from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';
import { azureChildEnvironment, launchAzureProcess, resolveAzExecutable } from './azureProcess.mjs';

export { resolveAzExecutable };
const PROFILE_ID = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const validUuid = (value) => typeof value === 'string' && UUID.test(value);
const defaultCaches = new Map();
const safeText = (value) => {
  if (typeof value !== 'string') return '';
  const text = stripVTControlCharacters(value).replace(/[\x00-\x1f\x7f]/g, '');
  if (/(?:bearer|access.?token|refresh.?token|client.?secret|password|authorization)\s*[:= ]/i.test(text)
    || /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|[A-Za-z0-9_+/-]{64,}/.test(text)) return '';
  return text.slice(0, 80);
};

export const validateAzureProfileId = (id) => typeof id === 'string' && PROFILE_ID.test(id);

export function resolveAzureProfile(profileId, { homeDir = os.homedir(), fsImpl = fs, create = false } = {}) {
  if (!validateAzureProfileId(profileId)) throw new Error('Invalid Azure profile ID.');
  const home = fsImpl.realpathSync(homeDir);
  const parts = profileId === 'default' ? ['.azure'] : ['.web-agent-hub', 'azure-profiles', profileId];
  let current = home;
  for (const part of parts) {
    current = path.join(current, part);
    try {
      const stat = fsImpl.lstatSync(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('Unsafe Azure profile directory.');
      const real = fsImpl.realpathSync(current);
      const relative = path.relative(home, real);
      if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Unsafe Azure profile directory.');
      current = real;
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error('Unsafe Azure profile directory.');
      if (create) fsImpl.mkdirSync(current, { mode: 0o700 });
    }
  }
  return { profileId, configDir: current };
}

// baseDir is the host home, never an arbitrary per-profile destination.
export function resolveAzureConfigDir(profileId, { baseDir = os.homedir(), ...options } = {}) {
  return resolveAzureProfile(profileId, { ...options, homeDir: baseDir }).configDir;
}

function accountSummaryFrom(raw) {
  const items = JSON.parse(stripVTControlCharacters(raw));
  if (!Array.isArray(items)) throw new Error('Invalid Azure account summary.');
  const accounts = items.filter((item) => item && validUuid(item.id) && validUuid(item.tenantId))
    .sort((a, b) => Number(b.isDefault === true) - Number(a.isDefault === true));
  const subscriptions = accounts.slice(0, 10).map((item) => ({
    id: item.id, name: safeText(item.name), tenantId: item.tenantId, isDefault: item.isDefault === true,
  }));
  const identity = safeText(accounts[0]?.user?.name);
  const user = validUuid(identity) || /^[^\s@]{1,64}@[a-zA-Z0-9.-]+$/.test(identity) ? identity : '';
  return { subscriptions, subscriptionCount: accounts.length, ...(user ? { user } : {}) };
}

export async function probeAzureAuth(options = {}) {
  const { homeDir = os.homedir(), fsImpl = fs, ttlMs = 120000, force = false } = options;
  let cache = options.cache;
  if (!cache) {
    if (!defaultCaches.has(homeDir)) defaultCaches.set(homeDir, {});
    cache = defaultCaches.get(homeDir);
  }
  if (!force && cache.value && Date.now() - cache.at < ttlMs) return cache.value;
  if (cache.pending) return cache.pending;
  cache.pending = (async () => {
    const ids = ['default'];
    let discoveryError = false;
    try {
      const base = path.dirname(resolveAzureProfile('discovery-probe', { homeDir, fsImpl }).configDir);
      for (const entry of fsImpl.readdirSync(base, { withFileTypes: true })) {
        if (ids.length >= 16) break;
        if (entry.isDirectory() && entry.name !== 'default' && validateAzureProfileId(entry.name)) ids.push(entry.name);
      }
    } catch (error) {
      discoveryError = error.code !== 'ENOENT';
    }
    let cliAvailable = true;
    let terminationUnconfirmed = false;
    const execute = options.execute || (async (args, configDir) => {
      const proc = (options.launch || launchAzureProcess)(args, {
        executable: options.executable || resolveAzExecutable(options),
        env: azureChildEnvironment(configDir, options.env), timeoutMs: 8000,
        ...(options.spawnImpl ? { spawnImpl: options.spawnImpl } : {}),
        ...(options.platform ? { platform: options.platform } : {}),
      });
      options.onProcess?.(proc);
      const result = await proc.completion;
      if (result.code !== 0) throw Object.assign(new Error('Azure CLI probe failed.'), {
        code: result.error || (result.timedOut ? 'AZURE_TIMEOUT' : 'AZURE_OPERATION_FAILED'),
        terminationUnconfirmed: result.terminationUnconfirmed,
      });
      return result.stdout;
    });
    const profiles = await Promise.all(ids.map(async (profileId) => {
      try {
        const { configDir } = resolveAzureProfile(profileId, { homeDir, fsImpl });
        const { subscriptions, user, subscriptionCount } = accountSummaryFrom(await execute(['account', 'list', '--output', 'json'], configDir));
        const active = subscriptions.find((item) => item.isDefault) || subscriptions[0];
        return {
          profileId, status: subscriptions.length ? 'authenticated' : 'auth_required',
          subscriptions, subscriptionCount, ...(user ? { user } : {}),
          ...(active ? { tenantId: active.tenantId, subscriptionId: active.id, subscriptionName: active.name } : {}),
        };
      } catch (error) {
        terminationUnconfirmed ||= error.terminationUnconfirmed === true;
        if (error.code === 'AZURE_CLI_UNAVAILABLE') cliAvailable = false;
        return { profileId, status: 'error', subscriptions: [], subscriptionCount: 0,
          error: error.code === 'AZURE_CLI_UNAVAILABLE' ? 'cli_unavailable' : error.code === 'AZURE_TIMEOUT' ? 'timeout' : 'operation_failed' };
      }
    }));
    if (terminationUnconfirmed && options.failOnUnconfirmedTermination) {
      throw Object.assign(new Error('Azure process termination unconfirmed.'), { terminationUnconfirmed: true });
    }
    cache.value = { cliAvailable, checkedAt: new Date().toISOString(), profiles,
      ...(discoveryError ? { error: 'invalid_profile' } : {}) };
    cache.at = Date.now();
    return cache.value;
  })();
  try { return await cache.pending; } finally { cache.pending = null; }
}

export function annotateAzurePrompt(prompt, context, options = {}) {
  if (context == null) return prompt;
  if (!context || typeof context !== 'object') throw new Error('Invalid Azure task context.');
  const { configDir } = resolveAzureProfile(context.profileId, options);
  if (context.subscriptionId !== undefined && !validUuid(context.subscriptionId)) throw new Error('Invalid Azure subscription ID.');
  if (context.tenantId !== undefined && !validUuid(context.tenantId)) throw new Error('Invalid Azure tenant ID.');
  return `${prompt}\n\n[Host Azure task context - explicit command scoping required; not a security sandbox]
Profile: ${context.profileId}
Set AZURE_CONFIG_DIR=${JSON.stringify(configDir)} on EACH Azure CLI child command; never change the parent process environment.
${context.subscriptionId ? `Target subscription: ${context.subscriptionId}. Pass --subscription ${context.subscriptionId} on every supported command.` : 'No target subscription supplied; do not assume or change the global default.'}
${context.tenantId ? `Target tenant: ${context.tenantId}.` : ''}
NEVER run az account set or change global/default Azure credentials. Do not print or transmit tokens, CLI credential files, raw authentication output, or AZURE_CONFIG_DIR contents.
[/Host Azure task context]`;
}

const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504]);
const RETRYABLE_NETWORK = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH',
  'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT',
]);

function retryAfterMs(res) {
  const value = res?.headers?.get('Retry-After')?.trim() || '';
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const date = /^[a-z]{3}/i.test(value) ? Date.parse(value) : NaN;
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : 0;
}

export async function postAzureStatus(fetchImpl, url, headers, body, { deadline, signal }) {
  const end = Math.min(deadline, Date.now() + 12_000);
  for (let attempt = 0; attempt < 3; attempt++) {
    signal?.throwIfAborted();
    const remaining = end - Date.now();
    if (remaining <= 0) break;
    const timeout = new AbortController();
    const attemptSignal = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;
    const timer = setTimeout(() => timeout.abort(new DOMException('Azure status request timed out.', 'TimeoutError')),
      Math.min(8000, remaining));
    let res;
    try {
      res = await fetchImpl(url, { method: 'POST', redirect: 'manual', headers, body, signal: attemptSignal });
      attemptSignal.throwIfAborted();
      if (res?.ok) return;
      if (!RETRYABLE_STATUS.has(res?.status)) break;
    } catch (error) {
      signal?.throwIfAborted();
      if (error?.name !== 'TimeoutError' && !RETRYABLE_NETWORK.has(error?.cause?.code ?? error?.code)) break;
    } finally {
      clearTimeout(timer);
    }
    if (attempt === 2) break;
    const delay = Math.max(250 * 2 ** attempt, retryAfterMs(res));
    if (delay >= end - Date.now()) break;
    await timers.setTimeout(delay, undefined, { signal });
  }
  throw new Error('Azure status delivery failed.');
}

export function createAzureAuthController(options = {}) {
  const terminalDeliveryReserveMs = 15_000;
  const cache = {};
  const processes = new Set();
  const unsafeDirs = new Set();
  const active = new Map();
  const seen = new Set();
  const cancellations = new Map();
  const pruneCancellations = () => {
    for (const [id, value] of cancellations) if (value.expiresAt <= Date.now()) cancellations.delete(id);
  };
  let disposed = false;
  let scheduled = false;
  const launch = (args, settings) => {
    const proc = (options.launch || launchAzureProcess)(args, settings);
    processes.add(proc);
    proc.completion.finally(() => processes.delete(proc));
    return proc;
  };
  const executeImpl = options.execute || (async (args, configDir, operation) => {
    const proc = launch(args, {
      executable: options.executable || resolveAzExecutable(options),
      env: azureChildEnvironment(configDir, options.env), timeoutMs: 8000,
      ...(options.spawnImpl ? { spawnImpl: options.spawnImpl } : {}),
      ...(options.platform ? { platform: options.platform } : {}),
    });
    operation?.processes.add(proc);
    const result = await proc.completion;
    operation?.processes.delete(proc);
    if (result.code !== 0 || result.cancelled || result.timedOut) {
      throw Object.assign(new Error('Azure operation failed.'), {
        terminationUnconfirmed: result.terminationUnconfirmed,
        code: result.error || (result.timedOut ? 'AZURE_TIMEOUT' : 'AZURE_OPERATION_FAILED'),
      });
    }
    return result.stdout;
  });
  const execute = async (args, configDir, operation) => {
    if (operation?.cancelled || disposed) throw new Error('Azure operation cancelled.');
    if (unsafeDirs.has(configDir)) throw Object.assign(new Error('Azure process termination unconfirmed.'), { terminationUnconfirmed: true });
    try { return await executeImpl(args, configDir, operation); }
    catch (error) {
      if (error.terminationUnconfirmed) unsafeDirs.add(configDir);
      throw error;
    }
  };
  const refresh = async (operation) => {
    while (cache.pending) await cache.pending;
    if (operation.cancelled || disposed) return null;
    return probeAzureAuth({ ...options, execute: (args, dir) => execute(args, dir, operation),
      cache, force: true, failOnUnconfirmedTermination: true });
  };
  const report = async (operation, status, extra = {}) => {
    const progress = status === 'pending' || status === 'code_ready';
    const signal = progress ? operation.progressDelivery.signal : undefined;
    if (signal?.aborted) return;
    try {
      await options.emit?.({ operationId: operation.operationId, profileId: operation.profileId, status, ...extra },
        { signal, deadline: operation.expiresAt - (progress ? terminalDeliveryReserveMs : 0) });
    } catch {
      if (signal?.aborted) return;
      for (const proc of operation.processes) proc.cancel();
      throw Object.assign(new Error('Azure status delivery failed.'), { code: 'AZURE_STATUS_DELIVERY_FAILED' });
    }
  };
  const begin = (request, action) => {
    if (disposed || !validUuid(request?.operationId)) throw new Error('Invalid Azure operation.');
    const expiresAt = request.expiresAt === undefined ? Infinity : Date.parse(request.expiresAt);
    if (!(expiresAt > Date.now() + terminalDeliveryReserveMs)) throw new Error('Azure operation expired.');
    if (!validateAzureProfileId(request.profileId)) throw new Error('Invalid Azure profile.');
    if (request.profileId === 'default' && action !== 'refresh') throw new Error('Default Azure profile is read-only.');
    if (request.tenantId !== undefined && !validUuid(request.tenantId)) throw new Error('Invalid Azure tenant.');
    if (action === 'set-subscription' && !validUuid(request.subscriptionId)) throw new Error('Invalid Azure subscription.');
    if (active.has(request.profileId) || seen.has(request.operationId)) throw new Error('Azure profile busy or operation replayed.');
    const profile = resolveAzureProfile(request.profileId, { ...options, create: action === 'login' });
    if (unsafeDirs.has(profile.configDir)) throw new Error('Azure process termination unconfirmed.');
    pruneCancellations();
    const cancelled = cancellations.get(request.operationId)?.profileId === request.profileId;
    cancellations.delete(request.operationId);
    const progressDelivery = new AbortController();
    if (cancelled) progressDelivery.abort();
    const operation = { ...profile, operationId: request.operationId, expiresAt, cancelled, progressDelivery,
      processes: new Set(), gate: cache.pending };
    active.set(request.profileId, operation);
    seen.add(request.operationId);
    if (seen.size > 256) seen.delete(seen.values().next().value);
    return operation;
  };
  const run = async (request, action) => {
    const operation = begin(request, action);
    let delivery = Promise.resolve();
    try {
      await report(operation, 'pending');
      await operation.gate;
      if (operation.cancelled || disposed) { await report(operation, 'cancelled'); return; }
      const progressDeadline = operation.expiresAt - terminalDeliveryReserveMs;
      if (Date.now() >= progressDeadline) { await report(operation, 'timed_out', { error: 'timeout' }); return; }
      if (action === 'login') {
        let buffered = '', codeSent = false;
        const args = ['login', '--use-device-code', '--allow-no-subscriptions', '--output', 'none'];
        if (request.tenantId) args.push('--tenant', request.tenantId);
        const proc = launch(args, {
          executable: options.executable || (options.launch ? undefined : resolveAzExecutable(options)),
          env: azureChildEnvironment(operation.configDir, options.env),
          deadline: Math.min(progressDeadline, Date.now() + (options.loginTimeoutMs ?? 8 * 60 * 1000)),
          captureStdout: false,
          ...(options.spawnImpl ? { spawnImpl: options.spawnImpl } : {}),
          ...(options.platform ? { platform: options.platform } : {}),
          onEnding: () => operation.progressDelivery.abort(),
          onData(chunk) {
            buffered = (buffered + stripVTControlCharacters(String(chunk))).slice(-8192);
            const code = !codeSent && parseAzureDeviceCode(buffered);
            if (code && !operation.progressDelivery.signal.aborted
              && Date.now() < operation.expiresAt - terminalDeliveryReserveMs) {
              codeSent = true;
              buffered = '';
              delivery = report(operation, 'code_ready', code);
              // Observe early rejection while the process exits; the original promise is awaited below.
              delivery.catch(() => {});
            }
          },
        });
        operation.processes.add(proc);
        const result = await proc.completion;
        operation.progressDelivery.abort();
        operation.processes.delete(proc);
        operation.terminationUnconfirmed = result.terminationUnconfirmed;
        if (result.terminationUnconfirmed) unsafeDirs.add(operation.configDir);
        await delivery;
        if (result.terminationUnconfirmed) throw new Error('Azure process termination unconfirmed.');
        if (operation.cancelled || disposed) { await report(operation, 'cancelled'); return; }
        if (result.timedOut) { await report(operation, 'timed_out', { error: 'timeout' }); return; }
        if (result.code !== 0) throw new Error('Azure login failed.');
      } else if (action !== 'refresh') {
        await execute(action === 'logout' ? ['logout'] : ['account', 'set', '--subscription', request.subscriptionId],
          operation.configDir, operation);
      }
      if (operation.cancelled || disposed) { await report(operation, 'cancelled'); return; }
      cache.at = 0;
      const snapshot = await refresh(operation);
      if (operation.cancelled || disposed) { await report(operation, 'cancelled'); return; }
      const profile = snapshot.profiles.find((item) => item.profileId === operation.profileId);
      if (!profile || profile.status === 'error') throw new Error('Azure profile refresh failed.');
      await report(operation, 'succeeded', { profile });
    } catch (error) {
      operation.terminationUnconfirmed ||= error.terminationUnconfirmed;
      if (error.code === 'AZURE_STATUS_DELIVERY_FAILED') throw error;
      await delivery;
      await report(operation, operation.terminationUnconfirmed ? 'failed' : operation.cancelled || disposed ? 'cancelled'
        : error.code === 'AZURE_TIMEOUT' ? 'timed_out' : 'failed', { error: 'operation_failed' });
    } finally {
      if (!operation.terminationUnconfirmed) active.delete(operation.profileId);
    }
  };
  return {
    startDeviceCodeLogin(request) { return run(request, 'login'); },
    action(request) {
      if (!['refresh', 'set-subscription', 'logout'].includes(request?.action)) return Promise.reject(new Error('Invalid Azure action.'));
      return run(request, request.action);
    },
    cancel({ operationId, profileId, expiresAt } = {}) {
      const operation = active.get(profileId);
      if (!validUuid(operationId) || !validateAzureProfileId(profileId)) return false;
      if (!operation || operation.operationId !== operationId) {
        if (seen.has(operationId)) return false;
        pruneCancellations();
        if (cancellations.size >= 256 && !cancellations.has(operationId)) throw new Error('Azure cancellation capacity exceeded.');
        cancellations.set(operationId, { profileId,
          expiresAt: Math.min(Date.parse(expiresAt) || Infinity, Date.now() + 10 * 60000) });
        return true;
      }
      if (operation.cancelled) return true;
      operation.cancelled = true;
      operation.progressDelivery.abort();
      for (const proc of operation.processes) proc.cancel();
      return true;
    },
    getCached() {
      if (!disposed && !active.size && !scheduled && !cache.pending) {
        scheduled = true;
        setImmediate(() => {
          scheduled = false;
          if (disposed || active.size) return;
          probeAzureAuth({ ...options, execute, cache, failOnUnconfirmedTermination: true }).catch(() => {
            cache.value = { cliAvailable: false, checkedAt: new Date().toISOString(), profiles: [], error: 'operation_failed' };
            cache.at = Date.now();
          });
        }).unref?.();
      }
      return cache.value || { cliAvailable: false, checkedAt: '', profiles: [] };
    },
    dispose() {
      disposed = true;
      for (const operation of active.values()) {
        operation.cancelled = true;
        operation.progressDelivery.abort();
      }
      for (const proc of processes) proc.cancel();
    },
  };
}

export function parseAzureDeviceCode(text) {
  const clean = stripVTControlCharacters(String(text)).slice(-8192);
  const links = clean.match(/https:\/\/[^\s"'<>]+/g) || [];
  const verificationUri = links.map((raw) => {
    try {
      const url = new URL(raw.replace(/[.,;)]+$/, ''));
      return !url.username && !url.password && !url.port && !url.search && !url.hash
        && ((['microsoft.com', 'www.microsoft.com', 'aka.ms'].includes(url.hostname) && url.pathname === '/devicelogin')
          || (url.hostname === 'login.microsoftonline.com' && url.pathname === '/common/oauth2/deviceauth')) ? url.href : '';
    } catch { return ''; }
  }).find(Boolean);
  const code = /\b(?:enter\s+(?:the\s+)?code|code)\s*[:=]?\s+([A-Z0-9][A-Z0-9-]{5,19})(?=[\s.,;:!?'"()<>\[\]])/i.exec(clean);
  return verificationUri && code ? { verificationUri, userCode: code[1].toUpperCase() } : null;
}

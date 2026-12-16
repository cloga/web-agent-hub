import { stripVTControlCharacters } from 'node:util';
import { launchAzureProcess } from '../../shared/azureProcess.mjs';
import { resolveCopilotLoginBin } from './runner.mjs';

const OPERATION_ID = /^[a-zA-Z0-9_-]{1,128}$/;
const ALLOWED_GHE_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.ghe\.com$/i;
const DEVICE_URI_RE = /\b(https:\/\/(?:github\.com|[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.ghe\.com)\/login\/device)\b/i;
const CONTEXTUAL_DEVICE_CODE_RE = /(?:one-time\s+code|device\s+code|user\s+code|enter\s+(?:the\s+)?code|copy\s+your\s+one-time\s+code|\bcode\s*[:：])[\s:：]{1,12}([A-Z0-9]{4}-[A-Z0-9]{4})\b/i;
const MAX_TTL_MS = 10 * 60 * 1000;
const CODE_READY_TIMEOUT_MS = 30_000;
const CANCEL_SETTLE_WAIT_MS = 3_000;

const EXCLUDED_LOGIN_ENV = new Set([
  'GH_CONFIG_DIR',
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'GH_ENTERPRISE_TOKEN',
  'GITHUB_ENTERPRISE_TOKEN',
  'COPILOT_GITHUB_TOKEN',
  'COPILOT_HUB_HOST_TOKEN',
  'DSH_HUB_HOST_TOKEN',
  'WEB_AGENT_HUB_HOST_TOKEN',
  'HUB_SESSION_SECRET',
  'HUB_STORAGE_CONNECTION_STRING',
  'WEB_PUBSUB_CONNECTION_STRING',
]);

export function copilotLoginChildEnvironment(env = process.env, configDir = '') {
  const safeConfigDir = String(configDir || '').trim();
  const base = Object.fromEntries(
    Object.entries(env || {}).filter(([key]) => !EXCLUDED_LOGIN_ENV.has(key.toUpperCase())
      && (!safeConfigDir || key.toUpperCase() !== 'COPILOT_HOME')),
  );
  return {
    ...base,
    ...(safeConfigDir ? { COPILOT_HOME: safeConfigDir } : {}),
    GH_PROMPT_DISABLED: '1',
    NO_COLOR: '1',
  };
}

export function canonicalizeCopilotVerificationUri(uri) {
  if (typeof uri !== 'string') return '';
  const trimmed = uri.trim();
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return '';
    if (parsed.username || parsed.password || parsed.port || parsed.search || parsed.hash) return '';
    if (parsed.pathname !== '/login/device') return '';
    const hostname = parsed.hostname.toLowerCase();
    if (hostname !== 'github.com' && !ALLOWED_GHE_HOST_RE.test(hostname)) return '';
    const canonical = `https://${hostname}/login/device`;
    return trimmed.toLowerCase() === canonical ? canonical : '';
  } catch {
    return '';
  }
}

export function isValidCopilotVerificationUri(uri) {
  return Boolean(canonicalizeCopilotVerificationUri(uri));
}

export function parseCopilotDeviceCode(raw) {
  const cleaned = stripVTControlCharacters(String(raw || ''));
  const uriMatch = DEVICE_URI_RE.exec(cleaned);
  const verificationUri = uriMatch ? canonicalizeCopilotVerificationUri(uriMatch[1]) : '';
  if (!verificationUri) return null;
  const codeMatch = CONTEXTUAL_DEVICE_CODE_RE.exec(cleaned);
  if (!codeMatch) return null;
  return {
    verificationUri,
    userCode: codeMatch[1].toUpperCase(),
  };
}

export function createCopilotDeviceAuthController({
  copilotBin = '',
  configDir = '',
  env = process.env,
  platform = process.platform,
  resolveLoginBin = resolveCopilotLoginBin,
  launch = launchAzureProcess,
  emit = async () => {},
  onSucceeded = null,
  codeReadyTimeoutMs = CODE_READY_TIMEOUT_MS,
  cancelSettleWaitMs = CANCEL_SETTLE_WAIT_MS,
  logger = console,
} = {}) {
  const active = new Map();
  const seen = new Set();
  const cancellations = new Map();
  let disposed = false;
  let terminationUnconfirmed = false;

  const pruneCancellations = () => {
    const now = Date.now();
    for (const [id, entry] of cancellations) {
      if (entry.expiresAt <= now) cancellations.delete(id);
    }
  };
  const rememberSeen = (operationId) => {
    seen.add(operationId);
    if (seen.size > 256) seen.delete(seen.values().next().value);
  };
  const report = async (operationId, state) => {
    try {
      await emit({ operationId, ...state });
    } catch (err) {
      logger.warn('[copilot-worker] Copilot device-code auth status delivery failed:', err?.message || err);
    }
  };

  return {
    isSupported() {
      try {
        return Boolean(resolveLoginBin({ explicitBin: copilotBin, env, platform }));
      } catch {
        return false;
      }
    },

    async startDeviceCodeLogin(request) {
      const operationId = typeof request?.operationId === 'string' ? request.operationId.trim() : '';
      const rawExpiry = Date.parse(request?.expiresAt);
      if (!OPERATION_ID.test(operationId) || !Number.isFinite(rawExpiry)) {
        throw new Error('Invalid Copilot auth request.');
      }
      if (disposed || seen.has(operationId)) return;
      rememberSeen(operationId);
      pruneCancellations();
      if (cancellations.delete(operationId)) {
        await report(operationId, { status: 'cancelled' });
        return;
      }
      const expiresAt = Math.min(rawExpiry, Date.now() + MAX_TTL_MS);
      let remainingMs = expiresAt - Date.now();
      if (remainingMs <= 1000) {
        await report(operationId, { status: 'timed_out', error: 'timeout' });
        return;
      }
      if (terminationUnconfirmed) {
        await report(operationId, { status: 'failed', error: 'host_busy' });
        return;
      }
      if (active.size > 0) {
        const cancelling = [...active.values()].filter((item) => item.cancelling && item.done);
        if (cancelling.length === active.size) {
          let waitTimer;
          await Promise.race([
            Promise.allSettled(cancelling.map((item) => item.done)),
            new Promise((resolve) => {
              waitTimer = setTimeout(resolve, Math.max(50, Number(cancelSettleWaitMs) || CANCEL_SETTLE_WAIT_MS));
              waitTimer.unref?.();
            }),
          ]);
          clearTimeout(waitTimer);
          if (disposed) return;
          pruneCancellations();
          if (cancellations.delete(operationId)) {
            await report(operationId, { status: 'cancelled' });
            return;
          }
          remainingMs = expiresAt - Date.now();
          if (remainingMs <= 1000) {
            await report(operationId, { status: 'timed_out', error: 'timeout' });
            return;
          }
        }
        if (terminationUnconfirmed || active.size > 0) {
          await report(operationId, { status: 'failed', error: 'host_busy' });
          return;
        }
      }
      const loginBin = resolveLoginBin({ explicitBin: copilotBin, env, platform });
      if (!loginBin) {
        await report(operationId, { status: 'failed', error: 'cli_unavailable' });
        return;
      }

      let executable = { command: loginBin, prefix: [] };
      if (platform === 'win32' && /\.cmd$/i.test(loginBin)) {
        const systemRoot = String(env.SystemRoot || env.SYSTEMROOT || 'C:\\Windows');
        if (/[%!^&|<>"\r\n()]/.test(loginBin) || /[%!^&|<>"\r\n()]/.test(systemRoot)) {
          await report(operationId, { status: 'failed', error: 'cli_unavailable' });
          return;
        }
        executable = {
          command: `${systemRoot}\\System32\\cmd.exe`,
          prefix: [],
          wrapper: loginBin,
        };
      }

      let buffer = '';
      let codeEmitted = false;
      let codeTimedOut = false;
      let cancelled = false;
      let proc = null;
      let resolveDone;
      const done = new Promise((resolve) => { resolveDone = resolve; });

      const entry = {
        operationId,
        cancelling: false,
        done,
        cancel() {
          cancelled = true;
          entry.cancelling = true;
          proc?.cancel();
        },
      };
      active.set(operationId, entry);

      const codeTimer = setTimeout(() => {
        if (!codeEmitted && !cancelled) {
          codeTimedOut = true;
          proc?.cancel();
        }
      }, Math.min(Math.max(1000, Number(codeReadyTimeoutMs) || CODE_READY_TIMEOUT_MS), remainingMs));
      codeTimer.unref?.();

      try {
        proc = launch(['login', '--device-code'], {
          executable,
          env: copilotLoginChildEnvironment(env, configDir),
          platform,
          timeoutMs: remainingMs,
          captureStdout: false,
          onData(chunk) {
            if (codeEmitted || cancelled) return;
            buffer = (buffer + String(chunk || '')).slice(-4096);
            const parsed = parseCopilotDeviceCode(buffer);
            if (!parsed) return;
            codeEmitted = true;
            clearTimeout(codeTimer);
            void report(operationId, {
              status: 'code_ready',
              verificationUri: parsed.verificationUri,
              userCode: parsed.userCode,
              expiresAt: new Date(expiresAt).toISOString(),
            });
          },
        });
        const result = await proc.completion;
        clearTimeout(codeTimer);
        if (result.terminationUnconfirmed === true) {
          terminationUnconfirmed = true;
        }
        if (cancelled) {
          await report(operationId, { status: 'cancelled' });
          return;
        }
        if (codeTimedOut || result.timedOut) {
          await report(operationId, { status: 'timed_out', error: codeTimedOut ? 'code_timeout' : 'timeout' });
          return;
        }
        if (result.code === 0) {
          if (typeof onSucceeded === 'function') {
            await Promise.resolve(onSucceeded()).catch(() => {});
          }
          await report(operationId, { status: 'succeeded' });
          return;
        }
        await report(operationId, { status: 'failed', error: 'login_failed' });
      } catch (err) {
        clearTimeout(codeTimer);
        if (cancelled) {
          await report(operationId, { status: 'cancelled' });
        } else {
          logger.warn('[copilot-worker] Copilot device-code login failed:', err?.message || err);
          await report(operationId, { status: 'failed', error: 'login_failed' });
        }
      } finally {
        clearTimeout(codeTimer);
        active.delete(operationId);
        resolveDone();
      }
    },

    async cancel(request) {
      const operationId = typeof request?.operationId === 'string' ? request.operationId.trim() : '';
      if (!OPERATION_ID.test(operationId)) return;
      const entry = active.get(operationId);
      if (entry) {
        entry.cancel();
        return;
      }
      pruneCancellations();
      const rawExpiry = Date.parse(request?.expiresAt);
      const expiresAt = Number.isFinite(rawExpiry) ? Math.min(rawExpiry, Date.now() + MAX_TTL_MS) : Date.now() + MAX_TTL_MS;
      cancellations.set(operationId, { expiresAt });
      if (cancellations.size > 256) cancellations.delete(cancellations.keys().next().value);
    },

    dispose() {
      disposed = true;
      for (const entry of active.values()) entry.cancel();
      active.clear();
      cancellations.clear();
    },
  };
}

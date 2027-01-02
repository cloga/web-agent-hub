import { execFile as nodeExecFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runJsonlQueryDiagnostic, runFileTailDiagnostic } from './readonlyFileDiagnostics.mjs';

export const READONLY_DIAGNOSTIC_TOOL_NAME = 'inspect_host_readonly';

export const READONLY_DIAGNOSTIC_ACTIONS = Object.freeze([
  'binary_version',
  'service_status',
  'service_logs',
  'env_keys',
  'list_path',
  'listening_ports',
  'process_list',
  'host_resources',
  'jsonl_query',
  'file_tail',
]);

const DEFAULT_CMD_TIMEOUT_MS = 5000;
const MAX_CMD_BUFFER_BYTES = 256 * 1024;
const MAX_OUTPUT_CHARS = 6000;
const MAX_ENV_FILE_BYTES = 256 * 1024;
const SERVICE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.@-]{0,79}$/;
const FILTER_RE = /^[a-zA-Z0-9_.@|-]{1,64}$/;
const ENV_LINE_RE = /^\s*(?:export\s+)?([A-Z][A-Z0-9_]{0,120})\s*=(.*)$/;
const ENV_BASENAME_RE = /^(?:\.env(?:\.[a-zA-Z0-9_.-]+)?|[a-zA-Z0-9_.-]+\.env)$/;

const SAFE_CHILD_ENV_KEYS = Object.freeze([
  'PATH', 'HOME', 'USER', 'USERNAME', 'LOGNAME',
  'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS',
  'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT',
  'LOCALAPPDATA', 'APPDATA', 'USERPROFILE',
  'LANG', 'LC_ALL', 'TZ', 'TERM', 'NO_COLOR',
]);

const SYSTEMD_SAFE_PROPERTIES = [
  'Id', 'LoadState', 'ActiveState', 'SubState', 'UnitFileState',
  'MainPID', 'User', 'Group', 'ExecMainStartTimestamp', 'NRestarts', 'Result',
].join(',');

export const ALLOWED_DIAGNOSTIC_BINARIES = Object.freeze({
  cloudflared: Object.freeze({ args: Object.freeze(['--version']), maxLines: 3 }),
  node: Object.freeze({ args: Object.freeze(['--version']), maxLines: 2 }),
  npm: Object.freeze({ args: Object.freeze(['--version']), maxLines: 2 }),
  git: Object.freeze({ args: Object.freeze(['--version']), maxLines: 2 }),
  python3: Object.freeze({ args: Object.freeze(['--version']), maxLines: 2 }),
  python: Object.freeze({ args: Object.freeze(['--version']), maxLines: 2 }),
  ffmpeg: Object.freeze({ args: Object.freeze(['-version']), maxLines: 2 }),
  docker: Object.freeze({ args: Object.freeze(['--version']), maxLines: 2 }),
  gh: Object.freeze({ args: Object.freeze(['--version']), maxLines: 3 }),
  az: Object.freeze({ args: Object.freeze(['--version']), maxLines: 5, timeoutMs: 8000 }),
  ssh: Object.freeze({ args: Object.freeze(['-V']), maxLines: 2 }),
  tailscale: Object.freeze({ args: Object.freeze(['version']), maxLines: 4 }),
  frpc: Object.freeze({ args: Object.freeze(['--version']), maxLines: 2 }),
  caddy: Object.freeze({ args: Object.freeze(['version']), maxLines: 2 }),
  nginx: Object.freeze({ args: Object.freeze(['-v']), maxLines: 2 }),
  systemctl: Object.freeze({ args: Object.freeze(['--version']), maxLines: 2 }),
  copilot: Object.freeze({ args: Object.freeze(['--version']), maxLines: 3 }),
  dsh: Object.freeze({ args: Object.freeze(['--version']), maxLines: 3 }),
});

const ALLOWED_ETC_ENV_BASENAMES = new Set(['stackchan-gateway.env', 'cloudflared.env']);

export function redactDiagnosticText(raw, maxLen = MAX_OUTPUT_CHARS) {
  let text = String(raw || '');
  text = text.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]');
  text = text.replace(/(\b[a-z][a-z0-9+.-]*:\/\/[^:\s/@]+:)([^@\s/]+)(@)/gi, '$1[REDACTED]$3');
  text = text.replace(/([?&](?:token|api[_-]?key|key|secret|sig|signature|access_token|password)=)[^&\s"'`]+/gi, '$1[REDACTED]');
  text = text.replace(/(\bBearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]');
  text = text.replace(
    /(--(?:token|api[-_]?key|secret|password|auth[-_]?token|host[-_]?token|ota[-_]?token|control[-_]?token|device[-_]?token)(?:\s*=\s*|\s+))(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s"'`]+)/gi,
    '$1[REDACTED]',
  );
  text = text.replace(/(\b(?:X-Hub-Host-Token|X-Api-Key|Authorization)\s*:\s*)([^\r\n]+)/gi, '$1[REDACTED]');
  text = text.replace(
    /("[^"\r\n]*(?:token|secret|key|pass(?:word)?|credential|auth(?:orization)?|cookie|signature|conn(?:ection)?_?str(?:ing)?)"\s*:\s*)"(?:\\.|[^"\\\r\n])*"/gi,
    '$1"[REDACTED]"',
  );
  text = text.replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{16,}\b/g, '[REDACTED]');
  text = text.replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '[REDACTED]');
  text = text.replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, '[REDACTED]');
  text = text.replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[REDACTED_JWT]');
  text = text.replace(
    /(\b[A-Z0-9_]*(?:TOKEN|SECRET|KEY|PASS(?:WORD)?|CREDENTIAL|AUTH|COOKIE|SIGNATURE|CONN(?:ECTION)?_?STR(?:ING)?)[A-Z0-9_]*\s*=\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s"'`,;]+)/gi,
    '$1[REDACTED]',
  );
  if (maxLen > 0 && text.length > maxLen) {
    return `${text.slice(0, maxLen)}\n…[truncated]`;
  }
  return text;
}

export function buildSanitizedChildEnv(sourceEnv = process.env, { platform = process.platform, getuid = process.getuid } = {}) {
  const out = {};
  const src = sourceEnv && typeof sourceEnv === 'object' ? sourceEnv : {};
  const allowedUpper = new Set(SAFE_CHILD_ENV_KEYS);
  for (const [k, v] of Object.entries(src)) {
    if (typeof v !== 'string') continue;
    if (allowedUpper.has(k.toUpperCase())) out[k] = v;
  }
  if (platform === 'linux' && !out.XDG_RUNTIME_DIR && typeof getuid === 'function') {
    try {
      const uid = getuid();
      if (Number.isInteger(uid) && uid >= 0) {
        const candidate = `/run/user/${uid}`;
        out.XDG_RUNTIME_DIR = candidate;
        if (!out.DBUS_SESSION_BUS_ADDRESS) out.DBUS_SESSION_BUS_ADDRESS = `unix:path=${candidate}/bus`;
      }
    } catch { /* ignore */ }
  }
  return out;
}

export function execDiagnosticFile(file, args, opts) {
  return new Promise((resolve) => {
    try {
      nodeExecFile(file, args, { ...opts, shell: false, windowsHide: true }, (err, stdout, stderr) => {
        resolve({
          ok: !err,
          code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
          errorCode: err && typeof err.code === 'string' ? err.code : '',
          timedOut: Boolean(err && err.killed),
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
          errorMessage: err ? String(err.message || err) : '',
        });
      });
    } catch (err) {
      resolve({
        ok: false,
        code: 1,
        errorCode: err && typeof err.code === 'string' ? err.code : '',
        timedOut: false,
        stdout: '',
        stderr: '',
        errorMessage: err ? String(err.message || err) : 'execFile threw synchronously',
      });
    }
  });
}

function normalizeForCompare(p, platform) {
  const resolved = path.resolve(p);
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function safeRealpath(targetPath, fsImpl) {
  try {
    return fsImpl.realpathSync(targetPath);
  } catch {
    return '';
  }
}

function resolveContainmentPath(resolved, fsImpl) {
  const real = safeRealpath(resolved, fsImpl);
  if (real) return { exists: true, realPath: real, checkPath: real };
  let cur = path.dirname(resolved);
  let ancestorReal = '';
  while (cur && cur !== path.dirname(cur)) {
    ancestorReal = safeRealpath(cur, fsImpl);
    if (ancestorReal) break;
    cur = path.dirname(cur);
  }
  return {
    exists: false,
    realPath: '',
    checkPath: ancestorReal ? path.join(ancestorReal, path.relative(cur, resolved)) : resolved,
  };
}

function isInsideRoot(targetReal, rootReal, platform) {
  if (!targetReal || !rootReal) return false;
  const rel = path.relative(normalizeForCompare(rootReal, platform), normalizeForCompare(targetReal, platform));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function expandHome(rawPath, homeDir) {
  const clean = String(rawPath || '').trim();
  if (!clean) return '';
  if (clean === '~') return homeDir;
  if (clean.startsWith('~/') || clean.startsWith('~\\')) {
    return path.join(homeDir, clean.slice(2));
  }
  return clean;
}

function parseFilterTerms(rawFilter) {
  const clean = String(rawFilter || '').trim();
  if (!clean) return { ok: true, terms: [] };
  if (!FILTER_RE.test(clean)) {
    return { ok: false, error: 'filter must match /^[a-zA-Z0-9_.@|-]{1,64}$/.' };
  }
  const terms = clean.split('|').map((t) => t.trim().toLowerCase()).filter(Boolean);
  return { ok: true, terms };
}

function matchesAnyTerm(text, terms) {
  if (!terms || terms.length === 0) return true;
  const lower = String(text || '').toLowerCase();
  return terms.some((t) => lower.includes(t));
}

function resolveBinaryPath(binaryName, { env, homeDir, platform, fsImpl }) {
  const pathEnv = String(env.PATH || env.Path || '');
  const sep = platform === 'win32' ? ';' : ':';
  const dirs = pathEnv.split(sep).map((d) => d.trim()).filter(Boolean);
  if (platform !== 'win32' && homeDir) {
    const localBin = path.join(homeDir, '.local', 'bin');
    if (!dirs.includes(localBin)) dirs.unshift(localBin);
  }
  const checkCandidate = (candidate) => {
    try {
      const st = fsImpl.statSync(candidate);
      if (!st.isFile()) return false;
      return platform === 'win32' || (st.mode & 0o111) !== 0;
    } catch { return false; }
  };
  if (platform === 'win32') {
    for (const dir of dirs) {
      if (!path.isAbsolute(dir)) continue;
      for (const ext of ['.exe', '.com']) {
        const candidate = path.join(dir, `${binaryName}${ext}`);
        if (checkCandidate(candidate)) return { path: candidate, needsShellWrapper: false };
      }
    }
    for (const dir of dirs) {
      if (!path.isAbsolute(dir)) continue;
      for (const ext of ['.cmd', '.bat']) {
        const candidate = path.join(dir, `${binaryName}${ext}`);
        if (checkCandidate(candidate)) return { path: candidate, needsShellWrapper: true };
      }
    }
    return null;
  }
  for (const dir of dirs) {
    if (!path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, binaryName);
    if (checkCandidate(candidate)) return { path: candidate, needsShellWrapper: false };
  }
  return null;
}

function parseSystemdShow(stdout) {
  const props = {};
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const idx = line.indexOf('=');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    const val = line.slice(idx + 1).trim();
    if (key) props[key] = redactDiagnosticText(val, 240);
  }
  return props;
}

function parseSystemdListUnits(stdout, terms, scope) {
  const out = [];
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 4) continue;
    const [unit, load, active, sub, ...descParts] = parts;
    const description = redactDiagnosticText(descParts.join(' '), 140);
    if (!matchesAnyTerm(`${unit} ${description}`, terms)) continue;
    out.push({ scope, unit, load, active, sub, description });
    if (out.length >= 60) break;
  }
  return out;
}

function parseListeningPortsOutput(stdout, platform, filterPort) {
  const entries = [];
  const seen = new Set();
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let localAddr = '';
    if (platform === 'linux') {
      const parts = line.split(/\s+/);
      // ss -ltnH: LISTEN 0 511 0.0.0.0:18790 0.0.0.0:*
      if (parts.length >= 4 && /^(?:LISTEN|UNCONN)/i.test(parts[0])) {
        localAddr = parts[3];
      } else if (parts.length >= 6 && /^tcp/i.test(parts[0]) && /LISTEN/i.test(parts[5])) {
        localAddr = parts[3];
      }
    } else if (platform === 'win32') {
      const parts = line.split(/\s+/);
      if (parts.length >= 4 && /^TCP$/i.test(parts[0]) && /^LISTENING$/i.test(parts[3])) {
        localAddr = parts[1];
      }
    } else {
      const m = line.match(/TCP\s+([^\s]+)\s+\(LISTEN\)/i);
      if (m) localAddr = m[1];
    }
    if (!localAddr) continue;
    const portMatch = localAddr.match(/:(\d+)$/);
    if (!portMatch) continue;
    const port = Number(portMatch[1]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
    if (filterPort !== null && port !== filterPort) continue;
    const key = `${localAddr}`;
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push({ proto: 'tcp', localAddress: localAddr, port });
    if (entries.length >= 60) break;
  }
  return entries;
}

function parseProcessListOutput(stdout, platform, terms) {
  const rows = [];
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (platform === 'win32') {
      const cols = line.split('","').map((c) => c.replace(/^"|"$/g, ''));
      if (cols.length < 2) continue;
      const [imageName, pidStr] = cols;
      if (!matchesAnyTerm(imageName, terms)) continue;
      rows.push({ pid: Number(pidStr) || 0, comm: imageName });
    } else {
      const m = line.match(/^(\d+)\s+(\S+)\s+(\S+)\s+(\S+)\s*(.*)$/);
      if (!m) continue;
      const [, pidStr, user, etime, comm, argsRaw] = m;
      const args = redactDiagnosticText(argsRaw, 240);
      if (!matchesAnyTerm(`${comm} ${args}`, terms)) continue;
      rows.push({ pid: Number(pidStr) || 0, user, etime, comm, args });
    }
    if (rows.length >= 30) break;
  }
  return rows;
}

export async function runReadonlyHostDiagnostic(input = {}, {
  workspaceDir = '',
  homeDir = os.homedir(),
  platform = process.platform,
  env = process.env,
  signal = null,
  execFileImpl = execDiagnosticFile,
  fsImpl = fs,
  osImpl = os,
} = {}) {
  const action = String(input?.action || '').trim().toLowerCase();
  if (!READONLY_DIAGNOSTIC_ACTIONS.includes(action)) {
    return {
      ok: false,
      code: 'INVALID_ACTION',
      error: `Unsupported diagnostic action "${action}". Allowed: ${READONLY_DIAGNOSTIC_ACTIONS.join(', ')}.`,
    };
  }
  const safeEnv = buildSanitizedChildEnv(env, { platform });
  const runCmd = (file, args, timeoutMs = DEFAULT_CMD_TIMEOUT_MS) => execFileImpl(file, args, {
    timeout: timeoutMs,
    maxBuffer: MAX_CMD_BUFFER_BYTES,
    env: safeEnv,
    ...(signal ? { signal } : {}),
  });

  if (action === 'binary_version') {
    const binary = String(input?.binary || '').trim().toLowerCase();
    const spec = Object.hasOwn(ALLOWED_DIAGNOSTIC_BINARIES, binary) ? ALLOWED_DIAGNOSTIC_BINARIES[binary] : null;
    if (!spec) {
      return {
        ok: false,
        code: 'BINARY_NOT_ALLOWLISTED',
        error: `Binary "${binary}" is not in the read-only allowlist. Allowed: ${Object.keys(ALLOWED_DIAGNOSTIC_BINARIES).join(', ')}.`,
      };
    }
    const resolved = resolveBinaryPath(binary, { env: safeEnv, homeDir, platform, fsImpl });
    if (!resolved) {
      return { ok: true, action, binary, found: false, path: '', version: '' };
    }
    if (resolved.needsShellWrapper) {
      return {
        ok: true,
        action,
        binary,
        found: true,
        path: resolved.path,
        version: '',
        note: 'Resolved Windows batch wrapper; skipped execution under zero-shell policy.',
      };
    }
    const res = await runCmd(resolved.path, [...spec.args], spec.timeoutMs || DEFAULT_CMD_TIMEOUT_MS);
    const combined = `${res.stdout}\n${res.stderr}`.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const version = redactDiagnosticText(combined.slice(0, spec.maxLines || 2).join('\n'), 1000);
    return {
      ok: true,
      action,
      binary,
      found: true,
      path: resolved.path,
      version,
      exitCode: res.code,
      ...(res.timedOut ? { timedOut: true } : {}),
    };
  }

  if (action === 'service_status') {
    const rawService = String(input?.service || '').trim();
    if (rawService && !SERVICE_NAME_RE.test(rawService)) {
      return { ok: false, code: 'INVALID_SERVICE_NAME', error: 'Invalid service name.' };
    }
    const filterParsed = parseFilterTerms(input?.filter);
    if (!filterParsed.ok) return { ok: false, code: 'INVALID_FILTER', error: filterParsed.error };
    const rawScope = String(input?.scope || 'auto').trim().toLowerCase();
    const scope = ['user', 'system', 'auto'].includes(rawScope) ? rawScope : 'auto';

    if (platform === 'linux') {
      if (rawService) {
        const scopes = scope === 'auto' ? ['user', 'system'] : [scope];
        let lastProps = null;
        for (const sc of scopes) {
          const args = [...(sc === 'user' ? ['--user'] : []), 'show', rawService, '--no-pager', '-p', SYSTEMD_SAFE_PROPERTIES];
          const res = await runCmd('systemctl', args);
          const props = parseSystemdShow(res.stdout);
          if (props.Id && props.LoadState && props.LoadState !== 'not-found') {
            return { ok: true, action, platform, scope: sc, service: rawService, found: true, properties: props };
          }
          lastProps = { scope: sc, props, err: redactDiagnosticText(res.stderr, 300) };
        }
        return {
          ok: true,
          action,
          platform,
          service: rawService,
          found: false,
          ...(lastProps?.props && Object.keys(lastProps.props).length > 0 ? { properties: lastProps.props } : {}),
          ...(lastProps?.err ? { note: lastProps.err } : {}),
        };
      }
      const scopes = scope === 'auto' ? ['user', 'system'] : [scope];
      const services = [];
      for (const sc of scopes) {
        const args = [...(sc === 'user' ? ['--user'] : []), 'list-units', '--type=service', '--all', '--no-pager', '--no-legend'];
        const res = await runCmd('systemctl', args);
        if (res.ok || res.stdout) {
          for (const item of parseSystemdListUnits(res.stdout, filterParsed.terms, sc)) {
            services.push(item);
            if (services.length >= 60) break;
          }
        }
        if (services.length >= 60) break;
      }
      return { ok: true, action, platform, scope, count: services.length, services };
    }

    if (platform === 'win32') {
      if (rawService) {
        const res = await runCmd('sc.exe', ['query', rawService]);
        return {
          ok: true,
          action,
          platform,
          service: rawService,
          found: res.ok,
          output: redactDiagnosticText(res.stdout || res.stderr, 2000),
        };
      }
      const res = await runCmd('sc.exe', ['query', 'type=', 'service', 'state=', 'all']);
      const blocks = String(res.stdout || '').split(/\r?\n\r?\n/).filter((b) => matchesAnyTerm(b, filterParsed.terms)).slice(0, 40);
      return { ok: true, action, platform, count: blocks.length, output: redactDiagnosticText(blocks.join('\n\n'), MAX_OUTPUT_CHARS) };
    }

    const res = await runCmd('launchctl', ['list']);
    const lines = String(res.stdout || '').split(/\r?\n/).filter((l) => matchesAnyTerm(l, filterParsed.terms)).slice(0, 60);
    return { ok: true, action, platform, count: lines.length, output: redactDiagnosticText(lines.join('\n'), MAX_OUTPUT_CHARS) };
  }

  if (action === 'service_logs') {
    const rawService = String(input?.service || '').trim();
    if (!rawService || !SERVICE_NAME_RE.test(rawService)) {
      return { ok: false, code: 'INVALID_SERVICE_NAME', error: 'A valid service name is required for service_logs.' };
    }
    if (platform !== 'linux') {
      return { ok: false, code: 'UNSUPPORTED_PLATFORM', error: 'service_logs is currently supported on Linux systemd hosts.' };
    }
    const rawLines = Number(input?.lines);
    const lines = Number.isFinite(rawLines) ? Math.max(1, Math.min(80, Math.floor(rawLines))) : 30;
    const rawScope = String(input?.scope || 'auto').trim().toLowerCase();
    const scopes = rawScope === 'user' || rawScope === 'system' ? [rawScope] : ['user', 'system'];
    for (const sc of scopes) {
      const args = [...(sc === 'user' ? ['--user'] : []), '-u', rawService, '-n', String(lines), '--no-pager', '--output=short-iso'];
      const res = await runCmd('journalctl', args);
      const out = redactDiagnosticText(res.stdout, MAX_OUTPUT_CHARS).trim();
      if (out && !/^--\s*No entries\s*--$/i.test(out)) {
        return { ok: true, action, scope: sc, service: rawService, lines, logs: out };
      }
    }
    return { ok: true, action, service: rawService, lines, logs: '' };
  }

  if (action === 'env_keys') {
    const rawTarget = String(input?.target || '').trim();
    if (!rawTarget) return { ok: false, code: 'INVALID_PATH', error: 'target .env path is required.' };
    const expanded = expandHome(rawTarget, homeDir);
    const resolved = path.isAbsolute(expanded) ? path.resolve(expanded) : (workspaceDir ? path.resolve(workspaceDir, expanded) : '');
    if (!resolved) return { ok: false, code: 'INVALID_PATH', error: 'target must be an absolute or ~/ path.' };
    const base = path.basename(resolved);
    if (!ENV_BASENAME_RE.test(base)) {
      return { ok: false, code: 'PATH_NOT_ALLOWLISTED', error: 'env_keys only inspects allowlisted *.env files.' };
    }
    const allowedRoots = [path.join(homeDir, '.web-agent-hub'), ...(workspaceDir ? [workspaceDir] : [])]
      .map((r) => safeRealpath(r, fsImpl) || path.resolve(r));
    const etcReal = safeRealpath('/etc', fsImpl) || '/etc';
    const checkEnvAllowed = (candidatePath) => {
      const candidateBase = path.basename(candidatePath);
      if (!ENV_BASENAME_RE.test(candidateBase)) return false;
      const etcAllowed = platform !== 'win32'
        && ALLOWED_ETC_ENV_BASENAMES.has(candidateBase)
        && isInsideRoot(candidatePath, etcReal, platform)
        && path.dirname(candidatePath) === etcReal;
      return etcAllowed || allowedRoots.some((root) => isInsideRoot(candidatePath, root, platform));
    };
    const contained = resolveContainmentPath(resolved, fsImpl);
    if (!checkEnvAllowed(contained.checkPath)) {
      return {
        ok: false,
        code: 'PATH_NOT_ALLOWLISTED',
        error: 'env_keys is restricted to ~/.web-agent-hub/*.env, /etc/stackchan-gateway.env, /etc/cloudflared.env, and workspace *.env files.',
      };
    }
    if (!contained.exists) return { ok: true, action, target: resolved, exists: false, keys: [] };
    const targetReal = contained.realPath;
    const st = fsImpl.statSync(targetReal);
    if (!st.isFile()) return { ok: false, code: 'NOT_A_FILE', error: 'target must be a regular file.' };
    if (st.size > MAX_ENV_FILE_BYTES) {
      return { ok: false, code: 'FILE_TOO_LARGE', error: 'env file exceeds 256 KB diagnostic limit.' };
    }
    const rawContent = fsImpl.readFileSync(targetReal, 'utf8');
    const keys = [];
    const seen = new Set();
    for (const line of rawContent.split(/\r?\n/)) {
      const m = line.match(ENV_LINE_RE);
      if (!m) continue;
      const name = m[1];
      let val = m[2].trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (seen.has(name)) continue;
      seen.add(name);
      keys.push({ name, nonEmpty: val.length > 0, length: val.length });
    }
    return {
      ok: true,
      action,
      target: targetReal,
      exists: true,
      mode: platform === 'win32' ? '' : (st.mode & 0o777).toString(8).padStart(4, '0'),
      keyCount: keys.length,
      keys,
    };
  }

  if (action === 'list_path') {
    const rawTarget = String(input?.target || '').trim();
    if (!rawTarget) return { ok: false, code: 'INVALID_PATH', error: 'target directory path is required.' };
    const expanded = expandHome(rawTarget, homeDir);
    const resolved = path.isAbsolute(expanded) ? path.resolve(expanded) : (workspaceDir ? path.resolve(workspaceDir, expanded) : '');
    if (!resolved) return { ok: false, code: 'INVALID_PATH', error: 'target must be an absolute or ~/ path.' };

    const candidateRoots = [
      path.join(homeDir, '.cloudflared'),
      path.join(homeDir, '.web-agent-hub'),
      path.join(homeDir, '.config', 'systemd', 'user'),
      path.join(homeDir, '.local', 'bin'),
      ...(platform !== 'win32' ? ['/etc/cloudflared'] : []),
      ...(workspaceDir ? [workspaceDir] : []),
    ];
    const allowedRoots = candidateRoots.map((r) => safeRealpath(r, fsImpl) || path.resolve(r));
    const contained = resolveContainmentPath(resolved, fsImpl);
    if (!allowedRoots.some((root) => isInsideRoot(contained.checkPath, root, platform))) {
      return { ok: false, code: 'PATH_NOT_ALLOWLISTED', error: 'list_path is restricted to allowlisted diagnostic directories or workspace.' };
    }
    if (!contained.exists) {
      return { ok: true, action, target: resolved, exists: false, entries: [] };
    }
    const targetReal = contained.realPath;
    const dirStat = fsImpl.lstatSync(targetReal);
    if (!dirStat.isDirectory()) {
      return {
        ok: true,
        action,
        target: targetReal,
        exists: true,
        type: dirStat.isSymbolicLink() ? 'symlink' : 'file',
        size: dirStat.size,
        mode: platform === 'win32' ? '' : (dirStat.mode & 0o777).toString(8).padStart(4, '0'),
        mtimeIso: dirStat.mtime?.toISOString?.() || '',
      };
    }
    const names = fsImpl.readdirSync(targetReal).sort().slice(0, 100);
    const entries = names.map((name) => {
      try {
        const st = fsImpl.lstatSync(path.join(targetReal, name));
        return {
          name,
          type: st.isDirectory() ? 'dir' : (st.isSymbolicLink() ? 'symlink' : 'file'),
          size: st.size,
          mode: platform === 'win32' ? '' : (st.mode & 0o777).toString(8).padStart(4, '0'),
          mtimeIso: st.mtime?.toISOString?.() || '',
        };
      } catch {
        return { name, type: 'unknown' };
      }
    });
    return { ok: true, action, target: targetReal, exists: true, count: entries.length, entries };
  }

  if (action === 'listening_ports') {
    const hasPort = input?.port !== undefined && input?.port !== null && input?.port !== '';
    const parsedPort = hasPort ? Number(input.port) : null;
    if (hasPort && (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535)) {
      return { ok: false, code: 'INVALID_PORT', error: 'port must be an integer between 1 and 65535.' };
    }
    let res;
    if (platform === 'linux') {
      res = await runCmd('ss', ['-ltnH']);
      if (!res.ok && res.errorCode === 'ENOENT') res = await runCmd('netstat', ['-ltn']);
    } else if (platform === 'win32') {
      res = await runCmd('netstat', ['-ano', '-p', 'TCP']);
    } else {
      res = await runCmd('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN']);
    }
    const listeners = parseListeningPortsOutput(res.stdout, platform, parsedPort);
    return { ok: true, action, platform, count: listeners.length, listeners };
  }

  if (action === 'process_list') {
    const filterParsed = parseFilterTerms(input?.filter);
    if (!filterParsed.ok || filterParsed.terms.length === 0) {
      return { ok: false, code: 'INVALID_FILTER', error: filterParsed.ok ? 'filter is required for process_list (e.g. "stackchan|cloudflared").' : filterParsed.error };
    }
    const res = platform === 'win32'
      ? await runCmd('tasklist', ['/FO', 'CSV', '/NH'])
      : await runCmd('ps', platform === 'linux' ? ['-eo', 'pid=,user=,etime=,comm=,args='] : ['-eo', 'pid,user,etime,comm,args']);
    const processes = parseProcessListOutput(res.stdout, platform, filterParsed.terms);
    return { ok: true, action, platform, count: processes.length, processes };
  }

  if (action === 'jsonl_query' || action === 'file_tail') {
    const fileCtx = { homeDir, workspaceDir, platform, fsImpl, expandHome, safeRealpath, resolveContainmentPath, isInsideRoot, redactDiagnosticText };
    return action === 'jsonl_query' ? runJsonlQueryDiagnostic(input, fileCtx) : runFileTailDiagnostic(input, fileCtx);
  }

  // host_resources (pure Node stdlib)
  const ipv4Interfaces = [];
  try {
    const nets = osImpl.networkInterfaces();
    for (const [iface, addrs] of Object.entries(nets || {})) {
      for (const info of addrs || []) {
        if (!info || info.internal || (info.family !== 'IPv4' && info.family !== 4)) continue;
        ipv4Interfaces.push({ iface, address: info.address });
      }
    }
  } catch { /* ignore */ }
  let disk = null;
  try {
    if (typeof fsImpl.statfsSync === 'function') {
      const target = workspaceDir || homeDir || '/';
      const sf = fsImpl.statfsSync(target);
      const totalBytes = Number(sf.blocks) * Number(sf.bsize);
      const freeBytes = Number(sf.bavail) * Number(sf.bsize);
      disk = {
        path: target,
        totalGb: Number((totalBytes / (1024 ** 3)).toFixed(2)),
        freeGb: Number((freeBytes / (1024 ** 3)).toFixed(2)),
      };
    }
  } catch { /* ignore */ }
  let user = '';
  try { user = osImpl.userInfo().username || ''; } catch { /* ignore */ }
  return {
    ok: true,
    action,
    hostname: osImpl.hostname(),
    platform,
    arch: osImpl.arch(),
    release: osImpl.release(),
    user,
    uptimeSec: Math.round(osImpl.uptime()),
    cpuCount: Array.isArray(osImpl.cpus()) ? osImpl.cpus().length : 0,
    loadavg: osImpl.loadavg().map((n) => Number(n.toFixed(2))),
    totalMemMb: Math.round(osImpl.totalmem() / (1024 * 1024)),
    freeMemMb: Math.round(osImpl.freemem() / (1024 * 1024)),
    disk,
    ipv4Interfaces: ipv4Interfaces.slice(0, 12),
  };
}

export function buildHostReadonlyDiagnosticsTool({
  workspaceDir = '',
  signal = null,
  onTool = null,
  ...overrides
} = {}) {
  return {
    name: READONLY_DIAGNOSTIC_TOOL_NAME,
    description: 'Run safe, zero-shell, read-only local host diagnostics during a direct ask_host_readonly inspection. Supports: binary_version, service_status, service_logs (redacted), env_keys (names+lengths only), list_path, listening_ports, process_list (redacted), host_resources, jsonl_query (time-window filter, groupBy, P50/P75/P90/P95 percentiles & tail on ~/.web-agent-hub/*.jsonl), and file_tail (redacted log/jsonl tail).',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: [...READONLY_DIAGNOSTIC_ACTIONS], description: 'Read-only diagnostic operation to perform.' },
        binary: { type: 'string', description: 'For binary_version: allowlisted binary name.' },
        service: { type: 'string', description: 'For service_status or service_logs: unit name.' },
        scope: { type: 'string', enum: ['auto', 'user', 'system'], description: 'For Linux systemd: user, system, or auto.' },
        filter: { type: 'string', description: 'For service_status, process_list, or file_tail: pipe-separated substring filter.' },
        lines: { type: 'integer', minimum: 1, maximum: 120, description: 'For service_logs (1-80) or file_tail (1-120).' },
        target: { type: 'string', description: 'Allowlisted file or directory path for env_keys, list_path, jsonl_query, or file_tail.' },
        port: { type: 'integer', minimum: 1, maximum: 65535, description: 'For listening_ports: optional TCP port filter.' },
        since: { type: 'string', description: 'For jsonl_query: optional ISO start timestamp.' },
        until: { type: 'string', description: 'For jsonl_query: optional ISO end timestamp.' },
        filterField: { type: 'string', description: 'For jsonl_query: dot-path field to filter on.' },
        filterEquals: { type: 'string', description: 'For jsonl_query: string equality match on filterField.' },
        filterGt: { type: 'number', description: 'For jsonl_query: numeric > filter on filterField.' },
        filterLt: { type: 'number', description: 'For jsonl_query: numeric < filter on filterField.' },
        groupBy: { type: 'string', description: 'For jsonl_query: dot-path field to group counts by.' },
        metricFields: { type: 'array', items: { type: 'string' }, description: 'For jsonl_query: numeric dot-path fields for min/P50/P75/P90/P95/max/avg.' },
        tail: { type: 'integer', minimum: 0, maximum: 50, description: 'For jsonl_query: number of matching tail rows to return (default 10, max 50).' },
      },
      required: ['action'],
    },
    async execute(args = {}) {
      if (typeof onTool === 'function') onTool(`正在执行只读诊断 (${args?.action || 'unknown'})…`);
      return runReadonlyHostDiagnostic(args, { workspaceDir, signal, ...overrides });
    },
  };
}

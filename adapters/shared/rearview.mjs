import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Strictly closed vocabulary for local footprint chains.
// Never emit arbitrary tool/MCP/skill/agent names, prompts, replies, paths, repos, args, stdout, errors, or identities.
export const WAYPOINTS = Object.freeze([
  'turn',
  'approval',
  'question',
  'attachment',
  'tool',
  'shell',
  'read',
  'write',
  'edit',
  'search',
  'web',
  'mcp',
  'skill',
  'agent',
  'provider',
  'persist',
  'cancel',
]);

export const RECEIPT_MARKS = Object.freeze(['✓', '?', '!']);

const WAYPOINT_SET = new Set(WAYPOINTS);
const RECEIPT_RANK = Object.freeze({ '✓': 0, '?': 1, '!': 2 });
const MINUTE_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z$/;
const CHAIN_ID_RE = /^rv_[0-9a-f]{8}$/;
const DEFAULT_STALE_MS = 60 * 60 * 1000;
const DEFAULT_FLUSH_INTERVAL_MS = 5000;
const DEFAULT_MAX_BUFFER_SIZE = 32;
const MAX_PENDING_CALLS = 512;

const SHELL_TOOLS = new Set([
  'bash', 'shell', 'sh', 'zsh', 'cmd', 'powershell', 'pwsh', 'exec', 'execute',
  'terminal', 'run_command', 'run_in_terminal', 'run_shell', 'run_code',
  'read_powershell', 'write_powershell', 'stop_powershell', 'list_powershell',
  'read_bash', 'write_bash', 'stop_bash', 'list_bash',
]);

const READ_TOOLS = new Set([
  'view', 'read', 'read_file', 'cat', 'head', 'tail', 'list', 'list_dir', 'ls',
  'read_session_reference', 'read_memory_entries',
]);

const WRITE_TOOLS = new Set([
  'create', 'create_file', 'write', 'write_file', 'save_file',
  'delete', 'delete_file', 'remove', 'remove_file',
]);

const EDIT_TOOLS = new Set([
  'edit', 'edit_file', 'apply_patch', 'patch', 'str_replace', 'str_replace_editor',
  'replace_string_in_file', 'multi_replace_string_in_file', 'insert_edit_into_file',
]);

const SEARCH_TOOLS = new Set([
  'grep', 'glob', 'find', 'rg', 'ripgrep', 'search', 'search_code', 'search_files',
  'code_search', 'lexical_code_search', 'semantic_code_search', 'file_search', 'grep_search',
]);

const WEB_TOOLS = new Set([
  'web', 'web_fetch', 'web_search', 'fetch', 'fetch_url', 'http_fetch',
  'browse', 'browser', 'fetch_copilot_cli_documentation',
]);

const SKILL_TOOLS = new Set([
  'skill', 'use_skill', 'invoke_skill', 'load_skill', 'read_skill',
]);

const AGENT_TOOLS = new Set([
  'task', 'agent', 'subagent', 'launch_agent', 'spawn_agent',
  'read_agent', 'write_agent', 'list_agents',
  'run_dynamic_workflow', 'dynamic_workflows_manage',
  'ask_agents', 'dispatch_task',
]);

const QUESTION_TOOLS = new Set([
  'ask_user', 'ask_user_question', 'question', 'request_user_input',
]);

const ATTACHMENT_TOOLS = new Set([
  'attachment', 'upload_attachment', 'download_attachment',
]);

const MCP_PREFIX_RE = /^(?:mcp(?:__|_|:|-)|github-mcp-server[-_.]|ado[-_.]|azure-devops[-_.])|-mcp-server(?:$|[-_.:/])/i;
const SKILL_PREFIX_RE = /^skill(?:::|:|\/|__)/i;
const AGENT_PREFIX_RE = /^(?:agent|subagent)(?:::|:|\/|__)/i;
const NAMESPACED_MCP_RE = /^[a-z0-9._-]+(?:::|:|\/)[a-z0-9._-]+$/i;

export function isValidWaypoint(waypoint) {
  return typeof waypoint === 'string' && WAYPOINT_SET.has(waypoint);
}

export function normalizeReceiptMark(mark) {
  return mark === '✓' || mark === '?' || mark === '!' ? mark : '?';
}

// Monotonic degradation lattice: ✓ -> ? -> !
// Retrying after a failure must never erase a '!' mark on a waypoint.
export function degradeReceipt(current, incoming) {
  const next = normalizeReceiptMark(incoming);
  if (!current || !Object.hasOwn(RECEIPT_RANK, current)) return next;
  return RECEIPT_RANK[next] > RECEIPT_RANK[current] ? next : current;
}

export function classifyToolWaypoint(toolName, { isMcp, isSkill, isSubagent } = {}) {
  if (isMcp === true) return 'mcp';
  if (isSkill === true) return 'skill';
  if (isSubagent === true) return 'agent';
  if (typeof toolName !== 'string') return 'tool';
  const name = toolName.trim().toLowerCase();
  if (!name) return 'tool';

  if (SKILL_TOOLS.has(name) || SKILL_PREFIX_RE.test(name)) return 'skill';
  if (AGENT_TOOLS.has(name) || AGENT_PREFIX_RE.test(name)) return 'agent';
  if (QUESTION_TOOLS.has(name)) return 'question';
  if (ATTACHMENT_TOOLS.has(name)) return 'attachment';
  if (SHELL_TOOLS.has(name)) return 'shell';
  if (READ_TOOLS.has(name)) return 'read';
  if (WRITE_TOOLS.has(name)) return 'write';
  if (EDIT_TOOLS.has(name)) return 'edit';
  if (SEARCH_TOOLS.has(name)) return 'search';
  if (WEB_TOOLS.has(name)) return 'web';
  if (MCP_PREFIX_RE.test(name) || NAMESPACED_MCP_RE.test(name)) return 'mcp';

  // Fail-closed: any unknown / custom tool name collapses to generic 'tool'.
  return 'tool';
}

export function truncateTimestampToMinute(tsMs = Date.now()) {
  const ms = Number(tsMs);
  const safeMs = Number.isFinite(ms) ? ms : Date.now();
  return `${new Date(safeMs).toISOString().slice(0, 16)}Z`;
}

function sanitizeSessionId(sessionId) {
  if (typeof sessionId !== 'string') return '';
  return sessionId.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 128);
}

export function formatChain(waypoints) {
  if (!(waypoints instanceof Map) || waypoints.size === 0) return '';
  const parts = [];
  for (const [wp, mark] of waypoints.entries()) {
    if (!WAYPOINT_SET.has(wp)) continue;
    const normalized = normalizeReceiptMark(mark);
    parts.push(normalized === '✓' ? wp : `${wp}${normalized}`);
  }
  return parts.join('>');
}

export function parseChain(chainStr) {
  if (typeof chainStr !== 'string' || !chainStr.trim()) return [];
  const tokens = chainStr.split('>');
  const parsed = [];
  for (const raw of tokens) {
    const token = raw.trim();
    if (!token) continue;
    const lastChar = token[token.length - 1];
    let waypoint = token;
    let mark = '✓';
    if (lastChar === '!' || lastChar === '?') {
      waypoint = token.slice(0, -1);
      mark = lastChar;
    }
    if (!WAYPOINT_SET.has(waypoint)) continue;
    parsed.push({ waypoint, mark });
  }
  return parsed;
}

function sanitizeChainString(chainStr) {
  const entries = parseChain(chainStr);
  return entries
    .map(({ waypoint, mark }) => (mark === '✓' ? waypoint : `${waypoint}${mark}`))
    .join('>');
}

export function shouldEnableRearview(env = process.env) {
  const flag = String(env?.WEB_AGENT_HUB_REARVIEW ?? '').trim().toLowerCase();
  if (flag === '0' || flag === 'false' || flag === 'off') return false;
  if (flag === '1' || flag === 'true' || flag === 'on') return true;
  return String(env?.NODE_ENV || '').trim().toLowerCase() !== 'test' && !env?.NODE_TEST_CONTEXT;
}

export function defaultRearviewDir(env = process.env, homeDir = os.homedir()) {
  const configured = String(env?.WEB_AGENT_HUB_REARVIEW_DIR ?? '').trim();
  if (configured) return path.resolve(configured);
  return path.join(homeDir || os.homedir(), '.web-agent-hub', 'rearview');
}

function loadRecords(recordsOrPath) {
  if (Array.isArray(recordsOrPath)) return recordsOrPath;
  if (typeof recordsOrPath !== 'string' || !recordsOrPath.trim()) return [];
  try {
    const raw = fs.readFileSync(recordsOrPath, 'utf8');
    const out = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) out.push(parsed);
      } catch {}
    }
    return out;
  } catch {
    return [];
  }
}

// Export ONLY the 4 public columns (<ts>  <id>  <chain>  <mark>) as plain text,
// strictly stripping local-only columns (e.g. sessionId) for manual user inspection.
export function freezeSnapshot(recordsOrPath) {
  const records = loadRecords(recordsOrPath);
  const lines = [];
  for (const rec of records) {
    if (!rec || typeof rec !== 'object') continue;
    const ts = typeof rec.ts === 'string' && MINUTE_TS_RE.test(rec.ts)
      ? rec.ts
      : truncateTimestampToMinute(Date.parse(rec.ts));
    const id = typeof rec.id === 'string' && CHAIN_ID_RE.test(rec.id) ? rec.id : '';
    if (!id) continue;
    const chain = sanitizeChainString(rec.chain);
    const mark = normalizeReceiptMark(rec.mark);
    lines.push(`${ts}  ${id}  ${chain}  ${mark}`);
  }
  return lines.join('\n');
}

export function summarizeFootprints(recordsOrPath) {
  const records = loadRecords(recordsOrPath);
  const marks = { '✓': 0, '?': 0, '!': 0 };
  const waypoints = {};
  let total = 0;

  for (const rec of records) {
    if (!rec || typeof rec !== 'object') continue;
    total += 1;
    const mark = normalizeReceiptMark(rec.mark);
    marks[mark] += 1;
    for (const { waypoint, mark: wpMark } of parseChain(rec.chain)) {
      const bucket = waypoints[waypoint] || (waypoints[waypoint] = {
        count: 0,
        ok: 0,
        unknown: 0,
        failed: 0,
      });
      bucket.count += 1;
      if (wpMark === '✓') bucket.ok += 1;
      else if (wpMark === '!') bucket.failed += 1;
      else bucket.unknown += 1;
    }
  }

  return { total, marks, waypoints };
}

export function createRearviewLedger({
  dir = '',
  filename = 'rearview.jsonl',
  enabled,
  staleMs = DEFAULT_STALE_MS,
  flushIntervalMs = DEFAULT_FLUSH_INTERVAL_MS,
  staleCheckIntervalMs,
  maxBufferSize = DEFAULT_MAX_BUFFER_SIZE,
  now = () => Date.now(),
  env = process.env,
  logger = null,
  onRecord = null,
} = {}) {
  const isEnabled = typeof enabled === 'boolean' ? enabled : (dir ? true : shouldEnableRearview(env));
  const resolvedDir = dir ? path.resolve(String(dir)) : defaultRearviewDir(env);
  const safeFilename = path.basename(String(filename || 'rearview.jsonl')) || 'rearview.jsonl';
  const filePath = path.join(resolvedDir, safeFilename);
  const effectiveStaleMs = Number.isFinite(Number(staleMs)) && Number(staleMs) > 0
    ? Number(staleMs)
    : DEFAULT_STALE_MS;
  const effectiveFlushMs = Number.isFinite(Number(flushIntervalMs)) && Number(flushIntervalMs) >= 0
    ? Number(flushIntervalMs)
    : DEFAULT_FLUSH_INTERVAL_MS;
  const effectiveMaxBuffer = Number.isInteger(maxBufferSize) && maxBufferSize >= 1
    ? maxBufferSize
    : DEFAULT_MAX_BUFFER_SIZE;
  const effectiveStaleCheckMs = staleCheckIntervalMs === 0
    ? 0
    : (Number.isFinite(Number(staleCheckIntervalMs)) && Number(staleCheckIntervalMs) > 0
      ? Number(staleCheckIntervalMs)
      : Math.max(1000, Math.min(effectiveStaleMs, 5 * 60 * 1000)));

  const openChains = new Map(); // id -> chainHandle
  const buffer = [];
  let flushTimer = null;
  let staleTimer = null;
  let disposed = false;

  const stopFlushTimer = () => {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
  };

  const stopStaleTimer = () => {
    if (staleTimer) {
      clearInterval(staleTimer);
      staleTimer = null;
    }
  };

  const flush = () => {
    stopFlushTimer();
    if (!isEnabled || buffer.length === 0) return { flushed: 0, ok: true };
    const lines = buffer.splice(0, buffer.length);
    const payload = `${lines.join('\n')}\n`;
    try {
      fs.mkdirSync(resolvedDir, { recursive: true });
      fs.appendFileSync(filePath, payload, 'utf8');
      return { flushed: lines.length, ok: true };
    } catch (err) {
      // Never crash host turns on disk write failures.
      try {
        logger?.warn?.('[rearview] failed to persist local footprint ledger:', err?.message || err);
      } catch {}
      return { flushed: 0, ok: false };
    }
  };

  const scheduleFlush = () => {
    if (!isEnabled || disposed || buffer.length === 0) return;
    if (buffer.length >= effectiveMaxBuffer || effectiveFlushMs === 0) {
      flush();
      return;
    }
    if (!flushTimer) {
      flushTimer = setTimeout(() => {
        flushTimer = null;
        flush();
      }, effectiveFlushMs);
      flushTimer.unref?.();
    }
  };

  const flushStale = (nowMs = now()) => {
    const flushed = [];
    for (const chain of Array.from(openChains.values())) {
      if ((nowMs - chain.openedAtMs) > effectiveStaleMs) {
        const rec = chain.close('?', { tsMs: nowMs });
        if (rec) flushed.push(rec);
      }
    }
    if (openChains.size === 0) stopStaleTimer();
    return flushed;
  };

  const ensureStaleTimer = () => {
    if (disposed || staleTimer || effectiveStaleCheckMs <= 0) return;
    staleTimer = setInterval(() => {
      flushStale();
    }, effectiveStaleCheckMs);
    staleTimer.unref?.();
  };

  const startChain = ({ sessionId = '' } = {}) => {
    const id = `rv_${crypto.randomBytes(4).toString('hex')}`;
    const openedAtMs = now();
    const safeSessionId = sanitizeSessionId(sessionId);
    const waypoints = new Map();
    const pendingCalls = new Map();
    let chainFailed = false;
    let closed = false;
    let closedRecord = null;

    const markWaypoint = (waypoint, receipt = '?') => {
      if (closed || !isValidWaypoint(waypoint)) return false;
      const prev = waypoints.get(waypoint);
      waypoints.set(waypoint, degradeReceipt(prev, receipt));
      return true;
    };

    const beginWaypoint = (callId, waypoint) => {
      if (closed || !isValidWaypoint(waypoint)) return false;
      const key = typeof callId === 'string' ? callId.trim() : '';
      if (!key) return markWaypoint(waypoint, '?');
      if (!pendingCalls.has(key) && pendingCalls.size >= MAX_PENDING_CALLS) {
        const oldestKey = pendingCalls.keys().next().value;
        const oldestWp = pendingCalls.get(oldestKey);
        pendingCalls.delete(oldestKey);
        markWaypoint(oldestWp, '?');
      }
      pendingCalls.set(key, waypoint);
      return true;
    };

    const finishWaypoint = (callId, receipt = '?', fallbackWaypoint = '') => {
      if (closed) return false;
      const key = typeof callId === 'string' ? callId.trim() : '';
      let wp = '';
      if (key && pendingCalls.has(key)) {
        wp = pendingCalls.get(key);
        pendingCalls.delete(key);
      } else if (isValidWaypoint(fallbackWaypoint)) {
        wp = fallbackWaypoint;
      }
      if (!wp) return false;
      return markWaypoint(wp, receipt);
    };

    const markFailed = () => {
      if (!closed) chainFailed = true;
    };

    const close = (ack = '?', { tsMs } = {}) => {
      if (closed) return closedRecord;
      closed = true;
      openChains.delete(id);
      if (openChains.size === 0) stopStaleTimer();

      for (const pendingWp of pendingCalls.values()) {
        const prev = waypoints.get(pendingWp);
        waypoints.set(pendingWp, degradeReceipt(prev, '?'));
      }
      pendingCalls.clear();

      const rawAck = (ack && typeof ack === 'object') ? (ack.mark ?? ack.receipt) : ack;
      const normalizedAck = normalizeReceiptMark(rawAck);
      let finalMark = '?';
      if (chainFailed || normalizedAck === '!') {
        finalMark = '!';
      } else if (normalizedAck === '✓') {
        finalMark = '✓';
      }

      const record = {
        ts: truncateTimestampToMinute(tsMs !== undefined ? tsMs : now()),
        id,
        chain: formatChain(waypoints),
        mark: finalMark,
        local: { sessionId: safeSessionId },
      };
      closedRecord = record;

      if (isEnabled) {
        buffer.push(JSON.stringify(record));
        scheduleFlush();
      }
      if (typeof onRecord === 'function') {
        try { onRecord(record); } catch {}
      }
      return record;
    };

    const handle = {
      id,
      get openedAtMs() { return openedAtMs; },
      get closed() { return closed; },
      markWaypoint,
      beginWaypoint,
      finishWaypoint,
      markFailed,
      close,
      snapshot() {
        return {
          id,
          closed,
          chain: formatChain(waypoints),
          pendingCount: pendingCalls.size,
        };
      },
    };

    openChains.set(id, handle);
    ensureStaleTimer();
    return handle;
  };

  const dispose = () => {
    stopStaleTimer();
    for (const chain of Array.from(openChains.values())) {
      chain.close('?');
    }
    disposed = true;
    flush();
  };

  return {
    get enabled() { return isEnabled; },
    get filePath() { return filePath; },
    get openCount() { return openChains.size; },
    get bufferedCount() { return buffer.length; },
    startChain,
    flushStale,
    flush,
    dispose,
    stop: dispose,
  };
}

export function observeRearviewToolLifecycle(chain, lifecycle) {
  if (!chain || !lifecycle || typeof lifecycle !== 'object') return;
  if (lifecycle.phase === 'start') {
    const wp = classifyToolWaypoint(lifecycle.name, {
      isMcp: lifecycle.isMcp,
      isSkill: lifecycle.isSkill,
      isSubagent: lifecycle.isSubagent,
    });
    chain.beginWaypoint(lifecycle.id, wp);
  } else if (lifecycle.phase === 'finish') {
    const wp = lifecycle.name
      ? classifyToolWaypoint(lifecycle.name, {
        isMcp: lifecycle.isMcp,
        isSkill: lifecycle.isSkill,
        isSubagent: lifecycle.isSubagent,
      })
      : '';
    const receipt = lifecycle.success === true ? '✓' : lifecycle.success === false ? '!' : '?';
    chain.finishWaypoint(lifecycle.id, receipt, wp);
  }
}

export function observeRearviewSubagentEvent(chain, event) {
  if (!chain || !event || typeof event !== 'object') return;
  const subKey = `sub:${String(event.subId || event.label || '').trim()}`;
  if (event.type === 'started') chain.beginWaypoint(subKey, 'agent');
  else if (event.type === 'completed') chain.finishWaypoint(subKey, '✓', 'agent');
  else if (event.type === 'failed') chain.finishWaypoint(subKey, '!', 'agent');
}

export function observeRearviewApprovalOutcome(chain, outcome) {
  if (!chain) return;
  const mark = outcome === 'allowed-once' ? '✓' : outcome === 'rejected' ? '!' : '?';
  chain.markWaypoint('approval', mark);
}

export function observeRearviewQuestionError(chain, err, aborted = false) {
  if (!chain) return;
  const msg = String(err?.message || '');
  chain.markWaypoint('question', (aborted || /cancel|abort|stopped/i.test(msg)) ? '?' : '!');
}

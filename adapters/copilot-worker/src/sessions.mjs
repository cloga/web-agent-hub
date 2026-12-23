// Migrated from Example-portal `copilot_relay_desktop_history.py` & `copilot_relay_sessions.py`:
// - Strictly read-only discovery of `~/.copilot/session-state/<sid>/`
// - Live-PID `inuse.<pid>.lock` + fail-closed `events.jsonl` idle detection (subagent-isolated)
// - Secret-redacted recent turn history extraction for Web Agent Hub session sync

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { defaultManagedReposRoot, inspectGitWorkspace, mapWithConcurrency, mergeManagedWorkspacesIntoTree } from '../../shared/gitRepo.mjs';
import { stripHostTaskContexts } from '../../shared/hostTaskContext.mjs';
import { sanitizeRelayText, stripSystemInjections } from './sanitize.mjs';

const require = createRequire(import.meta.url);

function loadSqliteSync() {
  try {
    return require('node:sqlite').DatabaseSync;
  } catch {
    return null;
  }
}

const IDLE_TURN_EVENT_TYPES = new Set([
  'assistant.turn_end',
  'session.idle',
  'session.task_complete',
  'session.error',
  'abort',
]);
const IMMEDIATE_IDLE_EVENT_TYPES = new Set(['session.shutdown']);
const ACTIVE_TURN_EVENT_TYPES = new Set([
  'user.message',
  'assistant.turn_start',
  'assistant.message',
  'assistant.message_delta',
  'assistant.reasoning',
  'tool.execution_start',
  'tool.execution_complete',
  'subagent.started',
  'subagent.completed',
]);

export function defaultSessionStateRoot(env = process.env) {
  if (env.COPILOT_SESSION_STATE_ROOT) {
    return path.resolve(env.COPILOT_SESSION_STATE_ROOT);
  }
  return path.join(os.homedir(), '.copilot', 'session-state');
}

export function isPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

export function parseSimpleYaml(text) {
  const out = {};
  const lines = String(text || '').split(/\r?\n/);
  let blockKey = null;
  let blockLines = [];

  const flushBlock = () => {
    if (blockKey) {
      out[blockKey] = blockLines.join(' ').replace(/\s+/g, ' ').trim();
      blockKey = null;
      blockLines = [];
    }
  };

  for (const rawLine of lines) {
    if (blockKey) {
      if (/^[ \t]+/.test(rawLine)) {
        blockLines.push(rawLine.trim());
        continue;
      }
      if (!rawLine.trim()) {
        continue;
      }
      flushBlock();
    }

    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    let val = line.slice(idx + 1).trim();
    if (/^[|>][+-]?$/.test(val)) {
      blockKey = key;
      blockLines = [];
      continue;
    }
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  flushBlock();
  return out;
}

export function defaultAppDbPath(env = process.env) {
  if (env.COPILOT_APP_DB_PATH) return path.resolve(env.COPILOT_APP_DB_PATH);
  return path.join(os.homedir(), '.copilot', 'data.db');
}

/**
 * Strictly read-only query of Copilot Desktop App's `~/.copilot/data.db`
 * (migrated from Example-portal `copilot_relay_desktop_history.py`):
 * - Excludes archived workspaces/sessions and nested child/sub-sessions
 * - Supplies authoritative Desktop sidebar titles, project grouping, and live `is_running` status.
 */
export function loadDesktopAppCatalog({ appDbPath = defaultAppDbPath() } = {}) {
  const empty = { activeBySid: new Map(), archivedSids: new Set(), childSids: new Set(), hasDb: false };
  if (!appDbPath || !fs.existsSync(appDbPath)) return empty;
  const DatabaseSync = loadSqliteSync();
  if (!DatabaseSync) return empty;

  let db = null;
  try {
    db = new DatabaseSync(appDbPath, { readOnly: true });
    const tableRows = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
    const tables = new Set(tableRows.map((r) => String(r.name)));
    const activeBySid = new Map();
    const archivedSids = new Set();
    const childSids = new Set();

    const nestedWsIds = new Set();
    if (tables.has('workspace_parent_links')) {
      for (const r of db.prepare('SELECT child_workspace_id FROM workspace_parent_links').all()) {
        if (r.child_workspace_id) nestedWsIds.add(String(r.child_workspace_id));
      }
    }
    if (tables.has('chat_parent_links')) {
      for (const r of db.prepare('SELECT session_id FROM chat_parent_links').all()) {
        if (r.session_id) childSids.add(String(r.session_id));
      }
    }

    const sessionById = new Map();
    if (tables.has('sessions')) {
      for (const r of db.prepare('SELECT id, title, session_type, is_running, archived_at, updated_at FROM sessions').all()) {
        const sid = String(r.id || '').trim();
        if (!sid) continue;
        sessionById.set(sid, r);
        if (r.archived_at) archivedSids.add(sid);
      }
    }

    const wsSessionIds = new Set();
    if (tables.has('workspaces')) {
      const sql = tables.has('projects')
        ? `SELECT w.id, w.name, w.session_id, w.archived_at, w.creator_session_id, w.updated_at,
                  p.name AS project_name, p.main_repo_path, p.github_owner, p.github_repo
           FROM workspaces w LEFT JOIN projects p ON w.project_id = p.id`
        : 'SELECT id, name, session_id, archived_at, creator_session_id, updated_at FROM workspaces';
      for (const r of db.prepare(sql).all()) {
        const sid = String(r.session_id || '').trim();
        if (!sid) continue;
        wsSessionIds.add(sid);
        if (r.archived_at) {
          archivedSids.add(sid);
          continue;
        }
        if (nestedWsIds.has(String(r.id)) || (r.creator_session_id && String(r.creator_session_id).trim())) {
          childSids.add(sid);
          continue;
        }
        const sRow = sessionById.get(sid);
        if (sRow && sRow.archived_at) {
          archivedSids.add(sid);
          continue;
        }
        const repoLabel = (r.github_owner && r.github_repo)
          ? `${r.github_owner}/${r.github_repo}`
          : (r.project_name || '');
        activeBySid.set(sid, {
          sessionId: sid,
          title: String(r.name || (sRow && sRow.title) || '').trim(),
          projectTitle: String(repoLabel || 'Copilot 工作区').trim(),
          workspacePath: String(r.main_repo_path || '').trim(),
          updatedAt: String((sRow && sRow.updated_at) || r.updated_at || ''),
          isRunning: Boolean(sRow && Number(sRow.is_running) === 1),
        });
      }
    }

    // Standalone top-level chats (e.g. My Copilot) not backed by a workspace row
    for (const [sid, sRow] of sessionById.entries()) {
      if (wsSessionIds.has(sid) || archivedSids.has(sid) || childSids.has(sid)) continue;
      if (String(sRow.session_type || '') === 'chat') {
        activeBySid.set(sid, {
          sessionId: sid,
          title: String(sRow.title || 'My Copilot').trim(),
          projectTitle: '独立对话',
          workspacePath: '',
          updatedAt: String(sRow.updated_at || ''),
          isRunning: Number(sRow.is_running) === 1,
        });
      }
    }

    return { activeBySid, archivedSids, childSids, hasDb: true };
  } catch {
    return empty;
  } finally {
    if (db) {
      try { db.close(); } catch {}
    }
  }
}

/**
 * Fail-closed check: returns true only when `events.jsonl` proves the main session is idle
 * and at least `idleGraceSec` has elapsed since the last write (avoiding brief gaps between
 * multi-step tool calls). Ignores subagent (`ev.agentId`) terminal events.
 */
export function isSessionEventsIdle(sessionDir, { idleGraceSec = 15, nowMs = Date.now() } = {}) {
  const eventsPath = path.join(sessionDir, 'events.jsonl');
  let stat;
  try {
    stat = fs.statSync(eventsPath);
  } catch {
    return false;
  }
  if (!stat.isFile() || stat.size <= 0) return false;

  const ageSec = (nowMs - stat.mtimeMs) / 1000;
  for (const windowBytes of [65536, 524288]) {
    let chunk = '';
    try {
      const fd = fs.openSync(eventsPath, 'r');
      try {
        const readSize = Math.min(stat.size, windowBytes);
        const start = stat.size - readSize;
        const buf = Buffer.allocUnsafe(readSize);
        fs.readSync(fd, buf, 0, readSize, start);
        chunk = buf.toString('utf8');
        if (start > 0) {
          const nl = chunk.indexOf('\n');
          if (nl >= 0) chunk = chunk.slice(nl + 1);
        }
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return false;
    }

    const lines = chunk.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i].trim();
      if (!line) continue;
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        continue;
      }
      if (!ev || typeof ev !== 'object') continue;
      const etype = String(ev.type || '');
      const isSubagent = Boolean(String(ev.agentId || ev.agent_id || '').trim());
      if (IMMEDIATE_IDLE_EVENT_TYPES.has(etype) && !isSubagent) {
        return true;
      }
      if (IDLE_TURN_EVENT_TYPES.has(etype)) {
        if (isSubagent) continue;
        return ageSec >= Math.max(0, Number(idleGraceSec));
      }
      if (ACTIVE_TURN_EVENT_TYPES.has(etype)) {
        return false;
      }
    }
    if (stat.size <= windowBytes) break;
  }
  return false;
}

export function isSessionBusy(sessionDir, { checkPid = isPidAlive, idleGraceSec = 15, nowMs = Date.now() } = {}) {
  let entries;
  try {
    entries = fs.readdirSync(sessionDir);
  } catch {
    return false;
  }
  let hasLiveLock = false;
  for (const name of entries) {
    const match = /^inuse\.(\d+)\.lock$/i.exec(name);
    if (!match) continue;
    if (checkPid(Number(match[1]))) {
      hasLiveLock = true;
      break;
    }
  }
  if (!hasLiveLock) return false;
  return !isSessionEventsIdle(sessionDir, { idleGraceSec, nowMs });
}

export function hasCopilotWorkToolRequests(requests) {
  return Array.isArray(requests) && requests.some((req) => {
    const name = String(req?.name || req?.toolName || '').trim().toLowerCase();
    return name !== 'task_complete' && name !== 'report_intent';
  });
}

export function readCopilotSessionHistory(sessionId, {
  sessionStateRoot = defaultSessionStateRoot(),
  limit = 40,
  maxMessageChars = 3000,
  maxTotalChars = 150000,
  tailBytes = 8 * 1024 * 1024,
} = {}) {
  const safeSid = String(sessionId || '').replace(/[^a-zA-Z0-9._-]/g, '');
  if (!safeSid) return [];
  const eventsPath = path.join(sessionStateRoot, safeSid, 'events.jsonl');
  let stat;
  try {
    stat = fs.statSync(eventsPath);
    if (!stat.isFile() || stat.size <= 0) return [];
  } catch {
    return [];
  }

  const parseChunk = (raw) => {
    const out = [];
    let turnStart = 0;
    let hasReply = false;
    let turnEnded = false;
    let transition = null;
    let plainReplies = [];
    const syntheticToolRows = new WeakSet();
    const cleanAssistant = (text) => sanitizeRelayText(text || '', maxMessageChars + 1);
    const normalizeForDedup = (s) => s.replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    const pushAssistant = (sanitized, id, ts, { isTaskCompleteSummary = false, isSyntheticToolRow = false } = {}) => {
      const content = sanitized.slice(0, maxMessageChars).trim();
      if (!content) return;
      const contentTruncated = sanitized.length > maxMessageChars;
      hasReply = true;
      const normContent = normalizeForDedup(content);
      const prev = out.length > turnStart ? out[out.length - 1] : null;
      if (prev?.role === 'assistant') {
        const normPrev = normalizeForDedup(prev.content);
        if (normPrev === normContent) return;
        if (isTaskCompleteSummary) {
          // Avoid a second bubble when the summary repeats or complements the visible reply
          // (mirrors runner.mjs finalizeCopilotText so history sync matches Hub turn.done).
          const turnJoined = out.slice(turnStart).filter((row) => row.role === 'assistant')
            .map((row) => normalizeForDedup(row.content)).join('\n\n');
          if (turnJoined.includes(normContent)) return;
          if (!syntheticToolRows.has(prev)) {
            if (normContent.includes(normPrev) && (normPrev.length >= 16 || normContent.startsWith(normPrev))) {
              prev.content = content;
              if (contentTruncated) prev.contentTruncated = true;
              else delete prev.contentTruncated;
              return;
            }
            const combined = `${prev.content}\n\n${content}`;
            prev.content = combined.slice(0, maxMessageChars).trim();
            if (contentTruncated || combined.length > maxMessageChars) prev.contentTruncated = true;
            return;
          }
        }
      }
      const row = { messageId: String(id || `a_${out.length}`), role: 'assistant', content, createdAt: ts,
        ...(contentTruncated ? { contentTruncated } : {}) };
      if (isSyntheticToolRow) syntheticToolRows.add(row);
      out.push(row);
      return row;
    };
    const archivePlainReplies = () => {
      if (!plainReplies.length) return;
      // A work request can arrive in a separate, empty assistant message.
      for (const { row } of plainReplies) {
        const index = out.indexOf(row);
        out.splice(index, 1);
        if (index < turnStart) turnStart--;
      }
      transition = plainReplies.at(-1).entry;
      plainReplies = [];
      hasReply = out.slice(turnStart).some((row) => row.role === 'assistant');
    };
    const finishTurn = () => {
      if (transition && !hasReply) pushAssistant(...transition);
      transition = null;
      plainReplies = [];
      hasReply = false;
    };
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let ev;
      try {
        ev = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (!ev || typeof ev !== 'object' || ev.checkpoint === true) continue;
      // Strictly isolate subagent output from main conversation transcript
      if (String(ev.agentId || ev.agent_id || '').trim()) continue;
      const data = ev.data && typeof ev.data === 'object' ? ev.data : ev;
      const etype = String(ev.type || '');
      const ts = String(ev.timestamp || ev.ts || '');
      if (etype !== 'user.message' && ACTIVE_TURN_EVENT_TYPES.has(etype)) turnEnded = false;

      if (etype === 'user.message') {
        // Copilot CLI Autopilot injects empty internal continuation user.message events
        // mid-turn; never let them split turnStart or prematurely close the active turn.
        if (data.isAutopilotContinuation === true || String(data.source || '').trim().toLowerCase() === 'autopilot') {
          continue;
        }
        // Never relay transformedContent. If the two fields isolate a generated
        // suffix, content is already the display text (even when it quotes one).
        // Older Hub turns passed the annotated prompt itself as content.
        const authored = String(data.content ?? data.text ?? '');
        const extension = typeof data.transformedContent === 'string' && data.transformedContent.startsWith(authored)
          ? data.transformedContent.slice(authored.length) : '';
        const separateScope = /^(?:\r\n?|\n){2}\[Host /.test(extension) && !stripHostTaskContexts(extension);
        const display = separateScope ? authored : stripHostTaskContexts(authored);
        const sanitized = sanitizeRelayText(stripSystemInjections(display), maxMessageChars + 1);
        const content = sanitized.slice(0, maxMessageChars).trimEnd();
        if (!content) continue;
        // Immediate steering can log a user message without ending the active turn.
        if (turnEnded || (!transition && !plainReplies.length)) finishTurn();
        turnStart = out.length;
        turnEnded = false;
        out.push({
          messageId: String(ev.id || data.messageId || `u_${out.length}`),
          role: 'user',
          content,
          ...(sanitized.length > maxMessageChars ? { contentTruncated: true } : {}),
          ...(['idle', 'steering'].includes(data.delivery) ? { delivery: data.delivery } : {}),
          ...(typeof data.interactionId === 'string' && /^[a-zA-Z0-9._-]{1,128}$/.test(data.interactionId)
            ? { interactionId: data.interactionId } : {}),
          hostTaskContextChecked: true,
          createdAt: ts,
        });
      } else if (etype === 'assistant.message') {
        const content = cleanAssistant(data.content || data.text);
        const id = ev.id || data.messageId;
        if (hasCopilotWorkToolRequests(data.toolRequests)) {
          archivePlainReplies();
          if (content.slice(0, maxMessageChars).trim()) transition = [content, id, ts];
        } else {
          const row = pushAssistant(content, id, ts);
          if (row) plainReplies.push({ row, entry: [content, row.messageId, ts] });
        }
      } else if (etype === 'session.task_complete') {
        // Autopilot mode delivers final replies via `session.task_complete.summary`
        const outcome = String(data.outcome || '').trim().toLowerCase();
        turnEnded = outcome !== 'continue' && (data.success !== false || outcome === 'blocked');
        if (turnEnded) {
          plainReplies = [];
          pushAssistant(cleanAssistant(data.summary), ev.id || `tc_${out.length}`, ts, { isTaskCompleteSummary: true });
        }
      } else if (etype === 'tool.execution_start') {
        if (hasCopilotWorkToolRequests([data])) archivePlainReplies();
        const tName = String(data.toolName || '');
        const tArgs = data.arguments && typeof data.arguments === 'object' ? data.arguments : {};
        if (tName === 'ask_user' && (tArgs.message || tArgs.question)) {
          pushAssistant(cleanAssistant(`❓ ${tArgs.message || tArgs.question}`), ev.id || data.toolCallId, ts, { isSyntheticToolRow: true });
        } else if (tName === 'exit_plan_mode' && tArgs.summary) {
          pushAssistant(cleanAssistant(`📋 **执行计划**\n\n${tArgs.summary}`), ev.id || data.toolCallId, ts, { isSyntheticToolRow: true });
        }
      } else if (etype === 'session.idle' || etype === 'session.shutdown' || etype === 'session.error' || etype === 'abort') {
        // assistant.turn_end only ends a model round; more work can follow.
        turnEnded = true;
      }
    }
    if (turnEnded) finishTurn();
    return out;
  };

  // Adaptive tail windows: fast (<20ms) for normal files, widens automatically if last tail window is all tool/subagent logs
  const windows = [...new Set([tailBytes, 8 * 1024 * 1024, 32 * 1024 * 1024, stat.size])].sort((a, b) => a - b);
  let out = [];
  for (const win of windows) {
    let raw = '';
    try {
      if (stat.size <= win) {
        raw = fs.readFileSync(eventsPath, 'utf8');
      } else {
        const fd = fs.openSync(eventsPath, 'r');
        try {
          const start = stat.size - win;
          const buf = Buffer.allocUnsafe(win);
          fs.readSync(fd, buf, 0, win, start);
          raw = buf.toString('utf8');
          const nl = raw.indexOf('\n');
          if (nl >= 0) raw = raw.slice(nl + 1);
        } finally {
          fs.closeSync(fd);
        }
      }
    } catch {
      return [];
    }
    out = parseChunk(raw);
    if (out.length >= Math.min(limit, 6) || stat.size <= win) break;
  }

  const sliced = out.slice(-limit);
  // Keep total Web PubSub payload comfortably under Azure's 1 MB frame limit
  const bounded = [];
  let total = 0;
  for (let i = sliced.length - 1; i >= 0; i -= 1) {
    const len = sliced[i].content.length + 160;
    if (total + len > maxTotalChars && bounded.length > 0) break;
    total += len;
    bounded.push(sliced[i]);
  }
  return bounded.reverse();
}

export function extractModelFromCopilotEvent(ev) {
  if (!ev || typeof ev !== 'object') return '';
  if (String(ev.agentId || ev.agent_id || '').trim()) return '';
  const data = ev.data && typeof ev.data === 'object' ? ev.data : ev;
  const candidate = data.model || data.newModel || data.selectedModel || ev.model || '';
  return typeof candidate === 'string' ? candidate.trim() : '';
}

export function readCopilotSessionModel(sessionId, {
  sessionStateRoot = defaultSessionStateRoot(),
  tailBytes = 512 * 1024,
} = {}) {
  const safeSid = String(sessionId || '').replace(/[^a-zA-Z0-9._-]/g, '');
  if (!safeSid) return '';
  const eventsPath = path.join(sessionStateRoot, safeSid, 'events.jsonl');
  let stat;
  try {
    stat = fs.statSync(eventsPath);
    if (!stat.isFile() || stat.size <= 0) return '';
  } catch {
    return '';
  }

  const scanChunkReverse = (raw) => {
    const lines = String(raw || '').split(/\r?\n/);
    let fallbackAuto = '';
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const trimmed = lines[i].trim();
      if (!trimmed) continue;
      let ev;
      try {
        ev = JSON.parse(trimmed);
      } catch {
        continue;
      }
      const m = extractModelFromCopilotEvent(ev);
      if (!m) continue;
      if (m !== 'auto') return m;
      if (!fallbackAuto) fallbackAuto = m;
    }
    return fallbackAuto;
  };

  try {
    if (stat.size <= tailBytes) {
      return scanChunkReverse(fs.readFileSync(eventsPath, 'utf8'));
    }
    const fd = fs.openSync(eventsPath, 'r');
    try {
      const buf = Buffer.allocUnsafe(tailBytes);
      fs.readSync(fd, buf, 0, tailBytes, stat.size - tailBytes);
      let raw = buf.toString('utf8');
      const nl = raw.indexOf('\n');
      if (nl >= 0) raw = raw.slice(nl + 1);
      const tailModel = scanChunkReverse(raw);
      if (tailModel && tailModel !== 'auto') return tailModel;

      // Fallback: check file header for `session.start` (`selectedModel`) on large sessions
      const headLen = Math.min(16 * 1024, stat.size);
      const headBuf = Buffer.allocUnsafe(headLen);
      fs.readSync(fd, headBuf, 0, headLen, 0);
      const headModel = scanChunkReverse(headBuf.toString('utf8'));
      return (headModel && headModel !== 'auto') ? headModel : (tailModel || headModel);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

/**
 * Discovers local Copilot CLI / Desktop App sessions and groups them cleanly
 * in the `workspaceTree` schema expected by `web-agent-hub`:
 * - Uses read-only `~/.copilot/data.db` when present to hide archived & nested child/sub-sessions
 *   and obtain authoritative titles + `is_running` status.
 * - Falls back gracefully to `~/.copilot/session-state/` on headless CLI-only machines.
 */
export async function collectCopilotWorkspaceTree({
  sessionStateRoot = defaultSessionStateRoot(),
  appDbPath = defaultAppDbPath(),
  repoFilter = '',
  maxWorkspaces = 15,
  maxSessionsPerWorkspace = 15,
  checkPid = isPidAlive,
  managedReposRoot = '',
  inspectGit = inspectGitWorkspace,
  inspectOpts,
} = {}) {
  const catalog = loadDesktopAppCatalog({ appDbPath });
  const candidateSids = [];
  if (catalog.hasDb) {
    for (const sid of catalog.activeBySid.keys()) {
      if (catalog.archivedSids.has(sid) || catalog.childSids.has(sid)) continue;
      const dirPath = path.join(sessionStateRoot, sid);
      try {
        if (fs.statSync(dirPath).isDirectory()) candidateSids.push(sid);
      } catch {
        // Skip DB entries that do not have a local session-state directory.
      }
    }
  } else {
    let dirs = [];
    try {
      dirs = fs.readdirSync(sessionStateRoot, { withFileTypes: true });
    } catch {
      dirs = [];
    }
    for (const dirent of dirs) {
      if (!dirent.isDirectory()) continue;
      const sid = dirent.name;
      if (catalog.archivedSids.has(sid) || catalog.childSids.has(sid)) continue;
      candidateSids.push(sid);
    }
  }

  const filterLower = String(repoFilter || '').trim().toLowerCase();
  const byWorkspace = new Map();

  for (const sid of candidateSids) {
    const dbEntry = catalog.activeBySid.get(sid) || null;
    const dirPath = path.join(sessionStateRoot, sid);
    const yamlPath = path.join(dirPath, 'workspace.yaml');
    let meta = {};
    try {
      meta = parseSimpleYaml(fs.readFileSync(yamlPath, 'utf8'));
    } catch {
      if (!dbEntry) continue;
    }

    const cwd = String((dbEntry && dbEntry.workspacePath) || meta.cwd || '').trim();
    const repo = String((dbEntry && dbEntry.projectTitle) || meta.repository || '').trim();
    if (filterLower && !repo.toLowerCase().includes(filterLower) && !cwd.toLowerCase().includes(filterLower)) {
      continue;
    }

    let updatedAt = String((dbEntry && dbEntry.updatedAt) || meta.updated_at || meta.created_at || '');
    if (!updatedAt) {
      try {
        updatedAt = fs.statSync(dirPath).mtime.toISOString();
      } catch {
        updatedAt = '';
      }
    }

    const busy = dbEntry ? dbEntry.isRunning : isSessionBusy(dirPath, { checkPid });
    const title = sanitizeRelayText(
      (dbEntry && dbEntry.title) || meta.summary || meta.name || (cwd ? path.basename(cwd) : '') || sid.slice(0, 8),
      80,
    );

    const isUuidDir = cwd && /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(path.basename(cwd));
    const wsTitle = repo || (cwd && !isUuidDir ? path.basename(cwd) : '独立对话');
    const wsKey = wsTitle;
    if (!byWorkspace.has(wsKey)) {
      byWorkspace.set(wsKey, {
        workspaceId: wsKey,
        title: String(wsTitle).slice(0, 60),
        path: (isUuidDir ? '' : cwd).slice(0, 260),
        sessions: [],
      });
    }
    byWorkspace.get(wsKey).sessions.push({
      sessionId: sid,
      title,
      updatedAt,
      busy,
      source: dbEntry ? 'desktop' : 'cli',
    });
  }

  const workspaces = Array.from(byWorkspace.values());
  for (const ws of workspaces) {
    ws.sessions.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    ws.sessions = ws.sessions.slice(0, maxSessionsPerWorkspace);
  }
  workspaces.sort((a, b) => {
    const aTime = (a.sessions[0] && a.sessions[0].updatedAt) || '';
    const bTime = (b.sessions[0] && b.sessions[0].updatedAt) || '';
    return String(bTime).localeCompare(String(aTime));
  });
  const limited = workspaces.slice(0, maxWorkspaces);
  if (typeof inspectGit === 'function') {
    await mapWithConcurrency(limited, 4, async (ws) => {
      if (!ws.path) return;
      const git = await inspectGit(ws.path, inspectOpts);
      if (git) ws.git = git;
    });
  }
  return managedReposRoot
    ? mergeManagedWorkspacesIntoTree(limited, { managedRoot: managedReposRoot, maxWorkspaces, inspectOpts })
    : limited;
}

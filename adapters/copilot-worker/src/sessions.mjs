// Migrated from Example-portal `copilot_relay_desktop_history.py` & `copilot_relay_sessions.py`:
// - Strictly read-only discovery of `~/.copilot/session-state/<sid>/`
// - Live-PID `inuse.<pid>.lock` + fail-closed `events.jsonl` idle detection (subagent-isolated)
// - Secret-redacted recent turn history extraction for Web Agent Hub session sync

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { defaultManagedReposRoot, inspectGitWorkspace, mapWithConcurrency, mergeManagedWorkspacesIntoTree } from '../../shared/gitRepo.mjs';
import { ACTIVE_TURN_EVENT_TYPES, hasCopilotWorkToolRequests } from './historyParser.mjs';
import { readCopilotHistoryTailSync } from './historyReader.mjs';
import { sanitizeRelayText } from './sanitize.mjs';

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

export function defaultSessionMapPath(env = process.env) {
  if (env.COPILOT_WORKER_SESSION_MAP_PATH) {
    return path.resolve(env.COPILOT_WORKER_SESSION_MAP_PATH);
  }
  return path.join(os.homedir(), '.copilot', 'web-agent-hub-session-map.json');
}

/**
 * Loads Copilot session IDs created/managed by Web Agent Hub itself
 * (`web-agent-hub-session-map.json` + `<sessionMapPath>.native-context/`),
 * so headless `~/.copilot/session-state/` fallback discovery does not re-import
 * Hub web sessions as external read-only Desktop App sessions.
 */
export function loadHubManagedSessionIds({ sessionMapPath = defaultSessionMapPath() } = {}) {
  const managed = new Set();
  if (!sessionMapPath) return managed;
  try {
    if (fs.existsSync(sessionMapPath)) {
      const raw = JSON.parse(fs.readFileSync(sessionMapPath, 'utf8'));
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        for (const [hubSid, copilotSid] of Object.entries(raw)) {
          if (!hubSid || hubSid.startsWith('native_')) continue;
          const sid = typeof copilotSid === 'string' ? copilotSid.trim() : '';
          if (sid) managed.add(sid);
        }
      }
    }
  } catch {
    // Ignore unreadable or partially written session map files.
  }

  const nativeContextDir = `${sessionMapPath}.native-context`;
  try {
    if (fs.existsSync(nativeContextDir)) {
      const entries = fs.readdirSync(nativeContextDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile() || entry.name.endsWith('.tmp')) continue;
        try {
          const val = fs.readFileSync(path.join(nativeContextDir, entry.name), 'utf8').trim();
          if (val && !val.startsWith('!')) managed.add(val);
        } catch {
          // Ignore transient read errors on individual binding files.
        }
      }
    }
  } catch {
    // Ignore unreadable native-context directory.
  }

  return managed;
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

export { hasCopilotWorkToolRequests };

export function readCopilotSessionHistory(sessionId, {
  sessionStateRoot = defaultSessionStateRoot(),
  limit = 40,
  maxMessageChars = 3000,
  maxTotalChars = 150000,
  chunkBytes,
  maxScanBytes,
  maxScanMs,
  maxSingleLineBytes,
} = {}) {
  const safeSid = String(sessionId || '').replace(/[^a-zA-Z0-9._-]/g, '');
  if (!safeSid || safeSid === '.' || safeSid === '..') return [];
  const eventsPath = path.join(sessionStateRoot, safeSid, 'events.jsonl');
  const result = readCopilotHistoryTailSync(eventsPath, {
    limit,
    maxMessageChars,
    maxTotalChars,
    ...(chunkBytes !== undefined ? { chunkBytes } : {}),
    ...(maxScanBytes !== undefined ? { maxScanBytes } : {}),
    ...(maxScanMs !== undefined ? { maxScanMs } : {}),
    ...(maxSingleLineBytes !== undefined ? { maxSingleLineBytes } : {}),
  });
  return result.messages;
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
  sessionMapPath = defaultSessionMapPath(),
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
    const hubManagedSids = loadHubManagedSessionIds({ sessionMapPath });
    let dirs = [];
    try {
      dirs = fs.readdirSync(sessionStateRoot, { withFileTypes: true });
    } catch {
      dirs = [];
    }
    for (const dirent of dirs) {
      if (!dirent.isDirectory()) continue;
      const sid = dirent.name;
      if (catalog.archivedSids.has(sid) || catalog.childSids.has(sid) || hubManagedSids.has(sid)) continue;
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

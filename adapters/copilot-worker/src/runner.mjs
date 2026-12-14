// Tri-engine GitHub Copilot runner for Web Agent Hub:
//   1. `acp` (default, zero external deps): `copilot --acp` JSON-RPC 2.0 over stdio
//      with real-time streaming, image blocks, interactive permission relay, and cancel.
//   2. `sdk` (optional, auto-used when engine='sdk' and `@github/copilot-sdk` is installed):
//      full CopilotClient parity with Example-portal (`listModels`, subagent isolation, HITL).
//   3. `cli` (zero-dep fallback): `copilot -p --output-format json --stream on --silent`.
//
// Security guardrails (migrated & hardened from Example-portal):
// - Owner-only by default (`ownerOnly = true`) to protect per-seat ToS & host blast radius
// - Builtin MCPs enabled by default on ownerOnly nodes (`COPILOT_WORKER_DISABLE_BUILTIN_MCPS=1` to opt out);
//   isolated by default on non-ownerOnly shared nodes
// - `--secret-env-vars` strips hub tokens & Azure connection strings from child shell/MCPs
// - Activity lease (3600s base / 3600s cap) + idle timeout (600s) + cancellation

import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { withAbortSignal } from '../../shared/abortable.mjs';
import { azureChildEnvironment } from '../../shared/azureProcess.mjs';
import { headlessGitEnvironment } from '../../shared/gitExec.mjs';
import { githubChildEnvironment } from '../../shared/githubAuth.mjs';
import { TOOL_TRACE_ID_LIMIT } from '../../shared/tool-trace.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import {
  DEFAULT_SOFT_WRAP_UP_MS, DEFAULT_MAX_TURN_TIMEOUT_MS, DEFAULT_LEASE_EXTEND_MS,
  DEFAULT_ACTIVE_GRACE_MS, validateTurnBudgets, retainTurnContext, startTurnLease,
} from './turnLease.mjs';
import { stripVTControlCharacters } from 'node:util';
import { parseSkillFrontmatter } from '../../shared/skillMetadata.mjs';
import {
  isSuperMasterRestrictedLocalEditPolicy,
  isToolAllowedUnderLocalEditPolicy,
  SUPER_MASTER_HUB_ORCHESTRATION_TOOLS,
  isPermissionAllowedUnderLocalEditPolicy,
  isRestrictedToolMode,
  READONLY_EXCLUDED_TOOLS,
  toolPolicyPrompt,
} from '../../shared/policy.mjs';
import {
  estimateRolePrompt, modelPending, normalizeModelId, preflightRoleModel,
  qualifyModel, ROLE_MAX_AI_CREDITS, roleReasoningEffort,
} from './models.mjs';
import { buildCopilotClientOptions, loadCopilotSdk, ROLE_COPILOT_RUNTIME_VERSION } from './sdkLoader.mjs';
import { createAskClientPool } from './ask-client-pool.mjs';
import { BUILTIN_GITHUB_MCP, BUILTIN_MCP_NAMES, resolveAskMcpScope, verifyBuiltinGitHubMcp } from './ask-mcp-scope.mjs';
import { parseCopilotVersion, compareCopilotVersion } from './copilotVersion.mjs';
import { createMcpController, handleSdkMcpEvent, readDisabledMcpServers } from './mcp.mjs';
import { extractToolDetail, sanitizeRelayText } from './sanitize.mjs';
import {
  defaultSessionStateRoot,
  extractModelFromCopilotEvent,
  isSessionBusy,
  readCopilotSessionModel,
} from './sessions.mjs';

export const DEFAULT_TURN_TIMEOUT_MS = 3600 * 1000;
export const DEFAULT_IDLE_TIMEOUT_MS = 600 * 1000;

function configuredTurnTimeoutMs() {
  const raw = process.env.COPILOT_TURN_TIMEOUT_MS;
  if (raw === undefined) return DEFAULT_TURN_TIMEOUT_MS;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 60000 || value > 7200000) {
    throw new RangeError('COPILOT_TURN_TIMEOUT_MS must be a finite duration between 60000 and 7200000 ms');
  }
  return value;
}

const COPILOT_AUTH_ERROR_RE = /authentication required|not authenticated|no authentication|please run [`'"]?copilot login|unauthorized/i;
const COPILOT_RUNTIME_BIN_RE = /(?:^|[\\/])copilot-runtime(?:\.exe)?$/i;
const COPILOT_UNSUPPORTED_ACP_RE = /unsupported mode ['"]?--acp['"]?|only provides the SDK JSON-RPC server/i;
const READONLY_EXCLUDED_TOOL_SET = new Set(READONLY_EXCLUDED_TOOLS.map((t) => String(t).toLowerCase()));
const PRE_TOOL_USE_UNSAFE_RE = /(?:^|[-_.:/])(powershell|pwsh|bash|shell|cmd|exec|execute|terminal|write|edit|create|delete|remove|patch|apply|replace|insert|update|push|merge|upload|send|post|do_action)(?:$|[-_.:/])/i;
const MAX_TELEMETRY_DENIED_ITEMS = 8;
const MAX_TELEMETRY_TOOL_NAME_LEN = 64;
const MAX_TELEMETRY_KIND_LEN = 32;

function sanitizeTelemetryToken(value, maxLen = MAX_TELEMETRY_TOOL_NAME_LEN) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const withoutQuery = raw.split(/[?#]/, 1)[0];
  const cleaned = withoutQuery.replace(/[^a-zA-Z0-9._:-]+/g, '_').replace(/^_+|_+$/g, '');
  return cleaned.slice(0, maxLen);
}

function isPreToolUseUnsafeReadonlyTool(toolName) {
  const lower = String(toolName || '').trim().toLowerCase();
  if (!lower) return false;
  return READONLY_EXCLUDED_TOOL_SET.has(lower) || PRE_TOOL_USE_UNSAFE_RE.test(lower);
}

function extractHookMcpServerPrefix(toolName) {
  const lower = String(toolName || '').trim().toLowerCase();
  if (!lower) return '';
  if (/^(?:github-mcp-server[-_.]|mcp__github-mcp-server__)/.test(lower)) return 'github-mcp-server';
  if (/^(?:githubiq(?:$|[-_.])|mcp__githubiq__)/.test(lower)) return 'githubiq';
  if (/^(?:github[-_.]|mcp__github__)/.test(lower)) return 'github-mcp-server';
  const genericMcp = /^mcp__([^_]+(?:-[^_]+)*)__/.exec(lower);
  return genericMcp ? genericMcp[1] : '';
}

function normalizeScopedMcpServerName(serverName, mcpScopeName = '') {
  const normalized = String(serverName || '').trim().toLowerCase();
  const scope = String(mcpScopeName || '').trim().toLowerCase();
  if (scope === 'github-mcp-server' && normalized === 'github') {
    return 'github-mcp-server';
  }
  return normalized;
}

function isScopedMcpServerMatch(serverName, mcpScopeName = '') {
  const scope = String(mcpScopeName || '').trim().toLowerCase();
  if (!scope) return false;
  const normalized = normalizeScopedMcpServerName(serverName, scope);
  return Boolean(normalized) && normalized === scope;
}

function isReadonlyHookPermissionAllowed(req, { isAsk, mcpScopeName = '' } = {}) {
  const reqToolName = String((req && req.toolName) || '').trim();
  if (!reqToolName) return false;
  if (req && (req.readOnly === false || req.managedApprovalRequired === true || req.requestSandboxBypass === true)) {
    return false;
  }
  const lowerToolName = reqToolName.toLowerCase();
  if (isPreToolUseUnsafeReadonlyTool(lowerToolName)) return false;
  if (isAsk) {
    if (SUPER_MASTER_HUB_ORCHESTRATION_TOOLS.has(lowerToolName)) return false;
    if (req && req.serverName && !isScopedMcpServerMatch(req.serverName, mcpScopeName)) {
      return false;
    }
    const mcpPrefix = extractHookMcpServerPrefix(lowerToolName);
    if (mcpPrefix && !isScopedMcpServerMatch(mcpPrefix, mcpScopeName)) {
      return false;
    }
  }
  const effectiveToolName = (req && req.serverName && !extractHookMcpServerPrefix(lowerToolName))
    ? `${normalizeScopedMcpServerName(req.serverName, mcpScopeName)}-${reqToolName}`
    : reqToolName;
  return isToolAllowedUnderLocalEditPolicy(effectiveToolName, 'readonly') === true;
}

const TELEMETRY_EFFORT_RANK = Object.freeze({ low: 1, medium: 2, high: 3, xhigh: 4, max: 5 });

function createTurnTelemetryTracker(startedAt = Date.now(), { requestedEffort = '' } = {}) {
  const deniedTools = [];
  const deniedToolSet = new Set();
  const deniedKinds = [];
  const deniedKindSet = new Set();
  const normalizedReq = TELEMETRY_EFFORT_RANK[String(requestedEffort || '').trim().toLowerCase()]
    ? String(requestedEffort).trim().toLowerCase()
    : 'auto';
  let effectiveEffort = normalizedReq;
  let effortFallback = false;
  let firstDeltaAt = null;
  let delegatedMaxEffort = '';
  const counts = {
    toolCalls: 0,
    toolSuccesses: 0,
    toolFailures: 0,
    permissionDenials: 0,
    preToolUseDenials: 0,
  };
  return {
    recordDelta(chunk) {
      if (firstDeltaAt === null && String(chunk || '').length > 0) {
        firstDeltaAt = Date.now();
      }
    },
    setEffectiveEffort(effort) {
      const norm = TELEMETRY_EFFORT_RANK[String(effort || '').trim().toLowerCase()]
        ? String(effort).trim().toLowerCase()
        : 'auto';
      if (!effortFallback) effectiveEffort = norm;
    },
    recordEffortFallback() {
      effortFallback = true;
      effectiveEffort = 'auto';
    },
    recordDelegatedEffort(effort) {
      const norm = String(effort || '').trim().toLowerCase();
      if (!TELEMETRY_EFFORT_RANK[norm]) return;
      if (!delegatedMaxEffort || TELEMETRY_EFFORT_RANK[norm] > TELEMETRY_EFFORT_RANK[delegatedMaxEffort]) {
        delegatedMaxEffort = norm;
      }
    },
    recordToolStart(toolName) {
      if (String(toolName || '').trim().toLowerCase() === 'report_intent') return;
      counts.toolCalls += 1;
    },
    recordToolComplete(toolName, success) {
      const failed = success === false;
      if (!failed && String(toolName || '').trim().toLowerCase() === 'report_intent') return;
      if (failed) counts.toolFailures += 1;
      else counts.toolSuccesses += 1;
    },
    recordDenial({ phase, kind, toolName }) {
      counts.permissionDenials += 1;
      if (phase === 'pre_tool_use') counts.preToolUseDenials += 1;
      const safeTool = sanitizeTelemetryToken(toolName, MAX_TELEMETRY_TOOL_NAME_LEN);
      if (safeTool && !deniedToolSet.has(safeTool) && deniedTools.length < MAX_TELEMETRY_DENIED_ITEMS) {
        deniedToolSet.add(safeTool);
        deniedTools.push(safeTool);
      }
      const safeKind = sanitizeTelemetryToken(kind, MAX_TELEMETRY_KIND_LEN);
      if (safeKind && !deniedKindSet.has(safeKind) && deniedKinds.length < MAX_TELEMETRY_DENIED_ITEMS) {
        deniedKindSet.add(safeKind);
        deniedKinds.push(safeKind);
      }
    },
    snapshot() {
      return {
        ttftMs: firstDeltaAt === null ? null : Math.max(0, Math.round(firstDeltaAt - startedAt)),
        durationMs: Math.max(0, Math.round(Date.now() - startedAt)),
        toolCalls: counts.toolCalls,
        toolSuccesses: counts.toolSuccesses,
        toolFailures: counts.toolFailures,
        permissionDenials: counts.permissionDenials,
        preToolUseDenials: counts.preToolUseDenials,
        deniedTools: [...deniedTools],
        deniedKinds: [...deniedKinds],
        requestedEffort: normalizedReq,
        effectiveEffort,
        effortFallback,
        ...(delegatedMaxEffort ? { delegatedMaxEffort } : {}),
      };
    },
  };
}

export function isCopilotAuthError(message) {
  return COPILOT_AUTH_ERROR_RE.test(String(message || ''));
}

export function isCopilotRuntimeBin(copilotBin = '') {
  return COPILOT_RUNTIME_BIN_RE.test(String(copilotBin || '').trim());
}

export function formatCopilotError(rawMessage, copilotBin = 'copilot') {
  const cleaned = sanitizeRelayText(rawMessage, 400);
  if (isCopilotAuthError(cleaned)) {
    const bin = String(copilotBin || 'copilot').trim() || 'copilot';
    const loginCmd = bin === 'copilot' ? 'copilot login' : `& "${bin}" login`;
    return `Copilot CLI 尚未登录认证（${cleaned}）。请在宿主机终端执行一次：${loginCmd}，完成 GitHub OAuth 授权后直接重试对话即可。`;
  }
  if (COPILOT_UNSUPPORTED_ACP_RE.test(cleaned)) {
    const bin = String(copilotBin || 'copilot-runtime').trim() || 'copilot-runtime';
    return `当前 COPILOT_CLI_BIN（${bin}）指向仅支持 SDK 模式的 copilot-runtime，不支持 --acp（${cleaned}）。请使用默认 SDK 引擎并确认已安装 @github/copilot-sdk，或将 COPILOT_CLI_BIN 指向完整版 copilot CLI。`;
  }
  return cleaned;
}

export function checkCopilotCliAuth({
  env = process.env,
  configDir = '',
  homeDir = os.homedir(),
} = {}) {
  if (env && (env.COPILOT_GITHUB_TOKEN || env.GH_TOKEN || env.GITHUB_TOKEN)) {
    return { ok: true, source: 'env' };
  }
  const baseDir = configDir ? String(configDir) : path.join(homeDir, '.copilot');
  const configPath = path.join(baseDir, 'config.json');
  try {
    const raw = fs.readFileSync(configPath, 'utf8');
    const parsed = JSON.parse(raw);
    const users = Array.isArray(parsed && parsed.loggedInUsers)
      ? parsed.loggedInUsers
      : (Array.isArray(parsed && parsed.logged_in_users) ? parsed.logged_in_users : []);
    if (users.length > 0 || (parsed && (parsed.lastLoggedInUser || parsed.last_logged_in_user))) {
      return { ok: true, source: 'config', configPath, usersCount: Math.max(users.length, 1) };
    }
  } catch {
    // Missing or unreadable config.json means no persisted Copilot CLI login
  }
  return { ok: false, source: 'none', configPath };
}

const SECRET_ENV_VAR_LIST = [
  'COPILOT_HUB_HOST_TOKEN',
  'DSH_HUB_HOST_TOKEN',
  'WEB_AGENT_HUB_HOST_TOKEN',
  'HUB_SESSION_SECRET',
  'HUB_STORAGE_CONNECTION_STRING',
  'WEB_PUBSUB_CONNECTION_STRING',
].join(',');

function buildBaseCopilotArgs({
  model = '',
  disableBuiltinMcps = true,
  configDir = '',
  extraArgs = [],
} = {}) {
  const args = [];
  if (disableBuiltinMcps) {
    args.push('--disable-builtin-mcps');
  }
  if (configDir) {
    args.push('--config-dir', String(configDir));
  }
  const safeModel = normalizeModelId(model);
  if (safeModel) {
    args.push('--model', safeModel);
  }
  args.push('--secret-env-vars', SECRET_ENV_VAR_LIST);
  for (const a of extraArgs || []) {
    if (typeof a === 'string' && a) args.push(a);
  }
  return args;
}

function expandHomeDir(rawPath, homeDir = os.homedir()) {
  const s = String(rawPath || '').trim();
  if (!s) return '';
  if (s === '~') return homeDir;
  if (s.startsWith('~/') || s.startsWith('~\\')) {
    return path.join(homeDir, s.slice(2));
  }
  return s;
}

/**
 * Resolves skill directories to pass into `@github/copilot-sdk` session options.
 * Includes `<configDir>/skills` (if configured), `~/.copilot/skills`, `~/.agents/skills`, and any
 * extra directories from `COPILOT_WORKER_SKILL_DIRS` (delimited by `path.delimiter`).
 */
export function resolveSkillDirectories({
  skillDirectories = null,
  skillDirs = '',
  configDir = '',
  homeDir = os.homedir(),
  existsSync = fs.existsSync,
} = {}) {
  const candidates = [];
  if (Array.isArray(skillDirectories) && skillDirectories.length > 0) {
    for (const dir of skillDirectories) {
      const expanded = expandHomeDir(dir, homeDir);
      if (expanded) candidates.push(path.resolve(expanded));
    }
  } else {
    if (configDir) {
      candidates.push(path.resolve(expandHomeDir(configDir, homeDir), 'skills'));
    }
    candidates.push(path.resolve(homeDir, '.copilot', 'skills'));
    candidates.push(path.resolve(homeDir, '.agents', 'skills'));
  }

  if (typeof skillDirs === 'string' && skillDirs.trim()) {
    for (const part of skillDirs.split(path.delimiter)) {
      const expanded = expandHomeDir(part, homeDir);
      if (expanded) candidates.push(path.resolve(expanded));
    }
  }

  const seen = new Set();
  const out = [];
  for (const dir of candidates) {
    let canonical = dir;
    try { canonical = fs.realpathSync(dir); } catch { /* Optional directory may not exist. */ }
    const key = process.platform === 'win32' ? canonical.toLowerCase() : canonical;
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      if (existsSync(dir)) out.push(dir);
    } catch {
      // ignore unreadable paths
    }
  }
  return out;
}

export function scanSkillBudget({
  skillDirectories = [],
  extraSkillDirectories = [],
  budgetChars = 15000,
} = {}) {
  if (!Number.isFinite(budgetChars) || budgetChars < 0) {
    throw new RangeError('budgetChars must be a non-negative finite number');
  }
  const skills = [];
  const errors = [];
  const visited = new Set();
  const visit = (dir) => {
    try {
      const canonical = fs.realpathSync(dir);
      const key = process.platform === 'win32' ? canonical.toLowerCase() : canonical;
      if (visited.has(key)) return;
      visited.add(key);
      const entries = fs.readdirSync(canonical, { withFileTypes: true })
        .sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        const file = path.join(canonical, entry.name);
        if (entry.isDirectory() || (entry.isSymbolicLink() && fs.statSync(file).isDirectory())) {
          visit(file);
        } else if (entry.name === 'SKILL.md') {
          const meta = parseSkillFrontmatter(fs.readFileSync(file, 'utf8'));
          if (!meta.name || !meta.description) {
            errors.push({ path: file, code: 'INVALID_SKILL_FRONTMATTER' });
          } else {
            skills.push({ ...meta, path: file });
          }
        }
      }
    } catch (err) {
      errors.push({ path: dir, code: err.code || 'SKILL_SCAN_FAILED' });
    }
  };
  for (const dir of [...skillDirectories, ...extraSkillDirectories]) visit(path.resolve(dir));
  const byName = new Map();
  let descriptionChars = 0;
  for (const skill of skills) {
    descriptionChars += skill.description.length;
    const matches = byName.get(skill.name) || [];
    matches.push(skill);
    byName.set(skill.name, matches);
  }
  const duplicates = [];
  let deduplicatedDescriptionChars = 0;
  for (const [name, matches] of byName) {
    deduplicatedDescriptionChars += matches[0].description.length;
    if (matches.length > 1) duplicates.push({ name, count: matches.length, paths: matches.map((skill) => skill.path) });
  }
  return {
    totalSkills: skills.length,
    uniqueSkills: byName.size,
    duplicates,
    descriptionChars,
    deduplicatedDescriptionChars,
    budgetChars,
    exceeded: descriptionChars > budgetChars,
    errors,
  };
}

/**
 * Loads MCP server definitions for ACP `session/new` and `session/load`.
 * When `disableBuiltinMcps` is true (default), returns `[]` to preserve MCP isolation.
 * When `disableBuiltinMcps` is false, reads `<configDir || ~/.copilot>/mcp-config.json`
 * (respecting `disabledMcpServers` in `settings.json`) and formats entries per ACP v1 schema.
 */
export function loadAcpMcpServers({
  disableBuiltinMcps = true,
  configDir = '',
  homeDir = os.homedir(),
  mcpServers = null,
} = {}) {
  if (Array.isArray(mcpServers)) return mcpServers;
  if (disableBuiltinMcps) return [];

  const baseDir = configDir ? path.resolve(expandHomeDir(configDir, homeDir)) : path.join(homeDir, '.copilot');
  const disabledSet = new Set();
  try {
    const settingsRaw = fs.readFileSync(path.join(baseDir, 'settings.json'), 'utf8');
    const settings = JSON.parse(settingsRaw);
    if (Array.isArray(settings && settings.disabledMcpServers)) {
      for (const name of settings.disabledMcpServers) {
        if (typeof name === 'string' && name.trim()) disabledSet.add(name.trim());
      }
    }
  } catch {
    // optional settings.json
  }

  let parsed = null;
  try {
    const raw = fs.readFileSync(path.join(baseDir, 'mcp-config.json'), 'utf8');
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }

  const serversObj = parsed && typeof parsed.mcpServers === 'object' && parsed.mcpServers ? parsed.mcpServers : {};
  const result = [];
  for (const [name, cfg] of Object.entries(serversObj)) {
    if (!name || !cfg || typeof cfg !== 'object') continue;
    if (cfg.disabled === true || disabledSet.has(name)) continue;

    if (typeof cfg.command === 'string' && cfg.command.trim()) {
      const envEntries = cfg.env && typeof cfg.env === 'object'
        ? Object.entries(cfg.env).map(([k, v]) => ({ name: String(k), value: String(v ?? '') }))
        : [];
      result.push({
        name,
        command: cfg.command.trim(),
        args: Array.isArray(cfg.args) ? cfg.args.map((a) => String(a)) : [],
        env: envEntries,
      });
    } else if (typeof cfg.url === 'string' && cfg.url.trim()) {
      const rawType = String(cfg.type || '').toLowerCase();
      const transportType = rawType === 'sse' ? 'sse' : 'http';
      const headerEntries = cfg.headers && typeof cfg.headers === 'object'
        ? Object.entries(cfg.headers).map(([k, v]) => ({ name: String(k), value: String(v ?? '') }))
        : [];
      result.push({
        type: transportType,
        name,
        url: cfg.url.trim(),
        headers: headerEntries,
      });
    }
  }
  return result;
}

/**
 * Maps Web Agent Hub approval outcome (`allowed-once` | `rejected` | `cancelled`)
 * to an ACP `session/request_permission` response payload.
 */
export function buildAcpPermissionResponse(options, outcome) {
  const list = Array.isArray(options) ? options : [];
  if (outcome === 'allowed-once') {
    const allowOpt = list.find((o) => o && o.kind === 'allow_once')
      || list.find((o) => o && o.kind === 'allow_always');
    if (allowOpt && allowOpt.optionId) {
      return { outcome: { outcome: 'selected', optionId: allowOpt.optionId } };
    }
  }
  if (outcome === 'rejected') {
    const rejectOpt = list.find((o) => o && o.kind === 'reject_once')
      || list.find((o) => o && o.kind === 'reject_always');
    if (rejectOpt && rejectOpt.optionId) {
      return { outcome: { outcome: 'selected', optionId: rejectOpt.optionId } };
    }
  }
  return { outcome: { outcome: 'cancelled' } };
}

export function extractAcpModel(payload) {
  if (!payload || typeof payload !== 'object') return '';
  const direct = payload.currentModelId || payload.modelId || payload.model;
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  if (payload.models && typeof payload.models === 'object') {
    const cur = payload.models.currentModelId || payload.models.currentModel || payload.models.model;
    if (typeof cur === 'string' && cur.trim()) return cur.trim();
  }
  if (Array.isArray(payload.configOptions)) {
    for (const opt of payload.configOptions) {
      if (!opt || typeof opt !== 'object') continue;
      if (opt.id === 'model' || opt.category === 'model') {
        const val = opt.currentValue || opt.value;
        if (typeof val === 'string' && val.trim()) return val.trim();
      }
    }
  }
  return '';
}

const MAX_ACTIVE_TOOLS = 128;

function getToolCallId(data) {
  const id = data.toolCallId || data.callId || data.id;
  return typeof id === 'string' && id.length <= 256 ? id : '';
}

/**
 * Parses one line from `copilot -p --output-format json --stream on` (JSONL)
 * and emits deltas/tools while isolating subagent events (`agentId`).
 */
export function processCopilotJsonlEvent(ev, state, { onDelta, onReset, onTool }) {
  if (!ev || typeof ev !== 'object' || ev.checkpoint === true) return;
  const etype = String(ev.type || '');
  const data = ev.data && typeof ev.data === 'object' ? ev.data : ev;
  const agentId = String(ev.agentId || ev.agent_id || '').trim();

  if (etype === 'subagent.started' || etype === 'subagent.completed' || etype === 'subagent.failed') {
    const label = String(data.agentDisplayName || data.agentName || 'subagent');
    const stage = etype === 'subagent.started' ? '子代理启动' : etype === 'subagent.failed' ? '子代理失败' : '子代理完成';
    onTool(`${stage}：${sanitizeRelayText(label, 60)}`);
    return;
  }

  // Isolate subagent text from main assistant bubble (Example-portal lesson)
  if (agentId) return;

  const evModel = extractModelFromCopilotEvent(ev);
  if (evModel && (evModel !== 'auto' || !state.observedModel)) {
    state.observedModel = evModel;
  }

  const archiveTransition = () => {
    const text = state.fullText.trim();
    if (text) {
      state.lastTransitionText = state.fullText;
      onTool(sanitizeRelayText(text, 400));
    }
    if (state.fullText) {
      state.fullText = '';
      onReset?.();
    }
  };
  if (etype === 'assistant.message_delta') {
    const chunk = String(data.deltaContent || data.delta || data.text || '');
    const msgId = String(data.messageId || '');
    if (chunk) {
      if (msgId) state.streamedMsgIds.add(msgId);
      state.fullText += chunk;
      onDelta(chunk);
    }
  } else if (etype === 'assistant.message') {
    const msgId = String(data.messageId || '');
    const text = String(data.content || data.text || '');
    const normText = text.trim();
    const alreadyAtTail = Boolean(normText && state.fullText.trimEnd().endsWith(normText));
    if (Array.isArray(data.toolRequests) && data.toolRequests.length > 0) {
      state.sawToolRound = true;
      if (msgId && !state.fullText && state.streamedMsgIds.has(msgId)) return;
      if (normText) state.fullText = text;
      if (msgId) state.streamedMsgIds.add(msgId);
      archiveTransition();
      return;
    }
    if (text && (!msgId || !state.streamedMsgIds.has(msgId)) && !alreadyAtTail) {
      if (msgId) state.streamedMsgIds.add(msgId);
      const prefix = state.fullText && !state.fullText.endsWith('\n\n') ? '\n\n' : '';
      state.fullText += prefix + text;
      onDelta(prefix + text);
    }
  } else if (etype === 'assistant.intent') {
    const intent = sanitizeRelayText(data.intent || data.text || '', 120);
    if (intent) onTool(intent);
  } else if (etype === 'assistant.turn_start') {
    archiveTransition();
    onTool('正在思考并规划下一步…');
  } else if (etype === 'assistant.reasoning_delta' || etype === 'assistant.reasoning') {
    const now = Date.now();
    if (!state.lastReasoningHintAt || now - state.lastReasoningHintAt > 2500) {
      state.lastReasoningHintAt = now;
      onTool('正在深度思考…');
    }
  } else if (etype === 'tool.execution_start') {
    state.sawToolRound = true;
    archiveTransition();
    const rawName = String(data.toolName || data.name || '');
    const toolName = sanitizeRelayText(rawName, 80);
    const detail = extractToolDetail(rawName || 'tool', data.arguments);
    const label = detail ? `正在调用 ${toolName || 'tool'}：${detail}` : `正在调用 ${toolName || 'tool'}…`;
    const id = getToolCallId(data === ev ? { toolCallId: data.toolCallId, callId: data.callId } : data);
    if (id) {
      const active = state.activeTools ??= new Map();
      if (!active.has(id) && active.size >= MAX_ACTIVE_TOOLS) active.delete(active.keys().next().value);
      active.set(id, { toolName, detail, label });
    }
    const traceId = getToolCallId({ toolCallId: data.toolCallId, callId: data.callId });
    onTool(label, { id: traceId, phase: 'start', name: toolName, at: ev.timestamp });
    if (rawName === 'task_complete' && data.arguments && data.arguments.summary) {
      state.taskCompleteSummary = String(data.arguments.summary).trim();
    }
  } else if (etype === 'tool.execution_complete') {
    const id = getToolCallId(data === ev ? { toolCallId: data.toolCallId, callId: data.callId } : data);
    const active = state.activeTools;
    const toolName = sanitizeRelayText(String(data.toolName || data.name || ''), 80) || active?.get(id)?.toolName || '';
    active?.delete(id);
    const failed = data.success === false;
    const traceId = getToolCallId({ toolCallId: data.toolCallId, callId: data.callId });
    const lifecycle = { id: traceId, phase: 'finish', name: toolName, at: ev.timestamp, success: data.success };
    if (!failed && toolName === 'report_intent') {
      const pending = active?.values().next().value;
      onTool(pending?.label || '正在思考并规划下一步…', lifecycle);
    } else if (failed || toolName || id) {
      const completion = failed ? (toolName ? `${toolName} 执行失败` : '工具执行失败') : `${toolName || '工具'} 完成`;
      if (active?.size) {
        const names = [...new Set(Array.from(active.values(), (tool) => tool.toolName || 'tool'))];
        const shown = names.slice(0, 3).join('、') + (names.length > 3 ? '…' : '');
        onTool(`${completion}（其余 ${active.size} 项仍在运行：${shown}）…`, lifecycle);
      } else {
        onTool(`${completion}，${failed ? '正在调整方案' : '正在分析结果'}…`, lifecycle);
      }
    } else {
      onTool('工具执行结束，正在分析结果…', lifecycle);
    }
  } else if (etype === 'session.task_complete') {
    const summary = String(data.summary || '').trim();
    if (summary) state.taskCompleteSummary = summary;
  } else if (etype === 'session.error') {
    const msg = sanitizeRelayText(data.message || data.error || 'Copilot session error', 400);
    state.errors.push(msg);
  } else if (etype === 'abort' || etype === 'session.idle') {
    state.activeTools?.clear();
    if (etype === 'abort' || data.aborted === true) {
      state.errors.push(sanitizeRelayText(data.reason || 'Copilot turn aborted', 400));
    }
  } else if (etype === 'session.autopilot_stopped' && ['aborted', 'error', 'background_timeout'].includes(data.reason)) {
    state.errors.push(`Copilot turn ${data.reason}`);
  }
}

function finalizeCopilotText(state, { onDelta, onReset }) {
  state.activeTools?.clear();
  if (!state.fullText.trim() && state.lastTransitionText) {
    if (state.fullText) onReset?.();
    state.fullText = state.lastTransitionText;
    onDelta(state.fullText);
  } else if (state.taskCompleteSummary && (!state.sawToolRound || !state.fullText.trim())
    && !state.fullText.includes(state.taskCompleteSummary)) {
    const prefix = state.fullText.trim() ? '\n\n' : '';
    state.fullText += prefix + state.taskCompleteSummary;
    onDelta(prefix + state.taskCompleteSummary);
  }
}

export function resolveDisableBuiltinMcps({ ownerOnly = true, env = process.env } = {}) {
  const raw = env && env.COPILOT_WORKER_DISABLE_BUILTIN_MCPS !== undefined
    ? String(env.COPILOT_WORKER_DISABLE_BUILTIN_MCPS).trim().toLowerCase()
    : '';
  if (raw === '1' || raw === 'true') return true;
  if (raw === '0' || raw === 'false') return false;
  return !ownerOnly;
}

/**
 * Resolves the latest installed Copilot CLI/runtime binary on Windows when
 * `COPILOT_CLI_BIN` is not explicitly configured, aligning with Copilot Desktop App
 * so OAuth token caches under `~/.copilot/mcp-oauth-config/` stay compatible.
 */
export function resolveLatestCopilotBin({
  explicitBin = '',
  env = process.env,
  platform = process.platform,
  homeDir = os.homedir(),
  readdirSync = fs.readdirSync,
  existsSync = fs.existsSync,
} = {}) {
  const direct = String(explicitBin || '').trim();
  if (direct) return direct;
  const fromEnv = env && env.COPILOT_CLI_BIN ? String(env.COPILOT_CLI_BIN).trim() : '';
  if (fromEnv) return fromEnv;

  if (platform === 'win32') {
    const localAppData = (env && env.LOCALAPPDATA)
      || (homeDir ? path.join(homeDir, 'AppData', 'Local') : '');
    if (localAppData) {
      const roots = [
        {
          dir: path.join(localAppData, 'copilot', 'pkg', 'win32-x64'),
          relPath: ['prebuilds', 'win32-x64', 'copilot-runtime.exe'],
          priority: 2,
        },
        {
          dir: path.join(localAppData, 'copilot-sdk', 'cli'),
          relPath: ['copilot.exe'],
          priority: 1,
        },
      ];
      const candidates = [];
      for (const source of roots) {
        let entries = [];
        try {
          entries = readdirSync(source.dir);
        } catch {
          continue;
        }
        for (const entry of entries) {
          const name = typeof entry === 'string' ? entry : (entry && entry.name ? String(entry.name) : '');
          const parsed = parseCopilotVersion(name);
          if (!parsed) continue;
          const exePath = path.join(source.dir, name, ...source.relPath);
          try {
            if (existsSync(exePath)) {
              candidates.push({ ...parsed, priority: source.priority, exePath });
            }
          } catch {
            // ignore unreadable paths
          }
        }
      }
      if (candidates.length > 0) {
        candidates.sort((a, b) => {
          const cmp = compareCopilotVersion(b, a);
          if (cmp !== 0) return cmp;
          return b.priority - a.priority;
        });
        return candidates[0].exePath;
      }
    }
  }
  return 'copilot';
}

export function createCopilotRunner({
  copilotBin = resolveLatestCopilotBin({ env: process.env }),
  engine = process.env.COPILOT_WORKER_ENGINE || 'sdk', // 'sdk' (default, auto-fallback to 'acp') | 'acp' | 'cli'
  ownerOnly = process.env.COPILOT_WORKER_OWNER_ONLY !== '0',
  disableBuiltinMcps = resolveDisableBuiltinMcps({ ownerOnly, env: process.env }),
  configDir = process.env.COPILOT_WORKER_CONFIG_DIR || '',
  skillDirs = process.env.COPILOT_WORKER_SKILL_DIRS || '',
  skillDirectories = null,
  mcpServers = null,
  defaultModel = process.env.COPILOT_WORKER_DEFAULT_MODEL || '',
  sessionMapPath = process.env.COPILOT_WORKER_SESSION_MAP_PATH || path.join(os.homedir(), '.copilot', 'web-agent-hub-session-map.json'),
  sessionStateRoot = defaultSessionStateRoot(),
  turnTimeoutMs = configuredTurnTimeoutMs(),
  idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
  softWrapUpMs = Number(process.env.COPILOT_WORKER_SOFT_WRAP_UP_MS ?? DEFAULT_SOFT_WRAP_UP_MS),
  maxTurnTimeoutMs = Number(process.env.COPILOT_WORKER_MAX_TURN_TIMEOUT_MS ?? DEFAULT_MAX_TURN_TIMEOUT_MS),
  leaseExtendMs = DEFAULT_LEASE_EXTEND_MS,
  activeGraceMs = DEFAULT_ACTIVE_GRACE_MS,
  startupRetryDelayMs = 1500,
  startupMaxRetries = 1,
  startupTimeoutMs = 0,
  spawnImpl = spawn,
  sdkLoader = null,
  logger = console,
} = {}) {
  const safeStartupRetryDelayMs = Number.isFinite(Number(startupRetryDelayMs))
    ? Math.max(0, Math.floor(Number(startupRetryDelayMs)))
    : 1500;
  const safeStartupMaxRetries = Number.isFinite(Number(startupMaxRetries))
    ? Math.max(0, Math.min(3, Math.floor(Number(startupMaxRetries))))
    : 1;
  const safeStartupTimeoutMs = Number.isFinite(Number(startupTimeoutMs)) && Number(startupTimeoutMs) > 0
    ? Math.floor(Number(startupTimeoutMs))
    : 0;
  validateTurnBudgets({ turnTimeoutMs, idleTimeoutMs, softWrapUpMs, maxTurnTimeoutMs, leaseExtendMs, activeGraceMs });
  maxTurnTimeoutMs = Math.max(turnTimeoutMs, maxTurnTimeoutMs);
  const leaseBudgets = { turnTimeoutMs, maxTurnTimeoutMs, leaseExtendMs, activeGraceMs, idleTimeoutMs };
  const sessionMap = new Map(); // hubSessionId -> copilotSessionId
  if (sessionMapPath) {
    try {
      const raw = JSON.parse(fs.readFileSync(sessionMapPath, 'utf8'));
      if (raw && typeof raw === 'object') {
        for (const [k, v] of Object.entries(raw)) {
          if (k && typeof v === 'string' && v) sessionMap.set(k, v);
        }
      }
    } catch {
      // first run or unreadable file
    }
  }
  const persistSessionId = (hubSid, copilotSid) => {
    if (!hubSid || !copilotSid) return;
    const prev = sessionMap.get(hubSid);
    sessionMap.set(hubSid, String(copilotSid));
    if (prev === String(copilotSid) || !sessionMapPath) return;
    try {
      fs.mkdirSync(path.dirname(sessionMapPath), { recursive: true });
      const obj = Object.fromEntries(sessionMap.entries());
      const tmp = `${sessionMapPath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
      fs.renameSync(tmp, sessionMapPath);
    } catch (err) {
      logger.warn('[copilot-worker] failed to persist session map:', err && err.message ? err.message : err);
    }
  };
  const nativeBindingPath = (runnerKey) => path.join(`${sessionMapPath}.native-context`, createHash('sha256').update(runnerKey).digest('hex'));
  const blockedNativeBindings = new Set();
  const readNativeBinding = (runnerKey) => {
    if (blockedNativeBindings.has(runnerKey)) return '!checkpoint';
    if (!sessionMapPath) return '';
    try {
      return fs.readFileSync(nativeBindingPath(runnerKey), 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return '';
      throw error;
    }
  };
  const writeNativeBinding = (runnerKey, value) => {
    if (value === '!checkpoint') blockedNativeBindings.add(runnerKey);
    if (!sessionMapPath) return false;
    const file = nativeBindingPath(runnerKey);
    const temp = `${file}.${randomUUID()}.tmp`;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(temp, value, 'utf8');
      fs.renameSync(temp, file);
      return true;
    } catch (error) {
      logger.warn('[copilot-worker] failed to persist native context binding:', error.message);
      try { fs.rmSync(temp, { force: true }); } catch (cleanupError) {
        logger.warn('[copilot-worker] failed to remove temporary native binding:', cleanupError.message);
      }
      return false;
    }
  };
  const activeSdkSessions = new Map(); // runner/queue key -> live CopilotSession (native steer & live MCP RPC)
  const activeSdkSteers = new Map();
  let skillBudgetInfo = null;
  const mcpController = createMcpController({
    sdkLoader,
    copilotBin,
    configDir,
    disableBuiltinMcps,
    buildCliArgs: buildBaseCopilotArgs,
    sessionMap,
    activeSdkSessions,
    logger,
  });

  const taskEnvironment = ({ azureConfigDir, githubConfigDir }) => {
    let env = azureConfigDir ? azureChildEnvironment(azureConfigDir) : { ...process.env };
    if (githubConfigDir) {
      const engineToken = ['COPILOT_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN'].map((name) =>
        env[Object.keys(env).find((key) => key.toUpperCase() === name)]).find(Boolean);
      env = githubChildEnvironment(githubConfigDir, env);
      if (engineToken) {
        for (const key of Object.keys(env)) if (key.toUpperCase() === 'COPILOT_GITHUB_TOKEN') delete env[key];
        env.COPILOT_GITHUB_TOKEN = engineToken;
      }
    }
    return headlessGitEnvironment(env);
  };

  async function runViaAcp({
    sessionId,
    externalSessionId,
    prompt,
    systemPrompt = '',
    attachments,
    model,
    workspaceDir,
    azureConfigDir,
    githubConfigDir,
    signal,
    onDelta,
    onTool,
    onApproval,
    interactiveWrap,
  }) {
    const args = ['--acp', ...buildBaseCopilotArgs({ model: model || defaultModel, disableBuiltinMcps, configDir })];
    const childEnv = (azureConfigDir || githubConfigDir || process.platform === 'win32')
      ? taskEnvironment({ azureConfigDir, githubConfigDir })
      : undefined;
    const child = spawnImpl(copilotBin, args, {
      cwd: workspaceDir,
      ...(childEnv ? { env: childEnv } : {}),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let reqSeq = 1;
    const pending = new Map();
    let childClosed = false;
    let childCloseError = null;
    let fullText = '';
    let stderrText = '';
    let acpSessionId = externalSessionId || sessionMap.get(sessionId) || '';
    let observedModel = '';
    const recordModel = (candidate) => {
      const m = extractAcpModel(candidate);
      if (m && (m !== 'auto' || !observedModel)) {
        observedModel = m;
      }
    };
    let lastActivity = Date.now();
    let awaitingApprovalCount = 0;
    // ACP `session/load` replays all prior turns via `session/update` (`agent_message_chunk`).
    // Ignore replayed chunks until `session/prompt` actually starts!
    let acceptingPromptOutput = false;
    let sawToolSinceLastText = false;
    let lastAcpThoughtHintAt = 0;
    const acpToolNames = new Map();

    if (typeof onTool === 'function') onTool('正在启动 Copilot CLI…');

    const writeJson = (obj) => {
      if (!child.stdin || child.stdin.destroyed) return;
      child.stdin.write(`${JSON.stringify(obj)}\n`);
    };

    const callRpc = (method, params) =>
      new Promise((resolve, reject) => {
        if (childClosed) {
          reject(childCloseError || new Error('copilot --acp 已退出'));
          return;
        }
        if (signal && signal.aborted) {
          reject(new Error('已取消执行'));
          return;
        }
        const id = reqSeq++;
        pending.set(id, { resolve, reject, method });
        writeJson({ jsonrpc: '2.0', id, method, params });
      });

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      lastActivity = Date.now();
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }

      // Response to our request
      if (msg.id !== undefined && !msg.method && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) {
          entry.reject(new Error(formatCopilotError(msg.error.message || JSON.stringify(msg.error), copilotBin)));
        } else {
          entry.resolve(msg.result);
        }
        return;
      }

      // Server -> client request: interactive tool permission
      if (msg.id !== undefined && msg.method === 'session/request_permission') {
        const params = msg.params || {};
        const toolCall = params.toolCall || {};
        const toolName = String(toolCall.title || toolCall.kind || toolCall.toolCallId || 'tool');
        const summary = extractToolDetail(toolName, toolCall.rawInput || toolCall.content, toolName);
        awaitingApprovalCount += 1;
        Promise.resolve().then(() => interactiveWrap?.denyTool(toolName)
          ? 'rejected' : onApproval ? onApproval({ toolName, summary }) : 'rejected')
          .then((outcome) => {
            writeJson({
              jsonrpc: '2.0',
              id: msg.id,
              result: buildAcpPermissionResponse(params.options, outcome),
            });
          })
          .catch(() => {
            writeJson({
              jsonrpc: '2.0',
              id: msg.id,
              result: { outcome: { outcome: 'cancelled' } },
            });
          })
          .finally(() => {
            awaitingApprovalCount -= 1;
            lastActivity = Date.now();
          });
        return;
      }

      // Server -> client notification: streaming updates
      if (msg.method === 'session/update' && msg.params && msg.params.update) {
        const u = msg.params.update;
        recordModel(u);
        if (!acceptingPromptOutput) return;
        const kind = String(u.sessionUpdate || '');
        if (kind === 'agent_message_chunk' && u.content && u.content.type === 'text' && u.content.text) {
          const prefix = sawToolSinceLastText && fullText && !fullText.endsWith('\n\n') ? '\n\n' : '';
          sawToolSinceLastText = false;
          fullText += prefix + u.content.text;
          onDelta(prefix + u.content.text);
        } else if (kind === 'agent_thought_chunk') {
          const now = Date.now();
          if (now - lastAcpThoughtHintAt > 2500) {
            lastAcpThoughtHintAt = now;
            onTool('正在深度思考…');
          }
        } else if (kind === 'tool_call' || kind === 'tool_call_update') {
          sawToolSinceLastText = true;
          const title = sanitizeRelayText(u.title || u.kind || '工具', 120);
          const status = String(u.status || '').toLowerCase();
          if (title) {
            const id = getToolCallId({ toolCallId: u.toolCallId });
            const candidate = u.kind === 'think' ? 'report_intent' : u.name || u.kind;
            const name = typeof candidate === 'string' && /^[\w.:-]{1,80}$/.test(candidate)
              ? candidate : acpToolNames.get(id);
            if (id && name && (acpToolNames.has(id) || acpToolNames.size < TOOL_TRACE_ID_LIMIT)) acpToolNames.set(id, name);
            const terminal = status === 'completed' || status === 'failed';
            const lifecycle = terminal || status === 'in_progress'
              ? { id, phase: terminal ? 'finish' : 'start', name,
                ...(terminal ? { success: status === 'completed' } : {}) } : undefined;
            if (status === 'completed') onTool(`${title} 完成，正在分析结果…`, lifecycle);
            else if (status === 'failed') onTool(`${title} 执行失败，正在调整…`, lifecycle);
            else onTool(`正在调用 ${title}…`, lifecycle);
          }
        }
      }
    });

    child.stderr.on('data', (chunk) => {
      stderrText = stripVTControlCharacters(stderrText + chunk.toString('utf8'));
      if (stderrText.length > 4000) stderrText = stderrText.slice(-4000);
    });

    const killChild = () => {
      try {
        if (acpSessionId) {
          writeJson({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: acpSessionId } });
        }
      } catch {}
      try { child.kill(); } catch {}
    };

    let terminatedReason = '';
    const rejectPending = (err) => {
      for (const entry of pending.values()) {
        entry.reject(err);
      }
      pending.clear();
    };

    const onAbort = () => {
      terminatedReason = '已取消执行';
      rejectPending(retainTurnContext(new Error(terminatedReason), fullText, acpSessionId));
      killChild();
    };
    if (signal) {
      if (signal.aborted) {
        killChild();
        rl.close();
        throw retainTurnContext(new Error('已取消执行'), fullText, acpSessionId);
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const stopLease = startTurnLease({
      ...leaseBudgets, logger, label: 'Copilot ACP',
      getLastActivity: () => lastActivity,
      isAwaitingApproval: () => awaitingApprovalCount > 0,
      onTimeout: (err) => {
        terminatedReason = err.message;
        rejectPending(retainTurnContext(err, fullText, acpSessionId));
        killChild();
      },
    });

    child.on('error', (err) => {
      childClosed = true;
      childCloseError = new Error(sanitizeRelayText(`copilot --acp 启动失败: ${err && err.message ? err.message : err}`, 400));
      rejectPending(childCloseError);
    });

    // Use `close` instead of `exit` so stdout/stderr finish flushing before pending RPCs reject.
    child.on('close', (code, exitSignal) => {
      childClosed = true;
      const reason = terminatedReason
        || stderrText.trim()
        || (exitSignal
          ? `copilot --acp 被信号中断 (${exitSignal})`
          : `copilot --acp 异常退出 (code ${code ?? 'unknown'})`);
      childCloseError = new Error(formatCopilotError(reason, copilotBin));
      if (pending.size === 0) return;
      rejectPending(childCloseError);
    });

    try {
      await callRpc('initialize', {
        protocolVersion: 1,
        clientCapabilities: {},
      });

      const acpMcpServers = loadAcpMcpServers({ disableBuiltinMcps, configDir, mcpServers });

      if (acpSessionId) {
        if (typeof onTool === 'function') onTool('正在加载会话上下文…');
        try {
          const loaded = await callRpc('session/load', { sessionId: acpSessionId, cwd: workspaceDir, mcpServers: acpMcpServers });
          recordModel(loaded);
        } catch (err) {
          if (terminatedReason || childClosed || signal?.aborted || err?.timedOut
            || isCopilotAuthError(err?.message)) throw err;
          const created = await callRpc('session/new', { cwd: workspaceDir, mcpServers: acpMcpServers });
          acpSessionId = created && created.sessionId ? String(created.sessionId) : '';
          recordModel(created);
        }
      } else {
        if (typeof onTool === 'function') onTool('正在创建 Copilot 会话…');
        const created = await callRpc('session/new', { cwd: workspaceDir, mcpServers: acpMcpServers });
        acpSessionId = created && created.sessionId ? String(created.sessionId) : '';
        recordModel(created);
      }

      if (acpSessionId) {
        persistSessionId(sessionId, acpSessionId);
      }

      // Build ACP prompt content blocks (text + inline images if supported)
      const acpSys = [
        typeof systemPrompt === 'string' ? systemPrompt.trim() : '',
        interactiveWrap?.instructions,
      ].filter(Boolean).join('\n\n');
      const acpPromptText = acpSys ? `${acpSys}\n\n[人类当前提问]\n${String(prompt || '')}` : String(prompt || '');
      const promptBlocks = [{ type: 'text', text: acpPromptText }];
      for (const att of attachments || []) {
        if (att && att.data && att.mime && String(att.mime).startsWith('image/')) {
          promptBlocks.push({
            type: 'image',
            mimeType: att.mime,
            data: Buffer.isBuffer(att.data) ? att.data.toString('base64') : String(att.data),
          });
        }
      }

      if (typeof onTool === 'function') onTool('正在思考…');
      acceptingPromptOutput = true;
      interactiveWrap?.start({ supportsQueuePressure: false });
      const promptRes = await callRpc('session/prompt', {
        sessionId: acpSessionId,
        prompt: promptBlocks,
      });
      interactiveWrap?.stop();
      recordModel(promptRes);
      if (['cancelled', 'canceled', 'aborted', 'error'].includes(promptRes && promptRes.stopReason)) {
        throw new Error(`Copilot ACP turn stopped: ${promptRes.stopReason}`);
      }

      const eventsModel = acpSessionId && (!observedModel || observedModel === 'auto')
        ? readCopilotSessionModel(acpSessionId, { sessionStateRoot })
        : '';
      const effectiveModel = (observedModel && observedModel !== 'auto')
        ? observedModel
        : (eventsModel || observedModel);

      return {
        text: fullText,
        ...(acpSessionId ? { externalSessionId: acpSessionId } : {}),
        ...(effectiveModel ? { effectiveModel } : {}),
      };
    } catch (err) {
      throw retainTurnContext(err, fullText, acpSessionId);
    } finally {
      interactiveWrap?.stop();
      stopLease();
      if (signal) signal.removeEventListener('abort', onAbort);
      rl.close();
      try { child.kill(); } catch {}
    }
  }

  async function runViaCli({
    sessionId,
    externalSessionId,
    prompt,
    systemPrompt = '',
    model,
    workspaceDir,
    azureConfigDir,
    githubConfigDir,
    signal,
    onDelta,
    onReset,
    onTool,
    interactiveWrap,
  }) {
    const resumeId = externalSessionId || sessionMap.get(sessionId) || '';
    let cliSessionId = resumeId;
    const cliSys = [typeof systemPrompt === 'string' ? systemPrompt.trim() : '', interactiveWrap?.instructions].filter(Boolean).join('\n\n');
    const cliPromptText = cliSys ? `${cliSys}\n\n[人类当前提问]\n${String(prompt || '')}` : String(prompt || '');
    const args = [
      '-p',
      cliPromptText,
      '--output-format',
      'json',
      '--stream',
      'on',
      '--silent',
      '--no-color',
      '--no-ask-user',
      ...buildBaseCopilotArgs({ model: model || defaultModel, disableBuiltinMcps, configDir }),
    ];
    if (resumeId) {
      args.push('--resume', resumeId);
    }

    const childEnv = (azureConfigDir || githubConfigDir || process.platform === 'win32')
      ? taskEnvironment({ azureConfigDir, githubConfigDir })
      : undefined;
    const child = spawnImpl(copilotBin, args, {
      cwd: workspaceDir,
      ...(childEnv ? { env: childEnv } : {}),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const state = {
      fullText: '',
      streamedMsgIds: new Set(),
      taskCompleteSummary: '',
      errors: [],
    };
    let stderrText = '';
    let lastActivity = Date.now();

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      lastActivity = Date.now();
      try {
        const ev = JSON.parse(trimmed);
        if (ev && ev.sessionId) {
          cliSessionId = String(ev.sessionId);
          if (!sessionMap.has(sessionId)) {
            persistSessionId(sessionId, cliSessionId);
          }
        }
        processCopilotJsonlEvent(ev, state, { onDelta, onReset, onTool });
      } catch {
        // Non-JSON line fallback
        state.fullText += `${trimmed}\n`;
        onDelta(`${trimmed}\n`);
      }
    });

    child.stderr.on('data', (chunk) => {
      stderrText = stripVTControlCharacters(stderrText + chunk.toString('utf8'));
      if (stderrText.length > 4000) stderrText = stderrText.slice(-4000);
    });

    return new Promise((resolve, reject) => {
      let settled = false;
      let stopLease = () => {};
      const finish = (err, res) => {
        if (settled) return;
        settled = true;
        interactiveWrap?.stop();
        stopLease();
        if (signal) signal.removeEventListener('abort', onAbort);
        rl.close();
        if (err) reject(retainTurnContext(err, state.fullText, cliSessionId));
        else resolve(res);
      };

      const onAbort = () => {
        finish(new Error('已取消执行'));
        try { child.kill(); } catch {}
      };
      if (signal) {
        if (signal.aborted) return onAbort();
        signal.addEventListener('abort', onAbort, { once: true });
      }

      interactiveWrap?.start({ supportsQueuePressure: false });
      stopLease = startTurnLease({
        ...leaseBudgets, logger, label: 'Copilot CLI',
        getLastActivity: () => lastActivity,
        onTimeout: (err) => {
          finish(err);
          try { child.kill(); } catch {}
        },
      });

      child.on('error', (err) => finish(err));
      child.on('close', (code) => {
        finalizeCopilotText(state, { onDelta, onReset });
        if (code !== 0 || state.errors.length > 0) {
          const errMsg = state.errors[0] || formatCopilotError(stderrText.trim() || `copilot exited ${code}`, copilotBin);
          finish(new Error(errMsg));
          return;
        }
        const eventsModel = cliSessionId && (!state.observedModel || state.observedModel === 'auto')
          ? readCopilotSessionModel(cliSessionId, { sessionStateRoot })
          : '';
        const effectiveModel = (state.observedModel && state.observedModel !== 'auto')
          ? state.observedModel
          : (eventsModel || state.observedModel || '');
        finish(null, {
          text: state.fullText,
          ...(cliSessionId ? { externalSessionId: cliSessionId } : {}),
          ...(effectiveModel ? { effectiveModel } : {}),
        });
      });
    });
  }

  const withBoundedTimeout = (promise, ms, message) => {
    if (!ms || ms <= 0) return promise;
    let timer = null;
    return Promise.race([
      Promise.resolve(promise),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
        if (typeof timer.unref === 'function') timer.unref();
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  };
  const destroyScopedClient = async ({ client, configDirectory }, force = false) => {
    try {
      const terminate = force && typeof client.forceStop === 'function' ? () => client.forceStop() : () => client.stop();
      await withBoundedTimeout(Promise.resolve().then(terminate), 5000, 'Scoped Copilot client shutdown timed out');
    } catch (error) {
      logger.warn('[copilot-worker] Scoped Copilot client shutdown failed:', error.message);
      if (!force && typeof client.forceStop === 'function') {
        await withBoundedTimeout(client.forceStop(), 1000, 'Scoped Copilot force-stop timed out')
          .catch(() => logger.warn('[copilot-worker] Scoped Copilot force-stop failed.'));
      }
    } finally {
      await fs.promises.rm(configDirectory, { recursive: true, force: true, maxRetries: 2 })
        .catch(() => logger.warn('[copilot-worker] Could not remove scoped Copilot config directory.'));
    }
  };
  const askPool = createAskClientPool({ destroy: (handle) => destroyScopedClient(handle, true) });

  async function runViaSdk(ctx, retryDisconnected = true) {
    const isAsk = ctx.isSuperMasterAsk === true;
    const roleIntent = ctx.roleModelIntent || ctx.autoWakeModelRouting?.intent || '';
    const roleGated = Boolean(ctx.roleModelIntent || ctx.autoWakeModelRouting);
    const scoped = isAsk || ctx.disableMcp === true || Boolean(ctx.requiredMcp);
    const persistentScope = scoped && !isAsk;
    const askSignal = scoped ? ctx.signal : undefined;
    if (!isAsk) await mcpController.disposeIdleSession(ctx.hubSessionId || ctx.sessionId).catch(() => {});
    let mod;
    try {
      mod = await withAbortSignal(
        () => sdkLoader ? sdkLoader({ copilotBin, rolePreflight: roleGated }) : loadCopilotSdk({ logger, copilotBin, rolePreflight: roleGated }),
        askSignal,
      );
    } catch (importErr) {
      const sdkErr = importErr instanceof Error
        ? importErr
        : new Error(String(importErr || 'Failed to load @github/copilot-sdk'));
      sdkErr.isSdkUnavailable = true;
      throw sdkErr;
    }
    const CopilotClient = mod && (mod.CopilotClient || (mod.default && mod.default.CopilotClient));
    if (!CopilotClient) {
      const missingErr = new Error('@github/copilot-sdk does not export CopilotClient');
      missingErr.isSdkUnavailable = true;
      throw missingErr;
    }
    if (roleGated && typeof mod.RuntimeConnection?.forStdio !== 'function') {
      throw modelPending('The installed Copilot SDK cannot start the pinned role preflight runtime.');
    }
    const { disabledMcpServers } = scoped && (!ctx.requiredMcp || ctx.disableMcp)
      ? { disabledMcpServers: [] }
      : readDisabledMcpServers(mcpController.settingsPath);
    const mcpConfigDir = path.resolve(configDir || process.env.COPILOT_HOME || path.join(os.homedir(), '.copilot'));
    const mcpScope = scoped ? resolveAskMcpScope(ctx, mcpConfigDir, disabledMcpServers) : null;
    const scopedBuiltinGitHub = mcpScope?.isBuiltin && mcpScope.name === BUILTIN_GITHUB_MCP;
    if (scoped && mcpScope?.isBuiltin && disableBuiltinMcps) {
      throw new Error(`Required built-in MCP "${mcpScope.name}" is disabled by host policy.`);
    }
    const effectiveDisableBuiltinMcps = disableBuiltinMcps || (scoped && !(mcpScope && mcpScope.isBuiltin));
    const cliArgs = buildBaseCopilotArgs({ disableBuiltinMcps: effectiveDisableBuiltinMcps, configDir });
    const env = (roleGated || isAsk || ctx.azureConfigDir || ctx.githubConfigDir || process.platform === 'win32')
      ? taskEnvironment(ctx)
      : undefined;
    if (roleGated && configDir) {
      for (const key of Object.keys(env)) if (key.toUpperCase() === 'COPILOT_HOME') delete env[key];
      env.COPILOT_HOME = configDir;
    }
    const createClient = () => {
      const client = new CopilotClient(buildCopilotClientOptions(mod, {
        copilotBin, cliArgs, cwd: ctx.workspaceDir, env, bundledRuntime: roleGated,
      }));
      if (persistentScope) {
        const scopeIdentity = createHash('sha256')
          .update(JSON.stringify([mcpScope.key, mcpConfigDir, ctx.member?.memberId, ctx.member?.workspaceKey, ctx.githubConfigDir, ctx.azureConfigDir]))
          .digest('hex');
        const configDirectory = path.join(path.dirname(sessionStateRoot), 'hub-scoped-sessions', scopeIdentity);
        fs.mkdirSync(configDirectory, { recursive: true });
        return { client, configDirectory };
      }
      return { client, configDirectory: isAsk ? fs.mkdtempSync(path.join(os.tmpdir(), 'hub-copilot-scope-')) : '' };
    };
    const poolKey = isAsk && ctx.member?.memberId ? JSON.stringify([
      roleGated, copilotBin, mcpConfigDir, effectiveDisableBuiltinMcps, mcpScope.key, ctx.workspaceDir,
      ctx.member?.memberId, ctx.member?.workspaceKey, ctx.member?.role,
      ctx.githubConfigDir, ctx.azureConfigDir,
      createHash('sha256').update(JSON.stringify(Object.entries(env).sort())).digest('hex'),
    ]) : '';
    const lease = poolKey ? await askPool.acquire(poolKey, createClient, askSignal) : null;
    let handle = lease?.client || createClient();
    let { client, configDirectory } = handle;
    const lifecycleTimeoutMs = Math.min(Math.max(15000, turnTimeoutMs || 60000), 60000);
    const effectiveStartTimeoutMs = safeStartupTimeoutMs || lifecycleTimeoutMs;
    const initialRawEffort = String(ctx.reasoningEffort || '').trim().toLowerCase();
    const initialEffort = Object.hasOwn(TELEMETRY_EFFORT_RANK, initialRawEffort)
      ? initialRawEffort
      : (isAsk ? 'low' : 'auto');
    const telemetry = createTurnTelemetryTracker(Date.now(), { requestedEffort: initialEffort });
    let askSession;
    let healthy = false;
    let reconnect = false;
    let enteredSendAndWait = false;
    const safeStopClient = async (targetClient) => {
      if (!targetClient) return;
      if (typeof targetClient.stop === 'function') {
        let stopTimedOut = false;
        let stopTimer = null;
        await Promise.race([
          Promise.resolve(targetClient.stop()).catch(() => {}),
          new Promise((resolve) => {
            stopTimer = setTimeout(() => {
              stopTimedOut = true;
              resolve();
            }, 5000);
            if (typeof stopTimer.unref === 'function') stopTimer.unref();
          }),
        ]).finally(() => {
          if (stopTimer) clearTimeout(stopTimer);
        });
        if (stopTimedOut && typeof targetClient.forceStop === 'function') {
          try {
            await Promise.race([
              Promise.resolve(targetClient.forceStop()).catch(() => {}),
              new Promise((r) => setTimeout(r, 1000)),
            ]);
          } catch {}
        }
      } else if (typeof targetClient.forceStop === 'function') {
        try {
          await Promise.race([
            Promise.resolve(targetClient.forceStop()).catch(() => {}),
            new Promise((r) => setTimeout(r, 1000)),
          ]);
        } catch {}
      }
    };
    const sleepAbortable = (ms, signal) => {
      if (!ms || ms <= 0) return Promise.resolve();
      return new Promise((resolve, reject) => {
        if (signal?.aborted) {
          reject(new Error('已取消执行'));
          return;
        }
        const onAbort = () => {
          clearTimeout(timer);
          reject(new Error('已取消执行'));
        };
        const timer = setTimeout(() => {
          if (signal) signal.removeEventListener('abort', onAbort);
          resolve();
        }, ms);
        if (signal) signal.addEventListener('abort', onAbort, { once: true });
      });
    };
    try {
      if (!lease?.reused) {
        const retryWaitSignal = askSignal || ctx.signal;
        const maxStartAttempts = 1 + safeStartupMaxRetries;
        for (let attempt = 0; attempt < maxStartAttempts; attempt += 1) {
          if (typeof ctx.onTool === 'function') {
            ctx.onTool(attempt === 0 ? '正在连接 Copilot 引擎…' : 'Copilot 引擎启动重试中…');
          }
          const startAttemptAt = Date.now();
          try {
            await withBoundedTimeout(
              withAbortSignal(() => client.start(), askSignal),
              effectiveStartTimeoutMs,
              `Copilot SDK 启动超时（>${Math.max(1, Math.round(effectiveStartTimeoutMs / 1000))}s）`,
            );
            break;
          } catch (startErr) {
            const elapsedMs = Math.max(0, Date.now() - startAttemptAt);
            const rawDetail = (startErr && (startErr.stderr || startErr.message)) || String(startErr || '');
            const sanitizedSummary = sanitizeRelayText(rawDetail, 240);
            logger.warn('[copilot-worker] SDK client.start() failed', {
              attempt: attempt + 1,
              maxAttempts: maxStartAttempts,
              elapsedMs,
              error: sanitizedSummary,
            });
            const abortedNow = Boolean(ctx.signal?.aborted || askSignal?.aborted);
            const authFailure = isCopilotAuthError(startErr && startErr.message ? startErr.message : rawDetail);
            const canRetry = !abortedNow && !authFailure && attempt + 1 < maxStartAttempts;
            if (canRetry) {
              if (isAsk && !lease) {
                await destroyScopedClient(handle, true);
              } else {
                await safeStopClient(client);
              }
              await sleepAbortable(safeStartupRetryDelayMs, retryWaitSignal);
              handle = createClient();
              client = handle.client;
              configDirectory = handle.configDirectory;
              continue;
            }
            if (startErr && typeof startErr === 'object') {
              startErr.failurePhase = 'pre_start';
              startErr.zeroSideEffect = !abortedNow && !authFailure;
            }
            throw startErr;
          }
        }
      }
      if (roleGated) {
        if (typeof client.getStatus !== 'function') throw modelPending('Copilot runtime version could not be verified.');
        let version;
        try {
          ({ version } = await withBoundedTimeout(
            withAbortSignal(() => client.getStatus(), ctx.signal),
            Math.min(lifecycleTimeoutMs, 5000), 'Copilot runtime status timed out.',
          ));
        } catch (error) {
          if (ctx.signal?.aborted) throw error;
          logger.warn('[copilot-worker] Role runtime status failed.', { code: error?.code || 'unavailable' });
          throw modelPending('Copilot runtime version could not be verified.');
        }
        if (version !== ROLE_COPILOT_RUNTIME_VERSION) {
          throw modelPending(`Role model preflight requires Copilot runtime ${ROLE_COPILOT_RUNTIME_VERSION}.`);
        }
      }
      const execMode = isAsk ? 'readonly' : ctx.executionMode || (ctx.autoApprove ? 'autopilot' : 'hitl');
      const localEditPolicy = String(ctx.localEditPolicy || '').trim().toLowerCase();
      const restrictedLocalEdit = isSuperMasterRestrictedLocalEditPolicy(localEditPolicy);
      const rawReasoningEffort = String(ctx.reasoningEffort || '').trim().toLowerCase();
      const reasoningEffort = ['low', 'medium', 'high', 'xhigh', 'max'].includes(rawReasoningEffort)
        ? rawReasoningEffort
        : (isAsk ? 'low' : '');
      const safeModel = roleGated ? '' : normalizeModelId(ctx.model || defaultModel, {
        preserveProvider: Boolean(ctx.model && ctx.strictModelObservation),
      });
      const roleEffort = roleGated ? roleReasoningEffort(roleIntent, rawReasoningEffort) : '';
      const isNoTools = execMode === 'no_tools';
      const resolvedSkillDirs = (isNoTools || ctx.disableSkills === true || ctx.isSuperMasterAsk === true)
        ? []
        : resolveSkillDirectories({
          skillDirectories,
          skillDirs,
          configDir,
        });
      if (resolvedSkillDirs.length > 0) {
        const budget = scanSkillBudget({ skillDirectories: resolvedSkillDirs });
        skillBudgetInfo = budget.errors.length === 0 ? {
          totalSkills: budget.totalSkills,
          totalChars: budget.descriptionChars,
          budgetChars: budget.budgetChars,
          exceeded: budget.exceeded,
        } : null;
        if (budget.exceeded || budget.errors.length > 0) {
          const { totalSkills, uniqueSkills, descriptionChars, deduplicatedDescriptionChars, budgetChars, exceeded } = budget;
          logger.warn('[copilot-worker] skill-budget', JSON.stringify({
            totalSkills, uniqueSkills, descriptionChars, deduplicatedDescriptionChars, budgetChars, exceeded,
            duplicateNames: budget.duplicates.map(({ name }) => name),
            scanErrors: budget.errors.length,
          }));
        }
      }
      let lastActivity = Date.now();
      let awaitingApprovalCount = 0;
      const readonly = execMode === 'readonly' || restrictedLocalEdit;
      const sdkTools = (!isAsk && !isNoTools && Array.isArray(ctx.hubTools) && ctx.hubTools.length > 0)
        ? ctx.hubTools.filter((spec) => !readonly || isToolAllowedUnderLocalEditPolicy(spec.name, 'readonly')).map((spec) => ({
          name: spec.name,
          description: spec.description || spec.name,
          parameters: spec.parameters || { type: 'object', properties: {} },
          skipPermission: true,
          defer: 'never',
          handler: async (args) => {
            const res = await spec.execute(args || {});
            return typeof res === 'string' ? res : JSON.stringify(res);
          },
        }))
        : [];
      const systemPromptText = [
        typeof ctx.systemPrompt === 'string' ? ctx.systemPrompt.trim() : '',
        toolPolicyPrompt({ executionMode: execMode, localEditPolicy }),
        ctx.interactiveWrap?.instructions,
      ].filter(Boolean).join('\n\n');
      const denyTool = (message) => ({
        kind: 'denied-by-permission-request-hook',
        message,
        interrupt: false,
      });
      const nativeContextEligible = !isAsk && !isNoTools && ctx.nativeContextEligible === true;
      const nativeContextSessionId = nativeContextEligible ? ctx.nativeContextSessionId : '';
      const existingSid = isAsk ? '' : nativeContextSessionId || ctx.externalSessionId || sessionMap.get(ctx.sessionId);
      let isResumedSession = Boolean(existingSid);
      const logAndRecordDenial = ({ phase, kind, toolName, reasonCode }) => {
        const safeKind = sanitizeTelemetryToken(kind, MAX_TELEMETRY_KIND_LEN) || 'unknown';
        const safeToolName = sanitizeTelemetryToken(toolName, MAX_TELEMETRY_TOOL_NAME_LEN) || 'unknown';
        telemetry.recordDenial({ phase, kind: safeKind, toolName: safeToolName });
        logger.warn('[copilot-worker] tool permission denied', {
          sessionId: sanitizeTelemetryToken(ctx.hubSessionId || ctx.sessionId || '', 64),
          turnId: sanitizeTelemetryToken(ctx.turnId || '', 64),
          isAsk: Boolean(isAsk),
          execMode: String(execMode || ''),
          phase: String(phase || ''),
          kind: safeKind,
          toolName: safeToolName,
          reasonCode: sanitizeTelemetryToken(reasonCode, 64) || 'denied',
        });
      };
      // The runtime reports 80% even with compaction disabled. Verify it applied our explicit setting.
      const nativeCompactionRatio = 0.81;
      const interactiveWrap = ctx.interactiveWrap;
      const handoffTools = new Set(interactiveWrap ? sdkTools.map(({ name }) => name) : []);
      const wrapAtToolBoundary = () => {
        const additionalContext = interactiveWrap.takeNotice();
        return additionalContext ? { additionalContext } : undefined;
      };
      const sessionOpts = {
        ...(nativeContextEligible ? {
          infiniteSessions: { enabled: true, backgroundCompactionThreshold: nativeCompactionRatio },
        } : {}),
        ...(safeModel ? { model: safeModel } : {}),
        ...(!roleGated && reasoningEffort ? { reasoningEffort } : {}),
        ...(roleGated ? { sessionLimits: { maxAiCredits: ROLE_MAX_AI_CREDITS } } : {}),
        ...(scoped ? {
          configDirectory,
          enableConfigDiscovery: false,
          enableSkills: false,
          enableFileHooks: false,
          enableSessionStore: persistentScope,
          mcpServers: mcpScope.mcpServers,
          disabledMcpServers: mcpScope.disabledMcpServers,
          ...(scopedBuiltinGitHub ? { githubMcpToolConfig: { enableAllTools: false } } : {}),
        } : roleGated && disableBuiltinMcps ? {
          disabledMcpServers: [...new Set([...disabledMcpServers, ...BUILTIN_MCP_NAMES])],
        } : disabledMcpServers.length > 0 ? { disabledMcpServers } : {}),
        ...(isNoTools ? { availableTools: [], includedBuiltinAgents: [] } : {}),
        ...(readonly ? { excludedTools: [...READONLY_EXCLUDED_TOOLS], includedBuiltinAgents: [] } : {}),
        ...((readonly || isNoTools || interactiveWrap) ? {
          hooks: {
            onPreToolUse: ({ toolName, toolArgs } = {}) => {
              const rawToolName = String(toolName || '').trim();
              const lowerToolName = rawToolName.toLowerCase();
              const wrapDenial = interactiveWrap?.denyTool(rawToolName, handoffTools.has(rawToolName), toolArgs);
              if (wrapDenial) return { permissionDecision: 'deny', permissionDecisionReason: wrapDenial };
              if (!readonly && !isNoTools) return;
              if (isNoTools) {
                logAndRecordDenial({
                  phase: 'pre_tool_use',
                  kind: 'pre_tool_use',
                  toolName: rawToolName || 'tool',
                  reasonCode: 'no_tools_isolation',
                });
                return { permissionDecision: 'deny', permissionDecisionReason: 'No-tools game isolation.' };
              }
              if (isAsk && SUPER_MASTER_HUB_ORCHESTRATION_TOOLS.has(lowerToolName)) {
                logAndRecordDenial({
                  phase: 'pre_tool_use',
                  kind: 'pre_tool_use',
                  toolName: rawToolName,
                  reasonCode: 'ask_hub_orchestration_blocked',
                });
                return { permissionDecision: 'deny', permissionDecisionReason: 'Super Master ask cannot invoke Hub orchestration tools.' };
              }
              if (isPreToolUseUnsafeReadonlyTool(lowerToolName)) {
                if (isAsk) {
                  logAndRecordDenial({
                    phase: 'pre_tool_use',
                    kind: 'pre_tool_use',
                    toolName: rawToolName,
                    reasonCode: 'readonly_unsafe_tool_blocked',
                  });
                  return { permissionDecision: 'deny', permissionDecisionReason: 'Read-only policy blocked write or execution tool.' };
                }
                // Non-ask readonly keeps 'ask' so onPermissionRequest emits a non-interrupting
                // fail-closed denial (preserves existing copilot-worker.test.mjs contract).
                return { permissionDecision: 'ask', permissionDecisionReason: 'Read-only policy requires a read-only permission request.' };
              }
              // Fresh isolated ask sessions have no remembered approvals; return undefined so
              // Copilot SDK preserves native permission classification (read/url/mcp with serverName & readOnly).
              if (isAsk) return;
              if (isToolAllowedUnderLocalEditPolicy(rawToolName, 'readonly')) return;
              // Fresh non-ask readonly sessions also have no historical approvals; preserve native kind:'mcp'.
              if (!isResumedSession) return;
              // Force classification on resumed sessions in case an earlier approval was remembered.
              return { permissionDecision: 'ask', permissionDecisionReason: 'Read-only policy requires a read-only permission request.' };
            },
            ...(interactiveWrap ? {
              onPostToolUse: wrapAtToolBoundary,
              // The SDK failure hook's text may come from tool output, not the transport.
              onPostToolUseFailure: wrapAtToolBoundary,
            } : {}),
          },
        } : {}),
        ...(sdkTools.length > 0 ? { tools: sdkTools } : {}),
        ...(systemPromptText
          ? { systemMessage: { mode: isNoTools ? 'replace' : 'append', content: systemPromptText } }
          : {}),
        workingDirectory: ctx.workspaceDir,
        ...(!scoped && isCopilotRuntimeBin(copilotBin) && configDir ? { configDirectory: configDir } : {}),
        ...(resolvedSkillDirs.length > 0 ? { skillDirectories: resolvedSkillDirs } : {}),
        onPermissionRequest: async (req) => {
          lastActivity = Date.now();
          const reqToolName = String((req && req.toolName) || '').trim();
          const reqKind = String((req && req.kind) || '').trim().toLowerCase();
          const toolName = reqToolName || reqKind || 'tool';
          if (execMode === 'no_tools') {
            logAndRecordDenial({
              phase: 'permission_request',
              kind: reqKind || 'unknown',
              toolName,
              reasonCode: 'no_tools_isolation',
            });
            return denyTool('No-tools game isolation: answer directly without calling tools.');
          }
          if (readonly) {
            if (reqKind === 'hook') {
              const hookAllowed = isReadonlyHookPermissionAllowed(req, {
                isAsk,
                mcpScopeName: mcpScope?.name || '',
              });
              if (hookAllowed) return { kind: 'approve-once' };
              logAndRecordDenial({
                phase: 'permission_request',
                kind: 'hook',
                toolName,
                reasonCode: isAsk ? 'ask_hook_denied' : 'readonly_hook_denied',
              });
              return denyTool(isAsk
                ? 'Tool is outside the scoped Super Master ask.'
                : 'Read-only policy denied this tool call. Continue with view/grep/glob/web_fetch or registered Hub orchestration tools; do not retry shell or file writes.');
            }
            if (isAsk && (SUPER_MASTER_HUB_ORCHESTRATION_TOOLS.has(reqToolName.toLowerCase())
              || reqKind === 'custom-tool' || (reqKind === 'mcp'
              && !isScopedMcpServerMatch(req.serverName, mcpScope?.name)))) {
              logAndRecordDenial({
                phase: 'permission_request',
                kind: reqKind || 'unknown',
                toolName,
                reasonCode: 'ask_scope_denied',
              });
              return denyTool('Tool is outside the scoped Super Master ask.');
            }
            const allowed = isPermissionAllowedUnderLocalEditPolicy(req, 'readonly');
            if (allowed) return { kind: 'approve-once' };
            logAndRecordDenial({
              phase: 'permission_request',
              kind: reqKind || 'unknown',
              toolName,
              reasonCode: 'readonly_policy_denied',
            });
            return denyTool('Read-only policy denied this tool call. Continue with view/grep/glob/web_fetch or registered Hub orchestration tools; do not retry shell or file writes.');
          }
          if (execMode === 'autopilot') {
            return { kind: 'approve-once' };
          }
          const summary = extractToolDetail(toolName, req, toolName);
          awaitingApprovalCount += 1;
          try {
            const outcome = ctx.onApproval ? await ctx.onApproval({ toolName, summary }) : 'rejected';
            if (outcome === 'allowed-once') {
              return { kind: 'approve-once', approvedInteractively: true };
            }
            if (outcome === 'cancelled') {
              return { kind: 'cancelled', reason: 'Approval request cancelled.' };
            }
            logAndRecordDenial({
              phase: 'permission_request',
              kind: reqKind || 'unknown',
              toolName,
              reasonCode: 'user_declined',
            });
            return { kind: 'denied-interactively-by-user', feedback: 'Tool request declined. Continue using another approach.', forceReject: false };
          } finally {
            awaitingApprovalCount = Math.max(0, awaitingApprovalCount - 1);
            lastActivity = Date.now();
          }
        },
      };
      const isReasoningEffortUnsupportedError = (err) => {
        const msg = String((err && err.message) || err || '');
        if (!msg || isCopilotAuthError(msg)) return false;
        return /reasoning|effort|unsupported|invalid\s+param|unknown\s+option|not\s+supported/i.test(msg);
      };
      const createSdkSessionWithReasoningFallback = async (opts) => {
        try {
          return await withBoundedTimeout(
            withAbortSignal(() => client.createSession(opts), askSignal),
            lifecycleTimeoutMs,
            `Copilot SDK 会话初始化超时（>${Math.round(lifecycleTimeoutMs / 1000)}s）`,
          );
        } catch (err) {
          if (!askSignal?.aborted && opts.reasoningEffort && isReasoningEffortUnsupportedError(err)) {
            telemetry.recordEffortFallback();
            logger.warn(`[copilot-worker] SDK createSession rejected reasoningEffort=${opts.reasoningEffort}, retrying without reasoningEffort:`, err && err.message ? err.message : err);
            const { reasoningEffort: _dropped, ...fallbackOpts } = opts;
            return await withBoundedTimeout(
              withAbortSignal(() => client.createSession(fallbackOpts), askSignal),
              lifecycleTimeoutMs,
              `Copilot SDK 会话初始化超时（>${Math.round(lifecycleTimeoutMs / 1000)}s）`,
            );
          }
          throw err;
        }
      };
      if (typeof ctx.onTool === 'function') {
        ctx.onTool(existingSid ? '正在加载会话上下文…' : '正在创建 Copilot 会话…');
      }
      let session;
      if (existingSid && typeof client.resumeSession === 'function') {
        try {
          session = await withBoundedTimeout(
            client.resumeSession(existingSid, sessionOpts),
            lifecycleTimeoutMs,
            `Copilot SDK 恢复会话超时（>${Math.round(lifecycleTimeoutMs / 1000)}s）`,
          );
        } catch (resumeErr) {
          const resumeMsg = resumeErr && resumeErr.message ? resumeErr.message : String(resumeErr || '');
          if (isCopilotAuthError(resumeMsg)) throw resumeErr;
          if (sessionOpts.reasoningEffort && isReasoningEffortUnsupportedError(resumeErr)) {
            telemetry.recordEffortFallback();
            logger.warn(`[copilot-worker] SDK resumeSession(${existingSid}) rejected reasoningEffort=${sessionOpts.reasoningEffort}, retrying without reasoningEffort:`, resumeMsg);
            const { reasoningEffort: _dropped, ...fallbackOpts } = sessionOpts;
            try {
              session = await withBoundedTimeout(
                client.resumeSession(existingSid, fallbackOpts),
                lifecycleTimeoutMs,
                `Copilot SDK 恢复会话超时（>${Math.round(lifecycleTimeoutMs / 1000)}s）`,
              );
            } catch (retryResumeErr) {
              const retryMsg = retryResumeErr && retryResumeErr.message ? retryResumeErr.message : String(retryResumeErr || '');
              if (isCopilotAuthError(retryMsg) || nativeContextSessionId) throw retryResumeErr;
              logger.warn(`[copilot-worker] SDK resumeSession(${existingSid}) fallback failed, creating new session:`, retryMsg);
              if (typeof ctx.onTool === 'function') ctx.onTool('原会话已失效，正在创建新 Copilot 会话…');
              isResumedSession = false;
              session = await createSdkSessionWithReasoningFallback(fallbackOpts);
            }
          } else {
            if (nativeContextSessionId) throw resumeErr;
            logger.warn(`[copilot-worker] SDK resumeSession(${existingSid}) failed, creating new session:`, resumeMsg);
            if (typeof ctx.onTool === 'function') ctx.onTool('原会话已失效，正在创建新 Copilot 会话…');
            isResumedSession = false;
            session = await createSdkSessionWithReasoningFallback(sessionOpts);
          }
        }
      } else {
        if (nativeContextSessionId) throw new Error('SDK cannot resume the verified native context.');
        isResumedSession = false;
        session = await createSdkSessionWithReasoningFallback(sessionOpts);
      }
      if (nativeContextSessionId && session.sessionId !== nativeContextSessionId) {
        throw new Error('SDK resumed a different session than the verified native context.');
      }

      if (scoped) {
        askSession = session;
        if (scopedBuiltinGitHub) {
          await verifyBuiltinGitHubMcp(session.rpc?.mcp, { signal: askSignal, timeoutMs: lifecycleTimeoutMs });
        } else if (typeof session.rpc?.mcp?.listConfigured === 'function') {
          const configured = await withBoundedTimeout(
            withAbortSignal(() => session.rpc.mcp.listConfigured(), askSignal),
            lifecycleTimeoutMs,
            'Scoped Copilot MCP verification timed out',
          );
          if (configured.servers.some(({ name, enabled }) => enabled && !isScopedMcpServerMatch(name, mcpScope.name))) {
            throw new Error('Copilot reported an enabled MCP server outside the requested scope.');
          }
          if (mcpScope.name && !configured.servers.some(({ name, enabled }) => enabled && isScopedMcpServerMatch(name, mcpScope.name))) {
            throw new Error(`Required MCP "${mcpScope.name}" is not enabled in the Copilot session.`);
          }
        }
      }
      if (!roleGated && !isAsk && session && session.sessionId) {
        persistSessionId(ctx.sessionId, String(session.sessionId));
      }

      const state = {
        fullText: '',
        streamedMsgIds: new Set(),
        taskCompleteSummary: '',
        errors: [],
        lastReasoningHintAt: 0,
      };
      const effectiveSdkSid = session && session.sessionId ? String(session.sessionId) : (existingSid || '');
      let nativeCompactionFailed = false;
      const readNativeCompactionState = async () => {
        if (typeof session.rpc?.eventLog?.read !== 'function') return false;
        try {
          const { events, cursorStatus } = await withBoundedTimeout(session.rpc.eventLog.read({
            direction: 'backward', max: 1, agentScope: 'primary',
            types: ['session.compaction_start', 'session.compaction_complete'],
          }), Math.min(lifecycleTimeoutMs, 2000), 'SDK compaction journal read timed out.');
          if (cursorStatus !== 'ok' || !Array.isArray(events)) return false;
          const last = events.at(-1);
          return !last || (last.type === 'session.compaction_complete' && last.data?.success === true);
        } catch (error) {
          logger.warn('[copilot-worker] SDK compaction journal could not be verified:', error.message);
          return false;
        }
      };
      const pendingCompactions = new Set();
      const strictModelObservation = roleGated || ctx.strictModelObservation;
      const clientTurnId = strictModelObservation ? randomUUID() : '';
      let originatingMessageId = '';
      const mcpMeta = { servers: new Map() };
      const askLifecycle = isAsk ? ctx.askLifecycle : null;
      let askTurnStarted = false;
      let confirmAskAbort;
      const askAborted = askLifecycle ? new Promise((resolve) => { confirmAskAbort = resolve; }) : null;
      const trackedCtx = {
        ...ctx,
        onDelta: (chunk) => {
          telemetry.recordDelta(chunk);
          if (typeof ctx.onDelta === 'function') ctx.onDelta(chunk);
        },
      };
      const unsub = typeof session.on === 'function'
        ? session.on((ev) => {
          if (roleGated && !enteredSendAndWait) return;
          lastActivity = Date.now();
          const evType = ev && typeof ev === 'object' ? ev.type : '';
          const evData = (ev && typeof ev === 'object' && ev.data && typeof ev.data === 'object') ? ev.data : {};
          if (enteredSendAndWait && clientTurnId && evType === 'user.message' && !ev.agentId && !ev.agent_id && !ev.checkpoint
            && evData.clientTurnId === clientTurnId && typeof evData.messageId === 'string') {
            originatingMessageId = evData.messageId;
          }
          if (!ev?.agentId && !ev?.checkpoint) {
            if (askLifecycle && enteredSendAndWait && evType === 'assistant.turn_start' && !askTurnStarted) {
              askTurnStarted = true;
              askLifecycle.started?.();
            }
            if (askTurnStarted && evType === 'session.idle' && evData.aborted === true) {
              askLifecycle.terminal('cancelled');
              confirmAskAbort();
            }
            if (evType === 'session.compaction_start') pendingCompactions.add(evData.compactionAttemptId || '');
            if (evType === 'session.compaction_complete') {
              pendingCompactions.delete(evData.compactionAttemptId || '');
              if (evData.success !== true) nativeCompactionFailed = true;
            }
          }
          if (evType === 'tool.execution_start') {
            telemetry.recordToolStart(evData.toolName || evData.name || '');
          } else if (evType === 'tool.execution_complete') {
            const callId = getToolCallId(evData);
            const completedName = String(evData.toolName || evData.name || '').trim()
              || state.activeTools?.get(callId)?.toolName
              || '';
            telemetry.recordToolComplete(completedName, evData.success);
          }
          handleSdkMcpEvent(ev, mcpMeta, {
            onMcpStatus: ctx.onMcpStatus,
            hubSessionId: ctx.hubSessionId || ctx.sessionId,
          });
          processCopilotJsonlEvent(ev, state, trackedCtx);
        })
        : null;

      let rejectWait = null;
      const guardPromise = new Promise((_, reject) => {
        rejectWait = reject;
      });
      guardPromise.catch(() => {});
      let aborted = false;
      const triggerAbort = (error) => {
        if (aborted) return;
        aborted = true;
        if (rejectWait) rejectWait(retainTurnContext(error, state.fullText, effectiveSdkSid));
        if (typeof session.abort === 'function') {
          Promise.resolve().then(() => session.abort()).catch(() => {});
        }
      };
      const onAbort = () => triggerAbort(isAsk ? ctx.signal.reason : new Error('已取消执行'));
      let turnStartedAt;
      let stopLease;
      let admission;
      let steering = false;
      let finished = false;
      let estimatedPromptTokens;
      const roleInput = {
        client, session, intent: roleIntent, reasoningEffort: roleEffort,
        requestedModel: ctx.model && ctx.model !== 'auto' ? ctx.model : '',
        tools: !isNoTools,
        vision: (ctx.attachments || []).some((file) => /^image\//i.test(file?.mime || '')),
        rpc: (operation) => withBoundedTimeout(
          withAbortSignal(operation, ctx.signal), Math.min(lifecycleTimeoutMs, 5000), 'Copilot model preflight timed out.',
        ),
      };
      const runPreflight = async (input) => {
        try {
          return await preflightRoleModel({ ...roleInput, ...input });
        } catch (error) {
          if (error?.code === 'ROLE_MODEL_UNAVAILABLE' || ctx.signal?.aborted) throw error;
          logger.warn('[copilot-worker] Session model preflight RPC failed.', { code: error?.code || 'unavailable' });
          throw modelPending('The Copilot runtime could not complete its live account and model checks.');
        }
      };
      const steer = async (prompt, request = {}) => {
        if (finished || aborted || !enteredSendAndWait || steering || typeof session.send !== 'function') return false;
        if (request.runningTurnId && request.runningTurnId !== ctx.turnId) return false;
        if (!roleGated && (request.roleModelIntent || request.autoWakeModelRouting)) return false;
        if (!admission) {
          await session.send({ prompt, mode: 'immediate' });
          return true;
        }
        steering = true;
        try {
          const incomingIntent = request.roleModelIntent || request.autoWakeModelRouting?.intent;
          if (request.autoWakeModelRouting && !incomingIntent) return false;
          if (request.model && request.model !== 'auto'
            && request.model !== admission.selectedModel && request.model !== admission.catalogId) return false;
          if (incomingIntent) roleReasoningEffort(incomingIntent, roleEffort);
          if (request.reasoningEffort && request.reasoningEffort !== roleEffort) return false;
          const nextEstimate = estimatedPromptTokens + Buffer.byteLength(prompt);
          await runPreflight({ previous: admission, estimatedPromptTokens: nextEstimate, checkExistingContext: true });
          if (finished || aborted || ctx.signal?.aborted) return false;
          estimatedPromptTokens = nextEstimate;
          await session.send({ prompt, mode: 'immediate' });
          return true;
        } catch (error) {
          if (error?.code !== 'ROLE_MODEL_UNAVAILABLE') throw error;
          logger.warn('[copilot-worker] Steering model preflight refused:', error.message);
          return false;
        } finally {
          steering = false;
        }
      };
      const activeSessionKeys = new Set([ctx.sessionId, ctx.turnQueueKey || ctx.sessionId]);
      if (!ctx.participantId && ctx.hubSessionId) activeSessionKeys.add(ctx.hubSessionId);
      try {
        if (ctx.signal?.aborted) throw new Error('已取消执行');
        if (ctx.signal) ctx.signal.addEventListener('abort', onAbort, { once: true });
        const sdkAttachments = (ctx.attachments || [])
          .filter((a) => a && a.localPath)
          .map((a) => ({ type: 'file', path: a.localPath, displayName: a.filename || '' }));
        if (typeof ctx.onTool === 'function') ctx.onTool('正在思考…');
        if (nativeContextSessionId && (!await readNativeCompactionState()
          || nativeCompactionFailed || pendingCompactions.size > 0)) {
          throw Object.assign(new Error('SDK compaction is pending, failed, or unverified; a checkpoint is needed.'), {
            failurePhase: 'native_context', zeroSideEffect: true,
          });
        }
        if (nativeContextEligible) ctx.assertNativeContextBinding(session.sessionId);
        if (roleGated) {
          if (sdkAttachments.length !== (ctx.attachments || []).length) {
            throw modelPending('Copilot could not verify all attachments before sending.');
          }
          estimatedPromptTokens = await estimateRolePrompt({
            prompt: ctx.prompt, systemPrompt: systemPromptText, tools: sdkTools, attachments: sdkAttachments,
          });
          admission = await runPreflight({ estimatedPromptTokens, checkExistingContext: isResumedSession });
          telemetry.setEffectiveEffort(roleEffort);
          if (!isAsk && session.sessionId) persistSessionId(ctx.sessionId, String(session.sessionId));
        }
        if (ctx.signal?.aborted || aborted) throw new Error('Copilot turn cancelled.');
        turnStartedAt = Date.now();
        stopLease = startTurnLease({
          ...leaseBudgets, logger, label: 'Copilot SDK', softWrapUpMs,
          getLastActivity: () => lastActivity,
          isAwaitingApproval: () => awaitingApprovalCount > 0,
          onTimeout: triggerAbort,
          // Immediate may fall through to a new SDK turn; interactive wrapping stays in tool hooks.
          onSoftWrapUp: interactiveWrap ? undefined : steer,
        });
        enteredSendAndWait = true;
        askLifecycle?.submitted();
        interactiveWrap?.start();
        if (!isAsk) for (const key of activeSessionKeys) {
          activeSdkSessions.set(key, session);
          activeSdkSteers.set(key, steer);
        }
        const sendPromise = Promise.resolve(
          session.sendAndWait(
            {
              prompt: String(ctx.prompt || ''),
              ...(clientTurnId ? { clientTurnId } : {}),
              ...(sdkAttachments.length > 0 ? { attachments: sdkAttachments } : {}),
            },
            maxTurnTimeoutMs,
          ),
        );
        // Prevent unhandled rejection if guardPromise settles first and sendPromise rejects later
        sendPromise.catch(() => {});
        const response = await Promise.race([sendPromise, guardPromise]);
        finished = true;
        interactiveWrap?.stop();
        askLifecycle?.terminal(state.errors.length ? 'failed' : 'completed');
        if (ctx.signal && ctx.signal.aborted) throw new Error('Copilot turn cancelled.');
        if (state.errors.length > 0) throw new Error(state.errors[0]);
        finalizeCopilotText(state, ctx);
        const eventsModel = !strictModelObservation && !isAsk && effectiveSdkSid && (!state.observedModel || state.observedModel === 'auto')
          ? readCopilotSessionModel(effectiveSdkSid, { sessionStateRoot })
          : '';
        const responseModel = response?.type === 'assistant.message' && !response.agentId && !response.agent_id
          && !response.checkpoint && !response.data?.parentToolCallId
          && originatingMessageId && response.data?.originatingMessageId === originatingMessageId
          && typeof response.data?.model === 'string' ? response.data.model : '';
        const qualifiedResponse = qualifyModel(responseModel, response?.data?.providerId);
        const observedModel = strictModelObservation
          ? qualifiedResponse || (roleGated || responseModel === 'auto' ? '' : responseModel)
          : (state.observedModel && state.observedModel !== 'auto' ? state.observedModel : (eventsModel || state.observedModel || ''));
        let nativeContext = false;
        if (nativeContextEligible && session.sessionId && !nativeCompactionFailed
          && typeof session.rpc?.metadata?.contextInfo === 'function') {
          try {
            const { contextInfo } = await withBoundedTimeout(
              session.rpc.metadata.contextInfo({ promptTokenLimit: 0, outputTokenLimit: 0, resolveOutputTokenLimit: false }),
              Math.min(lifecycleTimeoutMs, 2000),
              'SDK context info timed out.',
            );
            const { compactionThreshold, promptTokenLimit } = contextInfo || {};
            nativeContext = Number.isFinite(promptTokenLimit) && promptTokenLimit > 0
              && Number.isFinite(compactionThreshold)
              && Math.abs(compactionThreshold - promptTokenLimit * nativeCompactionRatio) <= 1
              && await readNativeCompactionState()
              && !nativeCompactionFailed && pendingCompactions.size === 0;
          } catch (error) {
            logger.warn('[copilot-worker] SDK native context could not be verified:', error.message);
          }
        }
        healthy = true;
        return {
          text: state.fullText,
          ...(!isAsk && effectiveSdkSid ? { externalSessionId: effectiveSdkSid } : {}),
          ...(observedModel ? { effectiveModel: observedModel } : {}),
          ...(admission ? { selectedModel: admission.selectedModel, modelPreflight: admission.modelPreflight } : {}),
          ...(nativeContext ? { nativeContext: true } : {}),
          telemetry: telemetry.snapshot(),
        };
      } catch (error) {
        if (!enteredSendAndWait && ['native_context', 'model_pending'].includes(error?.failurePhase)) throw error;
        const err = retainTurnContext(error, state.fullText, effectiveSdkSid);
        err.telemetry = telemetry.snapshot();
        if (admission) {
          err.selectedModel = admission.selectedModel;
          err.modelPreflight = admission.modelPreflight;
        }
        err.failurePhase = 'mid_turn';
        err.zeroSideEffect = false;
        // The SDK's own maximum-wait timer may win the race at the same deadline.
        if (turnStartedAt !== undefined && !ctx.signal?.aborted && Date.now() - turnStartedAt >= maxTurnTimeoutMs) {
          err.timedOut = true;
          err.code = 'TURN_MAX_TIMEOUT';
        }
        triggerAbort(err);
        throw err;
      } finally {
        finished = true;
        if (enteredSendAndWait) interactiveWrap?.stop();
        stopLease?.();
        if (askAborted && askTurnStarted && aborted) {
          // An abort RPC or wait timeout alone does not mean the isolated turn stopped.
          await withAbortSignal(() => askAborted, AbortSignal.timeout(1200)).catch((error) => {
            if (error.name !== 'TimeoutError') throw error;
          });
        }
        for (const key of activeSessionKeys) {
          if (activeSdkSessions.get(key) === session) activeSdkSessions.delete(key);
          if (activeSdkSteers.get(key) === steer) activeSdkSteers.delete(key);
        }
        if (ctx.signal) ctx.signal.removeEventListener('abort', onAbort);
        if (typeof unsub === 'function') unsub();
      }
    } catch (error) {
      reconnect = retryDisconnected && !enteredSendAndWait && lease?.reused && !askSession && !askSignal?.aborted
        && /connection (?:closed|disposed|lost)|not connected|disconnected|EPIPE|ECONNRESET/i.test(error?.message || '');
      if (!reconnect) {
        if (error && typeof error === 'object') {
          if (roleGated && !enteredSendAndWait && !ctx.signal?.aborted
            && (isCopilotAuthError(error.message) || error.failurePhase === 'pre_start')) {
            throw modelPending('The Copilot runtime could not start an authenticated role preflight.');
          }
          if (!error.telemetry) {
            error.telemetry = telemetry.snapshot();
          }
          const snap = error.telemetry;
          const hasPartial = Boolean(typeof error.partialText === 'string' && error.partialText.trim());
          const authFailure = isCopilotAuthError(error.message || '');
          const abortedNow = Boolean(ctx.signal?.aborted || askSignal?.aborted);
          const isPreStartZeroSideEffect = !enteredSendAndWait
            && (!snap || Number(snap.toolCalls || 0) === 0)
            && !hasPartial
            && !abortedNow
            && !authFailure;
          if (!error.failurePhase) {
            error.failurePhase = enteredSendAndWait ? 'mid_turn' : 'pre_start';
          }
          if (typeof error.zeroSideEffect !== 'boolean') {
            error.zeroSideEffect = isPreStartZeroSideEffect;
          }
        }
        throw error;
      }
    } finally {
      if (isAsk) {
        if (healthy && askSession) {
          try {
            await withBoundedTimeout(withAbortSignal(
              () => typeof askSession.disconnect === 'function'
                ? askSession.disconnect()
                : client.deleteSession(askSession.sessionId),
              askSignal,
            ), 3000, 'Scoped Copilot session cleanup timed out');
          } catch {
            healthy = false;
            if (!askSignal?.aborted) logger.warn('[copilot-worker] Scoped Copilot session cleanup failed; retiring client.');
          }
        }
        if (lease) {
          if (handle !== lease.client) {
            await destroyScopedClient(handle, !healthy);
            await lease.release(false);
          } else {
            await lease.release(healthy && !askSignal?.aborted);
          }
        } else {
          await destroyScopedClient(handle, !healthy);
        }
      } else {
        await safeStopClient(client);
      }
    }
    return runViaSdk(ctx, false);
  }

  return {
    askAttemptEvidence: true,
    getSkillBudgetInfo() {
      return skillBudgetInfo ? { ...skillBudgetInfo } : null;
    },
    async steer(sessionId, { prompt, ...request }) {
      const steer = activeSdkSteers.get(sessionId);
      return steer ? steer(String(prompt || ''), request) : false;
    },
    listMcpServers(opts) {
      return mcpController.listMcpServers(opts);
    },
    startMcpOAuth(opts) {
      return mcpController.startMcpOAuth(opts);
    },
    completeMcpOAuth(opts) {
      return mcpController.completeMcpOAuth(opts);
    },
    reconnectMcpServer(opts) {
      return mcpController.reconnectMcpServer(opts);
    },
    toggleMcpServer(opts) {
      return mcpController.toggleMcpServer(opts);
    },
    disposeMcpSessions() {
      return mcpController.disposeAll();
    },
    stop() {
      return Promise.all([askPool.stop(), mcpController.disposeAll()]);
    },
    async runTurn(turnCtx) {
      if (ownerOnly && (!turnCtx.member || turnCtx.member.role !== 'owner')) {
        throw new Error('安全策略拦截：Copilot 节点默认仅允许管理员（owner）使用。');
      }
      const roleGated = Boolean(turnCtx.roleModelIntent || turnCtx.autoWakeModelRouting);
      if (roleGated && engine !== 'sdk') {
        throw modelPending('The Copilot SDK is required for role model preflight.');
      }
      if (turnCtx.externalSessionId && !turnCtx.isSuperMasterAsk) {
        const safeSid = String(turnCtx.externalSessionId).replace(/[^a-zA-Z0-9._-]/g, '');
        const sessDir = path.join(sessionStateRoot, safeSid);
        if (safeSid && isSessionBusy(sessDir)) {
          throw new Error(
            '该会话正在 Copilot Desktop App 中运行并持锁（当前为只读观战模式）。请点击「引用到新网页对话」发起新任务，或等待桌面端空闲后再续聊。',
          );
        }
      }
      const epochNum = Number(turnCtx.sessionEpoch || 0);
      const effectiveCtx = {
        ...turnCtx,
        ...(turnCtx.isSuperMasterAsk ? { executionMode: 'readonly', autoApprove: false } : {}),
        turnQueueKey: turnCtx.sessionId,
        ...(epochNum > 0 && !turnCtx.externalSessionId
          ? { sessionId: `${turnCtx.sessionId}#e${Math.floor(epochNum)}` }
          : {}),
      };
      const attachModel = (res, trusted = true) => {
        if (!res || typeof res !== 'object') return { modelConfirmed: false };
        if (!trusted && effectiveCtx.strictModelObservation) {
          const { effectiveModel: _unverified, ...rest } = res;
          return { ...rest, modelConfirmed: false };
        }
        const confirmed = Boolean(res.effectiveModel && res.effectiveModel !== 'auto');
        return { ...res, modelConfirmed: confirmed };
      };
      const restricted = isRestrictedToolMode(effectiveCtx) || effectiveCtx.disableMcp === true || Boolean(effectiveCtx.requiredMcp);
      const nativeEligible = !effectiveCtx.isSuperMasterAsk && effectiveCtx.nativeContextEligible === true;
      // Re-read the epoch binding: a replacement worker can start before its predecessor drains.
      const bindingKey = effectiveCtx.sessionId;
      const nativeFailure = (message) => Object.assign(new Error(message), { failurePhase: 'native_context', zeroSideEffect: true });
      const getNativeBinding = () => {
        try {
          return readNativeBinding(bindingKey);
        } catch (error) {
          throw nativeFailure(`Could not read the native context binding: ${error.message}`);
        }
      };
      const localBinding = nativeEligible ? getNativeBinding() : '';
      if (nativeEligible && (effectiveCtx.nativeContextNeedsCheckpoint || localBinding === '!checkpoint')) {
        throw nativeFailure('This Super Master runner needs a context checkpoint before it can continue.');
      }
      if (nativeEligible && localBinding) effectiveCtx.nativeContextSessionId ||= localBinding;
      if (nativeEligible) effectiveCtx.assertNativeContextBinding = (openedId) => {
        const latestBinding = getNativeBinding();
        if (latestBinding && latestBinding !== openedId) {
          throw nativeFailure('This Super Master runner needs a context checkpoint before it can continue.');
        }
      };
      const needsNativeResume = nativeEligible && Boolean(effectiveCtx.nativeContextSessionId);
      if (needsNativeResume && engine !== 'sdk' && !restricted) {
        writeNativeBinding(bindingKey, '!checkpoint');
        throw nativeFailure('The active Super Master context requires the Copilot SDK; a checkpoint is needed before continuing.');
      }
      if (engine === 'sdk' || restricted) {
        try {
          const result = await runViaSdk(effectiveCtx);
          if (nativeEligible && result.nativeContext) {
            if (!writeNativeBinding(bindingKey, result.externalSessionId)) delete result.nativeContext;
          } else if (needsNativeResume) writeNativeBinding(bindingKey, '!checkpoint');
          return attachModel(result);
        } catch (err) {
          if (effectiveCtx.signal && effectiveCtx.signal.aborted) {
            throw err;
          }
          const msg = err && err.message ? err.message : String(err || '');
          if (err?.failurePhase === 'model_pending') throw err;
          if (roleGated && err?.isSdkUnavailable) throw modelPending('The Copilot SDK is required for role model preflight.');
          if (needsNativeResume) {
            writeNativeBinding(bindingKey, '!checkpoint');
            if (err?.failurePhase !== 'mid_turn') {
              throw nativeFailure(formatCopilotError(msg, copilotBin));
            }
          }
          if (isCopilotAuthError(msg)) {
            err.message = formatCopilotError(msg, copilotBin);
            throw err;
          }
          if (!err || !err.isSdkUnavailable) {
            const failure = err instanceof Error ? err : new Error(msg);
            if (err && typeof err === 'object') {
              if (err.telemetry && !failure.telemetry) failure.telemetry = err.telemetry;
              if (err.failurePhase && !failure.failurePhase) failure.failurePhase = err.failurePhase;
              if (typeof err.zeroSideEffect === 'boolean' && typeof failure.zeroSideEffect !== 'boolean') {
                failure.zeroSideEffect = err.zeroSideEffect;
              }
            }
            failure.message = formatCopilotError(msg, copilotBin);
            throw failure;
          }
          if (needsNativeResume) throw err;
          if (restricted) {
            throw new Error('Restricted tool modes require @github/copilot-sdk; ACP/CLI cannot enforce session tool visibility. Install the SDK before retrying.');
          }
          if (isCopilotRuntimeBin(copilotBin)) {
            throw new Error(
              `Copilot SDK 依赖不可用（${sanitizeRelayText(msg, 240)}），且当前 COPILOT_CLI_BIN（${copilotBin}）指向仅支持 SDK 模式的 copilot-runtime，无法降级到 --acp。请在宿主机安装 @github/copilot-sdk，或将 COPILOT_CLI_BIN 指向完整版 copilot CLI。`,
            );
          }
          logger.warn('[copilot-worker] SDK package unavailable, falling back to ACP:', msg);
        }
      }
      if (effectiveCtx.strictModelObservation && effectiveCtx.model?.includes('/')) {
        throw modelPending('The Copilot SDK is required to verify this turn’s model selection.');
      }
      if (engine === 'cli') {
        return attachModel(await runViaCli(effectiveCtx), false);
      }
      if (isCopilotRuntimeBin(copilotBin)) {
        throw new Error(
          formatCopilotError(
            "copilot-runtime: unsupported mode '--acp'; this executable only provides the SDK JSON-RPC server",
            copilotBin,
          ),
        );
      }
      return attachModel(await runViaAcp(effectiveCtx), false);
    },
  };
}

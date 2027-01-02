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
import { formatHubToolError } from '../../shared/interactive-wrap.mjs';
import { createReadonlyToolExecutor } from '../../shared/readonlyToolExecutor.mjs';
import { fingerprintRunawayArgs, fingerprintRunawayOutcome, hasRunawayOutcome } from '../../shared/runawayGuard.mjs';
import { guardCopilotToolResult, guardToolInputArgs, isStackChanVoicePrompt, resolveToolGuardConfig } from '../../shared/toolGuards.mjs';
import { TOOL_TRACE_ID_LIMIT } from '../../shared/tool-trace.mjs';
import { isHubImageTool } from '../../shared/tool-image-files.mjs';
import { classifyToolFailure, safeToolIdentifier } from '../../shared/tool-telemetry.mjs';
import { createWorkflowRunTracker, executeWorkflowResume } from '../../shared/workflow.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import {
  DEFAULT_SOFT_WRAP_UP_MS, MAX_BOUNDED_ASK_TIMEOUT_MS, DEFAULT_TOOL_STALL_TIMEOUT_MS,
  WORK_ORDER_TOOL_STALL_TIMEOUT_MS, DEFAULT_TOOL_STALL_HARD_CAP_MS, DEFAULT_TOOL_STALL_WARN_MS,
  DEFAULT_LEASE_EXTEND_MS, DEFAULT_ACTIVE_GRACE_MS,
  validateTurnBudgets, retainTurnContext, startTurnLease, trackTurnActivity,
} from './turnLease.mjs';
import { createProcessTreeLivenessProbe } from './processLiveness.mjs';
import {
  normalizeContextTier, isReasoningEffortUnsupportedError,
  planWarmContextTierTransition, switchWarmModelWithFallbacks, openSdkSessionWithOptionFallbacks,
} from './contextTier.mjs';
import { applySessionReasoningEffortDowngrade, normalizeReasoningEffortForModel, runSdkSendWithEffortFallback } from './reasoningFallback.mjs';
import { stripVTControlCharacters } from 'node:util';
import { expandHomeDir, resolveSkillDirectories, scanSkillBudget } from '../../shared/skillBudget.mjs';
import { DEFAULT_TASK_COMPLETE_SETTLE_GRACE_MS, createFleetLifecycleTracker, createTaskCompleteSettleGuard, hasActiveSdkBackgroundTasks, runSdkTurnWithFleetFallback, stripFleetSlashPrefix } from './fleet.mjs';
import { copilotReplyEvidence, recordCopilotReplyModel, resetCopilotReplyEvidence } from './replyEvidence.mjs';
export { resolveSkillDirectories, scanSkillBudget, stripFleetSlashPrefix };
import {
  GITHUB_MCP_READ_TOOLS,
  adoMcpToolServer,
  isAdoMcpServer,
  isAdoMcpTool,
  isGitHubMcpTool,
  isReadonlyDiagnosticTool,
  isTurnReadonlyDiagnostic,
  isSuperMasterRestrictedLocalEditPolicy,
  isToolAllowedUnderLocalEditPolicy,
  isTurnLifecycleToolName,
  SUPER_MASTER_HUB_ORCHESTRATION_TOOLS,
  SUPER_MASTER_PROJECT_TOOLS,
  isPermissionAllowedUnderLocalEditPolicy,
  isRestrictedToolMode,
  READONLY_EXCLUDED_TOOLS,
  toolPolicyPrompt,
} from '../../shared/policy.mjs';
import { normalizeModelId, serializeModelList } from './models.mjs';
import { buildCopilotClientOptions, loadCopilotSdk, resolveEffectiveCopilotBin } from './sdkLoader.mjs';
import { createCopilotQuotaCollector, readCopilotUsageEvent } from './copilotQuota.mjs';
import { createTurnRuntimeMetrics } from '../../shared/bridge/telemetry.mjs';
import { readCopilotAccountsSnapshot, resolveCopilotAccountContext } from './copilotAccounts.mjs';
import { createAskClientPool } from './ask-client-pool.mjs';
import {
  createTurnClientPool, DEFAULT_TURN_POOL_MAX, DEFAULT_TURN_SESSION_IDLE_MS, DEFAULT_TURN_CLIENT_IDLE_MS,
} from './turn-client-pool.mjs';
import {
  BUILTIN_GITHUB_MCP, BUILTIN_MCP_NAMES, isBuiltinGitHubMcpName, resolveAskMcpScope, verifyBuiltinGitHubMcp,
} from './ask-mcp-scope.mjs';
import { parseCopilotVersion, compareCopilotVersion } from './copilotVersion.mjs';
import { createMcpController, handleSdkMcpEvent, readDisabledMcpServers } from './mcp.mjs';
import { extractToolDetail, sanitizeRelayText } from './sanitize.mjs';
import {
  defaultSessionStateRoot,
  extractModelFromCopilotEvent,
  hasCopilotWorkToolRequests,
  isSessionBusy,
  readCopilotSessionModel,
} from './sessions.mjs';

export const DEFAULT_TURN_TIMEOUT_MS = 3600 * 1000;
export const DEFAULT_IDLE_TIMEOUT_MS = 600 * 1000;
export const DEFAULT_AUTOPILOT_MAX_CONTINUES = 5;
const MAX_AUTOPILOT_CONTINUES = 50;
const NATIVE_AGENT_MODES = new Set(['interactive', 'plan', 'autopilot']);

function normalizeNativeAgentMode(raw) {
  const candidate = raw && typeof raw === 'object' ? raw.mode : raw;
  const value = String(candidate || '').trim().toLowerCase();
  return NATIVE_AGENT_MODES.has(value) ? value : '';
}

function resolveAutopilotMaxContinues(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return DEFAULT_AUTOPILOT_MAX_CONTINUES;
  const value = Number(raw);
  if (!Number.isFinite(value)) return DEFAULT_AUTOPILOT_MAX_CONTINUES;
  return Math.max(0, Math.min(MAX_AUTOPILOT_CONTINUES, Math.floor(value)));
}

function configuredTurnTimeoutMs() {
  const raw = process.env.COPILOT_TURN_TIMEOUT_MS;
  if (raw === undefined) return DEFAULT_TURN_TIMEOUT_MS;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 60000 || value > 7200000) {
    throw new RangeError('COPILOT_TURN_TIMEOUT_MS must be a finite duration between 60000 and 7200000 ms');
  }
  return value;
}

const COPILOT_AUTH_ERROR_RE = /authentication required|not authenticated|no authentication|not signed in|not logged in|please run [`'"]?copilot login|unauthorized/i;
const GITHUB_AUTH_ERROR_RE = /bad credentials|http 401\b|401 unauthorized|gh auth login|refresh_expired/i;
const SDK_DISCONNECT_RE = /connection (?:closed|disposed|lost)|not connected|disconnected|EPIPE|ECONNRESET/i;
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
  return READONLY_EXCLUDED_TOOL_SET.has(lower) || PRE_TOOL_USE_UNSAFE_RE.test(lower)
    || ((isGitHubMcpTool(lower) || isAdoMcpTool(lower)) && !isToolAllowedUnderLocalEditPolicy(lower, 'readonly'));
}

function extractHookMcpServerPrefix(toolName) {
  const lower = String(toolName || '').trim().toLowerCase();
  if (!lower) return '';
  const adoServer = adoMcpToolServer(lower);
  if (adoServer) return adoServer;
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

function isLocalProjectToolRequest(req, lowerToolName) {
  return SUPER_MASTER_PROJECT_TOOLS.has(lowerToolName) && !req.serverName
    && String(req.kind || '').trim().toLowerCase() !== 'mcp';
}

function isLocalDiagnosticToolRequest(req, lowerToolName) {
  return isReadonlyDiagnosticTool(lowerToolName) && !req.serverName
    && String(req.kind || '').trim().toLowerCase() !== 'mcp';
}

function isOtherHubOrchestrationTool(lowerToolName) {
  return SUPER_MASTER_HUB_ORCHESTRATION_TOOLS.has(lowerToolName) && !SUPER_MASTER_PROJECT_TOOLS.has(lowerToolName);
}

function readonlyAdoPermission(req, lowerToolName, isAsk, mcpScopeName) {
  const nameServer = extractHookMcpServerPrefix(lowerToolName);
  if (!isAdoMcpServer(nameServer) && !isAdoMcpServer(req.serverName)) return null;
  return (!isAsk || isScopedMcpServerMatch(req.serverName || nameServer, mcpScopeName))
    && isPermissionAllowedUnderLocalEditPolicy(req, 'readonly');
}

function isReadonlyHookPermissionAllowed(req, { isAsk, isBgResearch = false, hasUserInputHandler, mcpScopeName = '' } = {}) {
  const reqToolName = String((req && req.toolName) || '').trim();
  if (!reqToolName) return false;
  if (req && (req.readOnly === false || req.managedApprovalRequired === true || req.requestSandboxBypass === true)) {
    return false;
  }
  const lowerToolName = reqToolName.toLowerCase();
  const adoPermission = readonlyAdoPermission(req, lowerToolName, isAsk && !isBgResearch, mcpScopeName);
  if (adoPermission !== null) return adoPermission;
  if (lowerToolName === 'ask_user') return hasUserInputHandler === true && !String(req.serverName || '').trim();
  if (isTurnLifecycleToolName(lowerToolName)) return isPermissionAllowedUnderLocalEditPolicy(req, 'readonly');
  if (isPreToolUseUnsafeReadonlyTool(lowerToolName)) return false;
  if (isAsk) {
    if (isOtherHubOrchestrationTool(lowerToolName) && !(isBgResearch && lowerToolName === 'get_quick_summary')) return false;
    if (!isBgResearch) {
      if (req && req.serverName && !isScopedMcpServerMatch(req.serverName, mcpScopeName)) {
        return false;
      }
      const mcpPrefix = extractHookMcpServerPrefix(lowerToolName);
      if (mcpPrefix && !isScopedMcpServerMatch(mcpPrefix, mcpScopeName)) {
        return false;
      }
    }
  }
  const effectiveToolName = (req && req.serverName && !extractHookMcpServerPrefix(lowerToolName))
    ? `${normalizeScopedMcpServerName(req.serverName, mcpScopeName)}-${reqToolName}`
    : reqToolName;
  return isToolAllowedUnderLocalEditPolicy(effectiveToolName, 'readonly') === true;
}

const REASONING_EFFORT_RANK = Object.freeze({ none: 0, low: 1, medium: 2, high: 3, xhigh: 4, max: 5 });

function normalizeReasoningEffort(effort) {
  const normalized = String(effort || '').trim().toLowerCase();
  return Object.hasOwn(REASONING_EFFORT_RANK, normalized) ? normalized : '';
}

function createTurnTelemetryTracker(startedAt = Date.now(), { requestedEffort = '', requestedContextTier = '', requestedAgentMode = '' } = {}) {
  const deniedTools = [];
  const deniedToolSet = new Set();
  const deniedKinds = [];
  const deniedKindSet = new Set();
  const normalizedReq = normalizeReasoningEffort(requestedEffort);
  const normalizedContextTier = normalizeContextTier(requestedContextTier);
  let effortFallback = false;
  let contextTierFallback = false;
  let reqAgentMode = normalizeNativeAgentMode(requestedAgentMode);
  let effAgentMode = '';
  let agentModeFallback = false;
  let firstDeltaAt = null;
  let delegatedMaxEffort = '';
  let clientStartMs = null;
  let sessionOpenMs = null;
  let clientReused;
  let sessionReused;
  const counts = { toolCalls: 0, toolSuccesses: 0, toolFailures: 0, permissionDenials: 0, preToolUseDenials: 0 };
  const rt = createTurnRuntimeMetrics({ startedAt });
  const markFirstOutput = () => { if (firstDeltaAt === null) firstDeltaAt = Date.now(); };
  return {
    rt,
    recordFirstOutput: markFirstOutput,
    recordDelta(chunk) { if (String(chunk || '').length > 0) markFirstOutput(); },
    setPhaseTiming(timing = {}) {
      if (Number.isFinite(timing.clientStartMs)) clientStartMs = Math.max(0, Math.round(timing.clientStartMs));
      if (Number.isFinite(timing.sessionOpenMs)) sessionOpenMs = Math.max(0, Math.round(timing.sessionOpenMs));
      if (typeof timing.clientReused === 'boolean') clientReused = timing.clientReused;
      if (typeof timing.sessionReused === 'boolean') sessionReused = timing.sessionReused;
    },
    setAgentMode({ requested = '', effective = '', fallback = null } = {}) {
      const normReq = normalizeNativeAgentMode(requested);
      const normEff = normalizeNativeAgentMode(effective);
      if (normReq) reqAgentMode = normReq;
      if (normEff) effAgentMode = normEff;
      if (typeof fallback === 'boolean') agentModeFallback = fallback;
    },
    observeAgentMode(mode) {
      const norm = normalizeNativeAgentMode(mode);
      if (!norm) return;
      effAgentMode = norm;
      if (reqAgentMode === 'autopilot' && norm !== 'autopilot') agentModeFallback = true;
    },
    recordEffortFallback() { effortFallback = true; },
    recordContextTierFallback() { contextTierFallback = true; },
    recordDelegatedEffort(effort) {
      const norm = normalizeReasoningEffort(effort);
      if (!norm) return;
      if (!delegatedMaxEffort || REASONING_EFFORT_RANK[norm] > REASONING_EFFORT_RANK[delegatedMaxEffort]) {
        delegatedMaxEffort = norm;
      }
    },
    recordToolStart(toolName) {
      markFirstOutput();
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
        ...(normalizedReq ? { requestedEffort: normalizedReq } : {}),
        effortFallback,
        ...(normalizedContextTier ? { requestedContextTier: normalizedContextTier } : {}),
        ...(contextTierFallback ? { contextTierFallback: true } : {}),
        ...(reqAgentMode ? { requestedAgentMode: reqAgentMode } : {}),
        ...(effAgentMode ? { effectiveAgentMode: effAgentMode } : {}),
        ...(agentModeFallback ? { agentModeFallback: true } : {}),
        ...(clientStartMs !== null ? { clientStartMs } : {}),
        ...(sessionOpenMs !== null ? { sessionOpenMs } : {}),
        ...(typeof clientReused === 'boolean' ? { clientReused } : {}),
        ...(typeof sessionReused === 'boolean' ? { sessionReused } : {}),
        ...(delegatedMaxEffort ? { delegatedMaxEffort } : {}),
        ...rt.snapshot(),
      };
    },
  };
}

export function isCopilotAuthError(message) {
  const text = String(message || '');
  if (GITHUB_AUTH_ERROR_RE.test(text)) return false;
  return COPILOT_AUTH_ERROR_RE.test(text);
}

export function isCopilotRuntimeBin(copilotBin = '') {
  return COPILOT_RUNTIME_BIN_RE.test(String(copilotBin || '').trim());
}

export function formatCopilotError(rawMessage, copilotBin = 'copilot') {
  const cleaned = sanitizeRelayText(rawMessage, 400);
  if (isCopilotAuthError(cleaned)) {
    const bin = String(copilotBin || 'copilot').trim() || 'copilot';
    const loginCmd = bin === 'copilot' || isCopilotRuntimeBin(bin)
      ? 'copilot login --device-code'
      : `& "${bin}" login`;
    return `Copilot CLI 尚未登录认证（${cleaned}）。请直接在对话中点击「登录 Copilot」，或在宿主机终端执行一次：${loginCmd}，完成 GitHub OAuth 授权后直接重试对话即可。`;
  }
  if (COPILOT_UNSUPPORTED_ACP_RE.test(cleaned)) {
    const bin = String(copilotBin || 'copilot-runtime').trim() || 'copilot-runtime';
    return `当前 COPILOT_CLI_BIN（${bin}）指向仅支持 SDK 模式的 copilot-runtime，不支持 --acp（${cleaned}）。请使用默认 SDK 引擎并确认已安装 @github/copilot-sdk，或将 COPILOT_CLI_BIN 指向完整版 copilot CLI。`;
  }
  return cleaned;
}

function stripJsonComments(raw) {
  const text = String(raw || '').replace(/^\uFEFF/, '');
  let out = '';
  let inString = false;
  let escaped = false;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < text.length && text[i] !== '\n' && text[i] !== '\r') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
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
    const parsed = JSON.parse(stripJsonComments(raw));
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
  'COPILOT_GITHUB_TOKEN',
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
const MAX_ACTIVE_SUBAGENTS = 32;
const TOOL_PROGRESS_THROTTLE_MS = 1200;
const SHELL_OUTPUT_THROTTLE_MS = 2000;
const SUBAGENT_HINT_THROTTLE_MS = 1500;

function extractLastPrintableLine(raw, maxLen = 160) {
  const lines = String(raw || '').split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const cleaned = sanitizeRelayText(lines[i], maxLen).replace(/\s+/g, ' ').trim();
    if (cleaned && /[a-zA-Z0-9\u4e00-\u9fff]/.test(cleaned)) {
      return cleaned;
    }
  }
  return '';
}

function getToolCallId(data) {
  const id = data.toolCallId || data.callId || data.id;
  return typeof id === 'string' && id.length <= 256 ? id : '';
}

function fingerprintCopilotOutcome(data, toolName) {
  const result = data.result;
  return fingerprintRunawayOutcome(data.success, result?.structuredContent ?? result?.content ?? result?.contents ?? result, data.error ?? result?.error, { toolName });
}

function resolveAbortError(signal, { preferReason = false } = {}) {
  const reason = signal?.reason;
  if (reason && (preferReason || reason.code === 'TURN_RUNAWAY_BREACH')) {
    return reason instanceof Error ? reason : new Error(String(reason.message || reason));
  }
  return new Error('已取消执行');
}

/**
 * Parses one line from `copilot -p --output-format json --stream on` (JSONL)
 * and emits deltas/tools while isolating subagent events (`agentId`).
 */
function hasCopilotProgress(type, data) {
  if (type === 'tool.shell_output') return typeof data.text === 'string' && data.text.length > 0;
  if (type === 'tool.execution_partial_result') return typeof data.partialOutput === 'string' && data.partialOutput.length > 0;
  if (type === 'tool.execution_progress') return Boolean(data.progressMessage || data.structuredContent);
  if (type === 'assistant.server_tool_progress') return Boolean(data.kind && data.status);
  if (type === 'subagent.started' || type === 'subagent.completed' || type === 'subagent.failed'
    || type === 'session.background_tasks_changed' || type === 'assistant.turn_start') return true;
  return /^assistant\.(?:message|reasoning)(?:_delta)?$/.test(type) && Boolean(data.deltaContent || data.content);
}

export function processCopilotJsonlEvent(ev, state, { onDelta, onReset, onTool, onDeliveryLifecycle, onSubagentEvent, onWorkflowEvent } = {}) {
  if (!ev || typeof ev !== 'object' || ev.checkpoint === true) return;
  const etype = String(ev.type || '');
  const data = ev.data && typeof ev.data === 'object' ? ev.data : ev;
  const toolEvent = etype === 'tool.execution_start' || etype === 'tool.execution_complete';
  const agentId = String(ev.agentId || ev.agent_id || (toolEvent && data.agentId) || '').trim();
  const callId = getToolCallId({ toolCallId: data.toolCallId, callId: data.callId });

  if (etype === 'subagent.started' || etype === 'subagent.completed' || etype === 'subagent.failed') {
    const label = String(data.agentDisplayName || data.agentName || 'subagent');
    const safeLabel = sanitizeRelayText(label, 60) || 'subagent';
    const agentType = sanitizeRelayText(String(data.agentName || data.agentType || ''), 48);
    const subId = String(data.agentId || agentId || data.toolCallId || '').trim();
    const now = Date.now();
    let finalSteps = 0;
    let resolvedAgentType = agentType;
    if (subId) {
      const subs = state.activeSubagents ??= new Map();
      if (etype === 'subagent.started') {
        if (!subs.has(subId) && subs.size >= MAX_ACTIVE_SUBAGENTS) subs.delete(subs.keys().next().value);
        subs.set(subId, { label: safeLabel, agentType, steps: 0 });
      } else {
        const entry = subs.get(subId);
        finalSteps = entry && typeof entry === 'object' ? Number(entry.steps) || 0 : 0;
        resolvedAgentType ||= (entry && typeof entry === 'object' && entry.agentType) || '';
        subs.delete(subId);
      }
    }
    const stage = etype === 'subagent.started' ? '子代理启动' : etype === 'subagent.failed' ? '子代理失败' : '子代理完成';
    onTool(finalSteps > 0 ? `${stage}：${safeLabel}（共 ${finalSteps} 步）` : `${stage}：${safeLabel}`);
    onSubagentEvent?.({ type: etype.slice('subagent.'.length), subId, label: safeLabel, ...(resolvedAgentType ? { agentType: resolvedAgentType } : {}), steps: finalSteps, at: now });
    if (typeof onDeliveryLifecycle === 'function') {
      if (data.deliveryLifecycle && typeof data.deliveryLifecycle === 'object') {
        onDeliveryLifecycle(data.deliveryLifecycle);
      } else {
        // Native Copilot subagent events are display-only and do not establish readonly Critic scope or delivery SHA.
        onDeliveryLifecycle({
          kind: 'subagent',
          ref: String(data.agentId || agentId || data.agentName || label).slice(0, 120),
          status: etype === 'subagent.started' ? 'in_progress' : etype === 'subagent.failed' ? 'failed' : 'completed',
          source: {
            adapter: 'copilot-cli',
            channel: 'subagent_display',
            authoritative: false,
            deliveryBound: false,
            readOnlyScopeVerified: false,
            unsupportedReason: 'copilot_subagent_display_only',
          },
        });
      }
    }
    return;
  }
  if (data.deliveryLifecycle && typeof data.deliveryLifecycle === 'object' && typeof onDeliveryLifecycle === 'function') {
    onDeliveryLifecycle(data.deliveryLifecycle);
  }

  // Isolate subagent text from main assistant bubble (Example-portal lesson),
  // while surfacing throttled progress hints with accurate step counts without emitting root ToolTrace steps.
  if (agentId) {
    const subs = state.activeSubagents;
    const rawEntry = subs?.get(agentId);
    const now = Date.now();
    if (etype === 'tool.execution_start') {
      const rawName = String(data.toolName || data.name || '');
      if (!isTurnLifecycleToolName(rawName)) {
        const map = state.activeSubagents ??= new Map();
        const entry = rawEntry && typeof rawEntry === 'object'
          ? rawEntry
          : { label: typeof rawEntry === 'string' && rawEntry ? rawEntry : 'subagent', steps: 0 };
        if (!rawEntry) {
          if (map.size >= MAX_ACTIVE_SUBAGENTS) map.delete(map.keys().next().value);
          map.set(agentId, entry);
        } else if (typeof rawEntry === 'string') {
          map.set(agentId, entry);
        }
        if (callId) {
          const ids = entry.toolIds ??= new Map();
          if (ids.has(callId)) return;
          if (ids.size >= MAX_ACTIVE_TOOLS) ids.delete(ids.keys().next().value);
          ids.set(callId, rawName);
        }
        entry.steps += 1;
        onSubagentEvent?.({ type: 'step', subId: agentId, label: entry.label, ...(entry.agentType ? { agentType: entry.agentType } : {}), steps: entry.steps, toolName: rawName, callId, argsHash: fingerprintRunawayArgs(data.arguments), at: now });
        if (!state.lastSubagentHintAt || now - state.lastSubagentHintAt >= SUBAGENT_HINT_THROTTLE_MS) {
          state.lastSubagentHintAt = now;
          const toolName = sanitizeRelayText(rawName, 60) || 'tool';
          const detail = extractToolDetail(rawName || 'tool', data.arguments);
          const prefix = `子代理 ${entry.label}（第 ${entry.steps} 步）`;
          onTool(detail ? `${prefix}：正在调用 ${toolName}：${detail}` : `${prefix}：正在调用 ${toolName}…`);
        }
      }
    } else if (etype === 'tool.execution_complete' && callId) {
      const subToolName = sanitizeRelayText(String(data.toolName || data.name || (rawEntry && typeof rawEntry === 'object' ? rawEntry.toolIds?.get(callId) : '') || ''), 80);
      const success = data.success !== false && !data.error;
      onSubagentEvent?.({ type: 'tool_finish', subId: agentId, callId, ...(subToolName ? { toolName: subToolName } : {}), success, ...(!success ? { errorKind: classifyToolFailure(data.error, data.result) } : {}), at: now, ...fingerprintCopilotOutcome(data, subToolName) });
    } else if (etype === 'assistant.intent') {
      const intent = sanitizeRelayText(data.intent || data.text || '', 100);
      if (intent && (!state.lastSubagentHintAt || now - state.lastSubagentHintAt >= SUBAGENT_HINT_THROTTLE_MS)) {
        state.lastSubagentHintAt = now;
        const subLabel = rawEntry && typeof rawEntry === 'object'
          ? rawEntry.label
          : (typeof rawEntry === 'string' && rawEntry ? rawEntry : 'subagent');
        const steps = rawEntry && typeof rawEntry === 'object' ? Number(rawEntry.steps) || 0 : 0;
        const prefix = steps > 0 ? `子代理 ${subLabel}（第 ${steps} 步）` : `子代理 ${subLabel}`;
        onTool(`${prefix}：${intent}`);
      }
    }
    return;
  }

  const evModel = extractModelFromCopilotEvent(ev);
  if (evModel && (evModel !== 'auto' || !state.observedModel)) {
    state.observedModel = evModel;
  }

  const archiveTransition = () => {
    resetCopilotReplyEvidence(state);
    const text = state.fullText;
    if (text) {
      if (text.trim()) state.lastTransitionText = text;
      state.fullText = '';
      onReset?.({ archivedText: sanitizeRelayText(text, Infinity).trim() });
    }
    state.needsParagraphBreak = false;
  };
  if (etype === 'assistant.message_delta') {
    const chunk = String(data.deltaContent || data.delta || data.text || '');
    const msgId = String(data.messageId || '');
    if (chunk) {
      state.pendingTransitionEcho = '';
      if (msgId) state.streamedMsgIds.add(msgId);
      if (chunk.trim()) state.textAfterLastWorkTool = true;
      let out = chunk;
      if (state.needsParagraphBreak && state.fullText.trim() && chunk.trim()) {
        if (!state.fullText.endsWith('\n\n') && !chunk.startsWith('\n\n')) {
          const sep = state.fullText.endsWith('\n') || chunk.startsWith('\n') ? '\n' : '\n\n';
          out = sep + chunk;
        }
        state.needsParagraphBreak = false;
      }
      state.fullText += out;
      onDelta(out);
    }
  } else if (etype === 'assistant.message') {
    const msgId = String(data.messageId || '');
    const text = String(data.content || data.text || '');
    const normText = text.trim();
    const alreadyAtTail = Boolean(normText && state.fullText.trimEnd().endsWith(normText));
    if (Array.isArray(data.toolRequests) && data.toolRequests.length > 0 && hasCopilotWorkToolRequests(data.toolRequests)) {
      state.sawToolRound = true;
      const echoed = normText && normText === state.pendingTransitionEcho;
      state.pendingTransitionEcho = '';
      if (!state.fullText && (echoed || (msgId && state.streamedMsgIds.has(msgId)))) return;
      if (normText) state.fullText = text;
      state.textAfterLastWorkTool = false;
      state.taskCompleteToolCalled = false;
      state.taskCompleteSummary = '';
      if (msgId) state.streamedMsgIds.add(msgId);
      archiveTransition();
      return;
    }
    if (text && (!msgId || !state.streamedMsgIds.has(msgId)) && !alreadyAtTail) {
      if (msgId) state.streamedMsgIds.add(msgId);
      if (normText) state.textAfterLastWorkTool = true;
      const prefix = state.fullText && !state.fullText.endsWith('\n\n')
        ? (state.fullText.endsWith('\n') ? '\n' : '\n\n')
        : '';
      state.needsParagraphBreak = false;
      state.fullText += prefix + text;
      onDelta(prefix + text);
    }
    recordCopilotReplyModel(state, data, normText);
  } else if (etype === 'assistant.intent') {
    const intent = sanitizeRelayText(data.intent || data.text || '', 120);
    if (intent) onTool(intent);
  } else if (etype === 'assistant.turn_start') {
    state.pendingTransitionEcho = '';
    if (state.fullText.trim()) state.needsParagraphBreak = true;
    onTool('正在思考并规划下一步…');
  } else if (etype === 'assistant.reasoning_delta' || etype === 'assistant.reasoning') {
    const now = Date.now();
    if (!state.lastReasoningHintAt || now - state.lastReasoningHintAt > 2500) {
      state.lastReasoningHintAt = now;
      onTool('正在深度思考…');
    }
  } else if (etype === 'tool.execution_start') {
    const rawName = String(data.toolName || data.name || '');
    const lowerName = rawName.trim().toLowerCase();
    const isLifecycleTool = isTurnLifecycleToolName(lowerName);
    if (!isLifecycleTool) {
      state.sawToolRound = true;
      if (state.fullText.trim()) state.pendingTransitionEcho = state.fullText.trim();
      archiveTransition();
    }
    const toolName = sanitizeRelayText(rawName, 80);
    const detail = extractToolDetail(rawName || 'tool', data.arguments);
    const label = detail ? `正在调用 ${toolName || 'tool'}：${detail}` : `正在调用 ${toolName || 'tool'}…`;
    const id = getToolCallId(data === ev ? { toolCallId: data.toolCallId, callId: data.callId } : data);
    if (id) {
      const active = state.activeTools ??= new Map();
      if (!active.has(id) && active.size >= MAX_ACTIVE_TOOLS) active.delete(active.keys().next().value);
      active.set(id, { toolName, detail, label });
    }
    const argsHash = fingerprintRunawayArgs(data.arguments);
    onTool(label, { id: callId, phase: 'start', name: toolName, at: ev.timestamp,
      ...(argsHash !== undefined ? { runaway: { argsHash } } : {}) });
    onWorkflowEvent?.({ toolName: rawName, phase: 'start', args: data.arguments, callId: id });
    if (lowerName === 'task_complete') {
      state.taskCompleteToolCalled = true;
      if (data.arguments && data.arguments.summary) {
        state.taskCompleteSummary = String(data.arguments.summary).trim();
      }
    } else if (lowerName !== 'report_intent') {
      state.textAfterLastWorkTool = false;
      state.taskCompleteToolCalled = false;
      state.taskCompleteSummary = '';
    }
  } else if (etype === 'tool.execution_progress' || etype === 'assistant.server_tool_progress') {
    const rawMsg = data.progressMessage || data.message || data.status || '';
    const msg = sanitizeRelayText(rawMsg, 160).replace(/\s+/g, ' ').trim();
    const now = Date.now();
    if (msg && (!state.lastToolProgressAt || now - state.lastToolProgressAt >= TOOL_PROGRESS_THROTTLE_MS)) {
      state.lastToolProgressAt = now;
      const id = getToolCallId(data === ev ? { toolCallId: data.toolCallId, callId: data.callId } : data);
      const toolName = state.activeTools?.get(id)?.toolName || '';
      onTool(toolName ? `${toolName}：${msg}` : msg);
    }
  } else if (etype === 'tool.shell_output' || etype === 'tool.execution_partial_result') {
    const rawOutput = etype === 'tool.shell_output' ? data.text : data.partialOutput;
    const now = Date.now();
    if (!state.lastShellOutputAt || now - state.lastShellOutputAt >= SHELL_OUTPUT_THROTTLE_MS) {
      const line = extractLastPrintableLine(rawOutput, 140);
      if (line) {
        state.lastShellOutputAt = now;
        const id = getToolCallId(data === ev ? { toolCallId: data.toolCallId, callId: data.callId } : data);
        const toolName = state.activeTools?.get(id)?.toolName || 'shell';
        onTool(`${toolName}：${line}`);
      }
    }
  } else if (etype === 'tool.execution_complete') {
    const id = getToolCallId(data === ev ? { toolCallId: data.toolCallId, callId: data.callId } : data);
    const active = state.activeTools;
    const toolName = sanitizeRelayText(String(data.toolName || data.name || ''), 80) || active?.get(id)?.toolName || '';
    active?.delete(id);
    const failed = data.success === false;
    if (failed && toolName.trim().toLowerCase() === 'task_complete') {
      state.taskCompleteToolCalled = false;
      state.taskCompleteSummary = '';
    }
    const resultContent = data.result?.content;
    const outcome = fingerprintCopilotOutcome(data, toolName);
    onWorkflowEvent?.({ toolName, phase: 'finish', result: data.result, error: failed ? (data.error || data.result) : undefined, callId: id });
    const lifecycle = { id: callId, phase: 'finish', name: toolName, at: ev.timestamp, success: data.success,
      ...(hasRunawayOutcome(outcome) ? { runaway: outcome } : {}),
      ...(failed ? { errorKind: classifyToolFailure(data, data.result,
        ...(Array.isArray(resultContent) ? resultContent.slice(0, 3) : [resultContent])) } : {}) };
    if (!failed && toolName === 'report_intent') {
      const pending = active?.values().next().value;
      onTool(pending?.label || '正在思考并规划下一步…', lifecycle);
    } else if (failed || toolName || id) {
      const completion = failed ? (toolName ? `${toolName} 执行失败` : '工具执行失败') : `${toolName || '工具'} 完成`;
      if (active?.size) {
        const names = [...new Set(Array.from(active.values(), (tool) => tool.toolName || 'tool'))];
        const shown = names.slice(0, 3).join('、') + (names.length > 3 ? '…' : '');
        onTool(`${completion}（其余 ${active.size} 项仍在运行：${shown}）…`, lifecycle);
      } else if (!failed && toolName.trim().toLowerCase() === 'task_complete') {
        onTool('task_complete 完成，正在收尾…', lifecycle);
      } else {
        onTool(`${completion}，${failed ? '正在调整方案' : '正在分析结果'}…`, lifecycle);
      }
    } else {
      onTool('工具执行结束，正在分析结果…', lifecycle);
    }
  } else if (etype === 'session.task_complete') {
    const outcome = String(data.outcome || '').trim().toLowerCase();
    if (outcome === 'continue' || (data.success === false && outcome !== 'blocked')) {
      state.taskCompleteToolCalled = false;
      state.taskCompleteSummary = '';
      return;
    }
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
  } else if (etype === 'session.autopilot_stopped') {
    if (data.reason === 'task_complete') {
      state.taskCompleteToolCalled = true;
    } else if (['aborted', 'error', 'background_timeout'].includes(data.reason)) {
      state.errors.push(`Copilot turn ${data.reason}`);
    }
  }
}

function finalizeCopilotText(state, { onDelta, onReset }) {
  state.activeTools?.clear();
  const hasVisibleText = Boolean(state.fullText.trim());
  const summary = String(state.taskCompleteSummary || '').trim();
  if (state.taskCompleteToolCalled && summary) {
    if (!hasVisibleText) {
      if (state.fullText) onReset?.({ archivedText: null });
      const trailingVisible = state.textAfterLastWorkTool ? String(state.lastTransitionText || '').trim() : '';
      if (trailingVisible && !summary.includes(trailingVisible) && !trailingVisible.includes(summary)) {
        state.fullText = `${trailingVisible}\n\n${summary}`;
      } else {
        state.fullText = trailingVisible && trailingVisible.includes(summary) ? trailingVisible : summary;
      }
      onDelta(state.fullText);
      return;
    }
    const visibleTrimmed = state.fullText.replace(/\r\n?/g, '\n').trim();
    const normSummary = summary.replace(/\r\n?/g, '\n');
    if (normSummary.includes(visibleTrimmed) && normSummary.length > visibleTrimmed.length
      && (visibleTrimmed.length >= 16 || normSummary.startsWith(visibleTrimmed))) {
      onReset?.({ archivedText: null });
      state.fullText = summary;
      onDelta(summary);
      return;
    }
    if (!visibleTrimmed.includes(normSummary)) {
      const prefix = state.fullText.endsWith('\n\n') ? '' : (state.fullText.endsWith('\n') ? '\n' : '\n\n');
      state.fullText += prefix + summary;
      onDelta(prefix + summary);
    }
    return;
  }
  if (!hasVisibleText && state.lastTransitionText) {
    if (state.fullText) onReset?.({ archivedText: null });
    state.fullText = state.lastTransitionText;
    onDelta(state.fullText);
  } else if (summary && (!state.sawToolRound || !hasVisibleText)
    && !state.fullText.includes(summary)) {
    const prefix = hasVisibleText ? '\n\n' : '';
    state.fullText += prefix + summary;
    onDelta(prefix + summary);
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

export function resolveCopilotLoginBin({
  explicitBin = '',
  env = process.env,
  platform = process.platform,
  homeDir = os.homedir(),
  readdirSync = fs.readdirSync,
  existsSync = fs.existsSync,
  statSync = fs.statSync,
  accessSync = fs.accessSync,
} = {}) {
  const win = platform === 'win32';
  const paths = win ? path.win32 : path;
  const usable = (file) => {
    try {
      if (!statSync(file).isFile()) return false;
      accessSync(file, win ? fs.constants.F_OK : fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  const direct = String(explicitBin || '').trim();
  if (direct && !isCopilotRuntimeBin(direct) && (paths.isAbsolute(direct) ? usable(direct) : true)) {
    if (paths.isAbsolute(direct)) return direct;
  }
  const fromEnv = env && env.COPILOT_CLI_BIN ? String(env.COPILOT_CLI_BIN).trim() : '';
  if (fromEnv && !isCopilotRuntimeBin(fromEnv) && paths.isAbsolute(fromEnv) && usable(fromEnv)) {
    return fromEnv;
  }

  if (win) {
    const localAppData = (env && env.LOCALAPPDATA)
      || (env && env.USERPROFILE ? path.join(env.USERPROFILE, 'AppData', 'Local') : '')
      || (env === process.env && homeDir ? path.join(homeDir, 'AppData', 'Local') : '');
    if (localAppData) {
      const cliRoot = path.join(localAppData, 'copilot-sdk', 'cli');
      let entries = [];
      try {
        entries = readdirSync(cliRoot);
      } catch {
        entries = [];
      }
      const candidates = [];
      for (const entry of entries) {
        const name = typeof entry === 'string' ? entry : (entry && entry.name ? String(entry.name) : '');
        const parsed = parseCopilotVersion(name);
        if (!parsed) continue;
        const exePath = path.join(cliRoot, name, 'copilot.exe');
        try {
          if (existsSync(exePath)) candidates.push({ ...parsed, exePath });
        } catch {}
      }
      if (candidates.length > 0) {
        candidates.sort((a, b) => compareCopilotVersion(b, a));
        return candidates[0].exePath;
      }
    }
  }

  const pathKey = Object.keys(env || {}).find((key) => key.toLowerCase() === 'path');
  const dirs = String((pathKey && env[pathKey]) || '')
    .split(win ? ';' : ':')
    .filter(Boolean)
    .map((dir) => dir.replace(/^"|"$/g, ''));
  const names = win ? ['copilot.exe', 'copilot.cmd', 'copilot'] : ['copilot'];
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = paths.resolve(dir, name);
      if (!isCopilotRuntimeBin(candidate) && usable(candidate)) return candidate;
    }
  }
  return '';
}

export function createCopilotRunner({
  copilotBin = resolveLatestCopilotBin({ env: process.env }),
  onQuotaAvailable,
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
  maxTurnTimeoutMs = process.env.COPILOT_WORKER_MAX_TURN_TIMEOUT_MS == null
    ? undefined : Number(process.env.COPILOT_WORKER_MAX_TURN_TIMEOUT_MS),
  leaseExtendMs = DEFAULT_LEASE_EXTEND_MS,
  activeGraceMs = DEFAULT_ACTIVE_GRACE_MS,
  toolStallTimeoutMs = process.env.COPILOT_WORKER_TOOL_STALL_TIMEOUT_MS == null
    ? undefined : Number(process.env.COPILOT_WORKER_TOOL_STALL_TIMEOUT_MS),
  toolStallHardCapMs = DEFAULT_TOOL_STALL_HARD_CAP_MS,
  toolStallWarnMs = DEFAULT_TOOL_STALL_WARN_MS,
  isToolProcessActive = undefined,
  startupRetryDelayMs = 1500,
  startupMaxRetries = 1,
  startupTimeoutMs = 0,
  turnPoolMax = Number(process.env.COPILOT_WORKER_TURN_POOL_MAX ?? DEFAULT_TURN_POOL_MAX),
  turnClientIdleMs = Number(process.env.COPILOT_WORKER_CLIENT_IDLE_MS ?? DEFAULT_TURN_CLIENT_IDLE_MS),
  turnSessionIdleMs = Number(process.env.COPILOT_WORKER_SESSION_IDLE_MS ?? DEFAULT_TURN_SESSION_IDLE_MS),
  skillBudgetCacheTtlMs = Number(process.env.COPILOT_WORKER_SKILL_BUDGET_CACHE_TTL_MS ?? 60_000),
  autopilotMaxContinues = process.env.COPILOT_WORKER_AUTOPILOT_MAX_CONTINUES,
  taskCompleteSettleGraceMs = DEFAULT_TASK_COMPLETE_SETTLE_GRACE_MS,
  spawnImpl = spawn,
  sdkLoader = null,
  logger = console,
} = {}) {
  const autopilotMaxContinuesExplicit = autopilotMaxContinues !== undefined
    && autopilotMaxContinues !== null
    && String(autopilotMaxContinues).trim() !== '';
  const safeAutopilotMaxContinues = resolveAutopilotMaxContinues(autopilotMaxContinues);
  const safeSkillBudgetCacheTtlMs = Number.isFinite(Number(skillBudgetCacheTtlMs))
    ? Math.max(0, Math.floor(Number(skillBudgetCacheTtlMs)))
    : 60_000;
  let skillBudgetCache = null; // { key, at, budget }
  const getCachedSkillBudget = (dirs) => {
    const key = JSON.stringify(dirs);
    if (safeSkillBudgetCacheTtlMs > 0 && skillBudgetCache && skillBudgetCache.key === key
      && (Date.now() - skillBudgetCache.at) < safeSkillBudgetCacheTtlMs) {
      return { budget: skillBudgetCache.budget, cached: true };
    }
    const budget = scanSkillBudget({ skillDirectories: dirs });
    if (safeSkillBudgetCacheTtlMs > 0) {
      skillBudgetCache = { key, at: Date.now(), budget };
    }
    return { budget, cached: false };
  };
  const safeStartupRetryDelayMs = Number.isFinite(Number(startupRetryDelayMs))
    ? Math.max(0, Math.floor(Number(startupRetryDelayMs)))
    : 1500;
  const safeStartupMaxRetries = Number.isFinite(Number(startupMaxRetries))
    ? Math.max(0, Math.min(3, Math.floor(Number(startupMaxRetries))))
    : 1;
  const safeStartupTimeoutMs = Number.isFinite(Number(startupTimeoutMs)) && Number(startupTimeoutMs) > 0
    ? Math.floor(Number(startupTimeoutMs))
    : 0;
  validateTurnBudgets({ turnTimeoutMs, idleTimeoutMs, softWrapUpMs, maxTurnTimeoutMs: maxTurnTimeoutMs ?? 0,
    leaseExtendMs, activeGraceMs, toolStallTimeoutMs: toolStallTimeoutMs ?? DEFAULT_TOOL_STALL_TIMEOUT_MS,
    toolStallHardCapMs, toolStallWarnMs });
  const leaseBudgetsFor = (ctx) => {
    validateTurnBudgets({ maxTurnTimeoutMs: ctx.maxTurnTimeoutMs ?? 0 });
    const cap = Math.min(ctx.maxTurnTimeoutMs || Infinity, maxTurnTimeoutMs || Infinity,
      ctx.isSuperMasterAsk ? (ctx.isBackgroundResearch === true ? 180_000 : MAX_BOUNDED_ASK_TIMEOUT_MS) : Infinity);
    const isWorkOrder = Boolean(ctx.isWorkOrder || ctx.automatedTurn || ctx.deliveryBinding?.workOrderId);
    const resolvedToolStallMs = toolStallTimeoutMs !== undefined
      ? toolStallTimeoutMs
      : (isWorkOrder ? WORK_ORDER_TOOL_STALL_TIMEOUT_MS : DEFAULT_TOOL_STALL_TIMEOUT_MS);
    return {
      turnTimeoutMs, maxTurnTimeoutMs: Number.isFinite(cap) ? cap : 0,
      leaseExtendMs, activeGraceMs, idleTimeoutMs,
      toolStallTimeoutMs: resolvedToolStallMs, toolStallHardCapMs, toolStallWarnMs,
      isToolProcessActive: isToolProcessActive !== undefined ? isToolProcessActive : createProcessTreeLivenessProbe(),
      onToolStallWarning: ({ idleMs, toolStallTimeoutMs: limitMs }) => {
        logger.info(`[copilot-worker] silent tool execution warning: ${Math.round(idleMs / 1000)}s without output (stall timeout ${Math.round(limitMs / 1000)}s)`);
      },
    };
  };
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
  const activeSuperMasterAutopilot = new Set(); const activeSettleGuards = new WeakMap(); let steerSeq = 0;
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
    useHostDefaultModel = false,
    workspaceDir,
    azureConfigDir,
    githubConfigDir,
    signal,
    onDelta,
    onTool,
    onWorkflowEvent,
    onApproval,
    interactiveWrap,
    leaseBudgets,
    onActivity,
    onRuntimeTurnStart,
  }) {
    const args = ['--acp', ...buildBaseCopilotArgs({ model: model || defaultModel || (useHostDefaultModel === true ? 'auto' : ''), disableBuiltinMcps, configDir })];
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
    const activity = trackTurnActivity(onActivity);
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
          reject(resolveAbortError(signal));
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
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }

      // Response to our request
      if (msg.id !== undefined && !msg.method && pending.has(msg.id)) {
        activity.touch();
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
        activity.touch();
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
            activity.touch();
          });
        return;
      }

      // Server -> client notification: streaming updates
      if (msg.method === 'session/update' && msg.params && msg.params.update) {
        if (!acceptingPromptOutput) return;
        const u = msg.params.update;
        recordModel(u);
        const kind = String(u.sessionUpdate || '');
        if ((['agent_message_chunk', 'agent_thought_chunk'].includes(kind) && u.content?.text)
          || (kind === 'plan' && u.entries?.length)) activity.touch();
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
          const terminal = ['completed', 'failed', 'cancelled'].includes(status);
          const id = getToolCallId({ toolCallId: u.toolCallId });
          if (terminal || kind === 'tool_call' || status === 'in_progress') {
            activity.tool(id, terminal ? 'finish' : 'start');
          }
          const progressed = (Array.isArray(u.content) && u.content.length > 0)
            || (typeof u.rawOutput === 'string' ? u.rawOutput.length > 0 : u.rawOutput != null);
          if (progressed) activity.touch();
          if (title) {
            const name = u.kind === 'think' ? 'report_intent'
              : safeToolIdentifier(u.name) || acpToolNames.get(id) || safeToolIdentifier(u.kind === 'other' ? '' : u.kind);
            if (id && name && (acpToolNames.has(id) || acpToolNames.size < TOOL_TRACE_ID_LIMIT)) acpToolNames.set(id, name);
            const argsHash = terminal ? undefined : fingerprintRunawayArgs(u.rawInput);
            const outcome = terminal && status !== 'cancelled'
              ? fingerprintRunawayOutcome(status === 'completed', u.rawOutput ?? u.content, u.error, { toolName: name }) : {};
            const runaway = argsHash !== undefined ? { argsHash } : hasRunawayOutcome(outcome) ? outcome : undefined;
            const lifecycle = terminal || (kind === 'tool_call' && name) || status === 'in_progress'
              ? { id, phase: terminal ? 'finish' : 'start', name, at: Date.now(),
                ...(runaway ? { runaway } : {}),
                ...(status === 'completed' ? { success: true } : {}),
                ...(status === 'failed' ? { success: false, errorKind: classifyToolFailure(u.error, u.rawOutput) } : {}),
              } : undefined;
            if (status === 'completed') onTool(`${title} 完成，正在分析结果…`, lifecycle);
            else if (status === 'failed') onTool(`${title} 执行失败，正在调整…`, lifecycle);
            else onTool(`正在调用 ${title}…`, lifecycle);
            onWorkflowEvent?.({ toolName: name, phase: terminal ? 'finish' : 'start', args: u.rawInput, result: u.rawOutput ?? u.content, error: status === 'failed' ? (u.error || u.rawOutput) : undefined, callId: id });
          }
        }
      }
    });

    child.stderr.on('data', (chunk) => {
      if (chunk.length > 0) activity.touch();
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
      const abortErr = resolveAbortError(signal);
      terminatedReason = abortErr.message;
      rejectPending(retainTurnContext(abortErr, fullText, acpSessionId));
      killChild();
    };
    if (signal) {
      if (signal.aborted) {
        killChild();
        rl.close();
        throw retainTurnContext(resolveAbortError(signal), fullText, acpSessionId);
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const stopLease = startTurnLease({
      ...leaseBudgets, ...activity, logger, label: 'Copilot ACP',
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
            data: Buffer.isBuffer(att.data)
              ? att.data.toString('base64')
              : (att.data instanceof Uint8Array ? Buffer.from(att.data).toString('base64') : String(att.data)),
          });
        }
      }

      if (typeof onTool === 'function') onTool('正在思考…');
      signal?.throwIfAborted();
      onRuntimeTurnStart?.({ externalSessionId: acpSessionId });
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
        ...(effectiveModel ? { effectiveModel } : {}), ...(observedModel && observedModel !== 'auto' ? { configuredModel: observedModel } : {}),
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
    useHostDefaultModel = false,
    executionMode,
    autoApprove = false,
    fleetMode = false,
    localEditPolicy = '',
    workspaceDir,
    azureConfigDir,
    githubConfigDir,
    signal,
    onDelta,
    onReset,
    onTool,
    onSubagentEvent,
    onWorkflowEvent,
    onDeliveryLifecycle,
    interactiveWrap,
    leaseBudgets,
    onActivity,
    onRuntimeTurnStart,
  }) {
    const resumeId = externalSessionId || sessionMap.get(sessionId) || '';
    let cliSessionId = resumeId;
    const cliExecMode = executionMode || (autoApprove ? 'autopilot' : 'hitl');
    const cliRestricted = isSuperMasterRestrictedLocalEditPolicy(String(localEditPolicy || '').trim().toLowerCase())
      || cliExecMode === 'readonly' || cliExecMode === 'no_tools';
    const cliAutopilot = !externalSessionId && cliExecMode === 'autopilot' && !cliRestricted && !interactiveWrap;
    const cliFleet = fleetMode === true && !cliRestricted && !interactiveWrap;
    const cliSys = [typeof systemPrompt === 'string' ? systemPrompt.trim() : '', interactiveWrap?.instructions].filter(Boolean).join('\n\n');
    const cleanCliPrompt = (cliFleet ? stripFleetSlashPrefix(prompt) : '') || String(prompt || '');
    const cliPromptText = cliSys ? `${cliSys}\n\n[人类当前提问]\n${cleanCliPrompt}` : cleanCliPrompt;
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
      ...buildBaseCopilotArgs({ model: model || defaultModel || (useHostDefaultModel === true ? 'auto' : ''), disableBuiltinMcps, configDir }),
    ];
    if (cliAutopilot) args.push('--autopilot', '--max-autopilot-continues', String(safeAutopilotMaxContinues), '--allow-all-tools');
    if (cliFleet) args.push('--fleet');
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
    const cliRequestedMode = externalSessionId ? '' : (cliAutopilot ? 'autopilot' : 'interactive');
    const cliTelemetry = createTurnTelemetryTracker(Date.now(), { requestedAgentMode: cliRequestedMode });
    if (cliRequestedMode) {
      cliTelemetry.setAgentMode({ requested: cliRequestedMode, effective: cliRequestedMode, fallback: false });
    }
    let stderrText = '';
    const activity = trackTurnActivity(onActivity);
    const cliLifecycle = createFleetLifecycleTracker();

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const ev = JSON.parse(trimmed);
        if (!ev?.checkpoint) {
          cliLifecycle.observe(ev);
          if (ev?.type === 'tool.execution_start') activity.tool(getToolCallId(ev.data || {}), 'start');
          else if (ev?.type === 'tool.execution_complete') activity.tool(getToolCallId(ev.data || {}), 'finish');
          else if (hasCopilotProgress(ev?.type, ev?.data || {})) activity.touch();
        }
        if (ev && ev.sessionId) {
          cliSessionId = String(ev.sessionId);
          onRuntimeTurnStart?.({ externalSessionId: cliSessionId });
          if (!sessionMap.has(sessionId)) {
            persistSessionId(sessionId, cliSessionId);
          }
        }
        if (ev && typeof ev === 'object' && !ev.agentId && !ev.checkpoint && ev.type === 'assistant.turn_start') {
          const observedMode = normalizeNativeAgentMode(ev.data?.agentMode);
          if (observedMode) cliTelemetry.observeAgentMode(observedMode);
        }
        if (ev && typeof ev === 'object' && !ev.checkpoint
          && (ev.type === 'assistant.reasoning_delta' || ev.type === 'assistant.reasoning' || ev.type === 'tool.execution_start')) {
          cliTelemetry.recordFirstOutput();
        }
        processCopilotJsonlEvent(ev, state, {
          onDelta: (chunk) => { cliTelemetry.recordDelta(chunk); onDelta(chunk); },
          onReset,
          onTool,
          onSubagentEvent,
          onWorkflowEvent,
          onDeliveryLifecycle,
        });
      } catch {
        // Non-JSON line fallback
        activity.touch();
        state.fullText += `${trimmed}\n`;
        cliTelemetry.recordDelta(`${trimmed}\n`);
        onDelta(`${trimmed}\n`);
      }
    });

    child.stderr.on('data', (chunk) => {
      if (chunk.length > 0) activity.touch();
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
        finish(resolveAbortError(signal));
        try { child.kill(); } catch {}
      };
      if (signal) {
        if (signal.aborted) return onAbort();
        signal.addEventListener('abort', onAbort, { once: true });
      }

      interactiveWrap?.start({ supportsQueuePressure: false });
      stopLease = startTurnLease({
        ...leaseBudgets, ...activity, isToolInFlight: () => activity.isToolInFlight() || cliLifecycle.needsDrain(),
        logger, label: 'Copilot CLI',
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
          responseEvidence: copilotReplyEvidence(state),
          telemetry: cliTelemetry.snapshot(),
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
  const stopClientSafely = async (targetClient, force = false) => {
    if (!targetClient) return;
    if (force && typeof targetClient.forceStop === 'function') {
      await withBoundedTimeout(
        Promise.resolve().then(() => targetClient.forceStop()).catch(() => {}),
        1000,
        'Copilot client force-stop timed out',
      ).catch(() => {});
      return;
    }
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
  const disconnectSdkSession = async (targetSession, signal) => {
    if (!targetSession || typeof targetSession.disconnect !== 'function') return;
    await withBoundedTimeout(
      withAbortSignal(() => targetSession.disconnect(), signal),
      3000,
      'Copilot session disconnect timed out',
    );
  };
  const askPool = createAskClientPool({ destroy: (handle) => destroyScopedClient(handle, true) });
  let quotaSdk;
  const baseConfigDir = configDir || process.env.COPILOT_HOME || '';
  let lastObservedCliAccount = readCopilotAccountsSnapshot({ configDir: baseConfigDir }).activeAccount;
  const quota = createCopilotQuotaCollector({
    logger,
    onAvailable: onQuotaAvailable,
    listAccounts: () => readCopilotAccountsSnapshot({ configDir: baseConfigDir }).accounts.map((a) => a.login),
    getActiveAccount: () => readCopilotAccountsSnapshot({ configDir: baseConfigDir }).activeAccount,
    createClient: (account = '') => {
      const acctCtx = resolveCopilotAccountContext({ requestedAccount: account, configDir: baseConfigDir });
      const effectiveDir = acctCtx.configDir || baseConfigDir;
      const quotaEnv = { ...taskEnvironment({}) };
      if (effectiveDir) {
        for (const k of Object.keys(quotaEnv)) {
          if (k.toLowerCase() === 'copilot_home') delete quotaEnv[k];
        }
        quotaEnv.COPILOT_HOME = effectiveDir;
      }
      return new quotaSdk.CopilotClient(buildCopilotClientOptions(quotaSdk, {
        copilotBin,
        cliArgs: buildBaseCopilotArgs({ disableBuiltinMcps, configDir: effectiveDir }),
        env: quotaEnv,
      }));
    },
  });
  let turnObservedLiveModels = null;
  const invalidateQuotaAndModels = (refreshNow = true) => {
    turnObservedLiveModels = null;
    quota.invalidateAuth(refreshNow);
  };
  const syncHostCliAccountChange = () => {
    const snap = readCopilotAccountsSnapshot({ configDir: baseConfigDir });
    if (snap.activeAccount !== lastObservedCliAccount) {
      lastObservedCliAccount = snap.activeAccount;
      invalidateQuotaAndModels(true);
    }
    return snap;
  };
  const turnPool = createTurnClientPool({
    destroyClient: (handle, force = false) => stopClientSafely(handle?.client, force),
    disconnectSession: (session) => disconnectSdkSession(session),
    clientIdleMs: turnClientIdleMs,
    sessionIdleMs: turnSessionIdleMs,
    max: turnPoolMax,
    logger,
  });

  async function runViaSdk(ctx, retryDisconnected = true) {
    const isAsk = ctx.isSuperMasterAsk === true;
    const isBgResearch = isAsk && ctx.isBackgroundResearch === true;
    const isHostAction = ctx.isHostAction === true;
    const isolatedReport = ctx.watchBatchReport === true && ctx.executionMode === 'no_tools';
    const scoped = (isAsk && !isBgResearch) || ctx.disableMcp === true || Boolean(ctx.requiredMcp);
    const persistentScope = scoped && !isAsk;
    const askSignal = (isAsk || scoped) ? ctx.signal : undefined;
    if (!isAsk && !isHostAction && !isolatedReport) await mcpController.disposeIdleSession(ctx.hubSessionId || ctx.sessionId).catch(() => {});
    let mod;
    try {
      mod = await withAbortSignal(
        () => sdkLoader ? sdkLoader({ copilotBin }) : loadCopilotSdk({ logger, copilotBin }),
        askSignal,
      );
    } catch (importErr) {
      const sdkErr = importErr instanceof Error
        ? importErr
        : new Error(String(importErr || 'Failed to load @github/copilot-sdk'));
      sdkErr.isSdkUnavailable = true;
      const authFailure = isCopilotAuthError(sdkErr.message);
      if (authFailure) invalidateQuotaAndModels(false);
      sdkErr.zeroSideEffect ??= !authFailure;
      throw sdkErr;
    }
    const CopilotClient = mod && (mod.CopilotClient || (mod.default && mod.default.CopilotClient));
    if (!CopilotClient) {
      const missingErr = new Error('@github/copilot-sdk does not export CopilotClient');
      missingErr.isSdkUnavailable = true;
      missingErr.zeroSideEffect = true;
      throw missingErr;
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
    const baseConfigDir = configDir || process.env.COPILOT_HOME || '';
    const accountCtx = resolveCopilotAccountContext({ requestedAccount: ctx.copilotAccount, configDir: baseConfigDir });
    const effectiveConfigDir = accountCtx.configDir || configDir;
    const cliArgs = buildBaseCopilotArgs({ disableBuiltinMcps: effectiveDisableBuiltinMcps, configDir: effectiveConfigDir });
    const baseEnv = (isAsk || ctx.azureConfigDir || ctx.githubConfigDir || accountCtx.isolated || process.platform === 'win32')
      ? taskEnvironment(ctx)
      : undefined;
    const env = accountCtx.isolated
      ? (() => {
        const nextEnv = { ...(baseEnv || process.env) };
        for (const k of Object.keys(nextEnv)) if (k.toUpperCase() === 'COPILOT_HOME') delete nextEnv[k];
        nextEnv.COPILOT_HOME = accountCtx.configDir;
        return nextEnv;
      })()
      : baseEnv;
    const effectiveSdkBin = resolveEffectiveCopilotBin(mod, { copilotBin, env });
    const createClient = () => {
      const client = new CopilotClient(buildCopilotClientOptions(mod, {
        copilotBin, cliArgs, cwd: ctx.workspaceDir, env,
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
    const envHash = env
      ? createHash('sha256').update(JSON.stringify(Object.entries(env).sort())).digest('hex')
      : 'default';
    const safeModel = normalizeModelId(ctx.model || (isAsk ? process.env.COPILOT_WORKER_ASK_MODEL : '') || defaultModel || (ctx.useHostDefaultModel === true ? 'auto' : ''));
    const policyExecMode = isAsk ? 'readonly' : ctx.executionMode || (ctx.autoApprove ? 'autopilot' : 'hitl');
    const nativeModeManaged = !isAsk && !isolatedReport && !scoped && !ctx.externalSessionId;
    const superMasterMain = nativeModeManaged && ctx.isSuperMasterMain === true;
    const execMode = superMasterMain && policyExecMode === 'readonly' && ctx.superMasterNativeAutopilot === true
      ? 'autopilot' : policyExecMode;
    const localEditPolicy = String(ctx.localEditPolicy || '').trim().toLowerCase();
    const restrictedLocalEdit = isSuperMasterRestrictedLocalEditPolicy(localEditPolicy);
    const requestedEffort = normalizeReasoningEffort(ctx.reasoningEffort) || (isAsk ? 'low' : '');
    const { effort: reasoningEffort } = normalizeReasoningEffortForModel(safeModel, requestedEffort);
    const contextTier = normalizeContextTier(ctx.contextTier);
    const isNoTools = execMode === 'no_tools';
    const resolvedSkillDirs = (isNoTools || ctx.disableSkills === true || (ctx.isSuperMasterAsk === true && !isBgResearch))
      ? []
      : resolveSkillDirectories({
        skillDirectories,
        skillDirs,
        configDir,
      });
    if (resolvedSkillDirs.length > 0) {
      const { budget, cached } = getCachedSkillBudget(resolvedSkillDirs);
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
    const readonly = policyExecMode === 'readonly' || restrictedLocalEdit;
    const readonlySuperMaster = (ctx.isSuperMasterMain === true || ctx.readonlySuperMaster === true)
      && !scoped && readonly && !isNoTools;
    const githubDisabledInSettings = disabledMcpServers.some((name) => isBuiltinGitHubMcpName(name.toLowerCase()));
    const builtinGitHubRead = scopedBuiltinGitHub
      || (readonlySuperMaster && !effectiveDisableBuiltinMcps && !githubDisabledInSettings);
    const sessionDisabledMcps = scoped ? mcpScope.disabledMcpServers : [...new Set([
      ...disabledMcpServers,
      ...(readonlySuperMaster && effectiveDisableBuiltinMcps ? BUILTIN_MCP_NAMES
        : readonlySuperMaster && githubDisabledInSettings ? [BUILTIN_GITHUB_MCP] : []),
    ])];
    const ownerChief = ctx.isSuperMasterMain === true && ctx.member?.role === 'owner';
    const allowReadonlyDiagnostics = isAsk && (ctx.allowReadonlyDiagnostics === true || isBgResearch);
    const allowedHubToolSpecs = (!isNoTools && !isHostAction && Array.isArray(ctx.hubTools) && ctx.hubTools.length > 0)
      ? ctx.hubTools.filter(({ name }) => (isBgResearch
        ? (isReadonlyDiagnosticTool(name) || name === 'get_quick_summary')
        : isAsk
        ? ((allowReadonlyDiagnostics || name === 'read_tool_output_slice') && isReadonlyDiagnosticTool(name))
        : ((ownerChief || !SUPER_MASTER_PROJECT_TOOLS.has(name))
          && (!readonly || isToolAllowedUnderLocalEditPolicy(name, 'readonly', { kind: 'custom-tool' })))))
      : [];
    const registeredProjectTools = new Set(allowedHubToolSpecs.map(({ name }) => name)
      .filter((name) => SUPER_MASTER_PROJECT_TOOLS.has(name)));
    const registeredDiagnosticTools = new Set(allowedHubToolSpecs.map(({ name }) => String(name || '').trim().toLowerCase())
      .filter((name) => isReadonlyDiagnosticTool(name)));
    const systemPromptText = [
      typeof ctx.systemPrompt === 'string' ? ctx.systemPrompt.trim() : '',
      toolPolicyPrompt({ executionMode: policyExecMode, localEditPolicy, allowReadonlyDiagnostics,
        gitReadonlyAvailable: registeredDiagnosticTools.has('git_readonly') }),
      !superMasterMain && ctx.interactiveWrap?.instructions,
    ].filter(Boolean).join('\n\n');
    const nativeContextEligible = !isAsk && !isHostAction && !isNoTools && ctx.nativeContextEligible === true;
    const nativeContextSessionId = nativeContextEligible ? ctx.nativeContextSessionId : '';
    const existingSid = isAsk || isHostAction || isolatedReport ? '' : nativeContextSessionId || ctx.externalSessionId || sessionMap.get(ctx.sessionId);
    // The runtime reports 80% even with compaction disabled. Verify it applied our explicit setting.
    const nativeCompactionRatio = 0.81;
    const { interactiveWrap, runawayGuard } = ctx;
    const toolGuardConfig = resolveToolGuardConfig(process.env, { isVoiceTurn: ctx.isVoiceTurn ?? isStackChanVoicePrompt(ctx.prompt), toolContext: ctx.toolContext });
    const hasToolOutputGuard = Boolean(toolGuardConfig.redactOutput || toolGuardConfig.maxOutputChars > 0);
    const hasPostToolHooks = Boolean(runawayGuard || interactiveWrap || superMasterMain);
    const hasPreToolHook = hasPostToolHooks || readonly || isNoTools || Boolean(ctx.restartReplayEligible);
    const hasUserInputHandler = !isAsk && !isHostAction && !isNoTools && !ctx.automatedTurn && typeof ctx.onQuestion === 'function';
    const poolKey = isAsk && ctx.member?.memberId ? JSON.stringify([
      copilotBin, mcpConfigDir, effectiveDisableBuiltinMcps, mcpScope ? mcpScope.key : (isBgResearch ? 'bg_research' : ''), ctx.workspaceDir,
      ctx.member?.memberId, ctx.member?.workspaceKey, ctx.member?.role,
      ctx.githubConfigDir, ctx.azureConfigDir, accountCtx.account || '', envHash,
    ]) : '';
    const turnPoolKey = !isAsk ? JSON.stringify([
      copilotBin, mcpConfigDir, effectiveDisableBuiltinMcps, scoped ? mcpScope.key : '', persistentScope,
      ctx.workspaceDir || '', ctx.member?.memberId || '', ctx.member?.workspaceKey || '', ctx.member?.role || '',
      ctx.githubConfigDir || '', ctx.azureConfigDir || '', accountCtx.account || '', envHash,
    ]) : '';
    const supportsAutopilotExecutionConfig = Boolean(
      mod?.RuntimeConnection?.forSpawnedStdio || mod?.default?.RuntimeConnection?.forSpawnedStdio,
    );
    const superMasterAutopilot = superMasterMain && execMode === 'autopilot' && !isNoTools;
    const desiredNativeMode = nativeModeManaged
      ? (superMasterAutopilot || (execMode === 'autopilot' && !readonly && !isNoTools && !interactiveWrap) ? 'autopilot' : 'interactive')
      : '';
    const warmSessionEligible = !isAsk && !isHostAction && !isolatedReport && !scoped && !ctx.externalSessionId;
    let settledViaTaskCompleteGrace = false;
    const sessionKey = warmSessionEligible ? createHash('sha256').update(JSON.stringify({
      poolKey: turnPoolKey,
      execMode: isNoTools ? 'no_tools' : readonly ? 'readonly' : superMasterMain ? 'super_master' : policyExecMode,
      localEditPolicy,
      readonly,
      readonlySuperMaster,
      isNoTools,
      nativeContextEligible,
      nativeCompactionRatio: nativeContextEligible ? nativeCompactionRatio : null,
      superMasterMain,
      hasPreToolHook,
      hasPostToolHooks,
      hasToolOutputGuard,
      hasUserInputHandler,
      hasInteractiveWrap: !superMasterMain && Boolean(interactiveWrap),
      sessionDisabledMcps,
      builtinGitHubRead,
      resolvedSkillDirs,
      configDirectory: !scoped && isCopilotRuntimeBin(effectiveSdkBin) && effectiveConfigDir ? effectiveConfigDir : '',
      systemPromptText,
      tools: allowedHubToolSpecs.map((spec) => ({
        name: spec.name,
        description: spec.description || spec.name,
        parameters: spec.parameters || { type: 'object', properties: {} },
      })),
    })).digest('hex') : '';
    const lease = poolKey ? await askPool.acquire(poolKey, createClient, askSignal) : null;
    const turnLease = !isAsk && !isolatedReport ? await turnPool.acquire({
      poolKey: turnPoolKey,
      sessionId: existingSid || '',
      sessionKey: warmSessionEligible ? sessionKey : '',
      createClient,
      signal: ctx.signal,
    }) : null;
    let handle = lease?.client || turnLease?.handle || createClient();
    let { client, configDirectory } = handle;
    const clientReused = Boolean(lease?.reused || turnLease?.clientReused);
    let sessionReused = Boolean(turnLease?.sessionReused && turnLease.warmSession);
    const lifecycleTimeoutMs = Math.min(Math.max(15000, turnTimeoutMs || 60000), 60000);
    const effectiveStartTimeoutMs = safeStartupTimeoutMs || lifecycleTimeoutMs;
    const telemetry = createTurnTelemetryTracker(Date.now(), {
      requestedEffort,
      requestedContextTier: contextTier,
      requestedAgentMode: desiredNativeMode,
    });
    let askSession;
    let session;
    let turnRef = null;
    let effectiveSdkSid = existingSid || '';
    let usedEffortFallback = false, usedContextTierFallback = false, sessionModeDirty = false;
    let effectiveReasoningEffort = reasoningEffort;
    const onEffortFallback = (next) => {
      usedEffortFallback = true;
      effectiveReasoningEffort = next;
      telemetry.recordEffortFallback();
    };
    let nativeContextVerified = false;
    let healthy = false;
    let reconnect = false;
    let enteredSendAndWait = false;
    let turnAuthFailed = false;
    let clientStartMs = 0;
    let sessionOpenMs = 0;
    const safeStopClient = (targetClient) => stopClientSafely(targetClient, false);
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
      if (!clientReused) {
        const retryWaitSignal = askSignal || ctx.signal;
        const maxStartAttempts = 1 + safeStartupMaxRetries;
        const clientStartBegin = Date.now();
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
            clientStartMs = Math.max(0, Date.now() - clientStartBegin);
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
      } else if (!isAsk && typeof client.ping === 'function') {
        await withBoundedTimeout(
          withAbortSignal(() => client.ping(), ctx.signal),
          3000,
          'Copilot SDK client ping timed out',
        );
      }
      const activity = trackTurnActivity(ctx.onActivity);
      let awaitingApprovalCount = 0;
      let awaitingQuestionCount = 0;
      let nativeAutopilotActive = false;
      let aborted = false;
      const updateAutopilotCap = async (maxContinues) => {
        const result = await withBoundedTimeout(session.rpc.options.update({
          // A zero cap emits autopilot_stopped; disabling continuation can leave sendAndWait waiting.
          autopilot: { continuationEnabled: true, maxContinues },
        }), 3000, 'Copilot SDK autopilot policy update timed out');
        if (result?.success !== true) throw new Error('Copilot SDK did not apply the autopilot policy.');
      };
      const denyTool = (message) => ({
        kind: 'denied-by-permission-request-hook',
        message,
        interrupt: false,
      });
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
      const handoffTools = new Set(interactiveWrap ? allowedHubToolSpecs.map(({ name }) => name) : []);
      const canInvokeProjectTool = (req, name, kind) => registeredProjectTools.has(name)
        && (kind === 'custom-tool' || kind === 'hook') && !req.serverName && req.readOnly !== false
        && req.managedApprovalRequired !== true && req.requestSandboxBypass !== true && !ctx.signal?.aborted;
      const canInvokeDiagnosticTool = (req, name, kind) => (allowReadonlyDiagnostics || isTurnReadonlyDiagnostic(name))
        && registeredDiagnosticTools.has(String(name || '').trim().toLowerCase())
        && (kind === 'custom-tool' || kind === 'hook') && !req.serverName && req.readOnly !== false
        && req.managedApprovalRequired !== true && req.requestSandboxBypass !== true && !ctx.signal?.aborted;
      const wrapAtToolBoundary = (req = {}, failed = false) => {
        const { toolName, toolResult, toolCallId, agentId, toolArgs } = req;
        const outcome = fingerprintRunawayOutcome(!failed, toolResult?.textResultForLlm, req.error, { toolName });
        if (toolCallId && hasRunawayOutcome(outcome)) runawayGuard?.observeToolFinish({ callId: toolCallId, toolName, subId: agentId, argsHash: fingerprintRunawayArgs(toolArgs), ...outcome });
        const failureText = typeof req.error === 'string' ? req.error : req.error?.message;
        const raw = failed && !toolResult?.textResultForLlm && failureText
          ? { ...toolResult, resultType: 'failure', textResultForLlm: failureText } : toolResult;
        const modifiedResult = guardCopilotToolResult(raw, toolGuardConfig)?.modifiedResult;
        const additionalContext = [interactiveWrap?.takeNotice(), runawayGuard?.takePendingNudge(agentId)].filter(Boolean).join('\n\n');
        return (modifiedResult || additionalContext) ? { ...(modifiedResult ? { modifiedResult } : {}), ...(additionalContext ? { additionalContext } : {}) } : undefined;
      };
      const hubExecutor = createReadonlyToolExecutor({ signal: ctx.signal, metrics: ctx.toolContext?.metrics });
      const turnBindings = {
        toolHandlers: new Map(allowedHubToolSpecs.map((spec) => [spec.name, async (args, signal) => {
          if (turnRef && turnRef.current !== turnBindings) {
            return { ok: false, code: 'TURN_INACTIVE', error: 'The bound Copilot turn is no longer active.' };
          }
          if (isHubImageTool(spec.name)) {
            let imageInputSupported;
            if (typeof client.listModels === 'function' && safeModel && safeModel !== 'auto') {
              try {
                const models = await withBoundedTimeout(client.listModels(), 3000, 'Image capability lookup timed out');
                const serialized = serializeModelList(models, { limit: 50, fallbackToDefault: false });
                if (!ctx.copilotAccount && serialized.length > 0) turnObservedLiveModels = { models: serialized, modelsSource: 'live', fetchedAt: new Date().toISOString() };
                const exact = Array.isArray(models) ? models.find((info) => info && info.id === safeModel) : null;
                if (typeof exact?.capabilities?.supports?.vision === 'boolean') imageInputSupported = exact.capabilities.supports.vision;
              } catch (err) {
                logger.warn(`[copilot-worker] image capability lookup failed: ${err?.message || err}`);
              }
            }
            return spec.execute(args, { imageInputSupported, signal });
          }
          return spec.execute(args, { signal });
        }])),
        executeHubTool(name, args) {
          ctx.signal?.throwIfAborted();
          ctx.onToolInvocation?.();
          return hubExecutor.execute({ name, args, run: (signal) => this.toolHandlers.get(name)(args, signal) });
        },
        onUserInputRequest: hasUserInputHandler ? async (request) => {
          awaitingQuestionCount += 1; if (session) activeSettleGuards.get(session)?.cancel();
          ctx.onToolInvocation?.();
          activity.touch();
          try {
            return await ctx.onQuestion(request);
          } finally {
            awaitingQuestionCount -= 1;
            activity.touch();
          }
        } : null,
        onPreToolUse: (req = {}) => {
          const { toolName, toolArgs } = req;
          if (ctx.signal?.aborted) {
            return { permissionDecision: 'deny', permissionDecisionReason: 'Copilot turn is no longer active.' };
          }
          ctx.onToolInvocation?.();
          activity.touch();
          const rawToolName = String(toolName || '').trim();
          const lowerToolName = rawToolName.toLowerCase();
          if (req.serverName || !turnBindings.toolHandlers.has(rawToolName)) hubExecutor.invalidate();
          const wrapDenial = interactiveWrap?.denyTool(rawToolName, handoffTools.has(rawToolName), toolArgs);
          if (wrapDenial) return { permissionDecision: 'deny', permissionDecisionReason: wrapDenial };
          const policyDecision = turnBindings.readonlyPreToolUse(req, rawToolName, lowerToolName);
          if (policyDecision?.permissionDecision === 'deny') return policyDecision;
          const runawayDenial = runawayGuard?.denyToolForWrapup(rawToolName, req.toolCallId, req.agentId);
          if (runawayDenial) return { permissionDecision: 'deny', permissionDecisionReason: runawayDenial };
          const modifiedArgs = guardToolInputArgs(rawToolName, toolArgs, toolGuardConfig)?.modifiedArgs;
          return modifiedArgs ? { ...(policyDecision || {}), modifiedArgs } : policyDecision;
        },
        readonlyPreToolUse: (req, rawToolName, lowerToolName) => {
          const projectTool = isLocalProjectToolRequest(req, lowerToolName);
          if (!readonly && !isNoTools && !projectTool) return;
          if (isNoTools || (lowerToolName === 'ask_user' && !hasUserInputHandler)) {
            logAndRecordDenial({
              phase: 'pre_tool_use',
              kind: 'pre_tool_use',
              toolName: rawToolName || 'tool',
              reasonCode: isNoTools ? 'no_tools_isolation' : 'user_input_unavailable',
            });
            return { permissionDecision: 'deny', permissionDecisionReason: isNoTools
              ? 'No-tools game isolation.' : 'No interactive user input handler is registered.' };
          }
          const lifecycleTool = isTurnLifecycleToolName(lowerToolName);
          if (lifecycleTool && !isPermissionAllowedUnderLocalEditPolicy({ ...req, kind: req.kind ?? 'hook' }, 'readonly')) {
            // An SDK-generated 'ask' hook can drop MCP provenance.
            logAndRecordDenial({
              phase: 'pre_tool_use',
              kind: 'pre_tool_use',
              toolName: rawToolName,
              reasonCode: 'readonly_lifecycle_tool_denied',
            });
            return { permissionDecision: 'deny', permissionDecisionReason: 'Read-only policy denied this lifecycle tool call.' };
          }
          if (isAsk && isOtherHubOrchestrationTool(lowerToolName) && !(isBgResearch && lowerToolName === 'get_quick_summary')) {
            logAndRecordDenial({
              phase: 'pre_tool_use',
              kind: 'pre_tool_use',
              toolName: rawToolName,
              reasonCode: 'ask_hub_orchestration_blocked',
            });
            return { permissionDecision: 'deny', permissionDecisionReason: 'Super Master ask cannot invoke Hub orchestration tools.' };
          }
          if (projectTool) {
            // Returning 'ask' would strip native permission provenance.
            if (canInvokeProjectTool(req, rawToolName, req.kind ?? 'hook')) return;
            logAndRecordDenial({ phase: 'pre_tool_use', kind: 'pre_tool_use', toolName: rawToolName,
              reasonCode: 'chief_project_scope_denied' });
            return { permissionDecision: 'deny', permissionDecisionReason: 'This tool is limited to the current Owner Chief turn.' };
          }
          if (isLocalDiagnosticToolRequest(req, lowerToolName)) {
            if (canInvokeDiagnosticTool(req, rawToolName, req.kind ?? 'hook')) return;
            logAndRecordDenial({ phase: 'pre_tool_use', kind: 'pre_tool_use', toolName: rawToolName,
              reasonCode: 'readonly_diagnostic_scope_denied' });
            return { permissionDecision: 'deny', permissionDecisionReason: 'This tool is limited to direct readonly host diagnostics.' };
          }
          const adoPermission = readonlyAdoPermission({ ...req, kind: req.kind ?? 'hook' }, lowerToolName, isAsk && !isBgResearch, mcpScope?.name);
          if (adoPermission === false || isPreToolUseUnsafeReadonlyTool(lowerToolName)) {
            if (adoPermission === false || isAsk || superMasterAutopilot || (readonlySuperMaster && isGitHubMcpTool(lowerToolName))) {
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
          if (!lifecycleTool && isToolAllowedUnderLocalEditPolicy(rawToolName, 'readonly')) return;
          // Fresh non-ask readonly sessions also have no historical approvals; preserve native kind:'mcp'.
          if (!isResumedSession) return;
          // Force classification on resumed sessions in case an earlier approval was remembered.
          return { permissionDecision: 'ask', permissionDecisionReason: 'Read-only policy requires a read-only permission request.' };
        },
        onPostToolUse: wrapAtToolBoundary,
        onPostToolUseFailure: (req) => wrapAtToolBoundary(req, true),
        onUserPromptSubmitted: interactiveWrap?.instructions
          ? () => ({ additionalContext: interactiveWrap.instructions }) : null,
        onPermissionRequest: async (req) => {
          activity.touch();
          const reqToolName = String((req && req.toolName) || '').trim();
          const lowerToolName = reqToolName.toLowerCase();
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
          if (isLocalProjectToolRequest(req, lowerToolName)) {
            if (canInvokeProjectTool(req, reqToolName, reqKind)) return { kind: 'approve-once' };
            logAndRecordDenial({ phase: 'permission_request', kind: reqKind, toolName,
              reasonCode: 'chief_project_scope_denied' });
            return denyTool('This tool is limited to the current Owner Chief turn.');
          }
          if (isLocalDiagnosticToolRequest(req, lowerToolName)) {
            if (canInvokeDiagnosticTool(req, reqToolName, reqKind)) return { kind: 'approve-once' };
            logAndRecordDenial({ phase: 'permission_request', kind: reqKind, toolName,
              reasonCode: 'readonly_diagnostic_scope_denied' });
            return denyTool('This tool is limited to direct readonly host diagnostics.');
          }
          if (readonly) {
            if (reqKind === 'hook') {
              const hookAllowed = isReadonlyHookPermissionAllowed(req, {
                isAsk,
                isBgResearch,
                hasUserInputHandler,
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
            if (isAsk && ((isOtherHubOrchestrationTool(lowerToolName) && !(isBgResearch && lowerToolName === 'get_quick_summary'))
              || (!isBgResearch && (reqKind === 'custom-tool' || (reqKind === 'mcp'
              && !isScopedMcpServerMatch(req.serverName, mcpScope?.name)))))) {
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
          if (execMode === 'autopilot' && !isHostAction) {
            return { kind: 'approve-once' };
          }
          const summary = extractToolDetail(toolName, req, toolName);
          awaitingApprovalCount += 1; if (session) activeSettleGuards.get(session)?.cancel();
          const approvalStartedAt = Date.now();
          try {
            const outcome = ctx.onApproval ? await ctx.onApproval({ toolName, summary, permissionRequest: req }) : 'rejected';
            telemetry.rt.recordApproval(outcome, Date.now() - approvalStartedAt);
            if (outcome === 'allowed-once') return { kind: 'approve-once', approvedInteractively: true };
            if (outcome === 'cancelled') return { kind: 'cancelled', reason: 'Approval request cancelled.' };
            logAndRecordDenial({
              phase: 'permission_request',
              kind: reqKind || 'unknown',
              toolName,
              reasonCode: 'user_declined',
            });
            return { kind: 'denied-interactively-by-user', feedback: 'Tool request declined. Continue using another approach.', forceReject: false };
          } finally {
            awaitingApprovalCount = Math.max(0, awaitingApprovalCount - 1);
            activity.touch();
          }
        },
      };

      let resetContextTierToDefault = false;

      if (sessionReused) {
        const ws = turnLease.warmSession;
        const prevModel = ws.model || '';
        const prevEffort = ws.reasoningEffort || '';
        const modelChanged = safeModel !== prevModel;
        const effortChanged = reasoningEffort !== prevEffort;
        const tierPlan = planWarmContextTierTransition({
          prevContextTier: ws.contextTier || '',
          prevContextTierFallback: Boolean(ws.contextTierFallback),
          requestedContextTier: contextTier,
        });
        const { contextTierChanged, setModelContextTier, inheritFallback } = tierPlan;
        const effectiveContextTierChanged = contextTierChanged && Boolean(setModelContextTier);
        resetContextTierToDefault = tierPlan.resetContextTierToDefault;
        let canKeepInPlace = !modelChanged && !effortChanged && !effectiveContextTierChanged;
        const switchStart = Date.now();
        if (!canKeepInPlace) {
          try {
            if (modelChanged || effectiveContextTierChanged) {
              const targetModel = safeModel || prevModel;
              if (targetModel && typeof ws.session?.setModel === 'function') {
                canKeepInPlace = await switchWarmModelWithFallbacks({
                  wsSession: ws.session,
                  targetModel,
                  reasoningEffort,
                  setModelContextTier,
                  requestedContextTier: contextTier,
                  lifecycleTimeoutMs,
                  withBoundedTimeout,
                  isAuthError: isCopilotAuthError,
                  isClientDisconnect: (msg) => Boolean(turnLease?.clientReused && SDK_DISCONNECT_RE.test(msg)),
                  logger,
                  onEffortFallback,
                  onContextTierFallback: () => { usedContextTierFallback = true; telemetry.recordContextTierFallback(); },
                });
              }
            } else if (effortChanged && reasoningEffort) {
              const applyEffort = typeof ws.session?.rpc?.model?.setReasoningEffort === 'function'
                ? () => ws.session.rpc.model.setReasoningEffort({ reasoningEffort })
                : (safeModel && typeof ws.session?.setModel === 'function'
                  ? () => ws.session.setModel(safeModel, { reasoningEffort })
                  : null);
              if (applyEffort) {
                try {
                  await withBoundedTimeout(
                    applyEffort(),
                    lifecycleTimeoutMs,
                    `Copilot SDK 切换推理档位超时（>${Math.round(lifecycleTimeoutMs / 1000)}s）`,
                  );
                  canKeepInPlace = true;
                } catch (effortErr) {
                  const effortMsg = effortErr?.message || String(effortErr || '');
                  if (isCopilotAuthError(effortMsg) || (turnLease?.clientReused && SDK_DISCONNECT_RE.test(effortMsg))) throw effortErr;
                  if (isReasoningEffortUnsupportedError(effortErr, isCopilotAuthError)) {
                    const retried = reasoningEffort === 'none' && await applySessionReasoningEffortDowngrade({
                      session: ws.session, model: safeModel, currentEffort: reasoningEffort, signal: ctx.signal,
                      lifecycleTimeoutMs, withBoundedTimeout, isAuthError: isCopilotAuthError, logger,
                    });
                    onEffortFallback(retried?.ok ? retried.nextEffort : ws.effectiveReasoningEffort || '');
                    if (!retried?.ok) logger.warn(`[copilot-worker] Warm session effort switch (${reasoningEffort}) rejected; continuing with current effort:`, effortMsg);
                    canKeepInPlace = true;
                  } else {
                    throw effortErr;
                  }
                }
              }
            }
          } catch (switchErr) {
            const switchMsg = switchErr?.message || String(switchErr || '');
            if (isCopilotAuthError(switchMsg) || (turnLease?.clientReused && SDK_DISCONNECT_RE.test(switchMsg))) throw switchErr;
            logger.warn('[copilot-worker] Warm session in-place model/effort/contextTier switch failed; falling back to resumeSession:', switchMsg);
            canKeepInPlace = false;
          }
        }
        if (canKeepInPlace) {
          session = ws.session;
          turnRef = ws.turnRef;
          turnRef.current = turnBindings;
          isResumedSession = true;
          if (!modelChanged && !effortChanged && ws.effortFallback) {
            usedEffortFallback = true;
            effectiveReasoningEffort = ws.effectiveReasoningEffort || '';
            telemetry.recordEffortFallback();
          }
          if (!modelChanged && inheritFallback) {
            usedContextTierFallback = true;
            telemetry.recordContextTierFallback();
          }
          sessionOpenMs = modelChanged || effortChanged || contextTierChanged ? Math.max(0, Date.now() - switchStart) : 0;
        } else {
          sessionReused = false;
          if (ws.turnRef) ws.turnRef.current = null;
          if (ws.session && typeof ws.session.disconnect === 'function') {
            await disconnectSdkSession(ws.session).catch(() => {});
          }
        }
      }
      if (!sessionReused) {
        turnRef = isAsk ? null : { current: turnBindings };
        const sdkTools = allowedHubToolSpecs.map((spec) => ({
          name: spec.name,
          description: spec.description || spec.name,
          parameters: spec.parameters || { type: 'object', properties: {} },
          skipPermission: true,
          defer: 'never',
          handler: async (args) => {
            const active = turnRef ? turnRef.current : turnBindings;
            if (!active?.toolHandlers.has(spec.name)) {
              return JSON.stringify({ ok: false, code: 'TURN_INACTIVE', error: 'The bound Copilot turn is no longer active.' });
            }
            try {
              const res = await active.executeHubTool(spec.name, args || {});
              return typeof res === 'string' ? res : JSON.stringify(res);
            } catch (err) {
              return formatHubToolError(err);
            }
          },
        }));
        const sessionOpts = {
          ...(!isAsk ? { streaming: true } : {}),
          ...(nativeContextEligible ? {
            infiniteSessions: { enabled: true, backgroundCompactionThreshold: nativeCompactionRatio },
          } : {}),
          ...(desiredNativeMode === 'autopilot' && !superMasterAutopilot
            && ((!ctx.directChat && supportsAutopilotExecutionConfig) || autopilotMaxContinuesExplicit) ? {
            execution: { autopilot: { continuationEnabled: safeAutopilotMaxContinues > 0, maxContinues: safeAutopilotMaxContinues } },
          } : {}),
          ...(safeModel ? { model: safeModel } : {}),
          ...(effectiveReasoningEffort ? { reasoningEffort: effectiveReasoningEffort } : {}),
          ...(contextTier ? { contextTier } : (resetContextTierToDefault ? { contextTier: 'default' } : {})),
          ...(scoped ? {
            configDirectory,
            enableConfigDiscovery: false,
            enableSkills: false,
            enableFileHooks: false,
            enableSessionStore: persistentScope,
            mcpServers: mcpScope.mcpServers,
          } : {}),
          ...(scoped || sessionDisabledMcps.length > 0 ? { disabledMcpServers: sessionDisabledMcps } : {}),
          ...(builtinGitHubRead ? { githubMcpToolConfig: { additionalTools: [...GITHUB_MCP_READ_TOOLS] } } : {}),
          ...(isNoTools ? { availableTools: [], includedBuiltinAgents: [] } : {}),
          ...(readonly ? { excludedTools: [...READONLY_EXCLUDED_TOOLS], includedBuiltinAgents: [] } : {}),
          ...(hasPreToolHook || hasToolOutputGuard || toolGuardConfig.inputGuard ? {
            hooks: {
              ...(hasPreToolHook || toolGuardConfig.inputGuard ? {
                onPreToolUse: turnRef
                  ? (args) => (turnRef.current ? turnRef.current.onPreToolUse(args) : { permissionDecision: 'deny', permissionDecisionReason: 'Copilot turn is no longer active.' })
                  : turnBindings.onPreToolUse,
              } : {}),
              ...(hasPostToolHooks || hasToolOutputGuard ? { onPostToolUse: turnRef ? (args) => turnRef.current?.onPostToolUse?.(args) : turnBindings.onPostToolUse } : {}),
              ...(hasPostToolHooks || hasToolOutputGuard ? { onPostToolUseFailure: turnRef ? (args) => turnRef.current?.onPostToolUseFailure?.(args) : turnBindings.onPostToolUseFailure } : {}),
              ...(superMasterMain ? { onUserPromptSubmitted: () => turnRef.current?.onUserPromptSubmitted?.() } : {}),
            },
          } : {}),
          ...(sdkTools.length > 0 ? { tools: sdkTools } : {}),
          ...(systemPromptText
            ? { systemMessage: { mode: isNoTools ? 'replace' : 'append', content: systemPromptText } }
            : {}),
          workingDirectory: ctx.workspaceDir,
          ...(!scoped && isCopilotRuntimeBin(effectiveSdkBin) && effectiveConfigDir ? { configDirectory: effectiveConfigDir } : {}),
          ...(resolvedSkillDirs.length > 0 ? { skillDirectories: resolvedSkillDirs } : {}),
          ...(hasUserInputHandler ? {
            onUserInputRequest: async (request) => {
              const handler = turnRef.current?.onUserInputRequest;
              if (!handler) throw new Error('Copilot turn is no longer active.');
              return handler(request);
            },
          } : {}),
          onPermissionRequest: turnRef
            ? async (req) => {
              if (!turnRef.current) return denyTool('Copilot turn is no longer active.');
              return turnRef.current.onPermissionRequest(req);
            }
            : turnBindings.onPermissionRequest,
        };
        const isAutopilotExecutionUnsupportedError = (err) => {
          const msg = String((err && err.message) || err || '');
          if (!msg || isCopilotAuthError(msg)) return false;
          return /(?:execution|autopilot|maxContinues|continuationEnabled)/i.test(msg)
            && /(?:unsupported|invalid\s+param|unknown\s+option|not\s+supported|unrecognized)/i.test(msg);
        };
        const isStreamingUnsupportedError = (err) => {
          const msg = String((err && err.message) || err || '');
          if (!msg || isCopilotAuthError(msg)) return false;
          return /\bstreaming\b/i.test(msg)
            && /(?:unsupported|invalid\s+param|unknown\s+option|not\s+supported|unrecognized)/i.test(msg);
        };
        const openSessionWithOptionFallbacks = (openFn, initialOpts, timeoutLabel, { label, abortSignal } = {}) => openSdkSessionWithOptionFallbacks({
          openFn, initialOpts, timeoutLabel, label, abortSignal, lifecycleTimeoutMs, withBoundedTimeout, withAbortSignal,
          isAuthError: isCopilotAuthError,
          isClientDisconnect: (msg) => Boolean(turnLease?.clientReused && SDK_DISCONNECT_RE.test(msg)),
          isStreamingUnsupported: isStreamingUnsupportedError,
          isAutopilotExecutionUnsupported: isAutopilotExecutionUnsupportedError,
          requestedContextTier: contextTier, logger,
          onEffortFallback,
          onContextTierFallback: () => { usedContextTierFallback = true; telemetry.recordContextTierFallback(); },
        });
        const createSdkSessionWithReasoningFallback = (opts) => openSessionWithOptionFallbacks(
          (candidate) => client.createSession(candidate),
          opts,
          `Copilot SDK 会话初始化超时（>${Math.round(lifecycleTimeoutMs / 1000)}s）`,
          { label: 'createSession', abortSignal: askSignal },
        );
        if (typeof ctx.onTool === 'function') {
          ctx.onTool(existingSid ? '正在加载会话上下文…' : '正在创建 Copilot 会话…');
        }
        const sessionOpenStart = Date.now();
        if (existingSid && typeof client.resumeSession === 'function') {
          try {
            session = await openSessionWithOptionFallbacks(
              (candidate) => client.resumeSession(existingSid, candidate),
              sessionOpts,
              `Copilot SDK 恢复会话超时（>${Math.round(lifecycleTimeoutMs / 1000)}s）`,
              { label: `resumeSession(${existingSid})`, abortSignal: ctx.signal },
            );
          } catch (resumeErr) {
            const resumeMsg = resumeErr && resumeErr.message ? resumeErr.message : String(resumeErr || '');
            if (ctx.signal?.aborted || isCopilotAuthError(resumeMsg) || nativeContextSessionId
              || (turnLease?.clientReused && SDK_DISCONNECT_RE.test(resumeMsg))) {
              throw resumeErr;
            }
            logger.warn(`[copilot-worker] SDK resumeSession(${existingSid}) failed, creating new session:`, resumeMsg);
            if (typeof ctx.onTool === 'function') ctx.onTool('原会话已失效，正在创建新 Copilot 会话…');
            isResumedSession = false;
            const fallbackCreateOpts = { ...sessionOpts };
            if (effectiveReasoningEffort) fallbackCreateOpts.reasoningEffort = effectiveReasoningEffort;
            else delete fallbackCreateOpts.reasoningEffort;
            if (usedContextTierFallback) delete fallbackCreateOpts.contextTier;
            session = await createSdkSessionWithReasoningFallback(fallbackCreateOpts);
          }
        } else {
          if (nativeContextSessionId) throw new Error('SDK cannot resume the verified native context.');
          isResumedSession = false;
          session = await createSdkSessionWithReasoningFallback(sessionOpts);
        }
        sessionOpenMs = Math.max(0, Date.now() - sessionOpenStart);
      }
      telemetry.setPhaseTiming({ clientStartMs, sessionOpenMs, clientReused, sessionReused });
      if (nativeContextSessionId && session.sessionId !== nativeContextSessionId) {
        throw new Error('SDK resumed a different session than the verified native context.');
      }

      const modeSignal = ctx.signal;
      const syncNativeSessionMode = async (targetSession, targetMode = desiredNativeMode) => {
        const modeRpc = targetSession?.rpc?.mode;
        const hasGet = typeof modeRpc?.get === 'function';
        const hasSet = typeof modeRpc?.set === 'function';
        const recordMode = (effective, fallback = false) => telemetry.setAgentMode({
          requested: desiredNativeMode, effective, fallback: fallback || targetMode !== desiredNativeMode,
        });
        const fallbackToInteractive = (reason) => {
          logger.warn('[copilot-worker] SDK Super Master autopilot unavailable; enforcing interactive:', reason);
          return syncNativeSessionMode(targetSession, 'interactive');
        };
        if (!targetMode) {
          if (hasGet) {
            try {
              const current = normalizeNativeAgentMode(await withBoundedTimeout(
                withAbortSignal(() => modeRpc.get(), modeSignal),
                lifecycleTimeoutMs,
                'Copilot SDK 读取会话模式超时',
              ));
              if (current) telemetry.setAgentMode({ effective: current });
            } catch (err) {
              const msg = String(err?.message || err || '');
              if (modeSignal?.aborted || isCopilotAuthError(msg) || (turnLease?.clientReused && SDK_DISCONNECT_RE.test(msg))) {
                throw err;
              }
            }
          }
          return;
        }
        let currentMode = '';
        if (hasGet) {
          try {
            currentMode = normalizeNativeAgentMode(await withBoundedTimeout(
              withAbortSignal(() => modeRpc.get(), modeSignal),
              lifecycleTimeoutMs,
              'Copilot SDK 读取会话模式超时',
            ));
          } catch (err) {
            const msg = String(err?.message || err || '');
            if (modeSignal?.aborted || isCopilotAuthError(msg) || (turnLease?.clientReused && SDK_DISCONNECT_RE.test(msg))) {
              throw err;
            }
            if (targetMode === 'autopilot') {
              if (superMasterAutopilot) return fallbackToInteractive(msg);
              recordMode('interactive', true);
              logger.warn('[copilot-worker] SDK rpc.mode.get failed while enabling autopilot; falling back to interactive:', msg);
              return;
            }
            logger.warn('[copilot-worker] SDK rpc.mode.get failed while verifying interactive mode:', msg);
          }
        }
        if (currentMode === targetMode) {
          recordMode(currentMode);
          return;
        }
        if (!hasSet) {
          if (targetMode === 'autopilot') {
            recordMode(currentMode || 'interactive', true);
            return;
          }
          if (hasGet && currentMode !== 'interactive') {
            throw new Error(
              `Copilot SDK session mode is ${currentMode || 'unverified'} and does not expose rpc.mode.set to enforce interactive.`,
            );
          }
          recordMode(currentMode || 'interactive');
          return;
        }
        let setRes;
        let verifiedMode = '';
        try {
          const setReq = currentMode
            ? { mode: targetMode, expectedMode: currentMode }
            : { mode: targetMode };
          setRes = await withBoundedTimeout(
            withAbortSignal(() => modeRpc.set(setReq), modeSignal),
            lifecycleTimeoutMs,
            'Copilot SDK 切换会话模式超时',
          );
          // SDK v4 mode.set can report status:"unchanged" alongside modeApplied:true; verify via mode.get() when available.
          if (hasGet) {
            verifiedMode = normalizeNativeAgentMode(await withBoundedTimeout(
              withAbortSignal(() => modeRpc.get(), modeSignal),
              lifecycleTimeoutMs,
              'Copilot SDK 核验会话模式超时',
            ));
          }
        } catch (err) {
          const msg = String(err?.message || err || '');
          if (modeSignal?.aborted || isCopilotAuthError(msg) || (turnLease?.clientReused && SDK_DISCONNECT_RE.test(msg))) {
            throw err;
          }
          if (targetMode === 'autopilot') {
            if (superMasterAutopilot) return fallbackToInteractive(msg);
            const effective = currentMode || 'interactive';
            recordMode(effective, true);
            logger.warn(`[copilot-worker] SDK rpc.mode.set(autopilot) failed; falling back to ${effective}:`, msg);
            return;
          }
          throw new Error(`Failed to enforce interactive mode on Copilot SDK session: ${msg}`);
        }
        const setResStatus = String(setRes?.status || '').trim().toLowerCase();
        const setResMode = normalizeNativeAgentMode(setRes);
        const confirmed = Boolean(
          !setRes?.confirmation
          && setRes?.modeApplied !== false
          && setResStatus !== 'cancelled'
          && setResStatus !== 'confirmation_required'
          && (!setResMode || setResMode === targetMode)
          && (!hasGet || verifiedMode === targetMode),
        );
        if (confirmed) {
          recordMode(verifiedMode || setResMode || targetMode);
          return;
        }
        if (targetMode === 'autopilot') {
          if (superMasterAutopilot) return fallbackToInteractive(`mode not verified (status=${setResStatus || 'unknown'})`);
          const effective = verifiedMode || setResMode || currentMode || 'interactive';
          recordMode(effective, true);
          logger.warn(
            `[copilot-worker] SDK rpc.mode.set(autopilot) was not applied (status=${setRes?.status || 'unknown'}, verified=${verifiedMode || setResMode || 'unknown'}); continuing in ${effective}.`,
          );
          return;
        }
        throw new Error(
          `Copilot SDK refused to switch session mode to interactive (status=${setRes?.status || 'unknown'}, verified=${verifiedMode || setResMode || currentMode || 'unknown'}).`,
        );
      };
      let nativeMode = desiredNativeMode;
      if (superMasterAutopilot) {
        try {
          if (typeof session.rpc?.mode?.get !== 'function' || typeof session.rpc?.mode?.set !== 'function'
            || typeof session.rpc?.options?.update !== 'function') {
            throw new Error('SDK does not expose mode readback and autopilot policy updates.');
          }
          await withAbortSignal(() => updateAutopilotCap(safeAutopilotMaxContinues), ctx.signal);
        } catch (error) {
          if (ctx.signal?.aborted || isCopilotAuthError(error.message)
            || (turnLease?.clientReused && SDK_DISCONNECT_RE.test(error.message))) throw error;
          logger.warn('[copilot-worker] Cannot bound Super Master autopilot; enforcing interactive:', error.message);
          nativeMode = 'interactive';
        }
      }
      const cachedWarmMode = sessionReused && !superMasterAutopilot && !turnLease?.warmSession?.agentModeFallback
        ? normalizeNativeAgentMode(turnLease?.warmSession?.effectiveAgentMode) : '';
      if (cachedWarmMode && (!nativeMode || cachedWarmMode === nativeMode)) {
        telemetry.setAgentMode({ requested: desiredNativeMode, effective: cachedWarmMode, fallback: false });
      } else await syncNativeSessionMode(session, nativeMode);
      nativeAutopilotActive = superMasterAutopilot && telemetry.snapshot().effectiveAgentMode === 'autopilot';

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
      if (!isAsk && !isHostAction && !isolatedReport && session && session.sessionId) {
        persistSessionId(ctx.sessionId, String(session.sessionId));
      }

      const state = {
        fullText: '',
        streamedMsgIds: new Set(),
        taskCompleteSummary: '',
        errors: [],
        lastReasoningHintAt: 0,
      };
      effectiveSdkSid = session && session.sessionId ? String(session.sessionId) : (existingSid || '');
      let nativeCompactionFailed = false;
      let nativeCompaction;
      const compactionReceipt = () => nativeCompaction || failedCompactionCount ? {
        nativeCompaction: { ...nativeCompaction, ...(failedCompactionCount ? { failedCount: failedCompactionCount } : {}) },
      } : {};
      let failedCompactionCount = 0;
      const pendingCompactions = new Map();
      const readNativeCompactionState = async (probe) => {
        const pendingAtRead = new Map(pendingCompactions);
        try {
          const { events, cursorStatus } = await probe(() => session.rpc.eventLog.read({
            direction: 'backward', max: 1, agentScope: 'primary',
            types: ['session.compaction_start', 'session.compaction_complete'],
          }));
          if (cursorStatus !== 'ok' || !Array.isArray(events)) return 'journal_unverified';
          const last = events.at(-1);
          if (last?.type === 'session.compaction_start') {
            const attemptId = last.data?.compactionAttemptId || '';
            if (!pendingCompactions.has(attemptId)) pendingCompactions.set(attemptId, last);
          }
          if (last?.type === 'session.compaction_complete') {
            const attemptId = last.data?.compactionAttemptId || '';
            const start = pendingAtRead.get(attemptId);
            // An older anonymous completion or a read that raced a new start is not proof.
            const matches = start && start === pendingCompactions.get(attemptId)
              && (attemptId || (start.id && last.parentId === start.id)
                || Date.parse(last.timestamp) > Date.parse(start.timestamp));
            if (last.data?.success !== true) nativeCompactionFailed = true;
            else if (matches) pendingCompactions.delete(attemptId);
          }
          if (nativeCompactionFailed) return 'compaction_failed';
          if (pendingCompactions.size > 0) return 'compaction_pending';
          return !last || last.type === 'session.compaction_complete' ? '' : 'journal_unverified';
        } catch {
          return 'journal_read_failed';
        }
      };
      const verifyNativeContext = async ({ verifyThreshold = false } = {}) => {
        const stage = verifyThreshold ? 'closeout' : 'resume';
        const reject = (reason, detail = '') => {
          if (!ctx.signal?.aborted) logger.warn(`[copilot-worker] Native context ${stage} unverified: ${reason}${detail}.`);
          return reason;
        };
        if (typeof session.rpc?.eventLog?.read !== 'function') return reject('journal_unsupported');
        if (verifyThreshold && typeof session.rpc?.metadata?.contextInfo !== 'function') return reject('threshold_unsupported');
        const startedAt = performance.now();
        let deadline = startedAt + (verifyThreshold ? 2000 : 6500);
        const delays = verifyThreshold ? [0, 200, 400, 800] : [0, 200, 200];
        const probe = (read) => {
          const timeout = Math.floor(Math.min(2000, deadline - performance.now()));
          if (timeout <= 0) throw new Error('SDK native context probe budget exhausted.');
          return withBoundedTimeout(withAbortSignal(read, ctx.signal), timeout, 'SDK native context probe timed out.');
        };
        let thresholdVerified = !verifyThreshold;
        let waitingForCompaction = false;
        let reason = 'threshold_unverified';
        // The journal and live events can straddle background compaction. Retry
        // missing evidence, but never override a known failure in this session.
        for (let attempt = 0; waitingForCompaction || attempt < delays.length; attempt++) {
          const delay = waitingForCompaction ? 500 : delays[attempt];
          if (nativeCompactionFailed || ctx.signal?.aborted || performance.now() + delay >= deadline) break;
          if (delay) await sleepAbortable(delay, ctx.signal);
          if (nativeCompactionFailed || ctx.signal?.aborted) break;
          if (!thresholdVerified) {
            try {
              const { contextInfo } = await probe(() => session.rpc.metadata.contextInfo({
                promptTokenLimit: 0, outputTokenLimit: 0, resolveOutputTokenLimit: false,
              }));
              const { compactionThreshold, promptTokenLimit } = contextInfo || {};
              reason = 'threshold_unverified';
              if (Number.isFinite(promptTokenLimit) && promptTokenLimit > 0
                && Number.isFinite(compactionThreshold) && compactionThreshold > 0) {
                const expected = promptTokenLimit * nativeCompactionRatio;
                // Allow block rounding without getting halfway from 81% to the disabled 80% default.
                const tolerance = promptTokenLimit * 0.004;
                if (Math.abs(compactionThreshold - expected) > tolerance) {
                  return reject('threshold_mismatch',
                    ` (observed=${compactionThreshold}, expected=${expected}, promptTokenLimit=${promptTokenLimit}, tolerance=${tolerance})`);
                }
                thresholdVerified = true;
              }
            } catch {
              reason = 'threshold_read_failed';
            }
          }
          if (thresholdVerified && !nativeCompactionFailed && !ctx.signal?.aborted) {
            reason = await readNativeCompactionState(probe);
            if (!reason && !nativeCompactionFailed && pendingCompactions.size === 0
              && !ctx.signal?.aborted && performance.now() < deadline) return '';
          }
          if (pendingCompactions.size && !waitingForCompaction) {
            waitingForCompaction = true;
            deadline = startedAt + 15_000;
          }
        }
        if (nativeCompactionFailed) return reject('compaction_failed');
        return reject(waitingForCompaction ? 'compaction_pending' : (reason || 'probe_budget_exhausted'));
      };
      const mcpMeta = { servers: new Map() };
      let contextUsage = null;
      let assistantUsage = null;
      let configuredModel = '';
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
      const fleetLifecycle = createFleetLifecycleTracker();
      const taskCompleteSettle = createTaskCompleteSettleGuard({
        graceMs: isAsk ? 0 : taskCompleteSettleGraceMs,
        canSettle: () => enteredSendAndWait && !aborted && !ctx.signal?.aborted
          && state.errors.length === 0 && !activity.isToolInFlight() && (state.activeTools?.size || 0) === 0
          && !fleetLifecycle.needsDrain() && awaitingApprovalCount === 0
          && awaitingQuestionCount === 0 && pendingCompactions.size === 0,
        onSettle: () => { settledViaTaskCompleteGrace = true; logger.warn('[copilot-worker] Settling Copilot SDK turn after task_complete grace window (sendAndWait did not resolve; steered autopilot requestId drift).'); }, checkBackgroundTasksActive: typeof session?.rpc?.tasks?.list === 'function' ? async () => hasActiveSdkBackgroundTasks(await session.rpc.tasks.list()) : null, onBackgroundTasksReconciled: (active, opts) => fleetLifecycle.reconcileBackgroundTasks(active, opts),
      });
      const unsub = typeof session.on === 'function'
        ? session.on((ev) => {
          const evType = ev && typeof ev === 'object' ? ev.type : '';
          const evData = (ev && typeof ev === 'object' && ev.data && typeof ev.data === 'object') ? ev.data : {};
          if (enteredSendAndWait) fleetLifecycle.observe(ev);
          if (enteredSendAndWait && evType === 'session.model_change' && !ev.checkpoint && !ev.agentId && !ev.agent_id
            && typeof evData.newModel === 'string') {
            // Legacy effectiveModel can also come from session history and is not turn configuration.
            const model = evData.newModel.trim();
            configuredModel = model === 'auto' ? '' : model;
          }
          if (enteredSendAndWait && !isAsk) {
            const usage = readCopilotUsageEvent(ev);
            if (usage) {
              telemetry.rt.recordUsage(usage);
              if (evType === 'session.usage_info') contextUsage = usage;
              else assistantUsage = usage;
            }
          }
          if (!ev?.checkpoint && hasCopilotProgress(evType, evData)) activity.touch();
          if (!ev?.agentId && !ev?.checkpoint) {
            if (evType === 'assistant.turn_start') {
              const observedMode = normalizeNativeAgentMode(evData.agentMode);
              if (observedMode) telemetry.observeAgentMode(observedMode);
            }
            if (evType === 'session.mode_changed' || evType === 'session.autopilot_stopped') sessionModeDirty = true;
            if (askLifecycle && enteredSendAndWait && evType === 'assistant.turn_start' && !askTurnStarted) {
              askTurnStarted = true;
              askLifecycle.started?.();
            }
            if (askTurnStarted && evType === 'session.idle' && evData.aborted === true) {
              askLifecycle.terminal('cancelled');
              confirmAskAbort();
            }
            if (evType === 'session.compaction_start') {
              pendingCompactions.set(evData.compactionAttemptId || '', ev);
              activity.touch();
              ctx.onTool?.('Copilot 正在原生压缩上下文…');
            } else if (evType === 'session.compaction_complete') {
              pendingCompactions.delete(evData.compactionAttemptId || '');
              const success = evData.success === true;
              if (enteredSendAndWait) telemetry.rt.recordCompaction({ success, tokensRemoved: evData.tokensRemoved });
              if (!success) nativeCompactionFailed = true;
              if (nativeContextEligible && enteredSendAndWait) {
                if (success) {
                  // Keep all optional measurements from the same (latest) successful compaction.
                  nativeCompaction = { count: (nativeCompaction?.count || 0) + 1 };
                  for (const key of ['preCompactionTokens', 'postCompactionTokens', 'tokensRemoved', 'messagesRemoved']) {
                    if (Number.isSafeInteger(evData[key]) && evData[key] > 0) nativeCompaction[key] = evData[key];
                  }
                } else if (evData.success === false) {
                  failedCompactionCount++;
                }
              }
              activity.touch();
              ctx.onTool?.(success ? 'Copilot 原生压缩完成，继续处理…' : 'Copilot 原生压缩未成功，当前轮次继续处理…');
            }
          }
          if (evType === 'subagent.started' && !ev?.checkpoint) {
            const subKey = String(evData.toolCallId || evData.agentId || ev?.agentId || '').trim();
            if (subKey) activity.tool(`subagent:${subKey}`, 'start');
            if (enteredSendAndWait) telemetry.rt.recordSubagent('started');
          } else if ((evType === 'subagent.completed' || evType === 'subagent.failed') && !ev?.checkpoint) {
            const subKey = String(evData.toolCallId || evData.agentId || ev?.agentId || '').trim();
            if (subKey) activity.tool(`subagent:${subKey}`, 'finish');
            if (enteredSendAndWait && evType === 'subagent.failed') telemetry.rt.recordSubagent('failed');
          } else if ((evType === 'assistant.reasoning_delta' || evType === 'assistant.reasoning') && !ev?.checkpoint) {
            telemetry.recordFirstOutput();
          } else if (evType === 'tool.execution_start' && !ev?.checkpoint) {
            ctx.onToolInvocation?.();
            activity.tool(getToolCallId(evData), 'start');
            telemetry.recordToolStart(evData.toolName || evData.name || '');
          } else if (evType === 'tool.execution_complete' && !ev?.checkpoint) {
            ctx.onToolInvocation?.();
            const callId = getToolCallId(evData);
            activity.tool(callId, 'finish');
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
          if (enteredSendAndWait) taskCompleteSettle.observe(ev);
        })
        : null;

      let rejectWait = null;
      const guardPromise = new Promise((_, reject) => {
        rejectWait = reject;
      });
      guardPromise.catch(() => {});
      const triggerAbort = (error) => {
        if (aborted) return;
        aborted = true; fleetLifecycle.dispose(); taskCompleteSettle.dispose();
        if (rejectWait) rejectWait(retainTurnContext(error, state.fullText, effectiveSdkSid));
        if (typeof session.abort === 'function') {
          Promise.resolve().then(() => session.abort()).catch(() => {});
        }
      };
      const onAbort = () => triggerAbort(resolveAbortError(ctx.signal, { preferReason: isAsk }));
      const turnStartedAt = Date.now();
      const { leaseBudgets } = ctx;
      const stopLease = startTurnLease({
        ...leaseBudgets, ...activity, isToolInFlight: () => activity.isToolInFlight() || fleetLifecycle.needsDrain(),
        logger, label: 'Copilot SDK', softWrapUpMs,
        isAwaitingApproval: () => awaitingApprovalCount > 0 || awaitingQuestionCount > 0,
        onTimeout: triggerAbort,
        // Immediate may fall through to a new SDK turn; interactive wrapping stays in tool hooks.
        onSoftWrapUp: interactiveWrap || nativeAutopilotActive
          ? undefined : (prompt) => session.send({ prompt, mode: 'immediate' }),
      });

      const activeSessionKeys = new Set([ctx.sessionId, ctx.turnQueueKey || ctx.sessionId]);
      if (!ctx.participantId && ctx.hubSessionId) activeSessionKeys.add(ctx.hubSessionId);
      try {
        if (ctx.signal?.aborted) throw resolveAbortError(ctx.signal, { preferReason: isAsk });
        if (ctx.signal) ctx.signal.addEventListener('abort', onAbort, { once: true });
        if (!isAsk) { for (const key of activeSessionKeys) activeSdkSessions.set(key, session); activeSettleGuards.set(session, taskCompleteSettle); }
        const sdkAttachments = (ctx.attachments || [])
          .filter((a) => a && a.localPath)
          .map((a) => ({ type: 'file', path: a.localPath, displayName: a.filename || '' }));
        if (typeof ctx.onTool === 'function' && !(ctx.directChat && sessionReused)) ctx.onTool('正在思考…');
        if (nativeContextSessionId && await verifyNativeContext()) {
          if (ctx.signal?.aborted || aborted) throw new Error('Copilot turn cancelled.');
          throw Object.assign(new Error('SDK compaction is pending, failed, or unverified; a checkpoint is needed.'), {
            failurePhase: 'native_context', zeroSideEffect: true,
          });
        }
        if (nativeContextEligible) ctx.assertNativeContextBinding(session.sessionId);
        if (ctx.signal?.aborted || aborted) throw new Error('Copilot turn cancelled.');
        ctx.onRuntimeTurnStart?.({
          externalSessionId: effectiveSdkSid,
          hasToolAdmissionGate: ctx.restartReplayEligible === true && softWrapUpMs === 0,
        });
        enteredSendAndWait = true;
        askLifecycle?.submitted();
        interactiveWrap?.start({ advisories: !nativeAutopilotActive });
        if (nativeAutopilotActive) activeSuperMasterAutopilot.add(session);
        const sendOutcome = await runSdkSendWithEffortFallback({
          runOnce: () => runSdkTurnWithFleetFallback({
            session, prompt: ctx.prompt, attachments: sdkAttachments, timeoutMs: leaseBudgets.maxTurnTimeoutMs || Infinity,
            fleetMode: ctx.fleetMode === true && !isAsk && !isolatedReport && !readonly && !isNoTools,
            signal: ctx.signal, isAborted: () => aborted, hasActivity: () => state.fullText.length > 0 || state.sawToolRound === true || Boolean(state.activeSubagents?.size), lifecycle: fleetLifecycle, onTool: ctx.onTool, logger,
          }),
          guardPromise, settlePromise: taskCompleteSettle.promise, session, model: safeModel,
          initialEffort: effectiveReasoningEffort, state, telemetry,
          signal: ctx.signal, isAborted: () => aborted, lifecycleTimeoutMs, withBoundedTimeout,
          isAuthError: isCopilotAuthError, logger,
        });
        effectiveReasoningEffort = sendOutcome.effectiveEffort;
        if (sendOutcome.fellBack) usedEffortFallback = true;
        taskCompleteSettle.dispose();
        stopLease();
        interactiveWrap?.stop();
        askLifecycle?.terminal(state.errors.length ? 'failed' : 'completed');
        if (ctx.signal && ctx.signal.aborted) throw new Error('Copilot turn cancelled.');
        if (state.errors.length > 0) throw new Error(state.errors[0]);
        finalizeCopilotText(state, ctx);
        const eventsModel = !isAsk && effectiveSdkSid && (!state.observedModel || state.observedModel === 'auto')
          ? readCopilotSessionModel(effectiveSdkSid, { sessionStateRoot })
          : '';
        const observedModel = (state.observedModel && state.observedModel !== 'auto')
          ? state.observedModel
          : (eventsModel || state.observedModel || '');
        const canVerifyNativeContext = nativeContextEligible && Boolean(session.sessionId);
        const nativeContextIssue = canVerifyNativeContext ? await verifyNativeContext({ verifyThreshold: true }) : '';
        ctx.signal?.throwIfAborted();
        nativeContextVerified = canVerifyNativeContext && !nativeContextIssue;
        const nativeContextCheckpointRequired = ['compaction_failed', 'compaction_pending', 'threshold_mismatch'].includes(nativeContextIssue);
        healthy = true;
        return {
          text: state.fullText,
          ...(!isAsk && effectiveSdkSid ? { externalSessionId: effectiveSdkSid } : {}),
          ...(observedModel ? { effectiveModel: observedModel } : {}),
          ...(configuredModel ? { configuredModel } : {}),
          responseEvidence: copilotReplyEvidence(state),
          ...(nativeContextVerified ? { nativeContext: true } : {}),
          ...compactionReceipt(),
          ...(nativeContextCheckpointRequired ? { nativeContextCheckpointRequired } : {}),
           ...(contextUsage || assistantUsage ? { copilotUsage: { ...contextUsage, ...assistantUsage } } : {}),
          telemetry: {
            ...telemetry.snapshot(),
            // Acceptance by the SDK describes the session configuration, not the response.
            ...(effectiveReasoningEffort ? { configuredEffort: effectiveReasoningEffort } : {}),
            ...(accountCtx.account ? { copilotAccount: accountCtx.account } : {}),
          },
        };
      } catch (error) {
        if (!enteredSendAndWait && error?.failurePhase === 'native_context') throw error;
        const err = retainTurnContext(error, state.fullText, effectiveSdkSid);
        Object.assign(err, compactionReceipt());
        turnAuthFailed = isCopilotAuthError(err.message);
        if (turnAuthFailed) invalidateQuotaAndModels(false);
        err.telemetry = telemetry.snapshot();
        err.failurePhase = 'mid_turn';
        err.zeroSideEffect = false;
        // The SDK's own maximum-wait timer may win the race at the same deadline.
        if (!ctx.signal?.aborted && leaseBudgets.maxTurnTimeoutMs > 0
          && Date.now() - turnStartedAt >= leaseBudgets.maxTurnTimeoutMs) {
          err.timedOut = true;
          err.code = 'TURN_MAX_TIMEOUT';
        }
        triggerAbort(err);
        throw err;
      } finally {
        if (enteredSendAndWait) {
          interactiveWrap?.stop();
          if (!turnAuthFailed) quota.afterTurn();
        }
        fleetLifecycle.dispose(); taskCompleteSettle.dispose(); stopLease();
        if (askAborted && askTurnStarted && aborted) {
          // An abort RPC or wait timeout alone does not mean the isolated turn stopped.
          await withAbortSignal(() => askAborted, AbortSignal.timeout(1200)).catch((error) => {
            if (error.name !== 'TimeoutError') throw error;
          });
        }
        activeSuperMasterAutopilot.delete(session); activeSettleGuards.delete(session);
        for (const key of activeSessionKeys) {
          if (activeSdkSessions.get(key) === session) activeSdkSessions.delete(key);
        }
        if (ctx.signal) ctx.signal.removeEventListener('abort', onAbort);
        if (typeof unsub === 'function') unsub();
      }
    } catch (error) {
      const disconnectedMsg = error?.message || '';
      reconnect = isAsk
        ? Boolean(retryDisconnected && lease?.reused && !askSession && !askSignal?.aborted
          && SDK_DISCONNECT_RE.test(disconnectedMsg))
        : Boolean(retryDisconnected && turnLease?.clientReused && !enteredSendAndWait && !ctx.signal?.aborted
          && (SDK_DISCONNECT_RE.test(disconnectedMsg) || /Copilot SDK client ping timed out/i.test(disconnectedMsg)));
      if (!reconnect) {
        if (error && typeof error === 'object') {
          if (!error.telemetry) {
            error.telemetry = telemetry.snapshot();
          }
          const snap = error.telemetry;
          const hasPartial = Boolean(typeof error.partialText === 'string' && error.partialText.trim());
          const authFailure = isCopilotAuthError(error.message || '');
          if (authFailure) {
            if (!turnAuthFailed) invalidateQuotaAndModels(false);
            healthy = false;
            error.authRequired = { kind: 'copilot' };
          }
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
      // Unconditionally disarm turn callbacks on pooled/non-ask turns before async disconnect/teardown.
      if (turnRef) turnRef.current = null;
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
      } else if (turnLease) {
        let canReuseClient = healthy && !ctx.signal?.aborted
          && (!session || typeof session.disconnect === 'function');
        const canKeepWarmSession = canReuseClient && warmSessionEligible && !settledViaTaskCompleteGrace
          && (!nativeContextEligible || nativeContextVerified)
          && Boolean(effectiveSdkSid && session && typeof session.disconnect === 'function');
        if (canReuseClient && !canKeepWarmSession && session && typeof session.disconnect === 'function') {
          try {
            await disconnectSdkSession(session);
          } catch {
            canReuseClient = false;
            logger.warn('[copilot-worker] Copilot session cleanup failed; retiring pooled client.');
          }
        }
        const warmModeSnapshot = canKeepWarmSession && !sessionModeDirty ? telemetry.snapshot() : null;
        await turnLease.release({
          healthy: canReuseClient, replaceHandle: handle,
          warmSession: canKeepWarmSession ? {
            session, sessionId: effectiveSdkSid, sessionKey, model: safeModel, reasoningEffort, effectiveReasoningEffort, contextTier, turnRef,
            effortFallback: usedEffortFallback, contextTierFallback: usedContextTierFallback,
            effectiveAgentMode: warmModeSnapshot?.effectiveAgentMode || '',
            agentModeFallback: Boolean(warmModeSnapshot?.agentModeFallback),
          } : null,
        });
      } else {
        await safeStopClient(client);
      }
    }
    return runViaSdk(ctx, false);
  }

  const detachWarmForMcp = async (opts) => {
    const sid = opts?.externalSessionId || (opts?.sessionId ? sessionMap.get(opts.sessionId) : '');
    if (sid) await turnPool.detachSession(sid).catch(() => {});
  };
  const activeWorkflowRuns = new Map();

  return {
    askAttemptEvidence: true,
    startQuotaPolling(mod) {
      if (engine !== 'sdk') return;
      quotaSdk = mod;
      quota.start();
    },
    getLiveModels: () => quota.getModelsSnapshot() || turnObservedLiveModels,
    getDefaultModel: () => {
      try {
        const clean = normalizeModelId(defaultModel);
        return clean && clean.toLowerCase() !== 'auto' ? clean : '';
      } catch {
        return '';
      }
    },
    getCopilotQuota: () => {
      syncHostCliAccountChange();
      const snap = quota.getSnapshot();
      if (!snap) return null;
      return snap.account ? snap : (lastObservedCliAccount ? { ...snap, account: lastObservedCliAccount } : snap);
    },
    getCopilotAccounts: () => syncHostCliAccountChange(),
    getSkillBudgetInfo() {
      return skillBudgetInfo ? { ...skillBudgetInfo } : null;
    },
    getPoolStats() {
      return turnPool.stats();
    },
    async steer(sessionId, { prompt, attachments = [], requireSuperMasterAutopilot = false }) {
      const liveSession = activeSdkSessions.get(sessionId);
      if (!liveSession || typeof liveSession.send !== 'function'
        || (requireSuperMasterAutopilot && !activeSuperMasterAutopilot.has(liveSession))) return false;
      const sdkAttachments = (attachments || []).filter((a) => a && a.localPath).map((a) => ({ type: 'file', path: a.localPath, displayName: a.filename || '' }));
      const steerPrompt = String(prompt || ''); const clientTurnId = `hub-steer-${++steerSeq}`; const settleGuard = activeSettleGuards.get(liveSession); const steerToken = settleGuard?.beginSteer({ prompt: steerPrompt, clientTurnId });
      try { const msgId = await liveSession.send({ prompt: steerPrompt, ...(sdkAttachments.length > 0 ? { attachments: sdkAttachments } : {}), mode: 'immediate', clientTurnId }); settleGuard?.markSteerDispatched(steerToken, msgId); } catch (err) { settleGuard?.abortSteer(steerToken); throw err; }
      return true;
    },
    async listMcpServers(opts) {
      if (!opts?.passiveOnly) await detachWarmForMcp(opts);
      return mcpController.listMcpServers(opts);
    },
    async startMcpOAuth(opts) {
      await detachWarmForMcp(opts);
      return mcpController.startMcpOAuth(opts);
    },
    async completeMcpOAuth(opts) {
      await detachWarmForMcp(opts);
      try {
        return await mcpController.completeMcpOAuth(opts);
      } finally {
        await turnPool.invalidateIdle().catch(() => {});
      }
    },
    async reconnectMcpServer(opts) {
      await detachWarmForMcp(opts);
      try {
        return await mcpController.reconnectMcpServer(opts);
      } finally {
        await turnPool.invalidateIdle().catch(() => {});
      }
    },
    async toggleMcpServer(opts) {
      await detachWarmForMcp(opts);
      try {
        return await mcpController.toggleMcpServer(opts);
      } finally {
        await turnPool.invalidateIdle().catch(() => {});
      }
    },
    disposeMcpSessions() {
      return mcpController.disposeAll();
    },
    async invalidateAuthCache() {
      invalidateQuotaAndModels(true);
      await Promise.all([
        askPool.invalidateIdle().catch(() => {}),
        turnPool.invalidateIdle().catch(() => {}),
      ]);
    },
    drainIdle() {
      return Promise.all([quota.stop(), turnPool.drainIdle(), mcpController.disposeAll()]);
    },
    stop() {
      return Promise.all([quota.stop(), askPool.stop(), turnPool.stop(), mcpController.disposeAll()]);
    },
    resumeWorkflow(opts = {}) {
      return executeWorkflowResume(opts, { activeWorkflowRuns, runTurn: (ctx) => this.runTurn(ctx), defaultWorkspaceDir: process.cwd() });
    },
    async runTurn(turnCtx) {
      if (ownerOnly && (!turnCtx.member || turnCtx.member.role !== 'owner')) {
        throw new Error('安全策略拦截：Copilot 节点默认仅允许管理员（owner）使用。');
      }
      const leaseBudgets = leaseBudgetsFor(turnCtx);
      const isolatedReport = turnCtx.watchBatchReport === true && turnCtx.executionMode === 'no_tools';
      if (turnCtx.externalSessionId && !turnCtx.isSuperMasterAsk && !isolatedReport) {
        const safeSid = String(turnCtx.externalSessionId).replace(/[^a-zA-Z0-9._-]/g, '');
        if (safeSid && turnPool.hasWarmSession(safeSid)) {
          await turnPool.detachSession(safeSid).catch(() => {});
        }
        const sessDir = path.join(sessionStateRoot, safeSid);
        if (safeSid && isSessionBusy(sessDir)) {
          throw new Error(
            '该会话正在 Copilot Desktop App 中运行并持锁（当前为只读观战模式）。请点击「引用到新网页对话」发起新任务，或等待桌面端空闲后再续聊。',
          );
        }
      }
      const epochNum = Number(turnCtx.sessionEpoch || 0);
      const wfTracker = turnCtx.onWorkflowUpdate ? createWorkflowRunTracker({ activeRuns: activeWorkflowRuns, sessionId: turnCtx.hubSessionId || turnCtx.sessionId, projectId: turnCtx.projectId || '', hostId: turnCtx.hostId || '', onWorkflowUpdate: turnCtx.onWorkflowUpdate }) : null;
      const effectiveCtx = {
        ...turnCtx,
        ...(wfTracker ? { onWorkflowEvent: (ev) => wfTracker.observe(ev) } : {}),
        leaseBudgets,
        ...(turnCtx.isSuperMasterAsk ? { executionMode: 'readonly', autoApprove: false } : {}),
        ...(isolatedReport ? { externalSessionId: '', nativeContextEligible: false } : {}),
        turnQueueKey: turnCtx.sessionId,
        ...(epochNum > 0 && (!turnCtx.externalSessionId || isolatedReport)
          ? { sessionId: `${turnCtx.sessionId}#e${Math.floor(epochNum)}` }
          : {}),
      };
      const attachModel = (res) => {
        if (!res || typeof res !== 'object') return { modelConfirmed: false };
        const confirmed = Boolean(res.effectiveModel);
        return { ...res, modelConfirmed: confirmed };
      };
      const restricted = isRestrictedToolMode(effectiveCtx) || effectiveCtx.disableMcp === true || Boolean(effectiveCtx.requiredMcp);
      const requiresSdk = restricted || effectiveCtx.isHostAction === true;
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
      if (engine === 'sdk' || requiresSdk) {
        try {
          const { nativeContextCheckpointRequired, ...result } = await runViaSdk(effectiveCtx);
          if (nativeEligible && result.nativeContext) {
            if (!writeNativeBinding(bindingKey, result.externalSessionId)) delete result.nativeContext;
          } else if (needsNativeResume || nativeContextCheckpointRequired) writeNativeBinding(bindingKey, '!checkpoint');
          return attachModel(result);
        } catch (err) {
          if (effectiveCtx.signal && effectiveCtx.signal.aborted) {
            throw err;
          }
          const msg = err && err.message ? err.message : String(err || '');
          const transientPreStart = err?.failurePhase === 'pre_start' && err.zeroSideEffect === true
            && (SDK_DISCONNECT_RE.test(msg) || msg.startsWith('Copilot SDK 恢复会话超时'));
          if ((needsNativeResume || (nativeEligible && err?.nativeCompaction?.failedCount > 0)) && !transientPreStart) {
            writeNativeBinding(bindingKey, '!checkpoint');
            if (err?.zeroSideEffect === true && err.failurePhase !== 'mid_turn') {
              throw nativeFailure(formatCopilotError(msg, copilotBin));
            }
          }
          if (nativeEligible && restricted && err?.isSdkUnavailable && err.zeroSideEffect === true) {
            throw nativeFailure(formatCopilotError(msg, copilotBin));
          }
          if (isCopilotAuthError(msg)) {
            void askPool.invalidateIdle().catch(() => {});
            void turnPool.invalidateIdle().catch(() => {});
            err.authRequired = { kind: 'copilot' };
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
          if (restricted || effectiveCtx.isHostAction === true) {
            throw new Error(
              effectiveCtx.isHostAction === true
                ? '1-hop host actions require @github/copilot-sdk to enforce L3 permission guards; ACP/CLI fallback is forbidden.'
                : 'Restricted tool modes require @github/copilot-sdk; ACP/CLI cannot enforce session tool visibility. Install the SDK before retrying.',
            );
          }
          if (isCopilotRuntimeBin(copilotBin)) {
            throw new Error(
              `Copilot SDK 依赖不可用（${sanitizeRelayText(msg, 240)}），且当前 COPILOT_CLI_BIN（${copilotBin}）指向仅支持 SDK 模式的 copilot-runtime，无法降级到 --acp。请在宿主机安装 @github/copilot-sdk，或将 COPILOT_CLI_BIN 指向完整版 copilot CLI。`,
            );
          }
          logger.warn('[copilot-worker] SDK package unavailable, falling back to ACP:', msg);
        }
      }
      if (engine === 'cli') {
        try {
          return attachModel(await runViaCli(effectiveCtx));
        } catch (cliErr) {
          if (cliErr && isCopilotAuthError(cliErr.message || '')) {
            cliErr.authRequired = { kind: 'copilot' };
          }
          throw cliErr;
        }
      }
      if (isCopilotRuntimeBin(copilotBin)) {
        throw new Error(
          formatCopilotError(
            "copilot-runtime: unsupported mode '--acp'; this executable only provides the SDK JSON-RPC server",
            copilotBin,
          ),
        );
      }
      try {
        return attachModel(await runViaAcp(effectiveCtx));
      } catch (acpErr) {
        if (acpErr && isCopilotAuthError(acpErr.message || '')) {
          acpErr.authRequired = { kind: 'copilot' };
        }
        throw acpErr;
      }
    },
  };
}

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { boundArchivedText, DeltaBatcher } from './deltaBatcher.mjs';
import { annotateAzurePrompt, createAzureAuthController, resolveAzureProfile, validateAzureProfileId } from './azureAuth.mjs';
import { handleHostPruneSessionsEnvelope } from './bridge/session-prune.mjs';
import {
  inspectSessionLockFile, isPidAlive, listExternallyLockedSessions, sessionLockPath, writeSessionLockFile,
} from './bridge/session-locks.mjs';
import { createGitHubAuthController } from './githubAuth.mjs';
import { formatCapabilityPackSyncError, formatCapabilityPacksPromptAppendix, syncCapabilityPacks } from './capabilityPacks.mjs';
import { cloneManagedRepo, defaultManagedReposRoot, inspectGitWorkspace, normalizeGitRepoInput } from './gitRepo.mjs';
import { needsTurnPreflight, runTurnPreflight, workspacePreflightReason } from './hostPreflight.mjs';
import { createHostTelemetry } from './hostTelemetry.mjs';
import { createHostRuntimeMetrics } from './runtimeMetrics.mjs';
import { getCachedHostToolchains } from './toolchains.mjs';
import { setTimeout as sleep } from 'node:timers/promises';
import { ensureWorkspaceDir, evaluateApprovalPolicy, isToolAllowedUnderLocalEditPolicy, isSuperMasterRestrictedLocalEditPolicy, isPermissionAllowedUnderLocalEditPolicy, needsSeparateProjectLeadTurn, READONLY_CHIEF_TOOLS, resolveMemberWorkspace, resolveTurnExecutionMode, resolveTurnLocalEditPolicy, validateRequestedWorkspacePath } from './policy.mjs';
import { classifyL3ToolApproval } from './l3ToolRisk.mjs';
import { collectNewDeliverables, extractReferencedDeliverables, formatAttachmentPromptPrefix, uploadDeliverables } from './attachments.mjs';
import { TOOL_TRACE_ID_LIMIT, ToolTrace } from './tool-trace.mjs';
import { isStackChanVoicePrompt } from './toolGuards.mjs';
import { createTurnTraceTracker } from './turnTrace.mjs';
import {
  createRearviewLedger,
  observeRearviewApprovalOutcome,
  observeRearviewQuestionError,
  observeRearviewSubagentEvent,
  observeRearviewToolLifecycle,
} from './rearview.mjs';
import { createTurnRunawayGuard } from './runawayGuard.mjs';
import { buildTurnStepTelemetry, recordSubagentToolTrace } from './stepTelemetry.mjs';
import { buildToolOutputSlice, createTurnToolContext } from './bridge/tool-output-slice.mjs';
import { createInteractiveWrap, newerQueuePressure } from './interactive-wrap.mjs';
import { VERIFICATION_STRATEGIES, createPrReadyTool, executeHostPrMerge } from './premerge.mjs';
import { createDeliveryLifecycleTracker, normalizeDeliveryBinding } from './deliveryLifecycle.mjs';
import { isBackgroundProjectLead, superMasterMethods } from './bridge/super-master.mjs';
import { hostActionMethods } from './bridge/host-action-runner.mjs';
import { buildReadMemoryTool } from './bridge/hub-memory.mjs';
import { buildOrdinaryDirectChatTools } from './bridge/chief-handoff.mjs';
import { collectToolPhotoAttachments, mergeUniqueAttachments } from './bridge/tool-attachments.mjs';
import { buildHumanDecisionTools } from './bridge/decision-tools.mjs';
import { buildGlobalConnectorTools } from './bridge/device-tools.mjs';
import { buildGetHostTelemetryTool } from './bridge/host-telemetry.mjs';
import { buildReplyProvenanceTelemetry, DEFERRED_DRAINING_STEER_GRACE_MS, nativeContextReceiptFields, transportMethods } from './bridge/transport.mjs';
import { workspaceMethods } from './bridge/workspace.mjs';
import { relayMethods } from './bridge/relay.mjs';
import { emitTurnTelemetryBeacon, enrichTurnTelemetry } from './bridge/telemetry.mjs';
import { mcpBridgeMethods } from './bridge/mcp.mjs';
import { buildPeerMessagePrompt, peerAndMasterMethods, resolveTurnQueueKey } from './bridge/peer-and-master.mjs';
import { workflowBridgeMethods } from './workflow.mjs';
import { http1Fetch } from './http1Fetch.mjs';

export { buildPeerMessagePrompt, resolveTurnQueueKey };

function mainWorkOrderReceiptFields(binding, turnId) {
  return binding.workOrderId && !binding.workOrderAppendId
    ? { messageId: `m_wm_${crypto.createHash('sha256').update(turnId).digest('hex').slice(0, 40)}` }
    : {};
}

const TOOL_SUMMARY_LIMIT = 160;
const PRESTART_PRESSURE_TTL_MS = 30_000;
const MAX_PRESTART_PRESSURE = 256;
const LIVE_PROGRESS_GRACE_MS = 180_000;
const EXTERNAL_SESSION_ID_PATTERN = /^(?:[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}|hub-[\da-f]{32})$/i;
const TRUSTED_SUPER_MASTER_START = Symbol('trusted-super-master-start');
const TRUSTED_INTERACTIVE_START = Symbol('trusted-interactive-start');
const TRUSTED_PROJECT_LEAD_BG = Symbol('trusted-project-lead-background');
const MAX_DEFERRED_DRAINING_STEERS = 64;
const DEFERRED_DRAINING_STEER_TTL_MS = 5 * 60 * 1000;
const NON_FILE_TOOLS = new Set(['ask_user', 'ask_user_question', 'report_intent', 'task_complete', 'think', 'update_todo']);

function summarizeToolLabel(label) {
  return stripVTControlCharacters(String(label || ''))
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, TOOL_SUMMARY_LIMIT)
    .replace(/[\uD800-\uDBFF]$/, '');
}

function isSuperMasterMain(payload) {
  return payload?.isSuperMaster && (!payload.sessionRole || payload.sessionRole === 'super_master')
    && !payload.isPeerMessage && !payload.isRoom && !payload.workOrderId;
}

function isReadonlySuperMasterContext(payload) {
  return Boolean(
    isSuperMasterMain(payload)
    || (payload?.isSuperMaster === true && payload.sessionRole === 'super_master_verifier'
      && !payload.isPeerMessage && !payload.isRoom && !payload.workOrderId),
  );
}

function isInteractiveSuperMaster(payload) {
  return payload?.turnProfile === 'super_master_interactive' && payload.sourceMessageId && isSuperMasterMain(payload);
}

function isDirectInteractiveChat(payload) {
  return payload?.foregroundInteractive === true
    && !payload.isSuperMaster && !payload.isRoom && !payload.isPeerMessage
    && !payload.workOrderId && !mutesFollowupEvents(payload);
}

function isForegroundInteractiveTurn(payload) {
  return Boolean(isInteractiveSuperMaster(payload) || isDirectInteractiveChat(payload));
}

function isBackgroundSuperMaster(payload) {
  return payload?.turnProfile === 'super_master_background' && payload.sourceMessageId
    && isSuperMasterMain(payload) && payload.executionMode === 'readonly';
}

const HIDDEN_INTERNAL_STREAM_ROLES = new Set(['super_master_verifier', 'super_master_lead_triage']);
const TURN_GITHUB_AUTH_RE = /bad credentials|http 401\b|401 unauthorized|gh auth login|refresh_expired/i;
const TURN_COPILOT_AUTH_RE = /authentication required|not authenticated|no authentication|not signed in|not logged in|please run [`'"]?copilot login|尚未登录认证/i;

function resolveTurnAuthRequired(err, message) {
  if (err && typeof err === 'object' && err.authRequired && typeof err.authRequired === 'object') {
    const kind = String(err.authRequired.kind || '').trim();
    if (kind === 'copilot' || kind === 'github') return { kind };
  }
  const text = String(message || '');
  if (TURN_GITHUB_AUTH_RE.test(text)) return { kind: 'github' };
  if (TURN_COPILOT_AUTH_RE.test(text)) return { kind: 'copilot' };
  return null;
}

function isHiddenInternalStreamTurn(payload, sessionId = '') {
  const role = String(payload?.sessionRole || '').trim();
  if (HIDDEN_INTERNAL_STREAM_ROLES.has(role)) return true;
  return payload?.isSuperMaster === true && /^(?:sm_verify_|sm_triage_)/.test(String(sessionId || ''));
}

function mutesFollowupEvents(payload) {
  return payload?.watchBatchReport === true || payload?.scopedFollowupRunner === true
    || payload?.quietPolicy?.hidden === true || payload?.quietPolicy?.redDotAllowed === false;
}

function suppressesTurnStream({ payload, sessionId }) {
  return isHiddenInternalStreamTurn(payload, sessionId) || mutesFollowupEvents(payload)
    || (payload?.foregroundInteractive !== true && Boolean(
      payload?.workOrderId || payload?.workOrderRoomId || String(sessionId || '').startsWith('exec_'),
    ));
}

function turnDeliveryBinding({ sessionId, turnId, payload = {} }) {
  return normalizeDeliveryBinding({
    workOrderId: payload.workOrderId,
    workOrderAppendId: payload.workOrderAppendId,
    roomId: payload.workOrderRoomId,
    sessionId,
    turnId,
    repo: payload.projectRepo?.repo || payload.repo,
    prNumber: payload.prNumber,
    headSha: payload.headSha,
    deliveryKey: payload.deliveryKey,
    criteriaDigest: payload.criteriaDigest,
  });
}

function turnLimit(value, name, min, max) {
  const parsed = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : value;
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new RangeError(`${name} must be an integer from ${min} to ${max}.`);
  }
  return parsed;
}

const LOCAL_SESSION_OWNERS_KEY = Symbol.for('web-agent-hub.bridge.localSessionOwners');

export class WebAgentHubBridge {
  static _localSessionOwners = globalThis[LOCAL_SESSION_OWNERS_KEY]
    || (globalThis[LOCAL_SESSION_OWNERS_KEY] = new Map());

  constructor({
    hubUrl,
    hostId,
    hostToken,
    displayName,
    adapterType = 'dsh',
    adapterLabel = '',
    workspaceMode = undefined,
    relayOnly = false,
    capabilities = null,
    fetchFile = null,
    version = '0.2.150',
    interactiveQueueGraceMs = process.env.WEB_AGENT_HUB_INTERACTIVE_QUEUE_GRACE_MS,
    maxConcurrentTurns = process.env.WEB_AGENT_HUB_MAX_CONCURRENT_TURNS,
    maxInteractiveOverflowSlots = process.env.WEB_AGENT_HUB_INTERACTIVE_OVERFLOW_SLOTS ?? 1,
    maxQueuedTurns = process.env.WEB_AGENT_HUB_MAX_QUEUED_TURNS ?? 64,
    machine = '',
    startedAt = '',
    workspacesMap = {},
    workspacesBaseRoot = '',
    managedReposRoot = '',
    cloneManagedRepoImpl = cloneManagedRepo,
    executeHostPrMergeImpl = executeHostPrMerge,
    getModels = null,
    getWorkspaceTree = null,
    getMcpServers = null,
    getScheduledTasks = null,
    readSessionHistory = null, getSessionJournalBytes = null,
    onSessionBound = null,
    getUpdateStatus = null,
    getControlPlaneInfo = null,
    getToolchains = getCachedHostToolchains,
    onUpdateRequested = null,
    onActiveSessions = null,
    onPruneLocalSessions = null,
    getLocalSessionCount = null,
    externalDrainingSessions = null,
    sessionLockDir = '',
    sessionLockStaleMs = 5 * 60 * 1000,
    sessionLockPollIntervalMs = 1500,
    runner,
    fetchImpl = http1Fetch,
    WebSocketImpl = globalThis.WebSocket,
    logger = console,
    deltaIntervalMs = 120,
    heartbeatIntervalMs = 20000,
    heartbeatCollectTimeoutMs = 8000,
    heartbeatRetryDelayMs = 3000,
    workspaceTreeCacheTtlMs = 15000,
    workspaceTreeRefreshIntervalMs = undefined,
    workspaceTreeInitialWaitMs = 1500,
    heartbeatTimeoutMs = 10000,
    httpTimeoutMs = 15000,
    ackTimeoutMs = 8000,
    staleTurnIdleMs = 45 * 60 * 1000,
    staleToolIdleMs = 0,
    staleTurnCheckIntervalMs = 60 * 1000,
    staleTurnCancelGraceMs = undefined,
    runawayBudgets = {},
    fallbackPollIntervalMs = 5000,
    wsLivenessCheckIntervalMs = 60000,
    wsSilentTimeoutMs = 300000,
    wsPingTimeoutMs = 10000,
    quotaReconnectDelaysMs = [60000, 120000, 300000],
    fastCloseReconnectDelaysMs = [10000, 30000, 60000],
    fastCloseThresholdMs = 10000,
    azureAuthController = null,
    azureAuthOptions = {},
    copilotAuthController = null,
    githubAuthController = null,
    githubAuthOptions = {},
    githubBindings = {},
    inspectGitWorkspaceImpl = inspectGitWorkspace,
    runTurnPreflightImpl = runTurnPreflight,
    rearview = null,
    rearviewOptions = {},
  }) {
    this.hubUrl = String(hubUrl || '').replace(/\/+$/, '');
    this.hostId = String(hostId || 'home-pc');
    this.hostToken = String(hostToken || '');
    this.displayName = String(displayName || this.hostId);
    this.adapterType = String(adapterType || 'dsh');
    this._initCloudAndRelayOptions({ workspaceMode, relayOnly, adapterLabel, capabilities, fetchFile });
    this.version = String(version || '0.2.3');
    this.machine = String(machine || os.hostname() || '').trim().slice(0, 64);
    this.startedAt = startedAt ? String(startedAt).trim().slice(0, 40) : new Date().toISOString();
    this.askRuntimeId = crypto.randomUUID();
    this._seenBoundedAsks = new Map();
    this._inFlightMergeRequests = new Set();
    this._completedMergeRequests = new Map();
    this.workspacesMap = workspacesMap;
    this.workspacesBaseRoot = workspacesBaseRoot;
    this.managedReposRoot = managedReposRoot ? path.resolve(managedReposRoot) : defaultManagedReposRoot();
    this.cloneManagedRepoImpl = typeof cloneManagedRepoImpl === 'function' ? cloneManagedRepoImpl : cloneManagedRepo;
    this.executeHostPrMergeImpl = typeof executeHostPrMergeImpl === 'function' ? executeHostPrMergeImpl : executeHostPrMerge;
    this.getModels = typeof getModels === 'function' ? getModels : null;
    this.getWorkspaceTree = typeof getWorkspaceTree === 'function' ? getWorkspaceTree : null;
    this.onPruneLocalSessions = typeof onPruneLocalSessions === 'function' ? onPruneLocalSessions : null;
    this.getLocalSessionCount = typeof getLocalSessionCount === 'function' ? getLocalSessionCount : null;
    this._pruneSessionsInFlight = false;
    this.workspaceTreeCacheTtlMs = Number.isFinite(Number(workspaceTreeCacheTtlMs))
      ? Math.max(0, Math.floor(Number(workspaceTreeCacheTtlMs))) : 15000;
    this.workspaceTreeRefreshIntervalMs = workspaceTreeRefreshIntervalMs === 0 ? 0
      : Math.max(100, Number(workspaceTreeRefreshIntervalMs) || Math.max(heartbeatIntervalMs, 60000));
    this.workspaceTreeInitialWaitMs = Math.max(50, Number(workspaceTreeInitialWaitMs) || 1500);
    this.heartbeatRetryDelayMs = heartbeatRetryDelayMs === 0 ? 0 : Math.max(50, Number(heartbeatRetryDelayMs) || 5000);
    this.runawayBudgets = runawayBudgets && typeof runawayBudgets === 'object' ? runawayBudgets : {};
    this._workspaceTreeCache = null; // { fn, at, value }
    this._workspaceTreeInFlight = null; // { fn, promise }
    this.getMcpServers = typeof getMcpServers === 'function' ? getMcpServers : null;
    this.getScheduledTasks = typeof getScheduledTasks === 'function' ? getScheduledTasks : null;
    this.readSessionHistory = typeof readSessionHistory === 'function' ? readSessionHistory : null; this.getSessionJournalBytes = typeof getSessionJournalBytes === 'function' ? getSessionJournalBytes : null;
    this.onSessionBound = typeof onSessionBound === 'function' ? onSessionBound : null;
    this.getUpdateStatus = typeof getUpdateStatus === 'function' ? getUpdateStatus : null;
    this.getControlPlaneInfo = typeof getControlPlaneInfo === 'function' ? getControlPlaneInfo : null;
    this.getToolchains = getToolchains;
    this.onUpdateRequested = typeof onUpdateRequested === 'function' ? onUpdateRequested : null;
    this.onActiveSessions = typeof onActiveSessions === 'function' ? onActiveSessions : null;
    this.runner = runner;
    this.fetchImpl = fetchImpl;
    this.WebSocketImpl = WebSocketImpl;
    this.logger = logger;
    this.hostTelemetry = createHostTelemetry({
      hubUrl: this.hubUrl, logger,
      workspaceBase: this.workspaceMode === 'local' ? this.workspacesBaseRoot : '',
      workspaces: this.workspaceMode === 'local' ? Object.values(this.workspacesMap) : [],
      managedRoot: this.workspaceMode === 'local' ? this.managedReposRoot : '',
    });
    this.runtimeMetrics = createHostRuntimeMetrics();
    this.rearview = rearview || createRearviewLedger({ ...rearviewOptions, logger: this.logger });
    this.deltaIntervalMs = deltaIntervalMs;
    this.heartbeatIntervalMs = heartbeatIntervalMs;
    this.heartbeatCollectTimeoutMs = Math.max(100, Number(heartbeatCollectTimeoutMs) || 8000);
    this.heartbeatTimeoutMs = Math.max(50, Number(heartbeatTimeoutMs) || 10000);
    this.httpTimeoutMs = Math.max(50, Number(httpTimeoutMs) || 15000);
    this.maxConcurrentTurns = maxConcurrentTurns === undefined
      ? Infinity
      : turnLimit(maxConcurrentTurns, 'WEB_AGENT_HUB_MAX_CONCURRENT_TURNS', 1, 64);
    this.maxInteractiveOverflowSlots = this.maxConcurrentTurns === Infinity
      ? 0
      : turnLimit(maxInteractiveOverflowSlots, 'WEB_AGENT_HUB_INTERACTIVE_OVERFLOW_SLOTS', 0, 4);
    this.maxQueuedTurns = turnLimit(maxQueuedTurns, 'WEB_AGENT_HUB_MAX_QUEUED_TURNS', 1, 128);
    this._occupiedTurnSlots = 0;
    this.interactiveQueueGraceMs = interactiveQueueGraceMs === undefined ? undefined : Number(interactiveQueueGraceMs);
    if (this.interactiveQueueGraceMs !== undefined && (!Number.isSafeInteger(this.interactiveQueueGraceMs)
      || this.interactiveQueueGraceMs < 1 || this.interactiveQueueGraceMs >= 150_000)) {
      throw new RangeError('WEB_AGENT_HUB_INTERACTIVE_QUEUE_GRACE_MS must be an integer from 1 to 149999.');
    }
    this.ackTimeoutMs = Math.max(50, Number(ackTimeoutMs) || 8000);
    this.staleTurnIdleMs = staleTurnIdleMs === 0 ? 0 : Math.max(100, Number(staleTurnIdleMs) || 45 * 60 * 1000);
    this.staleToolIdleMs = staleToolIdleMs;
    this.staleTurnCheckIntervalMs = Math.max(100, Number(staleTurnCheckIntervalMs) || 60 * 1000);
    const defaultCancelGraceMs = this.staleTurnIdleMs > 0
      ? Math.min(5000, Math.floor(this.staleTurnIdleMs / 6))
      : 5000;
    this.staleTurnCancelGraceMs = staleTurnCancelGraceMs === 0
      ? 0
      : (staleTurnCancelGraceMs === undefined
        ? defaultCancelGraceMs
        : Math.max(10, Number(staleTurnCancelGraceMs) || defaultCancelGraceMs));
    this.fallbackPollIntervalMs = Math.max(200, Number(fallbackPollIntervalMs) || 5000);
    this.wsLivenessCheckIntervalMs = wsLivenessCheckIntervalMs === 0 ? 0 : Math.max(50, Number(wsLivenessCheckIntervalMs) || 60000);
    this.wsSilentTimeoutMs = Math.max(50, Number(wsSilentTimeoutMs) || 300000);
    this.wsPingTimeoutMs = Math.max(50, Number(wsPingTimeoutMs) || 10000);
    this.quotaReconnectDelaysMs = Array.isArray(quotaReconnectDelaysMs) && quotaReconnectDelaysMs.length > 0
      ? quotaReconnectDelaysMs.map((n) => Math.max(50, Number(n) || 60000))
      : [60000, 120000, 300000];
    this.fastCloseReconnectDelaysMs = Array.isArray(fastCloseReconnectDelaysMs) && fastCloseReconnectDelaysMs.length > 0
      ? fastCloseReconnectDelaysMs.map((n) => Math.max(50, Number(n) || 10000))
      : [10000, 30000, 60000];
    this.fastCloseThresholdMs = Math.max(100, Number(fastCloseThresholdMs) || 10000);

    this.ws = null;
    this.wsConnected = false;
    this.wsQuotaDegraded = false;
    this._wsFastCloseCount = 0;
    this._wsBackoffStep = 0;
    this.fallbackPollTimer = null;
    this._wsStableTimer = null;
    this._wsLivenessTimer = null;
    this._wsLiveness = null;
    this._wsLastMessageAt = 0;
    this._reapingSessionLocks = new Map(); // queueKey -> sessionId
    this._reapGraceTimers = new Set();
    this.stopped = false;
    this.draining = false;
    this._onDrained = null;
    this._drainingResolved = false;
    this.externalDrainingSessions = externalDrainingSessions instanceof Set
      ? externalDrainingSessions
      : new Set(Array.isArray(externalDrainingSessions) ? externalDrainingSessions.map(String) : []);
    this.ackSeq = 1;
    this.heartbeatTimer = null;
    this.staleTurnTimer = null;
    this.reconnectTimer = null;
    this._heartbeatInFlight = false;
    this._pullPendingInFlight = false;
    this._pullPendingAgain = false;
    this._seenTurnIds = new Map(); // turnId -> seenAtMs (idempotent deduplication across WS + Outbox pull)
    this._prestartQueuePressure = new Map();
    this._lastWorkspaceTree = null; this._lastHeartbeatModels = []; this._syncHistoryInFlight = new Map();
    this._mcpServerCache = new Map(); // serverId -> { serverId, displayName, status, authenticated, checkedAt, error }
    this._lastHeartbeatOkAt = 0;
    this._lastHeartbeatError = '';
    this.negotiatedProtocol = 1;
    this.activeTurns = new Map(); // turnId -> { cancel, member, sessionId, startedAt, lastActivityAt, reaped }
    this._preparingTurns = new Map();
    this.activeSessionTurns = new Map(); // queueKey -> { sessionId, participantId, turnId, cancel, ... }
    this.sessionQueues = new Map(); // queueKey -> env[] (retains original sessionId + payload.participantId)
    this.pendingApprovals = new Map(); // approvalId -> { resolve, timer }
    this.pendingQuestions = new Map(); // questionId -> { sessionId, turnId, resolve, reject, timer }
    this._bridgeInstanceId = crypto.randomUUID();
    this._releasedExternalDrainingSessions = new Set();
    this._drainingOwnedSessions = new Set();
    this._drainingReleasedSessions = new Set();
    this._deferredDrainingSteers = new Map(); // turnId -> { env, fromHub, deferredAt }
    this._declinedDrainingSteerIds = new Set();
    this._recentlyCompletedSessions = new Map(); // sessionId -> completedAt ms
    this._lastDrainProbeAt = 0;
    this.sessionLockDir = sessionLockDir ? path.resolve(String(sessionLockDir)) : '';
    this.sessionLockStaleMs = Math.max(500, Number(sessionLockStaleMs) || 5 * 60 * 1000);
    this.sessionLockPollIntervalMs = Math.max(50, Number(sessionLockPollIntervalMs) || 1500);
    this._ownedSessionLocks = new Map(); // sessionId -> { turnId, startedAt }
    this._lockWaitingSessions = new Set(); // sessionId waiting on external lock release
    this._sessionLockRefreshTimer = null;
    this._externalLockPollTimer = null;
    this._authorizedAzureEnvelopes = new WeakSet();
    this.azureAuth = azureAuthController || createAzureAuthController({
      ...azureAuthOptions,
      emit: async (status) => {
        const res = await this.fetchImpl(`${this.hubUrl}/api/hosts/azure/auth-status`, {
          method: 'POST', headers: this._authHeaders(),
          body: JSON.stringify({ ...status, hostId: this.hostId }), signal: AbortSignal.timeout(8000),
        });
        if (!res?.ok) throw new Error('Azure status delivery failed.');
        if (status.status === 'succeeded') {
          setImmediate(() => {
            if (!this.stopped) this.sendHeartbeat().catch(() => this.logger.warn('[web-agent-hub] Azure heartbeat refresh failed.'));
          }).unref?.();
        }
      },
    });
    this.azurePromptOptions = {
      ...(azureAuthOptions.homeDir ? { homeDir: azureAuthOptions.homeDir } : {}),
      ...(azureAuthOptions.fsImpl ? { fsImpl: azureAuthOptions.fsImpl } : {}),
    };
    this.copilotAuth = copilotAuthController || null;
    this.githubPromptOptions = githubAuthOptions;
    this.githubBindings = githubBindings;
    this.inspectGitWorkspace = inspectGitWorkspaceImpl;
    this.runTurnPreflight = runTurnPreflightImpl;
    this._githubStatusNotifications = new Map();
    this.githubAuth = githubAuthController || createGitHubAuthController({
      logger: this.logger,
      ...githubAuthOptions,
      hostId: this.hostId,
      getMachineGroupId: () => this.hostTelemetry.snapshot().machineGroupId,
      onProfileChanged: () => {
        if (this.stopped) return;
        this._readToolchainReadiness(this.githubAuth.getCached(), true);
        this._queueGitHubHeartbeat();
      },
      emit: async ({ operationId, ...status }) => {
        const url = `${this.hubUrl}/api/github-auth/hosts/${encodeURIComponent(this.hostId)}/operations/${encodeURIComponent(operationId)}/update`;
        let httpStatus;
        for (let attempt = 0; attempt < 3; attempt++) {
          const res = await Promise.resolve().then(() => this.fetchImpl(url, {
            method: 'POST', headers: this._authHeaders(), body: JSON.stringify(status), signal: AbortSignal.timeout(8000),
          })).catch(() => null);
          if (res?.ok) {
            if (status.status === 'succeeded' && status.profile?.profileId) {
              const suffix = `\0${status.profile.profileId}`;
              for (const key of this._githubStatusNotifications.keys()) {
                if (key.endsWith(suffix)) this._githubStatusNotifications.delete(key);
              }
            }
            return;
          }
          httpStatus = res?.status;
          if (res && res.status !== 408 && res.status !== 429 && !(res.status >= 500 && res.status <= 599)) {
            break;
          }
          if (attempt < 2) await sleep(250 * 2 ** attempt);
        }
        throw Object.assign(new Error('GitHub status delivery failed.'), { httpStatus });
      },
    });
  }

  async _emitCopilotAuthStatus({ operationId, ...status }) {
    const url = `${this.hubUrl}/api/copilot-auth/hosts/${encodeURIComponent(this.hostId)}/operations/${encodeURIComponent(operationId)}/update`;
    let httpStatus;
    for (let attempt = 0; attempt < 3; attempt++) {
      const res = await Promise.resolve().then(() => this.fetchImpl(url, {
        method: 'POST', headers: this._authHeaders(), body: JSON.stringify(status), signal: AbortSignal.timeout(8000),
      })).catch(() => null);
      if (res?.ok) return;
      httpStatus = res?.status;
      if (res && res.status !== 408 && res.status !== 429 && !(res.status >= 500 && res.status <= 599)) {
        break;
      }
      if (attempt < 2) await sleep(250 * 2 ** attempt);
    }
    throw Object.assign(new Error('Copilot auth status delivery failed.'), { httpStatus });
  }

  async start() {
    this.stopped = false;
    this.hostTelemetry.start();
    this._startWorkspaceTreeRefreshTimer();
    this.heartbeatTimer = setInterval(() => {
      this.sendHeartbeat().catch(() => {});
    }, this.heartbeatIntervalMs);
    if (this.staleTurnIdleMs > 0 || this.staleToolIdleMs > 0) {
      this.staleTurnTimer = setInterval(() => {
        this.reapStaleTurns();
      }, this.staleTurnCheckIntervalMs);
      if (typeof this.staleTurnTimer.unref === 'function') this.staleTurnTimer.unref();
    }
    await Promise.allSettled([
      this.sendHeartbeat(),
      this._connect(),
    ]);
  }

  _queuedTurnCount() {
    let queuedTurns = 0;
    for (const q of this.sessionQueues.values()) {
      queuedTurns += Array.isArray(q) ? q.length : 0;
    }
    return queuedTurns + (typeof this._relayQueuedTurnCount === 'function' ? this._relayQueuedTurnCount() : 0);
  }

  getActiveTurnDiagnostics(now = Date.now()) {
    const turns = [];
    let maxActiveMs = 0;
    let maxIdleMs = 0;
    let inFlightToolCount = 0;
    let awaitingApprovalCount = 0;
    const approvals = this._pendingHumanWaitsByTurn();
    for (const [turnId, entry] of new Map([...this._preparingTurns, ...this.activeTurns])) {
      const state = entry.activityState || entry;
      const startedAt = entry.startedAt ?? now;
      const lastActivityAt = entry.lastActivityAt ?? startedAt;
      const elapsedMs = Math.max(0, now - startedAt);
      const idleMs = Math.max(0, now - lastActivityAt);
      const tools = Math.max(state.toolCalls?.size || 0, state.runnerToolCount || 0);
      const waiting = approvals.get(turnId) || 0;
      inFlightToolCount += tools;
      awaitingApprovalCount += waiting;
      if (elapsedMs > maxActiveMs) maxActiveMs = elapsedMs;
      if (idleMs > maxIdleMs) maxIdleMs = idleMs;
      turns.push({
        turnId,
        sessionId: entry && entry.sessionId ? entry.sessionId : '',
        participantId: entry?.participantId || '',
        queueKey: resolveTurnQueueKey(entry?.sessionId || '', entry?.participantId),
        startedAt,
        lastActivityAt,
        elapsedMs,
        idleMs,
        inFlightToolCount: tools,
        awaitingApprovalCount: waiting,
        hasLiveProgress: idleMs < LIVE_PROGRESS_GRACE_MS || waiting > 0,
        hadToolExecution: state.hadToolExecution === true ? true
          : (!state.runnerEntered || state.hasToolAdmissionGate ? false : null),
      });
    }
    return {
      activeTurns: turns.length,
      queuedTurns: this._queuedTurnCount(),
      sessionIds: [...new Set([
        ...turns.map((turn) => turn.sessionId),
        ...Array.from(this.sessionQueues.values()).flatMap((queue) => queue.map((env) => env.sessionId)),
      ].filter(Boolean))],
      maxActiveMs,
      maxIdleMs,
      inFlightToolCount,
      awaitingApprovalCount,
      hasLiveProgress: turns.some((turn) => turn.hasLiveProgress),
      turns,
    };
  }

  _pendingHumanWaitsByTurn() {
    const waits = new Map();
    for (const pending of [...this.pendingApprovals.values(), ...this.pendingQuestions.values()]) {
      if (pending.turnId) waits.set(pending.turnId, (waits.get(pending.turnId) || 0) + 1);
    }
    return waits;
  }

  _touchTurnActivity(turnId) {
    const entry = this.activeTurns.get(turnId);
    if (!entry) return;
    entry.lastActivityAt = Date.now();
    if (entry.activityState) entry.activityState.lastActivityAt = entry.lastActivityAt;
  }

  _notifyActiveSessions() {
    if (!this.onActiveSessions) return;
    try {
      this.onActiveSessions({ type: 'active-sessions', ...this.getActiveTurnDiagnostics(), at: Date.now() });
    } catch (err) {
      this.logger.warn('[web-agent-hub] active-session notification failed:', err?.message || err);
    }
  }

  _flushClearedActiveSessionHeartbeat(sessionId) {
    if (!sessionId || this.stopped || this.draining) return;
    const wasReported = this._lastReportedActiveSessionIds?.has(sessionId)
      || this._pendingReportedActiveSessionIds?.has(sessionId);
    if (!wasReported || this.isSessionBusy(sessionId)) return;
    this._lastReportedActiveSessionIds?.delete(sessionId);
    if (this._heartbeatInFlight) {
      this._idleClearHeartbeatPending = true;
      return;
    }
    this.sendHeartbeat({ keepalive: true }).catch(() => {});
  }

  hasActiveWork() {
    return (
      this._occupiedTurnSlots > 0
      || this.activeTurns.size > 0
      || this._preparingTurns.size > 0
      || this.activeSessionTurns.size > 0
      || this.pendingApprovals.size > 0
      || this.pendingQuestions.size > 0
      || this._queuedTurnCount() > 0
    );
  }

  _checkDrainComplete() {
    if (!this.draining || this._drainingResolved) return;
    if (this.hasActiveWork()) return;
    this._drainingResolved = true;
    const cb = this._onDrained;
    this._onDrained = null;
    if (typeof cb === 'function') {
      queueMicrotask(() => {
        try { cb(); } catch {}
      });
    }
  }

  _hasPreparingSessionTurn(sessionId) {
    const sid = String(sessionId || '');
    if (!sid) return false;
    for (const entry of this._preparingTurns.values()) {
      if (entry && entry.sessionId === sid) return true;
    }
    return false;
  }

  _hasSessionWork(sessionId) {
    const sid = String(sessionId || '');
    if (!sid) return false;
    for (const entry of this.activeSessionTurns.values()) {
      if (entry && entry.sessionId === sid) return true;
    }
    for (const reapingSid of this._reapingSessionLocks.values()) {
      if (reapingSid === sid) return true;
    }
    for (const q of this.sessionQueues.values()) {
      if (Array.isArray(q) && q.some((env) => env && env.sessionId === sid)) return true;
    }
    if (this._hasPreparingSessionTurn(sid)) return true;
    for (const entry of this.activeTurns.values()) {
      if (entry && entry.sessionId === sid) return true;
    }
    return false;
  }

  _maybeReleaseDrainingSession(sessionId) {
    const sid = String(sessionId || '');
    if (!sid) return;
    if (this._hasSessionWork(sid)) return;
    if (!this.draining) {
      const now = Date.now();
      for (const [k, ts] of this._recentlyCompletedSessions.entries()) {
        if (now - ts > 15000) this._recentlyCompletedSessions.delete(k);
      }
      this._recentlyCompletedSessions.set(sid, now);
      if (this._recentlyCompletedSessions.size > 256) {
        const oldestKey = this._recentlyCompletedSessions.keys().next().value;
        if (oldestKey !== undefined) this._recentlyCompletedSessions.delete(oldestKey);
      }
      return;
    }
    this._drainingOwnedSessions.delete(sid);
    this._drainingReleasedSessions.add(sid);
    if (!this._isExternallyLocked(sid)) this._publishHostGroup('host.drain.released', sid, {});
  }

  _probeExternalDrainingSessions({ force = false } = {}) {
    if (this.draining || this.stopped || this.externalDrainingSessions.size === 0) return;
    const now = Date.now();
    if (!force && now - this._lastDrainProbeAt < 3000) return;
    this._lastDrainProbeAt = now;
    this._publishHostGroup('host.drain.probe', '', {
      sessionIds: Array.from(this.externalDrainingSessions),
    });
  }

  startDraining(onDrained = null) {
    this.draining = true;
    if (typeof onDrained === 'function') {
      this._onDrained = onDrained;
    }
    const now = Date.now();
    for (const sid of this.getActiveTurnDiagnostics().sessionIds) {
      if (sid) this._drainingOwnedSessions.add(String(sid));
    }
    for (const [sid, completedAt] of this._recentlyCompletedSessions.entries()) {
      if (now - completedAt <= 15000 && !this._hasSessionWork(sid)) {
        this._drainingReleasedSessions.add(sid);
      }
    }
    this._recentlyCompletedSessions.clear();
    // Stop heartbeats immediately so only the newly started runtime/worker reports version & status.
    this._stopHeartbeatTimers();
    this._stopFallbackPoll();
    if (this.runner && typeof this.runner.drainIdle === 'function') {
      Promise.resolve(this.runner.drainIdle()).catch(() => {});
    }
    this._checkDrainComplete();
  }

  setExternalDrainingSessions(sessionIds = []) {
    const rawIds = Array.isArray(sessionIds) ? sessionIds.filter(Boolean).map(String) : [];
    const next = new Set();
    for (const sid of rawIds) {
      if (this._isExternallyLocked(sid)) {
        this._releasedExternalDrainingSessions.delete(sid);
        next.add(sid);
      } else if (!this._releasedExternalDrainingSessions.has(sid)) {
        next.add(sid);
      }
    }
    const cleared = [];
    for (const sid of this.externalDrainingSessions) {
      if (!next.has(sid)) cleared.push(sid);
    }
    this.externalDrainingSessions.clear();
    for (const sid of next) this.externalDrainingSessions.add(sid);
    for (const sid of cleared) {
      if (this._isExternallyLocked(sid)) {
        this.externalDrainingSessions.add(sid);
        this._lockWaitingSessions.add(sid);
        this._ensureExternalLockPoll();
      } else {
        this._drainQueuesForSession(sid);
        this._maybeRecoverDeferredSteersForSession(sid);
      }
    }
  }

  clearExternalDrainingSession(sessionId) {
    const sid = String(sessionId || '');
    if (!sid) return;
    if (this._isExternallyLocked(sid)) {
      this._lockWaitingSessions.add(sid);
      this._ensureExternalLockPoll();
      return;
    }
    this._lockWaitingSessions.delete(sid);
    if (!this.externalDrainingSessions.delete(sid)) return;
    this._drainQueuesForSession(sid);
    this._maybeRecoverDeferredSteersForSession(sid);
  }

  _maybeRecoverDeferredSteersForSession(sessionId) {
    const sid = String(sessionId || '');
    if (!sid || this.stopped || this.draining) return;
    for (const entry of this._deferredDrainingSteers.values()) {
      if (entry?.env?.sessionId === sid) {
        if (this._pullPendingInFlight) {
          this._pullPendingAgain = true;
        } else {
          this.pullPendingTurns().catch(() => {});
        }
        break;
      }
    }
  }

  _removeQueuedTurnById(turnId, sessionId = '') {
    const tid = String(turnId || '');
    const sid = String(sessionId || '');
    if (!tid) return false;
    let removedAny = false;
    for (const [queueKey, q] of this.sessionQueues) {
      if (!Array.isArray(q) || q.length === 0) continue;
      const idx = q.findIndex((item) => item && item.turnId === tid && (!sid || item.sessionId === sid));
      if (idx >= 0) {
        q.splice(idx, 1);
        if (q.length === 0) this.sessionQueues.delete(queueKey);
        removedAny = true;
      }
    }
    if (removedAny) this._notifyActiveSessions();
    return removedAny;
  }

  _drainQueuesForSession(sessionId) {
    for (const [queueKey, queue] of this.sessionQueues) {
      if (queue.some((env) => env.sessionId === sessionId)) this._drainSessionQueue(queueKey);
    }
  }

  _sessionOwnerKey(sessionId) {
    return `${this.hostId}:${String(sessionId || '')}`;
  }

  _sessionLockPath(sessionId) {
    return sessionLockPath(this.sessionLockDir, this.hostId, sessionId);
  }

  _isPidAlive(pid) {
    return isPidAlive(pid);
  }

  _listExternallyLockedSessions() {
    return listExternallyLockedSessions({
      sessionLockDir: this.sessionLockDir,
      hostId: this.hostId,
      bridgeInstanceId: this._bridgeInstanceId,
      localSessionOwners: WebAgentHubBridge._localSessionOwners,
      ownedSessionLocks: this._ownedSessionLocks,
      sessionLockStaleMs: this.sessionLockStaleMs,
      isPidAliveFn: (pid) => this._isPidAlive(pid),
    });
  }

  _isExternallyLocked(sessionId) {
    const sid = String(sessionId || '');
    if (!sid) return false;
    const localOwner = WebAgentHubBridge._localSessionOwners.get(this._sessionOwnerKey(sid));
    if (localOwner && localOwner !== this._bridgeInstanceId) return true;
    if (this._ownedSessionLocks.has(sid) || !this.sessionLockDir) return false;
    return inspectSessionLockFile(this._sessionLockPath(sid), {
      hostId: this.hostId,
      bridgeInstanceId: this._bridgeInstanceId,
      localSessionOwners: WebAgentHubBridge._localSessionOwners,
      sessionLockStaleMs: this.sessionLockStaleMs,
      isPidAliveFn: (pid) => this._isPidAlive(pid),
      expectedSessionId: sid,
    }).locked;
  }

  _writeSessionLockFile(sessionId, entry) {
    if (!this.sessionLockDir || !sessionId) return;
    writeSessionLockFile(this._sessionLockPath(sessionId), {
      bridgeId: this._bridgeInstanceId, hostId: this.hostId, sessionId, entry,
    });
  }

  _acquireSessionLock(sessionId, turnId = '') {
    const sid = String(sessionId || '');
    if (!sid) return;
    const existing = this._ownedSessionLocks.get(sid);
    const turnIds = existing && existing.turnIds instanceof Set ? existing.turnIds : new Set();
    if (turnId) turnIds.add(String(turnId));
    const entry = {
      turnId: String(turnId || (existing && existing.turnId) || ''),
      turnIds,
      startedAt: (existing && existing.startedAt) || Date.now(),
    };
    this._ownedSessionLocks.set(sid, entry);
    WebAgentHubBridge._localSessionOwners.set(this._sessionOwnerKey(sid), this._bridgeInstanceId);
    this._writeSessionLockFile(sid, entry);
    if (this.sessionLockDir && !this._sessionLockRefreshTimer) {
      const intervalMs = Math.max(1000, Math.min(30000, Math.floor(this.sessionLockStaleMs / 4)));
      this._sessionLockRefreshTimer = setInterval(() => {
        for (const [ownedSid, ownedEntry] of this._ownedSessionLocks.entries()) {
          this._writeSessionLockFile(ownedSid, ownedEntry);
        }
      }, intervalMs);
      if (typeof this._sessionLockRefreshTimer.unref === 'function') {
        this._sessionLockRefreshTimer.unref();
      }
    }
  }

  _releaseSessionLock(sessionId, expectedTurnId = '') {
    const sid = String(sessionId || '');
    if (!sid) return;
    const currentLock = this._ownedSessionLocks.get(sid);
    if (expectedTurnId && currentLock && currentLock.turnIds instanceof Set) {
      currentLock.turnIds.delete(String(expectedTurnId));
    }
    if (this._hasSessionWork(sid)) return;
    if (expectedTurnId && currentLock && currentLock.turnIds instanceof Set && currentLock.turnIds.size > 0) {
      return;
    }
    this._ownedSessionLocks.delete(sid);
    const ownerKey = this._sessionOwnerKey(sid);
    if (WebAgentHubBridge._localSessionOwners.get(ownerKey) === this._bridgeInstanceId) {
      WebAgentHubBridge._localSessionOwners.delete(ownerKey);
    }
    if (this.sessionLockDir) {
      const lockPath = this._sessionLockPath(sid);
      try {
        if (lockPath && fs.existsSync(lockPath)) {
          const raw = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
          if (!raw || String(raw.bridgeId || '') === this._bridgeInstanceId) {
            fs.unlinkSync(lockPath);
          }
        }
      } catch {}
    }
    if (this._ownedSessionLocks.size === 0 && this._sessionLockRefreshTimer) {
      clearInterval(this._sessionLockRefreshTimer);
      this._sessionLockRefreshTimer = null;
    }
  }

  _ensureExternalLockPoll() {
    if (this.stopped || this._externalLockPollTimer || this._lockWaitingSessions.size === 0) return;
    this._externalLockPollTimer = setInterval(() => {
      if (this.stopped || this._lockWaitingSessions.size === 0) {
        if (this._externalLockPollTimer) {
          clearInterval(this._externalLockPollTimer);
          this._externalLockPollTimer = null;
        }
        return;
      }
      for (const sid of Array.from(this._lockWaitingSessions)) {
        if (!this._isExternallyLocked(sid)) {
          this._lockWaitingSessions.delete(sid);
          this.clearExternalDrainingSession(sid);
        }
      }
      if (this._lockWaitingSessions.size === 0 && this._externalLockPollTimer) {
        clearInterval(this._externalLockPollTimer);
        this._externalLockPollTimer = null;
      }
    }, this.sessionLockPollIntervalMs);
    if (typeof this._externalLockPollTimer.unref === 'function') {
      this._externalLockPollTimer.unref();
    }
  }

  isSessionBusy(sessionId) {
    const sid = String(sessionId || '');
    if (this.draining) return true;
    if (!sid) return false;
    return Boolean(
      this._hasSessionWork(sid)
      || this.externalDrainingSessions.has(sid)
      || this._isExternallyLocked(sid),
    );
  }

  _canAdmitTurn(env) {
    if (this.maxConcurrentTurns === Infinity) return true;
    const limit = env?.[TRUSTED_INTERACTIVE_START]
      ? (this.maxConcurrentTurns + this.maxInteractiveOverflowSlots)
      : this.maxConcurrentTurns;
    return this._occupiedTurnSlots < limit;
  }

  _canDrainingBridgeHandleSteer(env) {
    const payload = env?.payload || {};
    if (isInteractiveSuperMaster(payload)) {
      return Boolean(
        this.adapterType === 'copilot-cli'
        && env?.[TRUSTED_SUPER_MASTER_START]
        && payload.superMasterSteerParentTurnId,
      );
    }
    return true;
  }

  _pruneDeferredDrainingSteers(now = Date.now()) {
    for (const [turnId, entry] of this._deferredDrainingSteers) {
      if (!entry || (now - entry.deferredAt) >= DEFERRED_DRAINING_STEER_TTL_MS) {
        this._deferredDrainingSteers.delete(turnId);
      }
    }
  }

  async _handleDrainingSteerDeclined(turnId) {
    const deferred = this._deferredDrainingSteers.get(turnId);
    if (deferred) {
      this._deferredDrainingSteers.delete(turnId);
      this._declinedDrainingSteerIds.delete(turnId);
      await this.handleEnvelope(deferred.env, { fromHub: deferred.originTrusted, steerFallback: true });
      return;
    }
    if (!this._hasSeenTurn(turnId)) {
      if (this._declinedDrainingSteerIds.size >= MAX_DEFERRED_DRAINING_STEERS) {
        this._declinedDrainingSteerIds.delete(this._declinedDrainingSteerIds.values().next().value);
      }
      this._declinedDrainingSteerIds.add(turnId);
    }
  }

  _drainSessionQueue(queueKey) {
    const q = this.sessionQueues.get(queueKey);
    const head = q?.[0];
    const sid = head?.sessionId ? String(head.sessionId) : '';
    if (
      !head
      || !this._canAdmitTurn(head)
      || this.activeSessionTurns.has(queueKey)
      || this._reapingSessionLocks.has(queueKey)
      || (sid && (this.externalDrainingSessions.has(sid) || this._isExternallyLocked(sid)))
    ) return;
    if (q && q.length > 0 && !this.stopped && !this.shuttingDown) {
      const nextEnv = q.shift();
      // Rotate runnable keys so a busy session cannot continually refill the same slot.
      this.sessionQueues.delete(queueKey);
      if (q.length > 0) this.sessionQueues.set(queueKey, q);
      this._runTurn(nextEnv).catch((err) => {
        this.logger.error('[web-agent-hub] queued turn error:', err);
      });
    }
  }

  _fillTurnSlots() {
    if (this.maxConcurrentTurns === Infinity) {
      for (const queueKey of [...this.sessionQueues.keys()]) this._drainSessionQueue(queueKey);
      this._drainAllRelayQueues?.();
      return;
    }
    const interactiveKeys = [];
    const backgroundKeys = [];
    for (const [queueKey, q] of this.sessionQueues.entries()) {
      (q?.[0]?.[TRUSTED_INTERACTIVE_START] ? interactiveKeys : backgroundKeys).push(queueKey);
    }
    const drain = (keys, limit) => { for (const k of keys) { if (this._occupiedTurnSlots >= limit) break; this._drainSessionQueue(k); } };
    drain(interactiveKeys, this.maxConcurrentTurns + this.maxInteractiveOverflowSlots);
    drain(backgroundKeys, this.maxConcurrentTurns);
    this._drainAllRelayQueues?.();
  }

  _enqueueTurn(env, { interrupt = false } = {}) {
    if (this._queuedTurnCount() >= this.maxQueuedTurns) return 0;
    const queueKey = resolveTurnQueueKey(env.sessionId, env.payload?.participantId);
    const q = this.sessionQueues.get(queueKey) || [];
    if (interrupt) {
      let insertIdx = 0;
      while (insertIdx < q.length && String(q[insertIdx]?.payload?.deliveryMode || '').toLowerCase() === 'steer') insertIdx++;
      q.splice(insertIdx, 0, env);
    } else {
      q.push(env);
    }
    this.sessionQueues.set(queueKey, q);
    this._notifyActiveSessions();
    return q.length;
  }

  async _reportUnstartedTurn(env, message, metadata = {}) {
    const { sessionId, turnId, payload = {} } = env;
    const { participantId } = payload;
    const isRelay = this._isRelayOnlyTurn(payload, sessionId);
    const failure = { failurePhase: 'pre_start', zeroSideEffect: true };
    if (!mutesFollowupEvents(payload)) this.publishToSession(sessionId, 'turn.error', turnId, {
      message, ...failure, ...metadata, ...(isRelay ? { relayOnly: true } : {}), ...(participantId ? { participantId } : {}),
    });
    if (isRelay) {
      this._recordRelayMessage(sessionId, {
        messageId: `relay_err_${turnId}`, turnId, role: 'system', status: 'failed',
        content: `⚠️ ${String(message || '执行失败').slice(0, 400)}`, createdAt: new Date().toISOString(),
      });
    } else if (payload.reportFailureToHub) {
      await this._reportTurnFailure(sessionId, turnId, message, payload.model || '', participantId, {
        ...failure, deliveryBinding: turnDeliveryBinding(env),
      });
    }
  }

  _rejectTurnAtCapacity(env) {
    return this._reportUnstartedTurn(env, '宿主机任务队列已满，请稍后重试。 [HOST_CAPACITY_EXCEEDED]', {
      code: 'HOST_CAPACITY_EXCEEDED', retryable: true,
    });
  }

  _startOrQueueTurn(env) {
    const queueKey = resolveTurnQueueKey(env.sessionId, env.payload?.participantId);
    if (this._canAdmitTurn(env) && !this.sessionQueues.has(queueKey)) {
      return this._runTurn(env);
    }
    const queuePosition = this._enqueueTurn(env);
    if (!queuePosition) return this._rejectTurnAtCapacity(env);
    if (!suppressesTurnStream(env)) {
      const label = this.maxConcurrentTurns === Infinity
        ? '排队中（等待同会话前序任务完成）…'
        : '排队中（等待宿主机空余执行名额）…';
      this._publishToolProgress(env.sessionId, env.turnId, label, {
        queued: true, queuePosition,
        ...(env.payload?.participantId ? { participantId: env.payload.participantId } : {}),
      });
    }
    this._fillTurnSlots();
  }

  _queueSteeredTurn(env, { interrupt = true } = {}) {
    const queueKey = resolveTurnQueueKey(env.sessionId, env.payload?.participantId);
    const queuePosition = this._enqueueTurn(env, { interrupt });
    if (!queuePosition) return this._rejectTurnAtCapacity(env);
    if (!interrupt && env.turnId && !suppressesTurnStream(env)) this._publishToolProgress(env.sessionId, env.turnId, '即时插话未送达，将按顺序执行…', {
      queued: true,
      queuePosition,
      ...(env.payload?.participantId ? { participantId: env.payload.participantId } : {}),
    });
    const running = this.activeSessionTurns.get(queueKey);
    if (running) {
      if (interrupt) { running.steeredOut = true; running.cancel?.(); }
    } else if (!this._reapingSessionLocks.has(queueKey)) {
      this._drainSessionQueue(queueKey);
    }
  }

  async _trySteerRunningTurn(env, queueKey, running, nativeSteer) {
    const { sessionId, turnId, payload = {} } = env;
    if (needsSeparateProjectLeadTurn(payload, running, env[TRUSTED_INTERACTIVE_START])) return false;
    const controller = nativeSteer ? new AbortController() : null;
    if (controller) {
      // Keep ambiguous SDK delivery visible to heartbeat recovery until it resolves.
      this._preparingTurns.set(turnId, { sessionId, participantId: running.participantId, startedAt: Date.now(),
        cancel: () => controller.abort() });
      this._notifyActiveSessions();
    }
    let accepted;
    try {
      const githubContext = await this._githubContextForTurn(payload, running.workspaceDir, sessionId, turnId);
      if (controller?.signal.aborted) return true;
      if (this.activeSessionTurns.get(queueKey) !== running || (nativeSteer && running.closing) || this.stopped) return false;
      const steerDirect = !payload.isSuperMaster && payload.sessionRole !== 'project_coordinator'
        && !payload.isRoom && !payload.isPeerMessage && !turnDeliveryBinding(env).workOrderId;
      const steerCopilot = steerDirect && this.adapterType === 'copilot-cli';
      if (typeof this.runner?.steer !== 'function'
        || (running.azureProfileId || '') !== (payload.azureContext?.profileId || '')
        || (running.githubProfileId || '') !== (githubContext?.profileId || '')) return false;
      const prepared = await this._prepareSteerInput(payload, running, turnId, { steerDirect, steerCopilot, githubContext });
      if (controller?.signal.aborted) return true;
      if (!prepared || this.activeSessionTurns.get(queueKey) !== running || (nativeSteer && running.closing) || this.stopped) return false;
      accepted = await this.runner.steer(queueKey, {
        prompt: prepared.prompt, turnId,
        ...(prepared.attachments.length > 0 ? { attachments: prepared.attachments } : {}),
        ...(nativeSteer ? { requireSuperMasterAutopilot: true } : {}),
      });
      if (accepted) this._publishSteeredTurn(running, turnId);
      return Boolean(accepted || controller?.signal.aborted);
    } catch (error) {
      this.logger.warn('[web-agent-hub] runner did not confirm Steer delivery:', error.message);
      return Boolean(accepted || controller?.signal.aborted);
    } finally {
      if (controller) this._preparingTurns.delete(turnId);
    }
  }

  reapStaleTurns(now = Date.now()) {
    if (this.shuttingDown || this.activeTurns.size === 0) {
      return [];
    }
    const reaped = [];
    const approvals = this._pendingHumanWaitsByTurn();
    for (const [turnId, entry] of Array.from(this.activeTurns.entries())) {
      const lastActivityAt = entry.lastActivityAt ?? entry.startedAt ?? now;
      const idleMs = Math.max(0, now - lastActivityAt);
      const tooling = Boolean(entry.activityState?.toolCalls?.size || entry.activityState?.runnerToolCount);
      const limit = tooling ? this.staleToolIdleMs : this.staleTurnIdleMs;
      if (!(limit > 0) || idleMs < limit || approvals.has(turnId)) continue;
      entry.reaped = true;
      reaped.push(turnId);
      entry.activityState?.rearviewChain?.markWaypoint('cancel', '?');
      entry.activityState?.rearviewChain?.close('?');
      this.activeTurns.delete(turnId);
      const queueKey = resolveTurnQueueKey(entry.sessionId, entry.participantId);
      const steeredTurnIds = [...(entry.steeredTurnIds || [])].slice(0, 10);
      const cur = this.activeSessionTurns.get(queueKey);
      if (cur && cur.turnId === turnId) {
        this.activeSessionTurns.delete(queueKey);
      }
      const idleMins = Math.max(1, Math.round(idleMs / 60000));
      const msg = tooling
        ? `工具停滞超时（${idleMins} 分钟无输出或进展），宿主机已自动回收卡死回合。`
        : `任务长时间无活动（>${idleMins} 分钟无输出），宿主机已自动回收卡死回合以恢复响应。`;
      this.logger.warn(
        `[web-agent-hub] reaping stale turn ${turnId} (session=${entry.sessionId || '?'}, idleMs=${idleMs}, elapsedMs=${Math.max(0, now - (entry.startedAt || now))})`,
      );
      try {
        if (typeof entry.cancel === 'function') entry.cancel();
      } catch {}
      if (entry.sessionId) {
        const sid = entry.sessionId;
        const isRelay = Boolean(this.relayOnly || entry.activityState?.relayOnly);
        const partialText = typeof entry.getPartialText === 'function' ? entry.getPartialText() : '';
        const externalSessionId = typeof entry.getExternalSessionId === 'function' ? entry.getExternalSessionId() : '';
        const durationMs = Math.max(0, now - (entry.startedAt || now));
        const errorKind = tooling ? 'TURN_TOOL_STALL_TIMEOUT' : 'TURN_IDLE_TIMEOUT';
        try {
          if (!entry.activityState?.muteFollowupEvents) this.publishToSession(sid, 'turn.error', turnId, {
            message: msg,
            code: errorKind,
            timedOut: true,
            durationMs,
            ...(isRelay ? { relayOnly: true } : {}),
            ...(steeredTurnIds.length > 0 ? { steeredTurnIds } : {}),
            ...(externalSessionId ? { externalSessionId } : {}),
            ...(entry.participantId ? { participantId: entry.participantId } : {}),
          });
        } catch {}
        if (isRelay) {
          this._recordRelayMessage(sid, {
            messageId: `relay_err_${turnId}`, turnId, role: 'system', status: 'failed', timedOut: true, durationMs,
            content: partialText ? `${String(partialText).slice(-1400)}\n\n---\n⚠️ ${msg}` : `⚠️ ${msg}`,
            ...(externalSessionId ? { externalSessionId } : {}),
            createdAt: new Date().toISOString(),
          });
        } else {
          this._reportTurnFailure(sid, turnId, msg, entry.requestedModel || '', entry.participantId || '', {
            partialText,
            externalSessionId,
            timedOut: true,
            durationMs,
            errorKind,
            steeredTurnIds,
            deliveryBinding: entry.deliveryBinding,
          }).catch(() => {});
        }
        const finalizeReapedSession = () => {
          this._reapingSessionLocks.delete(queueKey);
          if (this.stopped) return;
          this._releaseSessionLock(sid, turnId);
          this._drainSessionQueue(queueKey);
          this._maybeReleaseDrainingSession(sid);
          this._notifyActiveSessions();
          this._checkDrainComplete();
        };
        if (entry.settledPromise && this.staleTurnCancelGraceMs > 0) {
          this._reapingSessionLocks.set(queueKey, sid);
          let graceTimer = null;
          const gracePromise = new Promise((resolve) => {
            graceTimer = setTimeout(resolve, this.staleTurnCancelGraceMs);
            if (typeof graceTimer.unref === 'function') graceTimer.unref();
            this._reapGraceTimers.add(graceTimer);
          });
          Promise.race([entry.settledPromise, gracePromise]).finally(() => {
            if (graceTimer) {
              clearTimeout(graceTimer);
              this._reapGraceTimers.delete(graceTimer);
            }
            finalizeReapedSession();
          });
        } else {
          finalizeReapedSession();
        }
      }
    }
    if (reaped.length > 0) {
      this._notifyActiveSessions();
      this._checkDrainComplete();
    }
    return reaped;
  }
  async flushActiveTurnsOnShutdown(reason = '宿主机进程重启，本轮执行被中断', { timeoutMs = 3000 } = {}) {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    if (this.activeSessionTurns.size === 0) return;
    const entries = Array.from(this.activeSessionTurns.values());
    const tasks = entries.map(async (state) => {
      const { sessionId, participantId } = state;
      if (!sessionId || !state.turnId) return;
      if (state.closing) return this.activeTurns.get(state.turnId)?.settledPromise;
      state.closing = true;
      state.interrupted = true;
      state.rearviewChain?.markWaypoint('cancel', '?');
      state.rearviewChain?.close('?');
      const wasCancelled = state.signal?.aborted === true;
      state.cancel?.();
      const steeredTurnIds = [...(state.steeredTurnIds || [])].slice(0, 10);
      const hadToolExecution = state.hadToolExecution === true ? true
        : (!state.runnerEntered || state.hasToolAdmissionGate ? false : null);
      const interruption = {
        reason: 'worker_restart',
        interruptedTurnId: state.turnId,
        hadToolExecution,
        recoverable: state.restartReplayEligible === true && !wasCancelled
          && hadToolExecution === false && !steeredTurnIds.length,
        externalSessionId: typeof state.externalSessionId === 'string' && EXTERNAL_SESSION_ID_PATTERN.test(state.externalSessionId)
          ? state.externalSessionId : '',
        originalPromptPreview: '[redacted]',
      };
      const partial = String(state.text || '').trim();
      const content = partial
        ? `${partial}\n\n---\n⚠️ ${reason}（已保存中断前的部分输出，可继续追问恢复执行）`
        : `⚠️ ${reason}，请重新发送或继续追问。`;
      try {
        this.publishToSession(sessionId, 'turn.error', state.turnId, {
          message: reason,
          interruption,
          ...(this.relayOnly || state.relayOnly ? { relayOnly: true } : {}),
          ...(participantId ? { participantId } : {}),
        });
      } catch (error) {
        this.logger.warn('[web-agent-hub] failed to publish interrupted turn:', error.message);
      }
      if (this.relayOnly || state.relayOnly) return;
      await this._persistMessageWithRetry(sessionId, {
        ...(state.restartReplayEligible ? {
          messageId: `m_restart_${crypto.createHash('sha256').update(state.turnId).digest('hex').slice(0, 40)}`,
        } : {}),
        turnId: state.turnId,
        role: 'assistant',
        status: 'interrupted',
        content,
        interruption,
        ...(steeredTurnIds.length > 0 ? { steeredTurnIds } : {}),
        ...(participantId ? { participantId } : {}),
      }, {
        maxAttempts: 2, baseDelayMs: 150, maxRetryDelayMs: 150, timeoutMs: Math.min(this.httpTimeoutMs, 1000),
      }).catch((err) => {
        this.logger.warn('[web-agent-hub] failed to persist interrupted output:', err?.message || err);
      });
    });
    let timer;
    await Promise.race([
      Promise.allSettled(tasks),
      new Promise((resolve) => { timer = setTimeout(resolve, Math.max(200, timeoutMs)); }),
    ]).finally(() => clearTimeout(timer));
  }

  stop() {
    this.stopped = true;
    this.hostTelemetry.stop();
    this._prestartQueuePressure.clear(); this._syncHistoryInFlight.clear();
    this.azureAuth.dispose();
    this.githubAuth.dispose();
    clearImmediate(this._githubHeartbeatImmediate);
    this._githubHeartbeatImmediate = null;
    this.copilotAuth?.dispose?.();
    this._stopHeartbeatTimers();
    if (this.staleTurnTimer) {
      clearInterval(this.staleTurnTimer);
      this.staleTurnTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this._wsStableTimer) {
      clearTimeout(this._wsStableTimer);
      this._wsStableTimer = null;
    }
    this._wsLiveness?.clear();
    this._wsLiveness = null;
    for (const timer of this._reapGraceTimers) {
      clearTimeout(timer);
    }
    this._reapGraceTimers.clear();
    this._reapingSessionLocks.clear();
    if (this._sessionLockRefreshTimer) {
      clearInterval(this._sessionLockRefreshTimer);
      this._sessionLockRefreshTimer = null;
    }
    if (this._externalLockPollTimer) {
      clearInterval(this._externalLockPollTimer);
      this._externalLockPollTimer = null;
    }
    this._lockWaitingSessions.clear();
    this._deferredDrainingSteers.clear();
    this._declinedDrainingSteerIds.clear();
    for (const ownedSid of Array.from(this._ownedSessionLocks.keys())) {
      this._ownedSessionLocks.delete(ownedSid);
      const ownerKey = this._sessionOwnerKey(ownedSid);
      if (WebAgentHubBridge._localSessionOwners.get(ownerKey) === this._bridgeInstanceId) {
        WebAgentHubBridge._localSessionOwners.delete(ownerKey);
      }
      if (this.sessionLockDir) {
        const lockPath = this._sessionLockPath(ownedSid);
        try {
          if (lockPath && fs.existsSync(lockPath)) {
            const raw = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
            if (!raw || String(raw.bridgeId || '') === this._bridgeInstanceId) {
              fs.unlinkSync(lockPath);
            }
          }
        } catch {}
      }
    }
    this._stopFallbackPoll();
    this.wsConnected = false;
    for (const pending of this.pendingApprovals.values()) {
      clearTimeout(pending.timer);
      pending.resolve('cancelled');
    }
    this.pendingApprovals.clear();
    for (const pending of this.pendingQuestions.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('Web hub bridge stopped before user answered.'));
    }
    this.pendingQuestions.clear();
    for (const entry of [...this._preparingTurns.values(), ...this.activeTurns.values()]) {
      try { entry?.cancel?.(); } catch {}
    }
    if (this.ws) {
      try { this.ws.close(); } catch {}
      this.ws = null;
    }
    this.rearview?.dispose?.();
  }

  async requestWebApproval({ sessionId, participantId = '', turnId, member, toolName, title = '', summary, permissionRequest, executionMode = 'hitl', localEditPolicy = '', forcePrompt = false, timeoutMs = 300000, signal }) {
    const recordApproval = (outcome) => {
      observeRearviewApprovalOutcome(this.activeTurns.get(turnId)?.activityState?.rearviewChain, outcome);
      return outcome;
    };
    if (signal && signal.aborted) return recordApproval('cancelled');
    if (executionMode === 'no_tools') return recordApproval('rejected');
    if (!forcePrompt && (executionMode === 'readonly' || isSuperMasterRestrictedLocalEditPolicy(localEditPolicy))) {
      return recordApproval(isPermissionAllowedUnderLocalEditPolicy({ ...permissionRequest, toolName }, 'readonly')
        ? 'allowed-once'
        : 'rejected');
    }

    const l3Risk = classifyL3ToolApproval({ toolName, summary, permissionRequest });
    const effectiveForcePrompt = Boolean(forcePrompt || l3Risk.isL3);
    if (!effectiveForcePrompt && executionMode === 'autopilot') return recordApproval('allowed-once');

    if (!effectiveForcePrompt) {
      const effectivePolicy = executionMode === 'readonly'
        ? 'deny_unsafe'
        : (executionMode === 'hitl' ? 'safe_auto_relay_rest' : (member && member.approvalPolicy));
      const decision = evaluateApprovalPolicy({
        approvalPolicy: effectivePolicy, role: member && member.role, toolName, summary,
      });
      if (decision.action === 'allow') return recordApproval('allowed-once');
      if (decision.action === 'reject') return recordApproval('rejected');
    }

    const approvalId = `apr_${crypto.randomBytes(6).toString('hex')}`;
    const resolvedTitle = title || `确认操作：${toolName}`;
    const resolvedSummary = summary || `家里电脑请求执行 ${toolName}`;
    return new Promise((resolve) => {
      let settled = false;
      let settledOutcome = null;
      let settledFromInbox = false;
      const syncCloseDecision = (id, outcome) => {
        if (!id || typeof this._hubApiRequest !== 'function') return;
        const body = outcome === 'cancelled'
          ? { sessionId, action: 'dismiss', note: '审批已取消或超时' }
          : { sessionId, action: 'resolve', optionId: outcome === 'allowed-once' ? 'allowed-once' : 'rejected', note: '已在原会话处理' };
        Promise.resolve(this._hubApiRequest('POST', `/api/decisions/${encodeURIComponent(id)}/resolve`, body)).catch(() => {});
      };
      const pendingEntry = { turnId, resolve: null, timer: null, decisionId: '' };
      const finish = (outcome, { fromInbox = false } = {}) => {
        if (settled) return;
        settled = true;
        settledOutcome = outcome;
        settledFromInbox = Boolean(fromInbox);
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
        this.pendingApprovals.delete(approvalId);
        this._touchTurnActivity(turnId);
        if (!settledFromInbox && pendingEntry.decisionId) {
          syncCloseDecision(pendingEntry.decisionId, outcome);
        }
        resolve(recordApproval(outcome));
        this._checkDrainComplete();
      };
      const onAbort = () => finish('cancelled');
      const timer = setTimeout(() => finish('cancelled'), timeoutMs);
      if (signal) signal.addEventListener('abort', onAbort, { once: true });

      pendingEntry.resolve = finish;
      pendingEntry.timer = timer;
      this.pendingApprovals.set(approvalId, pendingEntry);
      this.publishToSession(sessionId, 'turn.approval_request', turnId, {
        approvalId,
        title: resolvedTitle,
        summary: resolvedSummary,
        ...(participantId ? { participantId } : {}),
      });
      if (typeof this._hubApiRequest === 'function') {
        Promise.resolve(this._hubApiRequest('POST', '/api/decisions', {
          sessionId,
          sourceTurnId: turnId,
          title: resolvedTitle.slice(0, 120),
          summary: resolvedSummary.slice(0, 500),
          category: l3Risk.isL3 ? l3Risk.category : 'host_action',
          approvalId,
          hostId: this.hostId,
          options: [
            { id: 'allowed-once', label: '允许本次', style: 'primary' },
            { id: 'rejected', label: '拒绝', style: 'danger' },
          ],
        })).then((res) => {
          const id = res?.data?.decision?.decisionId || res?.data?.decision?.id || '';
          if (!id) return;
          pendingEntry.decisionId = id;
          if (settled && !settledFromInbox) {
            syncCloseDecision(id, settledOutcome);
          }
        }).catch(() => {});
      }
    });
  }

  async requestWebQuestions({ sessionId, participantId = '', turnId, questions, timeoutMs = 300000, signal }) {
    const active = this.activeTurns.get(turnId);
    if (signal && signal.aborted) {
      active?.activityState?.rearviewChain?.markWaypoint('question', '?');
      throw new Error('User question was aborted.');
    }
    const items = Array.isArray(questions) ? questions : [];
    if (items.length === 0) {
      return { answers: [] };
    }

    const questionId = `q_${crypto.randomBytes(6).toString('hex')}`;
    const firstQ = items[0] || {};
    const rawHeader = typeof firstQ.header === 'string' && firstQ.header.trim() ? `${firstQ.header.trim()}：` : '';
    const rawPrompt = typeof firstQ.question === 'string' ? firstQ.question.trim() : '';
    const decisionTitle = (rawHeader ? `${rawHeader}${rawPrompt}` : (rawPrompt || '助手需要你确认')).slice(0, 120);
    const decisionSummary = (rawPrompt || decisionTitle).slice(0, 500);
    const rawChoices = Array.isArray(firstQ.options) ? firstQ.options : [];
    const decisionOptions = rawChoices.length > 0
      ? rawChoices.slice(0, 3).map((opt, idx) => ({
        id: `opt_${idx}`,
        label: String(opt?.label || `选项 ${idx + 1}`).trim().slice(0, 60) || `选项 ${idx + 1}`,
        style: idx === 0 ? 'primary' : 'secondary',
      }))
      : [{ id: 'custom', label: '确认继续', style: 'primary' }];

    return new Promise((resolve, reject) => {
      let settled = false;
      let settledFromInbox = false;
      let settledSyncAction = null;
      const pendingEntry = { sessionId, turnId, resolve: null, reject: null, timer: null, decisionId: '' };
      const syncDecisionState = (id, syncAction) => {
        if (!id || !syncAction || typeof this._hubApiRequest !== 'function') return;
        Promise.resolve(
          this._hubApiRequest('POST', `/api/decisions/${encodeURIComponent(id)}/resolve`, { sessionId, ...syncAction }),
        ).catch(() => {});
      };
      const cleanup = () => {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
        this.pendingQuestions.delete(questionId);
        if (active?.sessionId === sessionId) this._touchTurnActivity(turnId);
        this._checkDrainComplete();
      };
      const finishResolve = (val, { fromInbox = false } = {}) => {
        if (settled) return;
        settled = true;
        settledFromInbox = Boolean(fromInbox);
        const firstAns = Array.isArray(val?.answers) ? val.answers[0] : null;
        const chosenText = (firstAns?.custom || firstAns?.selected?.[0] || '').trim();
        const matchedOpt = decisionOptions.find((o) => o.label === chosenText);
        settledSyncAction = matchedOpt
          ? { action: 'resolve', optionId: matchedOpt.id, note: '已在原会话回答' }
          : { action: 'resolve', optionId: '', note: chosenText ? chosenText.slice(0, 480) : '已在原会话回答' };
        active?.activityState?.rearviewChain?.markWaypoint('question', '✓');
        cleanup();
        if (!settledFromInbox && pendingEntry.decisionId) {
          syncDecisionState(pendingEntry.decisionId, settledSyncAction);
        }
        resolve(val);
      };
      const finishReject = (err, { fromInbox = false, expired = false } = {}) => {
        if (settled) return;
        settled = true;
        settledFromInbox = Boolean(fromInbox);
        settledSyncAction = expired
          ? { action: 'mark_expired', note: '实时等待超时，保留在待拍板供后续续跑' }
          : { action: 'dismiss', note: '提问已取消或中断' };
        observeRearviewQuestionError(active?.activityState?.rearviewChain, err, signal?.aborted === true);
        cleanup();
        if (!settledFromInbox && pendingEntry.decisionId) {
          syncDecisionState(pendingEntry.decisionId, settledSyncAction);
        }
        reject(err);
      };
      const onAbort = () => finishReject(new Error('User question was aborted.'));
      const timer = setTimeout(
        () => finishReject(new Error('User question timed out waiting for Web reply.'), { expired: true }),
        timeoutMs,
      );
      if (signal) signal.addEventListener('abort', onAbort, { once: true });

      pendingEntry.resolve = finishResolve;
      pendingEntry.reject = finishReject;
      pendingEntry.timer = timer;
      this.pendingQuestions.set(questionId, pendingEntry);

      try {
        this.publishToSession(sessionId, 'turn.question_request', turnId, {
          questionId,
          questions: items,
          ...(participantId ? { participantId } : {}),
        });
      } catch (error) {
        finishReject(error);
        return;
      }

      if (typeof this._hubApiRequest === 'function') {
        Promise.resolve(this._hubApiRequest('POST', '/api/decisions', {
          sessionId,
          sourceTurnId: turnId,
          title: decisionTitle,
          summary: decisionSummary,
          category: 'design_choice',
          questionId,
          questionPayload: { questions: items },
          hostId: this.hostId,
          options: decisionOptions,
        })).then((res) => {
          const id = res?.data?.decision?.decisionId || res?.data?.decision?.id || '';
          if (!id) return;
          pendingEntry.decisionId = id;
          if (settled && !settledFromInbox && settledSyncAction) {
            syncDecisionState(id, settledSyncAction);
          }
        }).catch(() => {});
      }
    });
  }

  async _requestCopilotQuestion({ question, choices = [], allowFreeform = true }, context) {
    if (typeof question !== 'string' || !question.trim()) throw new Error('Copilot asked an empty question.');
    if ([...this.pendingQuestions.values()].some(({ turnId }) => turnId === context.turnId)) {
      throw new Error('Only one Copilot question can be pending per turn.');
    }
    const options = choices.map((label) => ({ label }));
    const { answers } = await this.requestWebQuestions({
      ...context,
      questions: [{ id: 'ask_user', question, options, allowCustom: allowFreeform }],
    });
    const answer = answers.find(({ id }) => id === 'ask_user');
    const custom = allowFreeform && answer?.custom?.trim();
    if (custom) return { answer: custom, wasFreeform: true };
    if (answer?.selected.length === 1 && choices.includes(answer.selected[0])) {
      return { answer: answer.selected[0], wasFreeform: false };
    }
    throw new Error('No valid answer was supplied for the Copilot question.');
  }

  async _authorizeAzureCommand(env) {
    const request = env.payload || {};
    if (typeof request.operationId !== 'string' || !/^[a-f0-9-]{36}$/i.test(request.operationId)
      || !validateAzureProfileId(request.profileId) || (env.hostId && env.hostId !== this.hostId)) {
      throw new Error('Azure command authorization failed.');
    }
    try {
      const query = new URLSearchParams({ operationId: request.operationId, profileId: request.profileId, type: env.type });
      const res = await this.fetchImpl(`${this.hubUrl}/api/hosts/azure/command?${query}`, {
        method: 'GET', headers: this._authHeaders(), signal: AbortSignal.timeout(8000),
      });
      if (!res?.ok) throw new Error();
      const { command } = await res.json();
      if (command?.type !== env.type || command.payload?.operationId !== request.operationId
        || command.payload?.profileId !== request.profileId) throw new Error();
      return command.payload;
    } catch { throw new Error('Azure command authorization failed.'); }
  }

  async _authorizeAzureTaskContext(env) {
    try {
      const query = new URLSearchParams({ sessionId: env.sessionId, turnId: env.turnId });
      const res = await this.fetchImpl(`${this.hubUrl}/api/hosts/azure/task-context?${query}`, {
        method: 'GET', headers: this._authHeaders(), signal: AbortSignal.timeout(8000),
      });
      if (!res || res.ok === false) throw new Error();
      const result = await res.json();
      if (!result || !Object.hasOwn(result, 'azureContext')) throw new Error();
      const registered = result.envelope;
      if (!registered || registered.type !== env.type || registered.sessionId !== env.sessionId
        || registered.turnId !== env.turnId || !registered.payload || typeof registered.payload !== 'object') throw new Error();
      if (result.azureContext !== null && (!result.azureContext || typeof result.azureContext !== 'object'
        || !validateAzureProfileId(result.azureContext.profileId))) throw new Error();
      const authorized = { ...registered, payload: { ...registered.payload, azureContext: result.azureContext } };
      this._authorizedAzureEnvelopes.add(authorized);
      return authorized;
    } catch { throw new Error('Azure task context authorization failed.'); }
  }

  _steerSnapshot(running) {
    const ids = running.steeredTurnIds;
    return ids?.size ? { steerRevision: ids.size, steeredTurnIds: [...ids].slice(-10) } : {};
  }

  _publishSteeredTurn(running, steeredTurnId) {
    if (steeredTurnId) {
      (running.steeredTurnIds ||= new Set()).add(steeredTurnId);
    }
    this._publishToolProgress(running.sessionId, running.turnId, '⚡ 已插队注入新指令，正在转向当前任务…', {
      ...(steeredTurnId ? { steeredTurnId, ...this._steerSnapshot(running) } : {}),
      ...(running.participantId ? { participantId: running.participantId } : {}),
    });
  }

  _publishActiveTurnStates(sessionId) {
    let count = 0;
    for (const running of this.activeSessionTurns.values()) {
      if (running.sessionId !== sessionId) continue;
      count += 1;
      this.publishToSession(sessionId, 'turn.state', running.turnId, {
        active: true,
        turnId: running.turnId,
        text: String(running.text || '').slice(-16000),
        ...(running.textEpoch !== undefined ? { textEpoch: running.textEpoch, textEnd: running.text.length } : {}),
        ...(running.archivedText !== undefined ? { archivedText: running.archivedText } : {}),
        tool: String(running.tool || ''),
        ...running.trace.snapshot(),
        startedAt: running.startedAt || Date.now(),
        traceStartedAt: running.startedAt,
        ...(running.runawayAlert ? { runawayAlert: running.runawayAlert } : {}),
        ...this._steerSnapshot(running),
        ...(running.participantId ? { participantId: running.participantId } : {}),
      });
    }
    return count;
  }

  async _publishGitHubTurnAuthStatus({ sessionId, turnId, profileId, repo = '', force = false }) {
    if (this.stopped || typeof sessionId !== 'string' || !sessionId || sessionId.length > 256 || !profileId) return;
    try {
      const snapshot = await this.githubAuth.probe({ profileIds: [profileId], ...(force ? { force: true } : {}) });
      if (this.stopped) return;
      const profile = snapshot.profiles.find((item) => item.profileId === profileId);
      if (!profile) return;
      const probeTimedOut = profile.probeTimedOut === true;
      const status = probeTimedOut ? 'error' : profile.status;
      const key = `${sessionId}\0${profileId}`;
      const previous = this._githubStatusNotifications.get(key);
      if (!force && previous?.status === status && previous.probeTimedOut === probeTimedOut && Date.now() - previous.at < 120000) return;
      const marker = { status, probeTimedOut, at: Date.now() };
      this._githubStatusNotifications.set(key, marker);
      if (this._githubStatusNotifications.size > 256) this._githubStatusNotifications.delete(this._githubStatusNotifications.keys().next().value);
      try {
        const res = await this.fetchImpl(`${this.hubUrl}/api/github-auth/hosts/${encodeURIComponent(this.hostId)}/status`, {
          method: 'POST', headers: this._authHeaders(), signal: AbortSignal.timeout(8000),
          body: JSON.stringify({ sessionId, turnId, hostId: this.hostId, profileId, repo, status,
            ...(profile.login ? { login: profile.login } : {}),
            ...(probeTimedOut ? { probeTimedOut } : {}),
            message: status === 'auth_required' ? 'GitHub profile authentication is required. Read-only conversation can continue.'
              : status === 'error' ? 'GitHub profile could not be checked.' : 'GitHub profile authenticated.' }),
        });
        if (res?.status === 404) return;
        if (!res?.ok) throw new Error('GitHub conversation status delivery failed.');
      } catch {
        if (this._githubStatusNotifications.get(key) === marker) this._githubStatusNotifications.delete(key);
        this.logger.warn('[web-agent-hub] GitHub conversation status delivery failed.');
      }
    } catch {
      this.logger.warn('[web-agent-hub] GitHub profile probe failed.');
    }
  }

  async handleEnvelope(env, { fromHub = false, serverFrame = false, fromPendingRecovery = false, steerFallback = false } = {}) {
    if (this.stopped || !env || typeof env !== 'object') return;
    if (env.type === 'workflow.resume') { await this._handleWorkflowResume(env); return; }
    if (env.type === 'turn.pending') {
      if (!fromHub || !serverFrame || this.draining || env.hostId !== this.hostId
        || typeof env.sessionId !== 'string' || !env.sessionId || typeof env.turnId !== 'string' || !env.turnId) return;
      if (this._pullPendingInFlight) this._pullPendingAgain = true;
      else await this.pullPendingTurns();
      return;
    }
    if (env.type === 'host.protocol_probe') {
      // HTTP pending-turn fallback is also Hub-authenticated but must never stand in for a live WS delivery.
      if (!fromHub || !serverFrame || env.hostId !== this.hostId) return;
      const p = env.payload;
      if (p?.dryRun !== true || p.track !== 'protocol_live' || typeof p.runId !== 'string'
        || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(p.runId)
        || typeof p.nonce !== 'string' || !/^[0-9a-f]{64}$/.test(p.nonce)
        || typeof p.targetDeploymentCommit !== 'string' || !/^[0-9a-f]{40}$/.test(p.targetDeploymentCommit)
        || !(Date.parse(p.expiresAt) > Date.now())) return;
      // Fixed receipt path and allowlisted data: no callbacks, runner, merge or turn/session persistence.
      const response = await this._fetchWithTimeout(`${this.hubUrl}/api/hosts/${encodeURIComponent(this.hostId)}/protocol-probes/${p.runId}/receipt`, {
        method: 'POST', headers: this._authHeaders(), body: JSON.stringify({ runId: p.runId, nonce: p.nonce,
          hostId: this.hostId, track: 'protocol_live', dryRun: true, targetDeploymentCommit: p.targetDeploymentCommit,
          adapterType: this.adapterType, adapterVersion: this.version }),
      }, this.httpTimeoutMs);
      if (!response.ok) this.logger.warn('[web-agent-hub] Protocol probe receipt not accepted:', response.status);
      return;
    }
    if (env.type === 'host.prune_sessions') {
      if (!fromHub || !serverFrame || env.hostId !== this.hostId) return;
      await handleHostPruneSessionsEnvelope(this, env);
      return;
    }
    if (env.type === 'turn.start') {
      if (this.shuttingDown) return;
      if (!fromHub || env.hostId !== this.hostId) {
        if (env.payload?.queuePressure != null || env.payload?.superMasterSteerParentTurnId
          || env.payload?.restartReplayEligible || env.payload?.foregroundInteractive) return;
      } else {
        const trustedSuperMaster = isInteractiveSuperMaster(env.payload) || isBackgroundSuperMaster(env.payload);
        const trustedInteractive = isForegroundInteractiveTurn(env.payload), trustedProjectBg = isBackgroundProjectLead(env.payload);
        if (trustedSuperMaster || trustedInteractive || trustedProjectBg) {
          env = { ...env,
            ...(trustedSuperMaster ? { [TRUSTED_SUPER_MASTER_START]: true } : {}),
            ...(trustedInteractive ? { [TRUSTED_INTERACTIVE_START]: true } : {}),
            ...(trustedProjectBg ? { [TRUSTED_PROJECT_LEAD_BG]: true } : {}),
          };
        }
      }
    }

    if (env.type === 'turn.queue_pressure') {
      if (!fromHub || env.hostId !== this.hostId || typeof env.turnId !== 'string' || !env.turnId
        || typeof env.sessionId !== 'string' || !env.sessionId) return;
      const active = this.activeTurns.get(env.turnId) || this._preparingTurns.get(env.turnId);
      // While Azure authorization is pending, keep buffering pressure as pre-start state.
      if (active?.acceptsQueuePressure !== undefined) {
        if (active.acceptsQueuePressure && active.sessionId === env.sessionId) {
          active.updateQueuePressure(env.payload);
        }
        return;
      }
      for (const queue of this.sessionQueues.values()) {
        const index = queue.findIndex((turn) => turn.turnId === env.turnId && turn.sessionId === env.sessionId);
        if (index < 0) continue;
        const turn = queue[index];
        if (turn[TRUSTED_SUPER_MASTER_START]) {
          const queuePressure = newerQueuePressure(turn.payload.queuePressure?.queueVersion ?? -1, env.payload);
          if (queuePressure) queue[index] = { ...turn, payload: { ...turn.payload, queuePressure } };
        }
        return;
      }
      if (!this.draining && !this._seenTurnIds.has(env.turnId)) {
        // A live update can beat turn.start, including an in-flight outbox response.
        const key = JSON.stringify([env.sessionId, env.turnId]);
        const now = Date.now();
        const previous = this._prestartQueuePressure.get(key);
        const snapshot = newerQueuePressure(previous?.expiresAt > now ? previous.snapshot.queueVersion : -1, env.payload);
        if (snapshot) {
          this._prestartQueuePressure.delete(key);
          if (this._prestartQueuePressure.size >= MAX_PRESTART_PRESSURE) {
            this._prestartQueuePressure.delete(this._prestartQueuePressure.keys().next().value);
          }
          this._prestartQueuePressure.set(key, { snapshot, expiresAt: now + PRESTART_PRESSURE_TTL_MS });
        }
      }
      return;
    }

    if (env.type === 'copilot.auth_start' || env.type === 'copilot.auth_cancel') {
      if (!fromHub || !serverFrame) return;
      const request = env.payload;
      if (!request || request.hostId !== this.hostId || (env.hostId && env.hostId !== this.hostId)) {
        throw new Error('Copilot auth command host mismatch.');
      }
      if (env.type === 'copilot.auth_cancel') return this.copilotAuth?.cancel?.(request);
      if (!this.copilotAuth || !this.copilotAuth.isSupported?.()) {
        if (typeof request.operationId === 'string' && request.operationId.trim()) {
          await this._emitCopilotAuthStatus({
            operationId: request.operationId.trim(),
            status: 'failed',
            error: this.adapterType === 'dsh' ? 'unsupported_adapter' : 'cli_unavailable',
          }).catch(() => {});
        }
        return;
      }
      return this.copilotAuth.startDeviceCodeLogin(request);
    }

    if (env.type === 'github.auth_probe') {
      if (!fromHub || !serverFrame || env.hostId !== this.hostId || env.payload?.hostId !== this.hostId) return;
      return this.githubAuth.probeSibling(env.payload);
    }

    if (['github.auth_start', 'github.auth_cancel', 'github.auth_action'].includes(env.type)) {
      const request = env.payload;
      if (!request || request.hostId !== this.hostId || (env.hostId && env.hostId !== this.hostId)) {
        throw new Error('GitHub command host mismatch.');
      }
      if (env.type === 'github.auth_cancel') return this.githubAuth.cancel(request);
      if (env.type === 'github.auth_start') return this.githubAuth.startDeviceCodeLogin(request);
      return this.githubAuth.action(request);
    }

    if (['azure.auth_start', 'azure.auth_action', 'azure.auth_cancel'].includes(env.type)) {
      const request = await this._authorizeAzureCommand(env);
      if (env.type === 'azure.auth_cancel') return this.azureAuth.cancel(request);
      if (env.type === 'azure.auth_start') return this.azureAuth.startDeviceCodeLogin(request);
      return this.azureAuth.action(request);
    }

    if (env.payload?.azureContext != null && !this._authorizedAzureEnvelopes.has(env)) {
      const { sessionId, turnId } = env;
      if (env.type !== 'turn.start' || typeof sessionId !== 'string' || !sessionId || sessionId.length > 256
        || typeof turnId !== 'string' || !turnId || turnId.length > 256) {
        throw new Error('Azure task context authorization failed.');
      }
      if (this._preparingTurns.has(turnId)) return;
      const preparing = {
        sessionId,
        startedAt: Date.now(),
        cancelled: false,
        cancel() { this.cancelled = true; },
      };
      this._preparingTurns.set(turnId, preparing);
      this._notifyActiveSessions();
      try {
        const preserveTrustedSuperMaster = Boolean(env[TRUSTED_SUPER_MASTER_START]), preserveTrustedInteractive = Boolean(env[TRUSTED_INTERACTIVE_START]), preserveTrustedProjectBg = Boolean(env[TRUSTED_PROJECT_LEAD_BG]);
        env = await this._authorizeAzureTaskContext(env);
        if (preserveTrustedSuperMaster || preserveTrustedInteractive || preserveTrustedProjectBg) {
          env = { ...env,
            ...(preserveTrustedSuperMaster ? { [TRUSTED_SUPER_MASTER_START]: true } : {}),
            ...(preserveTrustedInteractive ? { [TRUSTED_INTERACTIVE_START]: true } : {}),
            ...(preserveTrustedProjectBg ? { [TRUSTED_PROJECT_LEAD_BG]: true } : {}),
          };
        }
        if (preparing.cancelled || this.stopped) return;
      } finally {
        if (this._preparingTurns.get(turnId) === preparing) {
          this._preparingTurns.delete(turnId);
          this._notifyActiveSessions();
          if (this.draining) this._maybeReleaseDrainingSession(sessionId);
          this._checkDrainComplete();
        }
      }
    }

    if (env.type === 'host.drain.released') {
      const senderId = String((env.payload && env.payload.bridgeId) || '');
      if (senderId && senderId === this._bridgeInstanceId) return;
      if (env.hostId && env.hostId !== this.hostId) return;
      const releasedSid = String(env.sessionId || (env.payload && env.payload.sessionId) || '');
      if (!this.draining && releasedSid) {
        if (this._isExternallyLocked(releasedSid)) {
          this.externalDrainingSessions.add(releasedSid);
          this._lockWaitingSessions.add(releasedSid);
          this._ensureExternalLockPoll();
        } else {
          this._releasedExternalDrainingSessions.add(releasedSid);
          this.clearExternalDrainingSession(releasedSid);
        }
      }
      return;
    }

    if (env.type === 'host.drain.probe') {
      const senderId = String((env.payload && env.payload.bridgeId) || '');
      if (senderId && senderId === this._bridgeInstanceId) return;
      if (env.hostId && env.hostId !== this.hostId) return;
      if (this.draining) {
        const requested = Array.isArray(env.payload && env.payload.sessionIds)
          ? env.payload.sessionIds.filter(Boolean).map(String)
          : [];
        for (const sid of requested) {
          if (this._drainingReleasedSessions.has(sid) && !this._hasSessionWork(sid) && !this._isExternallyLocked(sid)) {
            this._publishHostGroup('host.drain.released', sid, {});
          }
        }
      }
      return;
    }

    if (env.type === 'host.drain.steer_accepted') {
      const senderId = String((env.payload && env.payload.bridgeId) || '');
      if (!senderId || senderId === this._bridgeInstanceId) return;
      if (env.hostId !== this.hostId) return;
      const acceptedTurnId = String((env.payload && env.payload.turnId) || '');
      const sid = String(env.sessionId || (env.payload && env.payload.sessionId) || '');
      const inDrainContext = Boolean(
        acceptedTurnId && (
          this._deferredDrainingSteers.has(acceptedTurnId)
          || (sid && (
            this.externalDrainingSessions.has(sid)
            || this._isExternallyLocked(sid)
            || this._releasedExternalDrainingSessions.has(sid)
          ))
        ),
      );
      if (!this.draining && acceptedTurnId && inDrainContext) {
        this._deferredDrainingSteers.delete(acceptedTurnId);
        this._declinedDrainingSteerIds.delete(acceptedTurnId);
        this._removeQueuedTurnById(acceptedTurnId, sid);
        this._markTurnSeen(acceptedTurnId);
      }
      return;
    }

    if (env.type === 'host.drain.steer_declined') {
      const senderId = String((env.payload && env.payload.bridgeId) || '');
      if (!senderId || senderId === this._bridgeInstanceId) return;
      if (env.hostId !== this.hostId) return;
      const declinedTurnId = String((env.payload && env.payload.turnId) || '');
      const sid = String(env.sessionId || (env.payload && env.payload.sessionId) || '');
      const inDrainContext = Boolean(
        declinedTurnId && (
          this._deferredDrainingSteers.has(declinedTurnId)
          || (sid && (this.externalDrainingSessions.has(sid) || this._isExternallyLocked(sid)))
        ),
      );
      if (!this.draining && declinedTurnId && inDrainContext) {
        await this._handleDrainingSteerDeclined(declinedTurnId);
      }
      return;
    }

    if (env.type === 'turn.approval_decision') {
      const approvalId = env.payload && env.payload.approvalId;
      const decision = env.payload && env.payload.decision;
      const pending = approvalId ? this.pendingApprovals.get(approvalId) : null;
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingApprovals.delete(approvalId);
        pending.resolve(
          decision === 'allowed-once' ? 'allowed-once' : 'rejected',
          { fromInbox: Boolean(env.payload && env.payload.fromInbox) },
        );
      }
      return;
    }

    if (env.type === 'turn.question_answer') {
      const questionId = env.payload && env.payload.questionId;
      const fromInbox = Boolean(env.payload && env.payload.fromInbox);
      const pending = questionId ? this.pendingQuestions.get(questionId) : null;
      if (pending && pending.sessionId === env.sessionId && pending.turnId === env.turnId) {
        if (env.payload && env.payload.cancelled) {
          pending.reject(new Error('User cancelled question prompt.'), { fromInbox });
        } else {
          const rawAnswers = Array.isArray(env.payload && env.payload.answers) ? env.payload.answers : [];
          const normalized = rawAnswers
            .filter((item) => item && typeof item.id === 'string')
            .map((item) => ({
              id: item.id,
              selected: Array.isArray(item.selected) ? item.selected.map(String) : [],
              ...(item.custom ? { custom: String(item.custom) } : {}),
            }));
          pending.resolve({ answers: normalized }, { fromInbox });
        }
      }
      return;
    }

    if (env.type === 'turn.cancel.scoped' && (!fromHub || !serverFrame || env.hostId !== this.hostId
      || !env.sessionId || !env.turnId || !['continuation_merge', 'voice_barge_in'].includes(env.payload?.reason))) return;
    if (env.type === 'turn.cancel' || env.type === 'turn.cancel.scoped') {
      if (fromHub && env.hostId === this.hostId && env.payload?.reason === 'work_order_stop') this._markTurnSeen(env.turnId);
      const isContinuationSuperseded = Boolean(fromHub && env.payload?.reason === 'continuation_merge');
      const active = env.turnId ? this.activeTurns.get(env.turnId) || this._preparingTurns.get(env.turnId) : null;
      if (active && typeof active.cancel === 'function') {
        if ((isContinuationSuperseded || env.payload?.reason === 'voice_barge_in') && active.sessionId !== env.sessionId) return;
        const targetState = active.activityState || active;
        if (isContinuationSuperseded && targetState && !targetState.workOrderId) {
          targetState.steeredOut = true;
          targetState.supersededReason = 'continuation_merge';
        }
        active.cancel();
        return;
      }
      if (env.turnId && this._deferredDrainingSteers.has(env.turnId)) {
        const deferred = this._deferredDrainingSteers.get(env.turnId);
        if (!env.sessionId || deferred?.env?.sessionId === env.sessionId) {
          this._deferredDrainingSteers.delete(env.turnId);
          this._declinedDrainingSteerIds.delete(env.turnId);
          this._markTurnSeen(env.turnId);
          this._ackPendingTurn(env.turnId);
          const cancelSid = env.sessionId || deferred?.env?.sessionId || '';
          const cancelPid = deferred?.env?.payload?.participantId ? String(deferred.env.payload.participantId) : '';
          const suppressDeferred = Boolean(isContinuationSuperseded && !deferred?.env?.payload?.workOrderId);
          if (cancelSid && !mutesFollowupEvents(deferred?.env?.payload)) {
            this.publishToSession(cancelSid, 'turn.error', env.turnId, {
              message: suppressDeferred ? '已合并续说内容' : '已取消排队中的任务',
              ...(suppressDeferred ? { steeredOut: true, supersededReason: 'continuation_merge' } : {}),
              ...(cancelPid ? { participantId: cancelPid } : {}),
            });
          }
          if (suppressDeferred && cancelSid && deferred?.env?.payload?.reportFailureToHub && !this._isRelayOnlyTurn(deferred.env.payload, cancelSid)) {
            void this._persistMessageWithRetry(cancelSid, {
              turnId: env.turnId, role: 'system', status: 'superseded', steeredOut: true,
              ...(cancelPid ? { participantId: cancelPid.slice(0, 80) } : {}),
            }, { maxAttempts: 2, baseDelayMs: 300 }).catch(() => {});
          }
          return;
        }
      }
      if (env.sessionId && env.turnId) {
        for (const [queueKey, q] of this.sessionQueues) {
          if (!Array.isArray(q) || q.length === 0) continue;
          const idx = q.findIndex((item) => item && item.turnId === env.turnId && item.sessionId === env.sessionId);
          if (idx >= 0) {
            const [removed] = q.splice(idx, 1);
            if (q.length === 0) this.sessionQueues.delete(queueKey);
            const removedPid = removed && removed.payload && removed.payload.participantId
              ? String(removed.payload.participantId)
              : '';
            const suppressQueued = Boolean(isContinuationSuperseded && !removed?.payload?.workOrderId);
            if (!mutesFollowupEvents(removed?.payload)) this.publishToSession(env.sessionId, 'turn.error', env.turnId, {
              message: suppressQueued ? '已合并续说内容' : '已取消排队中的任务',
              ...(suppressQueued ? { steeredOut: true, supersededReason: 'continuation_merge' } : {}),
              ...(removedPid ? { participantId: removedPid } : {}),
            });
            if (suppressQueued && removed?.payload?.reportFailureToHub && !this._isRelayOnlyTurn(removed.payload, env.sessionId)) {
              void this._persistMessageWithRetry(env.sessionId, {
                turnId: env.turnId, role: 'system', status: 'superseded', steeredOut: true,
                ...(removedPid ? { participantId: removedPid.slice(0, 80) } : {}),
              }, { maxAttempts: 2, baseDelayMs: 300 }).catch(() => {});
            }
            this._notifyActiveSessions();
            this._maybeReleaseDrainingSession(env.sessionId);
            this._checkDrainComplete();
            break;
          }
        }
      }
      return;
    }

    if (env.type === 'session.sync') return this._syncSession(env);
    if (env.type === 'session.queue.command') return this._handleRelayQueueCommand(env, { fromHub });

    const nativeSuperMasterSteer = (running) => Boolean(running && env[TRUSTED_SUPER_MASTER_START]
      && this.adapterType === 'copilot-cli' && isInteractiveSuperMaster(env.payload)
      && env.payload.superMasterSteerParentTurnId === running.turnId);

    if (this.draining) {
      if (env.type === 'turn.start' && env.sessionId) {
        const deliveryMode = String((env.payload && env.payload.deliveryMode) || 'normal').toLowerCase();
        const queueKey = resolveTurnQueueKey(env.sessionId, env.payload?.participantId);
        const running = this.activeSessionTurns.get(queueKey);
        const nativeSteer = nativeSuperMasterSteer(running);
        if (deliveryMode === 'steer') {
          let accepted = false;
          if (running && (!isInteractiveSuperMaster(env.payload) || nativeSteer)) {
            if (nativeSteer && (this._hasSeenTurn(env.turnId) || this._preparingTurns.has(env.turnId))) return;
            accepted = Boolean(await this._trySteerRunningTurn(env, queueKey, running, nativeSteer));
            if (accepted && env.turnId) {
              this._markTurnSeen(env.turnId);
              this._ackPendingTurn(env.turnId);
              this._publishHostGroup('host.drain.steer_accepted', env.sessionId, { turnId: env.turnId });
            }
            if (nativeSteer) {
              this._notifyActiveSessions();
              this._maybeReleaseDrainingSession(env.sessionId);
              this._checkDrainComplete();
            }
          }
          const sid = String(env.sessionId);
          if (!accepted && env.turnId && !this._isExternallyLocked(sid) && (
            this._drainingOwnedSessions.has(sid)
            || this._drainingReleasedSessions.has(sid)
            || this._hasSessionWork(sid)
          )) {
            this._publishHostGroup('host.drain.steer_declined', sid, { turnId: env.turnId });
            if (!this._hasSessionWork(sid)) {
              this._maybeReleaseDrainingSession(sid);
            }
          }
        }
      }
      return;
    }

    if (env.type === 'file.fetch') {
      await this._handleFileFetch(env);
      return;
    }

    if (env.type === 'repo.init') {
      await this._handleRepoInit(env);
      return;
    }

    if (env.type === 'work_order.merge_pr') {
      if (!fromHub) return;
      await this._handleWorkOrderMergePr(env);
      return;
    }

    if (env.type === 'mcp.list') {
      await this._handleMcpList(env);
      return;
    }

    if (env.type === 'mcp.oauth_start') {
      await this._handleMcpOAuthStart(env);
      return;
    }

    if (env.type === 'mcp.oauth_callback') {
      await this._handleMcpOAuthCallback(env);
      return;
    }

    if (env.type === 'mcp.reconnect') {
      await this._handleMcpReconnect(env);
      return;
    }

    if (env.type === 'mcp.toggle') {
      await this._handleMcpToggle(env);
      return;
    }

    if (env.type === 'host.update') {
      if (this.onUpdateRequested) {
        await Promise.resolve(this.onUpdateRequested(env.payload || {})).catch(() => {});
      }
      return;
    }

    if (env.type === 'peer.message') {
      await this._handleIncomingPeerMessage(env);
      return;
    }

    if (env.type === 'host.action_run') {
      if (!fromHub || !serverFrame || env.hostId !== this.hostId) return;
      await this._handleHostActionRun(env);
      return;
    }

    if (['super_master.ask', 'super_master.ask_bound', 'super_master.ask_bounded'].includes(env.type)) {
      if ((env.type === 'super_master.ask_bound') !== Boolean(env.payload?.attempt)) return;
      if (env.type === 'super_master.ask_bounded' && env.payload?.boundedAsk !== true) return;
      await this._handleSuperMasterAsk(env);
      return;
    }

    if (env.type === 'super_master.handover_brief') {
      await this._handleHandoverBrief(env);
      return;
    }

    if (env.type === 'game.turn') {
      await this._handleGameTurn(env);
      return;
    }

    if (env.type === 'turn.start') {
      const sid = env.sessionId;
      const queueKey = resolveTurnQueueKey(sid, env.payload?.participantId);
      const deliveryMode = String((env.payload && env.payload.deliveryMode) || 'normal').toLowerCase();
      const running = sid ? this.activeSessionTurns.get(queueKey) : null;

      const externallyLocked = Boolean(!running && sid && this._isExternallyLocked(sid));
      const externallyDraining = Boolean(!running && sid && (this.externalDrainingSessions.has(sid) || externallyLocked));

      if (externallyDraining && deliveryMode === 'steer' && !steerFallback) {
        const turnId = String(env.turnId || '');
        if (turnId && this._hasSeenTurn(turnId)) {
          this._deferredDrainingSteers.delete(turnId);
          this._ackPendingTurn(turnId);
          return;
        }
        const now = Date.now();
        this._pruneDeferredDrainingSteers(now);
        const canOldBridgeSteer = this._canDrainingBridgeHandleSteer(env);
        const alreadyDeclined = Boolean(turnId && this._declinedDrainingSteerIds.delete(turnId));
        const priorDeferred = turnId ? this._deferredDrainingSteers.get(turnId) : null;
        const takeoverAfterDefer = Boolean(
          !canOldBridgeSteer
          || alreadyDeclined
          || (fromPendingRecovery && priorDeferred && (now - priorDeferred.deferredAt) >= DEFERRED_DRAINING_STEER_GRACE_MS),
        );
        if (!takeoverAfterDefer) {
          // Give the draining/owning bridge one bounded chance to steer & ACK; fall back if declined or still unacked.
          this.externalDrainingSessions.add(sid);
          if (externallyLocked) {
            this._lockWaitingSessions.add(sid);
            this._ensureExternalLockPoll();
          }
          if (turnId && !priorDeferred) {
            if (this._deferredDrainingSteers.size >= MAX_DEFERRED_DRAINING_STEERS) {
              this._deferredDrainingSteers.delete(this._deferredDrainingSteers.keys().next().value);
            }
            this._deferredDrainingSteers.set(turnId, { env, originTrusted: fromHub, deferredAt: now });
          }
          this._probeExternalDrainingSessions();
          return;
        }
        if (turnId) this._deferredDrainingSteers.delete(turnId);
      }

      if (env.turnId) {
        if (this._hasSeenTurn(env.turnId)) {
          this._ackPendingTurn(env.turnId);
          return;
        }
        this._markTurnSeen(env.turnId);
        this._ackPendingTurn(env.turnId);
        const key = JSON.stringify([sid, env.turnId]);
        const pendingPressure = this._prestartQueuePressure.get(key);
        this._prestartQueuePressure.delete(key);
        if (env[TRUSTED_SUPER_MASTER_START] && pendingPressure?.expiresAt > Date.now()) {
          const queuePressure = newerQueuePressure(env.payload.queuePressure?.queueVersion ?? -1, pendingPressure.snapshot);
          if (queuePressure) env = { ...env, payload: { ...env.payload, queuePressure } };
        }
      }
      const rawPrompt = String((env.payload && env.payload.prompt) || '').trim();
      const peerCmdMatch = !env.payload?.isPeerMessage
        ? rawPrompt.match(/^\/peer\s+([a-zA-Z0-9._-]{2,64})\s+([\s\S]+)$/)
        : null;
      if (peerCmdMatch && sid) {
        await this._handlePeerSendCommand(env, peerCmdMatch[1], peerCmdMatch[2].trim());
        return;
      }

      if (externallyDraining) {
        this.externalDrainingSessions.add(sid);
        if (externallyLocked) {
          this._lockWaitingSessions.add(sid);
          this._ensureExternalLockPoll();
        }
        const queuePosition = this._enqueueTurn(env, {
          interrupt: deliveryMode === 'steer' && !isInteractiveSuperMaster(env.payload),
        });
        if (!queuePosition) return this._rejectTurnAtCapacity(env);
        this._probeExternalDrainingSessions();
        if (suppressesTurnStream(env)) return;
        const queuedPid = env.payload && env.payload.participantId ? String(env.payload.participantId) : '';
        if (env.turnId) {
          this._publishToolProgress(sid, env.turnId, '排队中（旧版本正在收尾本轮，完成后自动切到新版本执行）…', {
            queued: true,
            queuePosition,
            ...(queuedPid ? { participantId: queuedPid } : {}),
          });
        }
        return;
      }

      if (running) {
        // Neither runner guarantees same-turn delivery for these prompts.
        const nativeSteer = nativeSuperMasterSteer(running);
        if (deliveryMode === 'steer' && !needsSeparateProjectLeadTurn(env.payload, running, env[TRUSTED_INTERACTIVE_START])
          && (!isInteractiveSuperMaster(env.payload) || nativeSteer)) {
          const steered = await this._trySteerRunningTurn(env, queueKey, running, nativeSteer);
          if (!steered && !this.stopped) await this._queueSteeredTurn(env, { interrupt: !nativeSteer });
          if (nativeSteer) {
            this._notifyActiveSessions();
            this._maybeReleaseDrainingSession(sid);
            this._checkDrainComplete();
          }
          return;
        }
        // Queue behind running turn in FIFO order
        const queuePosition = this._enqueueTurn(env);
        if (!queuePosition) return this._rejectTurnAtCapacity(env);
        if (suppressesTurnStream(env)) return;
        const queuedPid = env.payload && env.payload.participantId ? String(env.payload.participantId) : '';
        if (env.turnId && env.turnId !== running.turnId) {
          this._publishToolProgress(sid, env.turnId, `排队中（同角色串行，前方还有 ${queuePosition} 条任务）…`, {
            queued: true,
            queuePosition,
            ...(queuedPid ? { participantId: queuedPid } : {}),
          });
        } else {
          this._publishToolProgress(sid, running.turnId, `已排队（当前队列 ${queuePosition} 条），将在本轮结束后自动执行…`);
        }
        return;
      }

      if (sid && this._reapingSessionLocks.has(queueKey)) {
        const queuePosition = this._enqueueTurn(env);
        if (!queuePosition) return this._rejectTurnAtCapacity(env);
        if (suppressesTurnStream(env)) return;
        const queuedPid = env.payload && env.payload.participantId ? String(env.payload.participantId) : '';
        if (env.turnId) {
          this.publishToSession(sid, 'turn.tool', env.turnId, {
            label: `排队中（等待上一轮收尾释放，前方还有 ${queuePosition} 条任务）…`,
            queued: true,
            queuePosition,
            ...(queuedPid ? { participantId: queuedPid } : {}),
          });
        }
        return;
      }

      await this._startOrQueueTurn(env);
    }
  }

  async _reportTurnFailure(sessionId, turnId, errMessage, requestedModel = '', participantId = '', {
    partialText = '', externalSessionId = '', timedOut = false, durationMs, steeredTurnIds = [],
    failurePhase = '', zeroSideEffect, handoffStatus = '', turnTelemetry, authRequired = null, nativeCompaction,
    errorKind = '', code = '', deliveryBinding = { sessionId, turnId }, relayOnly = false,
  } = {}) {
    if (this._isRelaySession(sessionId, { relayOnly })) return;
    const safeMsg = String(errMessage || '执行失败').slice(0, 400);
    const progress = String(partialText || '').trim();
    const warning = [`⚠️ ${safeMsg}${progress ? '（已保留失败前最后进展，可断点续跑）' : ''}`, handoffStatus]
      .filter(Boolean).join('\n\n');
    const suffix = `\n\n---\n${warning}`;
    let tail = progress.slice(-Math.max(0, 1800 - suffix.length));
    // Avoid splitting a UTF-16 surrogate pair at the truncation boundary.
    if (/^[\uDC00-\uDFFF]/u.test(tail)) tail = tail.slice(1);
    const safeFailurePhase = ['pre_start', 'mid_turn', 'orphan', 'native_context'].includes(failurePhase) ? failurePhase : '';
    const safeErrorKind = String(errorKind || code || '').trim().slice(0, 80);
    const safeZeroSideEffect = typeof zeroSideEffect === 'boolean' ? zeroSideEffect : undefined;
    const safeAuthRequired = authRequired && (authRequired.kind === 'copilot' || authRequired.kind === 'github')
      ? { kind: authRequired.kind }
      : null;
    await this._persistMessageWithRetry(sessionId, {
      ...mainWorkOrderReceiptFields(deliveryBinding, turnId),
      turnId,
      role: 'system',
      status: 'failed',
      error: safeMsg,
      content: progress ? tail + suffix : warning,
      timedOut: Boolean(timedOut),
      deliveryState: timedOut ? 'timed_out' : 'failed_or_timed_out',
      deliveryBinding,
      ...(safeFailurePhase ? { failurePhase: safeFailurePhase } : {}),
      ...(safeErrorKind ? { errorKind: safeErrorKind } : {}),
      ...(typeof safeZeroSideEffect === 'boolean' ? { zeroSideEffect: safeZeroSideEffect } : {}),
      ...(safeAuthRequired ? { authRequired: safeAuthRequired } : {}),
      ...(nativeCompaction ? { nativeCompaction } : {}),
      ...(externalSessionId ? { externalSessionId: String(externalSessionId).trim() } : {}),
      ...(Number.isFinite(durationMs) ? { durationMs: Math.max(0, durationMs) } : {}),
      ...(steeredTurnIds.length > 0 ? { steeredTurnIds } : {}),
      ...(turnTelemetry ? { turnTelemetry } : {}),
      ...(participantId ? { participantId: String(participantId).slice(0, 80) } : {}),
      ...(requestedModel ? { requestedModel: String(requestedModel).slice(0, 80), modelConfirmed: false } : {}),
    }, { maxAttempts: 2, baseDelayMs: 300 }).catch((err) => {
      this.logger.warn('[web-agent-hub] failed to persist turn failure:', err && err.message ? err.message : err);
    });
  }

  _publishToolProgress(sessionId, turnId, label, metadata = {}, lifecycle, { recordActivity = true } = {}) {
    const text = summarizeToolLabel(label);
    if (!text) return;
    let running = metadata && metadata.participantId
      ? this.activeSessionTurns.get(resolveTurnQueueKey(sessionId, metadata.participantId))
      : this.activeSessionTurns.get(sessionId);
    if (!running || running.turnId !== turnId) {
      running = null;
      for (const candidate of this.activeSessionTurns.values()) {
        if (candidate && candidate.sessionId === sessionId && candidate.turnId === turnId) {
          running = candidate;
          break;
        }
      }
    }
    let trace = { traceRevision: 0 };
    if (running && running.turnId === turnId) {
      running.tool = text;
      if (['start', 'finish'].includes(lifecycle?.phase)) {
        running.hadToolExecution = true;
        if (lifecycle.phase === 'start') running.toolCalls?.add(lifecycle.id || '');
        else running.toolCalls?.delete(lifecycle.id || '');
      }
      if (recordActivity) {
        running.lastActivityAt = Date.now();
        const activeTurn = this.activeTurns.get(turnId);
        if (activeTurn) activeTurn.lastActivityAt = running.lastActivityAt;
      }
      const step = running.trace.record(lifecycle);
      trace = { ...running.trace.summary(), traceStartedAt: running.startedAt, ...(step ? { step } : {}) };
    }
    if (running?.suppressStreamPublish) return;
    this.publishToSession(sessionId, 'turn.tool', turnId, { ...metadata, label: text, ...trace });
  }

  async _runTurn(env) {
    const participantId = env.payload?.participantId ? String(env.payload.participantId).trim().slice(0, 80) : '';
    const queueKey = resolveTurnQueueKey(env.sessionId, participantId);
    const abortController = new AbortController();
    const startedAt = Date.now();
    const interactiveWrap = isInteractiveSuperMaster(env.payload) ? createInteractiveWrap({
      turnId: env.turnId,
      sessionId: (env.payload.scopedFollowupRunner === true && env.payload.routedOwnerSessionId) || env.sessionId,
      signal: abortController.signal,
      queueGraceMs: this.interactiveQueueGraceMs,
      onRequest: (label) => this._publishToolProgress(env.sessionId, env.turnId, label,
        participantId ? { participantId } : {}, undefined, { recordActivity: false }),
    }) : undefined;
    const acceptsQueuePressure = Boolean(interactiveWrap && env[TRUSTED_SUPER_MASTER_START]);
    const foregroundAutopilot = interactiveWrap && (env.payload.executionMode === 'autopilot'
      || (env.payload.executionMode === 'readonly' && env.payload.superMasterNativeAutopilot === true
        && isSuperMasterRestrictedLocalEditPolicy(env.payload.localEditPolicy)));
    const nativeAutopilot = this.adapterType === 'copilot-cli' && env[TRUSTED_SUPER_MASTER_START] === true
      && (isBackgroundSuperMaster(env.payload) || foregroundAutopilot);
    const updateQueuePressure = (snapshot) => {
      interactiveWrap?.updateQueuePressure(env.turnId, snapshot);
    };
    if (acceptsQueuePressure) updateQueuePressure(env.payload.queuePressure);
    const activeState = {
      sessionId: env.sessionId,
      participantId,
      turnId: env.turnId,
      workOrderId: env.payload?.workOrderId ? String(env.payload.workOrderId) : '',
      azureProfileId: env.payload?.azureContext?.profileId || '',
      githubProfileId: '',
      workspaceDir: '',
      steeredTurnIds: new Set(),
      cancel: () => abortController.abort(),
      signal: abortController.signal,
      text: '',
      tool: '',
      muteFollowupEvents: mutesFollowupEvents(env.payload),
      suppressStreamPublish: suppressesTurnStream(env),
      trace: new ToolTrace(),
      toolCalls: new Set(),
      restartReplayEligible: env.payload?.restartReplayEligible === true
        && !participantId && !env.payload.isRoom && !env.payload.isPeerMessage
        && !env.payload.isSuperMaster && !env.payload.workOrderId && env.payload.deliveryMode !== 'steer',
      externalSessionId: env.payload?.dshSessionId || '',
      startedAt,
      lastActivityAt: startedAt,
      interactiveWrap,
      acceptsQueuePressure,
      updateQueuePressure,
      nativeAutopilot,
    };
    // Keep the slot through settlement, even if stale-turn recovery has already announced a timeout.
    this._occupiedTurnSlots++;
    this.activeSessionTurns.set(queueKey, activeState);
    this._preparingTurns.set(env.turnId, activeState);
    try {
      this._acquireSessionLock(env.sessionId, env.turnId);
      this._notifyActiveSessions();
      return await this._executeTurn(env, activeState, abortController);
    } catch (error) {
      if (this._preparingTurns.get(env.turnId) !== activeState) throw error;
      if (activeState.interrupted) return;
      if (activeState.rearviewChain && !activeState.rearviewChain.closed) {
        if (abortController.signal.aborted) {
          activeState.rearviewChain.markWaypoint('cancel', '✓');
          activeState.rearviewChain.close('?');
        } else {
          activeState.rearviewChain.markWaypoint('turn', '!');
          activeState.rearviewChain.close('!');
        }
      }
      this.logger.warn('[web-agent-hub] turn preparation failed:', error?.message || error);
      const steeredOutPrep = Boolean(activeState.steeredOut && abortController.signal.aborted && !env.payload?.workOrderId);
      if (steeredOutPrep) {
        const isRelay = this._isRelayOnlyTurn(env.payload || {}, env.sessionId);
        const supersededReason = activeState.supersededReason || '';
        if (!mutesFollowupEvents(env.payload)) {
          this.publishToSession(env.sessionId, 'turn.error', env.turnId, {
            message: supersededReason === 'continuation_merge' ? '已合并续说内容' : '已由新消息插队接管',
            failurePhase: 'pre_start', zeroSideEffect: true, steeredOut: true,
            ...(supersededReason ? { supersededReason } : {}),
            ...(isRelay ? { relayOnly: true } : {}),
            ...(participantId ? { participantId } : {}),
          });
        }
        if (env.payload?.reportFailureToHub && !isRelay) {
          await this._persistMessageWithRetry(env.sessionId, {
            turnId: env.turnId, role: 'system', status: 'superseded', steeredOut: true,
            ...(participantId ? { participantId: String(participantId).slice(0, 80) } : {}),
          }, { maxAttempts: 2, baseDelayMs: 300 }).catch(() => {});
        }
      } else {
        await this._reportUnstartedTurn(env, abortController.signal.aborted
          ? '已取消准备中的任务' : `任务准备失败：${error?.message || '未知错误'}`);
      }
    } finally {
      if (activeState.rearviewChain && !activeState.rearviewChain.closed) {
        activeState.rearviewChain.close('?');
      }
      interactiveWrap?.stop();
      this._preparingTurns.delete(env.turnId);
      if (this.activeSessionTurns.get(queueKey) === activeState) {
        this.activeSessionTurns.delete(queueKey);
      }
      this._releaseSessionLock(env.sessionId, env.turnId);
      this._occupiedTurnSlots--;
      this._fillTurnSlots();
      this._notifyActiveSessions();
      this._flushClearedActiveSessionHeartbeat(env.sessionId);
      this._maybeReleaseDrainingSession(env.sessionId);
      this._checkDrainComplete();
    }
  }

  async _executeTurn(env, activeState, abortController) {
    const { sessionId, turnId, payload = {} } = env;
    const deliveryBinding = turnDeliveryBinding(env);
    const { interactiveWrap } = activeState;
    const queuedAt = activeState.acceptsQueuePressure ? Date.parse(payload.queuedAt) : NaN;
    const interactiveTelemetry = (durationMs) => interactiveWrap ? {
      turnProfile: 'super_master_interactive',
      durationMs,
      ...(Number.isFinite(queuedAt) ? { queueWaitMs: Math.max(0, activeState.startedAt - queuedAt) } : {}),
      ...interactiveWrap.telemetry,
    } : undefined;
    const participantId = payload.participantId ? String(payload.participantId).trim().slice(0, 80) : '';
    const runnerSessionId = resolveTurnQueueKey(sessionId, participantId);
    const member = payload.member || { memberId: 'family', role: 'family', workspaceKey: 'family' };
    const isSuperMasterTurn = Boolean(payload.isSuperMaster);
    const isProjectLeadTurn = payload.sessionRole === 'project_coordinator' && !isSuperMasterTurn
      && (env[TRUSTED_INTERACTIVE_START] === true || env[TRUSTED_PROJECT_LEAD_BG] === true);
    const isLeadTriageTurn = isSuperMasterTurn && String(payload.sessionRole || '').trim() === 'super_master_lead_triage';
    const nativeContextEligible = (isSuperMasterTurn || isProjectLeadTurn) && !isLeadTriageTurn && payload.nativeContextEligible === true;
    const localEditPolicy = resolveTurnLocalEditPolicy(payload, env[TRUSTED_INTERACTIVE_START] === true);
    if (payload.sessionRole === 'project_coordinator' && !isSuperMasterTurn) activeState.projectLeadLocalEditPolicy = localEditPolicy;
    const executionMode = resolveTurnExecutionMode(payload, localEditPolicy);
    const watchBatchReport = (isSuperMasterTurn || isProjectLeadTurn) && payload.watchBatchReport === true && executionMode === 'no_tools';
    const directChat = !isSuperMasterTurn && !watchBatchReport && !payload.isRoom && !payload.isPeerMessage && !deliveryBinding.workOrderId;
    const ordinaryDirectChat = directChat && !isProjectLeadTurn && !payload.workOrderRoomId;
    const copilotDirectChat = directChat && this.adapterType === 'copilot-cli';
    const isRelayOnly = this._isRelayOnlyTurn(payload, sessionId);
    activeState.relayOnly = isRelayOnly;
    const preflightInput = { executionMode, taskType: String(payload.taskType || '').trim().toLowerCase(), workOrderId: payload.workOrderId };
    const requiresPreflight = this.workspaceMode === 'local' && needsTurnPreflight(preflightInput);
    const rearviewChain = this.rearview?.startChain?.({ sessionId }) || null;
    rearviewChain?.markWaypoint('turn', '✓');
    activeState.rearviewChain = rearviewChain;
    const reportPreflightFailure = async (reason) => {
      rearviewChain?.markWaypoint('turn', '!');
      rearviewChain?.close('!');
      const code = 'INFRA_PREFLIGHT_FAILED';
      const message = `[WORK_ORDER_BLOCKED] [${code}] ${reason}: host preflight failed before starting the runner.`;
      const turnTelemetry = interactiveTelemetry(Date.now() - activeState.startedAt);
      const failure = { failurePhase: 'pre_start', zeroSideEffect: true, ...(turnTelemetry ? { turnTelemetry } : {}) };
      this.publishToSession(sessionId, 'turn.error', turnId, {
        message, code, reason, ...failure, ...(isRelayOnly ? { relayOnly: true } : {}), ...(participantId ? { participantId } : {}),
      });
      if (payload.reportFailureToHub && !isRelayOnly) {
        await this._reportTurnFailure(sessionId, turnId, message, payload.model || '', participantId, {
          ...failure, deliveryBinding,
        });
      }
    };
    let workspaceDir;
    try {
      if (this.workspaceMode !== 'local') {
        workspaceDir = typeof payload.workspacePath === 'string' ? payload.workspacePath.trim() : '';
      } else if (payload.workspacePath && typeof payload.workspacePath === 'string') {
        const collectAllowedPaths = async (forceFresh = false) => {
          const paths = [];
          if (member.role !== 'owner') {
            try {
              paths.push(resolveMemberWorkspace(member.workspaceKey || member.memberId, this.workspacesMap, this.workspacesBaseRoot));
            } catch {}
            if (this.getWorkspaceTree) {
              try {
                const tree = await this._withTimeout(
                  this._getCachedWorkspaceTree({ forceFresh }), this.heartbeatCollectTimeoutMs, null,
                );
                if (tree === null) this.logger.warn('[web-agent-hub] workspace discovery timed out during turn preparation');
                for (const ws of (Array.isArray(tree) ? tree : [])) {
                  if (ws && typeof ws.path === 'string' && ws.path.trim()) paths.push(ws.path);
                }
              } catch {}
            }
          }
          return paths;
        };
        const hadCachedTree = Boolean(this._workspaceTreeCache && this._workspaceTreeCache.fn === this.getWorkspaceTree);
        try {
          workspaceDir = validateRequestedWorkspacePath(payload.workspacePath, {
            role: member && member.role ? member.role : 'family',
            allowedWorkspacePaths: await collectAllowedPaths(false),
          });
        } catch (firstErr) {
          if (member.role !== 'owner' && this.getWorkspaceTree && hadCachedTree) {
            workspaceDir = validateRequestedWorkspacePath(payload.workspacePath, {
              role: member && member.role ? member.role : 'family',
              allowedWorkspacePaths: await collectAllowedPaths(true),
            });
          } else {
            throw firstErr;
          }
        }
      } else if (payload.requireWorkspacePath) {
        if (requiresPreflight) return reportPreflightFailure('workspace_missing');
        throw new Error('项目讨论室未匹配到本地仓库工作区，已拦截静默降级，请先在群设置中确认初始化。');
      } else {
        workspaceDir = ensureWorkspaceDir(
          resolveMemberWorkspace(member.workspaceKey || member.memberId, this.workspacesMap, this.workspacesBaseRoot),
        );
      }
    } catch (err) {
      const reason = workspacePreflightReason(err);
      if (requiresPreflight && reason) return reportPreflightFailure(reason);
      rearviewChain?.markWaypoint('turn', '!');
      rearviewChain?.close('!');
      const msg = err && err.message ? err.message : '工作目录校验失败';
      this.publishToSession(sessionId, 'turn.error', turnId, {
        message: msg,
        ...(isRelayOnly ? { relayOnly: true } : {}),
        ...(participantId ? { participantId } : {}),
      });
      if (payload.reportFailureToHub && !isRelayOnly) {
        await this._reportTurnFailure(sessionId, turnId, msg, payload.model || '', participantId, {
          turnTelemetry: interactiveTelemetry(Date.now() - activeState.startedAt),
          deliveryBinding,
        });
      }
      return;
    }

    let preflightContext;
    abortController.signal.throwIfAborted();
    if (requiresPreflight) {
      const result = await this.runTurnPreflight({
        ...preflightInput, workspaceDir,
        githubTaskContext: payload.githubContext || null,
        repo: payload.githubContext?.repo || payload.projectRepo?.repo || payload.projectRepo || '',
        githubBindings: payload.githubBindings ?? this.githubBindings,
        githubProfileOptions: { homeDir: this.githubPromptOptions.homeDir, env: this.githubPromptOptions.env },
      });
      abortController.signal.throwIfAborted();
      if (!result.ok) return reportPreflightFailure(result.reason);
      preflightContext = result.githubTaskContext;
    }

    const turnTrace = createTurnTraceTracker({
      turnId, sessionId, hostId: this.hostId, adapterType: this.adapterType, version: this.version,
      requestedModel: payload.model, dispatchedAt: env.ts || payload.queuedAt, startedAt: activeState.startedAt,
      transport: env._transport || 'pubsub', logger: this.logger,
    });
    let textEpoch = 0;
    let fullText = '';
    const batcher = new DeltaBatcher(
      (delta) => {
        if (activeState.suppressStreamPublish) return;
        this.publishToSession(sessionId, 'turn.delta', turnId, {
          delta,
          textEpoch,
          textEnd: fullText.length,
          ...(participantId ? { participantId } : {}),
        });
      },
      { intervalMs: this.deltaIntervalMs },
    );

    let dshSessionId = !watchBatchReport ? this._getRelayExternalSessionId(sessionId, payload) : '';
    const cancelTurn = activeState.cancel;
    const startedAt = activeState.startedAt;
    activeState.workspaceDir = workspaceDir;
    let resolveSettled = null;
    const settledPromise = new Promise((resolve) => {
      resolveSettled = resolve;
    });
    const activeTurnEntry = {
      sessionId,
      participantId,
      member,
      deliveryBinding,
      interactiveWrap,
      acceptsQueuePressure: activeState.acceptsQueuePressure,
      updateQueuePressure: activeState.updateQueuePressure,
      cancel: cancelTurn,
      startedAt,
      lastActivityAt: startedAt,
      reaped: false,
      settledPromise,
      activityState: activeState,
      requestedModel: String(payload.model || '').slice(0, 80),
      getPartialText: () => String(fullText || activeState.text || ''),
      getExternalSessionId: () => String(dshSessionId || ''),
      steeredTurnIds: activeState.steeredTurnIds,
    };
    this.activeTurns.set(turnId, activeTurnEntry);
    this._preparingTurns.delete(turnId);
    this._notifyActiveSessions();

    const touchActivity = () => {
      const now = Date.now();
      activeTurnEntry.lastActivityAt = now;
      activeState.lastActivityAt = now;
    };
    let mayProduceFiles = false;
    const observedToolIds = new Map();
    activeState.runawayAlert = null;
    activeState.runawayBreach = null;
    activeState.runawayBreachError = null;
    const userPrompt = String(payload.prompt || '');
    const isVoiceTurn = payload.voiceTurn === true || isStackChanVoicePrompt(userPrompt);
    const toolContext = createTurnToolContext(sessionId);
    const runawayGuard = createTurnRunawayGuard({
      ...this.runawayBudgets,
      advisory: isVoiceTurn ? 'voice' : ordinaryDirectChat ? 'direct' : '',
      onNudge: () => { toolContext.metrics.softBudgetNudges++; },
      executionMode,
      onWarn: (alert) => {
        if (ordinaryDirectChat || isVoiceTurn) return;
        const rank = (s) => (s === 'error' ? 2 : s === 'info' ? 0 : 1);
        if (!activeState.runawayAlert || rank(alert.severity) >= rank(activeState.runawayAlert.severity)) activeState.runawayAlert = alert;
        this._publishToolProgress(sessionId, turnId, alert.label, {
          ...(participantId ? { participantId } : {}),
          runawayAlert: alert,
        }, undefined, { recordActivity: false });
      },
      onBreach: (breach) => {
        activeState.runawayAlert = breach;
        activeState.runawayBreach = breach;
        const breachErr = new Error(breach.label);
        breachErr.code = 'TURN_RUNAWAY_BREACH';
        breachErr.runawayBreach = breach;
        activeState.runawayBreachError = breachErr;
        this._publishToolProgress(sessionId, turnId, breach.label, {
          ...(participantId ? { participantId } : {}),
          runawayAlert: breach,
        }, undefined, { recordActivity: false });
        if (!abortController.signal.aborted) {
          abortController.abort(breachErr);
        }
      },
    });
    const subagentToolTrace = new ToolTrace();
    const emitTool = (label, lifecycle) => {
      if (!mayProduceFiles && (lifecycle?.phase === 'start' || lifecycle?.phase === 'finish')) {
        const name = String(lifecycle.name || '').trim().toLowerCase();
        const { id } = lifecycle;
        if (name && !NON_FILE_TOOLS.has(name) && !isToolAllowedUnderLocalEditPolicy(name, 'readonly')) {
          mayProduceFiles = true;
        } else if (typeof id === 'string' && id.trim() && id.length <= 256
          && (observedToolIds.has(id) || observedToolIds.size < TOOL_TRACE_ID_LIMIT)) {
          // A nameless result may arrive before the call that identifies it.
          if (name || !observedToolIds.has(id)) observedToolIds.set(id, Boolean(name));
        } else if (!name) {
          mayProduceFiles = true;
        }
      }
      this._publishToolProgress(sessionId, turnId, label, {
        ...(participantId ? { participantId } : {}),
      }, lifecycle);
      observeRearviewToolLifecycle(rearviewChain, lifecycle);
      if (lifecycle?.phase === 'start') {
        runawayGuard?.observeRootToolStart(lifecycle.name, lifecycle.id, lifecycle.runaway?.argsHash);
      } else if (lifecycle?.phase === 'finish') {
        runawayGuard?.observeToolFinish({ callId: lifecycle.id, toolName: lifecycle.name, ...lifecycle.runaway });
      }
    };
    try {
      const rawAttachments = Array.isArray(payload.attachments) ? payload.attachments : [];
      let downloaded;
      try {
        downloaded = await this._prepareTurnAttachments(rawAttachments, workspaceDir, turnId, {
          isRelayOnly, emitTool, ordinaryDirectChat,
        });
        if (rawAttachments.length > 0) rearviewChain?.markWaypoint('attachment', '✓');
      } catch (attachErr) {
        if (rawAttachments.length > 0) rearviewChain?.markWaypoint('attachment', '!');
        throw attachErr;
      }
      touchActivity();
      const timelineHydration = await this._hydrateGroupTimeline({
        sessionId,
        participantId,
        groupTimeline: payload.groupTimeline || null,
        onTool: emitTool,
      });
      touchActivity();
      const attachmentPrefix = formatAttachmentPromptPrefix(downloaded);
      const basePromptText = attachmentPrefix
        ? `${attachmentPrefix}${userPrompt || '请查看并处理以上上传的文件。'}`
        : userPrompt;
      const promptText = timelineHydration.appendix
        ? `${basePromptText}\n\n${timelineHydration.appendix}`
        : basePromptText;
      if (this.onSessionBound) {
        const epoch = Math.max(0, Math.floor(Number(payload.sessionEpoch) || 0));
        const bindingSeed = epoch ? `${runnerSessionId}#e${epoch}` : runnerSessionId;
        const boundDshId = dshSessionId || `hub-${crypto.createHash('sha256').update(String(bindingSeed || '')).digest('hex').slice(0, 32)}`;
        if (this.adapterType === 'dsh') dshSessionId = boundDshId;
        this.onSessionBound(boundDshId, String(sessionId));
      }
      const rawReasoningEffort = String(payload.reasoningEffort || '').trim().toLowerCase();
      const reasoningEffort = ['none', 'low', 'medium', 'high', 'xhigh', 'max'].includes(rawReasoningEffort)
        ? rawReasoningEffort
        : '';
      const fleetMode = payload.fleetMode === true && executionMode !== 'readonly' && !watchBatchReport;
      const superMasterSystemPrompt = ((isSuperMasterTurn || isProjectLeadTurn) && payload.superMasterSystemPrompt)
        ? String(payload.superMasterSystemPrompt).trim()
        : '';
      let capabilityPacksTurnPrefix = '';
      if ((isSuperMasterTurn || isProjectLeadTurn) && Array.isArray(payload.capabilityPacks) && payload.capabilityPacks.length > 0) {
        try {
          const syncResults = await syncCapabilityPacks({
            workspaceDir,
            packs: payload.capabilityPacks,
            githubBindings: this.githubBindings,
            homeDir: this.githubPromptOptions.homeDir,
          });
          const capAppendix = formatCapabilityPacksPromptAppendix(syncResults);
          if (capAppendix) {
            // Keep dynamic sync commit SHAs / cache status in the user turn so systemPrompt stays cache-stable.
            const safeCapAppendix = String(capAppendix).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
            capabilityPacksTurnPrefix = `<capability_packs_runtime_status>\n${safeCapAppendix}\n</capability_packs_runtime_status>\n\n`;
          }
        } catch (capErr) {
          this.logger.warn('[web-agent-hub] capabilityPacks sync failed (degraded):', formatCapabilityPackSyncError(capErr));
        }
      }
      let recordedTriageDecision = null;
      const scopedFollowupRunner = isSuperMasterTurn && payload.scopedFollowupRunner === true;
      const effortRank = { low: 1, medium: 2, high: 3, xhigh: 4, max: 5 };
      let delegatedMaxEffort = '';
      let firstDeltaAt = null;
      const recordDelegatedEffort = (effort) => {
        const norm = String(effort || '').trim().toLowerCase();
        if (!effortRank[norm]) return;
        if (!delegatedMaxEffort || effortRank[norm] > effortRank[delegatedMaxEffort]) {
          delegatedMaxEffort = norm;
        }
      };
      const prReadyTool = !isSuperMasterTurn && !payload.isRoom && !payload.isPeerMessage
        && payload.verificationStrategy === VERIFICATION_STRATEGIES.HUB_UNIFIED_PREMERGE
        && ['autopilot', 'hitl'].includes(executionMode)
        && ['implementation', 'refactor'].includes(payload.taskType || 'implementation')
        ? createPrReadyTool(deliveryBinding) : null;
      const { projectId, sourceMessageId } = payload;
      const toolOutputAttachments = [];
      const onToolAttachments = isRelayOnly ? null : (attachments) => {
        collectToolPhotoAttachments(toolOutputAttachments, attachments, member?.memberId);
      };
      let hubTools = watchBatchReport ? [] : isSuperMasterTurn
        ? [
          ...this.buildSuperMasterToolSpecs({
            sessionId,
            ...(scopedFollowupRunner ? { ownerSessionId: payload.routedOwnerSessionId } : {}),
            includeProjectTools: payload.member?.role === 'owner' && Boolean(sourceMessageId)
              && !payload.isRoom && !payload.isPeerMessage && !deliveryBinding.workOrderId
              && payload.turnProfile !== 'super_master_background'
              && (!payload.sessionRole || payload.sessionRole === 'super_master'),
            submitDispatch: interactiveWrap?.submitDispatch,
            sourceMessageId: String(sourceMessageId || '').trim(),
            onTool: emitTool,
            onDelegatedEffort: recordDelegatedEffort,
          }).filter(({ name }) => isLeadTriageTurn ? ['get_global_directory', 'get_task_status', 'append_task'].includes(name)
            : !scopedFollowupRunner || ['dispatch_task', 'get_task_status', 'manage_task_followup', 'verify_task'].includes(name)),
          ...(isLeadTriageTurn
            ? this.buildLeadTriageToolSpecs({
              onDecision: (decision) => { recordedTriageDecision = decision; },
              onTool: emitTool,
            })
            : []),
        ]
        : (isProjectLeadTurn && member.role === 'owner' && projectId && sourceMessageId
          ? this.buildProjectCoordinatorToolSpecs({ sessionId, projectId, sourceMessageId, onTool: emitTool })
          : payload.isRoom && payload.isRoomLead
          ? this.buildMasterToolSpecs({ sessionId, sourceMessageId: String(sourceMessageId || '').trim(), onTool: emitTool })
          : (prReadyTool ? [prReadyTool] : []));
      if (payload.hubMemoryRecall === true && executionMode !== 'no_tools') {
        hubTools.push(buildReadMemoryTool(this, sessionId, turnId));
      }
      if (!watchBatchReport && executionMode !== 'no_tools'
        && isSuperMasterTurn && !isLeadTriageTurn && !scopedFollowupRunner) {
        hubTools.push(buildGetHostTelemetryTool(this, { sessionId, onTool: emitTool }));
        hubTools.push(...buildGlobalConnectorTools(this, {
          sessionId, turnId, memberId: member?.memberId, workspaceDir, signal: abortController.signal, onTool: emitTool, onToolAttachments,
        }));
        if (env[TRUSTED_SUPER_MASTER_START] === true && !isRelayOnly
          && (!payload.sessionRole || payload.sessionRole === 'super_master')
          && !payload.isRoom && !payload.isPeerMessage && !deliveryBinding.workOrderId) {
          hubTools.push(...buildHumanDecisionTools(this, { sessionId, turnId, onTool: emitTool, role: 'chief' }));
        }
      }
      if (!watchBatchReport && !isRelayOnly && executionMode !== 'no_tools'
        && isProjectLeadTurn && member.role === 'owner' && projectId && sourceMessageId
        && !payload.isRoom && !payload.isPeerMessage && !deliveryBinding.workOrderId) {
        hubTools.push(...buildHumanDecisionTools(this, { sessionId, turnId, onTool: emitTool, role: 'project_lead' }));
      }
      if (!watchBatchReport && ordinaryDirectChat && !payload.sessionRole && env[TRUSTED_INTERACTIVE_START] === true && executionMode !== 'no_tools') {
        hubTools.push(...buildOrdinaryDirectChatTools(this, { sessionId, turnId, participantId, member, executionMode, isRelayOnly, isVoiceTurn, workspaceDir, signal: abortController.signal, onTool: emitTool, onToolAttachments, buildGetHostTelemetryTool }));
      }
      if (toolContext.spill && executionMode !== 'no_tools') hubTools.push(buildToolOutputSlice(toolContext));
      if (isSuperMasterTurn && payload.chiefReadonly === true) {
        hubTools = executionMode === 'readonly' ? hubTools.filter(({ name }) => READONLY_CHIEF_TOOLS.has(name)) : [];
      }
      const githubContext = await this._githubContextForTurn(payload, workspaceDir, sessionId, turnId, preflightContext);
      activeState.githubProfileId = githubContext?.profileId || '';
      activeState.githubRepo = githubContext?.repo || '';
      const githubConfigDir = githubContext?.profileId !== 'default' ? githubContext?.configDir : '';
      const azureConfigDir = payload.azureContext
        ? resolveAzureProfile(payload.azureContext.profileId, this.azurePromptOptions).configDir : '';
      const turnPromptWithPacks = capabilityPacksTurnPrefix ? `${capabilityPacksTurnPrefix}${promptText}` : promptText;
      const waitPersistOptions = {
        maxAttempts: 2, baseDelayMs: 200, maxRetryDelayMs: 200, timeoutMs: Math.min(this.httpTimeoutMs, 1000),
      };
      const deliveryLifecycleTracker = createDeliveryLifecycleTracker({
        binding: deliveryBinding,
        onPersistWait: async (waitPayload) => {
          if (activeTurnEntry.reaped || isRelayOnly) return;
          await this._persistMessageWithRetry(sessionId, {
            turnId,
            role: 'assistant',
            content: waitPayload.content,
            deliveryState: 'in_flight',
            backgroundWait: waitPayload.backgroundWait,
            deliveryBinding: waitPayload.deliveryBinding,
            eventId: waitPayload.eventId,
            ...(participantId ? { participantId } : {}),
          }, waitPersistOptions).catch((err) => {
            this.logger.warn('[web-agent-hub] failed to persist delivery in_flight wait:', err && err.message ? err.message : err);
          });
        },
      });
      const runnerStartedAt = Date.now();
      const prepareMs = Math.max(0, runnerStartedAt - (activeState.startedAt || startedAt));
      abortController.signal.throwIfAborted();
      activeState.runnerEntered = true;
      this._recordRelayUserPrompt(sessionId, turnId, payload);
      const result = await this.runner.runTurn({
        sessionId: runnerSessionId,
        hubSessionId: sessionId,
        ...(participantId ? { participantId } : {}),
        turnId,
        externalSessionId: dshSessionId,
        ...this._extractTurnOptions(payload),
        ...(isRelayOnly ? { relayOnly: true } : {}),
        deliveryBinding,
        onDeliveryLifecycle: (ev) => deliveryLifecycleTracker.observe(ev),
        restartReplayEligible: activeState.restartReplayEligible,
        ...(ordinaryDirectChat ? { directChat: true } : {}),
        automatedTurn: Boolean(deliveryBinding.workOrderId || payload.isRoom || payload.isPeerMessage
          || (payload.isSuperMaster && !isInteractiveSuperMaster(payload))),
        onRuntimeTurnStart: ({ externalSessionId, hasToolAdmissionGate }) => {
          if (externalSessionId) activeState.externalSessionId = externalSessionId;
          activeState.hasToolAdmissionGate = hasToolAdmissionGate === true;
        },
        onToolInvocation: () => { activeState.hadToolExecution = true; },
        onActivity: ({ lastActivityAt, inFlightToolCount }) => {
          activeTurnEntry.lastActivityAt = activeState.lastActivityAt = lastActivityAt;
          activeState.runnerToolCount = inFlightToolCount;
        },
        isVoiceTurn,
        prompt: this._annotateTurnPrompt(turnPromptWithPacks, payload, githubContext, {
          directChat: directChat && !isProjectLeadTurn, azureScoped: copilotDirectChat && Boolean(azureConfigDir),
          githubScoped: copilotDirectChat && !isProjectLeadTurn && Boolean(githubConfigDir),
        }),
        ...(githubConfigDir ? { githubConfigDir } : {}),
        ...(azureConfigDir ? { azureConfigDir } : {}),
        ...(superMasterSystemPrompt ? { systemPrompt: superMasterSystemPrompt } : {}),
        attachments: downloaded,
        groupTimeline: payload.groupTimeline || null,
        model: payload.model,
        ...(payload.useHostDefaultModel === true ? { useHostDefaultModel: true } : {}),
        ...(payload.copilotAccount?.trim?.() ? { copilotAccount: payload.copilotAccount.trim() } : {}),
        ...(nativeContextEligible ? {
          nativeContextEligible, nativeContextSessionId: payload.nativeContextSessionId,
          nativeContextNeedsCheckpoint: payload.nativeContextNeedsCheckpoint,
        } : {}),
        sessionEpoch: Number(payload.sessionEpoch || 0),
        executionMode,
        ...(watchBatchReport ? { watchBatchReport: true } : {}),
        ...(isSuperMasterMain(payload) ? { isSuperMasterMain: true } : {}),
        ...(isReadonlySuperMasterContext(payload) ? { readonlySuperMaster: true } : {}),
        ...(activeState.nativeAutopilot ? { superMasterNativeAutopilot: true } : {}),
        ...(localEditPolicy ? { localEditPolicy } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        ...(fleetMode ? { fleetMode: true } : {}),
        autoApprove: executionMode === 'autopilot',
        member,
        workspaceDir,
        signal: abortController.signal,
        toolContext,
        hubTools: interactiveWrap ? hubTools.map(interactiveWrap.wrapTool) : hubTools,
        ...(interactiveWrap ? { interactiveWrap } : {}),
        sendPeerMessage: ({ targetSessionId, text: peerText, replyToMessageId = '' }) => {
          const cleanTarget = String(targetSessionId || '').trim();
          const effectiveReplyTo = replyToMessageId
            || (payload.isPeerMessage
              && payload.peerMessageMeta
              && payload.peerMessageMeta.fromSessionId === cleanTarget
              ? (payload.peerMessageMeta.peerMessageId || '')
              : '');
          return this.sendPeerMessage({
            fromSessionId: sessionId,
            targetSessionId: cleanTarget,
            text: peerText,
            replyToMessageId: effectiveReplyTo,
          });
        },
        readRoomMessagePage: (opts = {}) =>
          this.readRoomMessagePage({ sessionId, participantId, ...opts }),
        readRoomArtifactPage: (opts = {}) =>
          this.readRoomArtifactPage({ sessionId, ...opts }),
        readRoomMessageFull: (opts = {}) =>
          this.readRoomMessageFull({ sessionId, participantId, ...opts }),
        onDelta: (chunk) => {
          touchActivity();
          const chunkLen = String(chunk || '').length;
          if (firstDeltaAt === null && chunkLen > 0) firstDeltaAt = Date.now();
          turnTrace.recordDelta(chunkLen);
          fullText += chunk;
          activeState.text = fullText;
          activeState.textEpoch = textEpoch;
          batcher.push(chunk);
        },
        onReset: ({ archivedText } = {}) => {
          touchActivity();
          batcher.clear();
          fullText = '';
          activeState.text = '';
          activeState.textEpoch = ++textEpoch;
          activeState.archivedText = typeof archivedText === 'string' ? boundArchivedText(archivedText) : archivedText;
          if (!activeState.suppressStreamPublish) {
            this.publishToSession(sessionId, 'turn.delta', turnId, {
              delta: '',
              textEpoch,
              textEnd: 0,
              ...(activeState.archivedText !== undefined ? { archivedText: activeState.archivedText } : {}),
              ...(participantId ? { participantId } : {}),
            });
          }
        },
        onTool: (label, lifecycle) => {
          if (firstDeltaAt === null && (lifecycle?.phase === 'start' || label === '正在深度思考…')) firstDeltaAt = Date.now();
          emitTool(label, lifecycle);
        },
        ...(projectId ? { projectId } : {}), hostId: this.hostId, onWorkflowUpdate: (p) => this.reportWorkflowUpdate(p),
        runawayGuard,
        onSubagentEvent: (event) => { observeRearviewSubagentEvent(rearviewChain, event); recordSubagentToolTrace(subagentToolTrace, event); return runawayGuard.observeSubagentEvent(event); },
        ...((copilotDirectChat || (this.capabilities?.supportsQuestions === true && !payload.isRoom && !payload.isSuperMaster)) && !activeState.suppressStreamPublish && executionMode !== 'no_tools' ? {
          onQuestion: (request) => this._requestCopilotQuestion(request, {
            sessionId, participantId, turnId, signal: abortController.signal,
          }),
        } : {}),
        onMcpStatus: (statusPayload) => {
          touchActivity();
          this.emitMcpStatus(sessionId, turnId, statusPayload);
        },
        onApproval: async ({ toolName, summary }) => {
          touchActivity();
          const outcome = await this.requestWebApproval({
            sessionId,
            participantId,
            turnId,
            member,
            toolName,
            summary,
            executionMode,
            localEditPolicy,
            signal: abortController.signal,
          });
          touchActivity();
          return outcome;
        },
      });

      activeState.closing = true;
      interactiveWrap?.stop();
      const runnerCompletedAt = Date.now();
      const deliveryEvidence = prReadyTool?.finish();
      if (result && result.externalSessionId) dshSessionId = String(result.externalSessionId);
      batcher.dispose();
      if (activeTurnEntry.reaped || activeState.interrupted) {
        rearviewChain?.markWaypoint('cancel', '?');
        rearviewChain?.close('?');
        return;
      }
      if (activeState.runawayBreachError) {
        if (result?.text && !fullText) fullText = result.text;
        throw activeState.runawayBreachError;
      }
      if (abortController.signal.aborted) throw new Error('Turn cancelled before completion.');
      activeState.providerCompleted = true;
      rearviewChain?.markWaypoint('provider', '✓');
      touchActivity();
      const runnerText = result?.text || fullText;
      const handoffStatus = interactiveWrap?.formatHandoffStatus(runnerText);
      const finalText = [
        runnerText || (interactiveWrap?.requested ? '未取得可确认的调查结论。' : '(已完成)'),
        handoffStatus,
      ].filter(Boolean).join('\n\n');
      const explicitAttachments = isRelayOnly ? [] : (Array.isArray(result && result.attachments) ? result.attachments : []);
      // Ordinary 1:1 direct chat skips recursive workspace deliverable scans to match native CLI
      // latency; explicit result.attachments and Markdown file links are still extracted below.
      const allowLocalDeliverables = this.workspaceMode === 'local' && !isRelayOnly;
      const shouldScanWorkspaceDeliverables = allowLocalDeliverables && !ordinaryDirectChat
        && (mayProduceFiles || [...observedToolIds.values()].includes(false));
      // Tool progress can arrive after a fast write; use the runner start time, not the event time.
      const newlyGenerated = shouldScanWorkspaceDeliverables
        ? collectNewDeliverables(workspaceDir, null, { changedSince: runnerStartedAt })
        : [];
      const referencedFiles = allowLocalDeliverables ? extractReferencedDeliverables(finalText, workspaceDir) : [];
      const seenPaths = new Set(newlyGenerated.map((f) => f.localPath));
      const generatedFiles = [...newlyGenerated];
      for (const refFile of referencedFiles) {
        if (!seenPaths.has(refFile.localPath)) {
          seenPaths.add(refFile.localPath);
          generatedFiles.push(refFile);
        }
      }
      let uploadedDeliverables = [];
      if (allowLocalDeliverables && generatedFiles.length > 0 && member && member.memberId) {
        emitTool(`正在回传 ${generatedFiles.length} 个生成的文件到网页…`);
        uploadedDeliverables = await uploadDeliverables({
          files: generatedFiles,
          memberId: member.memberId,
          hubUrl: this.hubUrl,
          authHeaders: {
            'X-Hub-Host-Token': this.hostToken,
            'X-Hub-Host-Id': this.hostId,
          },
          protocolVersion: this.negotiatedProtocol,
          fetchImpl: this.fetchImpl,
          logger: this.logger,
        });
      }
      const outputAttachments = mergeUniqueAttachments(explicitAttachments, toolOutputAttachments, uploadedDeliverables);
      if (outputAttachments.length > 0) rearviewChain?.markWaypoint('attachment', '✓');
      const effectiveExternalSessionId = (result && result.externalSessionId)
        ? String(result.externalSessionId)
        : (dshSessionId || '');
      const confirmedModel = String((result && result.effectiveModel) || '').slice(0, 80);
      const requestedModel = String(payload.model || '').slice(0, 80);
      const modelConfirmed = Boolean(confirmedModel && (!result || result.modelConfirmed !== false));

      const steeredTurnIds = [...activeState.steeredTurnIds].slice(0, 10);
      const durationMs = Math.max(0, Date.now() - (activeState.startedAt || Date.now()));
      const rawTel = (result && result.telemetry && typeof result.telemetry === 'object') ? result.telemetry : null;
      const mergedDelegatedEffort = (() => {
        const fromRunner = String(rawTel?.delegatedMaxEffort || '').trim().toLowerCase();
        if (effortRank[fromRunner] && (!delegatedMaxEffort || effortRank[fromRunner] > effortRank[delegatedMaxEffort])) {
          return fromRunner;
        }
        return delegatedMaxEffort || null;
      })();
      const fallbackTtftMs = firstDeltaAt === null
        ? null
        : Math.max(0, Math.round(firstDeltaAt - (activeState.startedAt || startedAt)));
      const toolTrace = activeState.trace.summary();
      const { toolFailures: tracedFailures, ...executionTelemetry } = activeState.trace.telemetry();
      const toolFailures = Math.max(tracedFailures, Math.round(Number.isFinite(rawTel?.toolFailures) ? rawTel.toolFailures : 0));
      const directToolOnly = !payload.isRoom && !isSuperMasterTurn && !interactiveWrap?.requested
        && !handoffStatus && !String(runnerText || '').trim() && !outputAttachments.length && toolTrace.totalCount > 0;
      const completionText = directToolOnly ? '' : finalText;
      const turnTelemetry = enrichTurnTelemetry({
        baseTelemetry: {
          ttftMs: rawTel && Number.isFinite(rawTel.ttftMs) ? Math.max(0, Math.round(rawTel.ttftMs)) : fallbackTtftMs,
          durationMs: rawTel && Number.isFinite(rawTel.durationMs) ? Math.max(0, Math.round(rawTel.durationMs)) : durationMs,
          prepareMs,
          ...(rawTel && Number.isFinite(rawTel.clientStartMs) ? { clientStartMs: Math.max(0, Math.round(rawTel.clientStartMs)) } : {}),
          ...(rawTel && Number.isFinite(rawTel.sessionOpenMs) ? { sessionOpenMs: Math.max(0, Math.round(rawTel.sessionOpenMs)) } : {}),
          ...(typeof rawTel?.clientReused === 'boolean' ? { clientReused: rawTel.clientReused } : {}),
          ...(typeof rawTel?.sessionReused === 'boolean' ? { sessionReused: rawTel.sessionReused } : {}),
          ...(toolTrace.traceIncomplete ? {} : { toolCalls: toolTrace.totalCount }),
          toolFailures,
          ...(executionTelemetry.toolBreakdown.length ? {
            ...executionTelemetry,
            actionableToolFailures: executionTelemetry.actionableToolFailures + toolFailures - tracedFailures,
            toolBreakdownTruncated: executionTelemetry.toolBreakdownTruncated || toolTrace.traceIncomplete || toolFailures > tracedFailures,
          } : {}),
          ...buildReplyProvenanceTelemetry({ reasoningEffort, rawTel, result, isRoom: payload.isRoom, sameText: completionText === runnerText }),
          effortFallback: Boolean(rawTel && rawTel.effortFallback),
          ...(rawTel && rawTel.requestedAgentMode ? { requestedAgentMode: rawTel.requestedAgentMode } : {}),
          ...(rawTel && rawTel.effectiveAgentMode ? { effectiveAgentMode: rawTel.effectiveAgentMode } : {}),
          ...(rawTel && rawTel.agentModeFallback === true ? { agentModeFallback: true } : {}),
          ...(rawTel?.copilotAccount?.trim?.() ? { copilotAccount: rawTel.copilotAccount.trim() } : {}),
          ...(mergedDelegatedEffort ? { delegatedMaxEffort: mergedDelegatedEffort } : {}),
          ...buildTurnStepTelemetry(runawayGuard, subagentToolTrace),
          ...toolContext.metrics,
          ...interactiveTelemetry(Math.max(0, runnerCompletedAt - startedAt)),
        },
        result, rawTel, adapterType: this.adapterType, adapterVersion: this.version,
        finishReason: 'completed', runawaySnap: runawayGuard?.snapshot(),
      });
      const confirmedReadMessageIds = Array.isArray(timelineHydration.confirmedReadMessageIds)
        ? timelineHydration.confirmedReadMessageIds
        : [];
      if (result && result.deliveryLifecycle) {
        const items = Array.isArray(result.deliveryLifecycle) ? result.deliveryLifecycle : [result.deliveryLifecycle];
        for (const item of items) deliveryLifecycleTracker.observe(item);
      }
      const deliveryFields = deliveryLifecycleTracker.buildTerminalDeliveryFields();
      const waiting = deliveryFields.deliveryState === 'in_flight';
      await this._completeTurnOutput({
        sessionId, turnId, payload, result, completionText, outputAttachments, durationMs, toolTrace,
        turnTelemetry, steeredTurnIds, participantId, effectiveExternalSessionId, confirmedModel,
        requestedModel, modelConfirmed, directToolOnly, activeState, deliveryBinding, deliveryEvidence,
        deliveryFields, waiting, waitPersistOptions, recordedTriageDecision, confirmedReadMessageIds,
        nativeContextEligible, directChat, watchBatchReport,
        isSuperMasterMainTurn: isSuperMasterMain(payload),
        mainWorkOrderReceiptFields, turnTrace,
      });
    } catch (err) {
      activeState.closing = true;
      interactiveWrap?.stop();
      batcher.dispose();
      if (activeTurnEntry.reaped || activeState.interrupted) {
        rearviewChain?.markWaypoint('cancel', '?');
        rearviewChain?.close('?');
        if (isRelayOnly) void emitTurnTelemetryBeacon(this, { sessionId, turnId, storageMode: 'relay', modelRequested: payload.model, finishReason: 'stopped', durationMs: Math.max(0, Date.now() - startedAt), toolTrace: activeState.trace.summary() });
        return;
      }
      const runawayBreach = activeState.runawayBreach || err?.runawayBreach || null;
      const msg = runawayBreach?.label || (err && err.message ? err.message : '执行失败');
      const partialText = String((err && err.partialText) || fullText || (activeState && activeState.text) || '').trim();
      const effectiveExternalSessionId = String((err && err.externalSessionId) || dshSessionId || '').trim();
      const timedOut = runawayBreach ? false : Boolean(err && err.timedOut);
      const finishReason = timedOut ? 'timed_out' : (abortController.signal.aborted && !runawayBreach ? 'stopped' : 'failed');
      if (finishReason === 'stopped') {
        rearviewChain?.markWaypoint('cancel', '✓');
        rearviewChain?.close('?');
      } else {
        if (!activeState.providerCompleted) rearviewChain?.markWaypoint('provider', '!');
        rearviewChain?.close('!');
      }
      const durationMs = Math.max(0, Date.now() - startedAt);
      const baseTurnTelemetry = interactiveTelemetry(durationMs);
      const stepTelemetry = buildTurnStepTelemetry(runawayGuard, subagentToolTrace);
      if (Object.values(toolContext.metrics).some(Boolean)) Object.assign(stepTelemetry, toolContext.metrics);
      const hasFailBase = Boolean(baseTurnTelemetry || Object.keys(stepTelemetry).length || err?.telemetry);
      const turnTelemetry = hasFailBase
        ? enrichTurnTelemetry({ baseTelemetry: { ...(baseTurnTelemetry || {}), ...stepTelemetry }, result: err, rawTel: err?.telemetry, adapterType: this.adapterType, adapterVersion: this.version, finishReason, runawaySnap: runawayGuard?.snapshot() })
        : undefined;
      const telemetryToolCalls = err && err.telemetry && Number.isFinite(Number(err.telemetry.toolCalls))
        ? Number(err.telemetry.toolCalls)
        : 0;
      const steeredTurnIds = [...activeState.steeredTurnIds].slice(0, 10);
      const zeroSideEffect = Boolean(!runawayBreach && err && err.zeroSideEffect === true && !partialText && telemetryToolCalls === 0
        && steeredTurnIds.length === 0);
      const failurePhase = zeroSideEffect && err && err.failurePhase === 'pre_start'
        ? 'pre_start'
        : (err && ['pre_start', 'mid_turn', 'orphan', 'native_context'].includes(err.failurePhase) ? err.failurePhase : 'mid_turn');
      const failure = { timedOut, durationMs, failurePhase, zeroSideEffect };
      turnTrace.finish({ status: 'failed', ...failure, errorCode: runawayBreach?.code || err?.code });
      const authRequired = resolveTurnAuthRequired(err, msg);
      if (authRequired && activeState.githubProfileId && activeState.githubProfileId !== 'default') {
        void this._publishGitHubTurnAuthStatus({
          sessionId,
          turnId,
          profileId: activeState.githubProfileId,
          repo: activeState.githubRepo || '',
          force: true,
        });
      }
      const steeredOut = Boolean(activeState.steeredOut && abortController.signal.aborted && !runawayBreach && !payload.workOrderId);
      const supersededReason = steeredOut && activeState.supersededReason ? activeState.supersededReason : '';
      this.publishToSession(sessionId, 'turn.error', turnId, {
        message: steeredOut ? (supersededReason === 'continuation_merge' ? '已合并续说内容' : '已由新消息插队接管') : msg,
        ...failure,
        ...(steeredOut ? { steeredOut: true, ...(supersededReason ? { supersededReason } : {}) } : {}),
        ...(isRelayOnly ? { relayOnly: true } : {}),
        ...(runawayBreach ? { runawayAlert: runawayBreach } : {}),
        ...(authRequired ? { authRequired } : {}),
        ...(steeredTurnIds.length > 0 ? { steeredTurnIds } : {}),
        ...(turnTelemetry ? { turnTelemetry } : {}),
        ...(effectiveExternalSessionId ? { externalSessionId: effectiveExternalSessionId } : {}),
        ...(participantId ? { participantId } : {}),
      });
      if (payload.reportFailureToHub && !isRelayOnly && steeredOut) {
        await this._persistMessageWithRetry(sessionId, { turnId, role: 'system', status: 'superseded', steeredOut: true, ...(steeredTurnIds.length > 0 ? { steeredTurnIds } : {}), ...(participantId ? { participantId: String(participantId).slice(0, 80) } : {}) }, { maxAttempts: 2, baseDelayMs: 300 }).catch(() => {});
      } else if (payload.reportFailureToHub && !isRelayOnly) {
        await this._reportTurnFailure(sessionId, turnId, msg, payload.model || '', participantId, {
          partialText, externalSessionId: effectiveExternalSessionId, ...failure, steeredTurnIds, authRequired,
          errorKind: runawayBreach?.code || err?.code || '',
          handoffStatus: interactiveWrap?.handoffStatus, turnTelemetry, deliveryBinding,
          ...nativeContextReceiptFields(nativeContextEligible, { nativeCompaction: err?.nativeCompaction }),
        });
      } else {
        void emitTurnTelemetryBeacon(this, {
          sessionId, turnId, storageMode: isRelayOnly ? 'relay' : 'cloud', modelRequested: payload.model,
          finishReason, errorKind: runawayBreach?.code || err?.code || failurePhase, durationMs,
          turnTelemetry: turnTelemetry || enrichTurnTelemetry({ baseTelemetry: {}, result: err, rawTel: err?.telemetry, adapterType: this.adapterType, adapterVersion: this.version, finishReason, runawaySnap: runawayGuard?.snapshot() }),
          toolTrace: activeState.trace.summary(),
        });
      }
    } finally {
      toolContext.spill?.close();
      for (const pending of this.pendingQuestions.values()) {
        if (pending.sessionId === sessionId && pending.turnId === turnId) {
          pending.reject(new Error('Turn ended before the user answered.'));
        }
      }
      this.activeTurns.delete(turnId);
      if (resolveSettled) resolveSettled();
    }
  }
}

// Domain methods share the bridge instance without importing it. Keep class-method
// descriptors and the existing receiver (including adapter and test overrides).
for (const methods of [
  transportMethods,
  superMasterMethods,
  hostActionMethods,
  workspaceMethods,
  relayMethods,
  workflowBridgeMethods,
  mcpBridgeMethods,
  peerAndMasterMethods,
]) {
  for (const [name, value] of Object.entries(methods)) {
    Object.defineProperty(WebAgentHubBridge.prototype, name, { value, writable: true, configurable: true });
  }
}

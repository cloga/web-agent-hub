import crypto from 'node:crypto';
import { WebAgentHubBridge, buildPeerMessagePrompt } from '../../shared/bridge.mjs';
import { resolveAdapterRelayOnly } from '../../shared/bridge/relay.mjs';
import { createTurnRuntimeMetrics, extractDshUsage, normalizeTokenUsage } from '../../shared/bridge/telemetry.mjs';
import { withAbortSignal } from '../../shared/abortable.mjs';
import { createReadonlyToolExecutor } from '../../shared/readonlyToolExecutor.mjs';
import { defaultManagedReposRoot, inspectGitWorkspace, mapWithConcurrency, mergeManagedWorkspacesIntoTree } from '../../shared/gitRepo.mjs';
import { SleepInhibitor, shouldPreventSleep } from '../../shared/sleepInhibitor.mjs';
import { GITHUB_USER_ENV_KEYS, mergeWindowsUserEnv } from '../../shared/winEnv.mjs';
import { formatHubToolError } from '../../shared/interactive-wrap.mjs';
import { fingerprintRunawayArgs, fingerprintRunawayOutcome, hasRunawayOutcome } from '../../shared/runawayGuard.mjs';
import { guardDshToolResult, isStackChanVoicePrompt, resolveToolGuardConfig } from '../../shared/toolGuards.mjs';
import { classifyToolFailure } from '../../shared/tool-telemetry.mjs';
import { installCopilotToolSchemaSanitizer } from './copilotToolSchema.mjs';
import { createDshControlPlaneInfo } from './controlPlane.mjs';
import { resolveWorkspaceMainDirectory } from './workspaceEnv.mjs';
import { resolveDshAgentTeamDirective, stripTeamSlashPrefix } from './agentTeam.mjs';
import { stripSystemInjections as stripSharedSystemInjections } from '../../shared/hostTaskContext.mjs';
import { evaluateDshHostActionApproval, isApprovalOrBoundaryQuestion, resolveDshPermissionPolicy, UNATTENDED_AUTOPILOT_QUESTION_REJECTION } from './dshPolicy.mjs';
import { isAdoMcpTool, isBuiltinReadTool, isReadonlyDiagnosticTool, isRestrictedToolMode, isToolAllowedUnderLocalEditPolicy, isTurnLifecycleToolName, isTurnReadonlyDiagnostic, SUPER_MASTER_PROJECT_TOOLS, toolPolicyPrompt } from '../../shared/policy.mjs';
import { applyDshAgentModelSelection, openDshAgentWithEffortFallback, runDshTurnWithEffortFallback } from './dshReasoningFallback.mjs';
import { buildDshAttachmentBlocks, deliverDshSteer } from './promptBlocks.mjs';
import { createHubToolRegistry, resolveAgentToolsService } from './hubToolRegistry.mjs';
import { disposeAgentHandles, getLegacyHandleOwner, trackPersistentOpen } from './agentHandles.mjs';
import { createDshSubagentCatalogCache, createDshSubagentObserver } from './subagentProgress.mjs';
import { createUnsupportedWorkflowResumeError } from '../../shared/workflow.mjs';

export const RUNTIME_VERSION = '0.2.152';

// DSH's scoped tool guards only identify tools by name, not as Copilot built-ins.
const isDshReadonlyTool = (name) => !isTurnLifecycleToolName(name) && isToolAllowedUnderLocalEditPolicy(name, 'readonly');

export function toDshSessionId(hubSessionId) {
  const hash = crypto.createHash('sha256').update(String(hubSessionId || '')).digest('hex').slice(0, 32);
  return `hub-${hash}`;
}

export function createUserPromptMessage(text, extraBlocks = []) {
  const blocks = [Object.freeze({ type: 'text', text: String(text || '') })];
  for (const b of extraBlocks || []) {
    if (b && typeof b === 'object') blocks.push(Object.freeze(b));
  }
  return Object.freeze({
    id: crypto.randomUUID(),
    role: 'user',
    content: Object.freeze(blocks),
    source: Object.freeze({ kind: 'user' }),
  });
}

function resolveAgentSessionId(agent, fallback) {
  return (agent && agent.session && agent.session.id) || (agent && agent.id) || fallback;
}

function formatApprovalReason(req) {
  if (!req || typeof req !== 'object') return '';
  if (req.reason) return String(req.reason);
  if (req.displayReason && typeof req.displayReason === 'object') {
    return String(req.displayReason.zh || req.displayReason['zh-CN'] || req.displayReason.en || '');
  }
  return String(req.summary || req.description || '');
}

export function stripSystemInjections(text) {
  return stripSharedSystemInjections(text, { stripHostContext: true });
}

function isHumanUserMessage(data) {
  if (!data || typeof data !== 'object') return false;
  const kind = data.source && typeof data.source === 'object' ? String(data.source.kind || '') : '';
  if (kind && kind !== 'user' && kind !== 'im') {
    return false;
  }
  return true;
}

function extractTextBlocks(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
    .trim();
}

export async function readDshSessionHistory(ctx, dshSessionId, limit = 60) {
  if (!ctx || !dshSessionId) return [];
  const getService = (key) => (typeof ctx.get === 'function' ? ctx.get(key) : undefined) || ctx[key];
  const persistence = getService('sessionPersistence');
  if (!persistence || typeof persistence.open !== 'function') return [];
  let reader = null;
  try {
    reader = await persistence.open(String(dshSessionId), 'read');
    const result = await reader.read();
    const events = (result && Array.isArray(result.events)) ? result.events : [];
    const out = [];
    for (const ev of events) {
      if (!ev || !ev.data) continue;
      if (ev.type === 'user/message') {
        if (!isHumanUserMessage(ev.data)) continue;
        const text = stripSystemInjections(extractTextBlocks(ev.data.content));
        if (text) {
          out.push({
            messageId: String(ev.data.id || `u_${out.length}`),
            role: 'user',
            content: text,
            hostTaskContextChecked: true,
            createdAt: ev.time ? new Date(ev.time).toISOString() : '',
          });
        }
      } else if (ev.type === 'assistant/message') {
        const msg = ev.data.message || ev.data;
        const text = extractTextBlocks(msg && msg.content);
        if (text) {
          out.push({
            messageId: String((msg && msg.id) || `a_${out.length}`),
            role: 'assistant',
            content: text,
            createdAt: ev.time ? new Date(ev.time).toISOString() : '',
          });
        }
      }
    }
    return out.slice(-limit);
  } catch {
    return [];
  } finally {
    if (reader && typeof reader.close === 'function') {
      await reader.close().catch(() => {});
    }
  }
}

function normalizeIsoTime(val) {
  if (val === null || val === undefined || val === '') return '';
  if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
    return new Date(val).toISOString();
  }
  const s = String(val).trim();
  if (!s) return '';
  if (/^\d{10,16}$/.test(s)) {
    const n = Number(s);
    if (Number.isFinite(n) && n > 0) return new Date(n).toISOString();
  }
  const parsed = Date.parse(s);
  return Number.isFinite(parsed) && parsed > 0 ? new Date(parsed).toISOString() : '';
}

const coldSessionMetaCache = new Map(); // sessionId -> { revision, title, updatedAt }

export function collectWorkspaceTree(ctx, {
  maxWorkspaces = 20,
  maxSessionsPerWorkspace = 15,
  managedReposRoot = '',
  inspectGit = inspectGitWorkspace,
} = {}) {
  if (!ctx || typeof ctx !== 'object') return Promise.resolve([]);
  const getService = (key) => (typeof ctx.get === 'function' ? ctx.get(key) : undefined) || ctx[key];
  const wsRegistry = getService('workspaceRegistry');
  const persistence = getService('sessionPersistence');
  const projections = getService('sessionProjections');
  const sessionsSvc = getService('sessions');

  async function readColdLogMeta(sid, revision) {
    const revKey = String(revision || '');
    const cached = coldSessionMetaCache.get(sid);
    if (cached && cached.revision === revKey) {
      return { title: cached.title, updatedAt: cached.updatedAt };
    }
    if (!persistence || typeof persistence.open !== 'function') {
      return { title: '', updatedAt: '' };
    }
    let reader = null;
    try {
      reader = await persistence.open(String(sid), 'read');
      const result = await reader.read();
      const events = (result && Array.isArray(result.events)) ? result.events : [];
      let title = '';
      let firstUserText = '';
      let lastTime = 0;
      for (const ev of events) {
        if (!ev) continue;
        if (typeof ev.time === 'number' && ev.time > lastTime) lastTime = ev.time;
        if (ev.type === 'session/title' && ev.data && typeof ev.data.title === 'string' && ev.data.title.trim()) {
          title = ev.data.title.trim();
        } else if (!firstUserText && ev.type === 'user/message' && ev.data) {
          const text = extractTextBlocks(ev.data.content).replace(/\s+/g, ' ').trim();
          if (text) firstUserText = text.slice(0, 36);
        }
      }
      const resolved = {
        revision: revKey,
        title: (title || firstUserText || '').slice(0, 80),
        updatedAt: lastTime > 0 ? new Date(lastTime).toISOString() : '',
      };
      coldSessionMetaCache.set(sid, resolved);
      if (coldSessionMetaCache.size > 500) {
        const oldestKey = coldSessionMetaCache.keys().next().value;
        if (oldestKey !== undefined) coldSessionMetaCache.delete(oldestKey);
      }
      return { title: resolved.title, updatedAt: resolved.updatedAt };
    } catch {
      return { title: '', updatedAt: '' };
    } finally {
      if (reader && typeof reader.close === 'function') {
        await reader.close().catch(() => {});
      }
    }
  }

  async function readSessionMeta(sid, header, revision, fallbackUpdatedAt = '') {
    let title = '';
    let updatedAt = '';
    if (projections) {
      try {
        const live = sessionsSvc && typeof sessionsSvc.get === 'function' ? sessionsSvc.get(sid) : undefined;
        let snap = null;
        if (live && typeof projections.getProjections === 'function') {
          const res = projections.getProjections(live, ['title', 'sessionListMetadata']);
          if (res && !('error' in res)) snap = res;
        } else if (header && typeof projections.getProjectionsFromCache === 'function') {
          snap = projections.getProjectionsFromCache(header, ['title', 'sessionListMetadata'])
            || projections.getProjectionsFromCache(header, ['title'], { acceptLowerFormatVersion: true });
        }
        const vals = snap && snap.values ? snap.values : null;
        if (vals) {
          const titleVal = vals.title;
          if (typeof titleVal === 'string' && titleVal.trim()) title = titleVal.trim();
          else if (titleVal && typeof titleVal.title === 'string' && titleVal.title.trim()) title = titleVal.title.trim();

          const metaVal = vals.sessionListMetadata;
          const ts = (metaVal && typeof metaVal.lastPromptAt === 'number' && metaVal.lastPromptAt > 0)
            ? metaVal.lastPromptAt
            : (titleVal && typeof titleVal.updatedAt === 'number' && titleVal.updatedAt > 0 ? titleVal.updatedAt : 0);
          if (ts > 0) updatedAt = new Date(ts).toISOString();
        }
      } catch {}
    }
    if (!title && header) {
      title = String(header.title || (header.meta && header.meta.title) || '').trim();
    }
    if (!title || !updatedAt) {
      const fromLog = await readColdLogMeta(String(sid), revision);
      if (!title && fromLog.title) title = fromLog.title;
      if (!updatedAt && fromLog.updatedAt) updatedAt = fromLog.updatedAt;
    }
    if (!updatedAt) {
      updatedAt = normalizeIsoTime(header && (header.updatedAt || header.createdAt))
        || normalizeIsoTime(fallbackUpdatedAt);
    }
    return {
      sessionId: String(sid),
      title: (title || '未命名').slice(0, 80),
      updatedAt,
    };
  }

  return Promise.resolve().then(async () => {
    const snapshots = persistence && typeof persistence.list === 'function'
      ? await persistence.list().catch(() => [])
      : [];
    const snapById = new Map();
    for (const snap of snapshots || []) {
      const h = snap && snap.header;
      if (h && h.id) snapById.set(String(h.id), snap);
    }

    const archived = new Set(
      wsRegistry && wsRegistry.archivedSessionIds
        ? Array.from(wsRegistry.archivedSessionIds, String)
        : [],
    );

    const assignedSessionIds = new Set();
    const workspaces = [];

    const rawWorkspaces = wsRegistry && typeof wsRegistry.list === 'function'
      ? wsRegistry.list()
      : [];

    for (const ws of (rawWorkspaces || []).slice(0, maxWorkspaces)) {
      if (!ws || !ws.id) continue;
      const wsSessions = [];
      const rawList = Array.isArray(ws.sessionIds)
        ? ws.sessionIds
        : (Array.isArray(ws.sessions) ? ws.sessions : []);
      for (const entry of rawList) {
        const sid = typeof entry === 'string' ? entry : (entry && entry.id);
        if (!sid || archived.has(String(sid))) continue;
        assignedSessionIds.add(String(sid));
        const snap = snapById.get(String(sid));
        const header = (typeof entry === 'object' && entry) || (snap && snap.header) || null;
        if (header && header.origin === 'subagent') continue;
        wsSessions.push(await readSessionMeta(sid, header, snap && snap.revision, ws.updatedAt || ''));
        if (wsSessions.length >= maxSessionsPerWorkspace) break;
      }
      const wsPath = resolveWorkspaceMainDirectory(wsRegistry, ws).slice(0, 260);
      workspaces.push({
        workspaceId: String(ws.id),
        title: String(ws.title || wsPath || '工作区').slice(0, 60),
        path: wsPath,
        sessions: wsSessions,
      });
    }

    if (typeof inspectGit === 'function') {
      await mapWithConcurrency(workspaces, 4, async (ws) => {
        if (!ws.path) return;
        const git = await inspectGit(ws.path);
        if (git) ws.git = git;
      });
    }

    const mergedWorkspaces = managedReposRoot
      ? await mergeManagedWorkspacesIntoTree(workspaces, {
        managedRoot: managedReposRoot,
        maxWorkspaces: Math.max(1, maxWorkspaces - 1),
      })
      : workspaces;

    function estimateSortTime(sid, header) {
      if (projections) {
        try {
          const live = sessionsSvc && typeof sessionsSvc.get === 'function' ? sessionsSvc.get(sid) : undefined;
          let snap = null;
          if (live && typeof projections.getProjections === 'function') {
            const res = projections.getProjections(live, ['title', 'sessionListMetadata']);
            if (res && !('error' in res)) snap = res;
          } else if (header && typeof projections.getProjectionsFromCache === 'function') {
            snap = projections.getProjectionsFromCache(header, ['title', 'sessionListMetadata'])
              || projections.getProjectionsFromCache(header, ['title'], { acceptLowerFormatVersion: true });
          }
          const vals = snap && snap.values ? snap.values : null;
          if (vals) {
            const metaVal = vals.sessionListMetadata;
            if (metaVal && typeof metaVal.lastPromptAt === 'number' && metaVal.lastPromptAt > 0) {
              return new Date(metaVal.lastPromptAt).toISOString();
            }
            const titleVal = vals.title;
            if (titleVal && typeof titleVal.updatedAt === 'number' && titleVal.updatedAt > 0) {
              return new Date(titleVal.updatedAt).toISOString();
            }
          }
        } catch {}
      }
      return normalizeIsoTime(header && (header.updatedAt || header.createdAt)) || '';
    }

    const ungroupedCandidates = [];
    for (const [sid, snap] of snapById.entries()) {
      if (assignedSessionIds.has(sid) || archived.has(sid)) continue;
      const header = snap && snap.header;
      if (header && header.origin === 'subagent') continue;
      ungroupedCandidates.push({
        sid,
        snap,
        header,
        sortTime: estimateSortTime(sid, header),
      });
    }
    ungroupedCandidates.sort((a, b) => String(b.sortTime).localeCompare(String(a.sortTime)));
    const topUngrouped = ungroupedCandidates.slice(0, Math.max(maxSessionsPerWorkspace * 2, 30));
    const ungrouped = [];
    for (const item of topUngrouped) {
      ungrouped.push(await readSessionMeta(item.sid, item.header, item.snap && item.snap.revision, ''));
    }
    ungrouped.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    if (ungrouped.length > 0) {
      mergedWorkspaces.push({
        workspaceId: '__ungrouped__',
        title: '未分组',
        path: '',
        sessions: ungrouped.slice(0, maxSessionsPerWorkspace),
      });
    }

    return mergedWorkspaces;
  }).catch(() => []);
}

export function readDshDefaultModel(ctx) {
  if (!ctx || typeof ctx !== 'object') return '';
  const getService = (key) => (typeof ctx.get === 'function' ? ctx.get(key) : undefined) || ctx[key];
  const defaultModelSvc = getService('agentDefaultModel');
  try {
    const def = defaultModelSvc && typeof defaultModelSvc.currentSelection === 'function'
      ? defaultModelSvc.currentSelection()
      : null;
    const p = String(def?.provider || '').trim();
    const m = String(def?.model || '').trim();
    if (!m || m.toLowerCase() === 'auto') return '';
    return p ? `${p}/${m}` : m;
  } catch {
    return '';
  }
}

export async function collectAvailableModels(ctx, { maxModels = 50, contextLimits = null } = {}) {
  if (!ctx || typeof ctx !== 'object') return [];
  const getService = (key) => (typeof ctx.get === 'function' ? ctx.get(key) : undefined) || ctx[key];
  const llm = getService('llm');
  const defaultModelSvc = getService('agentDefaultModel');
  const out = [];
  const seen = new Set();

  const recordContextLimit = (provider, model, item) => {
    if (!(contextLimits instanceof Map) || !item || typeof item !== 'object') return;
    const raw = item.contextWindow ?? item.contextLimit ?? item.maxContextTokens ?? item.maxInputTokens ?? item.contextLength ?? item.tokenLimit;
    const num = Number(raw);
    if (!Number.isFinite(num) || num <= 0) return;
    const limit = Math.round(num);
    const p = String(provider || '').trim();
    const m = String(model || '').trim();
    if (p && m) contextLimits.set(`${p}/${m}`, limit);
    if (m && !contextLimits.has(m)) contextLimits.set(m, limit);
  };

  const add = (provider, model, item = null) => {
    const p = String(provider || '').trim();
    const m = String(model || '').trim();
    if (!m) return;
    recordContextLimit(p, m, item);
    const key = p ? `${p}/${m}` : m;
    if (seen.has(key) || out.length >= maxModels) return;
    seen.add(key);
    out.push(key);
  };

  try {
    const def = defaultModelSvc && typeof defaultModelSvc.currentSelection === 'function'
      ? defaultModelSvc.currentSelection()
      : null;
    if (def && def.model) add(def.provider, def.model, def);
  } catch {}

  if (llm && typeof llm.listProviders === 'function' && typeof llm.listModels === 'function') {
    try {
      const providers = llm.listProviders() || [];
      for (const info of providers) {
        const pid = typeof info === 'string' ? info : (info && (info.provider || info.id || info.name));
        if (!pid) continue;
        const models = await Promise.resolve(llm.listModels(pid)).catch(() => []);
        for (const item of models || []) {
          const mid = typeof item === 'string' ? item : (item && (item.id || item.model || item.name));
          if (mid) add(pid, mid, item);
          if (out.length >= maxModels) break;
        }
        if (out.length >= maxModels) break;
      }
    } catch {}
  }
  return out;
}

const VALID_REASONING_EFFORTS = new Set(['none', 'low', 'medium', 'high', 'xhigh', 'max']);

export function normalizeReasoningEffort(raw) {
  const value = String(raw || '').trim().toLowerCase();
  return VALID_REASONING_EFFORTS.has(value) ? value : '';
}

export { resolveDshPermissionPolicy, isApprovalOrBoundaryQuestion };

function parseModelSelection(requestedModel, fallbackSelection, requestedReasoningEffort = '') {
  const raw = String(requestedModel || '').trim();
  const effort = normalizeReasoningEffort(requestedReasoningEffort);
  const attachEffort = (selection) => {
    if (!selection) return undefined;
    return effort ? { ...selection, reasoningEffort: effort } : selection;
  };
  if (!raw) {
    if (effort && fallbackSelection && fallbackSelection.provider && fallbackSelection.model) {
      return {
        provider: fallbackSelection.provider,
        model: fallbackSelection.model,
        reasoningEffort: effort,
      };
    }
    return fallbackSelection || undefined;
  }
  const slash = raw.indexOf('/');
  if (slash > 0) {
    return attachEffort({
      provider: raw.slice(0, slash),
      model: raw.slice(slash + 1),
    });
  }
  return attachEffort({
    ...(fallbackSelection && fallbackSelection.provider ? { provider: fallbackSelection.provider } : {}),
    model: raw,
  });
}

export function createCordisRunner(ctx, { modelContextLimits = null, sharedHandles } = {}) {
  const handles = sharedHandles instanceof Map ? sharedHandles : new Map(); // dshSessionId -> AgentHandle
  const activeByDshSession = new Map(); // dshSessionId -> { sessionId, turnId, member }
  const activeByQueueKey = new Map(); // queueKey -> { agent, signal, isSuperMasterAsk }
  const hubToolRegistry = createHubToolRegistry({
    ctx,
    activeByDshSession,
    isReadonlyDiagnosticTool,
    isRestrictedToolMode,
    isDshReadonlyTool,
    formatHubToolError,
  });
  const appliedPermissions = new Map();
  const subagentCatalogCache = createDshSubagentCatalogCache();
  const asksLifetime = new AbortController();
  const activeAsks = new Set();
  const openingAgents = new Set();
  const releaseCopilotSchemaHook = installCopilotToolSchemaSanitizer(ctx);

  const unsubDisposed = ctx.on('agent/disposed', ({ agent } = {}) => {
    const id = resolveAgentSessionId(agent);
    if (!id) return;
    const handle = handles.get(id);
    if (handle && handle.agent !== agent) return; // Late event for a replaced agent.
    if (handle) handles.delete(id);
    hubToolRegistry.disposeSession(id, { agent, disposeTracked: false });
    appliedPermissions.delete(id);
  });

  async function attachSessionToWorkspace(dshSessionId, workspaceDir) {
    if (!dshSessionId || !workspaceDir) return;
    const getService = (key) => (typeof ctx.get === 'function' ? ctx.get(key) : undefined) || ctx[key];
    const wsRegistry = getService('workspaceRegistry');
    if (!wsRegistry) return;
    try {
      let ws = typeof wsRegistry.resolveByPath === 'function'
        ? await wsRegistry.resolveByPath(workspaceDir)
        : null;
      if (!ws && typeof wsRegistry.create === 'function') {
        ws = await wsRegistry.create(workspaceDir);
      }
      if (ws && typeof ws.attachSession === 'function') {
        await ws.attachSession(dshSessionId);
      }
    } catch {
      // Best-effort: workspace may already contain this session or path may be unavailable.
    }
  }

  function registerHubToolsOnRegistry(toolsSvc, dshSessionId, hubTools, turnBound, agent = null, scopeCtx = null) {
    hubToolRegistry.register(toolsSvc, dshSessionId, hubTools, turnBound, agent, scopeCtx);
  }

  async function applyDshPermissionPolicy(agent, dshSessionId, policy) {
    if (!policy) return { applied: false, sandboxMode: '', approvalPolicy: '', fallback: false };
    const effectiveId = resolveAgentSessionId(agent, dshSessionId);
    const prev = appliedPermissions.get(effectiveId);
    if (prev && prev.sandboxMode === policy.sandboxMode && prev.approvalPolicy === policy.approvalPolicy) {
      return { applied: true, sandboxMode: policy.sandboxMode, approvalPolicy: policy.approvalPolicy, fallback: false };
    }
    const getService = (key) => (typeof ctx.get === 'function' ? ctx.get(key) : undefined) || ctx[key];
    const session = (agent && (agent.session || (agent.ctx && agent.ctx.session)))
      || (ctx.sessions && typeof ctx.sessions.get === 'function' ? ctx.sessions.get(effectiveId) : null);
    if (!session) {
      return { applied: false, sandboxMode: '', approvalPolicy: '', fallback: true };
    }
    try {
      const presetsSvc = getService('permissionPresets');
      let appliedViaPreset = false;
      if (presetsSvc && typeof presetsSvc.set === 'function') {
        let matchedPreset = '';
        if (typeof presetsSvc.specOf === 'function' && Array.isArray(presetsSvc.names)) {
          for (const presetName of presetsSvc.names) {
            try {
              const spec = presetsSvc.specOf(presetName);
              if (spec && spec.sandbox === policy.sandboxMode && spec.approval === policy.approvalPolicy) {
                matchedPreset = presetName;
                break;
              }
            } catch {}
          }
        } else if (policy.sandboxMode === 'workspace-write' && policy.approvalPolicy === 'ask') {
          const catalog = typeof presetsSvc.catalog === 'function' ? presetsSvc.catalog() : null;
          const options = Array.isArray(catalog) ? catalog : (Array.isArray(catalog?.options) ? catalog.options : []);
          if (options.some((opt) => (typeof opt === 'string' ? opt : opt?.value) === 'workspace-write')) {
            matchedPreset = 'workspace-write';
          }
        }
        if (matchedPreset) {
          await presetsSvc.set(session, matchedPreset);
          appliedViaPreset = true;
        }
      }
      if (!appliedViaPreset) {
        const sandboxSvc = getService('sandboxPolicy') || getService('sandbox');
        const approvalSvc = getService('approval');
        let wroteSandbox = false;
        let wroteApproval = false;
        if (sandboxSvc && typeof sandboxSvc.setSandboxMode === 'function') {
          await sandboxSvc.setSandboxMode(session, policy.sandboxMode);
          wroteSandbox = true;
        } else if (typeof session.append === 'function') {
          await session.append({ type: 'sandbox/mode', data: { mode: policy.sandboxMode } });
          wroteSandbox = true;
        }
        if (approvalSvc && typeof approvalSvc.setApprovalPolicy === 'function') {
          await approvalSvc.setApprovalPolicy(session, policy.approvalPolicy);
          wroteApproval = true;
        } else if (typeof session.append === 'function') {
          await session.append({ type: 'approval/policy', data: { policy: policy.approvalPolicy } });
          wroteApproval = true;
        }
        if (!wroteSandbox || !wroteApproval) {
          return { applied: false, sandboxMode: '', approvalPolicy: '', fallback: true };
        }
      }
      appliedPermissions.set(effectiveId, { sandboxMode: policy.sandboxMode, approvalPolicy: policy.approvalPolicy });
      return { applied: true, sandboxMode: policy.sandboxMode, approvalPolicy: policy.approvalPolicy, fallback: false };
    } catch (err) {
      ctx.logger?.warn?.('[web-agent-hub] Failed to align DSH permission policy:', err && err.message ? err.message : err);
      return { applied: false, sandboxMode: '', approvalPolicy: '', fallback: true };
    }
  }

  async function openAgent(dshSessionId, workspaceDir, requestedModel, hubTools = [], ephemeral = false, interactiveSignal, options = {}) {
    const getService = (key) => (typeof ctx.get === 'function' ? ctx.get(key) : undefined) || ctx[key];
    const defaultModelSvc = getService('agentDefaultModel');
    const defaultSelection = defaultModelSvc && typeof defaultModelSvc.currentSelection === 'function'
      ? defaultModelSvc.currentSelection()
      : undefined;
    const requestedReasoningEffort = normalizeReasoningEffort(options.reasoningEffort);
    const permissionPolicy = options.permissionPolicy || null;
    const rawRequested = typeof requestedModel === 'string' ? requestedModel.trim() : '';
    const isAutoRequest = rawRequested.toLowerCase() === 'auto';
    const normalizedRequestedModel = isAutoRequest ? '' : rawRequested;
    const resetToDefault = isAutoRequest || (!normalizedRequestedModel && options.useHostDefaultModel === true);
    const effectiveSelection = parseModelSelection(normalizedRequestedModel, defaultSelection, requestedReasoningEffort);

    if (resetToDefault && (!defaultSelection?.provider || !defaultSelection.model)) {
      throw new Error('DSH 未配置默认模型。');
    }
    if (normalizedRequestedModel && (!effectiveSelection || !effectiveSelection.provider || !effectiveSelection.model)) {
      throw new Error(`无法解析指定模型 "${normalizedRequestedModel}"，请选择节点上报的完整 provider/model。`);
    }

    const applyModelSelection = (agent) => applyDshAgentModelSelection({
      agent, requestedModel: normalizedRequestedModel, requestedReasoningEffort, resetToDefault, isExternalSession: options.isExternalSession,
      defaultSelection, effectiveSelection, parseModelSelection, logger: ctx.logger,
    });

    const live = !ephemeral && typeof ctx.agents.get === 'function' ? ctx.agents.get(dshSessionId) : undefined;
    const turnBound = Boolean(interactiveSignal);
    if (live) {
      if (turnBound && typeof live.whenIdle === 'function') {
        await withAbortSignal(() => live.whenIdle(), interactiveSignal);
      }
      const liveTools = resolveAgentToolsService(live);
      registerHubToolsOnRegistry(liveTools, dshSessionId, hubTools, turnBound, live, live.ctx || null);
      const { effectiveReasoningEffort, effortFallback } = applyModelSelection(live);
      const permissionResult = await applyDshPermissionPolicy(live, dshSessionId, permissionPolicy);
      if (options.onSettingsApplied) {
        options.onSettingsApplied({ effectiveReasoningEffort, effortFallback, permissionResult, fallbackSelection: effectiveSelection || defaultSelection || null });
      }
      return live;
    }

    const presets = getService('agentPresets');
    const defaultPresetId = !ephemeral && presets && presets.defaultId;
    const hasPresets = Boolean(!ephemeral && presets && typeof presets.mount === 'function');
    const hasHubTools = Array.isArray(hubTools) && hubTools.length > 0;

    const commonOptions = {
      ...(effectiveSelection ? { agentOptions: effectiveSelection } : {}),
      ...(hasPresets || hasHubTools
        ? {
          setup: async (agentCtx, agent) => {
            if (hasPresets) {
              const currentPresets = getService('agentPresets');
              if (currentPresets && typeof currentPresets.mount === 'function') {
                await currentPresets.mount(agentCtx, currentPresets.defaultId);
              }
            }
            if (hasHubTools && agentCtx) {
              const agentTools = (typeof agentCtx.get === 'function' ? agentCtx.get('tools') : undefined) || agentCtx.tools;
              registerHubToolsOnRegistry(agentTools, dshSessionId, hubTools, turnBound, agent || null, agentCtx);
            }
          },
        }
        : {}),
    };

    const createOptions = {
      ...commonOptions,
      sessionId: dshSessionId,
      meta: {
        cwd: workspaceDir,
        ...(defaultPresetId ? { agentPreset: defaultPresetId } : {}),
      },
    };

    const persistence = getService('sessionPersistence');
    const persisted = !ephemeral && persistence && typeof persistence.stat === 'function'
      ? await persistence.stat(dshSessionId)
      : null;

    // Upstream Cordis ctx.agents does not expose a Copilot-style session agentMode ("autopilot" vs "interactive") toggle;
    // Hub executionMode on DSH continues to govern permission approvals and tool-policy hooks directly.
    const runOpen = (optsOverride) => {
      const op = () => (persisted && typeof ctx.agents.resume === 'function'
        ? ctx.agents.resume({ ...optsOverride, resumeSessionId: dshSessionId })
        : ctx.agents.create({ ...createOptions, ...optsOverride }));
      return typeof ctx.agents.withoutInitiator === 'function' ? ctx.agents.withoutInitiator(op) : op();
    };
    let { handle, effectiveReasoningEffort, effortFallback } = await openDshAgentWithEffortFallback({
      runOpen, commonOptions, effectiveSelection, logger: ctx.logger,
    });

    if (!handle || !handle.agent) {
      throw new Error('DSH ctx.agents.create/resume did not return a valid AgentHandle.');
    }
    if (persisted) {
      const applied = applyModelSelection(handle.agent);
      effectiveReasoningEffort = applied.effectiveReasoningEffort;
      effortFallback = effortFallback || applied.effortFallback;
    }
    const permissionResult = await applyDshPermissionPolicy(handle.agent, dshSessionId, permissionPolicy);
    if (options.onSettingsApplied) {
      options.onSettingsApplied({ effectiveReasoningEffort, effortFallback, permissionResult, fallbackSelection: effectiveSelection || defaultSelection || null });
    }
    if (ephemeral) return handle;
    handles.set(dshSessionId, handle);
    if (!persisted && workspaceDir) {
      await attachSessionToWorkspace(resolveAgentSessionId(handle.agent, dshSessionId), workspaceDir);
    }
    return handle.agent;
  }

  return {
    getActiveTurn(dshSessionId) {
      return activeByDshSession.get(dshSessionId) || null;
    },

    async dispose({ preserveSharedHandles = false } = {}) {
      asksLifetime.abort(new Error('DSH runner stopped.'));
      if (typeof unsubDisposed === 'function') unsubDisposed();
      releaseCopilotSchemaHook?.();
      activeByDshSession.clear();
      activeByQueueKey.clear();
      await Promise.allSettled([...activeAsks, ...openingAgents]);
      appliedPermissions.clear();
      hubToolRegistry.disposeAll();
      if (!preserveSharedHandles) await disposeAgentHandles(handles);
    },

    async listMcpServers() {
      const mcpSvc = (typeof ctx.get === 'function' ? ctx.get('mcp') : undefined) || ctx.mcp;
      if (mcpSvc && typeof mcpSvc.list === 'function') {
        const raw = await Promise.resolve(mcpSvc.list()).catch(() => []);
        const list = Array.isArray(raw) ? raw : (Array.isArray(raw && raw.servers) ? raw.servers : []);
        return {
          supported: true,
          servers: list.map((s) => ({
            serverId: String((s && (s.name || s.id)) || ''),
            displayName: String((s && (s.displayName || s.name || s.id)) || ''),
            status: String((s && s.status) || 'connected').toLowerCase(),
            enabled: !(s && s.disabled),
            ...(s && s.error ? { error: String(s.error).slice(0, 400) } : {}),
          })).filter((s) => s.serverId),
          disabledMcpServers: [],
        };
      }
      return {
        supported: false,
        servers: [],
        disabledMcpServers: [],
        note: 'DSH Desktop Cordis runtime does not expose native MCP OAuth/settings RPCs yet; please manage MCP connections in DSH Desktop.',
      };
    },

    async startMcpOAuth({ serverId, onStatus }) {
      const mcpSvc = (typeof ctx.get === 'function' ? ctx.get('mcp') : undefined) || ctx.mcp;
      if (mcpSvc && typeof mcpSvc.startOAuth === 'function') {
        return mcpSvc.startOAuth({ serverId, onStatus });
      }
      throw new Error('DSH Desktop Cordis runtime does not expose native MCP OAuth login RPCs yet; please sign in within DSH Desktop.');
    },

    async reconnectMcpServer({ serverId, onStatus }) {
      const mcpSvc = (typeof ctx.get === 'function' ? ctx.get('mcp') : undefined) || ctx.mcp;
      if (mcpSvc && typeof mcpSvc.reconnect === 'function') {
        if (typeof onStatus === 'function') onStatus({ serverId, displayName: serverId, status: 'connecting' });
        await mcpSvc.reconnect(serverId);
        if (typeof onStatus === 'function') onStatus({ serverId, displayName: serverId, status: 'connected', retryable: true });
        return { ok: true, serverId };
      }
      throw new Error('DSH Desktop Cordis runtime does not expose native MCP hot-reconnect RPCs yet.');
    },

    async toggleMcpServer({ serverId, enabled }) {
      const mcpSvc = (typeof ctx.get === 'function' ? ctx.get('mcp') : undefined) || ctx.mcp;
      if (mcpSvc && typeof mcpSvc.setEnabled === 'function') {
        await mcpSvc.setEnabled(serverId, Boolean(enabled));
        return this.listMcpServers();
      }
      throw new Error('DSH Desktop Cordis runtime does not expose native MCP toggle RPCs yet.');
    },

    askAttemptEvidence: true,
    async runTurn({ sessionId, hubSessionId = sessionId, participantId = '', turnId, externalSessionId, model, useHostDefaultModel = false, sessionEpoch = 0, executionMode = 'hitl', localEditPolicy = '', reasoningEffort = '', contextTier = '', fleetMode = false, isSuperMasterAsk = false, isBackgroundResearch = false, isHostAction = false, allowReadonlyDiagnostics = false, watchBatchReport = false, requiredMcp = '', prompt, isVoiceTurn = isStackChanVoicePrompt(prompt), systemPrompt = '', attachments = [], member, workspaceDir, signal, hubTools = [], toolContext, onDelta, onReset, onTool, onSubagentEvent, onMcpStatus, onDeliveryLifecycle, askLifecycle, interactiveWrap, runawayGuard }) {
      if (contextTier === 'long_context') {
        // Upstream DSH Desktop agent.model.select() only supports { provider, model, reasoningEffort };
        // no contextTier seam exists in DSH Cordis runtime yet, so fall back to the host's default window.
        ctx.logger?.warn?.('[web-agent-hub] DSH Desktop runtime does not expose contextTier; continuing with default context window.');
      }
      if (isSuperMasterAsk && requiredMcp) {
        throw new Error('DSH does not expose per-agent MCP server isolation. Use a Copilot worker for a targeted MCP ask.');
      }
      const isEphemeralTurn = Boolean(isSuperMasterAsk || isHostAction);
      if (isSuperMasterAsk) {
        executionMode = 'readonly';
        signal = signal ? AbortSignal.any([signal, asksLifetime.signal]) : asksLifetime.signal;
      } else {
        if (isHostAction) {
          signal = signal ? AbortSignal.any([signal, asksLifetime.signal]) : asksLifetime.signal;
        }
        askLifecycle = null;
      }
      signal?.throwIfAborted();
      const normalizedReasoningEffort = normalizeReasoningEffort(reasoningEffort);
      const isolatedReport = watchBatchReport && executionMode === 'no_tools';
      const epochKey = Number(sessionEpoch) > 0 ? `${sessionId}#e${Math.floor(Number(sessionEpoch))}` : sessionId;
      const hubDshSessionId = toDshSessionId(isolatedReport ? `${epochKey}#watch:${turnId}` : epochKey);
      const normalizedExternalId = !isEphemeralTurn && !isolatedReport && externalSessionId ? String(externalSessionId).trim() : '';
      const dshSessionId = normalizedExternalId || hubDshSessionId;
      // WebAgentHubBridge passes synthesized hub-<32hex> IDs via externalSessionId for Hub-owned turns;
      // only non-Hub Desktop IDs are imported external sessions whose native permissions stay untouched.
      const isExternalSession = Boolean(
        normalizedExternalId
        && normalizedExternalId !== hubDshSessionId
        && !/^hub-[0-9a-f]{32}$/i.test(normalizedExternalId),
      );
      const permissionPolicy = resolveDshPermissionPolicy({
        executionMode,
        localEditPolicy,
        isSuperMasterAsk,
        isExternalSession,
      });
      let appliedSettings = { effectiveReasoningEffort: '', permissionResult: null };
      const restricted = isRestrictedToolMode({ executionMode, localEditPolicy });
      const isBgResearchAsk = isSuperMasterAsk && isBackgroundResearch === true;
      const allowDiagAsk = isSuperMasterAsk && (allowReadonlyDiagnostics === true || isBgResearchAsk);
      const allowedDiagnostic = (name) => (allowDiagAsk || name === 'read_tool_output_slice') && isReadonlyDiagnosticTool(name);
      const effectiveHubTools = (executionMode === 'no_tools' || isHostAction) ? []
        : isBgResearchAsk ? hubTools.filter((spec) => spec && (allowedDiagnostic(spec.name) || isDshReadonlyTool(spec.name)))
        : isSuperMasterAsk ? hubTools.filter((spec) => spec && allowedDiagnostic(spec.name))
        : restricted ? hubTools.filter((spec) => isDshReadonlyTool(spec.name)) : hubTools;
      const boundTools = effectiveHubTools.filter((tool) => tool?.turnBound);
      const trackPrompt = Boolean(interactiveWrap || boundTools.length);
      let askHandle;
      let cleanup;
      let askEndKind = '';
      let lastAskToolDisposers = [];
      const recordAskIdle = () => {
        if (!askLifecycle || !askEndKind) return;
        askLifecycle.terminal(askEndKind === 'aborted' ? 'cancelled' : ['blocked', 'error'].includes(askEndKind) ? 'failed' : 'completed');
        askEndKind = '';
      };
      const releaseAskTools = () => {
        for (const dispose of lastAskToolDisposers.reverse()) if (typeof dispose === 'function') dispose();
        lastAskToolDisposers = [];
      };
      const disposeAsk = () => {
        if (!askHandle) return;
        cleanup ??= Promise.resolve().then(() => askHandle.dispose());
        return cleanup;
      };
      const open = async () => {
        asksLifetime.signal.throwIfAborted();
        const opening = openAgent(dshSessionId, workspaceDir, model, effectiveHubTools, isEphemeralTurn,
          trackPrompt ? signal : undefined, {
            reasoningEffort: normalizedReasoningEffort,
            useHostDefaultModel,
            permissionPolicy,
            isExternalSession,
            onSettingsApplied: (settings) => { appliedSettings = settings; },
          });
        if (!isEphemeralTurn) return trackPersistentOpen(opening, openingAgents, asksLifetime.signal);
        askHandle = await opening;
        if (typeof askHandle.dispose !== 'function') throw new Error('DSH ephemeral turn requires a disposable AgentHandle.');
        if (signal?.aborted) {
          await disposeAsk();
          signal.throwIfAborted();
        }
        return askHandle.agent;
      };
      const pending = execute();
      if (isEphemeralTurn) activeAsks.add(pending);
      try {
        return await pending;
      } finally {
        if (isEphemeralTurn) {
          activeAsks.delete(pending);
          hubToolRegistry.disposeSession(dshSessionId);
        }
        // A live agent can outlast this runner during a by-turn runtime upgrade.
        hubToolRegistry.releaseBoundTools(dshSessionId, boundTools);
      }

      async function execute() {
        const hadLiveAgent = !isEphemeralTurn && typeof ctx.agents.get === 'function' && Boolean(ctx.agents.get(dshSessionId));
        const openStartedAt = Date.now();
        const agent = await withAbortSignal(open, isEphemeralTurn ? signal : undefined).catch((error) => {
          const err = error instanceof Error ? error : new Error(String(error));
          err.externalSessionId = dshSessionId;
          throw err;
        });
        const sessionOpenMs = Math.max(0, Date.now() - openStartedAt);
        try {
          const { result: res, effectiveReasoningEffort, effortFallback } = await runDshTurnWithEffortFallback({
            agent, initialEffort: appliedSettings.effectiveReasoningEffort, initialFallback: appliedSettings.effortFallback,
            fallbackSelection: appliedSettings.fallbackSelection, signal, logger: ctx.logger, runOnce: () => runAgentTurn(agent),
          });
          recordAskIdle();
          const perm = appliedSettings.permissionResult;
          return {
            ...res,
            effectiveReasoningEffort,
            telemetry: {
              ...(res?.telemetry || {}),
              clientStartMs: 0,
              sessionOpenMs,
              clientReused: true,
              sessionReused: hadLiveAgent,
              ...(normalizedReasoningEffort ? { requestedEffort: normalizedReasoningEffort } : {}),
              ...(effectiveReasoningEffort ? { configuredEffort: effectiveReasoningEffort } : {}),
              ...(effortFallback ? { effortFallback: true } : {}),
              ...(perm?.sandboxMode ? { effectiveSandboxMode: perm.sandboxMode } : {}),
              ...(perm?.approvalPolicy ? { effectiveApprovalPolicy: perm.approvalPolicy } : {}),
              ...(perm?.fallback ? { permissionPolicyFallback: true } : {}),
            },
          };
        } catch (err) {
          recordAskIdle();
          throw err;
        } finally {
          interactiveWrap?.stop();
          if (askHandle) {
            const disposed = disposeAsk().then(releaseAskTools);
            disposed.catch(() => console.warn('[dsh-web-agent-hub] Failed to dispose a restricted DSH ask agent.'));
            await withAbortSignal(() => disposed, AbortSignal.timeout(3000)).catch(() => {});
          } else releaseAskTools();
        }
      }

      async function runAgentTurn(agent) {
        const effectiveSessionId = resolveAgentSessionId(agent, dshSessionId);
        const rt = createTurnRuntimeMetrics();
        askEndKind = '';
        releaseAskTools();
        let askIdle;
        const toolDisposers = [];
        const runawayHooks = trackPrompt || toolContext ? runawayGuard : undefined;
        const hubExecutor = createReadonlyToolExecutor({ signal, metrics: toolContext?.metrics });
        const scopedTools = (restricted || interactiveWrap || runawayHooks)
          ? (agent.ctx && (typeof agent.ctx.get === 'function' ? agent.ctx.get('tools') : agent.ctx.tools)) || agent.tools
          : null;
        const dshToolNames = new Map();
        const ownHubNames = hubToolRegistry.getOwnToolNames(dshSessionId);
        let ownNativeTurn;
        let nativeEnded = false;
        const isOwnTool = (exec) => exec.agent === agent && ownNativeTurn !== undefined && !nativeEnded;
        const denyWrap = (exec) => {
          if (!isOwnTool(exec)) return;
          if (!ownHubNames.has(exec.name)) hubExecutor.invalidate();
          return interactiveWrap?.denyTool(exec.name, ownHubNames.has(exec.name), exec.arguments)
            || runawayHooks?.denyToolForWrapup(exec.name, exec.callId);
        };
        if (restricted) {
          const hasSchemas = typeof scopedTools?.schemas === 'function';
          const hasGetAll = typeof scopedTools?.getAll === 'function';
          const hasPresentAs = typeof scopedTools?.presentAs === 'function';
          const supportsLegacy01x = hasSchemas && hasPresentAs;
          const supportsDsh030 = hasGetAll && !hasSchemas;
          if (!scopedTools || typeof scopedTools.restrict !== 'function'
            || typeof scopedTools.guard !== 'function'
            || (!supportsLegacy01x && !supportsDsh030)) {
            throw new Error('Restricted modes require DSH scoped tools.restrict/guard/presentAs support (or DSH 0.3.0+ restrict/guard/getAll). Update DSH before retrying.');
          }
          const listScopedTools = hasSchemas ? () => scopedTools.schemas(agent) : () => scopedTools.getAll(agent);
          const isAllowedScopedTool = (name) => executionMode !== 'no_tools'
            && (!isReadonlyDiagnosticTool(name) || ownHubNames.has(name))
            && (isSuperMasterAsk && !isBgResearchAsk ? (isBuiltinReadTool(name) || allowedDiagnostic(name)) : (isDshReadonlyTool(name) || (isBgResearchAsk && allowedDiagnostic(name))));
          try {
            if (hasPresentAs) toolDisposers.push(scopedTools.presentAs('native'));
            const allow = listScopedTools().map((spec) => spec.name)
              .filter((name) => isAllowedScopedTool(name) && !ownHubNames.has(name));
            toolDisposers.push(scopedTools.restrict({ allow }));
            toolDisposers.push(scopedTools.guard((exec) => isAllowedScopedTool(exec.name)
              ? denyWrap(exec) : 'Read-only policy denied this call. Continue with view/grep/glob/web_fetch.'));
            if (listScopedTools().some((spec) => !isAllowedScopedTool(spec.name))) {
              throw new Error('DSH exposes scope-local unsafe tools that cannot be hidden. Start a fresh restricted session without those tools.');
            }
          } catch (err) {
            for (const dispose of toolDisposers.reverse()) if (typeof dispose === 'function') dispose();
            throw err;
          }
        } else if ((interactiveWrap || runawayHooks) && typeof scopedTools?.guard === 'function') {
          toolDisposers.push(scopedTools.guard(denyWrap));
        }

        let turnError = null;
        let partialText = '';
        let sawToolCall = false;
        let lastReasoningHintAt = 0;
        let submittedPromptId;
        let openNativeTurn;
        let claimedNativeTurn;
        let ownAttemptId;
        const toolGuardConfig = resolveToolGuardConfig(process.env, { isVoiceTurn, toolContext });
        const hasToolOutputGuard = Boolean((trackPrompt || isVoiceTurn || toolContext) && (toolGuardConfig.redactOutput || toolGuardConfig.maxOutputChars > 0));
        if (interactiveWrap || runawayHooks || hasToolOutputGuard) {
          const observeFailure = (exec, result) => {
            if (interactiveWrap && isOwnTool(exec) && result.isError && !ownHubNames.has(exec.name)) {
              interactiveWrap.observeNativeFailure(exec.name, exec.arguments, result.error?.info?.code);
            }
          };
          toolDisposers.push(ctx.on('tools/result', observeFailure));
          toolDisposers.push(ctx.on('tools/post-execute', async (exec, result, next) => {
            const decision = await next();
            if (!isOwnTool(exec)) return decision;
            if (decision.kind === 'accept') {
              observeFailure(exec, result);
              const outcome = fingerprintRunawayOutcome(!result.isError, result.content ?? result.message?.content,
                result.error?.message ?? result.error?.info?.message, { toolName: exec.name });
              if (hasRunawayOutcome(outcome)) runawayHooks?.observeToolFinish({ callId: exec.callId, toolName: exec.name, argsHash: fingerprintRunawayArgs(exec.arguments), ...outcome });
              if (hasToolOutputGuard) guardDshToolResult(result, toolGuardConfig);
            }
            const notice = [interactiveWrap?.takeNotice(), runawayHooks?.takePendingNudge()].filter(Boolean).join('\n\n');
            return notice ? { ...decision, additionalContexts: [...(decision.additionalContexts || []), { ...createUserPromptMessage(notice), source: { kind: 'tool', callId: exec.callId } }] } : decision;
          }));
        }
        const nativeSettlement = trackPrompt ? Promise.withResolvers() : null;
        const removePendingPrompt = () => {
          if (!submittedPromptId || ownNativeTurn !== undefined) return false;
          try {
            return agent.inbox.remove(submittedPromptId);
          } catch (error) {
            turnError = new Error('DSH could not remove the unadmitted interactive prompt.', { cause: error });
            return false;
          }
        };
        const unsubClaim = trackPrompt ? ctx.on('agent/inbox/claimed', ({ agent: evAgent, message, turn } = {}) => {
          if (evAgent !== agent || !submittedPromptId || message?.id !== submittedPromptId
            || !Number.isInteger(turn) || nativeEnded) return;
          claimedNativeTurn = turn;
          if (signal.aborted) onAbort();
        }) : null;

        let textBoundary = 0;
        const subagentObserver = createDshSubagentObserver({ ctx, rootSessionId: effectiveSessionId, catalogCache: subagentCatalogCache, isTurnActive: () => !nativeEnded && !signal.aborted && (!trackPrompt || ownNativeTurn !== undefined), onTool, onSubagentEvent, onDeliveryLifecycle });
        const unsubStream = ctx.on('agent/assistant-stream', ({ agent: evAgent, frame } = {}) => {
          if (resolveAgentSessionId(evAgent) !== effectiveSessionId) { subagentObserver.observeAssistantStream(evAgent, frame); return; }
          if (trackPrompt) {
            if (evAgent !== agent || ownNativeTurn === undefined || nativeEnded) return;
            if (frame?.type === 'start' && frame.turn === ownNativeTurn) ownAttemptId = frame.attemptId;
            if (!ownAttemptId || frame?.attemptId !== ownAttemptId) return;
            if (frame.type === 'end') ownAttemptId = undefined;
          }
          if (frame && frame.type === 'chunk' && frame.chunk) {
            if (frame.chunk.type === 'text-delta' && frame.chunk.text) {
              rt.recordFirstOutput();
              partialText += frame.chunk.text;
              onDelta(frame.chunk.text);
            } else if (frame.chunk.type === 'reasoning-delta') {
              rt.recordFirstOutput();
              if (Date.now() - lastReasoningHintAt > 2500) { lastReasoningHintAt = Date.now(); onTool('正在深度思考…'); }
            } else if (frame.chunk.type === 'usage') {
              const streamUsage = normalizeTokenUsage(frame.chunk.usage || frame.chunk);
              if (streamUsage) rt.recordUsage(streamUsage);
            }
          }
          if (frame?.type === 'end' && frame.usage) {
            const endUsage = normalizeTokenUsage(frame.usage);
            if (endUsage) rt.recordUsage(endUsage);
          }
        });

        const unsubSessionEvent = ctx.on('session/event', (session, event) => {
          if (!session || !event) return;
          subagentObserver.observeSessionEvent(session, event);
          if (session.id !== effectiveSessionId) return;
          // Upstream DSH session/turn events may omit token usage when unavailable.
          const evUsage = extractDshUsage(event);
          if (evUsage) rt.recordUsage(evUsage);
          if (event.type === 'turn/start') askLifecycle?.started?.();
          // Scope unbound output hooks without changing admission or cancellation.
          if ((isVoiceTurn || toolContext) && !trackPrompt && session === agent.session) {
            if (event.type === 'turn/start') openNativeTurn = event.data?.turn;
            if (event.type === 'user/message' && event.data?.id === submittedPromptId) ownNativeTurn = openNativeTurn;
            if (event.type === 'turn/end' && event.data?.turn === ownNativeTurn) ownNativeTurn = undefined;
          }
          if (trackPrompt) {
            if (session !== agent.session || !submittedPromptId || nativeEnded) return;
            if (event.type === 'turn/start') openNativeTurn = event.data?.turn;
            if (event.type === 'turn/end' && event.data?.turn === openNativeTurn) openNativeTurn = undefined;
            if (event.type === 'user/message' && event.data?.id === submittedPromptId
              && ownNativeTurn === undefined && Number.isInteger(openNativeTurn)) {
              ownNativeTurn = openNativeTurn;
              if (signal.aborted) onAbort();
              else interactiveWrap?.start();
            }
            if (event.type === 'turn/end' && claimedNativeTurn !== undefined && event.data?.turn === claimedNativeTurn && ownNativeTurn === undefined) {
              nativeEnded = true;
              const r = event.data?.reason;
              if (!turnError && r && (r.kind === 'blocked' || r.kind === 'error' || (r.kind === 'aborted' && !signal.aborted))) turnError = new Error(`DSH turn ${r.kind}: ${(r.error && r.error.message) || (r.reason && r.reason.kind) || r.kind}`);
              queueMicrotask(() => { removePendingPrompt(); nativeSettlement.resolve(); });
            }
            if (ownNativeTurn === undefined || event.data?.turn !== ownNativeTurn) return;
          }
          if (event.type === 'tool/call' && event.data && event.data.name) {
            sawToolCall = true; rt.recordFirstOutput();
            if (onReset && partialText.length > textBoundary) {
              const archivedText = partialText.slice(textBoundary);
              textBoundary = partialText.length;
              onReset({ archivedText });
            }
            if (event.data.callId && dshToolNames.size < 256) dshToolNames.set(event.data.callId, event.data.name);
            const argsHash = fingerprintRunawayArgs(event.data.arguments);
            rt.recordLoopCandidate(event.data.name, argsHash);
            onTool(`正在调用 ${event.data.name}…`, { id: event.data.callId, phase: 'start', name: event.data.name, at: event.time, ...(argsHash !== undefined ? { runaway: { argsHash } } : {}) });
            if (typeof onDeliveryLifecycle === 'function') {
              if (event.data.deliveryLifecycle && typeof event.data.deliveryLifecycle === 'object') {
                onDeliveryLifecycle(event.data.deliveryLifecycle);
              } else if (/(?:subagent|job_|critic|verify)/i.test(String(event.data.name))) {
                // DSH tool/call exposes generic tool activity, not a delivery-bound job lifecycle.
                onDeliveryLifecycle({
                  kind: 'background_job',
                  ref: String(event.data.callId || event.data.name).slice(0, 120),
                  status: 'in_progress',
                  source: {
                    adapter: 'dsh',
                    channel: 'tool_activity',
                    authoritative: false,
                    deliveryBound: false,
                    unsupportedReason: 'dsh_tool_activity_not_delivery_bound',
                  },
                });
              }
            }
          } else if (event.type === 'tool/result') {
            const message = event.data?.message;
            const blocks = Array.isArray(message?.content) ? message.content : [];
            const failed = message?.isError === true || blocks.some((b) => b?.isError === true) || Boolean(event.data?.error);
            const callId = [message?.toolCallId, blocks.find((b) => typeof b?.toolCallId === 'string' && b.toolCallId.trim())?.toolCallId, message?.source?.callId, message?.callId, event.data?.callId].find((v) => typeof v === 'string' && v.trim());
            const resultToolName = String(event.data?.name || event.data?.toolName || message?.toolName || message?.name || (callId && dshToolNames.get(callId)) || '').trim();
            if (callId) dshToolNames.delete(callId);
            const outcome = fingerprintRunawayOutcome(failed ? false : message ? true : undefined, message?.content ?? event.data?.result, event.data?.error ?? event.data?.result?.error, { toolName: resultToolName });
            onTool(failed ? '工具执行失败，正在调整方案…' : '工具执行完成，正在分析结果…', { id: callId, phase: 'finish', at: event.time, success: failed ? false : message ? true : undefined, ...(hasRunawayOutcome(outcome) ? { runaway: outcome } : {}), ...(failed ? { errorKind: classifyToolFailure(event.data.error, event.data.result, message, ...(Array.isArray(message?.content) ? message.content.slice(0, 3) : [])) } : {}) });
            if (typeof onDeliveryLifecycle === 'function' && event.data?.deliveryLifecycle && typeof event.data.deliveryLifecycle === 'object') {
              onDeliveryLifecycle(event.data.deliveryLifecycle);
            }
            if (typeof onMcpStatus === 'function' && event.data) {
              const errText = String(event.data.error || (event.data.result && event.data.result.error) || '');
              if (errText && /\b(401|unauthorized|needs[-_ ]?auth|oauth|token\s+expired|sign[- ]?in\s+required)\b/i.test(errText)) {
                const tName = String(event.data.name || event.data.toolName || '');
                const srvId = String(event.data.mcpServerName || (tName.includes('-') ? tName.split('-')[0] : '') || '').trim();
                if (srvId) {
                  onMcpStatus({
                    serverId: srvId,
                    displayName: srvId,
                    status: 'auth_required',
                    blocking: true,
                    error: errText.slice(0, 400),
                  });
                }
              }
            }
          } else if (event.type === 'turn/end' && event.data?.reason) {
            const reason = event.data.reason;
            nativeEnded = true;
            if (activeByQueueKey.get(sessionId)?.signal === signal) activeByQueueKey.delete(sessionId);
            if (askLifecycle) askEndKind = reason.kind;
            if (['aborted', 'blocked', 'error'].includes(reason.kind)) {
              turnError = new Error(`DSH turn ${reason.kind}: ${(reason.error && reason.error.message) || (reason.reason && reason.reason.kind) || reason.kind}`);
            }
            nativeSettlement?.resolve();
          }
        });

        const unsubError = ctx.on('agent/error', ({ agent: evAgent, turn, error } = {}) => {
          if (resolveAgentSessionId(evAgent) !== effectiveSessionId) return;
          if (trackPrompt && (evAgent !== agent || nativeEnded || (ownNativeTurn ?? claimedNativeTurn) === undefined || turn !== (ownNativeTurn ?? claimedNativeTurn))) return;
          turnError = error instanceof Error ? error : new Error(String(error || 'DSH agent error'));
        });

        let nativeCancelRequested = false;
        const onAbort = () => {
          Promise.resolve().then(() => {
            if (!trackPrompt) return agent.cancel?.({ kind: 'user' });
            if (nativeEnded) return;
            const target = ownNativeTurn ?? claimedNativeTurn;
            if (target === undefined) {
              if (!submittedPromptId || removePendingPrompt()) nativeSettlement.resolve();
              return;
            }
            if (openNativeTurn === target && !nativeCancelRequested) {
              nativeCancelRequested = true;
              return agent.cancel({ kind: 'user' }, { keepInbox: true });
            }
          }).catch(() => {
            console.warn('[dsh-web-agent-hub] Failed to cancel DSH agent turn.');
          });
        };
        const activeTurn = {
          agent, workspaceDir, signal,
          hubExecutor, imageHashes: toolContext?.imageHashes,
          sessionId: hubSessionId, participantId, turnId, member, executionMode, localEditPolicy, isHostAction: Boolean(isHostAction), allowReadonlyDiagnostics: allowDiagAsk, hubTools: effectiveHubTools, recordApproval: rt.recordApproval,
          ownsRegisteredHubTool: (name) => !signal.aborted && !nativeEnded
            && ownHubNames.has(name) && effectiveHubTools.some((spec) => spec.name === name),
          ownsTool: (spec) => !signal.aborted && !nativeEnded && ownNativeTurn !== undefined
            && ownNativeTurn === openNativeTurn && boundTools.includes(spec),
        };
        try {
          if (signal.aborted) {
            onAbort();
            throw new Error('DSH turn cancelled before sending.');
          }
          signal.addEventListener('abort', onAbort, { once: true });
          activeByDshSession.set(effectiveSessionId, activeTurn);
          const teamPlan = resolveDshAgentTeamDirective({ ctx, agent, fleetMode, restricted, isSuperMasterAsk, isolatedReport });
          const effectivePrompt = (teamPlan.active ? stripTeamSlashPrefix(prompt) : '') || prompt;
          const cleanSysPrompt = [typeof systemPrompt === 'string' ? systemPrompt.trim() : '',
            toolPolicyPrompt({ executionMode, localEditPolicy, allowReadonlyDiagnostics: allowDiagAsk, gitReadonlyAvailable: ownHubNames.has('git_readonly') }),
            teamPlan.directive, interactiveWrap?.instructions].filter(Boolean).join('\n\n');
          const withSystemPrompt = cleanSysPrompt ? `${cleanSysPrompt}\n\n[人类当前提问]\n${effectivePrompt}` : effectivePrompt;
          const finalPrompt = member && member.systemPromptHint
            ? `[家庭成员指引: ${member.systemPromptHint}]\n\n${withSystemPrompt}`
            : withSystemPrompt;

          const extraBlocks = await buildDshAttachmentBlocks(ctx, attachments);

          const message = createUserPromptMessage(finalPrompt, extraBlocks);
          if (isVoiceTurn || toolContext) submittedPromptId = message.id;
          if (trackPrompt) {
            if (typeof agent.inbox?.remove !== 'function' || typeof agent.whenIdle !== 'function'
              || typeof agent.cancel !== 'function') {
              throw new Error('DSH interactive turns require targeted inbox removal, cancellation, and native settlement. Update DSH before retrying.');
            }
            signal.throwIfAborted();
            submittedPromptId = message.id;
          }
          if (typeof agent.followup === 'function') {
            askLifecycle?.submitted();
            agent.followup(message);
          } else if (typeof agent.send === 'function') {
            askLifecycle?.submitted();
            agent.send(message, 'next-turn', true);
          } else {
            throw new Error('DSH Agent does not expose followup() or send().');
          }
          activeByQueueKey.set(sessionId, { agent, signal, isSuperMasterAsk: isEphemeralTurn, isEnded: () => nativeEnded });

          if (typeof agent.whenIdle === 'function') {
            if (askLifecycle) {
              askIdle = Promise.resolve(agent.whenIdle());
              await withAbortSignal(() => askIdle, signal);
            } else if (nativeSettlement) {
              // Agent idle can include unrelated work; wait for this prompt's safe terminal boundary instead.
              await Promise.race([nativeSettlement.promise, Promise.resolve().then(() => agent.whenIdle())]);
            } else {
              await withAbortSignal(() => agent.whenIdle(), isEphemeralTurn ? signal : undefined);
            }
          }
          if (trackPrompt && !nativeEnded && !signal.aborted) removePendingPrompt();
          if (trackPrompt && turnError) throw turnError;
          if (signal.aborted) throw new Error('DSH turn cancelled.');
          if (trackPrompt && ownNativeTurn === undefined) throw new Error('DSH did not confirm admission of the interactive prompt.');
          if (trackPrompt && !nativeEnded) throw new Error('DSH did not confirm settlement of the interactive prompt.');
          if (turnError) throw turnError;
          // DSH exposes the selected model, not the model or effort that produced the response.
          let configuredModel = '';
          try {
            const curSel = agent && agent.model && typeof agent.model.current === 'function' ? agent.model.current() : null;
            if (curSel && curSel.provider && curSel.model) {
              configuredModel = `${curSel.provider}/${curSel.model}`;
            }
          } catch {}
          const effectiveModelName = configuredModel || (model ? String(model) : '');
          if (modelContextLimits instanceof Map && effectiveModelName) {
            const knownLimit = modelContextLimits.get(effectiveModelName)
              || (effectiveModelName.includes('/') ? modelContextLimits.get(effectiveModelName.split('/').slice(1).join('/')) : undefined);
            if (knownLimit && !rt.snapshot().tokenUsage?.contextLimit && rt.snapshot().tokenUsage?.inputTokens !== undefined) {
              rt.recordUsage({ contextLimit: knownLimit });
            }
          }
          return {
            externalSessionId: effectiveSessionId,
            ...(textBoundary && !partialText.slice(textBoundary).trim() ? { text: partialText } : {}),
            ...(configuredModel ? { configuredModel } : {}),
            ...(effectiveModelName ? { effectiveModel: effectiveModelName } : {}),
            telemetry: rt.snapshot(),
          };
        } catch (error) {
          if (askIdle && signal.aborted) {
            await withAbortSignal(() => askIdle, AbortSignal.timeout(1200))
              .then(recordAskIdle, () => { /* An unresolved or rejected idle wait is not termination. */ });
          }
          const err = error instanceof Error ? error : new Error(String(error));
          err.partialText = partialText;
          err.sawToolCall = sawToolCall;
          err.externalSessionId = effectiveSessionId;
          err.telemetry = rt.snapshot();
          throw err;
        } finally {
          if (activeByDshSession.get(effectiveSessionId) === activeTurn) activeByDshSession.delete(effectiveSessionId);
          if (activeByQueueKey.get(sessionId)?.agent === agent && activeByQueueKey.get(sessionId)?.signal === signal) activeByQueueKey.delete(sessionId);
          signal.removeEventListener('abort', onAbort);
          if (typeof unsubStream === 'function') unsubStream();
          if (typeof unsubSessionEvent === 'function') unsubSessionEvent();
          subagentObserver.dispose();
          if (typeof unsubError === 'function') unsubError();
          if (typeof unsubClaim === 'function') unsubClaim();
          if (askHandle) lastAskToolDisposers = toolDisposers;
          else for (const dispose of toolDisposers.reverse()) if (typeof dispose === 'function') dispose();
        }
      }
    },
    async steer(queueKey, input = {}) {
      return deliverDshSteer(ctx, activeByQueueKey, queueKey, input, createUserPromptMessage);
    },
    async resumeWorkflow() { throw createUnsupportedWorkflowResumeError('DSH Desktop runtime does not natively expose Copilot dynamic workflows (run_dynamic_workflow). Use copilot-worker for native workflow resume.'); },
  };
}

export function startRuntime(ctx, opts = {}) {
  const config = (opts && opts.config && typeof opts.config === 'object') ? opts.config : opts;
  const env = config.env
    ? (opts.env || config.env)
    : mergeWindowsUserEnv(opts.env || process.env, {
        prefixes: ['DSH_HUB_', 'WEB_AGENT_HUB_', 'HUB_GITHUB_'],
        requiredKeys: ['DSH_HUB_HOST_TOKEN', 'WEB_AGENT_HUB_HOST_TOKEN'],
        requiredAllKeys: GITHUB_USER_ENV_KEYS,
      });
  const hubUrl = String(opts.hubUrl || config.hubUrl || env.DSH_HUB_URL || env.WEB_AGENT_HUB_URL || '').trim();
  const hostId = opts.hostId || config.hostId || env.DSH_HUB_HOST_ID || env.WEB_AGENT_HUB_HOST_ID || 'home-pc';
  const hostToken = opts.hostToken || config.hostToken || env.DSH_HUB_HOST_TOKEN || env.WEB_AGENT_HUB_HOST_TOKEN || '';
  const displayName = opts.displayName || config.displayName || env.DSH_HUB_DISPLAY_NAME || env.WEB_AGENT_HUB_DISPLAY_NAME || '家里主力电脑';
  const machine = opts.machine || config.machine || env.DSH_HUB_MACHINE || env.WEB_AGENT_HUB_MACHINE || '';
  const workspacesBaseRoot = opts.workspacesBaseRoot || config.workspacesBaseRoot || env.DSH_HUB_WORKSPACES_ROOT || env.WEB_AGENT_HUB_WORKSPACES_ROOT || '';
  const managedReposRoot = opts.managedReposRoot || config.managedReposRoot || defaultManagedReposRoot(env);
  let workspacesMap = opts.workspacesMap || config.workspacesMap || {};
  const rawWorkspacesJson = env.DSH_HUB_WORKSPACES_JSON || env.WEB_AGENT_HUB_WORKSPACES_JSON;
  if (!Object.keys(workspacesMap).length && rawWorkspacesJson) {
    try {
      workspacesMap = JSON.parse(rawWorkspacesJson);
    } catch {
      workspacesMap = {};
    }
  }

  const effectiveVersion = String(opts.version || RUNTIME_VERSION);
  const sleepInhibitor = new SleepInhibitor({
    enabled: shouldPreventSleep(config, env),
    spawnImpl: opts.spawnImpl || config.spawnImpl,
    logger: ctx.logger || console,
  });
  sleepInhibitor.start();

  // Preserve Desktop <-> Web session mirroring map across hot-swaps when provided by the shell.
  const sharedSessionMap = opts.dshToHubSession instanceof Map;
  const dshToHubSession = sharedSessionMap ? opts.dshToHubSession : new Map();

  const relayOnly = resolveAdapterRelayOnly({
    explicit: opts.relayOnly,
    configValue: config.relayOnly,
    env,
    specificKey: 'DSH_HUB_RELAY_ONLY',
  });
  const modelContextLimits = new Map();
  const legacyOwner = getLegacyHandleOwner(opts);
  const runner = createCordisRunner(ctx, { modelContextLimits, sharedHandles: legacyOwner?.handles ?? opts.sharedHandles });
  // Cordis has no verified per-turn child-env seam; shared prompts scope Azure/GitHub commands without mutating process.env.
  const bridge = new WebAgentHubBridge({
    hubUrl,
    hostId,
    hostToken,
    displayName,
    machine,
    adapterType: 'dsh',
    relayOnly,
    staleTurnIdleMs: 10 * 60_000,
    staleToolIdleMs: 45 * 60_000,
    version: effectiveVersion,
    maxConcurrentTurns: env.WEB_AGENT_HUB_MAX_CONCURRENT_TURNS,
    maxInteractiveOverflowSlots: env.WEB_AGENT_HUB_INTERACTIVE_OVERFLOW_SLOTS,
    maxQueuedTurns: env.WEB_AGENT_HUB_MAX_QUEUED_TURNS,
    workspacesMap,
    workspacesBaseRoot,
    managedReposRoot,
    getModels: async () => {
      const models = await collectAvailableModels(ctx, { contextLimits: modelContextLimits });
      const defaultModel = readDshDefaultModel(ctx);
      return { models, modelsSource: models.length > 0 ? 'live' : 'fallback', ...(defaultModel ? { defaultModel } : {}) };
    },
    getWorkspaceTree: () => collectWorkspaceTree(ctx, { managedReposRoot }),
    getMcpServers: async () => {
      const getSvc = (key) => (typeof ctx.get === 'function' ? ctx.get(key) : undefined) || ctx[key];
      const mcpSvc = getSvc('mcp') || getSvc('mcpService');
      if (mcpSvc && typeof mcpSvc.listServers === 'function') {
        const list = await Promise.resolve(mcpSvc.listServers()).catch(() => null);
        if (Array.isArray(list)) return list;
      }
      return null;
    },
    readSessionHistory: (dshSessionId) => readDshSessionHistory(ctx, dshSessionId),
    // Intentional upstream gap: DSH sessionPersistence only exposes an event reader, not journal file size.
    getSessionJournalBytes: null,
    onSessionBound: (dshSessionId, hubSessionId) => {
      if (dshSessionId && hubSessionId) {
        dshToHubSession.set(String(dshSessionId), String(hubSessionId));
      }
    },
    getUpdateStatus: typeof opts.getUpdateStatus === 'function' ? opts.getUpdateStatus : null,
    getControlPlaneInfo: typeof opts.getControlPlaneInfo === 'function' ? opts.getControlPlaneInfo : createDshControlPlaneInfo(ctx, { opts, config, env }),
    onUpdateRequested: typeof opts.onUpdateRequested === 'function' ? opts.onUpdateRequested : null,
    onActiveSessions: typeof opts.onActiveSessions === 'function' ? opts.onActiveSessions : null,
    externalDrainingSessions: opts.externalDrainingSessions || config.externalDrainingSessions || null,
    runner,
    logger: ctx.logger || console,
    fetchImpl: opts.fetchImpl || config.fetchImpl,
    WebSocketImpl: opts.WebSocketImpl || config.WebSocketImpl,
    azureAuthController: opts.azureAuthController || config.azureAuthController,
    azureAuthOptions: opts.azureAuthOptions || config.azureAuthOptions,
    githubAuthController: opts.githubAuthController || config.githubAuthController,
    githubAuthOptions: { env, ...config.githubAuthOptions, ...opts.githubAuthOptions },
  });

  // Real-time App -> Web mirroring for sessions currently bound to a web session
  const unsubMirrorStream = typeof ctx.on === 'function'
    ? ctx.on('agent/assistant-stream', ({ agent, frame } = {}) => {
      const dshId = resolveAgentSessionId(agent);
      if (!dshId || runner.getActiveTurn(dshId)) return;
      const hubSessionId = dshToHubSession.get(dshId);
      if (!hubSessionId || bridge.isSessionBusy(hubSessionId)) return;
      if (frame && frame.type === 'chunk' && frame.chunk && frame.chunk.type === 'text-delta' && frame.chunk.text) {
        bridge.publishToSession(hubSessionId, 'turn.delta', `app_${dshId}`, { delta: frame.chunk.text });
      }
    })
    : null;

  const unsubMirrorEvent = typeof ctx.on === 'function'
    ? ctx.on('session/event', (session, event) => {
      const dshId = session && session.id;
      if (!dshId || !event || runner.getActiveTurn(dshId)) return;
      const hubSessionId = dshToHubSession.get(dshId);
      if (!hubSessionId || bridge.isSessionBusy(hubSessionId)) return;
      if (event.type === 'user/message' && event.data) {
        if (!isHumanUserMessage(event.data)) return;
        const text = stripSystemInjections(extractTextBlocks(event.data.content));
        if (text) {
          bridge.publishToSession(hubSessionId, 'session.message', '', {
            message: {
              messageId: String(event.data.id || `app_u_${Date.now()}`),
              role: 'user',
              content: text,
              hostTaskContextChecked: true,
              createdAt: event.time ? new Date(event.time).toISOString() : new Date().toISOString(),
            },
          });
        }
      } else if (event.type === 'assistant/message' && event.data) {
        const msg = event.data.message || event.data;
        const text = extractTextBlocks(msg && msg.content);
        if (text) {
          bridge.publishToSession(hubSessionId, 'session.message', '', {
            message: {
              messageId: String((msg && msg.id) || `app_a_${Date.now()}`),
              role: 'assistant',
              content: text,
              createdAt: event.time ? new Date(event.time).toISOString() : new Date().toISOString(),
            },
          });
        }
      } else if (event.type === 'tool/call' && event.data && event.data.name) {
        bridge.publishToSession(hubSessionId, 'turn.tool', `app_${dshId}`, {
          label: `正在调用 ${event.data.name}…`,
        });
      }
    })
    : null;

  // Intercept approval waterfall BEFORE DSH Desktop UI (prepend: true) only for turns
  // owned by this hub bridge; delegate all other DSH Desktop agents via next() so native UI stays intact.
  const offApproval = ctx.on('approval/request', async (req, next) => {
    const reqSessionId = resolveAgentSessionId(req && req.agent);
    const active = reqSessionId ? runner.getActiveTurn(reqSessionId) : null;
    if (!active) {
      return typeof next === 'function' ? next() : 'unavailable';
    }
    const toolName = req.toolName || '';
    // DSH's ApprovalRequest has a runtime-qualified toolName, but no permission kind.
    const registeredHubTool = ((SUPER_MASTER_PROJECT_TOOLS.has(toolName) && active.member?.role === 'owner')
      || isTurnReadonlyDiagnostic(toolName) || (active.allowReadonlyDiagnostics === true && isReadonlyDiagnosticTool(toolName)))
      && !req.serverName && (req.kind == null || req.kind === 'custom-tool') && active.ownsRegisteredHubTool(toolName);
    const kind = registeredHubTool ? 'custom-tool'
      : req.kind ?? (isAdoMcpTool(String(toolName).trim().toLowerCase()) ? 'mcp' : undefined);
    if (active.isHostAction === true) {
      const outcome = evaluateDshHostActionApproval({ toolName, summary: formatApprovalReason(req), permissionRequest: { ...req, kind }, member: active.member });
      active.recordApproval?.(outcome, 0);
      return outcome;
    }
    const approvalStartedAt = Date.now();
    const outcome = await bridge.requestWebApproval({
      sessionId: active.sessionId, participantId: active.participantId, turnId: active.turnId || '',
      member: active.member, executionMode: active.executionMode || 'hitl', localEditPolicy: active.localEditPolicy || '',
      toolName, permissionRequest: { ...req, kind, registeredHubTool }, summary: formatApprovalReason(req), signal: req && req.signal,
    });
    active.recordApproval?.(outcome, Date.now() - approvalStartedAt);
    return outcome;
  }, { prepend: true });

  // Intercept user-questions (ask_user_question) waterfall BEFORE DSH Desktop UI for hub-owned turns.
  const offQuestions = ctx.on('user-questions/request', async (req, next) => {
    const reqSessionId = resolveAgentSessionId(req && req.agent);
    const active = reqSessionId ? runner.getActiveTurn(reqSessionId) : null;
    if (!active) {
      return typeof next === 'function' ? next() : Promise.reject(new Error('No user-questions answerer available.'));
    }
    if (active.isHostAction === true) {
      throw new Error(UNATTENDED_AUTOPILOT_QUESTION_REJECTION);
    }
    const rawQuestions = Array.isArray(req && req.questions) ? req.questions : [];
    const unattendedAutopilot = active.executionMode === 'autopilot'
      && !isRestrictedToolMode({ executionMode: active.executionMode, localEditPolicy: active.localEditPolicy });
    if (unattendedAutopilot && !rawQuestions.some(isApprovalOrBoundaryQuestion)) {
      bridge.publishToSession(active.sessionId, 'turn.tool', active.turnId || '', {
        label: '无人值守模式已跳过常规交互提问，继续自主推进…',
      });
      throw new Error(UNATTENDED_AUTOPILOT_QUESTION_REJECTION);
    }
    const questions = rawQuestions.map((q) => {
      const display = q && q.intent && q.intent.display;
      const pickLocale = (obj, fallback) => (obj && typeof obj === 'object' ? String(obj.zh || obj['zh-CN'] || obj.en || fallback || '') : fallback);
      return {
        id: String(q.id || ''), header: q.header ? String(q.header) : '',
        question: pickLocale(display && display.question, q.question || ''),
        detail: pickLocale(display && display.detail, q.detail || ''),
        multiSelect: Boolean(q.multiSelect), allowCustom: !(q.intent && q.intent.kind === 'approval'),
        options: Array.isArray(q.options) ? q.options.map((opt) => ({ label: String(opt.label || ''), description: opt.description ? String(opt.description) : '' })) : [],
      };
    });
    return bridge.requestWebQuestions({
      sessionId: active.sessionId,
      participantId: active.participantId,
      turnId: active.turnId || '',
      questions,
      signal: req && req.signal,
    });
  }, { prepend: true });

  bridge.start().catch((err) => {
    ctx.logger?.error?.('[web-agent-hub] failed to start bridge:', err);
    if (typeof opts.onBridgeStartError === 'function') {
      try { opts.onBridgeStartError(err); } catch {}
    }
  });

  let mirrorUnsubscribed = false;
  const unsubscribeMirrors = () => {
    if (mirrorUnsubscribed) return;
    mirrorUnsubscribed = true;
    if (typeof unsubMirrorStream === 'function') try { unsubMirrorStream(); } catch {}
    if (typeof unsubMirrorEvent === 'function') try { unsubMirrorEvent(); } catch {}
  };

  let stopped = false;
  if (legacyOwner) legacyOwner.users++;
  const stop = async ({ preserveSharedHandles = false } = {}) => {
    if (stopped) return;
    stopped = true;
    try { sleepInhibitor.stop(); } catch {}
    unsubscribeMirrors();
    if (typeof offApproval === 'function') try { offApproval(); } catch {}
    if (typeof offQuestions === 'function') try { offQuestions(); } catch {}
    if (!sharedSessionMap) dshToHubSession.clear();
    try { bridge.stop(); } catch {}
    await runner.dispose({ preserveSharedHandles: preserveSharedHandles || Boolean(legacyOwner) }).catch(() => {});
    if (legacyOwner && --legacyOwner.users === 0 && !preserveSharedHandles) await disposeAgentHandles(legacyOwner.handles);
  };

  const drain = (onDrained) => {
    if (stopped) {
      if (typeof onDrained === 'function') queueMicrotask(() => { try { onDrained(); } catch {} });
      return;
    }
    // Release desktop mirroring immediately so the newly started runtime owns mirroring without duplicates.
    unsubscribeMirrors();
    bridge.startDraining(onDrained);
  };

  const getActiveSessionIds = () => [...new Set(Array.from(bridge.activeSessionTurns.values(), (entry) => entry.sessionId))];

  const getBusyDiagnostics = () => {
    let queuedTurns = 0;
    for (const q of bridge.sessionQueues.values()) {
      if (Array.isArray(q)) queuedTurns += q.length;
    }
    return {
      activeTurns: bridge.activeTurns.size,
      activeSessionTurns: bridge.activeSessionTurns.size,
      pendingApprovals: bridge.pendingApprovals.size,
      pendingQuestions: bridge.pendingQuestions.size,
      queuedTurns,
    };
  };

  const isBusy = () => {
    const diag = getBusyDiagnostics();
    return (
      diag.activeTurns > 0 ||
      diag.activeSessionTurns > 0 ||
      diag.pendingApprovals > 0 ||
      diag.pendingQuestions > 0 ||
      diag.queuedTurns > 0
    );
  };

  return {
    version: effectiveVersion,
    bridge,
    runner,
    isBusy,
    getBusyDiagnostics,
    getActiveSessionIds,
    drain,
    stop,
  };
}

export { WebAgentHubBridge, buildPeerMessagePrompt, SleepInhibitor };

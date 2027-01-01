import { stripVTControlCharacters } from 'node:util';
import { isTurnLifecycleToolName } from '../../shared/policy.mjs';
import { fingerprintRunawayArgs, fingerprintRunawayOutcome, hasRunawayOutcome } from '../../shared/runawayGuard.mjs';
import { classifyToolFailure } from '../../shared/tool-telemetry.mjs';

const MAX_CATALOG_ENTRIES = 512;
const MAX_ACTIVE_SUBAGENTS = 32;
const MAX_ACTIVE_SUBAGENT_TOOLS = 128;
const MAX_ANCESTOR_DEPTH = 16;
export const DSH_SUBAGENT_HINT_THROTTLE_MS = 1500;
export const DSH_SUBAGENT_THINKING_THROTTLE_MS = 6000;

function sanitizeText(raw, maxLen = 160) {
  return stripVTControlCharacters(String(raw ?? ''))
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

/**
 * Sanitize subagent display labels so `web/live-stream-timeline.js` `parseSubagentNote()`
 * always matches `子代理 <name>（第 N 步）：...` and `子代理启动/完成/失败：<name>（共 N 步）`.
 */
export function sanitizeSubagentLabel(raw, maxLen = 48) {
  const cleaned = sanitizeText(raw, maxLen * 2)
    .replace(/：/g, ':')
    .replace(/（/g, '(')
    .replace(/）/g, ')')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.slice(0, maxLen).trim();
}

export function formatDshSubagentLabel({ name = '', label = '', fallback = 'subagent' } = {}) {
  const cleanName = sanitizeSubagentLabel(name, 32);
  const cleanLabel = sanitizeSubagentLabel(label, 48);
  if (cleanName && cleanLabel) {
    if (cleanLabel.toLowerCase().includes(cleanName.toLowerCase())) return cleanLabel;
    return sanitizeSubagentLabel(`${cleanName} · ${cleanLabel}`, 48) || cleanName;
  }
  return cleanName || cleanLabel || sanitizeSubagentLabel(fallback, 48) || 'subagent';
}

export function extractDshToolDetail(toolName, rawArgs) {
  let args = {};
  if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
    args = rawArgs;
  } else if (typeof rawArgs === 'string' && rawArgs.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(rawArgs);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed;
    } catch {
      args = {};
    }
  }
  const name = String(toolName || '').trim().toLowerCase();
  let detail = '';
  if (name === 'powershell' || name === 'bash' || name === 'shell' || name === 'exec') {
    detail = String(args.description || args.command || args.cmd || '');
  } else if (['view', 'edit', 'create', 'write', 'read', 'read_file', 'write_file', 'edit_file'].includes(name)) {
    detail = String(args.path || args.fileName || args.filePath || args.file_path || '');
  } else if (['grep', 'rg', 'glob', 'search', 'find'].includes(name)) {
    detail = String(args.pattern || args.query || args.path || '');
  } else if (name === 'task_complete') {
    detail = String(args.summary || '');
  } else {
    for (const key of ['fileName', 'description', 'summary', 'path', 'filePath', 'file_path', 'query', 'pattern', 'command', 'name', 'url']) {
      if (args[key]) {
        detail = String(args[key]);
        break;
      }
    }
  }
  return sanitizeText(detail, 120);
}

export function createDshSubagentCatalogCache(maxEntries = MAX_CATALOG_ENTRIES) {
  const entries = new Map();
  return {
    get(childId) {
      const id = String(childId || '').trim();
      if (!id || !entries.has(id)) return null;
      const value = entries.get(id);
      entries.delete(id);
      entries.set(id, value);
      return value;
    },
    record(childId, patch = {}) {
      const id = String(childId || '').trim();
      if (!id || !patch || typeof patch !== 'object') return null;
      const prev = entries.get(id) || {};
      const next = {
        parentSessionId: String(patch.parentSessionId || prev.parentSessionId || '').trim(),
        name: String(patch.name || prev.name || '').trim(),
        label: String(patch.label || prev.label || '').trim(),
        mode: String(patch.mode || prev.mode || '').trim(),
        provider: String(patch.provider || prev.provider || '').trim(),
        agentPreset: String(patch.agentPreset || prev.agentPreset || '').trim(),
      };
      if (entries.has(id)) entries.delete(id);
      else if (entries.size >= maxEntries) entries.delete(entries.keys().next().value);
      entries.set(id, next);
      return next;
    },
    size() {
      return entries.size;
    },
  };
}

function getService(ctx, key) {
  if (!ctx) return undefined;
  return (typeof ctx.get === 'function' ? ctx.get(key) : undefined) || ctx[key];
}

function isSeededEvent(session, event) {
  return Number.isInteger(session?.inheritedEventCount)
    && Number.isInteger(event?.seq)
    && event.seq < session.inheritedEventCount;
}

function readProjectedCatalogEntry(ctx, parentSessionId, childId) {
  const projections = getService(ctx, 'sessionProjections');
  const sessionsSvc = getService(ctx, 'sessions');
  if (!projections || typeof projections.getProjections !== 'function' || !sessionsSvc || typeof sessionsSvc.get !== 'function') {
    return null;
  }
  try {
    const parentSession = sessionsSvc.get(parentSessionId);
    if (!parentSession) return null;
    const res = projections.getProjections(parentSession, ['subagentCatalog']);
    const list = res && !('error' in res) ? res.values?.subagentCatalog : null;
    if (!Array.isArray(list)) return null;
    return list.find((item) => item && String(item.id || item.childId || '') === childId) || null;
  } catch {
    return null;
  }
}

function readProjectedChildIdentity(ctx, childSession) {
  const projections = getService(ctx, 'sessionProjections');
  if (!childSession || !projections || typeof projections.getProjections !== 'function') return null;
  try {
    const res = projections.getProjections(childSession, ['subagent']);
    return res && !('error' in res) ? (res.values?.subagent || null) : null;
  } catch {
    return null;
  }
}

function resolveSessionRecord(ctx, sessionId, fallbackSession = null) {
  if (fallbackSession && String(fallbackSession.id || '') === sessionId) return fallbackSession;
  const agentsSvc = getService(ctx, 'agents');
  const liveAgent = agentsSvc && typeof agentsSvc.get === 'function' ? agentsSvc.get(sessionId) : null;
  if (liveAgent?.session) return liveAgent.session;
  const sessionsSvc = getService(ctx, 'sessions');
  return sessionsSvc && typeof sessionsSvc.get === 'function' ? sessionsSvc.get(sessionId) : null;
}

function resolveToolResultPayload(event) {
  const message = event?.data?.message;
  const blocks = Array.isArray(message?.content) ? message.content : [];
  const failed = message?.isError === true
    || blocks.some((block) => block?.isError === true)
    || Boolean(event?.data?.error);
  const callId = [
    message?.toolCallId,
    blocks.find((block) => typeof block?.toolCallId === 'string' && block.toolCallId.trim())?.toolCallId,
    message?.source?.callId,
    message?.callId,
    event?.data?.callId,
  ].find((value) => typeof value === 'string' && value.trim()) || '';
  const toolName = String(
    event?.data?.name || event?.data?.toolName || message?.toolName || message?.name || '',
  ).trim();
  return { message, blocks, failed, callId: String(callId).trim(), toolName };
}

export function createDshSubagentObserver({
  ctx,
  rootSessionId,
  catalogCache = createDshSubagentCatalogCache(),
  isTurnActive = () => true,
  onTool,
  onSubagentEvent,
  onDeliveryLifecycle,
  now = Date.now,
  throttleMs = DSH_SUBAGENT_HINT_THROTTLE_MS,
  thinkingThrottleMs = DSH_SUBAGENT_THINKING_THROTTLE_MS,
} = {}) {
  const rootId = String(rootSessionId || '').trim();
  const activeSubagents = new Map();
  const ignoredLifecycleCallIds = new Set();
  let disposed = false;

  function resolveLiveRootId(sessionId) {
    const id = String(sessionId || '').trim();
    if (!id) return '';
    const agentsSvc = getService(ctx, 'agents');
    const subagentsSvc = getService(ctx, 'subagents');
    const liveAgent = agentsSvc && typeof agentsSvc.get === 'function' ? agentsSvc.get(id) : null;
    if (!liveAgent || !subagentsSvc || typeof subagentsSvc.rootOf !== 'function') return '';
    try {
      const liveRoot = subagentsSvc.rootOf(liveAgent);
      return String(liveRoot?.id || liveRoot?.session?.id || '').trim();
    } catch {
      return '';
    }
  }

  function resolveParentOf(sessionId, sessionObj = null, explicitParentId = '') {
    if (explicitParentId) return explicitParentId;
    const header = sessionObj?.header || resolveSessionRecord(ctx, sessionId)?.header || null;
    if (header) {
      if (header.origin !== 'subagent') return '';
      if (header.parentSession) return String(header.parentSession).trim();
    }
    return catalogCache.get(sessionId)?.parentSessionId || '';
  }

  function isSessionOrDescendant(sessionId, sessionObj = null) {
    const startId = String(sessionId || '').trim();
    if (!rootId || !startId) return false;
    if (startId === rootId) return true;
    const visited = new Set([startId]);
    let cursor = startId;
    let cursorSession = sessionObj;
    for (let depth = 0; depth < MAX_ANCESTOR_DEPTH; depth += 1) {
      const liveRootId = resolveLiveRootId(cursor);
      if (liveRootId) return liveRootId === rootId;
      const parentId = resolveParentOf(cursor, cursorSession);
      if (!parentId || visited.has(parentId)) return false;
      if (parentId === rootId) return true;
      visited.add(parentId);
      cursor = parentId;
      cursorSession = null;
    }
    return false;
  }

  function belongsToRoot(childId, sessionObj = null, explicitParentId = '') {
    const id = String(childId || '').trim();
    if (!rootId || !id || id === rootId) return false;
    const header = sessionObj?.header || resolveSessionRecord(ctx, id)?.header || null;
    if (header && header.origin !== 'subagent') return false;
    const liveRootId = resolveLiveRootId(id);
    if (liveRootId) return liveRootId === rootId;
    if (explicitParentId) {
      if (explicitParentId === rootId) return true;
      const parentLiveRootId = resolveLiveRootId(explicitParentId);
      if (parentLiveRootId) return parentLiveRootId === rootId;
      return isSessionOrDescendant(explicitParentId);
    }
    return isSessionOrDescendant(id, sessionObj);
  }

  function resolveSubagentMeta(childId, sessionObj = null, explicitParentId = '') {
    const id = String(childId || '').trim();
    const cached = catalogCache.get(id) || {};
    const liveSession = resolveSessionRecord(ctx, id, sessionObj);
    const parentId = String(explicitParentId || cached.parentSessionId || liveSession?.header?.parentSession || '').trim();
    let name = cached.name || '';
    let label = cached.label || '';
    let agentPreset = cached.agentPreset || String(liveSession?.header?.agentPreset || '').trim();

    if (!name) {
      const agentsSvc = getService(ctx, 'agents');
      const subagentsSvc = getService(ctx, 'subagents');
      const liveAgent = agentsSvc && typeof agentsSvc.get === 'function' ? agentsSvc.get(id) : null;
      if (liveAgent && subagentsSvc && typeof subagentsSvc.namesOf === 'function') {
        try {
          const names = subagentsSvc.namesOf(liveAgent);
          if (names?.self && names.self !== id && names.self !== 'lead') {
            name = String(names.self).trim();
          }
        } catch {}
      }
    }

    if ((!name || !label) && parentId) {
      const projected = readProjectedCatalogEntry(ctx, parentId, id);
      if (projected) {
        if (!name && projected.name) name = String(projected.name).trim();
        if (!label && projected.label) label = String(projected.label).trim();
      }
    }

    if (!label && liveSession) {
      const identity = readProjectedChildIdentity(ctx, liveSession);
      if (identity?.label) label = String(identity.label).trim();
      else if (liveSession.header?.title) label = String(liveSession.header.title).trim();
    }

    if (parentId || name || label || agentPreset) {
      catalogCache.record(id, { parentSessionId: parentId, name, label, agentPreset });
    }

    const hasExplicitLabel = Boolean(sanitizeSubagentLabel(name, 32) || sanitizeSubagentLabel(label, 48));
    return {
      displayLabel: formatDshSubagentLabel({ name, label, fallback: 'subagent' }),
      hasExplicitLabel,
      agentType: sanitizeSubagentLabel(agentPreset || name || '', 48),
      parentSessionId: parentId,
    };
  }

  function ensureActiveEntry(childId, sessionObj = null, explicitParentId = '') {
    let entry = activeSubagents.get(childId);
    if (entry) return entry;
    const meta = resolveSubagentMeta(childId, sessionObj, explicitParentId);
    if (activeSubagents.size >= MAX_ACTIVE_SUBAGENTS) {
      activeSubagents.delete(activeSubagents.keys().next().value);
    }
    entry = {
      label: meta.displayLabel,
      hasExplicitLabel: meta.hasExplicitLabel,
      agentType: meta.agentType,
      steps: 0,
      toolIds: new Map(),
      lastHintAt: 0,
      lastThinkingHintAt: 0,
      activeRunId: '',
    };
    activeSubagents.set(childId, entry);
    return entry;
  }

  function emitDisplayLifecycle(childId, status) {
    if (typeof onDeliveryLifecycle !== 'function') return;
    onDeliveryLifecycle({
      kind: 'subagent',
      ref: String(childId || 'subagent').slice(0, 120),
      status,
      source: {
        adapter: 'dsh',
        channel: 'subagent_display',
        authoritative: false,
        deliveryBound: false,
        readOnlyScopeVerified: false,
        unsupportedReason: 'dsh_subagent_display_only',
      },
    });
  }

  function handleSubagentStart(info) {
    if (disposed || !info || typeof info !== 'object') return;
    const childId = String(info.id || '').trim();
    const parentId = String(info.parentSessionId || '').trim();
    if (!childId) return;
    if (parentId) {
      catalogCache.record(childId, { parentSessionId: parentId, provider: info.provider || '' });
    }
    if (!isTurnActive() || !belongsToRoot(childId, null, parentId)) return;
    const meta = resolveSubagentMeta(childId, null, parentId);
    if (!activeSubagents.has(childId) && activeSubagents.size >= MAX_ACTIVE_SUBAGENTS) {
      activeSubagents.delete(activeSubagents.keys().next().value);
    }
    const entry = {
      label: meta.displayLabel,
      hasExplicitLabel: meta.hasExplicitLabel,
      agentType: meta.agentType,
      steps: 0,
      toolIds: new Map(),
      lastHintAt: 0,
      lastThinkingHintAt: 0,
      activeRunId: String(info.runId || '').trim(),
    };
    activeSubagents.set(childId, entry);
    onTool?.(`子代理启动：${entry.label}`);
    onSubagentEvent?.({
      type: 'started',
      subId: childId,
      label: entry.label,
      ...(entry.agentType ? { agentType: entry.agentType } : {}),
      steps: 0,
      at: now(),
    });
    emitDisplayLifecycle(childId, 'in_progress');
  }

  function handleSubagentEnd(info) {
    if (disposed || !info || typeof info !== 'object') return;
    const childId = String(info.id || '').trim();
    const parentId = String(info.parentSessionId || '').trim();
    if (!childId) return;
    if (!isTurnActive()) return;
    const entry = activeSubagents.get(childId);
    if (!entry && !belongsToRoot(childId, null, parentId)) return;
    const runId = String(info.runId || '').trim();
    if (entry?.activeRunId && runId && entry.activeRunId !== runId) return;
    const meta = entry ? null : resolveSubagentMeta(childId, null, parentId);
    const label = entry?.label || meta?.displayLabel || 'subagent';
    const agentType = entry?.agentType || meta?.agentType || '';
    const finalSteps = entry ? Number(entry.steps) || 0 : 0;
    activeSubagents.delete(childId);
    const stopReason = String(info.stopReason || '').trim().toLowerCase();
    const failed = Boolean(stopReason && stopReason !== 'completed');
    const stage = failed ? '子代理失败' : '子代理完成';
    onTool?.(finalSteps > 0 ? `${stage}：${label}（共 ${finalSteps} 步）` : `${stage}：${label}`);
    onSubagentEvent?.({
      type: failed ? 'failed' : 'completed',
      subId: childId,
      label,
      ...(agentType ? { agentType } : {}),
      steps: finalSteps,
      at: now(),
    });
    emitDisplayLifecycle(childId, failed ? 'failed' : 'completed');
  }

  function observeSessionEvent(session, event) {
    if (disposed || !session || !event || typeof event !== 'object') return;
    if (isSeededEvent(session, event)) return;
    const sid = String(session.id || '').trim();
    if (!sid) return;

    if (event.type === 'subagent/descriptor' && session.header?.origin === 'subagent') {
      const parentId = String(session.header?.parentSession || '').trim();
      catalogCache.record(sid, {
        parentSessionId: parentId,
        label: event.data?.label || '',
        mode: event.data?.mode || '',
        provider: event.data?.provider || '',
        agentPreset: session.header?.agentPreset || '',
      });
      return;
    }

    if (event.type === 'subagent/catalog' && event.data?.childId) {
      if (sid !== rootId && !belongsToRoot(sid, session)) return;
      const childId = String(event.data.childId).trim();
      const recorded = catalogCache.record(childId, {
        parentSessionId: sid,
        name: event.data.name || '',
        label: event.data.label || '',
        mode: event.data.mode || '',
      });
      const active = activeSubagents.get(childId);
      if (active && !active.hasExplicitLabel && active.steps === 0 && recorded) {
        const upgraded = formatDshSubagentLabel({ name: recorded.name, label: recorded.label, fallback: active.label });
        if (upgraded && upgraded !== 'subagent') {
          active.label = upgraded;
          active.hasExplicitLabel = true;
          if (!active.agentType && recorded.name) active.agentType = sanitizeSubagentLabel(recorded.name, 48);
        }
      }
      return;
    }

    if (sid === rootId) return;
    if (!belongsToRoot(sid, session)) return;
    if (!isTurnActive()) return;

    if (event.type === 'tool/call' && event.data?.name) {
      const rawName = String(event.data.name).trim();
      const callId = typeof event.data.callId === 'string' && event.data.callId.trim() ? event.data.callId.trim() : '';
      if (!rawName) return;
      if (isTurnLifecycleToolName(rawName)) {
        if (callId) {
          const ignoredKey = `${sid}:${callId}`;
          if (ignoredLifecycleCallIds.size >= MAX_ACTIVE_SUBAGENT_TOOLS) {
            ignoredLifecycleCallIds.delete(ignoredLifecycleCallIds.values().next().value);
          }
          ignoredLifecycleCallIds.add(ignoredKey);
        }
        return;
      }
      const entry = ensureActiveEntry(sid, session);
      if (callId) {
        if (entry.toolIds.has(callId)) return;
        if (entry.toolIds.size >= MAX_ACTIVE_SUBAGENT_TOOLS) {
          entry.toolIds.delete(entry.toolIds.keys().next().value);
        }
        entry.toolIds.set(callId, rawName);
      }
      entry.steps += 1;
      const eventAt = Number.isFinite(event.time) ? event.time : now();
      onSubagentEvent?.({
        type: 'step',
        subId: sid,
        label: entry.label,
        ...(entry.agentType ? { agentType: entry.agentType } : {}),
        steps: entry.steps,
        toolName: rawName,
        callId,
        argsHash: fingerprintRunawayArgs(event.data.arguments),
        at: eventAt,
      });
      const currentNow = now();
      if (!entry.lastHintAt || currentNow - entry.lastHintAt >= throttleMs) {
        entry.lastHintAt = currentNow;
        const toolName = sanitizeText(rawName, 60) || 'tool';
        const detail = extractDshToolDetail(rawName, event.data.arguments);
        const prefix = `子代理 ${entry.label}（第 ${entry.steps} 步）`;
        onTool?.(detail ? `${prefix}：正在调用 ${toolName}：${detail}` : `${prefix}：正在调用 ${toolName}…`);
      }
      return;
    }

    if (event.type === 'tool/result') {
      const { message, failed, callId, toolName } = resolveToolResultPayload(event);
      if (!callId) return;
      const ignoredKey = `${sid}:${callId}`;
      if (ignoredLifecycleCallIds.delete(ignoredKey) || (toolName && isTurnLifecycleToolName(toolName))) return;
      const entry = activeSubagents.get(sid);
      const subToolName = sanitizeText(toolName || entry?.toolIds?.get(callId) || '', 80);
      const outcome = fingerprintRunawayOutcome(
        failed ? false : message ? true : undefined,
        message?.content ?? event.data?.result,
        event.data?.error ?? event.data?.result?.error,
        { toolName: subToolName },
      );
      onSubagentEvent?.({
        type: 'tool_finish',
        subId: sid,
        callId,
        ...(subToolName ? { toolName: subToolName } : {}),
        success: !failed,
        ...(failed ? {
          errorKind: classifyToolFailure(
            event.data?.error,
            event.data?.result,
            message,
            ...(Array.isArray(message?.content) ? message.content.slice(0, 3) : []),
          ),
        } : {}),
        at: Number.isFinite(event.time) ? event.time : now(),
        ...(hasRunawayOutcome(outcome) ? outcome : {}),
      });
    }
  }

  function observeAssistantStream(evAgent, frame) {
    if (disposed || !evAgent || !frame || frame.type !== 'chunk' || frame.chunk?.type !== 'reasoning-delta') return;
    if (!isTurnActive()) return;
    const sid = String((evAgent.session && evAgent.session.id) || evAgent.id || '').trim();
    if (!sid || sid === rootId) return;
    if (!belongsToRoot(sid, evAgent.session || null)) return;
    const entry = ensureActiveEntry(sid, evAgent.session || null);
    const currentNow = now();
    const lastActivityAt = Math.max(entry.lastHintAt, entry.lastThinkingHintAt);
    if (lastActivityAt && currentNow - lastActivityAt < thinkingThrottleMs) return;
    entry.lastThinkingHintAt = currentNow;
    const prefix = entry.steps > 0 ? `子代理 ${entry.label}（第 ${entry.steps} 步）` : `子代理 ${entry.label}`;
    onTool?.(`${prefix}：正在深度思考…`);
  }

  const unsubStart = typeof ctx?.on === 'function' ? ctx.on('subagent/start', handleSubagentStart) : null;
  const unsubEnd = typeof ctx?.on === 'function' ? ctx.on('subagent/end', handleSubagentEnd) : null;

  return {
    observeSessionEvent,
    observeAssistantStream,
    dispose() {
      if (disposed) return;
      disposed = true;
      activeSubagents.clear();
      ignoredLifecycleCallIds.clear();
      if (typeof unsubStart === 'function') unsubStart();
      if (typeof unsubEnd === 'function') unsubEnd();
    },
  };
}

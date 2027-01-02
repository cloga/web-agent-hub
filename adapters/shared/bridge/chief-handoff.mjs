const MAX_SUMMARY_CHARS = 200;
const MAX_PROMPT_CHARS = 8000;
const APPROVAL_PREVIEW_CHARS = 360;
import { buildDeviceSensoryTools } from './device-tools.mjs';
import { buildQuickSummaryTool } from './quick-summary.mjs';
import { buildGitReadonlyTool } from './git-readonly.mjs';
import { observeDirectSchemas } from '../contextFootprint.mjs';
import { buildBackgroundResearchTool, VOICE_BACKGROUND_MESSAGE } from './voice-background-research.mjs';
import { buildHumanDecisionTools } from './decision-tools.mjs';
import { buildAskHostReadonlyTool } from './host-readonly-ask.mjs';
import { buildReadHostActionResultTool, buildRunHostActionTool } from './host-action.mjs';
import { buildReadA2aPayloadTool, extractA2aPayloadFields } from './a2a-payload.mjs';

const DEFAULT_WAIT_TIMEOUT_SECONDS = 60;
const MAX_WAIT_TIMEOUT_SECONDS = 90;
const DEFAULT_POLL_INTERVAL_MS = 2000;
const TERMINAL_HANDOFF_STATUSES = new Set(['completed', 'failed', 'cancelled']);

function voiceHandoffMessage(data = {}, scope, pending = false) {
  const privateResult = data.privacyGated || data.highPrivacy;
  if (pending) {
    return '只说“需要你在网页端确认一下。”立即结束本轮。' + (privateResult ? '仅在网页查看结果，不公放。' : '');
  }
  if (privateResult) return '提示用户在网页端查看结果，不公放。';
  if (scope === 'readonly' && data.turnId) return VOICE_BACKGROUND_MESSAGE;
  if (data.alreadySubmitted) return '只说“之前已提交，正在处理。”不重复提交。';
  if (data.authMode === 'voiceprint_owner_low_risk_auto') return '简短说明已通过声纹验证，已转交处理，开发仍需审查。';
  return '简短说明当前状态，立即结束本轮，不念编号、不再调用工具。';
}

function sleepAbortable(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    };
    const onAbort = () => {
      clearTimeout(timer);
      finish();
    };
    const timer = setTimeout(finish, ms);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function fetchChiefHandoffResult(bridge, { sourceSessionId, turnId, signal = null }) {
  const path = `/api/super-master/handoff/${encodeURIComponent(turnId)}?sourceSessionId=${encodeURIComponent(sourceSessionId)}`;
  return bridge._hubApiRequest('GET', path, null, { signal });
}

export async function pollChiefHandoffResult(bridge, {
  sourceSessionId,
  turnId,
  timeoutMs = DEFAULT_WAIT_TIMEOUT_SECONDS * 1000,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  signal = null,
} = {}) {
  const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0);
  const interval = Math.max(10, Number(pollIntervalMs) || DEFAULT_POLL_INTERVAL_MS);
  let lastRes = null;

  while (true) {
    if (signal?.aborted) {
      return { ok: false, aborted: true, status: lastRes?.data?.status || 'running', error: 'Aborted while waiting for Chief reply.' };
    }
    const res = await fetchChiefHandoffResult(bridge, { sourceSessionId, turnId, signal });
    if (signal?.aborted) {
      return { ok: false, aborted: true, status: lastRes?.data?.status || 'running', error: 'Aborted while waiting for Chief reply.' };
    }
    lastRes = res;
    if (!res?.ok) {
      return {
        ok: false,
        httpStatus: res?.httpStatus || 500,
        code: res?.code || res?.data?.code || 'HANDOFF_READBACK_FAILED',
        error: res?.error || res?.data?.error || 'Failed to read Chief handoff result.',
      };
    }
    const status = String(res.data?.status || 'pending');
    if (TERMINAL_HANDOFF_STATUSES.has(status)) {
      return { ok: true, timedOut: false, ...res.data, ...extractA2aPayloadFields(res.data) };
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return { ok: true, timedOut: true, ...res.data, ...extractA2aPayloadFields(res.data) };
    }
    await sleepAbortable(Math.min(interval, remaining), signal);
  }
}

export function buildHandoffToChiefTool(bridge, {
  sessionId,
  turnId,
  participantId = '',
  member = null,
  executionMode = 'hitl',
  isVoiceTurn = false,
  submittedTurnIds = null,
  signal = null,
  onTool = null,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
} = {}) {
  return {
    name: 'handoff_to_chief',
    description: 'Hand off a redacted structured request to Chief. Prefer list_devices, get_host_telemetry or device_get_diagnostics for status/logs, ask_host_readonly for one host, run_host_action for approved writes outside voice. Voice: use scope="readonly" with readonlyCategory for diagnostics. Low-risk research, requirements or isolated development/PR may use scope="action" without actionCategory. Only the Hub decides Owner auto-approval; never copy speech or private details. 语音前台用 summary 和 prompt 简述现象、目标、约束与预期结果，不替 Chief 指定实现路径，不重复 Hub 自动附加的[隐私脱敏护栏]。用一句话如实转述 decisionExplanation；pending_approval 去网页「待你拍板」，deduplicated 已复用，alreadySubmitted 已提交执行中。Call once; do not poll read_chief_handoff_result in the same turn.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['summary', 'prompt'],
      properties: {
        summary: {
          type: 'string',
          minLength: 1,
          maxLength: MAX_SUMMARY_CHARS,
          description: 'Concise 1-line summary of the request for Chief (shown to the user in the approval prompt).',
        },
        prompt: {
          type: 'string',
          minLength: 1,
          maxLength: MAX_PROMPT_CHARS,
          description: 'Complete structured context and instructions for Chief.',
        },
        scope: {
          type: 'string',
          enum: ['readonly', 'action'],
          description: 'Use "readonly" for read-only queries; use "action" (default) for any state-changing or cross-host execution request.',
        },
        readonlyCategory: {
          type: 'string',
          enum: ['log_inspection', 'host_service_diagnostics', 'device_asr_diagnostics', 'work_order_pr_status', 'code_config_readonly'],
          description: 'Only for scope="readonly": redacted logs, host/service checks, device/ASR telemetry, work order/PR/CI status, or code and non-sensitive configuration analysis, respectively.',
        },
        actionCategory: {
          type: 'string',
          enum: ['dev_requirement_intake'],
          description: 'Optional voice-only hint for development intake. It never authorizes a handoff or overrides risk checks.',
        },
        deferApproval: {
          type: 'boolean',
          description: 'For scope="action" only: submit a zero-blocking approval card to the global Decision Inbox ("待你拍板") and return immediately without holding the current turn open. Automatically true when executionMode is "readonly".',
        },
        waitForReply: {
          type: 'boolean',
          description: 'For scope="readonly" only: wait synchronously (bounded) for Chief reply and return it inline. Defaults to true for readonly, ignored for action.',
        },
        timeoutSeconds: {
          type: 'number',
          minimum: 1,
          maximum: MAX_WAIT_TIMEOUT_SECONDS,
          description: 'Optional max seconds to wait for Chief reply when waitForReply is true (default 60, max 90).',
        },
      },
    },
    async execute({ summary, prompt, scope = 'action', readonlyCategory, actionCategory, deferApproval = false, waitForReply, timeoutSeconds } = {}) {
      const cleanSummary = String(summary || '').trim().slice(0, MAX_SUMMARY_CHARS);
      const cleanPrompt = String(prompt || '').trim().slice(0, MAX_PROMPT_CHARS);
      const normalizedScope = String(scope || 'action').trim().toLowerCase() === 'readonly' ? 'readonly' : 'action';
      const wantsReply = normalizedScope === 'readonly' && waitForReply !== false && (!isVoiceTurn || Boolean(readonlyCategory));
      const useDeferredInbox = normalizedScope === 'action' && (isVoiceTurn || executionMode === 'readonly' || deferApproval === true);
      const interactiveAction = normalizedScope === 'action' && !useDeferredInbox;
      const tryAutoApprove = interactiveAction && member?.role === 'owner';

      if (actionCategory !== undefined && (normalizedScope !== 'action' || actionCategory !== 'dev_requirement_intake')) {
        return { ok: false, error: 'Invalid actionCategory for this scope.' };
      }
      if ((isVoiceTurn || actionCategory || tryAutoApprove) && (typeof summary !== 'string' || typeof prompt !== 'string'
        || summary.trim() !== cleanSummary || prompt.trim() !== cleanPrompt)) {
        return { ok: false, error: 'Provide a redacted request within the summary and prompt limits.' };
      }
      if (!cleanSummary || !cleanPrompt) {
        return { ok: false, error: 'summary and prompt are required.' };
      }

      if (executionMode === 'no_tools') {
        return {
          ok: false,
          approved: false,
          code: 'NO_TOOLS_BLOCKED',
          message: isVoiceTurn ? '请简短说明当前无法转交。' : '当前会话处于无工具模式，无法调用转交 Chief 工具。',
        };
      }

      if (typeof onTool === 'function') {
        onTool(isVoiceTurn || tryAutoApprove ? '正在核验 Chief 转交条件' : normalizedScope === 'action'
          ? (useDeferredInbox
            ? `提交转交 Chief 审批到「待你拍板」：${cleanSummary}`
            : `等待用户确认转交 Chief：${cleanSummary}`)
          : `向 Chief 发起只读查询：${cleanSummary}`);
      }

      const submit = (userApproved) => bridge._hubApiRequest('POST', '/api/super-master/handoff', {
        sourceSessionId: sessionId,
        sourceTurnId: turnId,
        summary: cleanSummary,
        prompt: cleanPrompt,
        scope: normalizedScope,
        userApproved,
        ...(!userApproved && tryAutoApprove ? { tryAutoApprove: true } : {}),
        ...(useDeferredInbox ? { deferApproval: true } : {}),
        ...(actionCategory ? { actionCategory } : {}),
        ...(normalizedScope === 'readonly' && readonlyCategory ? { readonlyCategory } : {}),
        ...(normalizedScope === 'readonly' && !wantsReply ? { asyncCallback: true } : {}),
      }, { signal });

      // A successful first POST already dispatched. Only an explicit policy refusal is safe to resubmit.
      let res = !interactiveAction || tryAutoApprove ? await submit(false) : null;
      const needsApproval = !res?.ok && res?.httpStatus === 403 && (res.code || res.data?.code) === 'HANDOFF_APPROVAL_REQUIRED';
      if (interactiveAction && (!tryAutoApprove || needsApproval)) {
        const preview = cleanPrompt.length > APPROVAL_PREVIEW_CHARS
          ? `${cleanPrompt.slice(0, APPROVAL_PREVIEW_CHARS)}…`
          : cleanPrompt;
        const reason = res?.data?.decisionExplanation;
        const outcome = await bridge.requestWebApproval({
          sessionId,
          participantId,
          turnId,
          member,
          toolName: 'handoff_to_chief',
          title: '确认转交 Chief 执行',
          summary: `${reason ? `${reason}\n` : ''}${cleanSummary}\n\n${preview}`,
          executionMode,
          forcePrompt: true,
          signal,
        });
        if (outcome !== 'allowed-once' && outcome !== 'allowed-always') {
          return {
            ok: false,
            approved: false,
            status: outcome,
            message: '用户未批准此次转交 Chief。请向用户说明并停止重试。',
          };
        }
        res = await submit(true);
      }

      if (!res?.ok) {
        return {
          ok: false,
          approved: false,
          httpStatus: res?.httpStatus || 500,
          code: res?.code || res?.data?.code || 'HANDOFF_FAILED',
          error: res?.error || res?.data?.error || 'Failed to hand off to Chief.',
        };
      }

      const chiefSessionId = res.data?.chiefSessionId || '';
      const handoffTurnId = res.data?.turnId || null;
      const queued = Boolean(res.data?.queued);
      const explanation = res.data?.decisionExplanation;
      const decision = {
        ...(explanation ? { decisionExplanation: explanation } : {}),
        ...(res.data?.autoApproved === true ? { autoApproved: true } : {}),
        ...(res.data?.authMode ? { authMode: res.data.authMode } : {}),
        ...(res.data?.deduplicated ? { deduplicated: true } : {}),
        ...(res.data?.alreadySubmitted ? { alreadySubmitted: true } : {}),
      };
      const resultSummary = res.data?.summary || cleanSummary;
      if (useDeferredInbox || res.data?.alreadySubmitted || res.data?.authMode === 'voiceprint_owner_low_risk_auto') {
        const status = res.data?.status || 'pending_approval';
        const pending = status === 'pending_approval';
        return {
          ok: true, ...decision, approved: status === 'dispatched' || status === 'queued',
          pending, pendingApproval: pending, status, queued, doNotPollInSameTurn: true,
          runId: res.data?.runId || '', approvalId: res.data?.approvalId || '', decisionId: res.data?.decisionId || '',
          ...(res.data?.fallbackReason ? { fallbackReason: res.data.fallbackReason } : {}),
          chiefSessionId, turnId: handoffTurnId, scope: normalizedScope, summary: resultSummary,
          message: isVoiceTurn
            ? voiceHandoffMessage(res.data, normalizedScope, pending)
            : explanation || res.data?.message || (pending ? '已提交转交 Chief 审批单，请在网页「待你拍板」批准。'
              : `该转交 Chief 请求已处理（status=${status}）。`),
        };
      }
      const pendingApproval = res.data?.pendingApproval === true || res.data?.status === 'pending_approval';
      const shouldWait = wantsReply && (!isVoiceTurn || res.data?.authMode === 'voiceprint_owner_auto');
      const hasAsyncCallback = normalizedScope === 'action' || !shouldWait;
      if (handoffTurnId && submittedTurnIds) {
        if (typeof submittedTurnIds.set === 'function') {
          submittedTurnIds.set(String(handoffTurnId), { asyncCallback: hasAsyncCallback });
        } else if (typeof submittedTurnIds.add === 'function') {
          submittedTurnIds.add(String(handoffTurnId));
        }
      }

      if (pendingApproval) {
        const privacyGated = Boolean(res.data?.privacyGated);
        const runId = res.data?.runId || '';
        const decisionId = res.data?.decisionId || '';
        const approvalId = res.data?.approvalId || '';
        return {
          ok: true,
          ...decision,
          approved: false,
          pending: true,
          pendingApproval: true,
          privacyGated,
          status: 'pending_approval',
          doNotPollInSameTurn: true,
          ...(res.data?.fallbackReason ? { fallbackReason: res.data.fallbackReason } : {}),
          ...(runId ? { runId } : {}),
          ...(decisionId ? { decisionId } : {}),
          ...(approvalId ? { approvalId } : {}),
          chiefSessionId,
          scope: res.data?.scope || normalizedScope,
          summary: resultSummary,
          message: isVoiceTurn ? voiceHandoffMessage(res.data, normalizedScope, true) : explanation || (privacyGated
            ? '涉及隐私，请去网页「待你拍板」批准后在网页查看，不要公放。'
            : '请只说一句“这次需要确认，请去网页「待你拍板」点一下批准。”然后结束本轮，不等待、不重试。'),
        };
      }

      if (res.data?.status === 'rejected') {
        return { ok: true, approved: false, status: 'rejected', message: isVoiceTurn ? '用户未同意，停止重试。' : '用户已拒绝转交 Chief，请停止重试。' };
      }

      if (shouldWait && handoffTurnId) {
        const rawSec = Number(timeoutSeconds);
        const clampedSec = Number.isFinite(rawSec) && rawSec > 0
          ? Math.min(MAX_WAIT_TIMEOUT_SECONDS, rawSec)
          : DEFAULT_WAIT_TIMEOUT_SECONDS;
        if (typeof onTool === 'function') {
          onTool(`等待 Chief 返回只读查询结果（${handoffTurnId}）…`);
        }
        const polled = await pollChiefHandoffResult(bridge, {
          sourceSessionId: sessionId,
          turnId: handoffTurnId,
          timeoutMs: clampedSec * 1000,
          pollIntervalMs,
          signal,
        });
        if (polled?.ok && TERMINAL_HANDOFF_STATUSES.has(polled.status)) {
          return {
            ok: true,
            ...decision,
            approved: true,
            chiefSessionId,
            turnId: handoffTurnId,
            queued: false,
            scope: normalizedScope,
            summary: resultSummary,
            status: polled.status,
            reply: polled.reply ?? null,
            replyTruncated: Boolean(polled.replyTruncated),
            ...extractA2aPayloadFields(polled),
            messageId: polled.messageId || null,
            timedOut: false,
            message: isVoiceTurn
              ? (polled.status === 'completed' ? '只用简短口语说结论，不念编号。' : '简短说明查询未完成，不念编号。')
              : (explanation || '') + (polled.status === 'completed'
                ? `已收到 Chief 回复：${resultSummary}`
                : `Chief 执行结束（status=${polled.status}）：${resultSummary}`),
          };
        }
        return {
          ok: true,
          ...decision,
          approved: true,
          chiefSessionId,
          turnId: handoffTurnId,
          queued: polled?.status === 'queued' || queued,
          scope: normalizedScope,
          summary: resultSummary,
          status: polled?.status || (queued ? 'queued' : 'running'),
          reply: null,
          timedOut: Boolean(polled?.timedOut),
          doNotPollInSameTurn: true,
          ...(polled?.aborted ? { aborted: true } : {}),
          ...(polled?.ok === false && !polled?.aborted ? { readbackError: polled.error } : {}),
          message: isVoiceTurn ? voiceHandoffMessage(res.data, normalizedScope)
            : `${explanation || ''}Chief 仍在后台处理该只读查询（turnId=${handoffTurnId}）；请先向用户简要说明后台仍在处理并立即结束本轮，待用户后续追问时再调 read_chief_handoff_result(waitSeconds=0) 查看，切勿在同一轮内继续轮询等待。`,
        };
      }

      if (isVoiceTurn && normalizedScope === 'readonly') {
        return {
          ok: true,
          ...decision,
          approved: true,
          chiefSessionId,
          turnId: handoffTurnId,
          queued,
          scope: normalizedScope,
          summary: resultSummary,
          waitForReply: false,
          asyncCallback: true,
          doNotPollInSameTurn: true,
          message: voiceHandoffMessage(res.data, normalizedScope),
        };
      }

      return {
        ok: true,
        ...decision,
        approved: true,
        chiefSessionId,
        turnId: handoffTurnId,
        queued,
        scope: normalizedScope,
        summary: resultSummary,
        message: explanation || (queued
          ? `已转交 Chief（已加入 Chief 队列等待执行）：${cleanSummary}`
          : `已转交 Chief 并触发执行：${cleanSummary}`),
      };
    },
  };
}

export function buildReadChiefHandoffResultTool(bridge, {
  sessionId,
  isVoiceTurn = false,
  submittedTurnIds = null,
  signal = null,
  onTool = null,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
} = {}) {
  const sid = String(sessionId || '').trim();
  return {
    name: 'read_chief_handoff_result',
    description: 'Read the status and reply of a previously submitted Chief handoff turn (scope="readonly" or an approved scope="action") from this session without switching to the Chief session. Only use for instant status checks in a later user turn (waitSeconds=0); NEVER loop or wait synchronously in the same turn right after handoff_to_chief, as Chief automatically pushes a completion callback when done.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['turnId'],
      properties: {
        turnId: {
          type: 'string',
          minLength: 1,
          description: 'The Chief handoff turnId returned by handoff_to_chief.',
        },
        waitSeconds: {
          type: 'number',
          minimum: 0,
          maximum: MAX_WAIT_TIMEOUT_SECONDS,
          description: 'Optional seconds to wait if Chief is still running (default 0 for immediate check, max 90; forced to 0 on voice turns or same-turn handoffs to prevent blocking).',
        },
      },
    },
    async execute({ turnId, waitSeconds = 0 } = {}) {
      const cleanTurnId = String(turnId || '').trim();
      if (!cleanTurnId) {
        return { ok: false, error: 'turnId is required.' };
      }
      if (typeof onTool === 'function') {
        onTool(`读取 Chief 转交结果（${cleanTurnId}）…`);
      }
      const sameTurn = Boolean(submittedTurnIds && submittedTurnIds.has(cleanTurnId));
      const sameTurnEntry = sameTurn && typeof submittedTurnIds.get === 'function'
        ? submittedTurnIds.get(cleanTurnId)
        : null;
      const hasAsyncCallback = isVoiceTurn || (sameTurnEntry ? Boolean(sameTurnEntry.asyncCallback) : false);
      const disallowWait = isVoiceTurn || sameTurn;
      const rawSec = Number(waitSeconds);
      const waitMs = (!disallowWait && Number.isFinite(rawSec) && rawSec > 0)
        ? Math.min(MAX_WAIT_TIMEOUT_SECONDS, rawSec) * 1000
        : 0;
      const result = await pollChiefHandoffResult(bridge, {
        sourceSessionId: sid,
        turnId: cleanTurnId,
        timeoutMs: waitMs,
        pollIntervalMs,
        signal,
      });
      if (disallowWait && result?.ok && !TERMINAL_HANDOFF_STATUSES.has(String(result.status || ''))) {
        return {
          ...result,
          waitClampedToZero: true,
          doNotPollInSameTurn: true,
          ...(hasAsyncCallback ? { asyncCallback: true } : {}),
          message: isVoiceTurn ? voiceHandoffMessage(result, sameTurn ? result.scope : null, result.status === 'pending_approval') : hasAsyncCallback
            ? `该后台任务（turnId=${cleanTurnId}，status=${result.status || 'running'}）仍在 Chief 队列/执行中，完成后会自动推回本会话；请立即先向用户简短说明并结束本轮，切勿继续轮询，以免堵塞后续对话。`
            : `该后台任务（turnId=${cleanTurnId}，status=${result.status || 'running'}）仍在 Chief 队列/执行中；请立即先向用户简短说明并结束本轮，待用户后续追问时再调 read_chief_handoff_result(waitSeconds=0) 查看，切勿在同一轮内继续轮询等待。`,
        };
      }
      return result;
    },
  };
}

export function buildOrdinaryDirectChatTools(bridge, {
  sessionId,
  turnId,
  phaseProfile = '',
  participantId = '',
  member = null,
  executionMode = 'hitl',
  isRelayOnly = false,
  isVoiceTurn = false,
  workspaceDir = '',
  signal = null,
  onTool = null,
  onToolAttachments = null,
  buildGetHostTelemetryTool = null,
} = {}) {
  const tools = [];
  if (!isRelayOnly) {
    if (executionMode !== 'no_tools' && workspaceDir?.trim() && (!bridge.workspaceMode || bridge.workspaceMode === 'local')) {
      tools.push(buildGitReadonlyTool({ workspaceDir, onTool }));
    }
    const submittedTurnIds = new Map();
    tools.push(buildHandoffToChiefTool(bridge, { sessionId, turnId, participantId, member, executionMode, isVoiceTurn, submittedTurnIds, signal, onTool }));
    tools.push(buildReadChiefHandoffResultTool(bridge, { sessionId, isVoiceTurn, submittedTurnIds, signal, onTool }));
    tools.push(buildAskHostReadonlyTool(bridge, { sessionId, signal, onTool }));
    tools.push(buildRunHostActionTool(bridge, { sessionId, turnId, executionMode, signal, onTool }));
    tools.push(buildReadHostActionResultTool(bridge, { sessionId, signal, onTool }));
    tools.push(...buildDeviceSensoryTools(bridge, {
      sessionId, turnId, member, executionMode, phaseProfile: isVoiceTurn ? 'stackchan' : phaseProfile,
      memberId: member?.memberId, workspaceDir, signal, onTool, onToolAttachments,
    }));
    tools.push(...buildHumanDecisionTools(bridge, { sessionId, turnId, onTool }));
    tools.push(buildBackgroundResearchTool(bridge, { sessionId, isVoiceTurn, signal, onTool }));
  }
  tools.push(buildReadSessionReferenceTool(bridge, { sessionId, onTool }));
  tools.push(buildQuickSummaryTool(bridge, { sessionId, turnId, signal, onTool }));
  tools.push(buildReadA2aPayloadTool(bridge, { sessionId, signal, onTool }));
  if (typeof buildGetHostTelemetryTool === 'function') {
    tools.push(buildGetHostTelemetryTool(bridge, { sessionId, onTool }));
  }
  const visible = member?.role === 'owner' ? tools : tools.filter((tool) => tool.name !== 'cloud_cost_get');
  observeDirectSchemas(signal, visible, executionMode);
  return visible;
}

export function buildReadSessionReferenceTool(bridge, {
  sessionId,
  onTool = null,
} = {}) {
  const sid = String(sessionId || '').trim();
  return {
    name: 'read_session_reference',
    description: 'Read-only lookup of other Hub sessions accessible to the current user (excluding Chief). Omit refSessionId to list recent accessible sessions; pass refSessionId to read paginated message history (e.g. when taking over work from an offline host/session); pass refSessionId + messageId + offset/limit to page through a large message.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        refSessionId: {
          type: 'string',
          description: 'Optional target Hub session ID (e.g. s_82d4a60b71c28d9b). Omit to list accessible sessions.',
        },
        messageId: {
          type: 'string',
          description: 'Optional message ID within refSessionId to read full content in UTF-8 byte pages.',
        },
        offset: {
          type: 'number',
          description: 'Optional 0-based message offset (or byte offset when messageId is provided).',
        },
        limit: {
          type: 'number',
          description: 'Optional page size (messages per page up to 50, or bytes per page up to 32768 with messageId).',
        },
      },
    },
    async execute(args = {}) {
      if (typeof onTool === 'function') {
        onTool(args?.refSessionId ? `读取参考会话 ${args.refSessionId}…` : '查询可访问的参考会话目录…');
      }
      return bridge.readSessionReference({
        sessionId: sid,
        refSessionId: args?.refSessionId || '',
        messageId: args?.messageId || '',
        offset: args?.offset !== undefined ? args.offset : 0,
        limit: args?.limit !== undefined ? args.limit : '',
      });
    },
  };
}

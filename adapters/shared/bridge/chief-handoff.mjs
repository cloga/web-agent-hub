const MAX_SUMMARY_CHARS = 200;
const MAX_PROMPT_CHARS = 8000;
const APPROVAL_PREVIEW_CHARS = 360;

export function buildHandoffToChiefTool(bridge, {
  sessionId,
  turnId,
  participantId = '',
  member = null,
  executionMode = 'hitl',
  signal = null,
  onTool = null,
} = {}) {
  return {
    name: 'handoff_to_chief',
    description: 'Hand off a structured request or question from this ordinary workspace session to Chief (Super Master) for cross-host operations, fleet sync, multi-repo orchestration, or global status checks. Use scope="readonly" for read-only status/info queries (forwarded directly) and scope="action" for any write/sync/dispatch request (always prompts the user for inline approval before sending to Chief). Call at most once per turn.',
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
      },
    },
    async execute({ summary, prompt, scope = 'action' } = {}) {
      const cleanSummary = String(summary || '').trim().slice(0, MAX_SUMMARY_CHARS);
      const cleanPrompt = String(prompt || '').trim().slice(0, MAX_PROMPT_CHARS);
      const normalizedScope = String(scope || 'action').trim().toLowerCase() === 'readonly' ? 'readonly' : 'action';

      if (!cleanSummary || !cleanPrompt) {
        return { ok: false, error: 'summary and prompt are required.' };
      }

      if (normalizedScope === 'action' && executionMode === 'readonly') {
        return {
          ok: false,
          approved: false,
          code: 'READONLY_SESSION_ACTION_BLOCKED',
          message: '当前会话处于只读模式，不能发起 action 类型转交。请改为 scope="readonly" 咨询，或请用户先切换会话模式/使用消息操作栏「转交 Chief」。',
        };
      }

      if (typeof onTool === 'function') {
        onTool(normalizedScope === 'action'
          ? `等待用户确认转交 Chief：${cleanSummary}`
          : `向 Chief 发起只读查询：${cleanSummary}`);
      }

      if (normalizedScope === 'action') {
        const preview = cleanPrompt.length > APPROVAL_PREVIEW_CHARS
          ? `${cleanPrompt.slice(0, APPROVAL_PREVIEW_CHARS)}…`
          : cleanPrompt;
        const outcome = await bridge.requestWebApproval({
          sessionId,
          participantId,
          turnId,
          member,
          toolName: 'handoff_to_chief',
          title: '确认转交 Chief 执行',
          summary: `${cleanSummary}\n\n${preview}`,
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
      }

      const res = await bridge._hubApiRequest('POST', '/api/super-master/handoff', {
        sourceSessionId: sessionId,
        sourceTurnId: turnId,
        summary: cleanSummary,
        prompt: cleanPrompt,
        scope: normalizedScope,
        userApproved: normalizedScope === 'action',
      }, { signal });

      if (!res?.ok) {
        return {
          ok: false,
          httpStatus: res?.httpStatus || 500,
          code: res?.code || res?.data?.code || 'HANDOFF_FAILED',
          error: res?.error || res?.data?.error || 'Failed to hand off to Chief.',
        };
      }

      return {
        ok: true,
        approved: true,
        chiefSessionId: res.data?.chiefSessionId || '',
        turnId: res.data?.turnId || null,
        queued: Boolean(res.data?.queued),
        scope: normalizedScope,
        summary: cleanSummary,
        message: res.data?.queued
          ? `已转交 Chief（已加入 Chief 队列等待执行）：${cleanSummary}`
          : `已转交 Chief 并触发执行：${cleanSummary}`,
      };
    },
  };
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

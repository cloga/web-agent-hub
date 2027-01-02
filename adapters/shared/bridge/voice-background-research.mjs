import { buildQuickSummaryTool } from './quick-summary.mjs';
import { buildGitReadonlyTool } from './git-readonly.mjs';

const MAX_SUMMARY_CHARS = 160;
const MAX_QUESTION_CHARS = 4000;
const VALID_EFFORTS = new Set(['medium', 'high', 'xhigh']);
export const VOICE_BACKGROUND_MESSAGE = '只说“正在后台帮你查，查好后我会主动告诉你。”立即结束本轮，不念编号、不再调用工具。';

export function buildBackgroundResearchTool(bridge, { sessionId, isVoiceTurn = false, signal = null, onTool = null } = {}) {
  const sid = String(sessionId || '').trim();
  return {
    name: 'start_background_research',
    description: '在独立临时只读会话中启动异步深度研究/排查（自动升级更强模型，开放全部只读工具/Skill/MCP，不阻塞当前语音对话，也不占用 Chief）。仅用于需要多步代码检索、深度排错或复杂分析的只读任务；严禁用于写操作/改代码/提 PR（写操作走 handoff_to_chief(scope="action")）。提交成功后简短告知用户“已在后台启动深度排查，查好后告诉你”并立即结束本轮，不要继续调工具。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['summary', 'question'],
      properties: {
        summary: {
          type: 'string',
          minLength: 1,
          maxLength: MAX_SUMMARY_CHARS,
          description: 'Concise 1-line summary of the background research task.',
        },
        question: {
          type: 'string',
          minLength: 1,
          maxLength: MAX_QUESTION_CHARS,
          description: 'Detailed read-only research or troubleshooting question.',
        },
        reasoningEffort: {
          type: 'string',
          enum: ['medium', 'high', 'xhigh'],
          default: 'high',
          description: 'Reasoning effort for the background research session (default: high).',
        },
        model: {
          type: 'string',
          maxLength: 120,
          description: 'Optional model override; omit to auto-select a stronger model.',
        },
        targetHostId: {
          type: 'string',
          maxLength: 128,
          description: 'Optional target hostId; omit to run on the current host.',
        },
        timeoutSeconds: {
          type: 'integer',
          minimum: 15,
          maximum: 180,
          default: 120,
          description: 'Optional execution timeout in seconds (15-180, default: 120).',
        },
      },
    },
    async execute(args = {}) {
      if (!sid) {
        return { ok: false, httpStatus: 400, code: 'SESSION_ID_REQUIRED', error: 'sessionId is required.' };
      }
      const summary = typeof args.summary === 'string' ? args.summary.trim() : '';
      const question = typeof args.question === 'string' ? args.question.trim() : '';
      if (!summary || summary.length > MAX_SUMMARY_CHARS) {
        return { ok: false, httpStatus: 400, code: 'INVALID_SUMMARY', error: `summary is required (1-${MAX_SUMMARY_CHARS} chars).` };
      }
      if (!question || question.length > MAX_QUESTION_CHARS) {
        return { ok: false, httpStatus: 400, code: 'INVALID_QUESTION', error: `question is required (1-${MAX_QUESTION_CHARS} chars).` };
      }
      const rawEffort = typeof args.reasoningEffort === 'string' ? args.reasoningEffort.trim().toLowerCase() : '';
      const reasoningEffort = VALID_EFFORTS.has(rawEffort) ? rawEffort : 'high';
      const model = typeof args.model === 'string' ? args.model.trim().slice(0, 120) : '';
      const targetHostId = typeof args.targetHostId === 'string' ? args.targetHostId.trim().slice(0, 128) : '';
      const rawTimeout = args.timeoutSeconds !== undefined && args.timeoutSeconds !== null ? Number(args.timeoutSeconds) : NaN;
      const timeoutSeconds = Number.isFinite(rawTimeout) ? Math.min(180, Math.max(15, Math.floor(rawTimeout))) : undefined;

      onTool?.('启动后台深度只读研究会话…');
      const res = await bridge._hubApiRequest(
        'POST',
        `/api/sessions/${encodeURIComponent(sid)}/background-research`,
        {
          summary,
          question,
          reasoningEffort,
          ...(model ? { model } : {}),
          ...(targetHostId ? { targetHostId } : {}),
          ...(timeoutSeconds ? { timeoutSeconds } : {}),
        },
        { timeoutMs: 12_000, signal },
      );
      if (!res?.ok || !res.data?.runId) {
        return {
          ok: false,
          httpStatus: res?.httpStatus || 500,
          code: res?.data?.code || 'BACKGROUND_RESEARCH_FAILED',
          error: res?.error || res?.data?.error || 'Failed to start background research.',
        };
      }
      return {
        ok: true,
        runId: res.data.runId,
        targetHostId: res.data.targetHostId,
        model: res.data.model || '',
        reasoningEffort: res.data.reasoningEffort || reasoningEffort,
        status: 'running',
        deadlineAt: res.data.deadlineAt || '',
        doNotRetry: true,
        message: isVoiceTurn ? VOICE_BACKGROUND_MESSAGE : '后台深度研究已启动。请简短告知用户并立即结束本轮，不要继续检索或等待。',
      };
    },
  };
}

export function resolveBackgroundResearchAsk(bridge, { runId, payload, attempt, requiredMcp }) {
  const active = runId.startsWith('vbr_') && payload.purpose === 'voice_background_research' && !attempt && payload.allowWrite !== true;
  if (!active) return { active: false, maxBudgetMs: 120_000, buildExtraTools: () => [], runnerOpts: requiredMcp ? { requiredMcp } : { disableMcp: true } };
  return {
    active: true,
    maxBudgetMs: 180_000,
    buildExtraTools: (signal, askSessionId, workspaceDir) => [
      buildQuickSummaryTool(bridge, { sessionId: payload.superMasterSessionId || askSessionId, signal }),
      ...(workspaceDir?.trim() ? [buildGitReadonlyTool({ workspaceDir })] : []),
    ],
    runnerOpts: { isBackgroundResearch: true, disableSkills: false, disableMcp: false, allowReadonlyDiagnostics: true, ...(requiredMcp ? { requiredMcp } : {}) },
  };
}

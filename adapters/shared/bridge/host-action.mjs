import { extractA2aPayloadFields } from './a2a-payload.mjs';

const DEFAULT_APPROVAL_WAIT_SECONDS = 180;
const DEFAULT_EXEC_WAIT_SECONDS = 90;
const MAX_EXEC_WAIT_SECONDS = 180;
const DEFAULT_ACTION_TIMEOUT_SECONDS = 180;
const MIN_ACTION_TIMEOUT_SECONDS = 15;
const MAX_ACTION_TIMEOUT_SECONDS = 300;
const DEFAULT_POLL_INTERVAL_MS = 1000;
const MAX_SUMMARY_CHARS = 200;
const MAX_TASK_CHARS = 6000;
const TERMINAL_ACTION_STATUSES = new Set(['completed', 'failed', 'timeout', 'rejected', 'cancelled']);

function sleepAbortable(ms, signal) {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    };
    const onAbort = () => {
      clearTimeout(timer);
      done();
    };
    const timer = setTimeout(done, ms);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function detachActionRun(bridge, { runId, sessionId }) {
  if (!runId || !sessionId) return;
  try {
    await bridge._hubApiRequest(
      'POST',
      `/api/hosts/action/${encodeURIComponent(runId)}/detach`,
      { sourceSessionId: sessionId },
      { timeoutMs: 8_000 },
    );
  } catch {}
}

export function buildRunHostActionTool(bridge, {
  sessionId,
  turnId = '',
  executionMode = 'hitl',
  signal = null,
  onTool = null,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  approvalWaitSeconds = DEFAULT_APPROVAL_WAIT_SECONDS,
} = {}) {
  const sid = String(sessionId || '').trim();
  const tid = String(turnId || '').trim();
  const notify = (text) => { if (typeof onTool === 'function') onTool(text); };

  return {
    name: 'run_host_action',
    description: 'Execute a single-host write/ops task directly on another accessible online host (1-hop peer-to-peer, bypassing Chief and PR work-orders). Always requires explicit human approval even in autopilot mode — surfaces both an inline approval card in this chat stream AND a synced item in the global Decision Inbox ("待你拍板"). Fast actions return inline; longer or deferred actions automatically push a completion result card back into this session. For read-only inspection use ask_host_readonly first; for multi-host orchestration or PR work-orders use handoff_to_chief.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['hostId', 'summary', 'task'],
      properties: {
        hostId: {
          type: 'string',
          minLength: 1,
          description: 'Target hostId to execute on (e.g. home-dell-7400-copilot or home-copilot).',
        },
        summary: {
          type: 'string',
          minLength: 1,
          maxLength: MAX_SUMMARY_CHARS,
          description: 'Concise 1-line summary shown in the approval banner and Decision Inbox.',
        },
        task: {
          type: 'string',
          minLength: 1,
          maxLength: MAX_TASK_CHARS,
          description: 'Complete self-contained instructions and verification checks for the target host.',
        },
        workspaceId: {
          type: 'string',
          description: 'Optional registered workspaceId on the target host.',
        },
        workspacePath: {
          type: 'string',
          description: 'Optional target working directory path (validated against target host ACL).',
        },
        waitSeconds: {
          type: 'number',
          minimum: 0,
          maximum: MAX_EXEC_WAIT_SECONDS,
          description: 'Max seconds to wait inline after approval before detaching to async callback card (default 90, 0 = return immediately after creating approval request).',
        },
        actionTimeoutSeconds: {
          type: 'number',
          minimum: MIN_ACTION_TIMEOUT_SECONDS,
          maximum: MAX_ACTION_TIMEOUT_SECONDS,
          description: 'Max execution budget on the target host in seconds (default 180, max 300).',
        },
      },
    },
    async execute({
      hostId = '',
      summary = '',
      task = '',
      workspaceId = '',
      workspacePath = '',
      waitSeconds = DEFAULT_EXEC_WAIT_SECONDS,
      actionTimeoutSeconds = DEFAULT_ACTION_TIMEOUT_SECONDS,
    } = {}) {
      const targetHost = String(hostId || '').trim();
      const cleanSummary = String(summary || '').trim().slice(0, MAX_SUMMARY_CHARS);
      const cleanTask = String(task || '').trim().slice(0, MAX_TASK_CHARS);
      if (!targetHost || !cleanSummary || !cleanTask) {
        return { ok: false, error: 'hostId, summary, and task are required.' };
      }
      if (!sid) {
        return { ok: false, error: 'Active sessionId is required for cross-host action.' };
      }
      const normMode = String(executionMode || 'hitl').trim().toLowerCase();
      if (normMode === 'readonly' || normMode === 'no_tools') {
        return {
          ok: false,
          approved: false,
          code: 'READONLY_SESSION_ACTION_BLOCKED',
          error: '当前会话处于只读或无工具模式，不能发起跨机写操作。请改用 ask_host_readonly 只读查询，或切换会话模式后再重试。',
        };
      }

      const rawWait = Number(waitSeconds);
      const clampedWaitSec = Number.isFinite(rawWait) && rawWait >= 0
        ? Math.min(MAX_EXEC_WAIT_SECONDS, Math.floor(rawWait))
        : DEFAULT_EXEC_WAIT_SECONDS;
      const rawTimeout = Number(actionTimeoutSeconds);
      const clampedActionTimeoutSec = Number.isFinite(rawTimeout) && rawTimeout > 0
        ? Math.max(MIN_ACTION_TIMEOUT_SECONDS, Math.min(MAX_ACTION_TIMEOUT_SECONDS, Math.floor(rawTimeout)))
        : DEFAULT_ACTION_TIMEOUT_SECONDS;

      notify(`向 ${targetHost} 发起跨机操作审批（当前聊天流 + 待你拍板）：${cleanSummary}`);
      const started = await bridge._hubApiRequest(
        'POST',
        `/api/hosts/${encodeURIComponent(targetHost)}/action`,
        {
          sourceSessionId: sid,
          sourceTurnId: tid,
          summary: cleanSummary,
          task: cleanTask,
          ...(workspaceId ? { workspaceId: String(workspaceId).trim() } : {}),
          ...(workspacePath ? { workspacePath: String(workspacePath).trim() } : {}),
          waitSeconds: clampedWaitSec,
          actionTimeoutSeconds: clampedActionTimeoutSec,
          hopCount: 0,
        },
        { signal, timeoutMs: 12_000 },
      );

      if (!started?.ok || !started.data?.runId) {
        return {
          ok: false,
          httpStatus: started?.httpStatus || 500,
          code: started?.data?.code || started?.code || 'HOST_ACTION_CREATE_FAILED',
          error: started?.data?.error || started?.error || `Failed to create cross-host action for ${targetHost}.`,
        };
      }

      const runId = String(started.data.runId);
      const decisionId = String(started.data.decisionId || '');
      const targetDisplayName = String(started.data.targetDisplayName || targetHost);

      if (clampedWaitSec === 0) {
        return {
          ok: true,
          pending: true,
          runId,
          decisionId,
          targetHostId: targetHost,
          targetDisplayName,
          status: 'pending_approval',
          message: `已在当前会话和「待你拍板」发起跨机执行审批（${targetDisplayName} · runId=${runId}）；批准后将自动执行并在完成后把结果卡片回推到当前会话。`,
        };
      }

      const interval = Math.max(50, Number(pollIntervalMs) || DEFAULT_POLL_INTERVAL_MS);
      const approvalBudgetMs = Math.max(1000, (Number(approvalWaitSeconds) || DEFAULT_APPROVAL_WAIT_SECONDS) * 1000);
      const approvalDeadline = Date.now() + approvalBudgetMs;
      let execDeadline = 0;
      let announcedRunning = false;
      let lastStatus = 'pending_approval';
      const pollPath = `/api/hosts/action/${encodeURIComponent(runId)}?sourceSessionId=${encodeURIComponent(sid)}&consume=1`;

      while (true) {
        if (signal?.aborted) {
          await detachActionRun(bridge, { runId, sessionId: sid });
          return {
            ok: false,
            aborted: true,
            runId,
            decisionId,
            targetHostId: targetHost,
            targetDisplayName,
            status: lastStatus,
            error: 'Aborted while waiting for cross-host action.',
          };
        }

        const res = await bridge._hubApiRequest('GET', pollPath, null, { signal, timeoutMs: 10_000 });
        if (!res?.ok) {
          await detachActionRun(bridge, { runId, sessionId: sid });
          return {
            ok: false,
            runId,
            decisionId,
            targetHostId: targetHost,
            targetDisplayName,
            httpStatus: res?.httpStatus || 500,
            error: res?.data?.error || res?.error || 'Failed to read cross-host action status.',
          };
        }

        const status = String(res.data?.status || 'pending_approval');
        lastStatus = status;

        if (status === 'rejected') {
          return {
            ok: false,
            approved: false,
            runId,
            decisionId,
            targetHostId: res.data?.targetHostId || targetHost,
            targetDisplayName: res.data?.targetDisplayName || targetDisplayName,
            status: 'rejected',
            message: '用户未批准此次跨机操作。请向用户说明并停止重试。',
          };
        }

        if (TERMINAL_ACTION_STATUSES.has(status)) {
          return {
            ok: status === 'completed',
            approved: true,
            runId,
            decisionId,
            targetHostId: res.data?.targetHostId || targetHost,
            targetDisplayName: res.data?.targetDisplayName || targetDisplayName,
            status,
            answer: String(res.data?.answer || ''),
            ...extractA2aPayloadFields(res.data),
            ...(res.data?.error ? { error: String(res.data.error) } : {}),
            ...(res.data?.callbackMessageId ? { callbackMessageId: String(res.data.callbackMessageId) } : {}),
          };
        }

        const now = Date.now();
        if (status === 'running') {
          if (!announcedRunning) {
            announcedRunning = true;
            execDeadline = now + clampedWaitSec * 1000;
            notify(`已获批准，正在 ${targetDisplayName} 执行跨机操作（${runId}）…`);
          }
          const remaining = execDeadline - now;
          if (remaining <= 0) {
            await detachActionRun(bridge, { runId, sessionId: sid });
            return {
              ok: true,
              pending: true,
              timedOut: true,
              approved: true,
              runId,
              decisionId,
              targetHostId: targetHost,
              targetDisplayName,
              status: 'running',
              message: `${targetDisplayName} 仍在后台执行（runId=${runId}），完成后结果卡片将自动回推到当前会话；也可稍后调用 read_host_action_result 查询。`,
            };
          }
          await sleepAbortable(Math.min(interval, remaining), signal);
        } else {
          const remaining = approvalDeadline - now;
          if (remaining <= 0) {
            await detachActionRun(bridge, { runId, sessionId: sid });
            return {
              ok: true,
              pending: true,
              timedOut: true,
              approved: false,
              runId,
              decisionId,
              targetHostId: targetHost,
              targetDisplayName,
              status: 'pending_approval',
              message: `等待审批超过当前轮次时限，审批卡片仍保留在「待你拍板」（decisionId=${decisionId || runId}）。你随时批准后目标主机将自动执行并在完成后把结果卡片回推到当前会话。`,
            };
          }
          await sleepAbortable(Math.min(interval, remaining), signal);
        }
      }
    },
  };
}

export function buildReadHostActionResultTool(bridge, {
  sessionId,
  signal = null,
  onTool = null,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
} = {}) {
  const sid = String(sessionId || '').trim();
  return {
    name: 'read_host_action_result',
    description: 'Read the status and result of a previously submitted run_host_action from this session without switching sessions.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['runId'],
      properties: {
        runId: {
          type: 'string',
          minLength: 1,
          description: 'The host action runId (hac_...) returned by run_host_action.',
        },
        waitSeconds: {
          type: 'number',
          minimum: 0,
          maximum: 90,
          description: 'Optional seconds to wait if the action is still running (default 0, max 90).',
        },
      },
    },
    async execute({ runId = '', waitSeconds = 0 } = {}) {
      const cleanRunId = String(runId || '').trim();
      if (!cleanRunId) return { ok: false, error: 'runId is required.' };
      if (!sid) return { ok: false, error: 'Active sessionId is required.' };
      if (typeof onTool === 'function') onTool(`查询跨机执行结果（${cleanRunId}）…`);

      const rawSec = Number(waitSeconds);
      const waitMs = Number.isFinite(rawSec) && rawSec > 0 ? Math.min(90, Math.floor(rawSec)) * 1000 : 0;
      const deadline = Date.now() + waitMs;
      const interval = Math.max(50, Number(pollIntervalMs) || DEFAULT_POLL_INTERVAL_MS);
      const pollPath = `/api/hosts/action/${encodeURIComponent(cleanRunId)}?sourceSessionId=${encodeURIComponent(sid)}&consume=1`;

      while (true) {
        if (signal?.aborted) {
          return { ok: false, runId: cleanRunId, status: 'aborted', error: 'Aborted while reading host action result.' };
        }
        const res = await bridge._hubApiRequest('GET', pollPath, null, { signal, timeoutMs: 10_000 });
        if (!res?.ok) {
          return {
            ok: false,
            runId: cleanRunId,
            httpStatus: res?.httpStatus || 500,
            error: res?.data?.error || res?.error || 'Failed to read host action result.',
          };
        }
        const status = String(res.data?.status || 'pending_approval');
        if (TERMINAL_ACTION_STATUSES.has(status) || Date.now() >= deadline) {
          return {
            ok: status === 'completed' || !TERMINAL_ACTION_STATUSES.has(status),
            runId: cleanRunId,
            decisionId: res.data?.decisionId || '',
            targetHostId: res.data?.targetHostId || '',
            targetDisplayName: res.data?.targetDisplayName || '',
            summary: res.data?.summary || '',
            status,
            answer: String(res.data?.answer || ''),
            ...extractA2aPayloadFields(res.data),
            ...(res.data?.error ? { error: String(res.data.error) } : {}),
            ...(res.data?.callbackMessageId ? { callbackMessageId: String(res.data.callbackMessageId) } : {}),
          };
        }
        await sleepAbortable(Math.min(interval, Math.max(0, deadline - Date.now())), signal);
      }
    },
  };
}

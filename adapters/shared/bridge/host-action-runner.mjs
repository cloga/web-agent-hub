import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { classifyL3ToolApproval } from '../l3ToolRisk.mjs';
import { ensureWorkspaceDir, resolveMemberWorkspace, validateRequestedWorkspacePath } from '../policy.mjs';

const MAX_SEEN_HOST_ACTIONS = 200;
const MAX_ACTION_TIMEOUT_MS = 300_000;
const DEFAULT_ACTION_TIMEOUT_MS = 180_000;

function samePath(a, b) {
  if (!a || !b) return false;
  const na = path.resolve(String(a));
  const nb = path.resolve(String(b));
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

export const hostActionMethods = {
  async _postHostActionReply(replyPath, body) {
    let res = await this._hubApiRequest('POST', replyPath, body, { timeoutMs: 12_000 }).catch(() => null);
    if (!res?.ok && (!res || res.httpStatus === 0 || res.httpStatus >= 500)) {
      res = await this._hubApiRequest('POST', replyPath, body, { timeoutMs: 12_000 }).catch(() => null);
    }
    if (!res?.ok) {
      this.logger?.warn?.('[web-agent-hub] Host action reply not confirmed by Hub:', replyPath, res?.httpStatus || 0);
    }
    return res;
  },

  async _handleHostActionRun(env) {
    if (!env || env.hostId !== this.hostId) return;
    const payload = env.payload && typeof env.payload === 'object' ? env.payload : {};
    const runId = String(payload.runId || '').trim();
    const prompt = String(payload.prompt || '').trim();
    const member = payload.member && typeof payload.member === 'object' ? payload.member : null;
    if (!runId || !runId.startsWith('hac_') || !prompt || !member?.memberId) return;
    if (Number(payload.hopCount) !== 1) return;

    if (!this._seenHostActions) this._seenHostActions = new Set();
    if (this._seenHostActions.has(runId)) return;
    if (this._seenHostActions.size >= MAX_SEEN_HOST_ACTIONS) {
      const oldest = this._seenHostActions.values().next().value;
      if (oldest) this._seenHostActions.delete(oldest);
    }
    this._seenHostActions.add(runId);

    const replyPath = `/api/hosts/action/${encodeURIComponent(runId)}/reply`;

    // Resolve and validate working directory against target host ACL.
    let workspaceDir = '';
    const requestedWorkspaceId = String(payload.workspaceId || '').trim();
    const requestedWorkspacePath = String(payload.workspacePath || '').trim();
    try {
      if (requestedWorkspaceId || requestedWorkspacePath) {
        const registeredTree = typeof this.listWorkspaceTree === 'function'
          ? (await Promise.resolve(this.listWorkspaceTree()).catch(() => []))
          : (Array.isArray(this.workspaceTree) ? this.workspaceTree : []);
        const allowedPaths = registeredTree.map((ws) => ws && ws.path).filter(Boolean);
        let candidatePath = '';
        if (requestedWorkspaceId) {
          const matched = registeredTree.find((ws) => ws && String(ws.workspaceId || '').trim() === requestedWorkspaceId);
          if (matched?.path) {
            if (requestedWorkspacePath && !samePath(matched.path, requestedWorkspacePath)) {
              throw new Error('请求的工作区路径与本机已注册工作区不一致。');
            }
            candidatePath = matched.path;
          } else if (requestedWorkspacePath) {
            candidatePath = requestedWorkspacePath;
          } else {
            throw new Error(`未在本机已注册工作区中找到「${requestedWorkspaceId}」。`);
          }
        } else {
          candidatePath = requestedWorkspacePath;
        }
        workspaceDir = validateRequestedWorkspacePath(candidatePath, {
          role: member.role || 'family',
          allowedWorkspacePaths: allowedPaths,
        });
        if (workspaceDir && !fs.existsSync(workspaceDir)) {
          throw new Error(`目标工作目录不存在：${workspaceDir}`);
        }
      } else {
        workspaceDir = resolveMemberWorkspace(
          member.workspaceKey || member.memberId || 'owner',
          this.workspacesMap,
          this.workspacesBaseRoot,
        );
        if (workspaceDir) ensureWorkspaceDir(workspaceDir);
      }
    } catch (err) {
      await this._postHostActionReply(replyPath, {
        status: 'failed',
        answer: '',
        error: err && err.message ? String(err.message).slice(0, 300) : '工作区路径校验失败',
      });
      return;
    }

    const actionTurnId = `hact_${runId}_${crypto.randomBytes(3).toString('hex')}`;
    const actionSessionId = `${actionTurnId}_${this.hostId}`;
    const now = Date.now();
    const rawBudget = Number(payload.timeoutMs);
    const relativeBudget = Number.isFinite(rawBudget) && rawBudget > 0
      ? Math.min(rawBudget, MAX_ACTION_TIMEOUT_MS)
      : DEFAULT_ACTION_TIMEOUT_MS;
    const deadlineMs = Date.parse(payload.deadlineAt || '');
    const expiresAt = Math.min(now + relativeBudget, Number.isFinite(deadlineMs) ? deadlineMs : Infinity);
    const abortController = new AbortController();
    let timedOut = false;
    const abortAction = () => {
      timedOut = true;
      abortController.abort(new Error('Host action timed out'));
    };
    if (expiresAt <= now) abortAction();
    const timer = abortController.signal.aborted ? null : setTimeout(abortAction, expiresAt - now);
    timer?.unref?.();

    let answerText = '';
    try {
      const result = await this.runner.runTurn({
        sessionId: actionSessionId,
        hubSessionId: actionSessionId,
        turnId: actionTurnId,
        prompt,
        attachments: [],
        executionMode: 'hitl',
        autoApprove: false,
        isSuperMasterAsk: false,
        isHostAction: true,
        disableSkills: true,
        reasoningEffort: 'low',
        member,
        workspaceDir: workspaceDir || this.workspacesBaseRoot || os.tmpdir(),
        signal: abortController.signal,
        // Hard 1-hop containment: target host never receives cross-host tools (run_host_action / ask_host_readonly / handoff_to_chief).
        hubTools: [],
        onDelta: (chunk) => {
          answerText += String(chunk || '');
        },
        onTool: () => {},
        onApproval: async ({ toolName = '', summary = '', permissionRequest = null } = {}) => {
          const risk = classifyL3ToolApproval({ toolName, summary, permissionRequest });
          if (risk.isL3) return 'rejected';
          return 'allowed-once';
        },
        onQuestion: async () => ({ answer: '' }),
      });

      const finalAnswer = String((result && result.text) || answerText || '').trim();
      await this._postHostActionReply(replyPath, {
        status: timedOut ? 'timeout' : 'completed',
        answer: finalAnswer,
        ...(timedOut ? { error: '跨机操作执行超时。' } : {}),
      });
    } catch (err) {
      await this._postHostActionReply(replyPath, {
        status: timedOut ? 'timeout' : 'failed',
        answer: answerText.trim(),
        error: timedOut
          ? '跨机操作执行超时。'
          : (err && err.message ? String(err.message).slice(0, 300) : '跨机操作执行失败'),
      });
    } finally {
      clearTimeout(timer);
    }
  },
};

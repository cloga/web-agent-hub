import { classifyL3ToolApproval } from '../../shared/l3ToolRisk.mjs';
import { isRestrictedToolMode } from '../../shared/policy.mjs';

export function resolveDshPermissionPolicy({
  executionMode = 'hitl',
  localEditPolicy = '',
  isSuperMasterAsk = false,
  isExternalSession = false,
} = {}) {
  if (isExternalSession) return null;
  const restricted = Boolean(isSuperMasterAsk) || isRestrictedToolMode({ executionMode, localEditPolicy });
  if (restricted) {
    return { sandboxMode: 'read-only', approvalPolicy: 'ask' };
  }
  // Autopilot never auto-grants wider sandbox permissions; Hub's approval waterfall enforces executionMode.
  return { sandboxMode: 'workspace-write', approvalPolicy: 'ask' };
}

export function isApprovalOrBoundaryQuestion(question) {
  const kind = String(question?.intent?.kind || '').trim().toLowerCase();
  return kind === 'approval' || kind === 'human_boundary' || question?.intent?.l3 === true;
}

export const UNATTENDED_AUTOPILOT_QUESTION_REJECTION =
  'Unattended autopilot turn cannot wait for interactive user questions. Pick the safest reversible default, document any assumptions briefly, and continue; only stop with [WORK_ORDER_BLOCKED] if a real L3 approval, credential, or irreversible human boundary blocks progress.';

export function evaluateDshHostActionApproval({ toolName, summary, permissionRequest, member }) {
  if (!member) return 'rejected';
  const role = String(member.role || '').trim().toLowerCase();
  const policy = String(member.approvalPolicy || '').trim().toLowerCase();
  if (role === 'kid' || policy === 'deny_unsafe') return 'rejected';
  return classifyL3ToolApproval({ toolName, summary, permissionRequest }).isL3 ? 'rejected' : 'allowed-once';
}

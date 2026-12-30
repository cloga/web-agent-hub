'use strict';

const {
  MIN_PROTOCOL_VERSION,
  MAX_PROTOCOL_VERSION,
  BINARY_FRAME_KIND,
  BINARY_FRAME_CONTENT_TYPE,
  resolveServerProtocolCap,
  negotiateProtocol,
} = require('./binaryProtocol');

const PROTOCOL_VERSION = '1.0';
const DEFAULT_PUBSUB_HUB = 'agenthub';
const EXECUTION_MODES = Object.freeze(['autopilot', 'hitl', 'readonly', 'no_tools']);
const DEFAULT_EXECUTION_MODE = 'autopilot';
const ROUTED_FOLLOWUP_ROLE = 'super_master_routed_followup';
const PROJECT_COORDINATOR_ROLE = 'project_coordinator';

function resolveDefaultExecutionMode(env = process.env) {
  const raw = String((env && env.HUB_DEFAULT_EXECUTION_MODE) || '').trim().toLowerCase();
  return EXECUTION_MODES.includes(raw) ? raw : DEFAULT_EXECUTION_MODE;
}

const EVENT_TYPES = Object.freeze({
  MESSAGE_CREATED: 'session.message',
  SESSION_QUEUE_UPDATED: 'session.queue.updated',
  SESSION_QUEUE_COMMAND: 'session.queue.command',
  SESSION_PHASE_CHANGED: 'session.phase.changed',
  DECISION_INBOX_CHANGED: 'decision.inbox.changed',
  TURN_START: 'turn.start',
  TURN_QUEUE_PRESSURE: 'turn.queue_pressure',
  TURN_DELTA: 'turn.delta',
  TURN_TOOL: 'turn.tool',
  TURN_APPROVAL_REQUEST: 'turn.approval_request',
  TURN_APPROVAL_DECISION: 'turn.approval_decision',
  TURN_QUESTION_REQUEST: 'turn.question_request',
  TURN_QUESTION_ANSWER: 'turn.question_answer',
  TURN_DONE: 'turn.done',
  TURN_ERROR: 'turn.error',
  TURN_CANCEL: 'turn.cancel',
  TURN_CANCEL_SCOPED: 'turn.cancel.scoped',
  ROOM_HANDOFF: 'room.handoff',
  ROOM_BATCH: 'room.batch',
  ROOM_WORK_ORDER: 'room.work_order',
  WORK_ORDER_MERGE_PR: 'work_order.merge_pr',
  WORK_ORDER_MERGE_PR_RESULT: 'work_order.merge_pr_result',
  SUPER_MASTER_ASK: 'super_master.ask',
  SUPER_MASTER_BOUND_ASK: 'super_master.ask_bound',
  SUPER_MASTER_BOUNDED_ASK: 'super_master.ask_bounded',
  SUPER_MASTER_HANDOVER_BRIEF: 'super_master.handover_brief',
  SUPER_MASTER_RUN: 'super_master.run',
  GAME_TURN: 'game.turn',
  PEER_MESSAGE: 'peer.message',
  REPO_INIT: 'repo.init',
  REPO_INIT_RESULT: 'repo.init_result',
  MCP_STATUS: 'mcp.status',
  MCP_SERVERS: 'mcp.servers',
  MCP_LIST: 'mcp.list',
  MCP_OAUTH_START: 'mcp.oauth_start',
  MCP_OAUTH_CALLBACK: 'mcp.oauth_callback',
  MCP_RECONNECT: 'mcp.reconnect',
  MCP_TOGGLE: 'mcp.toggle',
  HOST_HEARTBEAT: 'host.heartbeat',
  HOST_ACTION_RUN: 'host.action_run',
  HOST_PROTOCOL_PROBE: 'host.protocol_probe',
  HOST_PRUNE_SESSIONS: 'host.prune_sessions',
  HOST_SESSIONS: 'host.sessions',
  HOST_TOPOLOGY_DELTA: 'host.topology_delta',
  AZURE_AUTH_START: 'azure.auth_start',
  AZURE_AUTH_CANCEL: 'azure.auth_cancel',
  AZURE_AUTH_ACTION: 'azure.auth_action',
  GITHUB_AUTH_START: 'github.auth_start',
  GITHUB_AUTH_CANCEL: 'github.auth_cancel',
  GITHUB_AUTH_ACTION: 'github.auth_action',
  GITHUB_AUTH_PROBE: 'github.auth_probe',
  GITHUB_AUTH_STATUS: 'github.auth_status',
  COPILOT_AUTH_START: 'copilot.auth_start',
  COPILOT_AUTH_CANCEL: 'copilot.auth_cancel',
  WORKFLOW_RUN_UPDATE: 'workflow.run.update',
  WORKFLOW_RESUME: 'workflow.resume',
});

const ROLES = Object.freeze({
  OWNER: 'owner',
  FAMILY: 'family',
  KID: 'kid',
});

const APPROVAL_POLICIES = Object.freeze({
  WORKSPACE_AUTO_RELAY_DANGER: 'workspace_auto_relay_danger',
  RELAY_ALL: 'relay_all',
  SAFE_AUTO_RELAY_REST: 'safe_auto_relay_rest',
  DENY_UNSAFE: 'deny_unsafe',
});

function sanitizeId(raw, fallback = '') {
  const s = String(raw || '').trim();
  if (!s) return fallback;
  const cleaned = s.replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 64);
  return cleaned || fallback;
}

function hostGroup(hostId) {
  return `host:${sanitizeId(hostId)}`;
}

function sessionGroup(sessionId) {
  return `session:${sanitizeId(sessionId)}`;
}

function memberGroup(memberId) {
  return `member:${sanitizeId(memberId)}`;
}

function defaultApprovalPolicyForRole(role) {
  if (role === ROLES.KID) return APPROVAL_POLICIES.DENY_UNSAFE;
  return APPROVAL_POLICIES.WORKSPACE_AUTO_RELAY_DANGER;
}

function buildEnvelope(type, payload, meta = {}) {
  return {
    v: PROTOCOL_VERSION,
    type,
    ts: new Date().toISOString(),
    ...meta,
    payload: payload || {},
  };
}

module.exports = {
  PROTOCOL_VERSION,
  MIN_PROTOCOL_VERSION,
  MAX_PROTOCOL_VERSION,
  BINARY_FRAME_KIND,
  BINARY_FRAME_CONTENT_TYPE,
  resolveServerProtocolCap,
  negotiateProtocol,
  DEFAULT_PUBSUB_HUB,
  EXECUTION_MODES,
  DEFAULT_EXECUTION_MODE,
  ROUTED_FOLLOWUP_ROLE,
  PROJECT_COORDINATOR_ROLE,
  resolveDefaultExecutionMode,
  EVENT_TYPES,
  ROLES,
  APPROVAL_POLICIES,
  sanitizeId,
  hostGroup,
  sessionGroup,
  memberGroup,
  defaultApprovalPolicyForRole,
  buildEnvelope,
};

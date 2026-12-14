'use strict';

function sourceFailureReason(result) {
  switch (result.status) {
    case 'ok':
    case 'pending':
    case 'running':
      return '';
    case 'offline':
    case 'forbidden':
    case 'timeout':
      return result.status;
    case 'mcp_unavailable':
      // Older heartbeat publishers can collapse reconnect hints and tool-result
      // text into auth_required, and missing definitions into disabled.
      switch (result.mcpStatus) {
        case 'auth_required': return 'mcp_auth_unverified';
        case 'disabled': return 'mcp_disabled_unverified';
        case 'connecting': return 'mcp_connecting';
        case 'not_configured': return 'mcp_inventory_unknown';
        default: return 'unknown';
      }
    default:
      return ['readonly_unsupported', 'workspace_unavailable'].includes(result.preflightFailure)
        ? result.preflightFailure : 'unknown';
  }
}

function sourceMcpFailureMessage(status) {
  switch (status) {
    case 'auth_required': return '宿主报告 MCP 认证异常，但尚无法确认需要登录。';
    case 'disabled': return '宿主报告 MCP 服务不可用，但尚无法确认已禁用。';
    case 'connecting': return '核查时 MCP 服务正在连接，尚未确认恢复。';
    case 'not_configured': return '宿主未报告该 MCP 服务的状态，无法确认是否已配置。';
    default: return 'MCP 服务不可用，回执未记录可核验的故障类型。';
  }
}

module.exports = { sourceFailureReason, sourceMcpFailureMessage };

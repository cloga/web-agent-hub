'use strict';

function sourceFailureReason(result) {
  switch (result.status) {
    case 'ok':
    case 'pending':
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
      return result.preflightFailure === 'readonly_unsupported' ? 'readonly_unsupported' : 'unknown';
  }
}

module.exports = { sourceFailureReason };

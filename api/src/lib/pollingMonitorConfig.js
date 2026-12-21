'use strict';

function isPollingMonitoringEnabled(env = process.env) {
  const value = String(env?.HUB_ENABLE_POLLING_MONITORS || '').trim().toLowerCase();
  return value === '1' || value === 'true';
}

module.exports = { isPollingMonitoringEnabled };

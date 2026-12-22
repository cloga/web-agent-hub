'use strict';

// Background scheduled and heartbeat-driven patrols are disabled by default
// (on-demand HTTP endpoints only) to prevent idle LLM token consumption.
// Set HUB_ENABLE_SCHEDULED_PATROLS=1 to opt back into automatic background patrols.
function isScheduledPatrolsEnabled(env = process.env) {
  return String(env?.HUB_ENABLE_SCHEDULED_PATROLS || '').trim() === '1';
}

module.exports = {
  isScheduledPatrolsEnabled,
};

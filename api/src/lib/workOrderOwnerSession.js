'use strict';

const { PROJECT_COORDINATOR_ROLE, ROUTED_FOLLOWUP_ROLE } = require('./protocol');

const INTERNAL_ROLES = ['super_master_verifier', 'super_master_lead_triage', 'verifier', ROUTED_FOLLOWUP_ROLE];

function isOperationalWorkOrderOwner(session) {
  return Boolean(session && !session.hidden && !INTERNAL_ROLES.includes(session.sessionRole)
    && (session.kind === 'room' || session.isSuperMaster || session.sessionRole === PROJECT_COORDINATOR_ROLE));
}

module.exports = { isOperationalWorkOrderOwner };

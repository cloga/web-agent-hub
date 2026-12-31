'use strict';

const { PROJECT_COORDINATOR_ROLE, ROUTED_FOLLOWUP_ROLE } = require('./protocol');

const MAX_ROLLOVER_HOPS = 8;
const READONLY_INTERNAL_ROLES = new Set(['super_master_verifier', 'super_master_lead_triage', ROUTED_FOLLOWUP_ROLE]);

function normalizedRole(session) {
  return String(session.sessionRole || '').trim() || (session.isSuperMaster ? 'super_master' : '');
}

function matchesRolloverLineage(origin, candidate) {
  if (!origin || !candidate || candidate.hidden) return false;
  if (!origin.memberId || candidate.memberId !== origin.memberId) return false;
  if (Boolean(origin.isSuperMaster) !== Boolean(candidate.isSuperMaster)) return false;
  const originRole = normalizedRole(origin);
  if (originRole !== normalizedRole(candidate) || READONLY_INTERNAL_ROLES.has(originRole)) return false;
  if ((origin.projectId || '') !== (candidate.projectId || '')) return false;
  if (origin.isSuperMaster || originRole === PROJECT_COORDINATOR_ROLE) return true;
  const originRoot = origin.phaseRootSessionId || origin.sessionId;
  return Boolean(originRoot && originRoot === (candidate.phaseRootSessionId || candidate.sessionId));
}

module.exports = { MAX_ROLLOVER_HOPS, READONLY_INTERNAL_ROLES, matchesRolloverLineage };

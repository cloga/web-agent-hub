'use strict';

const {
  authenticateHostRequestAsync, authenticateMemberRequest, canMemberAccessAgentNode, findMemberById,
} = require('./auth');
const { sanitizeId } = require('./protocol');
const { VERIFIER_ROLE } = require('./superMasterVerifier');
const { LEAD_TRIAGE_ROLE } = require('./leadTriage');

async function resolveGovernanceCaller(request, store, { body = null, env = process.env } = {}) {
  const member = authenticateMemberRequest(request, env);
  if (member) return { ok: true, mode: 'member', member };

  const hostAuth = await authenticateHostRequestAsync(request, store, env);
  if (!hostAuth) {
    return { ok: false, status: 401, code: 'UNAUTHORIZED', error: 'Unauthorized' };
  }

  let node = hostAuth.agentNode || null;
  if (!node && typeof store.getAgentNode === 'function') {
    node = await store.getAgentNode(hostAuth.hostId).catch(() => null);
  }
  if (!node && typeof store.listAgentNodes === 'function') {
    const nodes = await store.listAgentNodes();
    node = nodes.find((n) => n.agentId === hostAuth.hostId) || null;
  }
  if (node?.enabled === false) {
    return { ok: false, status: 403, code: 'HOST_DISABLED', error: 'Authenticated host is disabled.' };
  }

  const url = new URL(request.url || 'http://localhost/', 'http://localhost');
  const superMasterSessionId = sanitizeId(body?.superMasterSessionId || url.searchParams.get('superMasterSessionId') || '');
  if (!superMasterSessionId) {
    return { ok: false, status: 400, code: 'SUPER_MASTER_SESSION_REQUIRED', error: 'superMasterSessionId is required for host authentication.' };
  }

  const smSession = await store.getSession(superMasterSessionId);
  if (!smSession || !smSession.isSuperMaster) {
    return { ok: false, status: 403, code: 'NOT_SUPER_MASTER_SESSION', error: 'Only a Super Master session may call this endpoint.' };
  }
  if ([VERIFIER_ROLE, LEAD_TRIAGE_ROLE].includes(smSession.sessionRole)) {
    return { ok: false, status: 403, code: 'FORBIDDEN', error: 'PR governance patrol is limited to the main Super Master session.' };
  }
  if (smSession.hostId !== hostAuth.hostId) {
    return { ok: false, status: 403, code: 'HOST_MISMATCH', error: 'Authenticated host does not own the Super Master session.' };
  }
  const resolvedMember = findMemberById(smSession.memberId, env);
  if (!resolvedMember) {
    return { ok: false, status: 403, code: 'FORBIDDEN', error: 'Session member could not be resolved.' };
  }
  if (!canMemberAccessAgentNode(resolvedMember, hostAuth.hostId, node)) {
    return { ok: false, status: 403, code: 'FORBIDDEN', error: 'The session member cannot access the Super Master host.' };
  }
  return { ok: true, mode: 'host', member: resolvedMember, hostAuth, superMasterSession: smSession };
}

module.exports = { resolveGovernanceCaller };

'use strict';

const { randomUUID } = require('node:crypto');
const { authenticateMemberRequest, canMemberAccessSession } = require('../lib/auth');
const { prepareCoordinatorIngress, withAutomaticPhase } = require('../lib/coordinatorPhase');
const { LEAD_TRIAGE_ROLE } = require('../lib/leadTriage');
const { isPlainObject } = require('../lib/pageContext');
const { activeProjectForLead, canRequestProjectLeadLocalEdit, isProjectCoordinator } = require('../lib/projects');
const { sanitizeId, ROUTED_FOLLOWUP_ROLE } = require('../lib/protocol');
const { loadNodeAndHostMapsForSession } = require('../lib/roomParticipants');
const { getStore } = require('../lib/store');
const { isOrdinarySuperMaster } = require('../lib/superMaster');
const { VERIFIER_ROLE } = require('../lib/superMasterVerifier');

function projectLocalEditForbidden() {
  return { status: 403, jsonBody: { error: 'Only the Project Owner can grant local execution for a Project Lead turn.' } };
}

async function handleSubmitTurn(request, { allowContentAlias = false } = {}) {
  const sessionId = sanitizeId(request.params && request.params.sessionId);
  if (!sessionId) return { status: 400, jsonBody: { error: 'Missing sessionId' } };
  const member = authenticateMemberRequest(request);
  if (!member) return { status: 401, jsonBody: { error: 'Unauthorized' } };

  const store = getStore();
  const session = await store.getSession(sessionId);
  if (!session || session.sessionRole === ROUTED_FOLLOWUP_ROLE) return { status: 404, jsonBody: { error: 'Session not found' } };
  if ([VERIFIER_ROLE, LEAD_TRIAGE_ROLE].includes(session.sessionRole)) {
    return { status: 403, jsonBody: { error: 'Verifier sessions are readonly audit records. Inspect the bound work-order ledger instead.', code: 'VERIFIER_READONLY_ARCHIVE' } };
  }
  const { hostMap, nodeMap } = await loadNodeAndHostMapsForSession(store, session);
  if (!canMemberAccessSession(member, session, nodeMap.get(session.hostId) || null, nodeMap)) {
    return { status: 403, jsonBody: { error: 'Host not permitted.' } };
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return { status: 400, jsonBody: { error: 'Invalid JSON body.' } };
  }
  if (!isPlainObject(body)) return { status: 400, jsonBody: { error: 'JSON body must be an object.' } };
  if (allowContentAlias && Object.hasOwn(body, 'prompt') && Object.hasOwn(body, 'content') && body.prompt !== body.content) {
    return { status: 400, jsonBody: { error: 'Specify either prompt or content, not conflicting values.' } };
  }
  const prompt = allowContentAlias && !Object.hasOwn(body, 'prompt') ? body.content : body.prompt;
  body = { ...body, prompt: String(prompt || '').trim() };

  const queue = require('./sessionQueue');
  if (body.deliveryMode === 'queue') return queue.enqueueSessionTurn(request, body);
  if ((isOrdinarySuperMaster(session) || isProjectCoordinator(session)) && String(body.deliveryMode || '').toLowerCase() === 'steer') {
    return queue.enqueueSessionTurn(request, {
      ...body,
      clientItemId: body.clientItemId ?? randomUUID(),
      replyTo: body.replyToMessageId ? { ...(isPlainObject(body.replyTo) ? body.replyTo : {}), messageId: body.replyToMessageId } : null,
    }, { steer: true });
  }
  const phase = body.prompt || body.attachments?.length
    ? await prepareCoordinatorIngress(store, session, member, nodeMap, hostMap, body.clientItemId) : null;
  if (phase?.status === 409) return phase;
  const target = phase?.session || session;
  if (body.allowLocalEditOnce === true && !canRequestProjectLeadLocalEdit(target, member)) return projectLocalEditForbidden();
  if (isProjectCoordinator(target) && !await activeProjectForLead(store, target)) {
    return { status: 409, jsonBody: { error: 'Open the current Project Lead chat before sending.', code: 'PROJECT_SESSION_UNAVAILABLE' } };
  }
  const response = target.isSuperMaster
    ? await queue.submitInteractiveSessionTurn(store, target, member, body)
    : await queue.submitSessionTurn(store, target.sessionId, member, body);
  return withAutomaticPhase(response, phase);
}

module.exports = { handleSubmitTurn, projectLocalEditForbidden };

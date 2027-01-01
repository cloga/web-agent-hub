'use strict';

const { ROLES } = require('./protocol');

// A host or device acting for an owner is not a signed-in owner viewing the audit.
function voiceSessionForViewer(member, session) {
  if (!session || member?.role === ROLES.OWNER) return session;
  const { turnVoiceprintAttestations, ...visible } = session;
  if (visible.queueDispatch?.voiceprintAttestation) {
    const { voiceprintAttestation, ...dispatch } = visible.queueDispatch;
    visible.queueDispatch = dispatch;
  }
  if (Array.isArray(visible.chiefHandoffs)) {
    visible.chiefHandoffs = visible.chiefHandoffs.map(({ voiceprintAudit, requestFingerprint, ...receipt }) => {
      if (voiceprintAudit?.auditId && receipt.clientItemId === voiceprintAudit.auditId) delete receipt.clientItemId;
      return receipt;
    });
  }
  return visible;
}

function voiceResponseForViewer(member, response) {
  const body = response?.jsonBody;
  if (!body || member?.role === ROLES.OWNER) return response;
  const jsonBody = { ...body };
  for (const key of ['session', 'previousSession', 'sourceSession']) {
    if (body[key]) jsonBody[key] = voiceSessionForViewer(member, body[key]);
  }
  return { ...response, jsonBody };
}

module.exports = { voiceSessionForViewer, voiceResponseForViewer };

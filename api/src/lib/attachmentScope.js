'use strict';

const { sanitizeId } = require('./protocol');

// Attachment paths allow longer segments than session IDs. Never alias a long
// screen attachment to another blob by truncating its key at 64 characters.
function attachmentSegment(value) {
  return typeof value === 'string' && /^[\w-][\w.-]{0,119}$/.test(value) ? value : sanitizeId(value);
}

// Direct SAS uploads can write arbitrary metadata. Only the server may assert
// a session binding. Legacy tv_ keys are never issued by the SAS endpoint.
function scopeMetadata(credential, blobKey, sessionId) {
  if (!sessionId) return {};
  const sessionscope = sanitizeId(sessionId);
  return { sessionscope, ...(credential && {
    scopeproof: credential.computeHMACSHA256(`attachment-scope:v1\n${blobKey}\n${sessionscope}`),
  }) };
}

function readScope(credential, blobKey, metadata) {
  const scope = metadata?.sessionscope;
  if (!scope || scope !== sanitizeId(scope)) return {};
  if (credential && !blobKey.split('/').at(-1).startsWith('tv_')
    && metadata.scopeproof !== scopeMetadata(credential, blobKey, scope).scopeproof) return {};
  return { sessionScope: scope };
}

module.exports = { attachmentSegment, scopeMetadata, readScope };

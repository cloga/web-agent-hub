'use strict';

const { app } = require('@azure/functions');
const { authenticateMemberRequest } = require('../lib/auth');
const { ROLES } = require('../lib/protocol');
const { getStore } = require('../lib/store');
const { parseBrandingUpdate, loadBranding, updateBranding } = require('../lib/branding');

async function handleBrandingSettings(request) {
  const member = authenticateMemberRequest(request);
  if (!member) return { status: 401, jsonBody: { error: 'Unauthorized' } };
  const headers = { 'Cache-Control': 'no-store' };
  if (request.method === 'GET') {
    return { status: 200, headers, jsonBody: { branding: await loadBranding(getStore()) } };
  }
  if (member.role !== ROLES.OWNER) return { status: 403, jsonBody: { error: 'Forbidden' } };

  let body;
  try { body = await request.json(); }
  catch { return { status: 400, jsonBody: { error: 'Invalid JSON body.' } }; }
  let update;
  try { update = parseBrandingUpdate(body); }
  catch (error) { return { status: 400, jsonBody: { error: error.message } }; }

  const branding = await updateBranding(getStore(), update);
  if (!branding) return { status: 409, jsonBody: { error: 'Branding changed concurrently. Please retry.' } };
  return { status: 200, headers, jsonBody: { branding } };
}

app.http('brandingSettings', {
  methods: ['GET', 'PATCH'],
  authLevel: 'anonymous',
  route: 'settings/branding',
  handler: handleBrandingSettings,
});

module.exports = { handleBrandingSettings };

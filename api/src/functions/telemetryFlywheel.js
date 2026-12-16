'use strict';

const { app } = require('@azure/functions');
const { authenticateMemberRequest } = require('../lib/auth');
const { normalizeRepo } = require('../lib/githubAuth');
const { getStore } = require('../lib/store');
const { DEFAULT_WINDOW_HOURS, loadTelemetryFlywheel, captureTelemetryBaseline } = require('../lib/telemetryFlywheel');

const respond = (status, jsonBody) => ({ status, headers: { 'Cache-Control': 'no-store' }, jsonBody });

async function handleTelemetryFlywheel(request, {
  store = null, env = process.env, nowMs = Date.now(), logger = console, snapshot = false,
} = {}) {
  try {
    const member = authenticateMemberRequest(request, env);
    if (!member) return respond(401, { ok: false, code: 'UNAUTHORIZED', error: 'Unauthorized' });
    if (snapshot && member.role !== 'owner') {
      return respond(403, { ok: false, code: 'FORBIDDEN', error: 'Only an owner may capture a flywheel baseline.' });
    }
    const params = new URL(request.url, 'http://localhost').searchParams;
    const rawHours = params.get('windowHours') ?? String(DEFAULT_WINDOW_HOURS);
    const windowHours = Number(rawHours);
    if (params.getAll('windowHours').length > 1 || !/^\d{1,3}$/.test(rawHours) || windowHours < 24 || windowHours > 168) {
      return respond(400, { ok: false, code: 'INVALID_WINDOW', error: 'windowHours must be an integer from 24 to 168.' });
    }
    const repoFilter = normalizeRepo(params.get('repo'));
    if (params.getAll('repo').length > 1 || (params.has('repo') && !repoFilter)) {
      return respond(400, { ok: false, code: 'INVALID_REPO', error: 'Expected one valid GitHub owner/repo.' });
    }
    const activeStore = store || getStore(env);
    const flywheel = await loadTelemetryFlywheel({ store: activeStore, member, nowMs, windowHours, repoFilter });
    if (!snapshot) return respond(200, { ok: true, ...flywheel.report });
    const result = await captureTelemetryBaseline(activeStore, flywheel, 'manual');
    return respond(result.created ? 201 : 200, { ok: true, ...result });
  } catch (error) {
    if (error?.status === 403) return respond(403, { ok: false, code: error.code, error: error.message });
    logger.error('[telemetry-flywheel] Could not process telemetry.', error?.name);
    return respond(503, { ok: false, code: 'TELEMETRY_UNAVAILABLE', error: 'Telemetry flywheel unavailable.' });
  }
}

for (const [name, methods, route, snapshot] of [
  ['superMasterTelemetryFlywheel', ['GET'], 'super-master/telemetry-flywheel', false],
  ['superMasterTelemetryFlywheelSnapshot', ['POST'], 'super-master/telemetry-flywheel/snapshot', true],
]) {
  app.http(name, {
    methods, route, authLevel: 'anonymous',
    handler: (request, context) => handleTelemetryFlywheel(request, { logger: context, snapshot }),
  });
}

module.exports = { handleTelemetryFlywheel };

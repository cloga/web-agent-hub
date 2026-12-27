'use strict';

const {
  authenticateHostRequestAsync,
  authenticateMemberRequest,
  findMemberById,
} = require('./auth');
const { sanitizeId } = require('./protocol');

function readQuerySessionId(request) {
  if (request?.query && typeof request.query.get === 'function') return sanitizeId(request.query.get('sessionId') || '');
  if (request?.query && typeof request.query === 'object') return sanitizeId(request.query.sessionId || '');
  if (typeof request?.url === 'string') {
    try { return sanitizeId(new URL(request.url, 'http://localhost').searchParams.get('sessionId') || ''); } catch { return ''; }
  }
  return '';
}

async function resolveGameCallerMember(
  request,
  store,
  { gameId = '', sessionIdHint = '', allowDeviceGameGrant = false, env = process.env } = {},
) {
  const directMember = authenticateMemberRequest(request, env);
  if (directMember) return { member: directMember, viaHost: false, mode: 'member' };

  const hostAuth = await authenticateHostRequestAsync(request, store, env);
  if (!hostAuth?.hostId) return null;

  const sid = sanitizeId(sessionIdHint || readQuerySessionId(request));
  if (sid) {
    const session = typeof store?.getSession === 'function' ? await store.getSession(sid) : null;
    if (!session || session.archivedAt || session.hostId !== hostAuth.hostId || !session.memberId) return null;
    const member = findMemberById(session.memberId, env);
    return member ? { member, viaHost: true, mode: 'session', hostId: hostAuth.hostId, sessionId: sid } : null;
  }

  const safeGameId = sanitizeId(gameId);
  if (allowDeviceGameGrant && safeGameId && typeof store?.getDeviceRegistry === 'function') {
    const current = await store.getDeviceRegistry().catch(() => null);
    const devices = current?.value?.devices;
    if (devices && typeof devices === 'object' && !Array.isArray(devices)) {
      for (const record of Object.values(devices)) {
        if (!record || typeof record !== 'object' || record.hostId !== hostAuth.hostId) continue;
        const authGame = record.authorizedGame;
        if (!authGame || authGame.gameId !== safeGameId || !authGame.memberId) continue;
        const member = findMemberById(authGame.memberId, env);
        if (member) {
          return { member, viaHost: true, mode: 'device_game', hostId: hostAuth.hostId, gameId: safeGameId };
        }
      }
    }
  }

  return null;
}

module.exports = { resolveGameCallerMember, readQuerySessionId };

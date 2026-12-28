'use strict';

const { isProjectCoordinator } = require('./projects');
const { isDirectSessionBusy } = require('./directPhase');
const { parseFavoriteKey } = require('./sessionFavorites');

const MAX_RECENT_SESSIONS_PER_WORKSPACE = 10;
const DEFAULT_EMPTY_SESSION_TITLE = '新对话';
const DEFAULT_MAX_ARCHIVE_PER_SWEEP = 40;
const WORKSPACE_RETENTION_ARCHIVE_REASON = 'workspace_retention';
const MAX_EMPTY_REUSE_PROBES = 5;
const SPECIAL_SESSION_ROLES = new Set([
  'super_master',
  'super_master_verifier',
  'super_master_lead_triage',
  'super_master_routed_followup',
]);

function normalizeWorkspaceBucketKey(workspaceId) {
  return String(workspaceId || '').trim();
}

function toTimestampMs(iso) {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

function compareSessionsNewestFirst(a, b) {
  const diff = toTimestampMs(b?.updatedAt || b?.createdAt) - toTimestampMs(a?.updatedAt || a?.createdAt);
  if (diff !== 0) return diff;
  return String(b?.sessionId || '').localeCompare(String(a?.sessionId || ''));
}

function isRetentionManagedDirectSession(session, memberId = '') {
  if (!session || typeof session !== 'object' || !session.sessionId || !session.hostId) return false;
  if (memberId && session.memberId !== memberId) return false;
  if (session.kind === 'room' || session.isSuperMaster || session.hidden) return false;
  if (session.archivedAt || session.rolloverTargetId || session.supersededBy) return false;
  if (isProjectCoordinator(session)) return false;
  if (session.workOrderId && session.workOrderRoomId) return false;
  if (session.sessionRole && SPECIAL_SESSION_ROLES.has(String(session.sessionRole))) return false;
  return true;
}

function buildFavoriteLookup(favoriteRecord) {
  const sessionIds = new Set();
  const nativeKeys = new Set();
  const refs = Array.isArray(favoriteRecord?.refs) ? favoriteRecord.refs : [];
  for (const ref of refs) {
    if (!ref || typeof ref !== 'object') continue;
    if (typeof ref.sessionId === 'string' && ref.sessionId) {
      sessionIds.add(ref.sessionId);
    }
    const parts = parseFavoriteKey(ref.key);
    if (!parts) continue;
    if (parts.length === 1) {
      sessionIds.add(parts[0]);
    } else if (parts.length === 2) {
      nativeKeys.add(`${parts[0]}\0${parts[1]}`);
    }
  }
  return { sessionIds, nativeKeys };
}

function isSessionFavorited(session, favoriteLookup) {
  if (!session || !favoriteLookup) return false;
  if (favoriteLookup.sessionIds.has(session.sessionId)) return true;
  if (session.dshSessionId && favoriteLookup.nativeKeys.has(`${session.hostId}\0${session.dshSessionId}`)) {
    return true;
  }
  return false;
}

async function resolveFavoriteLookup(store, memberId, favoriteRecord) {
  if (favoriteRecord !== undefined) {
    if (favoriteRecord === null) return null;
    return buildFavoriteLookup(favoriteRecord);
  }
  if (!store || typeof store.getSessionFavorites !== 'function' || !memberId) {
    return buildFavoriteLookup({ refs: [] });
  }
  let loaded;
  try {
    loaded = await store.getSessionFavorites(memberId);
  } catch {
    return null;
  }
  if (!loaded || typeof loaded !== 'object') return null;
  return buildFavoriteLookup(loaded);
}

function resolveDefaultWorkspaceSessionTitle({ workspaceTitle = '', workspacePath = '' } = {}) {
  const cleanTitle = String(workspaceTitle || '').trim().slice(0, 80);
  if (cleanTitle) return cleanTitle;
  const cleanPath = String(workspacePath || '').trim().replace(/[\\/]+$/, '');
  if (!cleanPath) return '';
  return (cleanPath.split(/[\\/]/).filter(Boolean).pop() || '').trim().slice(0, 80);
}

function resolveDirectSessionTitle({ rawTitle = '', workspaceTitle = '', workspacePath = '', isSuperMaster = false } = {}) {
  const defaultRepoTitle = !isSuperMaster
    ? resolveDefaultWorkspaceSessionTitle({ workspaceTitle, workspacePath })
    : '';
  const defaultTitle = isSuperMaster ? 'Super Master' : (defaultRepoTitle || DEFAULT_EMPTY_SESSION_TITLE);
  const cleanRaw = typeof rawTitle === 'string' ? rawTitle.trim().slice(0, 80) : '';
  const title = (!cleanRaw || (!isSuperMaster && cleanRaw === DEFAULT_EMPTY_SESSION_TITLE && defaultRepoTitle))
    ? defaultTitle
    : cleanRaw;
  return { title, defaultTitle };
}

function isEmptyReusableTitle(session) {
  if (!session || session.titleCustom) return false;
  const title = String(session.title || '').trim();
  if (!title || title === DEFAULT_EMPTY_SESSION_TITLE) return true;
  const wsTitle = resolveDefaultWorkspaceSessionTitle(session);
  return Boolean(wsTitle && title === wsTitle);
}

async function findReusableEmptyDirectSession({
  store,
  memberId,
  hostId,
  workspaceId = '',
  relayOnly = false,
  host = null,
  initialChatPreferences = null,
  allSessions = null,
  favoriteRecord,
}) {
  if (!store || !memberId || !hostId) return null;
  const sessions = Array.isArray(allSessions)
    ? allSessions
    : await store.listSessionsForMember(memberId, true);
  const targetWorkspace = normalizeWorkspaceBucketKey(workspaceId);
  const targetRelayOnly = Boolean(relayOnly);
  const targetPrefsJson = JSON.stringify(initialChatPreferences || null);
  const favLookup = await resolveFavoriteLookup(store, memberId, favoriteRecord);
  if (!favLookup) return null;

  const candidates = sessions
    .filter((s) => (
      isRetentionManagedDirectSession(s, memberId)
      && s.hostId === hostId
      && normalizeWorkspaceBucketKey(s.workspaceId) === targetWorkspace
      && !s.dshSessionId
      && !s.sourceSessionId
      && !s.sourcePhaseSessionId
      && isEmptyReusableTitle(s)
      && Boolean(s.relayOnly) === targetRelayOnly
      && JSON.stringify(s.chatPreferences || null) === targetPrefsJson
      && !isDirectSessionBusy(s, host)
      && !isSessionFavorited(s, favLookup)
    ))
    .sort(compareSessionsNewestFirst);

  const probes = candidates.slice(0, MAX_EMPTY_REUSE_PROBES);
  for (const candidate of probes) {
    const msgs = await store.listMessages(candidate.sessionId, 1).catch(() => null);
    if (Array.isArray(msgs) && msgs.length === 0) {
      return candidate;
    }
  }
  return null;
}

async function tryReuseEmptyDirectSession({
  store,
  memberId,
  hostId,
  workspaceId = '',
  relayOnly = false,
  host = null,
  hostMap = null,
  initialChatPreferences = null,
  body = {},
  isRoom = false,
  isSuperMaster = false,
  dshSessionId = '',
  hasInitialPrefs = false,
  rawSourceSessionId = '',
  defaultTitle = '',
  favoriteRecord,
}) {
  if (
    isRoom
    || isSuperMaster
    || dshSessionId
    || body.sessionRole
    || hasInitialPrefs
    || rawSourceSessionId
    || body.appendDispatchNotice
    || body.reuseEmpty === false
  ) {
    return null;
  }
  const rawTitle = typeof body.title === 'string' ? body.title.trim() : '';
  const cleanDefault = String(defaultTitle || '').trim();
  if (rawTitle && rawTitle !== DEFAULT_EMPTY_SESSION_TITLE && (!cleanDefault || rawTitle !== cleanDefault)) {
    return null;
  }

  const reusable = await findReusableEmptyDirectSession({
    store,
    memberId,
    hostId,
    workspaceId,
    relayOnly,
    host,
    initialChatPreferences,
    favoriteRecord,
  });
  if (!reusable) return null;

  const nowIso = new Date().toISOString();
  const prefsChanged = Boolean(
    initialChatPreferences
    && JSON.stringify(reusable.chatPreferences || null) !== JSON.stringify(initialChatPreferences),
  );
  let reusedSession = reusable;
  if (typeof store.mutateSession === 'function') {
    const updated = await store.mutateSession(reusable.sessionId, (latest) => {
      if (!isRetentionManagedDirectSession(latest, memberId) || isDirectSessionBusy(latest, host)) {
        return { abort: true };
      }
      return {
        patch: {
          updatedAt: nowIso,
          ...(prefsChanged ? { chatPreferences: initialChatPreferences } : {}),
        },
        result: { reused: true },
      };
    });
    if (!updated?.result?.reused || !updated?.session) return null;
    reusedSession = updated.session;
  }
  await enforceWorkspaceSessionRetention({
    store,
    memberId,
    hostMap,
    hostId,
    workspaceId,
    protectSessionIds: [reusedSession.sessionId],
    favoriteRecord,
  });
  return reusedSession;
}

async function enforceWorkspaceSessionRetention({
  store,
  memberId,
  allSessions = null,
  hostMap = null,
  hostId = '',
  workspaceId,
  limit = MAX_RECENT_SESSIONS_PER_WORKSPACE,
  protectSessionIds = [],
  maxArchive = DEFAULT_MAX_ARCHIVE_PER_SWEEP,
  favoriteRecord,
  nowIso = new Date().toISOString(),
}) {
  const result = { archivedIds: [], updatedById: new Map() };
  if (!store || !memberId || limit <= 0 || maxArchive <= 0) return result;
  const sessions = Array.isArray(allSessions)
    ? allSessions
    : await store.listSessionsForMember(memberId, true);

  const filterHost = String(hostId || '').trim();
  const filterWorkspace = workspaceId !== undefined ? normalizeWorkspaceBucketKey(workspaceId) : null;
  const buckets = new Map();
  for (const s of sessions) {
    if (!isRetentionManagedDirectSession(s, memberId)) continue;
    if (filterHost && s.hostId !== filterHost) continue;
    const wsKey = normalizeWorkspaceBucketKey(s.workspaceId);
    if (filterWorkspace !== null && wsKey !== filterWorkspace) continue;
    const bucketKey = `${s.hostId}\0${wsKey}`;
    if (!buckets.has(bucketKey)) buckets.set(bucketKey, []);
    buckets.get(bucketKey).push(s);
  }

  let hasOverflow = false;
  for (const bucket of buckets.values()) {
    if (bucket.length > limit) {
      hasOverflow = true;
      break;
    }
  }
  if (!hasOverflow) return result;

  const favLookup = await resolveFavoriteLookup(store, memberId, favoriteRecord);
  if (!favLookup) return result;
  const protectedSet = new Set(Array.isArray(protectSessionIds) ? protectSessionIds.filter(Boolean) : []);
  const candidatesToArchive = [];

  for (const bucket of buckets.values()) {
    if (bucket.length <= limit) continue;
    bucket.sort(compareSessionsNewestFirst);
    let kept = 0;
    for (const s of bucket) {
      const host = hostMap && typeof hostMap.get === 'function' ? hostMap.get(s.hostId) : null;
      if (isSessionFavorited(s, favLookup) || isDirectSessionBusy(s, host)) {
        continue;
      }
      kept += 1;
      if (kept > limit && !protectedSet.has(s.sessionId)) {
        candidatesToArchive.push({ session: s, host });
      }
    }
  }

  if (candidatesToArchive.length === 0) return result;

  for (const { session, host } of candidatesToArchive.slice(0, maxArchive)) {
    if (typeof store.mutateSession !== 'function') break;
    const outcome = await store.mutateSession(
      session.sessionId,
      (latest) => {
        if (!isRetentionManagedDirectSession(latest, memberId) || isDirectSessionBusy(latest, host)) {
          return { abort: true };
        }
        return {
          patch: {
            archivedAt: nowIso,
            archiveReason: WORKSPACE_RETENTION_ARCHIVE_REASON,
          },
          result: { archived: true },
        };
      },
      { preserveUpdatedAt: true },
    ).catch(() => null);
    if (outcome?.result?.archived && outcome.session) {
      result.archivedIds.push(session.sessionId);
      result.updatedById.set(session.sessionId, outcome.session);
    }
  }

  return result;
}

module.exports = {
  MAX_RECENT_SESSIONS_PER_WORKSPACE,
  DEFAULT_EMPTY_SESSION_TITLE,
  WORKSPACE_RETENTION_ARCHIVE_REASON,
  normalizeWorkspaceBucketKey,
  resolveDefaultWorkspaceSessionTitle,
  resolveDirectSessionTitle,
  isRetentionManagedDirectSession,
  buildFavoriteLookup,
  findReusableEmptyDirectSession,
  tryReuseEmptyDirectSession,
  enforceWorkspaceSessionRetention,
};

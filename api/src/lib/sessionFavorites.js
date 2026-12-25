'use strict';

const { canMemberAccessSession } = require('./auth');
const { HOST_ONLINE_TTL_MS } = require('./hostCapacity');
const { sanitizeId } = require('./protocol');

const MAX_FAVORITES = 50;

function parseFavoriteKey(key) {
  if (typeof key !== 'string' || key.length > 240) return null;
  let parts;
  try { parts = JSON.parse(key); } catch { return null; }
  if (!Array.isArray(parts) || ![1, 2].includes(parts.length)
    || !parts[0] || sanitizeId(parts[0]) !== parts[0]
    || (parts.length === 2 && (typeof parts[1] !== 'string' || !parts[1].trim() || parts[1].length > 100))
    || JSON.stringify(parts) !== key) return null;
  return parts;
}

function isMachineSession(session) {
  return session && session.kind !== 'room' && !session.isSuperMaster
    && !(session.workOrderId && session.workOrderRoomId)
    && !session.hidden && !session.archivedAt && !session.supersededBy
    && !['super_master_lead_triage', 'super_master_verifier'].includes(session.sessionRole);
}

function createFavoriteResolver(member, sessions, { hostMap, nodeMap }, now = Date.now()) {
  const byId = new Map(sessions.map((s) => [s.sessionId, s]));
  const nativeBindings = new Map();
  for (const session of sessions) {
    if (session.kind === 'room' || !session.dshSessionId) continue;
    const key = JSON.stringify([session.hostId, session.dshSessionId]);
    const previous = nativeBindings.get(key);
    if (!previous || (!isMachineSession(previous) && isMachineSession(session))) nativeBindings.set(key, session);
  }
  return ({ key, sessionId, bindingGeneration }) => {
    const parts = parseFavoriteKey(key);
    if (!parts) return null;
    const [id, nativeId] = parts;
    const boundId = sessionId || (!nativeId ? id : '');
    const bound = boundId ? byId.get(boundId) : nativeBindings.get(key);
    if ((boundId && !bound) || (bound && !isMachineSession(bound))) return null;
    if (bindingGeneration && bindingGeneration !== bound?.nativeBindingGeneration) return null;
    if (nativeId && bound && (bound.hostId !== id || bound.dshSessionId !== nativeId)) return null;
    const hostId = nativeId ? id : bound.hostId;
    const host = hostMap.get(hostId);
    const node = nodeMap.get(hostId);
    if (!host && !node) return null;
    const permitted = (session) => canMemberAccessSession(member, session, node, nodeMap);
    if (bound && !permitted(bound)) return null;

    const tree = host?.workspaceTree || [];
    const externalId = nativeId || bound?.dshSessionId || '';
    const currentWorkspace = externalId && tree.find((ws) => ws.sessions?.some((row) => row.sessionId === externalId));
    const native = currentWorkspace && currentWorkspace.sessions.find((row) => row.sessionId === externalId);
    const workspaceId = currentWorkspace?.workspaceId || bound?.workspaceId || '';
    if ((!bound && !native) || !permitted({ hostId, workspaceId })) return null;

    const workspace = currentWorkspace || tree.find((ws) => ws.workspaceId === workspaceId);
    const title = (bound?.titleCustom ? bound.title : native?.title) || bound?.title || '未命名';
    const machine = String(host?.machine || '').trim();
    const online = Date.parse(host?.lastSeenAt) >= now - HOST_ONLINE_TTL_MS;
    const hostActive = Boolean(
      bound?.sessionId
      && Array.isArray(host?.activeSessionIds)
      && host.activeSessionIds.includes(bound.sessionId),
    );
    const modelPref = bound?.chatPreferences?.model?.value;
    const preferredModel = typeof bound?.preferredModel === 'string' ? bound.preferredModel.trim() : '';
    const modelPreference = modelPref?.mode === 'pinned' || modelPref?.mode === 'automatic'
      ? modelPref
      : (preferredModel ? { mode: 'pinned', id: preferredModel } : null);
    return {
      key, hostId, sessionId: bound?.sessionId || '', dshSessionId: externalId, workspaceId,
      bindingGeneration: bound?.nativeBindingGeneration,
      workspaceTitle: workspace?.title || bound?.workspaceTitle || '',
      workspacePath: workspace?.path || bound?.workspacePath || '',
      machine, agent: node?.displayName || host?.displayName || hostId, title,
      updatedAt: [native?.updatedAt, bound?.updatedAt || bound?.createdAt].filter(Boolean).sort().at(-1) || '',
      busy: online && Boolean(native?.busy || bound?.busy || hostActive), online,
      ...(bound?.relayOnly ? { relayOnly: true } : {}),
      ...(modelPreference ? { modelPreference } : {}),
    };
  };
}

function favoriteIdentity(item) {
  return item.sessionId ? JSON.stringify([item.sessionId]) : item.key;
}

function uniqueFavorites(refs, resolve) {
  const seen = new Set();
  return refs.flatMap((ref) => {
    const item = resolve(ref);
    if (!item) return [{ ref, item }];
    const identity = favoriteIdentity(item);
    if (seen.has(identity)) return [];
    seen.add(identity);
    return [{ ref, item }];
  });
}

function projectFavorites(member, record, resolve) {
  const items = uniqueFavorites(record.refs, resolve).flatMap(({ item }) => {
    if (!item) return [];
    const { bindingGeneration, ...summary } = item;
    return [summary];
  });
  return { memberId: member.memberId, revision: record.revision, items };
}

function applyFavoriteEdit(record, edit, resolve) {
  const { action, key, revision, anchor, position } = edit;
  const clearUnavailable = action === 'clear-unavailable';
  if ((!clearUnavailable && (!['add', 'remove', 'move'].includes(action) || !parseFavoriteKey(key)))
    || !Number.isSafeInteger(revision) || revision < 0
    || (action === 'move' && (key === anchor || !parseFavoriteKey(anchor) || !['before', 'after'].includes(position)))) {
    return { status: 400, error: 'Invalid Favorites edit.' };
  }
  if (revision !== record.revision) return { status: 409, error: 'Favorites changed on another client.' };
  const entries = uniqueFavorites(record.refs, resolve);
  if (clearUnavailable) {
    const refs = entries.flatMap(({ ref, item }) => item ? [ref] : []);
    return refs.length === record.refs.length ? { status: 200 } : { status: 200, refs };
  }
  const refs = entries.map(({ ref }) => ref);
  const index = refs.findIndex((ref) => ref.key === key);
  const existing = refs[index];
  const target = (existing && resolve(existing)) || (action === 'add' ? resolve({ key }) : null);
  if (!target || (!existing && action !== 'add')) return { status: 404, error: 'Session is not available in Favorites.' };
  if (action === 'add') {
    if (entries.some(({ item }) => item && favoriteIdentity(item) === favoriteIdentity(target))) {
      return { status: 200 };
    }
    if (existing) refs.splice(index, 1);
    if (refs.length >= MAX_FAVORITES) return { status: 409, error: 'Favorites limit reached.',
      code: entries.some(({ item }) => !item) ? 'FAVORITES_LIMIT_UNAVAILABLE' : 'FAVORITES_LIMIT' };
    refs.push({
      key,
      ...(target.sessionId && parseFavoriteKey(key).length === 2 ? { sessionId: target.sessionId } : {}),
      ...(target.bindingGeneration ? { bindingGeneration: target.bindingGeneration } : {}),
    });
  } else {
    refs.splice(index, 1);
    if (action === 'move') {
      const anchorIndex = refs.findIndex((ref) => ref.key === anchor);
      if (anchorIndex < 0 || !resolve(refs[anchorIndex])) return { status: 404, error: 'Destination is not available in Favorites.' };
      refs.splice(anchorIndex + Number(position === 'after'), 0, existing);
    }
  }
  return { status: 200, refs };
}

module.exports = { parseFavoriteKey, createFavoriteResolver, projectFavorites, applyFavoriteEdit };

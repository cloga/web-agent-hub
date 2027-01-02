import { randomUUID } from 'node:crypto';
import { MAX_HA_ENTITY_ID_LEN } from './homeAssistant.mjs';

const UNSAFE_QUERY_RE = /[;&|`$<>\\'"]|[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu;
const DLNA_ENTITY_RE = /dlna|dmr/i;
const ADB_ENTITY_RE = /android[ _]?tv|(?:^|[\s._-])adb(?:$|[\s._-])/i;
const MIOT_ENTITY_RE = /^media_player\.xiaomi_(?:[a-z]{2}_)?mitv_/i;
const MEDIA_PLAYER_ID_RE = /^media_player\.[a-z0-9_]+$/;
const ADB_SHELL_FAILURE_RE = /^\s*(?:\*+\s*)?(?:Error\b|Exception\b|SecurityException\b|(?:java\.lang\.)?IllegalStateException\b|Status: timeout\b|No activities found\b)/im;
const ADB_SERVICE_NOT_FOUND_RE = /^\s*(?:Error:\s*)?Not found; no service started\b/im;

export const MAX_TV_ENTITY_ID_LENGTH = MAX_HA_ENTITY_ID_LEN;
export const TV_MEDIA_ENTITY_OPTIONS = Object.freeze({
  domain: 'media_player', includeSensors: false, includeMediaCapabilities: true, limit: 50,
});

export function stripUnsafeAdbQueryChars(query) {
  return query.replace(UNSAFE_QUERY_RE, '');
}

export function safeAdbQuery(query, { rejectUnsafe = false } = {}) {
  const raw = String(query || '');
  const clean = stripUnsafeAdbQueryChars(raw);
  if (rejectUnsafe && clean !== raw) return null;
  return [...clean.trim()].slice(0, 120).join('');
}

export function appHomeCommand(pkg) {
  return `monkey -p ${pkg} -c android.intent.category.LAUNCHER 1`;
}

export function globalSearchCommand(query) {
  // Android expects plain text in --es, unlike percent-encoded URI parameters.
  return `am start -a android.search.action.GLOBAL_SEARCH${query ? ` --es query '${query}'` : ''}`;
}

export function isUsableEntity(entity) {
  const st = String(entity?.state || '').trim().toLowerCase();
  return Boolean(st && st !== 'unavailable' && st !== 'unknown');
}

export function findMiotTvControls(devices, controls, { includeUnavailable = false } = {}) {
  const groups = new Map();
  for (const device of devices || []) {
    const { entityId, state } = device;
    if (typeof entityId !== 'string' || entityId.length > MAX_TV_ENTITY_ID_LENGTH
      || (!includeUnavailable && state === 'unavailable')) continue;
    for (const [control, domain, suffix] of controls) {
      const ending = suffix ? `_${suffix}` : '';
      if (!entityId.startsWith(`${domain}.`) || !entityId.endsWith(ending)) continue;
      const stem = entityId.slice(domain.length + 1, ending ? -ending.length : undefined);
      if (!/^xiaomi_(?:[a-z]{2}_)?mitv_[a-z0-9_]+$/.test(stem)) continue;
      const group = groups.get(stem) || {};
      group[control] = device;
      groups.set(stem, group);
      break;
    }
  }
  return { ambiguous: groups.size > 1, controls: groups.values().next().value || {} };
}

function isMediaPlayerId(id) {
  return typeof id === 'string' && id.length <= MAX_TV_ENTITY_ID_LENGTH && MEDIA_PLAYER_ID_RE.test(id);
}

const hay = (d) => `${d.entityId} ${d.name || ''}`;
const isMiot = (d) => MIOT_ENTITY_RE.test(d.entityId);
export const isAdbTvEntity = (d) => d.isAdb || (!DLNA_ENTITY_RE.test(hay(d)) && ADB_ENTITY_RE.test(hay(d)));

export function matchesOfflineRenderer(item, playerEntityId) {
  if (!isMediaPlayerId(item?.entityId)) return false;
  if (playerEntityId) return item.entityId === playerEntityId;
  return !isMiot(item) && !isAdbTvEntity(item)
    && (item.supportsPlayMedia === true || /dlna|dmr|cast|tv|dian_?shi|电视|投屏/i.test(hay(item)));
}

export function normalizeTvEntityOverrides({ playerEntityId = '', adbEntityId = '' }) {
  const targets = {};
  for (const [key, value] of Object.entries({ playerEntityId, adbEntityId })) {
    const id = typeof value === 'string' ? value.trim().toLowerCase() : value;
    if (id !== '' && !isMediaPlayerId(id)) {
      return { error: `${key} 必须是单个 Home Assistant media_player 实体 ID。` };
    }
    targets[key] = id;
  }
  return targets;
}

export function discoverTvEntities(devices, { playerEntityId, adbEntityId }, { strictOverrides = false } = {}) {
  const list = Array.isArray(devices) ? devices : [];
  const usable = list.filter((d) => isMediaPlayerId(d?.entityId) && isUsableEntity(d));
  const casting = usable.filter((d) => !isMiot(d) && !isAdbTvEntity(d) && d.entityId !== adbEntityId);
  const adb = usable.filter((d) => !isMiot(d) && isAdbTvEntity(d) && (!strictOverrides || d.entityId !== playerEntityId));
  const canCast = (d) => DLNA_ENTITY_RE.test(hay(d)) || d.supportsPlayMedia;
  const dlnaTarget = playerEntityId
    ? (!strictOverrides || casting.some((d) => d.entityId === playerEntityId && canCast(d)) ? playerEntityId : '')
    : (casting.find((d) => DLNA_ENTITY_RE.test(hay(d))) || casting.find(canCast))?.entityId || '';
  if (adbEntityId) {
    const known = list.find((d) => d?.entityId === adbEntityId);
    const valid = strictOverrides ? adb.some((d) => d.entityId === adbEntityId) : !known || isUsableEntity(known);
    return { dlnaTarget, adbTarget: valid ? adbEntityId : '' };
  }
  return { dlnaTarget, adbTarget: (adb.find((d) => d.isAdb) || adb[0])?.entityId || '' };
}

export async function sendAcknowledgedAdbCommand(homeAssistant, entityId, command) {
  // Legacy HA only reports state changes; a per-command exit receipt cannot be confused with cached output.
  const receipt = `wah-tv:${randomUUID()}:`;
  const response = await homeAssistant.callService('androidtv', 'adb_command', {
    entity_id: entityId,
    command: `${command}; printf '\\n${receipt}%s\\n' "$?"`,
  }, { returnResponse: true });
  if (!response?.ok) return { error: response?.error || '通过 ADB 控制电视失败。' };
  const data = response.data;
  const legacy = Array.isArray(data);
  const changed = legacy ? data : data?.changed_states;
  let target = Array.isArray(changed) ? changed.findLast((state) => state?.entity_id === entityId) : undefined;
  if (legacy && !target) {
    const current = await homeAssistant.getEntityState(entityId);
    if (!current.ok) return { error: current.error };
    if (current.entity?.entity_id === entityId) target = current.entity;
  }
  if (target && !isUsableEntity(target)) return { error: '电视 ADB 实体已离线或不可用。' };

  const output = legacy ? target?.attributes?.adb_response : data?.service_response?.[entityId]?.adb_response;
  const text = typeof output === 'string' ? output.trimEnd() : '';
  const lastLine = text.slice(text.lastIndexOf('\n') + 1);
  if (!lastLine.startsWith(receipt)) return { missingReceipt: true, error: '电视未返回本次 ADB 执行结果。' };
  const status = lastLine.slice(receipt.length);
  if (!/^\d{1,3}$/.test(status)) return { error: '电视返回了无效的 ADB 执行结果。' };
  const serviceNotFound = ADB_SERVICE_NOT_FOUND_RE.test(text);
  if (status !== '0' || serviceNotFound || ADB_SHELL_FAILURE_RE.test(text)) {
    return { rejected: true, serviceNotFound, error: '电视未能执行请求的 ADB 操作。' };
  }
  return { ok: true };
}

'use strict';

const OWNER_VOICEPRINT_ACTIONS = Object.freeze(['bind_owner', 'unbind_owner', 'set_auto_handoff', 'set_auto_dev_intake']);
const UNBOUND = Object.freeze({ ownerProfileId: '', ownerProfileName: '', voiceprintAutoDevIntakeHandoff: false });
const validId = (id) => typeof id === 'string' && /^[a-zA-Z0-9_.:-]{1,64}$/.test(id);

function sanitizeOwnerCommand(action, raw) {
  const keys = Object.keys(raw).filter((key) => key !== 'action');
  if (action === 'unbind_owner' && !keys.length) return { ok: true, payload: { action } };
  if (['set_auto_handoff', 'set_auto_dev_intake'].includes(action) && keys.length === 1 && typeof raw.enabled === 'boolean') {
    return { ok: true, payload: { action, enabled: raw.enabled } };
  }
  if (action === 'bind_owner' && keys.length === 1) {
    if (validId(raw.id)) return { ok: true, payload: { action, id: raw.id } };
    if (typeof raw.name === 'string' && raw.name.trim() && raw.name.length <= 32 && !/[\x00-\x1f\x7f]/.test(raw.name)) {
      return { ok: true, payload: { action, name: raw.name.trim() } };
    }
  }
  return { ok: false, error: `Invalid parameters for ${action}.` };
}

function ownerSettings(raw) {
  const settings = {};
  if (typeof raw?.voiceprintAutoReadonlyHandoff === 'boolean') settings.voiceprintAutoReadonlyHandoff = raw.voiceprintAutoReadonlyHandoff;
  if (raw?.ownerProfileId === '' || validId(raw?.ownerProfileId)) {
    settings.ownerProfileId = raw.ownerProfileId;
    settings.ownerProfileName = raw.ownerProfileId && typeof raw.ownerProfileName === 'string'
      ? raw.ownerProfileName.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 64) : '';
  }
  return settings;
}

// Pin names to an existing ID in the same registry CAS as the command. Never restore by display name.
function resolveOwnerCommand(payload, record) {
  if (payload.action === 'set_auto_dev_intake') {
    if (payload.enabled && !record.desiredConfig?.ownerProfileId) return { error: '请先绑定 Owner 声纹。' };
    return { serverOnly: true };
  }
  if (payload.action !== 'bind_owner') return {};
  const profiles = record.diagnostics?.voiceprints?.profiles || [];
  const matches = profiles.filter((p) => payload.id ? p.id === payload.id : p.name.toLowerCase() === payload.name.toLowerCase());
  const target = matches[0];
  if (matches.length !== 1 || !validId(target.id) || profiles.filter((p) => p.id === target.id).length !== 1) {
    return { error: 'Missing or ambiguous voiceprint profile.' };
  }
  return { ownerTarget: target };
}

function reconcileOwnerRemoval(desired, existing, reported) {
  const id = desired?.ownerProfileId;
  // A local clear or merge can revoke a confirmed binding. A heartbeat can never add one.
  if (!id || existing?.diagnostics?.voiceprints?.ownerProfileId !== id || !reported || reported.ownerProfileId === id) return desired;
  return { ...desired, ...UNBOUND };
}

function confirmedOwnerProfileId(record) {
  const desired = ownerSettings(record.desiredConfig);
  return desired.ownerProfileId && desired.ownerProfileId === record.diagnostics?.voiceprints?.ownerProfileId
    ? desired.ownerProfileId : '';
}

function confirmedOwnerSettings(record) {
  if (!confirmedOwnerProfileId(record)) return null;
  const desired = ownerSettings(record.desiredConfig);
  return {
    ...desired,
    voiceprintAutoReadonlyHandoff: desired.voiceprintAutoReadonlyHandoff === true && record.diagnostics.voiceprints.voiceprintAutoReadonlyHandoff === true,
    voiceprintAutoDevIntakeHandoff: record.desiredConfig.voiceprintAutoDevIntakeHandoff === true,
  };
}

function voiceprintCommandSettings(current, payload, target) {
  const matches = (key) => Boolean(key && current.ownerProfileId)
    && (key === current.ownerProfileId || key.toLowerCase() === current.ownerProfileName?.toLowerCase());
  switch (payload.action) {
    case 'set_policy': return { voiceprintGatePolicy: payload.gatePolicy };
    case 'set_min_score': return { voiceprintMinScore: payload.minScore };
    case 'bind_owner': return { ownerProfileId: target.id, ownerProfileName: target.name,
      ...(target.id !== current.ownerProfileId ? { voiceprintAutoDevIntakeHandoff: false } : {}) };
    case 'set_auto_handoff': return { voiceprintAutoReadonlyHandoff: payload.enabled };
    case 'set_auto_dev_intake': return { voiceprintAutoDevIntakeHandoff: payload.enabled };
    case 'unbind_owner':
    case 'clear': return UNBOUND;
    case 'delete': return matches(payload.name || payload.id) ? UNBOUND : {};
    case 'merge': return matches(payload.source) || matches(payload.target) ? UNBOUND : {};
    case 'rename': return matches(payload.name || payload.id) ? { ownerProfileName: payload.newName } : {};
    default: return {};
  }
}

function projectOwnerSettings(vp, record) {
  const desired = ownerSettings(record.desiredConfig);
  const targets = vp.profiles.filter((p) => p.id && p.id === desired.ownerProfileId);
  const owner = targets.length === 1 ? targets[0] : null;
  return {
    ...vp, deviceId: record.deviceId, ownerProfileId: owner?.id || '', ownerProfileName: owner?.name || '',
    voiceprintAutoReadonlyHandoff: desired.voiceprintAutoReadonlyHandoff === true,
    voiceprintAutoDevIntakeHandoff: Boolean(owner && record.desiredConfig?.voiceprintAutoDevIntakeHandoff === true),
    profiles: vp.profiles.map((p) => ({ ...p, isOwnerBound: p === owner })),
    ownerSyncPending: (desired.ownerProfileId || '') !== vp.ownerProfileId
      || (desired.voiceprintAutoReadonlyHandoff === true) !== vp.voiceprintAutoReadonlyHandoff,
  };
}

module.exports = {
  OWNER_VOICEPRINT_ACTIONS, sanitizeOwnerCommand, ownerSettings, resolveOwnerCommand, reconcileOwnerRemoval,
  confirmedOwnerProfileId, confirmedOwnerSettings, voiceprintCommandSettings, projectOwnerSettings,
};

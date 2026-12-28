'use strict';

const { ROLES } = require('./protocol');
const {
  MEMORY_CATEGORIES,
  containsCredential,
  memoryError,
  normalizeScope,
  validateInput,
} = require('./hubMemory');

const DAY_MS = 24 * 3600 * 1000;

const CRYSTAL_THRESHOLDS = Object.freeze({
  contour: Object.freeze({ count: 4, turns: 3, spread: 2 }),
  nucleus: Object.freeze({ count: 8, turns: 5, spread: 2 }),
  seedSlots: 3,
  dormantAfterMs: 14 * DAY_MS,
});

const STAGE_PRIORITY = Object.freeze({
  nucleus: 3,
  contour: 2,
  raw: 1,
  dormant: 0,
});

function parseObservedMs(obs) {
  const raw = obs?.observedAt ?? obs?.timestamp ?? obs?.at ?? obs?.createdAt;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function resolveThresholds(config = {}) {
  const contour = {
    count: Number.isFinite(config?.contour?.count) ? config.contour.count : CRYSTAL_THRESHOLDS.contour.count,
    turns: Number.isFinite(config?.contour?.turns) ? config.contour.turns : CRYSTAL_THRESHOLDS.contour.turns,
    spread: Number.isFinite(config?.contour?.spread) ? config.contour.spread : CRYSTAL_THRESHOLDS.contour.spread,
  };
  const nucleus = {
    count: Number.isFinite(config?.nucleus?.count) ? config.nucleus.count : CRYSTAL_THRESHOLDS.nucleus.count,
    turns: Number.isFinite(config?.nucleus?.turns) ? config.nucleus.turns : CRYSTAL_THRESHOLDS.nucleus.turns,
    spread: Number.isFinite(config?.nucleus?.spread) ? config.nucleus.spread : CRYSTAL_THRESHOLDS.nucleus.spread,
  };
  const dormantAfterMs = Number.isFinite(config?.dormantAfterMs) && config.dormantAfterMs > 0
    ? config.dormantAfterMs
    : CRYSTAL_THRESHOLDS.dormantAfterMs;
  return { contour, nucleus, dormantAfterMs };
}

function evaluateCrystalStage(observations, config = {}, nowMs = Date.now()) {
  if (observations == null) {
    return {
      count: 0,
      turns: 0,
      distinctSessions: 0,
      distinctDays: 0,
      spread: 0,
      stage: 'raw',
      readyForConfirmation: false,
      lastObservedAt: null,
    };
  }
  if (!Array.isArray(observations)) {
    throw memoryError(400, 'INVALID_CRYSTAL_OBSERVATIONS', 'observations must be an array.');
  }
  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) {
    throw memoryError(400, 'INVALID_CRYSTAL_OBSERVATIONS', 'nowMs must be a finite number.');
  }

  const { contour, nucleus, dormantAfterMs } = resolveThresholds(config);
  const seenTurnKeys = new Set();
  const seenEventKeys = new Set();
  const sessions = new Set();
  const days = new Set();
  let count = 0;
  let turns = 0;
  let lastObservedMs = null;

  for (const obs of observations) {
    if (!obs || typeof obs !== 'object') continue;
    const rawSession = obs.sessionId ?? obs.roomId ?? '';
    const sessionId = typeof rawSession === 'string' ? rawSession.trim() : '';
    const rawTurn = obs.turnId ?? obs.turn ?? '';
    const turnId = typeof rawTurn === 'string' ? rawTurn.trim() : '';

    // Same turn repeating multiple times counts once for both count and turns.
    if (turnId) {
      const turnKey = `${sessionId}::${turnId}`;
      if (seenTurnKeys.has(turnKey)) continue;
      seenTurnKeys.add(turnKey);
      count += 1;
      turns += 1;
    } else {
      const eventId = typeof (obs.observationId ?? obs.workOrderId ?? obs.id) === 'string'
        ? String(obs.observationId ?? obs.workOrderId ?? obs.id).trim()
        : '';
      if (eventId) {
        const eventKey = `${sessionId}::${eventId}`;
        if (seenEventKeys.has(eventKey)) continue;
        seenEventKeys.add(eventKey);
      }
      count += 1;
    }

    if (sessionId) sessions.add(sessionId);

    const observedMs = parseObservedMs(obs);
    if (observedMs !== null) {
      if (lastObservedMs === null || observedMs > lastObservedMs) lastObservedMs = observedMs;
      days.add(new Date(observedMs).toISOString().slice(0, 10));
    }
    if (typeof obs.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(obs.day)) {
      days.add(obs.day);
    }
  }

  const distinctSessions = sessions.size;
  const distinctDays = days.size;
  const spread = Math.max(distinctSessions, distinctDays);

  let stage = 'raw';
  if (count > 0 && lastObservedMs !== null && nowMs - lastObservedMs >= dormantAfterMs) {
    stage = 'dormant';
  } else if (count >= nucleus.count && turns >= nucleus.turns && spread >= nucleus.spread) {
    stage = 'nucleus';
  } else if (count >= contour.count && turns >= contour.turns && spread >= contour.spread) {
    stage = 'contour';
  }

  return {
    count,
    turns,
    distinctSessions,
    distinctDays,
    spread,
    stage,
    readyForConfirmation: stage === 'nucleus',
    lastObservedAt: lastObservedMs !== null ? new Date(lastObservedMs).toISOString() : null,
  };
}

function compareSeedPriority(a, b) {
  const stageDiff = (STAGE_PRIORITY[b.stage] ?? 0) - (STAGE_PRIORITY[a.stage] ?? 0);
  if (stageDiff !== 0) return stageDiff;

  const spreadDiff = (Number(b.spread) || 0) - (Number(a.spread) || 0);
  if (spreadDiff !== 0) return spreadDiff;

  const turnsDiff = (Number(b.turns) || 0) - (Number(a.turns) || 0);
  if (turnsDiff !== 0) return turnsDiff;

  const countDiff = (Number(b.count) || 0) - (Number(a.count) || 0);
  if (countDiff !== 0) return countDiff;

  const tsA = parseObservedMs({ observedAt: a.lastObservedAt ?? a.updatedAt }) ?? Number.NEGATIVE_INFINITY;
  const tsB = parseObservedMs({ observedAt: b.lastObservedAt ?? b.updatedAt }) ?? Number.NEGATIVE_INFINITY;
  if (tsA !== tsB) return tsB - tsA;

  const idA = String(a.id ?? a.seedId ?? '');
  const idB = String(b.id ?? b.seedId ?? '');
  return idA < idB ? -1 : idA > idB ? 1 : 0;
}

function enforceSeedSlots(activeSeeds, maxSlots = CRYSTAL_THRESHOLDS.seedSlots) {
  if (!Array.isArray(activeSeeds)) {
    throw memoryError(400, 'INVALID_CRYSTAL_SEEDS', 'activeSeeds must be an array.');
  }
  const requestedSlots = Number.isFinite(maxSlots) ? Math.floor(maxSlots) : CRYSTAL_THRESHOLDS.seedSlots;
  // Hard cap at CRYSTAL_THRESHOLDS.seedSlots (3) per-turn attention budget.
  const effectiveSlots = Math.max(0, Math.min(CRYSTAL_THRESHOLDS.seedSlots, requestedSlots));

  const eligible = [];
  const dormant = [];
  for (const seed of activeSeeds) {
    if (!seed || typeof seed !== 'object') continue;
    if (seed.active === false || seed.stage === 'dormant') {
      dormant.push(seed);
      continue;
    }
    eligible.push(seed);
  }

  eligible.sort(compareSeedPriority);

  return {
    active: eligible.slice(0, effectiveSlots),
    deferred: eligible.slice(effectiveSlots),
    dormant,
    maxSlots: effectiveSlots,
  };
}

function validateChecklist(checklist) {
  if (checklist === undefined || checklist === null) return;
  if (Array.isArray(checklist)) {
    const failed = checklist.some((item) => !item || typeof item !== 'object'
      || !(item.passed === true || item.checked === true));
    if (failed) {
      throw memoryError(409, 'CRYSTAL_CHECKLIST_INCOMPLETE', 'All formal crystal confirmation checklist items must pass.');
    }
    return;
  }
  if (typeof checklist === 'object') {
    const entries = Object.entries(checklist);
    if (entries.some(([, value]) => value !== true)) {
      throw memoryError(409, 'CRYSTAL_CHECKLIST_INCOMPLETE', 'All formal crystal confirmation checklist items must pass.');
    }
    return;
  }
  throw memoryError(400, 'INVALID_CRYSTAL_CHECKLIST', 'Checklist must be an object or array of checked items.');
}

function confirmFormalCrystal({
  actorRole,
  actorType,
  proposal,
  observations,
  config = {},
  nowMs = Date.now(),
  checklist,
} = {}) {
  // Structural human-only confirmation gate: non-human actors or non-owners can never promote.
  if (actorType !== 'human' || actorRole !== ROLES.OWNER) {
    throw memoryError(403, 'CRYSTAL_HUMAN_ONLY', 'Only the human owner can confirm promotion to formal durable memory.');
  }

  if (!proposal || typeof proposal !== 'object' || Array.isArray(proposal)) {
    throw memoryError(400, 'INVALID_CRYSTAL_PROPOSAL', 'A crystal promotion proposal object is required.');
  }

  if (containsCredential(proposal) || containsCredential(observations)) {
    throw memoryError(400, 'MEMORY_SENSITIVE_CONTENT', '疑似凭据不能写入长期记忆。');
  }

  const draft = proposal.draft && typeof proposal.draft === 'object' ? proposal.draft : proposal;
  const rawScope = draft.scope ?? proposal.scope ?? 'global';
  const normalizedScope = normalizeScope(rawScope);
  if (!normalizedScope) {
    throw memoryError(400, 'INVALID_CRYSTAL_PROPOSAL', 'scope must be global, repo:<repository address> or host:<hostId>.');
  }

  if (draft.memoryKind === 'fact' || draft.expiresAt !== undefined) {
    throw memoryError(400, 'CRYSTAL_DURABLE_REQUIRED', 'Formal crystals must be durable memory and cannot be expiring facts.');
  }

  const memoryInput = {
    scope: normalizedScope,
    category: draft.category,
    title: typeof draft.title === 'string' ? draft.title.trim() : draft.title,
    content: typeof draft.content === 'string' ? draft.content.trim() : draft.content,
    ...(draft.memoryKind !== undefined ? { memoryKind: draft.memoryKind } : {}),
    ...(draft.tags !== undefined ? { tags: draft.tags } : {}),
    source: 'owner_explicit',
    pinned: Boolean(draft.pinned),
  };

  if (!MEMORY_CATEGORIES.includes(memoryInput.category) || !memoryInput.title || !memoryInput.content) {
    throw memoryError(400, 'INVALID_CRYSTAL_PROPOSAL', 'category, title and content are required.');
  }
  validateInput(memoryInput);

  validateChecklist(checklist !== undefined ? checklist : proposal.checklist);

  const evaluation = evaluateCrystalStage(observations, config, nowMs);
  if (!evaluation.readyForConfirmation) {
    throw memoryError(
      409,
      'CRYSTAL_NOT_READY',
      `Crystal candidate is in stage '${evaluation.stage}' and has not met nucleus dispersion thresholds.`,
    );
  }

  return {
    ok: true,
    approved: true,
    confirmedBy: { actorType: 'human', actorRole: ROLES.OWNER },
    confirmedAt: new Date(nowMs).toISOString(),
    evaluation,
    checklist: {
      humanOwnerConfirmed: true,
      dispersionNucleusReached: true,
      notDormant: true,
      credentialFree: true,
      durableScopeValid: true,
    },
    memoryInput,
  };
}

function buildCrystalMetadata(observations, config = {}, nowMs = Date.now()) {
  const evaluation = evaluateCrystalStage(observations, config, nowMs);
  return {
    stage: evaluation.stage,
    count: evaluation.count,
    turns: evaluation.turns,
    distinctSessions: evaluation.distinctSessions,
    distinctDays: evaluation.distinctDays,
    spread: evaluation.spread,
    readyForConfirmation: evaluation.readyForConfirmation,
    lastObservedAt: evaluation.lastObservedAt,
    humanConfirmationRequired: true,
  };
}

module.exports = {
  CRYSTAL_THRESHOLDS,
  evaluateCrystalStage,
  enforceSeedSlots,
  confirmFormalCrystal,
  buildCrystalMetadata,
};

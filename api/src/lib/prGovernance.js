'use strict';

const INTERVAL = 15 * 60000;
const MAX_CONTINUITY_GAP = INTERVAL + 2 * 60000;
const HOUR = 60 * 60000;
const PAGE_BUDGET = 5;
const GATE_BUDGET = 2;

function observePull(pr, source, gates, previous, now) {
  const continuous = previous?.observedAt <= now && now - previous.observedAt <= MAX_CONTINUITY_GAP;
  const sameHead = continuous && previous.sha === pr.sha;
  const state = source.state === 'unconfirmed' ? (continuous && previous.state === 'lost' ? 'lost' : 'unknown') : source.state;
  const lostSince = state === 'lost' ? (continuous ? previous.lostSince : null) ?? now : null;
  const ready = !pr.draft && gates.sha === pr.sha && gates.ready === true
    && gates.ci === 'observed_pass' && gates.conflict === false && state === 'lost';
  const readySince = ready ? (sameHead ? previous.readySince : null) ?? now : null;
  const flags = [];
  if (state === 'unlinked') flags.push('verify_link');
  if (state === 'unknown') flags.push('source_unknown');
  const priority = source.priority || pr.priority || 'unknown';
  if (priority === 'P0' && ['lost', 'unknown', 'unlinked'].includes(state)) flags.push('p0');
  if (state === 'lost' && source.handoffMissing) flags.push('handoff_missing');
  if (gates.sha === pr.sha && gates.ci === 'failed') flags.push('ci_failed');
  if (source.criticBlocked) flags.push('critic_blocked');
  if (gates.sha === pr.sha && gates.conflict === true) flags.push('conflict');
  if (readySince !== null && now - readySince >= 30 * 60000) flags.push('ready_overdue');
  if (lostSince !== null && now - lostSince >= 2 * HOUR) flags.push('check_handoff');
  if (lostSince !== null && now - lostSince >= 24 * HOUR) flags.push('review_continuation');
  if (lostSince !== null && now - lostSince >= 48 * HOUR) flags.push('disposition_overdue');
  return { ...pr, observedAt: now, state, lostSince, readySince, flags,
    priority, gateStatus: ready ? 'ready' : pr.draft ? 'draft' : 'unknown',
    ...(source.replacement ? { replacement: source.replacement } : {}),
    ...(source.issues?.length && state !== 'unknown' ? { issues: source.issues } : {}),
    ci: gates.sha === pr.sha ? gates.ci || 'unknown' : 'unknown' };
}

function freshCursor() {
  return { page: 1, pass: 1, pages: [] };
}

function matchesPage(prs, previous) {
  return prs.length === previous?.length && prs.every((pr, index) => {
    const before = previous[index];
    return pr.number === before.number && pr.sha === before.sha && pr.draft === before.draft && pr.priority === before.priority;
  });
}

async function advanceRepository({ storage, reader, loadEvidence, readReady = async () => false, now,
  pageBudget = PAGE_BUDGET, gateBudget = GATE_BUDGET, hasTime = () => true }) {
  const { tag, value: old } = await storage.load();
  const slot = Math.floor(now / INTERVAL);
  if (old?.slot >= slot || old?.retryAt > now) return null;
  const value = { ...old, slot, lastAttemptAt: now, status: 'scanning',
    nextCheckAt: (slot + 1) * INTERVAL, retryAt: null, reason: null };
  let version = await storage.save(value, tag);
  if (!version) return null;
  const persist = async () => {
    version = await storage.save(value, version);
    return Boolean(version);
  };
  const incomplete = async (result, reset) => {
    if (reset) value.cursor = null;
    value.status = result.reason === 'permission' ? 'permission' : 'unknown';
    value.reason = result.reason;
    value.retryAt = result.retryAt || null;
    if (result.retryAt) value.nextCheckAt = Math.max(value.nextCheckAt, Math.ceil(result.retryAt / INTERVAL) * INTERVAL);
    return await persist() ? value : null;
  };

  const access = await reader.isPublic(now);
  if (!access.public) return incomplete(access, access.reason === 'permission');
  let cursor = value.cursor || freshCursor();
  value.cursor = cursor;
  for (let count = 0; count < pageBudget && hasTime(); count++) {
    const data = await reader.page(cursor.page, now);
    if (data.reason) return incomplete(data, ['invalid_response', 'permission'].includes(data.reason));
    const index = cursor.page - 1;
    if (cursor.pass === 1) {
      cursor.pages.push(data.pulls);
      if (data.next === null) {
        const all = cursor.pages.flat();
        if (new Set(all.map(pr => pr.number)).size !== all.length) {
          return incomplete({ reason: 'inventory_changed' }, true);
        }
        cursor = value.cursor = { ...cursor, page: 1, pass: 2 };
      } else {
        cursor.page = data.next;
      }
    } else {
      const last = index === cursor.pages.length - 1;
      if (!matchesPage(data.pulls, cursor.pages[index]) || last !== (data.next === null)) {
        return incomplete({ reason: 'inventory_changed' }, true);
      }
      if (last) {
        const pulls = cursor.pages.flat();
        let source;
        try {
          source = await loadEvidence(pulls, now);
        } catch (error) {
          console.warn('[pr-governance] Ledger observation deferred.', error.name);
          return incomplete({ reason: 'ledger_unavailable' }, false);
        }
        if (source.reason) return incomplete(source, source.reason === 'permission');
        const prior = old?.status === 'complete' ? new Map(old.pulls.map(pr => [pr.number, pr])) : new Map();
        const candidates = pulls;
        const gates = new Map();
        const offset = (old?.gateOffset || 0) % (candidates.length || 1);
        for (let i = 0; i < Math.min(candidates.length, gateBudget) && hasTime(); i++) {
          const pr = candidates[(offset + i) % candidates.length];
          const result = await reader.gates(pr, now);
          if (result.reason === 'inventory_changed') return incomplete(result, true);
          if (result.reason === 'rate_limit') {
            value.retryAt = result.retryAt;
            value.nextCheckAt = Math.max(value.nextCheckAt, Math.ceil(result.retryAt / INTERVAL) * INTERVAL);
            break;
          }
          gates.set(pr.number, result);
          value.gateOffset = (offset + i + 1) % candidates.length;
        }
        value.pulls = await Promise.all(pulls.map(async pr => {
          const evidence = source.byNumber.get(pr.number) || { state: 'unlinked' };
          const gate = gates.get(pr.number) || {};
          if (!pr.draft && gate.sha === pr.sha && gate.conflict === false && gate.ci === 'observed_pass') {
            gate.ready = await readReady(pr, evidence, now);
          }
          return observePull(pr, evidence, gate, prior.get(pr.number), now);
        }));
        const open = new Set(pulls.map(pr => pr.number));
        value.missingFromList = [...source.byNumber].filter(([number, evidence]) => !open.has(number)
          && evidence.state === 'linked').map(([number]) => number);
        value.lastCompleteAt = now;
        value.status = 'complete';
        value.cursor = null;
        return await persist() ? value : null;
      }
      cursor.page = data.next;
    }
  }
  value.status = 'partial';
  return await persist() ? value : null;
}

module.exports = { INTERVAL, MAX_CONTINUITY_GAP, observePull, advanceRepository };

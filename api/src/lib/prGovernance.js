'use strict';

const INTERVAL = 15 * 60000;
const MAX_CONTINUITY_GAP = INTERVAL + 2 * 60000;
const HOUR = 60 * 60000;
const PAGE_BUDGET = 5;
const GATE_BUDGET = 2;
const slotOf = now => Math.floor(now / INTERVAL);

function observePull(pr, source, gates, previous, now) {
  const continuous = previous?.observedAt <= now && now - previous.observedAt <= MAX_CONTINUITY_GAP
    && slotOf(now) - slotOf(previous.observedAt) <= 1;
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
  if (source.handoffMissing) flags.push('handoff_missing');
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
    ...(source.key ? { evidenceKey: source.key } : {}),
    ...(source.mergeEvidence ? { mergeEvidence: source.mergeEvidence } : {}),
    ci: gates.sha === pr.sha ? gates.ci || 'unknown' : 'unknown' };
}

function freshCursor() {
  return { page: 1, pass: 1, pages: [] };
}

function matchesPage(prs, previous) {
  return prs.length === previous?.length && prs.every((pr, index) => pr.number === previous[index].number);
}

async function advanceRepository({ storage, snapshot, reader, loadEvidence, now, signal,
  pageBudget = PAGE_BUDGET, gateBudget = GATE_BUDGET, hasTime = () => true }) {
  const { tag, value: old } = snapshot ?? await storage.load(signal);
  const slot = slotOf(now);
  if (old?.slot >= slot || old?.retryAt > now) return null;
  const value = { ...old, slot, lastAttemptAt: now, status: 'scanning',
    nextCheckAt: (slot + 1) * INTERVAL, retryAt: null, reason: null };
  signal?.throwIfAborted();
  let version = await storage.save(value, tag, signal);
  if (!version) return null;
  const persist = async () => {
    signal?.throwIfAborted();
    version = await storage.save(value, version, signal);
    return Boolean(version);
  };
  const incomplete = async (result, reset) => {
    if (reset) value.cursor = null;
    value.custody = null;
    value.status = result.reason === 'permission' ? 'permission' : 'unknown';
    value.reason = result.reason;
    value.retryAt = result.retryAt || null;
    if (result.retryAt) value.nextCheckAt = Math.max(value.nextCheckAt, Math.ceil(result.retryAt / INTERVAL) * INTERVAL);
    return await persist() ? value : null;
  };
  const recordCustody = async (pulls, complete, openNumbers) => {
    let source;
    try {
      source = await loadEvidence(pulls, now, { openNumbers });
    } catch (error) {
      signal?.throwIfAborted();
      console.warn('[pr-governance] Ledger observation deferred.', error.name);
      return incomplete({ reason: 'ledger_unavailable' }, false);
    }
    if (source.reason) return incomplete(source, source.reason === 'permission');
    const prior = new Map((old?.status === 'complete' || old?.status === 'partial'
      ? old.custody || old.pulls || [] : []).map(pr => [pr.number, pr]));
    const gates = new Map();
    const updated = new Map();
    const tracked = pulls.filter(pr => {
      const before = prior.get(pr.number);
      return !pr.draft && before?.sha === pr.sha && before.readySince != null;
    });
    const trackedNumbers = new Set(tracked.map(pr => pr.number));
    const candidates = complete ? pulls.filter(pr => !trackedNumbers.has(pr.number)) : [];
    const offset = (old?.gateOffset || 0) % (candidates.length || 1);
    const rotation = Array.from({ length: Math.min(candidates.length, gateBudget) },
      (_, i) => candidates[(offset + i) % candidates.length]);
    for (const pr of [...tracked, ...rotation]) {
      if (!hasTime()) break;
      signal?.throwIfAborted();
      const result = await reader.gates(pr, now, signal);
      if (result.reason === 'inventory_changed') return incomplete(result, true);
      if (result.current) updated.set(pr.number, result.current);
      if (result.reason === 'rate_limit') {
        value.retryAt = result.retryAt;
        value.nextCheckAt = Math.max(value.nextCheckAt, Math.ceil(result.retryAt / INTERVAL) * INTERVAL);
        break;
      }
      gates.set(pr.number, result);
      if (!trackedNumbers.has(pr.number)) value.gateOffset = ((value.gateOffset ?? offset) + 1) % candidates.length;
    }
    const observed = pulls.filter(pr => complete || source.byNumber.has(pr.number))
      .map(pr => {
        const current = updated.get(pr.number) || pr;
        let evidence = source.byNumber.get(pr.number) || { state: 'unlinked' };
        if (current.sha !== pr.sha) evidence = { ...evidence, mergeEvidence: undefined, criticBlocked: false };
        if (!complete && evidence.state === 'lost' && prior.get(pr.number)?.state === 'disposed') {
          evidence = { ...evidence, state: 'unknown' };
        }
        const gate = gates.get(pr.number) || {};
        return observePull(current, evidence, {
          ...gate, ready: evidence.mergeEvidence === 'review_and_approval' && gate.branchPolicy === 'satisfied',
        }, prior.get(pr.number), now);
      });
    if (complete) {
      value.pulls = observed;
      value.custody = null;
      const open = new Set(pulls.map(pr => pr.number));
      value.missingFromList = [...source.byNumber].filter(([number, evidence]) => !open.has(number)
        && evidence.state === 'linked').map(([number]) => number);
      value.lastCompleteAt = now;
      value.status = 'complete';
      value.cursor = null;
    } else {
      value.custody = observed;
      value.status = 'partial';
    }
    return await persist() ? value : null;
  };

  signal?.throwIfAborted();
  const access = await reader.isPublic(now, signal);
  if (!access.public) return incomplete(access, access.reason === 'permission');
  let cursor = value.cursor || freshCursor();
  const observedOpen = new Set();
  let pagesRead = false;
  value.cursor = cursor;
  for (let count = 0; count < pageBudget && hasTime(); count++) {
    signal?.throwIfAborted();
    const data = await reader.page(cursor.page, now, signal);
    if (data.reason) return incomplete(data, ['invalid_response', 'permission'].includes(data.reason));
    pagesRead = true;
    for (const pr of data.pulls) observedOpen.add(pr.number);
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
      cursor.pages[index] = data.pulls;
      if (last) return recordCustody(cursor.pages.flat(), true);
      cursor.page = data.next;
    }
  }
  // Partial inventory cannot prove an omission. Recheck custody independently for the last complete inventory.
  return pagesRead ? recordCustody(old?.pulls || [], false, observedOpen) : incomplete({ reason: 'sweep_budget' }, false);
}

module.exports = { INTERVAL, MAX_CONTINUITY_GAP, observePull, advanceRepository };

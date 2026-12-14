'use strict';

const { createHash } = require('node:crypto');
const { redact } = require('./anomalyInbox');
const { verifiedDelivery } = require('./workOrderAppendLifecycle');
const { summarizeFollowupHook } = require('./workOrderFollowup');

const PAGE_SIZE = 20;
const ID = /^cm_[a-f0-9]{32}$/;
const FINISHED = new Set(['completed', 'cancelled']);
const SECRET = /gh[pousr]_|github_pat_|sk-[\w-]{12,}|-----BEGIN |DefaultEndpointsProtocol=/i;
const fail = (status, code, message) => { throw Object.assign(new Error(message), { status, code }); };
const invalid = (message) => fail(400, 'INVALID_COMMITMENT', message);
const missing = () => fail(404, 'COMMITMENT_NOT_FOUND', 'Commitment or its source is unavailable.');

function key(value, name) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_.-]{1,80}$/.test(value)) invalid(`Invalid ${name}.`);
  return value;
}

function text(value, name, limit, required = true) {
  if (value == null && !required) return '';
  if (typeof value !== 'string' || value.length > limit || (required && !value.trim())) invalid(`Invalid ${name}.`);
  if (SECRET.test(value)) invalid(`${name} must not contain credentials.`);
  return redact(value.trim(), limit, (url) => {
    evidenceReference(url);
    return url;
  });
}

function date(value) {
  if (value == null || value === '') return '';
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(value) || !Number.isFinite(Date.parse(value))
    || new Date(value).toISOString().slice(0, 10) !== value) invalid('Check date must be YYYY-MM-DD.');
  return value;
}

function bodyFields(body, allowed) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some((field) => !allowed.includes(field))) {
    invalid('Invalid commitment fields.');
  }
}

function evidenceReference(value) {
  if (typeof value !== 'string' || value.length > 320 || SECRET.test(value)) invalid('Invalid evidence reference.');
  let url;
  try { url = new URL(value.trim()); } catch { invalid('Evidence must be an HTTPS reference.'); }
  const credentials = /(?:token|secret|password|signature|authorization|cookie|api[_-]?key|^sig$|^code$|^x-(?:amz|goog)-)/i;
  const opaque = (part) => SECRET.test(part) || /(?:bearer\s|(?:token|secret|password|sig)[:=]|[\w.+-]+@[\w.-]+\.[a-z]{2,})/i.test(part);
  let pathAndFragment;
  try { pathAndFragment = decodeURIComponent(`${url.pathname}${url.hash}`); } catch { invalid('Invalid encoding in evidence reference.'); }
  if (url.protocol !== 'https:' || url.username || url.password || opaque(pathAndFragment)
    || [...url.searchParams].some(([name, entry]) => credentials.test(name) || opaque(entry))) {
    invalid('Evidence must be an HTTPS reference without credentials.');
  }
  return url.href;
}

async function visible(item, access) {
  if (!item || !await access.source(item.source)) return null;
  const order = item.workOrder ? await access.order(item.workOrder) : null;
  if (item.workOrder && !order) return null;
  const hook = summarizeFollowupHook(order?.followupHook);
  return {
    ...item,
    due: Boolean(!FINISHED.has(item.status) && item.checkDate && item.checkDate <= new Date().toISOString().slice(0, 10)),
    ...(order ? { orderStatus: order.status, followup: hook ? { status: hook.status, nextGoal: hook.nextGoal } : null } : {}),
  };
}

async function registerCommitment(store, memberId, body, access, { proposed = false } = {}) {
  bodyFields(body, ['superMasterSessionId', 'sourceMessageId', 'itemKey', 'title', 'project', 'nextAction',
    'assignee', 'checkCondition', 'checkDate', 'acceptance']);
  const source = {
    sessionId: key(body.superMasterSessionId, 'source session'),
    messageId: key(body.sourceMessageId, 'source message'),
  };
  const itemKey = key(body.itemKey, 'stable item key').toLowerCase();
  if (!Array.isArray(body.acceptance) || !body.acceptance.length || body.acceptance.length > 6) {
    invalid('Provide one to six explicit acceptance criteria.');
  }
  const now = new Date().toISOString();
  const item = {
    source, itemKey, title: text(body.title, 'title', 120), project: text(body.project, 'project', 120),
    nextAction: text(body.nextAction, 'next action', 320), assignee: text(body.assignee, 'assignee', 100, false),
    checkCondition: text(body.checkCondition, 'check condition', 240, false), checkDate: date(body.checkDate),
    acceptance: body.acceptance.map((entry) => text(entry, 'acceptance criterion', 200)),
  };
  const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const id = `cm_${hash([memberId, source.sessionId, source.messageId, itemKey]).slice(0, 32)}`;
  const registrationHash = hash(Object.entries(item).map(([field, value]) => {
    if (field === 'acceptance') return body.acceptance.map((entry) => entry.trim());
    return typeof body[field] === 'string' && !['itemKey', 'checkDate'].includes(field) ? body[field].trim() : value;
  }));
  Object.assign(item, { id, registrationHash, eventSeq: 0, status: proposed ? 'proposed' : 'open', createdAt: now, updatedAt: now });
  const saved = await store.mutateCommitment(memberId, id, async (current) => {
    const sourceCreatedAt = await access.source(current?.source || source);
    if (!sourceCreatedAt) missing();
    if (current && current.registrationHash !== registrationHash) {
      fail(409, 'COMMITMENT_KEY_CONFLICT', 'This item key belongs to a different registration. Use a distinct item key.');
    }
    return current || { ...item, source: { ...source, createdAt: sourceCreatedAt } };
  });
  return await visible(saved, access) || missing();
}

function acceptedOrder(order) {
  if (!order || order.status !== 'completed' || order.verificationStatus !== 'verified' || order.stoppedAt
    || order.supersededBy || order.pendingHumanApproval || order.pendingApproval
    || order.appends?.some((append) => ['queued', 'running'].includes(append.status))) return false;
  const snapshot = order.acceptedDelivery;
  return Boolean(snapshot?.verifiedAt && snapshot.evidence?.trim()
    && snapshot.verifiedAt === order.verifiedAt && snapshot.deliveryKey === verifiedDelivery(order)?.deliveryKey);
}

async function updateCommitment(store, memberId, id, body, access) {
  if (!ID.test(id || '')) missing();
  const { action } = body || {};
  const fields = {
    confirm: [], link: ['roomId', 'workOrderId'], complete: ['evidence'], cancel: ['reason'],
    defer: ['reason', 'checkCondition', 'checkDate'], resume: [],
  };
  if (!Object.hasOwn(fields, action)) invalid('Unknown commitment action.');
  bodyFields(body, ['action', ...fields[action]]);
  const saved = await store.mutateCommitment(memberId, id, async (current) => {
    if (!await visible(current, access)) missing();
    if (FINISHED.has(current.status)) fail(409, 'COMMITMENT_CLOSED', 'This commitment is already closed.');
    const now = new Date().toISOString();
    const next = { ...current };
    if (action === 'confirm' && current.status === 'proposed') next.status = 'open';
    else if (action === 'resume' && current.status === 'deferred') next.status = 'open';
    else if (action === 'cancel') {
      next.status = 'cancelled';
      next.reason = text(body.reason, 'cancellation reason', 240);
    } else if (action === 'defer' && current.status !== 'proposed') {
      next.status = 'deferred';
      next.reason = text(body.reason, 'deferral reason', 240);
      next.checkCondition = text(body.checkCondition, 'check condition', 240, false);
      next.checkDate = date(body.checkDate);
      if (!next.checkCondition && !next.checkDate) invalid('Deferral requires a check condition or date.');
    } else if (action === 'link' && current.status !== 'proposed') {
      const workOrder = { roomId: key(body.roomId, 'room'), workOrderId: key(body.workOrderId, 'work order') };
      if (current.workOrder) {
        if (current.workOrder.roomId === workOrder.roomId && current.workOrder.workOrderId === workOrder.workOrderId) return current;
        fail(409, 'COMMITMENT_ALREADY_LINKED', 'This commitment already points to a work order.');
      }
      if (!await access.order(workOrder)) missing();
      next.workOrder = workOrder;
    } else if (action === 'complete' && current.status !== 'proposed') {
      if (!Array.isArray(body.evidence) || body.evidence.length !== current.acceptance.length
        || body.evidence.some((entry) => typeof entry !== 'string' || !entry.trim())) {
        fail(409, 'COMMITMENT_EVIDENCE_REQUIRED', 'Provide evidence for every acceptance criterion.');
      }
      if (current.workOrder) {
        const order = await access.order(current.workOrder);
        if (!order) missing();
        if (!acceptedOrder(order)) {
          fail(409, 'COMMITMENT_DELIVERY_UNVERIFIED', 'The linked work order has no current accepted delivery.');
        }
        next.delivery = { verifiedAt: order.acceptedDelivery.verifiedAt, key: order.acceptedDelivery.deliveryKey };
      }
      next.evidence = body.evidence.map(evidenceReference);
      next.status = 'completed';
    } else {
      fail(409, 'COMMITMENT_TRANSITION_DENIED', 'This action is not available in the current state.');
    }
    return {
      ...next, updatedAt: now, ...(FINISHED.has(next.status) ? { closedAt: now } : {}),
      eventSeq: current.eventSeq + 1,
      lastEvent: {
        action, at: now, ...(action === 'cancel' || action === 'defer' ? {
          reason: next.reason, checkCondition: next.checkCondition, checkDate: next.checkDate,
        } : {}),
      },
    };
  });
  return await visible(saved, access) || missing();
}

async function listCommitments(store, memberId, access, { after = '', history = false } = {}) {
  if (after && !ID.test(after)) invalid('Invalid commitment cursor.');
  const { items: rows } = await store.listCommitmentPage(memberId, { after, history, limit: PAGE_SIZE + 1 });
  const page = rows.slice(0, PAGE_SIZE);
  const items = (await Promise.all(page.map((item) => visible(item, access)))).filter(Boolean);
  return { items, next: rows.length > PAGE_SIZE ? page.at(-1).id : '' };
}

async function listCommitmentHistory(store, memberId, id, access, after = '') {
  if (!ID.test(id || '')) missing();
  if (after && !/^[0-9]{10}$/.test(after)) invalid('Invalid history cursor.');
  if (!await visible(await store.getCommitment(memberId, id), access)) missing();
  const rows = await store.listCommitmentEvents(memberId, id, after, PAGE_SIZE + 1);
  const events = rows.slice(0, PAGE_SIZE);
  return { events, next: rows.length > PAGE_SIZE ? events.at(-1).cursor : '' };
}

async function summarizeCommitments(store, memberId, access, today = new Date().toISOString().slice(0, 10)) {
  const limit = 12;
  const summarize = async (filter) => {
    const { items: rows, incomplete } = await store.listCommitmentPage(memberId, {
      after: '', history: false, limit: limit + 1, maxPages: 2, ...filter,
    });
    const visibleRows = (await Promise.all(rows.slice(0, limit).map((item) => visible(item, access)))).filter(Boolean);
    return { count: visibleRows.length, limited: incomplete || rows.length > limit, items: visibleRows.slice(0, 2).map((item) => ({
      id: item.id, status: item.status, ...(item.checkDate ? { checkDate: item.checkDate } : {}),
      ...(item.workOrder ? { linked: true } : {}),
      nextAction: Array.from(item.nextAction).slice(0, 60).join(''),
    })) };
  };
  const [unlinked, due] = await Promise.all([summarize({ unlinked: true }), summarize({ dueBy: today })]);
  return { unlinked, due };
}

module.exports = { registerCommitment, updateCommitment, listCommitments, listCommitmentHistory, summarizeCommitments };

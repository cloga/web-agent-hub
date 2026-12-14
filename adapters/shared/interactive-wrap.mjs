import { createHash } from 'node:crypto';
import { isBuiltinReadTool, isToolAllowedUnderLocalEditPolicy } from './policy.mjs';

export const INTERACTIVE_WRAP_LABEL = '已到 150 秒软收尾点；等待在途操作安全结束。';
const WRAP_MS = 150_000;
const DEFAULT_QUEUE_GRACE_MS = 75_000;
const FINISH_INSTRUCTION = 'Stop synchronous investigation and polling. Report verified findings and unknowns now. Do not retry failed probes or dispatches, wait for background work, or ask for a commit or PR. If needed and authorized, reuse an existing work order via manage_task_followup (register), or use dispatch_task once for readonly research with a durable followup. Claim a handoff only on a persisted receipt; otherwise report that it was not confirmed.';
const WRAP_INSTRUCTION = `The 150 seconds interactive budget has elapsed. ${FINISH_INSTRUCTION}`;
const PROBE_INSTRUCTION = `This read-only probe is confirmed unavailable for this target. Do not retry it. ${FINISH_INSTRUCTION}`;
const START_INSTRUCTION = `This interactive turn has a soft investigation budget of 150 seconds from prompt submission. Keep synchronous probes short; don't repeat unavailable paths or wait for slow background work. At the budget boundary, finish the operation already in flight and follow this policy: ${WRAP_INSTRUCTION}`;

const isHandoffTool = (name) => name === 'dispatch_task' || name === 'manage_task_followup';
const hasGoal = (spec) => typeof spec?.nextGoal === 'string' && spec.nextGoal.trim().length > 0;
const receiptId = (value) => typeof value === 'string' && /^[a-zA-Z0-9._:-]{1,128}$/.test(value) ? value : '';
const LIVE_FOLLOWUP_STATES = new Set(['registered', 'wake_pending', 'enqueued', 'received']);
const CLOSED_FOLLOWUP_LABELS = new Map([['cancelled', '已取消'], ['disposed', '已处置'], ['blocked', '已阻塞']]);
const UNCONFIRMED_HANDOFF = '未确认持久交接回执；不会自动重派或重试登记。';
const HUB_READ_TOOLS = new Set(['get_global_directory', 'get_task_status', 'read_session_reference', 'ask_agents', 'manage_task_followup']);
// DSH's HOST_UNSUPPORTED can reject a remote route without identifying it; local execution may still work.
const UNAVAILABLE_CODES = new Set(['UNKNOWN_TOOL', 'TOOL_CONTEXT_UNAVAILABLE', -32601]);
const UNAVAILABLE_PREFLIGHT = new Set(['readonly_unsupported', 'bounded_version_unsupported']);
const PROBE_VIEW_OPTIONS = new Set(['page', 'perPage', 'per_page', 'pageSize', 'page_size', 'limit', 'offset', 'cursor']);
const GITHUB_LIST_CURSORS = new Set(['after', 'before', 'first', 'last']);

export function askProjectRepoInput(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) && typeof raw.repo === 'string' ? raw.repo : raw;
  return String(source || '').trim();
}

// Keep in sync with validateSuperMasterAskPayload: cap the effective targets before sorting.
export function canonicalAskScope({ targets, projectRepo, workspaceId, requiredMcp }) {
  const ids = (Array.isArray(targets) ? targets : []).map((value) =>
    String(value || '').trim().replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 64));
  const repoInput = askProjectRepoInput(projectRepo);
  const repo = repoInput.replace(/^https?:\/\/(?:www\.)?github\.com\//i, '')
    .replace(/^git@github\.com:/i, '').replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '');
  return {
    targets: [...new Set(ids.filter(Boolean))].slice(0, 8).sort(),
    repo,
    validRepo: !repoInput || (repo.length <= 128 && !repo.includes('..') && /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)?$/.test(repo)),
    workspaceId: String(workspaceId || '').trim(),
    requiredMcp: String(requiredMcp || '').trim().toLowerCase().slice(0, 64),
  };
}

function probeKey(name, args, hub) {
  const github = !hub && /^(?:github[-_.]|mcp__github)/.test(name);
  const githubList = github && /[-_.]list_/.test(name);
  if (hub ? !HUB_READ_TOOLS.has(name) : !isBuiltinReadTool(name)
    && !(github && isToolAllowedUnderLocalEditPolicy(name, 'readonly'))) return;
  if (!args || typeof args !== 'object') return;
  if (name === 'manage_task_followup' && args.action !== 'get') return;
  const normalize = (value) => typeof value === 'string' ? value.trim() : '';
  let target;
  if (hub && name === 'ask_agents') {
    if (args.receiptRunId) {
      target = ['receipt', String(args.receiptRunId)];
    } else {
      const { targets, repo, validRepo, workspaceId, requiredMcp } = canonicalAskScope(args);
      if (!validRepo || !targets.length) return;
      target = [targets, repo.toLowerCase(), workspaceId, requiredMcp, args.waitMode === 'background'];
    }
  } else {
    target = Object.fromEntries(Object.entries(args)
      .filter(([key]) => !PROBE_VIEW_OPTIONS.has(key) && !(githubList && GITHUB_LIST_CURSORS.has(key)))
      .map(([key, value]) => [key, github && (key === 'owner' || key === 'repo') ? normalize(value).toLowerCase() : value]));
  }
  const serialized = JSON.stringify(target, (_key, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]])) : value);
  return `${hub ? 'hub:' : 'native:'}${name}:${createHash('sha256').update(serialized).digest('hex')}`;
}

function unavailableHubProbe(name, result) {
  if (result?.ok !== false) return false;
  if (UNAVAILABLE_CODES.has(result.code) || result.httpStatus === 501) return true;
  const results = result.run?.results;
  return name === 'ask_agents' && Array.isArray(results) && results.length > 0 && results.every((outcome) =>
    outcome?.status === 'failed' && UNAVAILABLE_PREFLIGHT.has(outcome.preflightFailure));
}

export function newerQueuePressure(previousVersion, snapshot) {
  if (!Number.isSafeInteger(snapshot?.queueVersion) || snapshot.queueVersion <= previousVersion
    || !Number.isSafeInteger(snapshot.queuedTurns) || snapshot.queuedTurns < 0 || snapshot.queuedTurns > 20) return;
  return { queuedTurns: snapshot.queuedTurns, queueVersion: snapshot.queueVersion };
}

export function createInteractiveWrap({ turnId, signal, onRequest, queueGraceMs = DEFAULT_QUEUE_GRACE_MS }) {
  if (!Number.isSafeInteger(queueGraceMs) || queueGraceMs < 1 || queueGraceMs >= WRAP_MS) {
    throw new RangeError('Interactive queue grace must be a positive integer below 150000 ms.');
  }
  let timer;
  let pressureTimer;
  let stopped = false;
  let requested = false;
  let noticeTaken = false;
  let graceElapsed = false;
  let queuePressure;
  let pressureCount = 0;
  let probeNoticed = false;
  let inFlight = 0;
  let dispatched = false;
  let registered = false;
  let finalHandoffStarted = false;
  let pendingHandoffs = 0;
  let unconfirmedHandoff = false;
  let finalStatus;
  const receipts = new Map();
  const closedReceipts = new Map();
  const unavailable = new Set();
  let probeCircuitBroken = false;

  const pressureInstruction = () => `${pressureCount} queued ${pressureCount === 1 ? 'message is' : 'messages are'} waiting for this turn. ${FINISH_INSTRUCTION}`;
  const pressureReady = () => graceElapsed && !inFlight && queuePressure?.queuedTurns > 0;
  const markUnavailable = (key) => {
    if (!key || stopped) return;
    unavailable.add(key);
    probeCircuitBroken = true;
  };

  const summarizeHandoffs = () => [
    ...Array.from(receipts.keys(), (id) => `持久跟进${closedReceipts.get(id) || '已登记'}（回执：${id}）。`),
    (pendingHandoffs || unconfirmedHandoff) ? UNCONFIRMED_HANDOFF : '',
  ].filter(Boolean).join('\n\n');

  const stop = () => {
    if (stopped) return;
    finalStatus = summarizeHandoffs();
    stopped = true;
    clearTimeout(timer);
    clearTimeout(pressureTimer);
    unavailable.clear();
    signal.removeEventListener('abort', stop);
  };
  const takeNotice = (repeatProbe = false) => {
    if (stopped || inFlight > 0) return;
    const notices = [];
    if (!pressureCount && pressureReady()) {
      pressureCount = queuePressure.queuedTurns;
      onRequest(`有 ${pressureCount} 条消息排队；本轮将尽快安全收尾。`);
      notices.push(pressureInstruction());
    }
    if (requested && !noticeTaken) {
      noticeTaken = true;
      notices.push(WRAP_INSTRUCTION);
    }
    if (probeCircuitBroken && (!probeNoticed || repeatProbe)) {
      probeNoticed = true;
      notices.push(PROBE_INSTRUCTION);
    }
    return notices.length ? notices.join('\n\n') : undefined;
  };
  const finishReason = () => requested ? WRAP_INSTRUCTION : pressureCount || pressureReady() ? FINISH_INSTRUCTION : undefined;

  return {
    turnId,
    instructions: START_INSTRUCTION,
    start({ supportsQueuePressure = true } = {}) {
      if (timer || stopped || signal.aborted) return;
      signal.addEventListener('abort', stop, { once: true });
      if (supportsQueuePressure) {
        pressureTimer = setTimeout(() => {
          graceElapsed = true;
        }, queueGraceMs);
        pressureTimer.unref?.();
      }
      timer = setTimeout(() => {
        if (stopped) return;
        requested = true;
        onRequest(INTERACTIVE_WRAP_LABEL);
      }, WRAP_MS);
      timer.unref?.();
    },
    updateQueuePressure(activeTurnId, snapshot) {
      if (activeTurnId !== turnId || stopped || signal.aborted) return;
      queuePressure = newerQueuePressure(queuePressure?.queueVersion ?? -1, snapshot) || queuePressure;
    },
    stop,
    takeNotice,
    denyTool(name, registeredHubTool = false, args) {
      if (!timer || stopped) return;
      if (unavailable.has(probeKey(name, args, registeredHubTool))) return takeNotice(true) || PROBE_INSTRUCTION;
      if (!(registeredHubTool && isHandoffTool(name)) && finishReason()) {
        if (requested && !pressureReady()) return WRAP_INSTRUCTION;
        return takeNotice() || finishReason();
      }
    },
    observeNativeFailure(name, args, code) {
      if (timer && UNAVAILABLE_CODES.has(code)) markUnavailable(probeKey(name, args, false));
    },
    get requested() { return requested; },
    get handoffStatus() { return finalStatus ?? summarizeHandoffs(); },
    get telemetry() {
      const live = [...receipts.keys()].some((id) => !closedReceipts.has(id));
      const unconfirmed = pendingHandoffs > 0 || unconfirmedHandoff;
      return {
        softWrap: requested, queuePressure: pressureCount, probeCircuitBroken,
        handoff: unconfirmed ? (live ? 'partial' : 'unconfirmed')
          : live ? 'registered' : receipts.size ? 'closed' : 'none',
      };
    },
    wrapTool(spec) {
      const { name, execute } = spec;
      return {
        ...spec,
        async execute(args = {}) {
          if (!timer || stopped || signal.aborted) throw new Error('This interactive turn is no longer active.');
          const dispatch = name === 'dispatch_task';
          const action = name === 'manage_task_followup' ? String(args.action || '').trim().toLowerCase() : '';
          const registration = action === 'register';
          const handoff = (dispatch && hasGoal(args.followup)) || (registration && hasGoal(args));
          const handoffWrite = handoff || ((dispatch || registration) && args.wakeOnTerminal === true);
          const probe = probeKey(name, args, true);
          if (unavailable.has(probe)) throw new Error(takeNotice(true) || PROBE_INSTRUCTION);
          const finish = finishReason();
          if (finish || (probeCircuitBroken && isHandoffTool(name) && action !== 'get')) {
            const allowed = handoff && !inFlight && !finalHandoffStarted
              && (dispatch
                ? !dispatched && !registered && !args.followupOf && args.taskType === 'research' && args.executionMode === 'readonly'
                : !registered && !args.replace);
            if (!allowed) throw new Error(takeNotice() || finish || PROBE_INSTRUCTION);
            finalHandoffStarted = true;
            if (dispatch && !args.idempotencyKey) args = { ...args, idempotencyKey: `interactive-wrap-${turnId}` };
          }
          dispatched ||= dispatch;
          registered ||= registration;
          inFlight++;
          if (handoffWrite) pendingHandoffs++;
          let result;
          try {
            result = await execute(args);
          } finally {
            inFlight--;
            if (!stopped) {
              if (probe && unavailableHubProbe(name, result)) markUnavailable(probe);
              const order = result?.workOrder;
              const hook = order?.followupHook || result?.followup;
              const closed = CLOSED_FOLLOWUP_LABELS.get(hook?.status);
              const closedId = receiptId(hook?.followupId);
              if (result?.ok === true && closed && closedId) closedReceipts.set(closedId, closed);
              if (dispatch && result?.ok === true && args.followupOf) {
                const disposition = result.followupDisposition;
                const predecessorId = receiptId(disposition?.followupId ?? order?.followupOf?.followupId ?? args.followupOf.followupId);
                const label = CLOSED_FOLLOWUP_LABELS.get(disposition?.status);
                if (predecessorId && (label || !closedReceipts.has(predecessorId))) {
                  closedReceipts.set(predecessorId, label || '状态未确认');
                }
              }
              if (handoffWrite) {
                pendingHandoffs--;
                const receipt = result?.receipt;
                const id = result?.ok === true && (dispatch
                  ? receiptId(order?.workOrderId) && LIVE_FOLLOWUP_STATES.has(hook?.status) && receiptId(hook.followupId)
                  : receipt?.persisted === true && receipt.registered === true
                    && LIVE_FOLLOWUP_STATES.has(receipt.status) && receiptId(receipt.followupId));
                if (id) {
                  const workOrderId = order?.workOrderId || receipt?.workOrderId || args.workOrderId;
                  if (registration && args.replace && workOrderId) {
                    for (const [previous, target] of receipts) {
                      if (target === workOrderId && previous !== id && !closedReceipts.has(previous)) {
                        closedReceipts.set(previous, '已替换');
                      }
                    }
                  }
                  receipts.set(id, workOrderId);
                } else {
                  unconfirmedHandoff = true;
                }
              }
            }
          }
          const notice = takeNotice();
          if (!notice) return result;
          const text = typeof result === 'string' ? result : JSON.stringify(result);
          return [text, handoffWrite ? summarizeHandoffs() : '', notice].filter(Boolean).join('\n\n');
        },
      };
    },
  };
}

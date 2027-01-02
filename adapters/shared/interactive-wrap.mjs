import { createHash } from 'node:crypto';
import { isBuiltinReadTool, isToolAllowedUnderLocalEditPolicy } from './policy.mjs';
import { isHubImageTool } from './tool-image-files.mjs';

export const INTERACTIVE_WRAP_LABEL = '已到 150 秒软收尾提醒；建议尽快汇总或交接，不限制合规工具。';
const WRAP_MS = 150_000;
const DEFAULT_QUEUE_GRACE_MS = 75_000;
const INACTIVE_TURN = 'This interactive turn is no longer active.';
const RECEIPT_INSTRUCTION = 'Report verified findings and unknowns. Do not retry failed calls, wait for background work, or ask for a commit or PR. Claim an operation or follow-up only on its persisted receipt.';
const WRAP_INSTRUCTION = `The 150 seconds interactive budget has elapsed (advisory only). Wrap up promptly, stop unnecessary synchronous polling, and prefer an authorized background handoff when work remains. Necessary checks and authorized tools remain available. ${RECEIPT_INSTRUCTION}`;
const PROBE_INSTRUCTION = 'This read-only probe is confirmed unavailable for this target. Do not retry it. Other authorized probes and handoffs remain available; report only verified findings and persisted receipts.';
const START_INSTRUCTION = `This interactive turn uses advisory reminders for queue pressure and at 150 seconds from prompt submission. They do not restrict authorized tool use. Keep synchronous probes short, avoid repeating unavailable paths, and prefer an authorized background handoff for slow work. ${RECEIPT_INSTRUCTION}`;

const isWorkOrderEdit = (name) => name === 'append_task' || name === 'verify_task';
const hasGoal = (spec) => typeof spec?.nextGoal === 'string' && spec.nextGoal.trim().length > 0;
const receiptId = (value) => typeof value === 'string' && /^[a-zA-Z0-9._:-]{1,128}$/.test(value) ? value : '';
const canonicalHubId = (value) => String(value || '').trim().replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 64);
const followupTarget = (roomId, workOrderId) => JSON.stringify(['followup', canonicalHubId(roomId), canonicalHubId(workOrderId)]);
const codedError = (code, message) => Object.assign(new Error(message), { code });

export function formatHubToolError(err, fallbackCode = 'TOOL_EXECUTION_ERROR') {
  const code = typeof err?.code === 'string' && err.code.trim()
    ? err.code.trim().slice(0, 64)
    : fallbackCode;
  const message = typeof err?.message === 'string' && err.message.trim()
    ? err.message.trim()
    : String(err || 'Tool execution failed');
  return JSON.stringify({ ok: false, code, error: message });
}
const LIVE_FOLLOWUP_STATES = new Set(['registered', 'wake_pending', 'enqueued', 'received']);
const CLOSED_FOLLOWUP_LABELS = new Map([['cancelled', '已取消'], ['disposed', '已处置'], ['blocked', '已阻塞']]);
const DETERMINISTIC_HANDOFF_REJECTIONS = new Set([400, 403, 404, 409, 422]);
const UNCONFIRMED_HANDOFF = '未确认持久交接回执；不会自动重派或重试登记。';
const HUB_READ_TOOLS = new Set(['get_quick_summary', 'start_background_research', 'get_global_directory', 'get_task_status', 'read_session_reference', 'read_a2a_payload', 'read_memory_entries', 'get_host_telemetry', 'cloud_cost_get', 'list_devices', 'device_get_diagnostics', 'device_take_photo', 'device_show_image', 'device_move_head', 'device_set_led', 'device_set_volume', 'werewolf_start_game', 'werewolf_get_status', 'werewolf_stop_game', 'smart_home_list', 'smart_home_control', 'music_control', 'tv_play_video', 'tv_capture_screen', 'tv_remote_control', 'request_human_decision', 'read_chief_handoff_result', 'ask_host_readonly', 'read_host_action_result', 'ask_agents', 'manage_task_followup']);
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
  const ids = (Array.isArray(targets) ? targets : []).map(canonicalHubId);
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

function stableHash(input) {
  const serialized = JSON.stringify(input, (_key, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]])) : value);
  return createHash('sha256').update(serialized).digest('hex');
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
  return `${hub ? 'hub:' : 'native:'}${name}:${stableHash(target)}`;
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

export function createInteractiveWrap({ turnId, sessionId = '', signal, onRequest, queueGraceMs = DEFAULT_QUEUE_GRACE_MS }) {
  if (!Number.isSafeInteger(queueGraceMs) || queueGraceMs < 1 || queueGraceMs >= WRAP_MS) {
    throw new RangeError('Interactive queue grace must be a positive integer below 150000 ms.');
  }
  let started = false;
  let timer;
  let pressureTimer;
  let stopped = false;
  let requested = false;
  let noticeTaken = false;
  let graceElapsed = false;
  let queuePressure;
  let pressureCount = 0;
  let pressureNoticeTaken = false;
  let probeNoticed = false;
  let inFlight = 0;
  let pendingHandoffs = 0;
  const unconfirmedHandoffs = new Map();
  const receipts = new Map();
  const closedReceipts = new Map();
  let receiptSeq = 0;
  const receiptRevision = new Map();
  const targetRevision = new Map();
  const unavailable = new Set();
  const mutations = new Map();
  let probeCircuitBroken = false;

  const pressureInstruction = (count) => `${count} queued ${count === 1 ? 'message is' : 'messages are'} waiting for this turn (advisory only). Wrap up promptly, avoid unnecessary synchronous polling, and prefer an authorized background handoff. Necessary checks and authorized tools remain available.`;
  const requestPressure = () => {
    if (stopped || signal.aborted || pressureCount || !graceElapsed || !queuePressure?.queuedTurns) return;
    pressureCount = queuePressure.queuedTurns;
    onRequest(`有 ${pressureCount} 条消息排队；仅作提醒，建议尽快汇总或交接。`);
  };
  const markUnavailable = (key) => {
    if (!key || stopped) return;
    unavailable.add(key);
    probeCircuitBroken = true;
  };

  const hasUnconfirmedHandoffs = () => pendingHandoffs > 0 || unconfirmedHandoffs.size > 0;
  const summarizeHandoffs = (replyText = '') => {
    const byLabel = new Map();
    for (const id of receipts.keys()) {
      if (replyText) {
        const exactId = new RegExp(`(?<![a-zA-Z0-9_-])${id.replaceAll('.', '\\.')}(?![a-zA-Z0-9_-])`);
        if (exactId.test(replyText)) continue;
      }
      const label = closedReceipts.get(id) || '已登记';
      if (!byLabel.has(label)) byLabel.set(label, []);
      byLabel.get(label).push(id);
    }
    const line = [...byLabel].map(([label, ids]) => `持久跟进${label}（回执：${ids.join('、')}）`).join('；');
    return [line && `${line}。`, hasUnconfirmedHandoffs() ? UNCONFIRMED_HANDOFF : ''].filter(Boolean).join('\n\n');
  };

  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    clearTimeout(pressureTimer);
    unavailable.clear();
    signal.removeEventListener('abort', stop);
  };
  const takeNotice = () => {
    if (stopped || inFlight > 0) return;
    const notices = [];
    if (pressureCount && !pressureNoticeTaken && queuePressure?.queuedTurns) {
      pressureNoticeTaken = true;
      notices.push(pressureInstruction(queuePressure.queuedTurns));
    }
    if (requested && !noticeTaken) {
      noticeTaken = true;
      notices.push(WRAP_INSTRUCTION);
    }
    if (probeCircuitBroken && !probeNoticed) {
      probeNoticed = true;
      notices.push(PROBE_INSTRUCTION);
    }
    return notices.length ? notices.join('\n\n') : undefined;
  };
  const inactive = () => !started || stopped || signal.aborted;
  const serialize = (key, execute) => {
    const result = Promise.resolve(mutations.get(key)).then(() => {
      if (inactive()) throw codedError('TURN_INACTIVE', INACTIVE_TURN);
      return execute();
    });
    const settled = result.then(() => {}, () => {});
    mutations.set(key, settled);
    return result.finally(() => {
      if (mutations.get(key) === settled) mutations.delete(key);
    });
  };

  return {
    turnId,
    get instructions() { return started && !timer ? RECEIPT_INSTRUCTION : START_INSTRUCTION; },
    start({ supportsQueuePressure = true, advisories = true } = {}) {
      if (started || stopped || signal.aborted) return;
      started = true;
      signal.addEventListener('abort', stop, { once: true });
      if (!advisories) return;
      if (supportsQueuePressure) {
        pressureTimer = setTimeout(() => {
          graceElapsed = true;
          requestPressure();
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
      requestPressure();
    },
    stop,
    takeNotice,
    submitDispatch(roomId, body, send) {
      const room = canonicalHubId(roomId);
      // Let the first direct write publish its receipt before a same-turn review can race it.
      if (room === canonicalHubId(body.superMasterSessionId) && body.projectRepo
        && !body.independentTask && !body.followupOf && !body.dependsOn?.length
        && ['implementation', 'refactor', 'review'].includes(body.taskType)) {
        const { repo } = canonicalAskScope({ projectRepo: body.projectRepo });
        return serialize(JSON.stringify(['feature', room, repo.toLowerCase()]), () => send(body));
      }
      const lane = body.idempotencyKey
        ? ['dispatch-key', room, body.idempotencyKey.slice(0, 120)]
        : ['dispatch', room, canonicalHubId(body.targetHostId), body.prompt.slice(0, 6000).trim()];
      return serialize(JSON.stringify(lane), () => send(body));
    },
    denyTool(name, registeredHubTool = false, args) {
      if (inactive()) return INACTIVE_TURN;
      if (unavailable.has(probeKey(name, args, registeredHubTool))) return PROBE_INSTRUCTION;
    },
    observeNativeFailure(name, args, code) {
      if (!inactive() && UNAVAILABLE_CODES.has(code)) markUnavailable(probeKey(name, args, false));
    },
    get requested() { return requested; },
    get handoffStatus() { return summarizeHandoffs(); },
    formatHandoffStatus: summarizeHandoffs,
    get telemetry() {
      const live = [...receipts.keys()].some((id) => !closedReceipts.has(id));
      return {
        softWrap: requested, queuePressure: pressureCount, probeCircuitBroken,
        handoff: hasUnconfirmedHandoffs() ? (live ? 'partial' : 'unconfirmed')
          : live ? 'registered' : receipts.size ? 'closed' : 'none',
      };
    },
    wrapTool(spec) {
      const { name, execute } = spec;
      const wrapped = {
        ...spec,
        async execute(args = {}, execution) {
          if (inactive()) throw codedError('TURN_INACTIVE', INACTIVE_TURN);
          const startSeq = ++receiptSeq;
          const dispatch = name === 'dispatch_task';
          const action = name === 'manage_task_followup' ? String(args.action || '').trim().toLowerCase() : '';
          const registration = action === 'register';
          const handoff = (dispatch && hasGoal(args.followup)) || (registration && hasGoal(args));
          const handoffWrite = handoff || ((dispatch || registration) && args.wakeOnTerminal === true);
          const isFollowupMutation = (dispatch && (handoffWrite || Boolean(args.followupOf)))
            || (name === 'manage_task_followup' && action !== 'get');
          const expectedWorkOrderId = canonicalHubId(args.workOrderId);
          const probe = probeKey(name, args, true);
          if (unavailable.has(probe)) throw codedError('PROBE_UNAVAILABLE', PROBE_INSTRUCTION);
          const roomId = canonicalHubId(args.roomId || sessionId);
          const dispatchKey = dispatch && handoffWrite ? String(args.idempotencyKey || '').trim().slice(0, 120) : '';
          // A failed dispatch may not return a work-order ID. Only correlate an explicit key or the same request.
          const handoffKey = !handoffWrite ? null : dispatch
            ? JSON.stringify(dispatchKey ? ['dispatch-key', roomId, dispatchKey] : ['dispatch', stableHash({ ...args, roomId })])
            : followupTarget(roomId, args.workOrderId);
          inFlight++;
          if (handoffWrite) pendingHandoffs++;
          let result;
          try {
            result = await execute(args, execution);
          } finally {
            inFlight--;
            if (!stopped) {
              if (probe && unavailableHubProbe(name, result)) markUnavailable(probe);
              const order = result?.workOrder;
              const hook = order?.followupHook || result?.followup;
              const closed = CLOSED_FOLLOWUP_LABELS.get(hook?.status);
              const closedId = receiptId(hook?.followupId);
              const hookTarget = followupTarget(
                order?.roomId || hook?.roomId || args.roomId || sessionId,
                order?.workOrderId || hook?.workOrderId || args.workOrderId,
              );
              if (result?.ok === true && closed && closedId) {
                if (isFollowupMutation) {
                  const commitSeq = ++receiptSeq;
                  closedReceipts.set(closedId, closed);
                  receiptRevision.set(closedId, commitSeq);
                  targetRevision.set(hookTarget, commitSeq);
                } else if (startSeq > (receiptRevision.get(closedId) ?? 0)
                  && startSeq > (targetRevision.get(hookTarget) ?? 0)) {
                  closedReceipts.set(closedId, closed);
                }
              }
              if (dispatch && result?.ok === true && args.followupOf) {
                const disposition = result.followupDisposition;
                const predecessorId = receiptId(disposition?.followupId ?? order?.followupOf?.followupId ?? args.followupOf.followupId);
                const label = CLOSED_FOLLOWUP_LABELS.get(disposition?.status);
                if (predecessorId && (label || !closedReceipts.has(predecessorId))) {
                  const commitSeq = ++receiptSeq;
                  closedReceipts.set(predecessorId, label || '状态未确认');
                  receiptRevision.set(predecessorId, commitSeq);
                  targetRevision.set(followupTarget(args.followupOf.roomId || sessionId, args.followupOf.workOrderId), commitSeq);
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
                  const commitSeq = ++receiptSeq;
                  const room = order?.roomId || receipt?.roomId || args.roomId || sessionId;
                  const target = followupTarget(room, order?.workOrderId || receipt?.workOrderId || args.workOrderId);
                  if (registration && args.replace) {
                    for (const [previous, previousTarget] of receipts) {
                      if (previousTarget === target && previous !== id && !closedReceipts.has(previous)) {
                        closedReceipts.set(previous, '已替换');
                        receiptRevision.set(previous, commitSeq);
                      }
                    }
                  }
                  closedReceipts.delete(id);
                  receipts.set(id, target);
                  receiptRevision.set(id, commitSeq);
                  targetRevision.set(target, commitSeq);
                  // Only a retry started after the ambiguity can resolve it.
                  if ((dispatch || target === handoffKey) && startSeq > (unconfirmedHandoffs.get(handoffKey) ?? Infinity)) {
                    unconfirmedHandoffs.delete(handoffKey);
                  }
                } else if (result?.ok !== false || !DETERMINISTIC_HANDOFF_REJECTIONS.has(result.httpStatus)) {
                  unconfirmedHandoffs.set(handoffKey, ++receiptSeq);
                }
              }
            }
          }
          if (!stopped && (dispatch || isWorkOrderEdit(name)) && result?.ok !== false) {
            const orderId = receiptId(result?.workOrder?.workOrderId);
            const confirmed = result?.ok === true && orderId && (dispatch || (expectedWorkOrderId && canonicalHubId(orderId) === expectedWorkOrderId
              && (name === 'append_task' ? receiptId(result.append?.appendId) : Boolean(result.verdict))));
            if (!confirmed) throw codedError('WORK_ORDER_RECEIPT_UNCONFIRMED', 'Work-order receipt was not confirmed. Do not retry this action.');
          }
          const notice = takeNotice();
          if (!notice) return result;
          if (isHubImageTool(name) && result && typeof result === 'object') {
            return { ...result, interactiveNotice: notice };
          }
          const text = typeof result === 'string' ? result : JSON.stringify(result);
          return [text, handoffWrite ? summarizeHandoffs() : '', notice].filter(Boolean).join('\n\n');
        },
      };
      if (name !== 'manage_task_followup') return wrapped;
      return {
        ...wrapped,
        execute(args = {}) {
          const action = String(args.action || 'get').trim().toLowerCase();
          if (action === 'get') return wrapped.execute(args);
          return serialize(followupTarget(args.roomId || sessionId, args.workOrderId), () => wrapped.execute(args));
        },
      };
    },
  };
}

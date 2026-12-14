export const INTERACTIVE_WRAP_LABEL = '已到 150 秒软收尾点；等待在途操作安全结束。';
const WRAP_MS = 150_000;
const WRAP_INSTRUCTION = 'The 150 seconds interactive budget has elapsed. Stop synchronous investigation and polling. Report verified findings and unknowns now. Do not retry failed probes or dispatches, wait for background work, or ask for a commit or PR. If needed and authorized, reuse an existing work order via manage_task_followup (register), or use dispatch_task once for readonly research with a durable followup. Claim a handoff only on a persisted receipt; otherwise report that it was not confirmed.';
const START_INSTRUCTION = `This interactive turn has a soft investigation budget of 150 seconds from prompt submission. Keep synchronous probes short; don't repeat unavailable paths or wait for slow background work. At the budget boundary, finish the operation already in flight and follow this policy: ${WRAP_INSTRUCTION}`;

const isHandoffTool = (name) => name === 'dispatch_task' || name === 'manage_task_followup';
const hasGoal = (spec) => typeof spec?.nextGoal === 'string' && spec.nextGoal.trim().length > 0;
const receiptId = (value) => typeof value === 'string' && /^[a-zA-Z0-9._:-]{1,128}$/.test(value) ? value : '';
const LIVE_FOLLOWUP_STATES = new Set(['registered', 'wake_pending', 'enqueued', 'received']);
const CLOSED_FOLLOWUP_LABELS = new Map([['cancelled', '已取消'], ['disposed', '已处置'], ['blocked', '已阻塞']]);
const UNCONFIRMED_HANDOFF = '未确认持久交接回执；不会自动重派或重试登记。';

export function createInteractiveWrap({ turnId, signal, onRequest }) {
  let timer;
  let stopped = false;
  let requested = false;
  let noticeTaken = false;
  let inFlight = 0;
  let dispatched = false;
  let registered = false;
  let finalHandoffStarted = false;
  let pendingHandoffs = 0;
  let unconfirmedHandoff = false;
  let finalStatus;
  const receipts = new Map();
  const closedReceipts = new Map();

  const summarizeHandoffs = () => [
    ...Array.from(receipts.keys(), (id) => `持久跟进${closedReceipts.get(id) || '已登记'}（回执：${id}）。`),
    (pendingHandoffs || unconfirmedHandoff) ? UNCONFIRMED_HANDOFF : '',
  ].filter(Boolean).join('\n\n');

  const stop = () => {
    if (stopped) return;
    finalStatus = summarizeHandoffs();
    stopped = true;
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
  };
  const takeNotice = () => {
    if (!requested || stopped || noticeTaken || inFlight > 0) return;
    noticeTaken = true;
    return WRAP_INSTRUCTION;
  };

  return {
    turnId,
    instructions: START_INSTRUCTION,
    start() {
      if (timer || stopped || signal.aborted) return;
      signal.addEventListener('abort', stop, { once: true });
      timer = setTimeout(() => {
        if (stopped) return;
        requested = true;
        onRequest(INTERACTIVE_WRAP_LABEL);
      }, WRAP_MS);
      timer.unref?.();
    },
    stop,
    takeNotice,
    denyTool(name, registeredHubTool = false) {
      if (requested && !stopped && !(registeredHubTool && isHandoffTool(name))) return WRAP_INSTRUCTION;
    },
    get requested() { return requested; },
    get handoffStatus() { return finalStatus ?? summarizeHandoffs(); },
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
          if (requested) {
            const allowed = handoff && !inFlight && !finalHandoffStarted
              && (dispatch
                ? !dispatched && !registered && !args.followupOf && args.taskType === 'research' && args.executionMode === 'readonly'
                : !registered && !args.replace);
            if (!allowed) throw new Error(WRAP_INSTRUCTION);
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

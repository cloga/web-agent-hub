(function () {
  'use strict';

  const TIMEOUT_TEXT = '等待回执超时，请确认小车状态，勿重复发送';
  const commandLabels = { drive: '行驶', stop: '急停', dock: '停车', set_led: '车灯', set_oled: 'OLED', get_diagnostics: '遥测' };
  const receivers = new Map();

  function handleReceiptFrame({ from, data: result }) {
    if (from !== 'server' || result?.type !== 'device.command.result' || typeof result.ok !== 'boolean'
      || !result.commandId || !Object.hasOwn(commandLabels, result.action)) return;
    receivers.get(result.deviceId)?.(result);
  }

  function describeResult(label, result) {
    const data = result.data || {};
    if (result.ok !== true) return `${result.errorCode ? `[${result.errorCode}] ` : ''}${result.error || '未确认执行成功'}`;
    if (result.action === 'set_led') {
      const channels = Number.isInteger(data.io4) && Number.isInteger(data.io5)
        ? ` IO4=${data.io4} IO5=${data.io5}` : Number.isInteger(data.pwm) ? ` PWM=${data.pwm}` : '';
      return `车灯指令已下发${channels}（需确认车体已接 12V 车灯）`;
    }
    const wheels = Number.isFinite(data.left) && Number.isFinite(data.right) ? ` L=${data.left} R=${data.right}` : '';
    const duration = Number.isFinite(data.durationMs) ? `（${data.durationMs}ms）` : '';
    return `执行成功：${label.replace(/^已发送[:：]?|^正在/, '')}${wheels}${duration}`;
  }

  function mergeRecent(prefs, traces, deviceId) {
    for (const trace of traces) {
      if (!trace.commandId || (trace.deviceId && trace.deviceId !== deviceId)) continue;
      const existing = prefs.traces.find(t => t.commandId === trace.commandId);
      if (existing?.local && (!existing.finished || !['completed', 'expired'].includes(trace.status))) continue;
      const at = Date.parse(trace.createdAt) || 0;
      if (trace.action === 'set_led' && trace.status === 'completed' && trace.ok === true
        && Number.isInteger(trace.data?.pwm) && at >= prefs.ledAt && !prefs.ledPending) {
        prefs.ledBrightness = trace.data.pwm;
        prefs.ledAt = at;
      }
      const label = existing?.label || commandLabels[trace.action] || trace.action;
      const text = trace.status === 'completed' ? describeResult(label, trace)
        : trace.status === 'expired' ? '指令已过期' : trace.status === 'pending' ? '排队中' : '执行中';
      const item = { label, commandId: trace.commandId, text, at, pending: !['completed', 'expired'].includes(trace.status),
        failed: (trace.status === 'completed' && trace.ok !== true) || trace.status === 'expired' };
      if (existing) Object.assign(existing, item);
      else prefs.traces.push(item);
    }
    prefs.traces.sort((a, b) => b.at - a.at);
    prefs.traces.splice(5);
  }

  function pause(ms, signal) {
    return new Promise(resolve => {
      const finish = () => { clearTimeout(timer); signal.removeEventListener('abort', finish); resolve(); };
      const timer = setTimeout(finish, ms);
      signal.addEventListener('abort', finish, { once: true });
      if (signal.aborted) finish();
    });
  }

  async function waitForReceipt(deviceId, commandId, action, { fetchImpl, signal, pushed, timeoutMs = 10000, pollMs = 150 } = {}) {
    if (signal?.aborted) throw new Error('已取消等待回执');
    const controller = new AbortController();
    let rejectAbort;
    const interrupted = new Promise((_, reject) => { rejectAbort = reject; });
    const abort = error => { controller.abort(); rejectAbort(error); };
    const onAbort = () => abort(new Error('已取消等待回执'));
    const timer = setTimeout(() => abort(new Error(TIMEOUT_TEXT)), timeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });
    const deadline = Date.now() + timeoutMs;
    let delay = pollMs;
    async function poll() {
      while (Date.now() < deadline) {
        await pause(Math.min(delay, Math.max(1, deadline - Date.now())), controller.signal);
        controller.signal.throwIfAborted();
        const res = await fetchImpl(`/api/devices/${encodeURIComponent(deviceId)}/commands/${encodeURIComponent(commandId)}`, {
          method: 'GET', credentials: 'same-origin', cache: 'no-store', signal: controller.signal,
        });
        if (!res.ok) throw new Error(`查询回执失败（HTTP ${res.status}）`);
        const body = await res.json();
        if (body.deviceId !== deviceId || (body.commandId && body.commandId !== commandId)
          || (body.action && body.action !== action)) throw new Error('指令回执不匹配');
        if (body.status === 'expired') throw new Error('指令已过期或被急停取消');
        if (body.status === 'completed') {
          const result = body.result;
          if (result?.commandId !== commandId || (result.action || body.action) !== action
            || (result.deviceId && result.deviceId !== deviceId)) throw new Error('指令回执不匹配');
          return { ...result, action };
        }
        delay = Math.min(1000, Math.round(delay * 1.5));
      }
      throw new Error(TIMEOUT_TEXT);
    }
    try {
      return await Promise.race([poll(), interrupted, ...(pushed ? [pushed] : [])]);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      controller.abort();
    }
  }

  function createController({ deviceId, prefs, fetchImpl, sendCommand, getDevice, setStatus, setFeedback, onRefresh, onStop, receiptPollMs, receiptTimeoutMs }) {
    let disposed = false, commandSeq = 0, pollAbort = null, activeItem = null;
    const early = new Map();
    function finishReceipt(item, result, source) {
      item.failed = result.ok !== true;
      item.pending = false;
      item.text = describeResult(item.label, result);
      if (item === activeItem) {
        prefs.rtt = { source, totalMs: Math.max(0, Date.now() - item.sentAt), chassisMs: result.data?.chassisRttMs };
      }
    }
    function receive(result) {
      const item = prefs.traces.find(t => t.local && t.commandId === result.commandId && t.action === result.action);
      if (item?.pending && item.pulse) {
        finishReceipt(item, result, '推送');
        update(item);
      } else if (item && item === activeItem && item.pending) {
        item.resolvePush?.(result);
      } else if (activeItem?.pending && !activeItem.commandId && result.action === activeItem.action) {
        // A fast adapter can finish before the POST returns its assigned ID.
        early.set(result.commandId, result);
        if (early.size > 8) early.delete(early.keys().next().value);
      }
    }
    receivers.set(deviceId, receive);
    const update = item => {
      prefs.update?.();
      if (!disposed && item === activeItem) setStatus(item.text, item.failed ? 'error' : item.finished ? 'ok' : 'pending');
    };
    const dispatch = async (device, action, payload, label, opts) => {
      if (sendCommand) return sendCommand(device, action, payload, label, opts);
      if (!fetchImpl) return { ok: false, error: '指令通路不可用，无法确认执行' };
      const res = await fetchImpl(`/api/devices/${encodeURIComponent(deviceId)}/command`, {
        method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, payload }),
      });
      const data = await res.json().catch(() => null);
      return { ok: res.ok && data?.ok !== false, status: res.status, commandId: data?.command?.commandId,
        deviceOnline: data?.deviceOnline, error: data?.error || `指令失败 (${res.status})`, data };
    };

    async function sendAction(action, payload, label, opts = {}) {
      if (disposed) return false;
      if (action === 'stop') onStop();
      pollAbort?.abort();
      const controller = new AbortController();
      pollAbort = controller;
      const seq = ++commandSeq;
      early.clear();
      const item = { action, label, text: `正在发送：${label}`, local: true, pending: true,
        pulse: opts.skipReceipt, sentAt: Date.now(), at: Date.now() };
      activeItem = item;
      prefs.traces.unshift(item);
      prefs.traces.splice(5);
      if (action === 'set_led') prefs.ledPending = item;
      update(item);
      try {
        const queued = await dispatch(getDevice(), action, payload, label, { ...opts, bypassBusy: action === 'stop' || opts.bypassBusy === true });
        item.commandId = queued?.commandId;
        if (disposed || seq !== commandSeq) return false;
        if (!queued?.ok) throw new Error(queued?.error || '指令发送失败');
        if (queued.deviceOnline === false) throw new Error('小车离线，无法确认执行');
        if (!item.commandId) throw new Error('未收到指令编号，无法确认执行');
        item.at = Date.parse(queued.data?.command?.createdAt) || item.at;
        item.text = `排队执行中（${item.commandId}）…`;
        update(item);
        let result = early.get(item.commandId);
        early.clear();
        // Pulses never block the next renewal; later pushes or durable traces reconcile them.
        if (item.pulse && !result) return true;
        let source = '推送';
        if (!result) {
          if (!fetchImpl) throw new Error('无法查询指令回执，请确认小车状态');
          const pushed = new Promise(resolve => { item.resolvePush = resolve; });
          result = await waitForReceipt(deviceId, item.commandId, action, {
            fetchImpl, signal: controller.signal, pushed, timeoutMs: receiptTimeoutMs, pollMs: receiptPollMs,
          });
          if (result.type !== 'device.command.result') source = '轮询';
        }
        if (disposed || seq !== commandSeq) return false;
        finishReceipt(item, result, source);
        if (!item.failed && action === 'set_led' && item.at >= prefs.ledAt) {
          prefs.ledBrightness = result.data?.pwm ?? payload.brightness;
          prefs.ledAt = item.at;
        }
        if (!item.pulse) void onRefresh();
        return !item.failed;
      } catch (err) {
        if (disposed || seq !== commandSeq) return false;
        item.failed = true;
        item.pending = false;
        item.text = err?.message || '网络错误，无法确认执行';
        setFeedback?.(item.text, 'error');
        return false;
      } finally {
        delete item.resolvePush;
        item.finished = true;
        if (prefs.ledPending === item) prefs.ledPending = null;
        // Only this request may release its busy token; old requests cannot release a newer stop.
        if (pollAbort === controller) pollAbort = null;
        if (!disposed) {
          prefs.update?.();
          if (seq === commandSeq) setStatus(item.text, item.failed ? 'error' : item.pending ? 'pending' : 'ok');
        }
      }
    }

    return {
      sendAction,
      isBusy: () => Boolean(pollAbort),
      refresh(traces) {
        mergeRecent(prefs, traces, deviceId);
        prefs.update?.();
        const latest = activeItem || prefs.traces[0];
        if (latest && !pollAbort) setStatus(latest.text, latest.failed ? 'error' : latest.pending ? 'pending' : 'ok');
      },
      dispose() {
        disposed = true;
        if (receivers.get(deviceId) === receive) receivers.delete(deviceId);
        pollAbort?.abort();
        pollAbort = null;
      },
    };
  }

  window.RoverCommandUi = { describeResult, mergeRecent, waitForReceipt, createController, handleReceiptFrame };
})();

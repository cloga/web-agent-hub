(function initCameraPtzUi() {
  const PTZ_TIMEOUT_MS = 10_000;
  const PTZ_POLL_MS = 200;
  const PTZ_STEPS = [
    { ms: 250, speed: 0.4, label: '微调' },
    { ms: 500, speed: 0.55, label: '常规' },
    { ms: 1000, speed: 0.7, label: '大幅' },
  ];
  const PTZ_LABELS = { up: '向上', down: '向下', left: '向左', right: '向右', stop: '停止' };

  function createEl(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined && text !== null) el.textContent = String(text);
    return el;
  }

  function createPtzIcon(move) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.7');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    svg.classList?.add('cam-ptz-icon');
    const paths = {
      up: ['path', { d: 'M12 18V6M6.5 11.5 12 6l5.5 5.5' }],
      down: ['path', { d: 'M12 6v12M6.5 12.5 12 18l5.5-5.5' }],
      left: ['path', { d: 'M18 12H6M11.5 6.5 6 12l5.5 5.5' }],
      right: ['path', { d: 'M6 12h12M12.5 6.5 18 12l-5.5 5.5' }],
      stop: ['rect', { x: '6', y: '6', width: '12', height: '12', rx: '2' }],
    };
    const [tag, attrs] = paths[move] || paths.stop;
    const node = document.createElementNS(ns, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    svg.appendChild(node);
    return svg;
  }

  function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        return;
      }
      const timer = setTimeout(() => {
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      function onAbort() {
        clearTimeout(timer);
        reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
      }
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  function supportsPtz(device) {
    const lists = [device?.capabilities, device?.supportedCommands].filter(Array.isArray);
    return lists.length > 0 && lists.every((list) => list.includes('ptz_control'));
  }

  async function sendPtzMove(device, move, st, ctx = {}, helpers = {}) {
    const deviceId = String(device?.deviceId || '').trim();
    if (!deviceId || !PTZ_LABELS[move]) return { ok: false, error: '无效的云台方向' };
    const notifyChange = typeof helpers.notifyChange === 'function' ? helpers.notifyChange : () => {};
    if (st.ptzMoving && move !== 'stop') return { ok: false, skipped: true };
    if (move === 'stop' && st.ptzAbort) {
      try { st.ptzAbort.abort(); } catch { /* ignore */ }
    }
    const fetchImpl = ctx?.fetchImpl || globalThis.fetch;
    const controller = new AbortController();
    const isStale = () => controller.signal.aborted || st.ptzAbort !== controller;
    const payload = move === 'stop'
      ? { move: 'stop' }
      : { move, ptzSpeed: st.ptzSpeed, durationMs: st.ptzStepMs };
    st.ptzMoving = true;
    st.ptzAbort = controller;
    st.ptzError = '';
    st.ptzStatusText = move === 'stop' ? '正在停止云台…' : `正在${PTZ_LABELS[move]}转动…`;
    notifyChange(st);
    try {
      const dispatchRes = await fetchImpl(`/api/devices/${encodeURIComponent(deviceId)}/command`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'ptz_control', payload }),
        signal: controller.signal,
      });
      if (isStale()) return { ok: false, aborted: true };
      const dispatchData = await dispatchRes.json().catch(() => null);
      if (isStale()) return { ok: false, aborted: true };
      if (!dispatchRes.ok || dispatchData?.ok === false) {
        const msg = dispatchData?.error || `云台指令失败 (${dispatchRes.status})`;
        st.ptzError = msg;
        st.ptzStatusText = '下发失败';
        return { ok: false, error: msg };
      }
      if (dispatchData?.deviceOnline === false) {
        st.ptzError = '摄像头当前离线，无法转动云台';
        st.ptzStatusText = '设备离线';
        return { ok: false, error: st.ptzError };
      }
      const commandId = String(dispatchData?.command?.commandId || '').trim();
      if (!commandId) {
        st.ptzError = '未返回指令回执 ID，无法确认执行结果';
        st.ptzStatusText = '未确认';
        return { ok: false, error: st.ptzError };
      }
      const deadline = Date.now() + (Number(ctx?.ptzTimeoutMs) || PTZ_TIMEOUT_MS);
      const pollMs = Number(ctx?.pollIntervalMs) || PTZ_POLL_MS;
      while (Date.now() < deadline) {
        if (isStale()) return { ok: false, aborted: true };
        const pollRes = await fetchImpl(
          `/api/devices/${encodeURIComponent(deviceId)}/commands/${encodeURIComponent(commandId)}`,
          { method: 'GET', credentials: 'same-origin', signal: controller.signal },
        );
        if (isStale()) return { ok: false, aborted: true };
        const pollData = await pollRes.json().catch(() => null);
        if (isStale()) return { ok: false, aborted: true };
        if (pollRes.ok && pollData?.ok === true && pollData.deviceId === deviceId && pollData.status === 'completed') {
          const result = pollData.result || {};
          if (result.commandId !== commandId || (result.action && result.action !== 'ptz_control')) {
            st.ptzError = '云台回执不匹配，结果未确认';
            st.ptzStatusText = '未确认';
            return { ok: false, error: st.ptzError };
          }
          if (result.ok !== true) {
            st.ptzError = result.error || '云台执行失败';
            st.ptzStatusText = '执行失败';
            return { ok: false, error: st.ptzError };
          }
          const durMs = Number.isInteger(result.data?.durationMs) ? result.data.durationMs : st.ptzStepMs;
          st.ptzError = '';
          st.ptzStatusText = move === 'stop' ? '云台已停止' : `已${PTZ_LABELS[move]}转动 ${(durMs / 1000).toFixed(2).replace(/0$/, '')}s`;
          if (move !== 'stop' && st.ptzAutoRefresh && !st.streaming && !st.capturing && typeof helpers.onAutoCapture === 'function') {
            const hasSession = Boolean(ctx?.getBoundSessionId?.(device) || ctx?.getActiveSessionId?.() || ctx?.sessions?.[0]?.sessionId);
            if (hasSession) helpers.onAutoCapture();
          }
          return { ok: true, commandId, data: result.data || {} };
        }
        if (pollRes.ok && pollData?.ok === true && pollData.status === 'expired') {
          st.ptzError = '云台指令已过期，未确认执行';
          st.ptzStatusText = '已过期';
          return { ok: false, error: st.ptzError };
        }
        await sleep(pollMs, controller.signal);
      }
      if (isStale()) return { ok: false, aborted: true };
      st.ptzError = '等待云台执行回执超时，请勿盲目重复点击';
      st.ptzStatusText = '回执超时';
      return { ok: false, error: st.ptzError };
    } catch (err) {
      if (err?.name === 'AbortError' || isStale()) return { ok: false, aborted: true };
      st.ptzError = err?.message ? `云台控制异常：${err.message}` : '云台控制网络错误';
      st.ptzStatusText = '网络异常';
      return { ok: false, error: st.ptzError };
    } finally {
      if (st.ptzAbort === controller) {
        st.ptzAbort = null;
        st.ptzMoving = false;
        notifyChange(st);
      }
    }
  }

  function buildPtzSection(device, st, ctx, online, helpers = {}) {
    const notifyChange = typeof helpers.notifyChange === 'function' ? helpers.notifyChange : () => {};
    const onMove = typeof helpers.onMove === 'function' ? helpers.onMove : () => {};
    const sec = createEl('div', 'cam-ptz-section');
    sec.dataset.camPtzPanel = device.deviceId;
    const head = createEl('div', 'cam-ptz-head');
    head.appendChild(createEl('span', 'cam-section-label', '云台控制（上下左右）'));
    if (st.ptzStatusText) {
      const pill = createEl('span', `cam-ptz-status${st.ptzError ? ' is-error' : ''}`, st.ptzStatusText);
      pill.dataset.camPtzStatus = device.deviceId;
      head.appendChild(pill);
    }
    sec.appendChild(head);

    const body = createEl('div', 'cam-ptz-body');
    const pad = createEl('div', 'cam-ptz-pad');
    const cells = [
      null, { move: 'up', label: '上' }, null,
      { move: 'left', label: '左' }, { move: 'stop', label: '停' }, { move: 'right', label: '右' },
      null, { move: 'down', label: '下' }, null,
    ];
    for (const cell of cells) {
      if (!cell) {
        pad.appendChild(createEl('span', 'cam-ptz-spacer'));
        continue;
      }
      const btn = createEl('button', `cam-ptz-btn${cell.move === 'stop' ? ' is-stop' : ''}`);
      btn.type = 'button';
      btn.dataset.camPtz = cell.move;
      btn.setAttribute('aria-label', `云台${PTZ_LABELS[cell.move]}`);
      btn.disabled = !online || (st.ptzMoving && cell.move !== 'stop');
      btn.append(createPtzIcon(cell.move), createEl('span', 'cam-ptz-btn-text', cell.label));
      btn.addEventListener('click', () => { void onMove(cell.move); });
      pad.appendChild(btn);
    }

    const opts = createEl('div', 'cam-ptz-options');
    const stepRow = createEl('div', 'cam-ptz-steps');
    for (const step of PTZ_STEPS) {
      const chip = createEl('button', `cam-ptz-chip${st.ptzStepMs === step.ms ? ' is-active' : ''}`, step.label);
      chip.type = 'button';
      chip.dataset.camPtzStep = String(step.ms);
      chip.setAttribute('aria-pressed', st.ptzStepMs === step.ms ? 'true' : 'false');
      chip.addEventListener('click', () => {
        st.ptzStepMs = step.ms;
        st.ptzSpeed = step.speed;
        notifyChange(st);
      });
      stepRow.appendChild(chip);
    }
    const autoBtn = createEl('button', `cam-ptz-chip${st.ptzAutoRefresh ? ' is-active' : ''}`, st.ptzAutoRefresh ? '转动后自动拍一帧：开' : '转动后自动拍一帧：关');
    autoBtn.type = 'button';
    autoBtn.dataset.camPtzAutoRefresh = device.deviceId;
    autoBtn.setAttribute('aria-pressed', st.ptzAutoRefresh ? 'true' : 'false');
    autoBtn.addEventListener('click', () => {
      st.ptzAutoRefresh = !st.ptzAutoRefresh;
      notifyChange(st);
    });
    opts.append(stepRow, autoBtn);
    body.append(pad, opts);
    sec.appendChild(body);

    if (st.ptzError) {
      const err = createEl('div', 'cam-error-banner', st.ptzError);
      err.setAttribute('role', 'alert');
      err.dataset.camPtzError = device.deviceId;
      sec.appendChild(err);
    }
    return sec;
  }

  window.CameraPtzUi = {
    PTZ_STEPS,
    PTZ_LABELS,
    supportsPtz,
    sendPtzMove,
    buildPtzSection,
  };
})();

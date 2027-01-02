(function initCameraWorkspaceUi() {
  const MAX_HISTORY = 12;
  const POLL_INTERVAL_MS = 400;
  const CAPTURE_TIMEOUT_MS = 22_000;
  const MAX_CONSECUTIVE_STREAM_ERRORS = 3;
  const SAFE_ATTACHMENT_URL_RE = /^\/api\/attachments\/[a-zA-Z0-9_.%:-]{1,120}\/[a-zA-Z0-9_.%:-]{1,120}$/;
  const RESOLUTIONS = ['640x480', '1280x720', '1920x1080'];
  const STREAM_INTERVALS = [
    { value: 2000, label: '2秒/帧' },
    { value: 3000, label: '3秒/帧' },
    { value: 5000, label: '5秒/帧' },
    { value: 10000, label: '10秒/帧' },
  ];

  const stateByDevice = new Map();
  let visibilityWired = false;

  function createEl(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined && text !== null) el.textContent = String(text);
    return el;
  }

  function createSvg(viewBox, className, shapes) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', viewBox);
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.7');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    if (className) svg.setAttribute('class', className);
    for (const [tag, attrs] of shapes) {
      const node = document.createElementNS(ns, tag);
      for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
      svg.appendChild(node);
    }
    return svg;
  }

  function createReticleIcon() {
    return createSvg('0 0 24 24', 'cam-empty-icon', [
      ['path', { d: 'M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z' }],
      ['circle', { cx: '12', cy: '13', r: '4' }],
    ]);
  }

  function supportsPtz(device) {
    return Boolean(window.CameraPtzUi?.supportsPtz?.(device));
  }

  function sanitizeAttachmentUrl(raw) {
    const url = typeof raw === 'string' ? raw.trim() : '';
    return SAFE_ATTACHMENT_URL_RE.test(url) ? url : '';
  }

  function formatBytes(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n < 0) return '—';
    if (n < 1024) return `${Math.round(n)} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  }

  function formatUptime(sec) {
    const n = Number(sec);
    if (!Number.isFinite(n) || n < 0) return '—';
    const total = Math.floor(n);
    const d = Math.floor(total / 86400);
    const h = Math.floor((total % 86400) / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    if (d > 0) return `${d}天 ${h}小时`;
    if (h > 0) return `${h}小时 ${m}分`;
    if (m > 0) return `${m}分 ${s}秒`;
    return `${s}秒`;
  }

  function formatTime(iso) {
    const ms = Date.parse(iso || '');
    if (!Number.isFinite(ms)) return '—';
    const d = new Date(ms);
    const pad = (v) => String(v).padStart(2, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function getState(deviceId) {
    let st = stateByDevice.get(deviceId);
    if (!st) {
      st = {
        deviceId,
        resolution: '1280x720',
        streamIntervalMs: 3000,
        streaming: false,
        streamTimer: null,
        streamFrames: 0,
        consecutiveErrors: 0,
        capturing: false,
        abortController: null,
        frames: [],
        activeFrameId: '',
        lastError: '',
        lastLatencyMs: null,
        lastCommandId: '',
        lastStatusText: '',
        ptzMoving: false,
        ptzAbort: null,
        ptzStepMs: 500,
        ptzSpeed: 0.55,
        ptzAutoRefresh: true,
        ptzStatusText: '',
        ptzError: '',
        onChange: null,
      };
      stateByDevice.set(deviceId, st);
    }
    return st;
  }

  function notifyChange(st) {
    if (typeof st?.onChange === 'function') st.onChange();
  }

  function stopDevice(deviceId, { dispose = false, silent = false } = {}) {
    const st = stateByDevice.get(deviceId);
    if (!st) return;
    st.streaming = false;
    if (st.streamTimer) {
      clearTimeout(st.streamTimer);
      st.streamTimer = null;
    }
    if (st.abortController) {
      try { st.abortController.abort(); } catch { /* ignore */ }
      st.abortController = null;
    }
    if (st.ptzAbort) {
      try { st.ptzAbort.abort(); } catch { /* ignore */ }
      st.ptzAbort = null;
    }
    st.capturing = false;
    st.ptzMoving = false;
    if (dispose) stateByDevice.delete(deviceId);
    else if (!silent) notifyChange(st);
  }

  function stopAll() {
    for (const deviceId of Array.from(stateByDevice.keys())) {
      stopDevice(deviceId, { silent: true });
    }
  }

  function isLiveStreaming(deviceId = '') {
    if (deviceId) return Boolean(stateByDevice.get(deviceId)?.streaming);
    for (const st of stateByDevice.values()) {
      if (st.streaming) return true;
    }
    return false;
  }

  function isCapturing(deviceId = '') {
    if (deviceId) return Boolean(stateByDevice.get(deviceId)?.capturing);
    for (const st of stateByDevice.values()) {
      if (st.capturing) return true;
    }
    return false;
  }

  function isPtzMoving(deviceId = '') {
    if (deviceId) return Boolean(stateByDevice.get(deviceId)?.ptzMoving);
    for (const st of stateByDevice.values()) {
      if (st.ptzMoving) return true;
    }
    return false;
  }

  function ensureVisibilityHook() {
    if (visibilityWired || typeof document === 'undefined') return;
    visibilityWired = true;
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) stopAll();
    });
  }

  function sleep(ms, signal) {
    return new Promise((resolve) => {
      if (signal?.aborted) { resolve(); return; }
      const t = setTimeout(() => {
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      function onAbort() {
        clearTimeout(t);
        resolve();
      }
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  function inspectFrameBrightness(imgEl, frame, st) {
    if (!imgEl || !imgEl.naturalWidth || !imgEl.naturalHeight) return;
    frame.naturalWidth = imgEl.naturalWidth;
    frame.naturalHeight = imgEl.naturalHeight;
    try {
      const canvas = document.createElement('canvas');
      canvas.width = 32;
      canvas.height = 24;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (ctx) {
        ctx.drawImage(imgEl, 0, 0, 32, 24);
        const data = ctx.getImageData(0, 0, 32, 24).data;
        let sum = 0;
        const pixels = data.length / 4;
        for (let i = 0; i < data.length; i += 4) {
          sum += 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
        }
        const meanLuma = pixels > 0 ? sum / pixels : 255;
        frame.meanLuma = Math.round(meanLuma);
        frame.isDark = meanLuma < 14;
      }
    } catch {
      // Ignore canvas security or headless environment errors
    }
    notifyChange(st);
  }

  async function captureOnce(device, ctx) {
    const deviceId = String(device?.deviceId || '').trim();
    if (!deviceId) return { ok: false, error: '无效的设备 ID' };
    const st = getState(deviceId);
    if (st.capturing) return { ok: false, skipped: true };

    const targetSessionId = String(
      ctx?.getBoundSessionId?.(device)
      || ctx?.getActiveSessionId?.()
      || ctx?.sessions?.[0]?.sessionId
      || '',
    ).trim();
    if (!targetSessionId) {
      st.lastError = '请先在下方绑定一个会话用于接收抓拍照片';
      st.lastStatusText = '缺少绑定会话';
      ctx?.setFeedback?.(st.lastError, 'error');
      notifyChange(st);
      return { ok: false, error: st.lastError };
    }

    const fetchImpl = ctx?.fetchImpl || globalThis.fetch;
    const startedAt = Date.now();
    const controller = new AbortController();
    st.capturing = true;
    st.abortController = controller;
    st.lastError = '';
    st.lastStatusText = '正在抓拍…';
    notifyChange(st);

    try {
      const dispatchRes = await fetchImpl(`/api/devices/${encodeURIComponent(deviceId)}/command`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'capture_photo',
          payload: {
            sessionId: targetSessionId,
            resolution: st.resolution,
            uploadToHub: true,
          },
        }),
        signal: controller.signal,
      });
      const dispatchData = await dispatchRes.json().catch(() => null);
      if (!dispatchRes.ok || dispatchData?.ok === false) {
        const msg = dispatchData?.error || `拍照指令失败 (${dispatchRes.status})`;
        st.lastError = msg;
        st.lastStatusText = '下发失败';
        st.consecutiveErrors += 1;
        return { ok: false, error: msg };
      }
      if (dispatchData?.deviceOnline === false) {
        const msg = '摄像头当前离线，无法抓拍';
        st.lastError = msg;
        st.lastStatusText = '设备离线';
        st.consecutiveErrors += 1;
        return { ok: false, error: msg };
      }

      const commandId = String(dispatchData?.command?.commandId || '').trim();
      st.lastCommandId = commandId;
      if (!commandId) {
        st.lastStatusText = '已发送指令';
        return { ok: true, pending: true };
      }

      const deadline = Date.now() + (Number(ctx?.captureTimeoutMs) || CAPTURE_TIMEOUT_MS);
      const pollMs = Number(ctx?.pollIntervalMs) || POLL_INTERVAL_MS;
      while (Date.now() < deadline) {
        if (controller.signal.aborted) return { ok: false, aborted: true };
        const pollRes = await fetchImpl(
          `/api/devices/${encodeURIComponent(deviceId)}/commands/${encodeURIComponent(commandId)}`,
          { method: 'GET', credentials: 'same-origin', signal: controller.signal },
        );
        const pollData = await pollRes.json().catch(() => null);
        if (pollRes.ok && pollData?.ok === true && pollData.status === 'completed') {
          const result = pollData.result || {};
          const attachments = Array.isArray(result.attachments) ? result.attachments : [];
          const first = attachments[0] || null;
          const safeUrl = sanitizeAttachmentUrl(first?.url);
          if (result.ok === false || !safeUrl) {
            const msg = result.error || '摄像头未返回有效照片，请检查设备权限或画面来源';
            st.lastError = msg;
            st.lastStatusText = '抓拍失败';
            st.consecutiveErrors += 1;
            return { ok: false, error: msg };
          }
          const latencyMs = Math.max(1, Date.now() - startedAt);
          const frame = {
            id: `${commandId}_${Date.now()}`,
            commandId,
            url: safeUrl,
            filename: String(first.filename || 'camera.jpg'),
            size: Number.isFinite(Number(first.size)) ? Number(first.size) : null,
            requestedResolution: st.resolution,
            naturalWidth: null,
            naturalHeight: null,
            meanLuma: null,
            isDark: false,
            latencyMs,
            capturedAt: result.completedAt || new Date().toISOString(),
          };
          st.frames = [frame, ...st.frames].slice(0, MAX_HISTORY);
          st.activeFrameId = frame.id;
          st.lastLatencyMs = latencyMs;
          st.lastError = '';
          st.consecutiveErrors = 0;
          st.lastStatusText = `已抓拍 (${(latencyMs / 1000).toFixed(1)}s)`;
          if (st.streaming) st.streamFrames += 1;
          return { ok: true, frame };
        }
        await sleep(pollMs, controller.signal);
      }

      const timeoutMsg = '等待摄像头回传照片超时（请确认 camera-device 服务已运行并已更新）';
      st.lastError = timeoutMsg;
      st.lastStatusText = '回传超时';
      st.consecutiveErrors += 1;
      return { ok: false, error: timeoutMsg };
    } catch (err) {
      if (err?.name === 'AbortError' || controller.signal.aborted) {
        return { ok: false, aborted: true };
      }
      const msg = err?.message ? `抓拍异常：${err.message}` : '抓拍网络错误';
      st.lastError = msg;
      st.lastStatusText = '网络异常';
      st.consecutiveErrors += 1;
      return { ok: false, error: msg };
    } finally {
      if (st.abortController === controller) st.abortController = null;
      st.capturing = false;
      notifyChange(st);
    }
  }

  function scheduleNextStreamTick(device, ctx, st) {
    if (!st.streaming) return;
    if (st.streamTimer) { clearTimeout(st.streamTimer); st.streamTimer = null; }
    st.streamTimer = setTimeout(async () => {
      st.streamTimer = null;
      if (!st.streaming) return;
      if (typeof document !== 'undefined' && document.hidden) {
        stopDevice(st.deviceId);
        return;
      }
      const res = await captureOnce(device, ctx);
      if (!st.streaming) return;
      if (!res.ok && !res.skipped && st.consecutiveErrors >= MAX_CONSECUTIVE_STREAM_ERRORS) {
        st.streaming = false;
        st.lastError = `实时预览已自动停止：连续 ${MAX_CONSECUTIVE_STREAM_ERRORS} 次抓拍失败（${res.error || '未知错误'}）`;
        notifyChange(st);
        return;
      }
      scheduleNextStreamTick(device, ctx, st);
    }, st.streamIntervalMs);
  }

  async function toggleStream(device, ctx) {
    const deviceId = String(device?.deviceId || '').trim();
    if (!deviceId) return;
    ensureVisibilityHook();
    const st = getState(deviceId);
    if (st.streaming) {
      stopDevice(deviceId);
      return;
    }
    st.streaming = true;
    st.streamFrames = 0;
    st.consecutiveErrors = 0;
    st.lastError = '';
    notifyChange(st);
    const res = await captureOnce(device, ctx);
    if (!st.streaming) return;
    if (!res.ok && !res.skipped && st.consecutiveErrors >= MAX_CONSECUTIVE_STREAM_ERRORS) {
      st.streaming = false;
      notifyChange(st);
      return;
    }
    scheduleNextStreamTick(device, ctx, st);
  }

  function sendPtzMove(device, move, ctx = {}) {
    if (!window.CameraPtzUi?.sendPtzMove) return Promise.resolve({ ok: false, error: '云台控制模块未加载' });
    const deviceId = String(device?.deviceId || '').trim();
    if (!deviceId) return Promise.resolve({ ok: false, error: '无效的摄像头设备' });
    const st = getState(deviceId);
    return window.CameraPtzUi.sendPtzMove(device, move, st, ctx, {
      notifyChange,
      onAutoCapture: () => { void captureOnce(device, ctx); },
    });
  }

  function buildPtzSection(device, st, ctx, online) {
    if (!window.CameraPtzUi?.buildPtzSection) return createEl('div');
    return window.CameraPtzUi.buildPtzSection(device, st, ctx, online, {
      notifyChange,
      onMove: (move) => sendPtzMove(device, move, ctx),
    });
  }

  function buildTelemetryGrid(device, st) {
    const hw = Array.isArray(device?.connectedHardware) ? device.connectedHardware[0] : null;
    const health = device?.health && typeof device.health === 'object' ? device.health : {};
    const items = [
      ['设备 ID', device?.deviceId || '—'],
      ['画面来源', hw?.id || '—'],
      ['输入类型', String(health.sourceType || hw?.mode || 'uvc').toUpperCase()],
      ['运行时长', formatUptime(health.uptimeS)],
      ['进程内存', health.rssBytes != null ? formatBytes(health.rssBytes) : '—'],
      ['最近延迟', st.lastLatencyMs != null ? `${(st.lastLatencyMs / 1000).toFixed(2)}s` : '—'],
    ];
    const grid = createEl('div', 'cam-telemetry-grid');
    grid.dataset.camTelemetry = device.deviceId;
    for (const [label, value] of items) {
      const cell = createEl('div', 'cam-telemetry-cell');
      cell.append(createEl('span', 'cam-telemetry-label', label), createEl('span', 'cam-telemetry-value', value));
      grid.appendChild(cell);
    }
    return grid;
  }

  function renderCameraCard(device, ctx = {}) {
    ensureVisibilityHook();
    const st = getState(device.deviceId);
    if (typeof ctx.onUpdate === 'function') st.onChange = ctx.onUpdate;

    const activeFrame = st.frames.find((f) => f.id === st.activeFrameId) || st.frames[0] || null;
    const online = Boolean(device?.online);
    const hw = Array.isArray(device?.connectedHardware) ? device.connectedHardware[0] : null;
    const boundSid = ctx.getBoundSessionId ? ctx.getBoundSessionId(device) : '';
    const sourceLabel = hw?.id ? `${String(hw.mode || 'uvc').toUpperCase()} · ${hw.id}` : 'UVC';

    const card = createEl('div', 'device-card cam-workspace-card');
    card.dataset.cameraWorkspace = device.deviceId;

    // 1. Header
    const head = createEl('div', 'cam-header');
    const titleWrap = createEl('div', 'cam-title-wrap');
    titleWrap.append(
      createEl('div', 'cam-title', device.displayName || device.name || device.deviceId),
      createEl('span', 'cam-source-chip', sourceLabel),
    );
    const badges = createEl('div', 'cam-badges');
    badges.appendChild(createEl('span', `device-badge ${online ? 'is-online' : 'is-offline'}`, online ? '在线' : '离线'));
    if (hw || device?.hardwareConnected) badges.appendChild(createEl('span', 'device-badge', '已连摄像头'));
    if (st.streaming) badges.appendChild(createEl('span', 'cam-live-pill', `LIVE · ${st.streamFrames} 帧`));
    if (device.version) badges.appendChild(createEl('span', 'device-badge', `v${device.version}`));
    head.append(titleWrap, badges);
    card.appendChild(head);

    // 2. Viewfinder Stage
    const stage = createEl('div', 'cam-stage');
    stage.dataset.camStage = device.deviceId;
    const viewport = createEl('div', 'cam-viewport');

    if (activeFrame) {
      const img = document.createElement('img');
      img.className = 'cam-frame-img';
      img.src = activeFrame.url;
      img.alt = `${device.displayName || device.deviceId} 实时抓拍`;
      img.dataset.camFrameImg = activeFrame.id;
      if (activeFrame.naturalWidth == null) {
        img.addEventListener('load', () => inspectFrameBrightness(img, activeFrame, st), { once: true });
      }
      viewport.appendChild(img);

      const overlay = createEl('div', 'cam-frame-overlay');
      const resText = activeFrame.naturalWidth && activeFrame.naturalHeight
        ? `${activeFrame.naturalWidth}×${activeFrame.naturalHeight}`
        : activeFrame.requestedResolution;
      overlay.appendChild(createEl('span', 'cam-meta-pill', resText));
      if (activeFrame.size != null) overlay.appendChild(createEl('span', 'cam-meta-pill', formatBytes(activeFrame.size)));
      overlay.appendChild(createEl('span', 'cam-meta-pill', `${(activeFrame.latencyMs / 1000).toFixed(1)}s`));
      overlay.appendChild(createEl('span', 'cam-meta-pill', formatTime(activeFrame.capturedAt)));
      if (activeFrame.isDark) {
        const warn = createEl('span', 'cam-meta-pill is-warn', '疑似黑帧 · 请检查盖子/光线');
        warn.dataset.camDarkWarning = 'true';
        overlay.appendChild(warn);
      }
      viewport.appendChild(overlay);
    } else {
      const empty = createEl('div', 'cam-empty-state');
      empty.append(
        createReticleIcon(),
        createEl('div', 'cam-empty-title', online ? '按需拍照 · 隐私优先' : '摄像头当前离线'),
        createEl('div', 'cam-empty-sub', online
          ? '不会在后台自动录像；点击下方「拍照」抓取单帧，或开启「实时预览」进行画面调试。'
          : '请确认宿主机上的 camera-device 服务已启动并连接到 Hub。'),
      );
      viewport.appendChild(empty);
    }

    if (st.capturing) {
      viewport.appendChild(createEl('div', 'cam-capturing-pill', '正在抓拍…'));
    }
    stage.appendChild(viewport);
    card.appendChild(stage);

    if (st.lastError) {
      const errEl = createEl('div', 'cam-error-banner', st.lastError);
      errEl.setAttribute('role', 'alert');
      errEl.dataset.camError = device.deviceId;
      card.appendChild(errEl);
    }

    // 3. Primary Camera Debug Toolbar
    const toolbar = createEl('div', 'cam-toolbar');
    const captureBtn = createEl('button', 'device-action-btn is-primary', st.capturing ? '抓拍中…' : '拍照');
    captureBtn.type = 'button';
    captureBtn.dataset.camCapture = device.deviceId;
    captureBtn.disabled = !online || st.capturing;
    captureBtn.addEventListener('click', () => { void captureOnce(device, ctx); });

    const streamBtn = createEl('button', `device-action-btn${st.streaming ? ' is-danger' : ''}`, st.streaming ? '停止预览' : '开启实时预览');
    streamBtn.type = 'button';
    streamBtn.dataset.camStreamToggle = device.deviceId;
    streamBtn.setAttribute('aria-pressed', st.streaming ? 'true' : 'false');
    streamBtn.disabled = !online && !st.streaming;
    streamBtn.addEventListener('click', () => { void toggleStream(device, ctx); });

    const resSelect = createEl('select', 'device-select cam-select');
    resSelect.dataset.camResolution = device.deviceId;
    resSelect.setAttribute('aria-label', '抓拍分辨率');
    for (const r of RESOLUTIONS) {
      const opt = createEl('option', '', r);
      opt.value = r;
      resSelect.appendChild(opt);
    }
    resSelect.value = st.resolution;
    resSelect.addEventListener('change', () => { st.resolution = resSelect.value; });

    const intervalSelect = createEl('select', 'device-select cam-select');
    intervalSelect.dataset.camInterval = device.deviceId;
    intervalSelect.setAttribute('aria-label', '实时预览刷新间隔');
    for (const item of STREAM_INTERVALS) {
      const opt = createEl('option', '', item.label);
      opt.value = String(item.value);
      intervalSelect.appendChild(opt);
    }
    intervalSelect.value = String(st.streamIntervalMs);
    intervalSelect.addEventListener('change', () => {
      const next = Number(intervalSelect.value);
      if (Number.isFinite(next) && next >= 1000) st.streamIntervalMs = next;
    });

    toolbar.append(captureBtn, streamBtn, resSelect, intervalSelect);

    if (activeFrame) {
      const openLink = createEl('a', 'device-action-btn', '原图');
      openLink.href = activeFrame.url;
      openLink.target = '_blank';
      openLink.rel = 'noopener noreferrer';
      const dlLink = createEl('a', 'device-action-btn', '下载');
      dlLink.href = activeFrame.url;
      dlLink.download = activeFrame.filename;
      toolbar.append(openLink, dlLink);
    }
    card.appendChild(toolbar);

    // 3b. PTZ Gimbal Control (rendered only for PTZ-capable cameras)
    if (supportsPtz(device)) {
      card.appendChild(buildPtzSection(device, st, ctx, online));
    }

    // 4. Recent Captures Filmstrip
    if (st.frames.length > 0) {
      const stripSection = createEl('div', 'cam-strip-section');
      const stripHead = createEl('div', 'cam-strip-head');
      stripHead.appendChild(createEl('span', 'cam-section-label', `最近抓拍（${st.frames.length}）`));
      const clearBtn = createEl('button', 'cam-ghost-btn', '清空');
      clearBtn.type = 'button';
      clearBtn.dataset.camClearHistory = device.deviceId;
      clearBtn.addEventListener('click', () => {
        st.frames = [];
        st.activeFrameId = '';
        notifyChange(st);
      });
      stripHead.appendChild(clearBtn);
      stripSection.appendChild(stripHead);

      const strip = createEl('div', 'cam-filmstrip');
      strip.dataset.camFilmstrip = device.deviceId;
      for (const frame of st.frames) {
        const thumbBtn = createEl('button', `cam-thumb-btn${activeFrame?.id === frame.id ? ' is-active' : ''}`);
        thumbBtn.type = 'button';
        thumbBtn.dataset.camThumb = frame.id;
        thumbBtn.setAttribute('aria-label', `查看 ${formatTime(frame.capturedAt)} 抓拍`);
        const thumbImg = document.createElement('img');
        thumbImg.className = 'cam-thumb-img';
        thumbImg.src = frame.url;
        thumbImg.alt = formatTime(frame.capturedAt);
        thumbBtn.append(thumbImg, createEl('span', 'cam-thumb-time', formatTime(frame.capturedAt)));
        thumbBtn.addEventListener('click', () => {
          st.activeFrameId = frame.id;
          notifyChange(st);
        });
        strip.appendChild(thumbBtn);
      }
      stripSection.appendChild(strip);
      card.appendChild(stripSection);
    }

    // 5. Debug Telemetry & Agent Session Binding
    const debugSec = createEl('div', 'cam-debug-section');
    debugSec.appendChild(createEl('div', 'cam-section-label', '调试状态'));
    debugSec.appendChild(buildTelemetryGrid(device, st));
    card.appendChild(debugSec);

    if (typeof ctx.buildConfigSection === 'function') {
      const bindSec = createEl('div', 'cam-bind-section');
      bindSec.appendChild(createEl('div', 'cam-section-label', 'Agent 会话绑定（供对话中调用拍照）'));
      bindSec.appendChild(ctx.buildConfigSection(device));
      card.appendChild(bindSec);
    }

    const footerActions = createEl('div', 'device-actions');
    if (boundSid && !ctx.embedded && typeof ctx.openBoundSession === 'function') {
      const openChatBtn = createEl('button', 'device-action-btn', '打开绑定对话');
      openChatBtn.type = 'button';
      openChatBtn.dataset.camOpenSession = boundSid;
      openChatBtn.addEventListener('click', () => ctx.openBoundSession(boundSid, device.deviceId));
      footerActions.appendChild(openChatBtn);
    }
    if (typeof ctx.onBindCurrentSession === 'function') {
      const bindCurrBtn = createEl('button', 'device-action-btn', '绑定当前会话');
      bindCurrBtn.type = 'button';
      bindCurrBtn.disabled = Boolean(ctx.isBusy);
      bindCurrBtn.addEventListener('click', () => ctx.onBindCurrentSession(device));
      footerActions.appendChild(bindCurrBtn);
    }
    if (typeof ctx.makeDeleteBtn === 'function') {
      footerActions.appendChild(ctx.makeDeleteBtn());
    }
    card.appendChild(footerActions);

    return card;
  }

  window.CameraWorkspaceUi = {
    renderCameraCard,
    captureOnce,
    sendPtzMove,
    supportsPtz,
    toggleStream,
    stopDevice,
    stopAll,
    isLiveStreaming,
    isCapturing,
    isPtzMoving,
    getState,
    sanitizeAttachmentUrl,
    formatBytes,
    formatUptime,
  };
  ensureVisibilityHook();
})();

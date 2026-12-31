(function (root) {
  'use strict';

  const QR_POLL_INTERVAL_MS = 2000;
  const CMD_POLL_INTERVAL_MS = 350;
  const CMD_TIMEOUT_MS = 10000;
  const STATUS_POLL_INTERVAL_MS = 60000;
  const SAFE_QR_DATA_URL_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i;

  const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
  const isSafeQrDataUrl = (url) => typeof url === 'string' && SAFE_QR_DATA_URL_RE.test(url.trim());
  const extractTrackName = (track) => (
    isPlainObject(track) ? String(track.name || '').trim() : (typeof track === 'string' ? track.trim() : '')
  );
  const mediaCardApi = (root && root.IntegrationsMediaCard)
    || (typeof require === 'function' ? require('./integrations-media-card.js') : null);
  const bilibiliCardApi = (root && root.IntegrationsBilibiliCard)
    || (typeof require === 'function' ? require('./integrations-bilibili-card.js') : null);

  function selectTargetDevice(devices) {
    const list = Array.isArray(devices) ? devices : [];
    return list.find((d) => String(d?.kind || '').trim().toLowerCase() === 'stackchan' && d?.online)
      || list.find((d) => Boolean(d?.online)) || null;
  }

  function unwrapRpcPayload(raw) {
    if (!isPlainObject(raw)) return { ok: false, error: '网关返回格式异常' };
    let cur = isPlainObject(raw.result) ? raw.result : raw;
    if (isPlainObject(cur.data)) {
      if (cur.ok === false && cur.data.ok !== true) {
        return { ok: false, error: String(cur.error || cur.data.error || '操作失败') };
      }
      cur = { ...cur, ...cur.data };
    }
    return cur.ok === false ? { ok: false, error: String(cur.error || '操作失败') } : { ...cur, ok: true };
  }

  function isUnsupportedRpcError(msg, status) {
    if (status === 404 || status === 501) return true;
    return /unsupported|unknown action|invalid action|not implemented|不支持/i.test(String(msg || ''));
  }

  function computeSidebarDotState(device) {
    if (!device?.online) return 'hidden';
    const sh = device.diagnostics?.smartHome;
    const ne = device.diagnostics?.netease;
    const ma = device.diagnostics?.musicAssistant;
    if (ne?.enabled && !ne?.loggedIn) return 'attention';
    return (sh?.configured || ne?.loggedIn || (ma?.configured && ma?.enabled)) ? 'connected' : 'hidden';
  }

  const makeEl = mediaCardApi.makeEl;
  const makeSvg = mediaCardApi.makeSvg;

  function formatSmartHomeState(state) {
    const s = String(state || '').trim().toLowerCase();
    if (s === 'on') return { text: '已开启', cls: 'is-on', isOn: true, unavailable: false };
    if (s === 'off') return { text: '已关闭', cls: '', isOn: false, unavailable: false };
    if (!s || s === 'unavailable' || s === 'unknown') return { text: '不可用', cls: 'is-unavailable', isOn: false, unavailable: true };
    return { text: state, cls: '', isOn: false, unavailable: false };
  }

  function createIntegrationsController(opts = {}) {
    const doc = opts.doc || (typeof document !== 'undefined' ? document : null);
    const fetchFn = opts.fetchFn || (typeof fetch === 'function' ? fetch.bind(globalThis) : null);
    const setIntervalFn = opts.setIntervalFn || setInterval;
    const clearIntervalFn = opts.clearIntervalFn || clearInterval;
    const setTimeoutFn = opts.setTimeoutFn || setTimeout;
    const clearTimeoutFn = opts.clearTimeoutFn || clearTimeout;
    const qrPollMs = Number(opts.qrPollIntervalMs) > 0 ? Number(opts.qrPollIntervalMs) : QR_POLL_INTERVAL_MS;
    const cmdPollMs = Number(opts.commandPollIntervalMs) > 0 ? Number(opts.commandPollIntervalMs) : CMD_POLL_INTERVAL_MS;
    const cmdTimeoutMs = Number(opts.commandTimeoutMs) > 0 ? Number(opts.commandTimeoutMs) : CMD_TIMEOUT_MS;

    const state = {
      open: false, loading: false, devices: [], targetDevice: null, rpcUnsupported: false, feedback: null,
      smartHome: { configured: false, enabled: false, devices: [], pendingEntityIds: new Set() },
      netease: { enabled: false, loggedIn: false, nickname: '', isVip: false, expiresHint: '', busy: false },
      ytdlp: { enabled: false, available: true },
      qr: { active: false, key: '', qrimg: '', status: '', message: '' },
      music: { state: 'idle', track: '', query: '', busy: false },
      musicAssistant: null,
      bilibili: null,
    };

    let qrTimer = null;
    let qrPollInFlight = false;
    let statusTimer = null;
    let activeAbort = null;
    let lastFocused = null;
    let keydownBound = false;

    const shell = opts.workspaceShell || root?.HubWorkspaceShell || null;

    const getEls = () => (doc ? {
      appView: doc.getElementById('app-view'),
      entryBtn: doc.getElementById('integrations-entry-btn'),
      entryDot: doc.getElementById('integrations-entry-dot'),
      view: doc.getElementById('integrations-view'),
      subtitle: doc.getElementById('integrations-view-subtitle'),
      refreshBtn: doc.getElementById('integrations-refresh-btn'),
      closeBtn: doc.getElementById('integrations-close-btn'),
      body: doc.getElementById('integrations-view-body'),
    } : {});

    function stopQrPolling() {
      if (qrTimer !== null) {
        clearIntervalFn(qrTimer);
        qrTimer = null;
      }
      qrPollInFlight = false;
    }

    function clearQrState() {
      stopQrPolling();
      state.qr = { active: false, key: '', qrimg: '', status: '', message: '' };
    }

    function setFeedback(kind, text) {
      state.feedback = text ? { kind, text: String(text) } : null;
    }

    function updateSidebarDot() {
      const { entryDot } = getEls();
      if (!entryDot) return;
      let dotState = computeSidebarDotState(state.targetDevice);
      if (state.targetDevice?.online) {
        if (state.netease.enabled && !state.netease.loggedIn) dotState = 'attention';
        else if (state.smartHome.configured || state.netease.loggedIn || (state.musicAssistant?.configured && state.musicAssistant?.enabled)) {
          dotState = 'connected';
        }
      }
      entryDot.classList.remove('is-connected', 'is-attention', 'hidden');
      if (dotState === 'connected') entryDot.classList.add('is-connected');
      else if (dotState === 'attention') entryDot.classList.add('is-attention');
      else entryDot.classList.add('hidden');
    }

    function applyYtdlpStatus(yt) {
      if (!isPlainObject(yt)) return;
      state.ytdlp.enabled = Boolean(yt.enabled);
      state.ytdlp.available = yt.available === undefined ? true : Boolean(yt.available);
    }

    function closeMobileSidebarIfOpen() {
      if (!doc) return;
      const sidebar = doc.getElementById('sidebar');
      if (!sidebar?.classList?.contains('open')) return;
      const closeBtn = doc.getElementById('sidebar-close-btn');
      if (closeBtn && typeof closeBtn.click === 'function') closeBtn.click();
      else {
        sidebar.classList.remove('open');
        doc.getElementById('sidebar-backdrop')?.classList?.add('hidden');
      }
    }

    function delayMs(ms, signal) {
      return new Promise((resolve) => {
        if (signal?.aborted) { resolve(); return; }
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          resolve();
        };
        const t = setTimeoutFn(done, ms);
        if (signal && typeof signal.addEventListener === 'function') {
          signal.addEventListener('abort', () => { clearTimeoutFn(t); done(); }, { once: true });
        }
      });
    }

    async function fetchDevices() {
      if (!fetchFn) return [];
      try {
        const res = await fetchFn('/api/devices', { credentials: 'same-origin' });
        if (!res || !res.ok) return [];
        const data = await res.json().catch(() => null);
        const list = Array.isArray(data?.devices) ? data.devices : (Array.isArray(data) ? data : []);
        state.devices = list;
        state.targetDevice = selectTargetDevice(list);
        if (state.targetDevice?.diagnostics) {
          const sh = state.targetDevice.diagnostics.smartHome;
          if (isPlainObject(sh)) {
            state.smartHome.configured = Boolean(sh.configured);
            state.smartHome.enabled = Boolean(sh.enabled);
          }
          const ne = state.targetDevice.diagnostics.netease;
          if (isPlainObject(ne)) {
            state.netease.enabled = Boolean(ne.enabled);
            state.netease.loggedIn = Boolean(ne.loggedIn);
            state.netease.nickname = String(ne.nickname || '');
            state.netease.isVip = Boolean(ne.isVip);
          }
          applyYtdlpStatus(state.targetDevice.diagnostics.ytdlp);
          if (bilibiliCtrl) bilibiliCtrl.applyDiagnostics(state.targetDevice.diagnostics);
          if (musicAssistantCtrl) musicAssistantCtrl.applyDiagnostics(state.targetDevice.diagnostics);
        }
        updateSidebarDot();
        return list;
      } catch {
        return [];
      }
    }

    async function sendConnectorRpc(action, payload = {}, signal = null) {
      const device = state.targetDevice;
      if (!fetchFn || !device?.deviceId || !device.online) {
        return { ok: false, error: '暂无在线网关设备' };
      }
      const deviceId = encodeURIComponent(device.deviceId);
      let res;
      try {
        res = await fetchFn(`/api/devices/${deviceId}/command`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action, payload }),
          ...(signal ? { signal } : {}),
        });
      } catch (err) {
        return { ok: false, error: err?.name === 'AbortError' ? '已取消' : (err?.message || '网络请求失败') };
      }
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        const msg = data?.error || `请求失败 (${res.status})`;
        return { ok: false, error: msg, unsupported: isUnsupportedRpcError(msg, res.status) };
      }
      const cmdId = data?.command?.commandId || data?.commandId || '';
      if (!cmdId || data?.result || data?.data || data?.devices || data?.auth || data?.qrimg) {
        return unwrapRpcPayload(data);
      }
      const deadline = Date.now() + cmdTimeoutMs;
      while (Date.now() < deadline) {
        if (signal?.aborted) return { ok: false, error: '已取消' };
        await delayMs(cmdPollMs, signal);
        if (signal?.aborted) return { ok: false, error: '已取消' };
        let pollRes;
        try {
          pollRes = await fetchFn(`/api/devices/${deviceId}/commands/${encodeURIComponent(cmdId)}`, {
            credentials: 'same-origin',
            ...(signal ? { signal } : {}),
          });
        } catch (err) {
          return { ok: false, error: err?.name === 'AbortError' ? '已取消' : (err?.message || '查询回执失败') };
        }
        const pollData = await pollRes.json().catch(() => null);
        if (pollRes.ok && pollData?.status === 'completed') {
          const unwrapped = unwrapRpcPayload(pollData.result ?? pollData.data ?? pollData);
          if (!unwrapped.ok && isUnsupportedRpcError(unwrapped.error, 400)) {
            return { ...unwrapped, unsupported: true };
          }
          return unwrapped;
        }
        if (pollRes.ok && pollData?.status === 'failed') {
          const errMsg = String(pollData.error || '网关执行失败');
          return { ok: false, error: errMsg, unsupported: isUnsupportedRpcError(errMsg, 400) };
        }
      }
      return { ok: false, error: '网关响应超时，请稍后重试' };
    }

    function applyNeteaseAuth(auth) {
      if (!isPlainObject(auth)) return;
      state.netease.enabled = Boolean(auth.enabled);
      state.netease.loggedIn = Boolean(auth.loggedIn);
      state.netease.nickname = String(auth.nickname || '');
      state.netease.isVip = Boolean(auth.isVip);
      state.netease.expiresHint = String(auth.expiresHint || '');
      updateSidebarDot();
    }

    async function refresh() {
      if (activeAbort) activeAbort.abort();
      activeAbort = typeof AbortController === 'function' ? new AbortController() : null;
      const signal = activeAbort ? activeAbort.signal : null;
      state.loading = true;
      state.rpcUnsupported = false;
      render();

      await fetchDevices();
      if (!state.targetDevice) {
        state.loading = false;
        render();
        return;
      }

      const eagerSmartHome = state.smartHome.configured && state.smartHome.enabled;
      const applyListRes = (listRes) => {
        if (!signal?.aborted && listRes?.ok && Array.isArray(listRes.devices)) {
          state.smartHome.devices = listRes.devices;
          render();
        }
      };
      const shListTask = eagerSmartHome
        ? sendConnectorRpc('smart_home_list', { includeSensors: false, limit: 60 }, signal).then((r) => { applyListRes(r); return r; })
        : null;
      const shStatusTask = sendConnectorRpc('smart_home_status', {}, signal).then(async (shStatus) => {
        if (signal?.aborted) return shStatus;
        if (shStatus.ok) {
          state.smartHome.configured = Boolean(shStatus.configured);
          state.smartHome.enabled = Boolean(shStatus.enabled);
          if (!state.smartHome.configured || !state.smartHome.enabled) {
            state.smartHome.devices = [];
          } else if (!shListTask) {
            applyListRes(await sendConnectorRpc('smart_home_list', { includeSensors: false, limit: 60 }, signal));
          }
          render();
        }
        return shStatus;
      });
      const neStatusTask = sendConnectorRpc('netease_status', {}, signal).then((neStatus) => {
        if (!signal?.aborted && neStatus.ok && isPlainObject(neStatus.auth)) { applyNeteaseAuth(neStatus.auth); render(); }
        return neStatus;
      });
      const musicStatusTask = sendConnectorRpc('music_control', { action: 'status' }, signal).then((musicStatus) => {
        if (!signal?.aborted && musicStatus.ok) {
          state.music.state = String(musicStatus.state || 'idle');
          state.music.track = extractTrackName(musicStatus.track);
          if (isPlainObject(musicStatus.netease)) applyNeteaseAuth(musicStatus.netease);
          applyYtdlpStatus(musicStatus.ytdlp);
          render();
        }
        return musicStatus;
      });

      const [shStatus, neStatus] = await Promise.all([
        shStatusTask,
        neStatusTask,
        musicStatusTask,
        shListTask || Promise.resolve(),
        bilibiliCtrl ? bilibiliCtrl.refresh(signal).then(() => { if (!signal?.aborted) render(); }) : Promise.resolve(),
        musicAssistantCtrl ? musicAssistantCtrl.refresh(signal).then(() => { if (!signal?.aborted) render(); }) : Promise.resolve(),
      ]);
      if (signal?.aborted) return;
      if (shStatus.unsupported && neStatus.unsupported) state.rpcUnsupported = true;
      updateSidebarDot();
      state.loading = false;
      render();
    }

    async function toggleSmartHomeDevice(dev) {
      if (!dev?.entityId || state.smartHome.pendingEntityIds.has(dev.entityId)) return;
      const st = formatSmartHomeState(dev.state);
      if (st.unavailable || dev.protected) return;
      const action = st.isOn ? 'turn_off' : 'turn_on';
      state.smartHome.pendingEntityIds.add(dev.entityId);
      setFeedback('info', '');
      render();
      const res = await sendConnectorRpc('smart_home_control', { entityId: dev.entityId, action });
      state.smartHome.pendingEntityIds.delete(dev.entityId);
      if (res.ok) {
        dev.state = st.isOn ? 'off' : 'on';
        setFeedback('ok', `${st.isOn ? '已关闭' : '已开启'}「${dev.name || dev.entityId}」`);
      } else {
        setFeedback('error', `控制失败：${res.error || '未知错误'}`);
      }
      render();
    }

    async function pollQrOnce() {
      if (!state.open || !state.qr.active || !state.qr.key || qrPollInFlight) return;
      qrPollInFlight = true;
      try {
        const res = await sendConnectorRpc('netease_qr_check', { key: state.qr.key });
        if (!state.open || !state.qr.active) return;
        if (!res.ok) {
          stopQrPolling();
          state.qr.status = 'error';
          state.qr.message = res.error || '二维码状态查询失败';
          render();
          return;
        }
        const status = String(res.status || 'waiting');
        state.qr.status = status;
        if (status === 'waiting') {
          state.qr.message = res.message || '请使用网易云音乐 App 扫码登录';
        } else if (status === 'scanned') {
          state.qr.message = res.message || '已扫码，请在手机上确认登录…';
        } else if (status === 'confirmed') {
          clearQrState();
          if (isPlainObject(res.auth)) applyNeteaseAuth(res.auth);
          else {
            const st = await sendConnectorRpc('netease_status', {});
            if (st.ok && isPlainObject(st.auth)) applyNeteaseAuth(st.auth);
          }
          setFeedback('ok', `网易云音乐已登录${state.netease.nickname ? `：${state.netease.nickname}` : ''}`);
        } else if (status === 'expired') {
          stopQrPolling();
          state.qr.message = res.message || '二维码已过期，请重新生成';
        }
        render();
      } finally {
        qrPollInFlight = false;
      }
    }

    async function startQrLogin() {
      if (state.netease.busy) return;
      stopQrPolling();
      state.netease.busy = true;
      setFeedback('info', '');
      render();
      if (!activeAbort && typeof AbortController === 'function') activeAbort = new AbortController();
      const signal = activeAbort ? activeAbort.signal : null;
      const res = await sendConnectorRpc('netease_qr_start', {}, signal);
      state.netease.busy = false;
      if (!state.open || signal?.aborted) return;
      if (!res.ok) {
        setFeedback('error', `获取二维码失败：${res.error || '未知错误'}`);
        render();
        return;
      }
      if (!isSafeQrDataUrl(res.qrimg) || !res.key) {
        setFeedback('error', '网关返回的二维码数据无效，已拒绝渲染');
        render();
        return;
      }
      state.qr = {
        active: true,
        key: String(res.key),
        qrimg: String(res.qrimg).trim(),
        status: 'waiting',
        message: '请使用网易云音乐 App 扫码登录',
      };
      qrTimer = setIntervalFn(() => { void pollQrOnce(); }, qrPollMs);
      render();
    }

    async function logoutNetease() {
      if (state.netease.busy) return;
      clearQrState();
      state.netease.busy = true;
      render();
      const res = await sendConnectorRpc('netease_logout', {});
      state.netease.busy = false;
      if (res.ok) {
        if (isPlainObject(res.auth)) applyNeteaseAuth(res.auth);
        else {
          state.netease.loggedIn = false;
          state.netease.nickname = '';
          state.netease.isVip = false;
          updateSidebarDot();
        }
        setFeedback('ok', '已退出网易云音乐登录');
      } else {
        setFeedback('error', `退出失败：${res.error || '未知错误'}`);
      }
      render();
    }

    async function runMusicAction(action, query) {
      if (state.music.busy) return;
      const trimmed = typeof query === 'string' ? query.trim() : '';
      if (action === 'play' && !trimmed) {
        setFeedback('error', '请先输入想听的歌名或歌手');
        render();
        return;
      }
      state.music.busy = true;
      render();
      const payload = action === 'play' ? { action, query: trimmed } : { action };
      const res = await sendConnectorRpc('music_control', payload);
      state.music.busy = false;
      if (res.ok) {
        if (res.state !== undefined) state.music.state = String(res.state || 'idle');
        if (res.track !== undefined) state.music.track = extractTrackName(res.track);
        if (isPlainObject(res.netease)) applyNeteaseAuth(res.netease);
        if (action === 'play') {
          state.music.query = '';
          setFeedback('ok', `已点播：${state.music.track || trimmed}`);
        } else if (action === 'stop') {
          setFeedback('ok', '已停止播放');
        }
      } else {
        setFeedback('error', `音乐控制失败：${res.error || '未知错误'}`);
      }
      render();
    }

    function renderSmartHomeCard() {
      const card = makeEl(doc, 'section', 'integration-card');
      card.setAttribute('data-connector', 'smart-home');

      const head = makeEl(doc, 'div', 'integration-card-head');
      const titleGroup = makeEl(doc, 'div', 'integration-card-title-group');
      titleGroup.append(
        makeSvg(doc, ['M3 10.5 12 3l9 7.5', 'M5 9.5V20h14V9.5', 'M9 20v-6h6v6'], 'integration-card-icon'),
        makeEl(doc, 'h3', 'integration-card-title', '小米家居（Home Assistant）'),
      );

      const meta = makeEl(doc, 'div', 'integration-card-meta');
      let badgeText = '离线';
      let badgeCls = 'is-offline';
      if (state.targetDevice?.online) {
        if (state.smartHome.configured && state.smartHome.enabled) {
          badgeText = '已连接';
          badgeCls = 'is-online';
        } else if (state.smartHome.configured) {
          badgeText = '未启用';
          badgeCls = 'is-attention';
        } else {
          badgeText = '未配置';
          badgeCls = '';
        }
      }
      meta.appendChild(makeEl(doc, 'span', `integration-badge ${badgeCls}`.trim(), badgeText));
      if (state.targetDevice?.online && state.smartHome.configured && state.smartHome.enabled) {
        meta.appendChild(makeEl(doc, 'span', 'integration-badge', `${state.smartHome.devices.length} 台设备`));
      }
      head.append(titleGroup, meta);
      card.appendChild(head);

      if (!state.targetDevice?.online) {
        card.appendChild(makeEl(doc, 'p', 'integration-empty', '暂无在线家庭网关设备，请确认网关在线后点击右上角刷新。'));
        return card;
      }
      if (state.rpcUnsupported) {
        card.appendChild(makeEl(doc, 'p', 'integration-empty', '当前网关版本暂不支持集成控制接口，升级网关后即可管理小米家居设备。'));
        return card;
      }
      if (!state.smartHome.configured || !state.smartHome.enabled) {
        card.appendChild(makeEl(doc, 'p', 'integration-empty', '尚未配置或启用 Home Assistant 集成。'));
        return card;
      }
      if (state.smartHome.devices.length === 0) {
        card.appendChild(makeEl(doc, 'p', 'integration-empty', state.loading ? '正在加载设备列表…' : '暂未发现可控制的家居设备。'));
        return card;
      }

      const list = makeEl(doc, 'div', 'integration-device-list');
      for (const dev of state.smartHome.devices) {
        const row = makeEl(doc, 'div', 'integration-device-row');
        row.setAttribute('data-entity-id', String(dev.entityId || ''));
        const info = makeEl(doc, 'div', 'integration-device-info');
        info.append(
          makeEl(doc, 'span', 'integration-device-name', dev.name || dev.entityId),
          makeEl(doc, 'span', 'integration-device-sub', [dev.domain, dev.entityId].filter(Boolean).join(' · ')),
        );

        const st = formatSmartHomeState(dev.state);
        const controls = makeEl(doc, 'div', 'integration-device-controls');
        controls.appendChild(makeEl(doc, 'span', `integration-state-pill ${st.cls}`.trim(), st.text));

        const inFlight = state.smartHome.pendingEntityIds.has(dev.entityId);
        const toggleBtn = makeEl(doc, 'button', `integration-btn${st.isOn ? '' : ' is-primary'}`, inFlight ? '处理中…' : (st.isOn ? '关' : '开'));
        toggleBtn.type = 'button';
        toggleBtn.disabled = inFlight || st.unavailable || Boolean(dev.protected);
        toggleBtn.setAttribute('aria-label', `${st.isOn ? '关闭' : '开启'} ${dev.name || dev.entityId}`);
        toggleBtn.addEventListener('click', () => { void toggleSmartHomeDevice(dev); });
        controls.appendChild(toggleBtn);

        row.append(info, controls);
        list.appendChild(row);
      }
      card.appendChild(list);
      return card;
    }

    function renderNeteaseCard() {
      const card = makeEl(doc, 'section', 'integration-card');
      card.setAttribute('data-connector', 'netease-music');

      const head = makeEl(doc, 'div', 'integration-card-head');
      const titleGroup = makeEl(doc, 'div', 'integration-card-title-group');
      titleGroup.append(
        makeSvg(doc, ['M9 18V5l12-2v13', 'M6 18a3 3 0 1 0 3 3 3 3 0 0 0-3-3Z', 'M18 16a3 3 0 1 0 3 3 3 3 0 0 0-3-3Z'], 'integration-card-icon'),
        makeEl(doc, 'h3', 'integration-card-title', '网易云音乐'),
      );

      let badgeText = '离线';
      let badgeCls = 'is-offline';
      if (state.targetDevice?.online) {
        if (state.netease.loggedIn) {
          const nick = state.netease.nickname || '已登录账号';
          badgeText = `已登录：${nick}${state.netease.isVip ? ' (VIP)' : ''}`;
          badgeCls = 'is-online';
        } else if (state.netease.enabled) {
          badgeText = '未登录';
          badgeCls = 'is-attention';
        } else {
          badgeText = '未启用';
          badgeCls = '';
        }
      }
      const meta = makeEl(doc, 'div', 'integration-card-meta');
      meta.appendChild(makeEl(doc, 'span', `integration-badge ${badgeCls}`.trim(), badgeText));
      if (state.targetDevice?.online && !state.rpcUnsupported && state.ytdlp.enabled && state.ytdlp.available) {
        const ytBadge = makeEl(doc, 'span', 'integration-badge integration-badge-subtle', 'yt-dlp 兜底已就绪');
        ytBadge.setAttribute('data-badge', 'ytdlp-fallback');
        meta.appendChild(ytBadge);
      }
      head.append(titleGroup, meta);
      card.appendChild(head);

      if (!state.targetDevice?.online) {
        card.appendChild(makeEl(doc, 'p', 'integration-empty', '暂无在线家庭网关设备，无法连接网易云音乐服务。'));
        return card;
      }
      if (state.rpcUnsupported) {
        card.appendChild(makeEl(doc, 'p', 'integration-empty', '当前网关版本暂不支持网易云音乐远程登录与点歌接口，请升级网关。'));
        return card;
      }

      const authRow = makeEl(doc, 'div', 'integration-auth-row');
      if (state.netease.loggedIn) {
        const noteText = state.netease.expiresHint ? `登录状态有效（${state.netease.expiresHint}）` : '已绑定网易云账号，可直接语音或下方点歌。';
        authRow.appendChild(makeEl(doc, 'p', 'integration-auth-note', noteText));
        const logoutBtn = makeEl(doc, 'button', 'integration-btn is-danger', state.netease.busy ? '退出中…' : '退出登录');
        logoutBtn.type = 'button';
        logoutBtn.disabled = state.netease.busy;
        logoutBtn.addEventListener('click', () => { void logoutNetease(); });
        authRow.appendChild(logoutBtn);
      } else if (state.netease.enabled) {
        authRow.appendChild(makeEl(doc, 'p', 'integration-auth-note', '扫码登录网易云账号后可解锁完整曲库与 VIP 音质。'));
        const qrBtn = makeEl(doc, 'button', 'integration-btn is-primary', state.netease.busy ? '生成中…' : '扫码登录');
        qrBtn.type = 'button';
        qrBtn.disabled = state.netease.busy;
        qrBtn.addEventListener('click', () => { void startQrLogin(); });
        authRow.appendChild(qrBtn);
      } else {
        authRow.appendChild(makeEl(doc, 'p', 'integration-auth-note', '网关尚未启用网易云音乐连接器。'));
      }
      card.appendChild(authRow);

      if (state.qr.active) {
        const qrPanel = makeEl(doc, 'div', 'integration-qr-panel');
        if (isSafeQrDataUrl(state.qr.qrimg)) {
          const img = makeEl(doc, 'img', 'integration-qr-img');
          img.src = state.qr.qrimg;
          img.alt = '网易云音乐扫码登录二维码';
          qrPanel.appendChild(img);
        }
        qrPanel.appendChild(makeEl(doc, 'p', 'integration-qr-status', state.qr.message || '请使用网易云音乐 App 扫码登录'));
        const qrActions = makeEl(doc, 'div', 'integration-qr-actions');
        if (state.qr.status === 'expired' || state.qr.status === 'error') {
          const retryBtn = makeEl(doc, 'button', 'integration-btn is-primary', '重新生成二维码');
          retryBtn.type = 'button';
          retryBtn.addEventListener('click', () => { void startQrLogin(); });
          qrActions.appendChild(retryBtn);
        }
        const cancelBtn = makeEl(doc, 'button', 'integration-btn', '取消扫码');
        cancelBtn.type = 'button';
        cancelBtn.addEventListener('click', () => { clearQrState(); render(); });
        qrActions.appendChild(cancelBtn);
        qrPanel.appendChild(qrActions);
        card.appendChild(qrPanel);
      }

      card.appendChild(mediaCardApi.renderNeteaseMusicBox({
        doc,
        musicState: state.music,
        onRunAction: runMusicAction,
      }));
      return card;
    }

    function render() {
      const { view, entryBtn, subtitle, refreshBtn, body } = getEls();
      if (entryBtn) {
        if (state.open) entryBtn.setAttribute('aria-current', 'true');
        else entryBtn.removeAttribute?.('aria-current');
      }
      if (!view || !body) return;
      if (!shell) {
        view.classList.toggle('hidden', !state.open);
        view.classList.toggle('is-active', state.open);
      }
      if (refreshBtn) refreshBtn.disabled = state.loading;
      if (subtitle) {
        const dev = state.targetDevice;
        subtitle.textContent = dev
          ? `网关：${dev.displayName || dev.name || dev.deviceId}${dev.online ? '（在线）' : '（离线）'}`
          : '网关：未检测到在线设备';
      }
      if (!state.open) return;

      const nodes = [];
      if (state.feedback?.text) {
        const cls = state.feedback.kind === 'error'
          ? 'integrations-feedback is-error'
          : (state.feedback.kind === 'ok' ? 'integrations-feedback is-ok' : 'integrations-feedback');
        const fb = makeEl(doc, 'p', cls, state.feedback.text);
        fb.setAttribute('role', state.feedback.kind === 'error' ? 'alert' : 'status');
        nodes.push(fb);
      }
      nodes.push(renderSmartHomeCard(), renderNeteaseCard());
      if (bilibiliCtrl) nodes.push(bilibiliCtrl.renderCard());
      if (musicAssistantCtrl) nodes.push(musicAssistantCtrl.renderCard());
      body.replaceChildren(...nodes);
    }

    const isEditingField = () => Boolean(
      doc?.activeElement && /^(INPUT|SELECT|TEXTAREA)$/.test(doc.activeElement.tagName || ''),
    );

    function onKeyDown(e) {
      const ignoreEsc = shell?.shouldIgnoreEscape ? shell.shouldIgnoreEscape(e) : Boolean(e.defaultPrevented || doc?.querySelector?.('dialog[open], .modal-backdrop:not(.hidden), [role="dialog"][aria-modal="true"]:not(.hidden)'));
      if (e.key === 'Escape' && state.open && !ignoreEsc && !isEditingField()) { e.preventDefault(); close(); }
    }

    function open() {
      closeMobileSidebarIfOpen();
      if (doc) lastFocused = doc.activeElement || null;
      state.open = true;
      setFeedback('info', '');
      shell?.activatePane?.('integrations');
      render();
      if (doc && !keydownBound) { doc.addEventListener('keydown', onKeyDown); keydownBound = true; }
      void refresh();
    }

    function close(closeOpts = {}) {
      const fromShell = Boolean(closeOpts?.fromShell);
      if (!state.open && qrTimer === null) { if (!fromShell) shell?.closeToChat?.('integrations'); return; }
      state.open = false;
      clearQrState();
      if (bilibiliCtrl) bilibiliCtrl.clearQrState();
      if (activeAbort) { activeAbort.abort(); activeAbort = null; }
      if (doc && keydownBound) { doc.removeEventListener('keydown', onKeyDown); keydownBound = false; }
      if (!fromShell) shell?.closeToChat?.('integrations');
      render();
      if (!fromShell && lastFocused && typeof lastFocused.focus === 'function') lastFocused.focus();
      lastFocused = null;
    }

    function init() {
      const { entryBtn, view, refreshBtn, closeBtn } = getEls();
      shell?.registerPane?.('integrations', { element: view, elementId: 'integrations-view', onDeactivate: () => close({ fromShell: true }) });
      if (entryBtn) entryBtn.addEventListener('click', () => open());
      if (refreshBtn) refreshBtn.addEventListener('click', () => { void refresh(); });
      if (closeBtn) closeBtn.addEventListener('click', () => close());
      const pollStatusIfVisible = () => {
        const { appView } = getEls();
        if ((appView && appView.classList.contains('hidden')) || doc?.visibilityState === 'hidden') return;
        void fetchDevices();
      };
      if (doc && typeof doc.addEventListener === 'function') doc.addEventListener('visibilitychange', () => { if (doc.visibilityState === 'visible') pollStatusIfVisible(); });
      if (statusTimer === null) statusTimer = setIntervalFn(pollStatusIfVisible, STATUS_POLL_INTERVAL_MS);
      pollStatusIfVisible();
    }

    function destroy() {
      close();
      if (statusTimer !== null) { clearIntervalFn(statusTimer); statusTimer = null; }
    }

    const cardSharedOpts = {
      doc, sendConnectorRpc, setFeedback, render,
      getTargetDevice: () => state.targetDevice,
      isRpcUnsupported: () => state.rpcUnsupported,
      isLoading: () => state.loading,
      isOpen: () => state.open,
      onStatusChange: updateSidebarDot,
      setIntervalFn, clearIntervalFn, qrPollIntervalMs: qrPollMs,
    };
    const bilibiliCtrl = bilibiliCardApi?.createBilibiliController ? bilibiliCardApi.createBilibiliController(cardSharedOpts) : null;
    if (bilibiliCtrl) state.bilibili = bilibiliCtrl.state;
    const musicAssistantCtrl = mediaCardApi?.createMusicAssistantController ? mediaCardApi.createMusicAssistantController(cardSharedOpts) : null;
    if (musicAssistantCtrl) state.musicAssistant = musicAssistantCtrl.state;

    return {
      open, close, refresh, init, destroy, fetchDevices, startQrLogin, pollQrOnce,
      logoutNetease, toggleSmartHomeDevice, runMusicAction,
      playMusicAssistant: (query, playerId) => (musicAssistantCtrl ? musicAssistantCtrl.play(query, playerId) : Promise.resolve()),
      controlMusicAssistant: (action, playerId) => (musicAssistantCtrl ? musicAssistantCtrl.control(action, playerId) : Promise.resolve()),
      isWorkspaceOpen: () => state.open,
      getState: () => state,
      hasActiveQrTimer: () => qrTimer !== null,
    };
  }

  const api = { isSafeQrDataUrl, selectTargetDevice, unwrapRpcPayload, computeSidebarDotState, createIntegrationsController };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) {
    root.IntegrationsUi = api;
    if (typeof document !== 'undefined') {
      const boot = () => {
        if (!document.getElementById('integrations-entry-btn')) return;
        const controller = createIntegrationsController();
        Object.assign(root.IntegrationsUi, {
          controller,
          open: () => controller.open(),
          close: (...a) => controller.close(...a),
          refresh: () => controller.refresh(),
          isWorkspaceOpen: () => controller.isWorkspaceOpen(),
        });
        controller.init();
      };
      if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
      else boot();
    }
  }
})(typeof window !== 'undefined' ? window : globalThis);

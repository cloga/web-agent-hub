(function (root) {
  'use strict';

  const QR_POLL_INTERVAL_MS = 2000;
  const SAFE_HTTPS_URL_RE = /^https:\/\/[^\s"'<>`]+$/i;

  const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
  const mediaCardApi = (root && root.IntegrationsMediaCard)
    || (typeof require === 'function' ? require('./integrations-media-card.js') : null);

  function isSafeHttpsUrl(url) {
    if (typeof url !== 'string' || !SAFE_HTTPS_URL_RE.test(url.trim())) return false;
    try {
      const parsed = new URL(url.trim());
      return parsed.protocol === 'https:';
    } catch {
      return false;
    }
  }

  function createBilibiliState() {
    return {
      enabled: true,
      loggedIn: false,
      nickname: '',
      isVip: false,
      source: '',
      expiresHint: '',
      cookieFilePresent: false,
      unsupported: false,
      busy: false,
      qr: { active: false, key: '', qrurl: '', status: '', message: '' },
      cookieEditorOpen: false,
      cookieDraft: '',
    };
  }

  function applyAuthSnapshot(state, auth) {
    if (!isPlainObject(auth)) return;
    state.enabled = auth.enabled === undefined ? true : Boolean(auth.enabled);
    state.loggedIn = Boolean(auth.loggedIn);
    state.nickname = String(auth.nickname || '').trim();
    state.isVip = Boolean(auth.isVip);
    state.source = String(auth.source || '').trim();
    state.expiresHint = String(auth.expiresHint || '').trim();
    state.cookieFilePresent = Boolean(auth.cookieFilePresent || auth.loggedIn);
  }

  function createBilibiliController(opts = {}) {
    const {
      doc,
      sendConnectorRpc,
      setFeedback,
      render,
      getTargetDevice,
      isRpcUnsupported,
      isOpen,
      onStatusChange,
      setIntervalFn = setInterval,
      clearIntervalFn = clearInterval,
      qrPollIntervalMs = QR_POLL_INTERVAL_MS,
      hubQr = root?.HubQR || null,
    } = opts;

    const makeEl = mediaCardApi.makeEl;
    const makeSvg = mediaCardApi.makeSvg;
    const state = createBilibiliState();

    let qrTimer = null;
    let qrPollInFlight = false;

    function stopQrPolling() {
      if (qrTimer !== null) {
        clearIntervalFn(qrTimer);
        qrTimer = null;
      }
      qrPollInFlight = false;
    }

    function clearQrState() {
      stopQrPolling();
      state.qr = { active: false, key: '', qrurl: '', status: '', message: '' };
    }

    function applyDiagnostics(diagnostics) {
      if (!isPlainObject(diagnostics)) return;
      if (isPlainObject(diagnostics.bilibili)) {
        applyAuthSnapshot(state, diagnostics.bilibili);
      }
    }

    async function refresh(signal) {
      const res = await sendConnectorRpc('bilibili_status', {}, signal);
      if (signal?.aborted) return;
      if (res.unsupported) {
        state.unsupported = true;
        if (typeof onStatusChange === 'function') onStatusChange();
        return;
      }
      state.unsupported = false;
      if (res.ok && isPlainObject(res.auth)) {
        applyAuthSnapshot(state, res.auth);
      }
      if (typeof onStatusChange === 'function') onStatusChange();
    }

    async function pollQrOnce() {
      if (!isOpen?.() || !state.qr.active || !state.qr.key || qrPollInFlight) return;
      qrPollInFlight = true;
      try {
        const res = await sendConnectorRpc('bilibili_qr_check', { key: state.qr.key });
        if (!isOpen?.() || !state.qr.active) return;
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
          state.qr.message = res.message || '请使用哔哩哔哩 App 扫码登录';
        } else if (status === 'scanned') {
          state.qr.message = res.message || '已扫码，请在手机上确认登录…';
        } else if (status === 'confirmed') {
          clearQrState();
          if (isPlainObject(res.auth)) applyAuthSnapshot(state, res.auth);
          else {
            const st = await sendConnectorRpc('bilibili_status', {});
            if (st.ok && isPlainObject(st.auth)) applyAuthSnapshot(state, st.auth);
          }
          state.cookieEditorOpen = false;
          state.cookieDraft = '';
          if (typeof onStatusChange === 'function') onStatusChange();
          setFeedback('ok', `哔哩哔哩已登录${state.nickname ? `：${state.nickname}` : ''}，yt-dlp B 站直连已启用`);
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
      if (state.busy) return;
      stopQrPolling();
      state.busy = true;
      state.cookieEditorOpen = false;
      setFeedback('info', '');
      render();
      const res = await sendConnectorRpc('bilibili_qr_start', {});
      state.busy = false;
      if (!isOpen?.()) return;
      if (!res.ok) {
        setFeedback('error', `获取 B 站二维码失败：${res.error || '未知错误'}`);
        render();
        return;
      }
      if (!res.key || !isSafeHttpsUrl(res.qrurl)) {
        setFeedback('error', '网关返回的 B 站二维码链接无效，已拒绝渲染');
        render();
        return;
      }
      state.qr = {
        active: true,
        key: String(res.key),
        qrurl: String(res.qrurl).trim(),
        status: 'waiting',
        message: '请使用哔哩哔哩 App 扫码登录',
      };
      qrTimer = setIntervalFn(() => { void pollQrOnce(); }, qrPollIntervalMs);
      render();
    }

    async function saveCookies() {
      if (state.busy) return;
      const text = String(state.cookieDraft || '').trim();
      if (!text) {
        setFeedback('error', '请先粘贴 cookies.txt 内容或包含 SESSDATA 的 Cookie 字符串');
        render();
        return;
      }
      state.busy = true;
      setFeedback('info', '');
      render();
      const res = await sendConnectorRpc('bilibili_cookie_set', { cookieText: text });
      state.busy = false;
      if (res.ok) {
        clearQrState();
        state.cookieDraft = '';
        state.cookieEditorOpen = false;
        if (isPlainObject(res.auth)) applyAuthSnapshot(state, res.auth);
        if (typeof onStatusChange === 'function') onStatusChange();
        setFeedback('ok', `B 站 Cookie 已校验并保存至本地网关${state.nickname ? `（${state.nickname}）` : ''}`);
      } else {
        setFeedback('error', `保存 B 站 Cookie 失败：${res.error || '未知错误'}`);
      }
      render();
    }

    async function logout() {
      if (state.busy) return;
      clearQrState();
      state.busy = true;
      render();
      const res = await sendConnectorRpc('bilibili_logout', {});
      state.busy = false;
      if (res.ok) {
        if (isPlainObject(res.auth)) applyAuthSnapshot(state, res.auth);
        else {
          state.loggedIn = false;
          state.nickname = '';
          state.isVip = false;
          state.source = '';
          state.expiresHint = '';
          state.cookieFilePresent = false;
        }
        if (typeof onStatusChange === 'function') onStatusChange();
        setFeedback('ok', '已退出并清除本地 B 站 Cookie');
      } else {
        setFeedback('error', `清除失败：${res.error || '未知错误'}`);
      }
      render();
    }

    function renderCard() {
      const targetDevice = typeof getTargetDevice === 'function' ? getTargetDevice() : null;
      const rpcUnsupported = Boolean(typeof isRpcUnsupported === 'function' && isRpcUnsupported());

      const card = makeEl(doc, 'section', 'integration-card');
      card.setAttribute('data-connector', 'bilibili');

      const head = makeEl(doc, 'div', 'integration-card-head');
      const titleGroup = makeEl(doc, 'div', 'integration-card-title-group');
      titleGroup.append(
        makeSvg(doc, ['M4 6h16a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2Z', 'M9 3l3 3 3-3', 'M9 12v2', 'M15 12v2'], 'integration-card-icon'),
        makeEl(doc, 'h3', 'integration-card-title', '哔哩哔哩（yt-dlp 直连曲库）'),
      );

      const meta = makeEl(doc, 'div', 'integration-card-meta');
      let badgeText = '离线';
      let badgeCls = 'is-offline';
      if (targetDevice?.online) {
        if (rpcUnsupported || state.unsupported) {
          badgeText = '网关待升级';
          badgeCls = '';
        } else if (state.loggedIn) {
          const nick = state.nickname || '已登录账号';
          badgeText = `已登录：${nick}${state.isVip ? ' (大会员)' : ''}`;
          badgeCls = 'is-online';
        } else {
          badgeText = '未登录';
          badgeCls = 'is-attention';
        }
      }
      meta.appendChild(makeEl(doc, 'span', `integration-badge ${badgeCls}`.trim(), badgeText));
      if (targetDevice?.online && !rpcUnsupported && !state.unsupported) {
        meta.appendChild(makeEl(doc, 'span', 'integration-badge integration-badge-subtle', '直连免代理'));
      }
      head.append(titleGroup, meta);
      card.appendChild(head);

      if (!targetDevice?.online) {
        card.appendChild(makeEl(doc, 'p', 'integration-empty', '暂无在线家庭网关设备，无法管理 B 站登录态。'));
        return card;
      }
      if (rpcUnsupported || state.unsupported) {
        card.appendChild(makeEl(doc, 'p', 'integration-empty', '当前网关版本暂不支持 B 站扫码与 Cookie 管理，升级网关后即可使用。'));
        return card;
      }

      const authRow = makeEl(doc, 'div', 'integration-auth-row');
      if (state.loggedIn) {
        const hint = state.expiresHint ? `（${state.expiresHint}）` : '';
        authRow.appendChild(makeEl(doc, 'p', 'integration-auth-note', `B 站登录凭证已保存在本地网关 0600 文件${hint}，点歌兜底将直连 B 站并避免 412 拦截。`));
        const actions = makeEl(doc, 'div', 'integration-inline-actions');
        const reScanBtn = makeEl(doc, 'button', 'integration-btn', state.busy ? '处理中…' : '重新扫码');
        reScanBtn.type = 'button';
        reScanBtn.disabled = state.busy;
        reScanBtn.addEventListener('click', () => { void startQrLogin(); });
        const logoutBtn = makeEl(doc, 'button', 'integration-btn is-danger', state.busy ? '清除中…' : '清除 Cookie');
        logoutBtn.type = 'button';
        logoutBtn.disabled = state.busy;
        logoutBtn.addEventListener('click', () => { void logout(); });
        actions.append(reScanBtn, logoutBtn);
        authRow.appendChild(actions);
      } else {
        authRow.appendChild(makeEl(doc, 'p', 'integration-auth-note', '扫码登录 B 站后，yt-dlp 兜底点歌可直连 B 站且避免 HTTP 412 风控；凭证仅存宿主机本机。'));
        const actions = makeEl(doc, 'div', 'integration-inline-actions');
        const qrBtn = makeEl(doc, 'button', 'integration-btn is-primary', state.busy ? '生成中…' : '扫码登录');
        qrBtn.type = 'button';
        qrBtn.disabled = state.busy;
        qrBtn.addEventListener('click', () => { void startQrLogin(); });
        const toggleCookieBtn = makeEl(doc, 'button', 'integration-btn', state.cookieEditorOpen ? '收起导入' : '导入 Cookie');
        toggleCookieBtn.type = 'button';
        toggleCookieBtn.disabled = state.busy;
        toggleCookieBtn.addEventListener('click', () => {
          state.cookieEditorOpen = !state.cookieEditorOpen;
          if (state.cookieEditorOpen) clearQrState();
          render();
        });
        actions.append(qrBtn, toggleCookieBtn);
        authRow.appendChild(actions);
      }
      card.appendChild(authRow);

      if (state.qr.active) {
        const qrPanel = makeEl(doc, 'div', 'integration-qr-panel');
        const qrRenderer = hubQr || root?.HubQR;
        if (qrRenderer && typeof qrRenderer.renderQrSvg === 'function' && isSafeHttpsUrl(state.qr.qrurl)) {
          const qrWrap = makeEl(doc, 'div', 'integration-qr-svg-wrap');
          const svg = qrRenderer.renderQrSvg(state.qr.qrurl, { pixelSize: 184, margin: 3 });
          svg.setAttribute('aria-label', '哔哩哔哩扫码登录二维码');
          svg.setAttribute('class', 'integration-qr-svg');
          qrWrap.appendChild(svg);
          qrPanel.appendChild(qrWrap);
        }
        qrPanel.appendChild(makeEl(doc, 'p', 'integration-qr-status', state.qr.message || '请使用哔哩哔哩 App 扫码登录'));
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

      if (state.cookieEditorOpen) {
        const editor = makeEl(doc, 'div', 'integration-cookie-box');
        const textarea = makeEl(doc, 'textarea', 'integration-cookie-textarea');
        textarea.rows = 4;
        textarea.placeholder = '粘贴浏览器导出的 Netscape cookies.txt 或 Cookie 请求头（需含 SESSDATA）';
        textarea.value = state.cookieDraft;
        textarea.disabled = state.busy;
        textarea.setAttribute('aria-label', '哔哩哔哩 Cookie 内容');
        textarea.addEventListener('input', (e) => { state.cookieDraft = e.target.value; });
        const editorActions = makeEl(doc, 'div', 'integration-qr-actions');
        const saveBtn = makeEl(doc, 'button', 'integration-btn is-primary', state.busy ? '校验保存中…' : '校验并保存到网关');
        saveBtn.type = 'button';
        saveBtn.disabled = state.busy;
        saveBtn.addEventListener('click', () => { void saveCookies(); });
        const cancelBtn = makeEl(doc, 'button', 'integration-btn', '取消');
        cancelBtn.type = 'button';
        cancelBtn.disabled = state.busy;
        cancelBtn.addEventListener('click', () => {
          state.cookieEditorOpen = false;
          state.cookieDraft = '';
          render();
        });
        editorActions.append(saveBtn, cancelBtn);
        editor.append(textarea, editorActions);
        card.appendChild(editor);
      }

      return card;
    }

    return {
      state,
      applyDiagnostics,
      refresh,
      startQrLogin,
      pollQrOnce,
      saveCookies,
      logout,
      clearQrState,
      renderCard,
    };
  }

  const api = {
    createBilibiliState,
    createBilibiliController,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else if (root) {
    root.IntegrationsBilibiliCard = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);

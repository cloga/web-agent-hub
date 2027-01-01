(() => {
  'use strict';

  const LABELS = Object.freeze({
    read: '朗读',
    stop: '停止语音',
    play: '播放语音',
    autoTitle: '自动朗读新回复',
    autoDesc: 'Azure TTS · 默认关闭',
    privacy: '使用 Azure TTS 朗读正文，不朗读代码块和链接。',
    idle: '',
    preparing: '正在合成 Azure 语音…',
    playing: '正在朗读…',
    blocked: '请点击播放语音',
  });

  function create(options) {
    const {
      state, els, createAction, onToast,
      getActiveSession, isHiddenSuperMasterReceipt,
    } = options;
    const toolbar = document.querySelector('.composer-toolbar');
    const menu = document.getElementById('composer-more-menu');

    const notice = document.createElement('div');
    notice.className = 'pwa-tts-notice hidden';
    const status = document.createElement('span');
    status.id = 'pwa-tts-status';
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    const playBtn = document.createElement('button');
    playBtn.type = 'button';
    playBtn.id = 'pwa-tts-play';
    playBtn.className = 'pwa-tts-button hidden';
    const stopBtn = document.createElement('button');
    stopBtn.type = 'button';
    stopBtn.id = 'pwa-tts-stop';
    stopBtn.className = 'pwa-tts-button hidden';
    notice.append(status, playBtn, stopBtn);
    if (toolbar) toolbar.before(notice);

    let autoBtn = null;
    let autoTitleEl = null;
    if (menu) {
      autoBtn = document.createElement('button');
      autoBtn.type = 'button';
      autoBtn.id = 'pwa-tts-auto';
      autoBtn.className = 'composer-menu-option';
      autoBtn.setAttribute('role', 'menuitemcheckbox');
      autoBtn.tabIndex = -1;
      const svgNs = 'http://www.w3.org/2000/svg';
      const ico = document.createElementNS(svgNs, 'svg');
      for (const [k, v] of [['width', '15'], ['height', '15'], ['viewBox', '0 0 24 24'], ['fill', 'none'], ['stroke', 'currentColor'], ['stroke-width', '1.9'], ['stroke-linecap', 'round'], ['stroke-linejoin', 'round'], ['aria-hidden', 'true']]) ico.setAttribute(k, v);
      const path = document.createElementNS(svgNs, 'path');
      path.setAttribute('d', 'M11 5 6 9H3v6h3l5 4V5ZM15 8a6 6 0 0 1 0 8M18 5a10 10 0 0 1 0 14');
      ico.appendChild(path);
      autoTitleEl = document.createElement('span');
      autoBtn.append(ico, autoTitleEl);
      const toolsGroup = document.getElementById('composer-tools-group');
      const mcpBtn = document.getElementById('mcp-settings-btn');
      if (toolsGroup && mcpBtn && mcpBtn.parentNode === toolsGroup) toolsGroup.insertBefore(autoBtn, mcpBtn);
      else if (toolsGroup) toolsGroup.appendChild(autoBtn);
      else menu.appendChild(autoBtn);
    }

    const getContext = () => ({
      memberId: state.member?.memberId || '',
      sessionId: state.activeSessionId || '',
      canRead: Boolean(
        state.member
        && !state.gameRoom?.active
        && !document.hidden
        && (window.HubWorkspaceShell?.getActivePane?.() || 'chat') === 'chat',
      ),
    });

    const getObservedMessages = () => {
      const list = Array.isArray(state.messages) ? state.messages : [];
      const active = typeof getActiveSession === 'function' ? getActiveSession() : null;
      const messages = list.filter((m) => (
        m && m.role === 'assistant' && m.messageId && m.content
        && !m.hidden && !m._nativeHistory && !m._optimistic && !m._provisionalFinal
        && !m.dispatchMeta && !m.superMasterRun && !isHiddenSuperMasterReceipt(m)
        && (!m.status || m.status === 'completed')
      ));
      const ready = Boolean(
        active
        && getContext().canRead
        && !state.loadingSession
        && !state.syncingSessionState
        && !state.messagePaging?.viewingOlder,
      );
      return { messages, ready };
    };

    let controller = null;
    let lastToastError = '';

    function render() {
      if (!controller) return;
      const s = controller.getState();
      const ctx = getContext();
      const phaseLabel = LABELS[s.phase] || '';
      status.textContent = s.error || (s.phase !== 'idle' ? phaseLabel : '');
      notice.classList.toggle('hidden', !status.textContent);
      notice.classList.toggle('is-error', Boolean(s.error));
      const composerHidden = Boolean(els.composerWrap?.classList?.contains('hidden'));
      if (s.error && s.error !== lastToastError && composerHidden) {
        onToast?.(s.error, 5000);
      }
      lastToastError = s.error;

      playBtn.textContent = LABELS.play;
      playBtn.classList.toggle('hidden', s.phase !== 'blocked');
      stopBtn.textContent = LABELS.stop;
      stopBtn.classList.toggle('hidden', s.phase === 'idle');

      if (autoBtn) {
        if (autoTitleEl) autoTitleEl.textContent = LABELS.autoTitle;
        autoBtn.title = LABELS.autoDesc;
        autoBtn.setAttribute('aria-checked', String(s.autoRead));
        autoBtn.disabled = !ctx.canRead;
      }

      for (const btn of document.querySelectorAll('[data-pwa-speak]')) {
        const active = btn.dataset.pwaSpeak === s.messageId && ['preparing', 'playing', 'blocked'].includes(s.phase);
        const label = active && s.phase === 'blocked' ? LABELS.play : (active ? LABELS.stop : LABELS.read);
        const nextTitle = active ? label : LABELS.privacy;
        const nextPressed = String(active);
        if (btn.getAttribute('aria-pressed') !== nextPressed) btn.setAttribute('aria-pressed', nextPressed);
        if (btn.getAttribute('aria-label') !== label) btn.setAttribute('aria-label', label);
        if (btn.title !== nextTitle) btn.title = nextTitle;
        const lblEl = btn.querySelector('.msg-action-label');
        if (lblEl && lblEl.textContent !== label) lblEl.textContent = label;
      }
    }

    controller = window.HubPwaTts.create({ getContext, onState: render });
    const cancel = () => controller.cancel();
    const reset = () => controller.reset();
    const markSyncing = () => controller.markSyncing();
    const sync = () => {
      const observed = getObservedMessages();
      controller.observe(observed.messages, { ready: observed.ready });
      render();
    };

    stopBtn.addEventListener('click', cancel);
    playBtn.addEventListener('click', () => { void controller.resume(); });
    if (autoBtn) {
      autoBtn.addEventListener('click', () => {
        const enabled = !controller.getState().autoRead;
        if (!enabled) cancel();
        const observed = getObservedMessages();
        controller.setAutoRead(enabled, observed.messages, { ready: observed.ready });
      });
    }

    document.addEventListener('visibilitychange', () => { if (document.hidden) cancel(); else sync(); });
    window.addEventListener('pagehide', cancel);
    window.addEventListener('offline', cancel);
    window.addEventListener('hub:workspace-pane-change', (ev) => {
      if ((ev?.detail?.nextPaneId || 'chat') !== 'chat') cancel();
      else sync();
    });
    document.getElementById('logout-btn')?.addEventListener('click', reset);

    function createReplyAction(message) {
      if (!message || message.role !== 'assistant' || message.hidden || !message.content || !message.messageId) return null;
      const cur = controller.getState();
      const active = cur.messageId === message.messageId && ['preparing', 'playing', 'blocked'].includes(cur.phase);
      const initLabel = active && cur.phase === 'blocked' ? LABELS.play : (active ? LABELS.stop : LABELS.read);
      const btn = createAction({
        icon: 'speaker',
        label: initLabel,
        title: active ? initLabel : LABELS.privacy,
        ariaLabel: initLabel,
        extraClass: 'msg-action-voice',
      });
      btn.dataset.pwaSpeak = message.messageId;
      btn.setAttribute('aria-pressed', String(active));
      const onSelect = () => {
        const s = controller.getState();
        if (s.messageId === message.messageId && s.phase !== 'idle') {
          if (s.phase === 'blocked') void controller.resume();
          else cancel();
        } else {
          void controller.speak(message);
        }
      };
      btn.addEventListener('click', onSelect);
      return {
        button: btn,
        icon: 'speaker',
        get title() { return btn.getAttribute('aria-label') || LABELS.read; },
        get desc() { return LABELS.privacy; },
        onSelect,
      };
    }

    render();
    const api = { sync, cancel, reset, markSyncing, createReplyAction, controller };
    window.PwaTtsUi = api;
    return api;
  }

  window.HubPwaTtsUi = { create };
})();

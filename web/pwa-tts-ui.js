(() => {
  'use strict';

  function create(options) {
    const {
      state, els, createAction, onToast,
      getActiveSession, isHiddenSuperMasterReceipt,
    } = options;
    const toolbar = document.querySelector('.composer-toolbar');
    const menu = document.getElementById('composer-more-menu');
    const t = (key) => window.SidebarI18n.t(key);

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
    let heading = null;
    if (menu) {
      const group = document.createElement('div');
      group.className = 'composer-menu-group';
      heading = document.createElement('div');
      heading.className = 'composer-menu-title';
      autoBtn = document.createElement('button');
      autoBtn.type = 'button';
      autoBtn.id = 'pwa-tts-auto';
      autoBtn.className = 'composer-menu-option';
      autoBtn.setAttribute('role', 'menuitemcheckbox');
      group.append(heading, autoBtn);
      menu.appendChild(group);
    }

    const getContext = () => ({
      memberId: state.member?.memberId || '',
      sessionId: state.activeSessionId || '',
      canRead: Boolean(state.member && !state.gameRoom?.active && !document.hidden),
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
      const phaseLabel = t(`tts_${s.phase}`);
      status.textContent = s.error || (s.phase !== 'idle' ? phaseLabel : '');
      notice.classList.toggle('hidden', !status.textContent);
      notice.classList.toggle('is-error', Boolean(s.error));
      const composerHidden = Boolean(els.composerWrap?.classList?.contains('hidden'));
      if (s.error && s.error !== lastToastError && composerHidden) {
        onToast?.(s.error, 5000);
      }
      lastToastError = s.error;

      playBtn.textContent = t('ttsPlay');
      playBtn.classList.toggle('hidden', s.phase !== 'blocked');
      stopBtn.textContent = t('ttsStop');
      stopBtn.classList.toggle('hidden', s.phase === 'idle');

      if (heading) heading.textContent = t('ttsSettings');
      if (autoBtn) {
        autoBtn.textContent = t('ttsAuto');
        autoBtn.setAttribute('aria-checked', String(s.autoRead));
        autoBtn.disabled = !ctx.canRead;
      }

      for (const btn of document.querySelectorAll('[data-pwa-speak]')) {
        const active = btn.dataset.pwaSpeak === s.messageId && ['preparing', 'playing', 'blocked'].includes(s.phase);
        const label = active && s.phase === 'blocked' ? t('ttsPlay') : (active ? t('ttsStop') : t('ttsRead'));
        btn.setAttribute('aria-pressed', String(active));
        btn.setAttribute('aria-label', label);
        btn.title = label;
        const lblEl = btn.querySelector('.msg-action-label');
        if (lblEl) lblEl.textContent = label;
      }
    }

    controller = window.HubPwaTts.create({ getContext, onState: render });
    const cancel = () => controller.cancel();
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
        controller.setAutoRead(enabled, getObservedMessages().messages);
      });
    }

    document.addEventListener('visibilitychange', () => { if (document.hidden) cancel(); });
    window.addEventListener('pagehide', cancel);
    window.addEventListener('offline', cancel);
    document.getElementById('logout-btn')?.addEventListener('click', cancel);
    window.addEventListener('hub:language-change', render);

    function createReplyAction(message) {
      if (!message || message.role !== 'assistant' || message.hidden || !message.content || !message.messageId) return null;
      const cur = controller.getState();
      const active = cur.messageId === message.messageId && ['preparing', 'playing', 'blocked'].includes(cur.phase);
      const initLabel = active && cur.phase === 'blocked' ? t('ttsPlay') : (active ? t('ttsStop') : t('ttsRead'));
      const btn = createAction({
        icon: 'speaker',
        label: initLabel,
        title: active ? initLabel : t('ttsPrivacy'),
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
      return { button: btn, icon: 'speaker', title: initLabel, desc: t('ttsPrivacy'), onSelect };
    }

    render();
    const api = { sync, cancel, createReplyAction, controller };
    window.PwaTtsUi = api;
    return api;
  }

  window.HubPwaTtsUi = { create };
})();

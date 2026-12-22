(() => {
  'use strict';

  function isEmbedPath(pathname) {
    const normalized = String(pathname || '').replace(/\/+$/, '');
    return normalized === '/embed' || normalized === '/embed.html';
  }

  function isStandaloneDisplay(win = window) {
    if (!win) return false;
    try {
      if (win.navigator?.standalone === true) return true;
      if (typeof win.matchMedia === 'function') {
        return win.matchMedia('(display-mode: standalone)').matches
          || win.matchMedia('(display-mode: window-controls-overlay)').matches;
      }
    } catch {
      // Ignore matchMedia errors in restricted environments.
    }
    return false;
  }

  function initPwa({ win = window, doc = document, installBtn = null } = {}) {
    if (!win || !doc) return { canInstall: () => false, promptInstall: async () => false };
    const embed = isEmbedPath(win.location?.pathname);
    const button = installBtn || doc.getElementById('pwa-install-btn');
    let deferredPrompt = null;

    function syncInstallButton() {
      if (!button) return;
      const show = Boolean(deferredPrompt) && !embed && !isStandaloneDisplay(win);
      button.classList.toggle('hidden', !show);
      button.disabled = !show;
    }

    async function promptInstall() {
      if (!deferredPrompt) return false;
      const promptEvent = deferredPrompt;
      deferredPrompt = null;
      syncInstallButton();
      try {
        await promptEvent.prompt();
        const choice = await promptEvent.userChoice;
        return choice?.outcome === 'accepted';
      } catch {
        return false;
      }
    }

    if (!embed && typeof win.addEventListener === 'function') {
      win.addEventListener('beforeinstallprompt', (event) => {
        if (typeof event.preventDefault === 'function') event.preventDefault();
        deferredPrompt = event;
        syncInstallButton();
      });

      win.addEventListener('appinstalled', () => {
        deferredPrompt = null;
        syncInstallButton();
      });

      const registerSw = () => {
        const sw = win.navigator?.serviceWorker;
        if (!sw || typeof sw.register !== 'function') return;
        sw.register('/sw.js', { scope: '/', updateViaCache: 'none' }).catch(() => {});
      };

      if (doc.readyState === 'complete') {
        registerSw();
      } else {
        win.addEventListener('load', registerSw, { once: true });
      }
    }

    if (button && typeof button.addEventListener === 'function') {
      button.addEventListener('click', () => {
        promptInstall().catch(() => {});
      });
    }

    syncInstallButton();
    return {
      canInstall: () => Boolean(deferredPrompt) && !embed && !isStandaloneDisplay(win),
      promptInstall,
    };
  }

  const controller = typeof window !== 'undefined' && typeof document !== 'undefined'
    ? initPwa({ win: window, doc: document })
    : null;

  if (typeof globalThis !== 'undefined') {
    globalThis.HubPwa = {
      isEmbedPath,
      isStandaloneDisplay,
      initPwa,
      controller,
    };
  }
})();

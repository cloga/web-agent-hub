(() => {
  'use strict';

  const THEME_STORAGE_KEY = 'hub_last_theme_v1';
  const THEME_META_COLOR = Object.freeze({
    tech: '#141517',
    business: '#F6F7F9',
    playful: '#FAF7F2',
  });
  const VALID_THEMES = new Set(['tech', 'business', 'playful']);

  function resolveInitialTheme() {
    let saved = '';
    try {
      saved = String(localStorage.getItem(THEME_STORAGE_KEY) || '').trim();
    } catch {
      saved = '';
    }
    if (VALID_THEMES.has(saved)) {
      return {
        theme: saved,
        colorMode: saved === 'tech' ? 'dark' : 'light',
        themeColor: THEME_META_COLOR[saved],
      };
    }
    let prefersDark = false;
    try {
      prefersDark = Boolean(typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches);
    } catch {
      prefersDark = false;
    }
    return {
      theme: '',
      colorMode: prefersDark ? 'dark' : 'light',
      themeColor: prefersDark ? THEME_META_COLOR.tech : THEME_META_COLOR.business,
    };
  }

  function applyInitialTheme() {
    const resolved = resolveInitialTheme();
    try {
      const root = document.documentElement;
      if (root) {
        if (resolved.theme) root.setAttribute('data-theme', resolved.theme);
        root.setAttribute('data-color-mode', resolved.colorMode);
      }
      const meta = document.querySelector('meta[name="theme-color"]');
      if (meta && resolved.themeColor) {
        meta.setAttribute('content', resolved.themeColor);
      }
    } catch {
      // Never block first paint in restricted environments.
    }
    return resolved;
  }

  const initial = applyInitialTheme();

  if (typeof window !== 'undefined') {
    window.HubThemeInit = {
      THEME_STORAGE_KEY,
      THEME_META_COLOR,
      resolveInitialTheme,
      applyInitialTheme,
      initial,
    };
  }
})();

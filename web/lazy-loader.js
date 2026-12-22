(function (root) {
  'use strict';

  const loadedGroups = new Map();

  function loadScriptSequential(src) {
    return new Promise((resolve, reject) => {
      const el = document.createElement('script');
      el.src = src;
      el.async = false;
      el.addEventListener('load', () => resolve(), { once: true });
      el.addEventListener('error', () => reject(new Error(`Failed to load script: ${src}`)), { once: true });
      document.head.appendChild(el);
    });
  }

  function loadGroup(groupName) {
    const key = String(groupName || '').trim();
    if (!key) return Promise.resolve();
    if (loadedGroups.has(key)) return loadedGroups.get(key);

    const nodes = Array.from(
      document.querySelectorAll(`script[type="text/x-lazy-script"][data-lazy-group="${key}"]`),
    );
    const urls = nodes
      .map((node) => node.getAttribute('src'))
      .filter((src) => typeof src === 'string' && src.startsWith('/'));

    const promise = (async () => {
      for (const src of urls) {
        await loadScriptSequential(src);
      }
    })().catch((err) => {
      loadedGroups.delete(key);
      throw err;
    });

    loadedGroups.set(key, promise);
    return promise;
  }

  root.HubLazyLoader = {
    loadGroup,
    isGroupLoaded: (groupName) => loadedGroups.has(String(groupName || '').trim()),
  };
})(window);

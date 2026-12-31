(function (root) {
  'use strict';

  const loadedGroups = new Map();
  const completedGroups = new Set();
  const scriptPromises = new Map();
  const stylePromises = new Map();

  function loadStylesheet(href) {
    if (stylePromises.has(href)) return stylePromises.get(href);
    const p = new Promise((resolve, reject) => {
      const el = document.createElement('link');
      el.rel = 'stylesheet';
      el.href = href;
      el.addEventListener('load', () => {
        resolve();
      }, { once: true });
      el.addEventListener('error', () => {
        stylePromises.delete(href);
        if (typeof el.remove === 'function') el.remove();
        reject(new Error(`Failed to load stylesheet: ${href}`));
      }, { once: true });
      document.head.appendChild(el);
    });
    stylePromises.set(href, p);
    return p;
  }

  function loadScriptSequential(src) {
    if (scriptPromises.has(src)) return scriptPromises.get(src);
    const p = new Promise((resolve, reject) => {
      const el = document.createElement('script');
      el.src = src;
      el.async = false;
      el.addEventListener('load', () => {
        resolve();
      }, { once: true });
      el.addEventListener('error', () => {
        scriptPromises.delete(src);
        if (typeof el.remove === 'function') el.remove();
        reject(new Error(`Failed to load script: ${src}`));
      }, { once: true });
      document.head.appendChild(el);
    });
    scriptPromises.set(src, p);
    return p;
  }

  function loadGroup(groupName) {
    const key = String(groupName || '').trim();
    if (!key) return Promise.resolve();
    if (loadedGroups.has(key)) return loadedGroups.get(key);

    const safeKey = key.replace(/["\\]/g, '\\$&');
    const styleNodes = Array.from(
      document.querySelectorAll(`link[rel="x-lazy-stylesheet"][data-lazy-group="${safeKey}"]`),
    );
    const styleUrls = styleNodes
      .map((node) => node.getAttribute('href'))
      .filter((href) => typeof href === 'string' && href.startsWith('/') && /\.css(?:[?#]|$)/i.test(href));

    const scriptNodes = Array.from(
      document.querySelectorAll(`script[type="text/x-lazy-script"][data-lazy-group="${safeKey}"]`),
    );
    const scriptUrls = scriptNodes
      .map((node) => node.getAttribute('src'))
      .filter((src) => typeof src === 'string' && src.startsWith('/'));

    let aborted = false;
    const loadScripts = async () => {
      for (const src of scriptUrls) {
        if (aborted) return;
        await loadScriptSequential(src);
      }
    };

    const styleTask = Promise.allSettled(styleUrls.map((href) => loadStylesheet(href))).then((results) => {
      const failed = results.find((r) => r.status === 'rejected');
      if (failed) {
        aborted = true;
        throw failed.reason;
      }
    });

    const promise = Promise.allSettled([styleTask, loadScripts()]).then((results) => {
      const failed = results.find((r) => r.status === 'rejected');
      if (failed) {
        loadedGroups.delete(key);
        throw failed.reason;
      }
      completedGroups.add(key);
      return undefined;
    });

    loadedGroups.set(key, promise);
    return promise;
  }

  root.HubLazyLoader = {
    loadGroup,
    isGroupLoaded: (groupName) => completedGroups.has(String(groupName || '').trim()),
  };
})(window);

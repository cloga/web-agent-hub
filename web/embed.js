(function () {
  'use strict';

  let activeInstance = null;

  function clampWidth(rawWidth) {
    const num = Number(rawWidth);
    if (!Number.isFinite(num) || num < 320) return 420;
    return Math.min(Math.round(num), 720);
  }

  function resolveFabBottom(raw) {
    if (typeof raw !== 'string' || /[;\r\n\f\\]/.test(raw) || raw.includes('/*')) return '20px';
    const value = raw.trim();
    const withoutEnv = value.replace(
      /env\(safe-area-inset-bottom(?:[ \t]*,[ \t]*(?:[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:px|rem|em|vh|dvh|svh|lvh|vw|dvw|vmin|vmax)|0))?[ \t]*\)/g,
      '0px',
    );
    // Validate substituted env() too: CSS.supports otherwise defers its grammar checks.
    if (!/^(?:calc|px|rem|em|vh|dvh|svh|lvh|vw|dvw|vmin|vmax|[\d.+*/() \t-])+$/.test(withoutEnv)
      || !window.CSS?.supports('bottom', withoutEnv)
      || !window.CSS.supports('bottom', value)) return '20px';
    return value;
  }

  function sanitizePlainContext(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out = {};
    let keys = 0;
    for (const [k, v] of Object.entries(raw)) {
      if (keys >= 16) break;
      const key = String(k || '').trim().slice(0, 40);
      if (!key) continue;
      if (typeof v === 'string') {
        out[key] = v.slice(0, 400);
        keys += 1;
      } else if (typeof v === 'number' || typeof v === 'boolean') {
        out[key] = v;
        keys += 1;
      }
    }
    return out;
  }

  function createSvgIcon(paths, size) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', String(size || 20));
    svg.setAttribute('height', String(size || 20));
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    for (const d of paths) {
      const p = document.createElementNS(ns, 'path');
      p.setAttribute('d', d);
      svg.appendChild(p);
    }
    return svg;
  }

  function init(options) {
    const opts = options && typeof options === 'object' ? options : {};
    const rawHubUrl = String(opts.hubUrl || '').trim();
    const siteId = String(opts.siteId || '').trim();
    if (!rawHubUrl || !siteId) {
      throw new Error('WebAgentHubEmbed.init requires hubUrl and siteId.');
    }

    let parsedHub;
    try {
      parsedHub = new URL(rawHubUrl);
    } catch {
      throw new Error('WebAgentHubEmbed.init: invalid hubUrl.');
    }
    if (parsedHub.protocol !== 'https:' && parsedHub.protocol !== 'http:') {
      throw new Error('WebAgentHubEmbed.init: hubUrl must use http or https.');
    }

    if (activeInstance) {
      activeInstance.destroy();
      activeInstance = null;
    }

    const hubOrigin = parsedHub.origin;
    const iframeSrc = `${hubOrigin}/embed.html?site=${encodeURIComponent(siteId)}`;
    const drawerWidth = clampWidth(opts.width);
    const position = opts.position === 'left' ? 'left' : 'right';
    const resolvedFabBottom = resolveFabBottom(opts.fabBottom);
    const resolvedMobileFabBottom = opts.mobileFabBottom === undefined
      ? resolvedFabBottom : resolveFabBottom(opts.mobileFabBottom);
    const getContextFn = typeof opts.getContext === 'function' ? opts.getContext : null;

    let isOpen = false;
    let iframeMounted = false;
    let iframeReady = false;
    let destroyed = false;
    let manualContext = null;
    let readyTimer = null;

    // Container root
    const root = document.createElement('div');
    root.setAttribute('data-wah-embed-root', siteId);

    // Floating launcher button
    const fab = document.createElement('button');
    fab.type = 'button';
    fab.setAttribute('aria-label', '打开 AI 侧栏助手');
    fab.title = '打开 AI 侧栏助手';
    fab.style.position = 'fixed';
    fab.style[position] = '20px';
    fab.style.zIndex = '2147483000';
    fab.style.width = '48px';
    fab.style.height = '48px';
    fab.style.borderRadius = '999px';
    fab.style.border = '1px solid rgba(17, 24, 39, 0.14)';
    fab.style.background = '#1E3A5F';
    fab.style.color = '#FFFFFF';
    fab.style.display = 'inline-flex';
    fab.style.alignItems = 'center';
    fab.style.justifyContent = 'center';
    fab.style.boxShadow = '0 6px 20px rgba(17, 24, 39, 0.22)';
    fab.style.cursor = 'pointer';
    fab.style.padding = '0';
    fab.appendChild(createSvgIcon([
      'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z',
    ], 20));

    // Backdrop (mobile / subtle dim)
    const backdrop = document.createElement('div');
    backdrop.style.position = 'fixed';
    backdrop.style.inset = '0';
    backdrop.style.zIndex = '2147483001';
    backdrop.style.background = 'rgba(17, 24, 39, 0.28)';
    backdrop.style.display = 'none';

    // Drawer panel
    const drawer = document.createElement('aside');
    drawer.setAttribute('aria-label', 'Web Agent Hub Side Chat');
    drawer.style.position = 'fixed';
    drawer.style.top = '0';
    drawer.style.bottom = '0';
    drawer.style[position] = '0';
    drawer.style.zIndex = '2147483002';
    drawer.style.width = `${drawerWidth}px`;
    drawer.style.maxWidth = '100vw';
    drawer.style.height = '100dvh';
    drawer.style.background = '#FFFFFF';
    drawer.style.boxShadow = '-6px 0 28px rgba(17, 24, 39, 0.18)';
    drawer.style.display = 'none';
    drawer.style.flexDirection = 'column';
    drawer.style.overflow = 'hidden';

    // Host-side minimal close bar (guarantees accessible close on mobile & fallback)
    const hostBar = document.createElement('div');
    hostBar.style.display = 'flex';
    hostBar.style.alignItems = 'center';
    hostBar.style.justifyContent = 'space-between';
    hostBar.style.height = '38px';
    hostBar.style.padding = '0 10px 0 12px';
    hostBar.style.background = '#F6F7F9';
    hostBar.style.color = '#111827';
    hostBar.style.fontFamily = '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    hostBar.style.fontSize = '13px';
    hostBar.style.fontWeight = '600';
    hostBar.style.flex = '0 0 auto';

    const hostBarTitle = document.createElement('span');
    hostBarTitle.textContent = '正在连接助手…';

    const hostCloseBtn = document.createElement('button');
    hostCloseBtn.type = 'button';
    hostCloseBtn.setAttribute('aria-label', '关闭侧栏');
    hostCloseBtn.title = '关闭侧栏';
    hostCloseBtn.style.width = '30px';
    hostCloseBtn.style.height = '30px';
    hostCloseBtn.style.border = 'none';
    hostCloseBtn.style.borderRadius = '999px';
    hostCloseBtn.style.background = 'transparent';
    hostCloseBtn.style.color = 'currentColor';
    hostCloseBtn.style.display = 'inline-flex';
    hostCloseBtn.style.alignItems = 'center';
    hostCloseBtn.style.justifyContent = 'center';
    hostCloseBtn.style.cursor = 'pointer';
    hostCloseBtn.style.padding = '0';
    hostCloseBtn.appendChild(createSvgIcon(['M18 6L6 18', 'M6 6l12 12'], 16));

    hostBar.appendChild(hostBarTitle);
    hostBar.appendChild(hostCloseBtn);

    // Iframe
    const iframe = document.createElement('iframe');
    iframe.title = 'Web Agent Hub Side Chat';
    iframe.style.border = 'none';
    iframe.style.width = '100%';
    iframe.style.flex = '1 1 auto';
    iframe.style.minHeight = '0';
    iframe.style.background = '#F6F7F9';
    iframe.setAttribute('allow', 'clipboard-read; clipboard-write');
    iframe.addEventListener('load', () => {
      iframeReady = false;
      hostBar.style.display = 'flex';
      hostBarTitle.textContent = '正在连接助手…';
      clearTimeout(readyTimer);
      readyTimer = setTimeout(() => {
        if (!iframeReady) hostBarTitle.textContent = '连接尚未就绪，可关闭后重试';
      }, 15000);
      // Re-handshake after iframe reloads; the initial ready may precede load.
      iframe.contentWindow?.postMessage({ type: 'wah:hello' }, hubOrigin);
    });

    drawer.appendChild(hostBar);
    drawer.appendChild(iframe);
    root.appendChild(backdrop);
    root.appendChild(drawer);
    root.appendChild(fab);

    function applyResponsiveLayout() {
      const mobile = window.matchMedia && window.matchMedia('(max-width: 768px)').matches;
      fab.style.bottom = mobile ? resolvedMobileFabBottom : resolvedFabBottom;
      drawer.style.width = mobile ? '100vw' : `${drawerWidth}px`;
      backdrop.style.display = isOpen && mobile ? 'block' : 'none';
    }

    function collectCurrentContext() {
      let fromGetter = {};
      if (getContextFn) {
        try {
          fromGetter = sanitizePlainContext(getContextFn());
        } catch {
          fromGetter = {};
        }
      }
      const fromManual = manualContext ? sanitizePlainContext(manualContext) : {};
      return {
        path: `${window.location.pathname || '/'}${window.location.search || ''}${window.location.hash || ''}`.slice(0, 300),
        title: String(document.title || '').slice(0, 160),
        ...fromGetter,
        ...fromManual,
      };
    }

    function postContextToIframe() {
      if (!iframeMounted || !iframe.contentWindow) return;
      const context = collectCurrentContext();
      iframe.contentWindow.postMessage({ type: 'wah:context', context }, hubOrigin);
    }

    function open() {
      if (destroyed) return;
      isOpen = true;
      if (!iframeMounted) {
        iframeMounted = true;
        iframe.src = iframeSrc;
      }
      drawer.style.display = 'flex';
      fab.style.display = 'none';
      applyResponsiveLayout();
      if (iframeReady) {
        postContextToIframe();
      }
    }

    function close() {
      if (destroyed) return;
      isOpen = false;
      drawer.style.display = 'none';
      backdrop.style.display = 'none';
      fab.style.display = 'inline-flex';
    }

    function toggle() {
      if (isOpen) close();
      else open();
    }

    function setContext(nextCtx) {
      if (destroyed) return;
      manualContext = nextCtx && typeof nextCtx === 'object' ? { ...nextCtx } : null;
      postContextToIframe();
    }

    function onWindowMessage(event) {
      if (destroyed) return;
      if (event.origin !== hubOrigin) return;
      if (!iframe.contentWindow || event.source !== iframe.contentWindow) return;
      const data = event.data;
      if (!data || typeof data !== 'object') return;
      if (data.type === 'wah:ready') {
        iframeReady = true;
        clearTimeout(readyTimer);
        hostBar.style.display = 'none';
        postContextToIframe();
      } else if (data.type === 'wah:loading') {
        iframeReady = false;
        hostBar.style.display = 'flex';
        hostBarTitle.textContent = '正在连接助手…';
      } else if (data.type === 'wah:close') {
        close();
      }
    }

    function onKeyDown(event) {
      if (isOpen && event.key === 'Escape') {
        close();
      }
    }

    fab.addEventListener('click', open);
    hostCloseBtn.addEventListener('click', close);
    backdrop.addEventListener('click', close);
    window.addEventListener('message', onWindowMessage);
    window.addEventListener('resize', applyResponsiveLayout);
    window.addEventListener('keydown', onKeyDown);

    const mountTarget = document.body || document.documentElement;
    mountTarget.appendChild(root);
    applyResponsiveLayout();

    function destroy() {
      if (destroyed) return;
      destroyed = true;
      clearTimeout(readyTimer);
      fab.removeEventListener('click', open);
      hostCloseBtn.removeEventListener('click', close);
      backdrop.removeEventListener('click', close);
      window.removeEventListener('message', onWindowMessage);
      window.removeEventListener('resize', applyResponsiveLayout);
      window.removeEventListener('keydown', onKeyDown);
      if (root.parentNode) {
        root.parentNode.removeChild(root);
      }
      if (activeInstance === controller) {
        activeInstance = null;
      }
    }

    const controller = {
      open,
      close,
      toggle,
      setContext,
      destroy,
    };
    activeInstance = controller;
    return controller;
  }

  window.WebAgentHubEmbed = { init };
})();

(() => {
  'use strict';

  if (typeof window === 'undefined' || !window.parent || window.parent === window) return;

  function readExpectedNonce() {
    const rawHash = String(window.location?.hash || '').replace(/^#/, '');
    if (!rawHash) return '';
    for (const part of rawHash.split('&')) {
      const idx = part.indexOf('=');
      if (idx <= 0) continue;
      if (part.slice(0, idx) === 'nonce') {
        const val = part.slice(idx + 1).trim();
        return /^[a-zA-Z0-9_-]{8,64}$/.test(val) ? val : '';
      }
    }
    return '';
  }

  const expectedNonce = readExpectedNonce();
  let rendered = false;

  function onMessage(event) {
    if (rendered || !event || event.source !== window.parent) return;
    const data = event.data;
    if (!data || data.type !== 'wah-html-preview' || typeof data.html !== 'string') return;
    if (!expectedNonce || data.nonce !== expectedNonce) return;
    rendered = true;
    window.removeEventListener('message', onMessage);
    document.open();
    document.write(data.html);
    document.close();
  }

  window.addEventListener('message', onMessage);
  window.parent.postMessage({ type: 'wah-html-preview-ready', nonce: expectedNonce }, '*');
})();

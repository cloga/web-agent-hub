import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const root = path.resolve(import.meta.dirname, '..', '..');
const hostSwitcherSrc = fs.readFileSync(path.join(root, 'web', 'host-switcher.js'), 'utf8');
const indexHtml = fs.readFileSync(path.join(root, 'web', 'index.html'), 'utf8');

function loadModule({ innerWidth = 1280, coarse = false, narrow = false } = {}) {
  const listeners = new Map();
  const windowObj = {
    innerWidth,
    matchMedia(query) {
      const matches = query.includes('coarse') ? coarse : query.includes('768') ? narrow : false;
      return {
        matches,
        addEventListener(type, fn) {
          listeners.set(`mq:${query}:${type}`, fn);
        },
      };
    },
    addEventListener(type, fn) {
      listeners.set(`win:${type}`, fn);
    },
  };
  const context = vm.createContext({
    window: windowObj,
    document: { addEventListener() {} },
    Promise,
  });
  vm.runInContext(hostSwitcherSrc, context, { filename: 'web/host-switcher.js' });
  return { api: context.window.HostSwitcher, windowObj, listeners };
}

test('web/index.html uses mobile-first concise placeholder without desktop keyboard shortcut hints', () => {
  const match = indexHtml.match(/<textarea\b[^>]*id="prompt-input"[^>]*>/i);
  assert.ok(match, 'prompt-input textarea must exist in web/index.html');
  const placeholder = match[0].match(/placeholder="([^"]*)"/i)?.[1] ?? '';
  assert.equal(placeholder, '输入消息…');
  assert.doesNotMatch(placeholder, /Ctrl|Shift|Enter/i);
});

test('resolvePromptPlaceholder strips desktop keyboard hints on mobile and supports zh-CN/en', () => {
  const { api } = loadModule();
  assert.equal(api.resolvePromptPlaceholder({ compact: true, language: 'zh-CN' }), '输入消息…');
  assert.equal(api.resolvePromptPlaceholder({ compact: true, language: 'en' }), 'Message…');
  assert.doesNotMatch(api.resolvePromptPlaceholder({ compact: true, language: 'en' }), /Ctrl|Shift|Enter/i);

  assert.match(api.resolvePromptPlaceholder({ compact: false, language: 'zh-CN' }), /Ctrl\+V/);
  assert.match(api.resolvePromptPlaceholder({ compact: false, language: 'zh-CN' }), /Shift\+Enter/);
  assert.match(api.resolvePromptPlaceholder({ compact: false, language: 'en' }), /Enter to send/);
});

test('bindResponsivePlaceholder reacts to viewport width and language changes', () => {
  const { api, windowObj, listeners } = loadModule({ innerWidth: 360, coarse: false, narrow: true });
  let lang = 'zh-CN';
  const textarea = { placeholder: '' };
  const sync = api.bindResponsivePlaceholder(textarea, () => lang);

  assert.equal(textarea.placeholder, '输入消息…');
  lang = 'en';
  sync();
  assert.equal(textarea.placeholder, 'Message…');

  windowObj.innerWidth = 1280;
  windowObj.matchMedia = () => ({ matches: false, addEventListener() {} });
  listeners.get('win:resize')();
  assert.match(textarea.placeholder, /Ctrl\+V/);
});

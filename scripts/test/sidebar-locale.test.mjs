import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../../web/i18n.js', import.meta.url), 'utf8');

function boot(language, localStorage) {
  const document = { documentElement: {} };
  const window = {};
  runInNewContext(source, { window, document, navigator: { language }, localStorage });
  return { locale: window.SidebarI18n, html: document.documentElement };
}

test('unsupported saved locale falls back to browser language without writing a preference', () => {
  for (const [browser, expected] of [['zh-Hant-HK', 'zh-CN'], ['fr-CA', 'en']]) {
    let writes = 0;
    const { locale, html } = boot(browser, { getItem: () => 'obsolete', setItem: () => writes++ });
    assert.equal(html.lang, expected);
    locale.setLanguage('unsupported');
    assert.equal(locale.getLanguage(), expected);
    assert.equal(writes, 0);
  }
});

test('storage denial does not prevent an in-memory language change or alter entity text', () => {
  const deny = () => { throw new Error('Storage unavailable'); };
  const { locale, html } = boot('en-US', { getItem: deny, setItem: deny });
  assert.equal(html.lang, 'en');
  assert.equal(locale.t('expand', 'Repo $&'), 'Expand Repo $&');
  locale.setLanguage('zh-CN');
  assert.equal(html.lang, 'zh-CN');
  assert.equal(locale.t('expand', 'Repo $&'), '展开Repo $&');
});

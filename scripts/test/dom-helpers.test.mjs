import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';

const src = fs.readFileSync(new URL('../../web/dom-helpers.js', import.meta.url), 'utf8');

class FakeElement {
  constructor(tagName) {
    this.tagName = tagName;
    this.textContent = '';
    this.className = '';
    this.dataset = {};
    this.attributes = {};
    this.events = {};
    this.children = [];
  }
  append(...items) { this.children.push(...items); }
  setAttribute(name, value) { this.attributes[name] = value; }
  addEventListener(type, fn) { this.events[type] = fn; }
}

function loadHubDom() {
  const sandbox = {
    window: {},
    document: { createElement: (tag) => new FakeElement(tag) },
  };
  vm.runInNewContext(src, sandbox);
  return sandbox.window.HubDom;
}

test('web/dom-helpers.js is CSP-safe with zero HTML sinks or inline styles', () => {
  assert.equal(/\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/.test(src), false);
  assert.equal(/\bsetAttribute\s*\(\s*['"](?:style|on[a-z]+)['"]/i.test(src), false);
  const HubDom = loadHubDom();
  assert.equal(Object.isFrozen(HubDom), true);
  assert.deepEqual(Object.keys(HubDom).sort(), ['badge', 'button', 'field', 'node']);
});

test('HubDom.node sets tag, textContent (including falsy 0), and optional className', () => {
  const HubDom = loadHubDom();
  const el = HubDom.node('div', 'hello', 'card');
  assert.equal(el.tagName, 'div');
  assert.equal(el.textContent, 'hello');
  assert.equal(el.className, 'card');

  const zero = HubDom.node('span', 0);
  assert.equal(zero.textContent, 0);
  assert.equal(zero.className, '');

  const empty = HubDom.node('p', null);
  assert.equal(empty.textContent, '');
});

test('HubDom.button defaults to type=button, binds click handler, and respects options', () => {
  const HubDom = loadHubDom();
  let clicks = 0;
  const btn = HubDom.button('Save', () => { clicks += 1; }, { className: 'btn-primary', disabled: true, type: 'submit' });
  assert.equal(btn.tagName, 'button');
  assert.equal(btn.textContent, 'Save');
  assert.equal(btn.className, 'btn-primary');
  assert.equal(btn.type, 'submit');
  assert.equal(btn.disabled, true);
  btn.events.click();
  assert.equal(clicks, 1);

  const plain = HubDom.button('Noop', null);
  assert.equal(plain.type, 'button');
  assert.equal(plain.disabled, false);
  assert.equal(plain.events.click, undefined);
});

test('HubDom.badge sets default auth-status class and optional positive dataset state', () => {
  const HubDom = loadHubDom();
  const neutral = HubDom.badge('Offline');
  assert.equal(neutral.tagName, 'span');
  assert.equal(neutral.textContent, 'Offline');
  assert.equal(neutral.className, 'auth-status');
  assert.equal(neutral.dataset.state, undefined);

  const ok = HubDom.badge('Online', { positive: true, className: 'custom-badge' });
  assert.equal(ok.className, 'custom-badge');
  assert.equal(ok.dataset.state, 'positive');
});

test('HubDom.field supports wrapped inputs, sibling label+for controls, multiline onInput, and existing input wrapping', () => {
  const HubDom = loadHubDom();

  const form = new FakeElement('form');
  const input = HubDom.field(form, 'Profile ID', {
    className: 'text-input',
    maxLength: 32,
    required: true,
    pattern: '^[a-z]+$',
    autocomplete: 'off',
    spellcheck: false,
  });
  assert.equal(form.children.length, 1);
  assert.equal(form.children[0].tagName, 'label');
  assert.equal(form.children[0].textContent, 'Profile ID');
  assert.equal(form.children[0].children[0], input);
  assert.equal(input.className, 'text-input');
  assert.equal(input.maxLength, 32);
  assert.equal(input.required, true);
  assert.equal(input.pattern, '^[a-z]+$');
  assert.equal(input.autocomplete, 'off');
  assert.equal(input.spellcheck, false);

  const siblingForm = new FakeElement('form');
  const select = HubDom.field(siblingForm, 'Scope', {
    tag: 'select',
    id: 'sm-scope',
    name: 'scope',
    wrap: false,
  });
  assert.equal(siblingForm.children.length, 2);
  assert.equal(siblingForm.children[0].htmlFor, 'sm-scope');
  assert.equal(siblingForm.children[1], select);
  assert.equal(select.id, 'sm-scope');
  assert.equal(select.name, 'scope');

  const observed = [];
  const rpgForm = new FakeElement('form');
  const textarea = HubDom.field(rpgForm, 'Bio', {
    tag: 'textarea',
    labelClassName: 'rpg-field',
    ariaLabel: 'Bio',
    value: 'hello',
    rows: 3,
    onInput: (val) => observed.push(val),
  });
  assert.equal(rpgForm.children[0].className, 'rpg-field');
  assert.equal(textarea.tagName, 'textarea');
  assert.equal(textarea.rows, 3);
  assert.equal(textarea.value, 'hello');
  assert.equal(textarea.attributes['aria-label'], 'Bio');
  textarea.value = 'updated';
  textarea.events.input();
  assert.deepEqual(observed, ['updated']);

  const existing = new FakeElement('input');
  const wrappedLabel = HubDom.field(null, 'Issue URL', { input: existing });
  assert.equal(wrappedLabel.tagName, 'label');
  assert.equal(wrappedLabel.textContent, 'Issue URL');
  assert.equal(wrappedLabel.children[0], existing);
});

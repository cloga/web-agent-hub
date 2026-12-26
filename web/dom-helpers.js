(function () {
  'use strict';

  function node(tag, text = '', className = '') {
    const el = document.createElement(tag);
    el.textContent = text ?? '';
    if (className) el.className = className;
    return el;
  }

  function button(text, handler, options = {}) {
    const { className = '', type = 'button', disabled = false } = options;
    const el = node('button', text, className);
    el.type = type;
    el.disabled = Boolean(disabled);
    if (typeof handler === 'function') el.addEventListener('click', handler);
    return el;
  }

  function badge(text, options = {}) {
    const { className = 'auth-status', positive = false } = options;
    const el = node('span', text, className);
    if (positive) el.dataset.state = 'positive';
    return el;
  }

  function field(parent, title, options = {}) {
    const {
      tag = 'input',
      className = '',
      labelClassName = '',
      wrap = true,
      id = '',
      name = '',
      type = '',
      value,
      rows,
      maxLength,
      required = false,
      pattern = '',
      autocomplete = '',
      spellcheck,
      ariaLabel = '',
      onInput,
      input: existingInput,
    } = options;
    const label = node('label', title, labelClassName);
    const control = existingInput || node(tag, '', className);
    if (!existingInput) {
      if (id) control.id = id;
      if (name) control.name = name;
      if (type) control.type = type;
      if (value !== undefined) control.value = value ?? '';
      if (rows != null) control.rows = rows;
      if (maxLength != null) control.maxLength = maxLength;
      if (required) control.required = true;
      if (pattern) control.pattern = pattern;
      if (autocomplete) control.autocomplete = autocomplete;
      if (spellcheck !== undefined) control.spellcheck = spellcheck;
      if (ariaLabel) control.setAttribute('aria-label', ariaLabel);
      if (typeof onInput === 'function') {
        control.addEventListener('input', () => onInput(control.value));
      }
    }
    if (wrap) {
      label.append(control);
      if (parent) parent.append(label);
    } else {
      if (control.id) label.htmlFor = control.id;
      if (parent) parent.append(label, control);
    }
    return existingInput ? label : control;
  }

  window.HubDom = Object.freeze({ node, button, badge, field });
})();

'use strict';

const DEFAULT_BRANDING = Object.freeze({
  brand: Object.freeze({ en: 'Manifest', zh: '妄想成真', subtitle: '画饼输入，现实输出' }),
  roles: Object.freeze({
    chief: Object.freeze({ en: 'Chief', zh: '赛博智囊' }),
    lead: Object.freeze({ en: 'Lead', zh: '赛博灯神' }),
    builder: Object.freeze({ en: 'Builder', zh: '赛博牛马' }),
    reviewer: Object.freeze({ en: 'Reviewer', zh: '审校员' }),
  }),
});
const label = { en: 32, zh: 32 };
const schema = {
  brand: { en: 48, zh: 48, subtitle: 100 },
  roles: { chief: label, lead: label, builder: label, reviewer: label },
};

function validateObject(value, shape, prefix = '') {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype) {
    throw new TypeError(`${prefix || 'Branding'} must be an object.`);
  }
  return Object.fromEntries(Object.entries(value).map(([key, raw]) => {
    const path = prefix ? `${prefix}.${key}` : key;
    if (!Object.hasOwn(shape, key)) throw new TypeError(`Unknown branding field: ${path}.`);
    const rule = shape[key];
    if (typeof rule === 'object') return [key, validateObject(raw, rule, path)];
    const text = typeof raw === 'string' ? raw.trim() : '';
    // Reject markup, control characters and bidi overrides; retain ordinary Unicode text.
    if (typeof raw !== 'string' || /[<>\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/u.test(raw)
      || text.length > rule || (!text && key !== 'subtitle')) {
      throw new TypeError(`${path} must be plain text (${key === 'subtitle' ? 0 : 1}–${rule} characters).`);
    }
    return [key, text];
  }));
}

function parseBrandingUpdate(value) {
  if (value && Object.hasOwn(value, 'reset')) {
    if (value.reset !== true || Object.keys(value).length !== 1) {
      throw new TypeError('Use { "reset": true } by itself to restore branding defaults.');
    }
    return { reset: true };
  }
  return { patch: validateObject(value, schema) };
}

function mergeBranding(base, patch) {
  const roles = {};
  for (const key of Object.keys(DEFAULT_BRANDING.roles)) {
    if (base.roles?.[key] || patch.roles?.[key]) roles[key] = { ...base.roles?.[key], ...patch.roles?.[key] };
  }
  return { brand: { ...base.brand, ...patch.brand }, roles };
}

async function loadBranding(store) {
  const saved = await store.getBrandingSettings();
  return mergeBranding(DEFAULT_BRANDING, saved ? validateObject(saved.value, schema) : {});
}

async function loadBootstrapBranding(getStore, includeRoles, context) {
  try {
    const branding = await loadBranding(getStore());
    return includeRoles ? branding : { brand: branding.brand };
  } catch (error) {
    // Optional display settings must not make authentication or chat unavailable.
    (context || console).warn('Could not load Hub branding for bootstrap:', error.message);
    return undefined;
  }
}

async function updateBranding(store, update) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const previous = await store.getBrandingSettings();
    const value = update.reset ? {} : mergeBranding(previous ? validateObject(previous.value, schema) : {}, update.patch);
    if (await store.saveBrandingSettings(previous?.etag, value)) return mergeBranding(DEFAULT_BRANDING, value);
  }
  return null;
}

module.exports = { parseBrandingUpdate, loadBranding, loadBootstrapBranding, updateBranding };

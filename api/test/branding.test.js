'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { signSessionToken } = require('../src/lib/auth');
const { MemoryStore, AzureStorageStore, resetStoreForTest } = require('../src/lib/store');
const { loadBranding, parseBrandingUpdate, updateBranding } = require('../src/lib/branding');
const { handleBrandingSettings } = require('../src/functions/branding');
const { handleMe } = require('../src/functions/auth');
const { indexedTable } = require('./helpers/indexed-table');

const defaults = {
  brand: { en: 'Manifest', zh: '妄想成真', subtitle: '画饼输入，现实输出' },
  roles: {
    chief: { en: 'Chief', zh: '赛博智囊' },
    lead: { en: 'Lead', zh: '赛博灯神' },
    builder: { en: 'Builder', zh: '赛博牛马' },
    reviewer: { en: 'Reviewer', zh: '审校员' },
  },
};

test('branding accepts trimmed bilingual plain text but rejects invalid shapes, lengths and unsafe characters', () => {
  const en = 'A'.repeat(48);
  assert.deepEqual(parseBrandingUpdate({ brand: { en: ` ${en} `, subtitle: ' ' }, roles: { chief: { zh: ' A & B ' } } }),
    { patch: { brand: { en, subtitle: '' }, roles: { chief: { zh: 'A & B' } } } });
  for (const value of [null, [], { brand: null }, { roles: [] }, { roles: { worker: { en: 'Builder' } } },
    { brand: { unknown: 'extra' } }, JSON.parse('{"__proto__":{"x":"y"}}'), { brand: { en: 42 } },
    { brand: { en: ' ' } }, { brand: { en: `${en}A` } }, { brand: { subtitle: 'a'.repeat(101) } },
    { roles: { lead: { zh: 'a'.repeat(33) } } }, { brand: { subtitle: '<b>unsafe</b>' } },
    { brand: { en: 'new\nline' } }, { brand: { en: 'fake\u202etitle' } },
    { reset: 'true' }, { reset: true, brand: {} }]) {
    assert.throws(() => parseBrandingUpdate(value), TypeError);
  }
});

function azureFixture() {
  const { table, metrics } = indexedTable();
  const makeStore = () => Object.assign(Object.create(AzureStorageStore.prototype), {
    _ensureInit: async () => {}, sessionsTable: table,
  });
  return { store: makeStore(), peer: makeStore(), metrics };
}

for (const [name, fixture] of [
  ['MemoryStore', () => { const store = new MemoryStore(); return { store, peer: store }; }],
  ['AzureStorageStore', azureFixture],
]) {
  test(`${name}: default fallback, concurrent partial updates and persisted reset`, async () => {
    const { store, peer, metrics } = fixture();
    const initial = await loadBranding(store);
    assert.deepEqual(initial, defaults);
    initial.roles.chief.en = 'not persisted';
    const update = (target, body) => updateBranding(target, parseBrandingUpdate(body));
    await Promise.all([
      update(store, { brand: { en: ' Atlas ', subtitle: '' }, roles: { reviewer: { en: 'Auditor' } } }),
      update(peer, { roles: { reviewer: { zh: '验收人' } } }),
    ]);
    assert.deepEqual(await loadBranding(peer), {
      brand: { ...defaults.brand, en: 'Atlas', subtitle: '' },
      roles: { ...defaults.roles, reviewer: { en: 'Auditor', zh: '验收人' } },
    });
    await Promise.all([
      update(store, { roles: { builder: { en: 'Implementer' } } }),
      update(peer, { roles: { builder: { zh: '施工员' } } }),
    ]);
    assert.deepEqual((await loadBranding(store)).roles.builder, { en: 'Implementer', zh: '施工员' });
    assert.deepEqual(await update(peer, { reset: true }), defaults);
    assert.deepEqual(await loadBranding(store), defaults);
    if (metrics) {
      assert.ok(metrics.reads.every(([pk, rk]) => pk === 'maintenance' && rk === 'branding'));
      assert.equal(metrics.queries.length, 0, 'branding uses a point read in the existing table');
    }
  });
}

test('branding settings use member authentication, owner-only writes, and a public login projection', async (t) => {
  const env = {
    HUB_SESSION_SECRET: 'test-only-branding-session-secret',
    HUB_MEMBERS_JSON: JSON.stringify(['owner', 'family', 'kid'].map(role => ({ role, memberId: role }))),
  };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => previous === undefined ? delete process.env[key] : process.env[key] = previous);
  }
  const store = new MemoryStore();
  resetStoreForTest(store);
  t.after(() => resetStoreForTest());

  const req = (method, member, json) => ({
    method, headers: member ? { cookie: `hub_session=${signSessionToken(member)}` } : {}, json,
  });
  const body = { brand: { zh: '星图' }, roles: { lead: { en: 'Guide' } } };
  assert.equal((await handleBrandingSettings(req('GET'))).status, 401);
  assert.equal((await handleBrandingSettings(req('PATCH'))).status, 401);
  for (const role of ['family', 'kid']) {
    assert.equal((await handleBrandingSettings(req('PATCH', role, () => body))).status, 403);
    assert.equal((await handleBrandingSettings(req('PATCH', role, () => ({ reset: true })))).status, 403);
  }
  assert.equal((await handleBrandingSettings(req('PATCH', 'owner', () => { throw new SyntaxError(); }))).status, 400);
  assert.equal((await handleBrandingSettings(req('PATCH', 'owner', () => ({ brand: { en: '<b>x</b>' } })))).status, 400);
  assert.deepEqual((await handleBrandingSettings(req('GET', 'family'))).jsonBody.branding, defaults);

  const changed = await handleBrandingSettings(req('PATCH', 'owner', () => body));
  assert.equal(changed.status, 200);
  const read = await handleBrandingSettings(req('GET', 'kid'));
  assert.equal(read.headers['Cache-Control'], 'no-store');
  assert.deepEqual(read.jsonBody.branding, changed.jsonBody.branding);
  assert.deepEqual((await handleMe(req('GET', 'family'))).jsonBody.branding, read.jsonBody.branding);
  assert.deepEqual((await handleMe(req('GET'))).jsonBody.branding, { brand: { ...defaults.brand, zh: '星图' } });
  assert.deepEqual((await handleBrandingSettings(req('PATCH', 'owner', () => ({ reset: true })))).jsonBody.branding, defaults);

  t.mock.method(store, 'getBrandingSettings', () => { throw new Error('storage unavailable'); });
  await assert.rejects(handleBrandingSettings(req('GET', 'owner')), /storage unavailable/);
  const warnings = [];
  const me = await handleMe(req('GET', 'owner'), { warn: (...args) => warnings.push(args) });
  assert.equal(me.jsonBody.authenticated, true);
  assert.equal(me.jsonBody.branding, undefined);
  assert.equal(warnings.length, 1);
});

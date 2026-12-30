import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  readCopilotAccountsSnapshot,
  resolveCopilotAccountContext,
  sanitizeCopilotAccountLogin,
} from '../src/copilotAccounts.mjs';

test('readCopilotAccountsSnapshot parses JSONC config and deduplicates accounts without leaking tokens', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-accts-read-'));
  try {
    fs.writeFileSync(path.join(dir, 'config.json'), [
      '// User settings comment',
      '{',
      '  "lastLoggedInUser": { "host": "https://github.com", "login": "cloga" },',
      '  "loggedInUsers": [',
      '    { "host": "https://github.com", "login": "lochen_microsoft", "oauth_token": "secret" },',
      '    { "host": "https://github.com", "login": "cloga" },',
      '    { "host": "https://github.com", "login": "bad/login" }',
      '  ]',
      '}',
    ].join('\n'), 'utf8');
    const snap = readCopilotAccountsSnapshot({ configDir: dir });
    assert.equal(snap.activeAccount, 'cloga');
    assert.deepEqual(snap.accounts, [
      { login: 'lochen_microsoft', host: 'https://github.com' },
      { login: 'cloga', host: 'https://github.com' },
    ]);
    assert.equal(sanitizeCopilotAccountLogin('@lochen_microsoft'), 'lochen_microsoft');
    assert.equal(sanitizeCopilotAccountLogin('../escape'), '');
    assert.equal(sanitizeCopilotAccountLogin('.'), '');
    assert.equal(sanitizeCopilotAccountLogin('..'), '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveCopilotAccountContext isolates COPILOT_HOME only when requestedAccount differs from active CLI user', () => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-accts-base-'));
  const profileRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-accts-prof-'));
  try {
    fs.mkdirSync(path.join(baseDir, 'session-state'), { recursive: true });
    fs.writeFileSync(path.join(baseDir, 'settings.json'), '{"theme":"dark"}', 'utf8');
    fs.writeFileSync(path.join(baseDir, 'config.json'), JSON.stringify({
      lastLoggedInUser: { host: 'https://github.com', login: 'cloga' },
      loggedInUsers: [
        { host: 'https://github.com', login: 'lochen_microsoft' },
        { host: 'https://github.com', login: 'cloga' },
      ],
      trustedFolders: ['C:\\repo'],
    }), 'utf8');

    const same = resolveCopilotAccountContext({ requestedAccount: 'cloga', configDir: baseDir, profileRoot });
    assert.equal(same.account, 'cloga');
    assert.equal(same.isolated, false);

    const switched = resolveCopilotAccountContext({
      requestedAccount: 'lochen_microsoft',
      configDir: baseDir,
      profileRoot,
    });
    assert.equal(switched.account, 'lochen_microsoft');
    assert.equal(switched.isolated, true);
    const written = JSON.parse(fs.readFileSync(path.join(switched.configDir, 'config.json'), 'utf8'));
    assert.deepEqual(written.lastLoggedInUser, { host: 'https://github.com', login: 'lochen_microsoft' });
    assert.deepEqual(written.trustedFolders, ['C:\\repo']);
    assert.equal(fs.existsSync(path.join(switched.configDir, 'session-state')), true);

    const unknown = resolveCopilotAccountContext({
      requestedAccount: 'nonexistent_user',
      configDir: baseDir,
      profileRoot,
    });
    assert.equal(unknown.account, 'cloga');
    assert.equal(unknown.isolated, false);
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
    fs.rmSync(profileRoot, { recursive: true, force: true });
  }
});

test('resolveCopilotAccountContext skips rewriting JSONC config when target already matches and cleans up .tmp on Windows lock errors (#1340)', () => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-accts-base-'));
  const profileRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-accts-prof-'));
  try {
    fs.writeFileSync(path.join(baseDir, 'config.json'), JSON.stringify({
      lastLoggedInUser: { host: 'https://github.com', login: 'cloga' },
      loggedInUsers: [
        { host: 'https://github.com', login: 'lochen_microsoft' },
        { host: 'https://github.com', login: 'cloga' },
      ],
    }), 'utf8');

    const profileDir = path.join(profileRoot, 'lochen_microsoft');
    fs.mkdirSync(profileDir, { recursive: true });
    const managedJsonc = [
      '// User settings belong in settings.json.',
      '// This file is managed automatically.',
      JSON.stringify({
        firstLaunchAt: '2026-05-30T14:34:28.651Z',
        lastLoggedInUser: { host: 'https://github.com', login: 'lochen_microsoft' },
        loggedInUsers: [
          { host: 'https://github.com', login: 'lochen_microsoft' },
          { host: 'https://github.com', login: 'cloga' },
        ],
      }, null, 2),
    ].join('\n');
    const cfgPath = path.join(profileDir, 'config.json');
    fs.writeFileSync(cfgPath, managedJsonc, 'utf8');

    // 1. Semantic match with CLI comments & runtime keys -> ZERO writes / renames
    let writes = 0;
    let renames = 0;
    const spyFs = {
      ...fs,
      writeFileSync: (...args) => { writes += 1; return fs.writeFileSync(...args); },
      renameSync: (...args) => { renames += 1; return fs.renameSync(...args); },
    };
    const res = resolveCopilotAccountContext({
      requestedAccount: 'lochen_microsoft',
      configDir: baseDir,
      profileRoot,
      fsImpl: spyFs,
    });
    assert.equal(res.isolated, true);
    assert.equal(writes, 0, 'must not rewrite config.json when target account already matches');
    assert.equal(renames, 0);
    assert.equal(fs.readFileSync(cfgPath, 'utf8'), managedJsonc);

    // 2. Drifted config (pointing to cloga) with transient EPERM on first rename succeeds on retry with zero leftover .tmp
    fs.writeFileSync(cfgPath, JSON.stringify({
      lastLoggedInUser: { host: 'https://github.com', login: 'cloga' },
      loggedInUsers: [{ host: 'https://github.com', login: 'lochen_microsoft' }],
    }), 'utf8');
    let renameAttempts = 0;
    const flakyFs = {
      ...fs,
      renameSync: (from, to) => {
        renameAttempts += 1;
        if (renameAttempts === 1) throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
        return fs.renameSync(from, to);
      },
    };
    resolveCopilotAccountContext({
      requestedAccount: 'lochen_microsoft',
      configDir: baseDir,
      profileRoot,
      fsImpl: flakyFs,
    });
    assert.equal(renameAttempts, 2);
    assert.equal(JSON.parse(fs.readFileSync(cfgPath, 'utf8')).lastLoggedInUser.login, 'lochen_microsoft');
    assert.deepEqual(fs.readdirSync(profileDir).filter((f) => f.endsWith('.tmp')), []);

    // 3. Persistent EBUSY while config still points to wrong account -> fails closed AND unlinks .tmp file
    fs.writeFileSync(cfgPath, JSON.stringify({
      lastLoggedInUser: { host: 'https://github.com', login: 'cloga' },
      loggedInUsers: [{ host: 'https://github.com', login: 'lochen_microsoft' }],
    }), 'utf8');
    const lockedFs = {
      ...fs,
      renameSync: () => { throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' }); },
    };
    assert.throws(() => resolveCopilotAccountContext({
      requestedAccount: 'lochen_microsoft',
      configDir: baseDir,
      profileRoot,
      fsImpl: lockedFs,
    }), { code: 'EBUSY' });
    assert.deepEqual(fs.readdirSync(profileDir).filter((f) => f.endsWith('.tmp')), [], 'must clean up temp file on lock failure');
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
    fs.rmSync(profileRoot, { recursive: true, force: true });
  }
});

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

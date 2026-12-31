import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { fetchFreshPackRef, formatCapabilityPackSyncError, inspectCapabilityPackDir, isSameCanonicalPath, matchesEffectiveSshUrl, syncSingleCapabilityPack } from '../../shared/capabilityPacks.mjs';
import { resolveGitExecutable } from '../../shared/gitExec.mjs';

function fixture(t) {
  const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'capability-packs-'));
  t.after(() => fs.rmSync(workspaceDir, { recursive: true, force: true }));
  const pack = { id: 'pack', repo: 'owner/pack' };
  const baseDir = path.join(workspaceDir, '.hub-capabilities');
  const packDir = path.join(baseDir, pack.id);
  const source = path.join(workspaceDir, 'source');
  const git = (args, cwd = workspaceDir, env) => execFileSync(resolveGitExecutable(), args, {
    cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
  git(['init', '--initial-branch=main', source]);
  fs.writeFileSync(path.join(source, 'AGENTS.md'), 'fixture\n');
  git(['add', 'AGENTS.md'], source);
  git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'fixture'], source);
  const commit = git(['rev-parse', '--short', 'HEAD'], source).trim();
  fs.mkdirSync(baseDir);

  const calls = [];
  function sync(onGit = () => {}, options = {}) {
    return syncSingleCapabilityPack({
      workspaceDir, homeDir: workspaceDir, pack,
      execGh: async () => assert.fail('unexpected gh probe'),
      ...options,
      execGit: async (args, { cwd, env }) => {
        calls.push(args);
        assert.ok(fs.statSync(cwd).isDirectory(), 'Git must run in an existing directory');
        const result = onGit(args, env);
        if (result !== undefined) return result;
        if (args[0] === 'clone') {
          assert.ok(fs.existsSync(path.join(baseDir, 'pack.hub-sync.lock')));
          assert.equal(fs.existsSync(packDir), false, 'clone destination must be clean');
          return git([...args.slice(0, -2), pathToFileURL(source).href, packDir], cwd);
        }
        return git(args, cwd, env);
      },
    });
  }
  return { baseDir, packDir, calls, commit, git, sync, workspaceDir };
}

function setTestEnv(t, values) {
  for (const [key, value] of Object.entries(values)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
}

test('real SSH fallback refuses a Git URL rewrite back to HTTPS', async (t) => {
  const { workspaceDir } = fixture(t);
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(req.url);
    res.writeHead(503).end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  setTestEnv(t, {
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: `url.${endpoint}/primary/.insteadOf`,
    GIT_CONFIG_VALUE_0: 'https://github.com/',
    GIT_CONFIG_KEY_1: `url.${endpoint}/rewritten/owner/pack.git.insteadOf`,
    GIT_CONFIG_VALUE_1: 'git@github.com:owner/pack.git',
    GIT_CONFIG_GLOBAL: path.join(workspaceDir, 'no-global-config'),
    GIT_CONFIG_NOSYSTEM: '1',
  });
  const result = await syncSingleCapabilityPack({
    workspaceDir, homeDir: workspaceDir, pack: { id: 'pack', repo: 'owner/pack' },
  });
  assert.equal(result.errorCode, 'ssh_config');
  assert.equal(result.staleCache, false);
  assert.ok(requests.some((url) => url.startsWith('/primary/')));
  assert.ok(requests.every((url) => url.startsWith('/primary/')));
});

test('fresh SSH fallback rejects a rewrite scoped to the destination Git directory', async (t) => {
  const { workspaceDir, baseDir, packDir, git } = fixture(t);
  let httpsRequests = 0;
  let unexpectedSshConnections = 0;
  const server = createServer((_req, res) => {
    httpsRequests++;
    res.writeHead(503).end();
  });
  const sshServer = createTcpServer((socket) => {
    unexpectedSshConnections++;
    socket.destroy();
  });
  for (const listener of [server, sshServer]) {
    await new Promise((resolve) => listener.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => listener.close(resolve)));
  }
  const port = server.address().port;
  const config = path.join(workspaceDir, 'gitconfig');
  const included = path.join(workspaceDir, 'destination.gitconfig');
  const requested = 'git@github.com:owner/pack.git';
  const rewritten = `ssh://git@127.0.0.1:${sshServer.address().port}/owner/pack.git`;
  git(['config', '--file', included, `url.${rewritten}.insteadOf`, requested]);
  git(['config', '--file', config, `includeIf.gitdir:${path.join(packDir, '.git').replaceAll('\\', '/')}.path`, included]);
  setTestEnv(t, {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `url.http://127.0.0.1:${port}/primary/.insteadOf`,
    GIT_CONFIG_VALUE_0: 'https://github.com/',
    GIT_CONFIG_GLOBAL: config,
    GIT_CONFIG_NOSYSTEM: '1',
  });
  const effective = () => git(['ls-remote', '--get-url', '--', requested], fs.existsSync(packDir) ? packDir : baseDir).trim();
  assert.equal(effective(), requested);
  git(['init', packDir]);
  assert.equal(effective(), rewritten);
  fs.rmSync(packDir, { recursive: true });

  const result = await syncSingleCapabilityPack({
    workspaceDir, homeDir: workspaceDir, pack: { id: 'pack', repo: 'owner/pack' },
  });
  assert.equal(result.errorCode, 'ssh_config');
  assert.equal(result.staleCache, false);
  assert.ok(httpsRequests > 0);
  assert.equal(unexpectedSshConnections, 0);

  git(['init', packDir]);
  const originArgs = ['ls-remote', '--get-url', '--', requested];
  fs.writeFileSync(included, '');
  assert.equal(matchesEffectiveSshUrl(git(originArgs, packDir), requested), true);
  git(['config', '--file', included, `url.${requested} .insteadOf`, requested]);
  const whitespaceRewrite = git(originArgs, packDir);
  assert.match(whitespaceRewrite, / \r?\n$/);
  assert.equal(matchesEffectiveSshUrl(whitespaceRewrite, requested), false);
});

test('fresh shallow fetch preserves clone branch-before-tag selection and exact refs', async (t) => {
  const { workspaceDir, packDir, git } = fixture(t);
  const source = path.join(workspaceDir, 'source');
  const tag = git(['rev-parse', 'HEAD'], source).trim();
  git(['tag', 'release'], source);
  git(['tag', 'tag-only'], source);
  git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-m', 'branch tip'], source);
  const branch = git(['rev-parse', 'HEAD'], source).trim();
  git(['branch', 'release'], source);
  git(['init', packDir]);
  git(['remote', 'add', 'origin', pathToFileURL(source).href], packDir);

  for (const [ref, expected] of [['release', branch], ['tag-only', tag], ['refs/tags/release', tag], [tag, tag]]) {
    const calls = [];
    await fetchFreshPackRef(async (args) => {
      calls.push(args);
      return git(args, packDir);
    }, ref);
    assert.equal(git(['rev-parse', 'FETCH_HEAD'], packDir).trim(), expected, ref);
    assert.ok(calls.every((args) => args[1] === '--depth' && args[2] === '1'));
    if (ref === 'release') assert.deepEqual(calls.map((args) => args.at(-1)), ['refs/heads/release']);
  }
});

test('real HEAD discovery respects Git ownership and does not borrow an enclosing HEAD', async (t) => {
  const { packDir, commit, git, sync } = fixture(t);
  git(['init']);
  git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-m', 'outer']);
  fs.mkdirSync(path.join(packDir, '.git'), { recursive: true });
  assert.equal((await inspectCapabilityPackDir(packDir)).commit, '');
  fs.rmSync(packDir, { recursive: true });
  assert.equal((await sync()).status, 'synced');
  await t.test('rejects a cache Git considers dubiously owned', async (t) => {
    setTestEnv(t, {
      GIT_TEST_ASSUME_DIFFERENT_OWNER: '1',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'safe.directory',
      GIT_CONFIG_VALUE_0: '',
    });
    assert.throws(() => git(['rev-parse', '--show-toplevel'], packDir), { stderr: /detected dubious ownership/ });
    assert.equal((await inspectCapabilityPackDir(packDir)).commit, '');
  });
  await t.test('ignores inherited repository-selection overrides', async (t) => {
    setTestEnv(t, { GIT_DIR: path.resolve(packDir, '..', '..', '.git') });
    assert.equal((await inspectCapabilityPackDir(packDir)).commit, commit);
  });
});

test('an unborn cache is rebuilt even with matching fresh metadata; valid HEAD then hits TTL', async (t) => {
  const { baseDir, packDir, calls, commit, git, sync } = fixture(t);
  git(['init', '--initial-branch=main', packDir]);
  fs.writeFileSync(path.join(packDir, '.git', 'FETCH_HEAD'), '');
  fs.writeFileSync(path.join(baseDir, 'pack.hub-sync-meta.json'), JSON.stringify({
    repo: 'owner/pack', ref: 'main', syncedAtMs: 100,
  }));
  const result = await sync(undefined, { nowMs: 101 });
  assert.equal(result.status, 'synced', result.error);
  assert.equal(result.commit, commit);
  assert.deepEqual(result.instructionFiles, ['AGENTS.md']);
  assert.equal(calls.filter(([command]) => command === 'clone').length, 1);
  calls.length = 0;
  assert.equal((await sync(undefined, { nowMs: 102 })).status, 'cached');
  assert.deepEqual(calls.map(([command]) => command), ['rev-parse']);
});

test('failed HTTPS and SSH from an empty cache never surface partial content as stale', async (t) => {
  const { packDir, calls, git, sync } = fixture(t);
  // Empty .git must not borrow HEAD from an enclosing workspace repository.
  git(['init']);
  git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-m', 'outer']);
  fs.mkdirSync(path.join(packDir, '.git'), { recursive: true });
  const result = await sync(([command]) => {
    if (command !== 'clone') return;
    fs.mkdirSync(path.join(packDir, '.git'), { recursive: true });
    fs.writeFileSync(path.join(packDir, 'AGENTS.md'), 'partial fixture');
    throw new Error('Recv failure: Connection was reset');
  });
  assert.equal(result.status, 'degraded');
  assert.equal(result.errorCode, 'network');
  assert.equal(result.staleCache, false);
  assert.equal(result.commit, '');
  assert.deepEqual(result.instructionFiles, []);
  assert.equal(calls.filter(([command]) => command === 'clone').length, 2);
});

test('local fetch or checkout damage on a valid cache gets one clean clone, without looping', async (t) => {
  for (const [step, failure, cloneFails] of [
    ['fetch', 'fatal: bad object refs/heads/main', false],
    ['fetch', "error: cannot lock ref 'refs/remotes/origin/main': unable to resolve reference 'refs/remotes/origin/main': reference broken", false],
    ['checkout', 'fatal: invalid reference: FETCH_HEAD', false],
    ['checkout', 'fatal: Unable to create .git/index.lock: File exists.', true],
  ]) {
    const { calls, commit, sync } = fixture(t);
    assert.equal((await sync()).status, 'synced');
    calls.length = 0;
    const result = await sync(([command]) => {
      if (command === step || (cloneFails && command === 'clone')) throw new Error(failure);
      if (command === 'fetch') return '';
    }, { ttlMs: 0 });
    assert.equal(result.status, cloneFails ? 'degraded' : 'synced', result.error);
    assert.equal(result.staleCache, false);
    assert.equal(result.commit, cloneFails ? '' : commit);
    assert.equal(calls.filter(([command]) => command === 'clone').length, 1);
    if (cloneFails) assert.equal(result.errorCode, 'cache_corrupt');
  }
});

test('a malformed cache-local Git config is rebuilt without using its fresh metadata', async (t) => {
  const { packDir, workspaceDir, commit, calls, sync } = fixture(t);
  assert.equal((await sync()).status, 'synced');
  const externalError = await sync(([command]) => {
    if (command === 'rev-parse') throw new Error(`fatal: bad config line 1 in file ${path.join(workspaceDir, 'corrupt-global-config')}`);
  });
  assert.equal(externalError.errorCode, 'sync_failed');
  assert.ok(fs.existsSync(path.join(packDir, 'AGENTS.md')), 'unrelated Git config errors must not remove the cache');
  fs.writeFileSync(path.join(packDir, '.git', 'config'), '[invalid\n');
  calls.length = 0;
  const result = await sync();
  assert.equal(result.status, 'synced', result.error);
  assert.equal(result.commit, commit);
  assert.equal(calls.filter(([command]) => command === 'clone').length, 1);
});

test('checkout failures never return a partially written worktree as stale', async (t) => {
  const { packDir, sync } = fixture(t);
  assert.equal((await sync()).status, 'synced');
  const remove = fs.rmSync;
  let blocked = true;
  t.mock.method(fs, 'rmSync', (target, options) => {
    if (blocked && target === packDir) throw Object.assign(new Error('file locked'), { code: 'EPERM' });
    return remove(target, options);
  });

  const failed = await sync(([command]) => {
    if (command === 'fetch') return '';
    if (command === 'checkout') {
      fs.writeFileSync(path.join(packDir, 'AGENTS.md'), 'partially replaced');
      throw new Error('error: unable to unlink old AGENTS.md: Invalid argument');
    }
  }, { ttlMs: 0 });
  assert.equal(failed.status, 'degraded');
  assert.equal(failed.staleCache, false);
  assert.deepEqual(failed.instructionFiles, []);
  blocked = false;
  assert.equal((await sync()).status, 'synced', 'the failed checkout must not hit the previous TTL');
});

test('checkout does not start when the completion marker cannot be removed', async (t) => {
  const { baseDir, packDir, calls, sync } = fixture(t);
  assert.equal((await sync()).status, 'synced');
  const instructionFile = path.join(packDir, 'AGENTS.md');
  const originalContents = fs.readFileSync(instructionFile);
  calls.length = 0;
  const remove = fs.rmSync;
  t.mock.method(fs, 'rmSync', (target, options) => {
    if (target === path.join(baseDir, '@sync-complete', 'pack')) {
      throw Object.assign(new Error('file locked'), { code: 'EPERM' });
    }
    return remove(target, options);
  });
  const failed = await sync(([command]) => {
    if (command === 'fetch') return '';
    if (command === 'checkout') fs.writeFileSync(instructionFile, 'partially replaced');
  }, { ttlMs: 0 });
  assert.equal(failed.errorCode, 'local_io');
  assert.equal(failed.staleCache, true);
  assert.deepEqual(fs.readFileSync(instructionFile), originalContents);
  assert.ok(!calls.some(([command]) => command === 'checkout'));
});

test('unreadable metadata cannot make an incomplete checkout reusable', async (t) => {
  const { baseDir, packDir, calls, sync } = fixture(t);
  assert.equal((await sync()).status, 'synced');
  const read = fs.readFileSync;
  const remove = fs.rmSync;
  const denied = () => Object.assign(new Error('file locked'), { code: 'EPERM' });
  t.mock.method(fs, 'readFileSync', (target, ...args) => {
    if (target === path.join(baseDir, 'pack.hub-sync-meta.json')) throw denied();
    return read(target, ...args);
  });
  t.mock.method(fs, 'rmSync', (target, options) => {
    if (target === packDir) throw denied();
    return remove(target, options);
  });
  const failed = await sync(([command]) => {
    if (command === 'fetch') return '';
    if (command === 'checkout') {
      fs.writeFileSync(path.join(packDir, 'AGENTS.md'), 'partially replaced');
      throw denied();
    }
  }, { ttlMs: 0 });
  assert.equal(failed.staleCache, false);

  calls.length = 0;
  const retried = await sync(([command]) => {
    if (command === 'fetch') throw new Error('Connection timed out');
  });
  assert.equal(retried.status, 'degraded');
  assert.equal(retried.staleCache, false);
  assert.deepEqual(retried.instructionFiles, []);
  assert.deepEqual(calls, [], 'a partial checkout must be removed before any Git command');
});

test('an HTTP/2 curl 92 failure falls back to SSH', async (t) => {
  const { calls, sync } = fixture(t);
  const result = await sync((args) => {
    if (args[0] === 'clone' && args.at(-2).startsWith('https:')) {
      throw new Error('error: RPC failed; curl 92 HTTP/2 stream 5 was not closed cleanly: CANCEL (err 8)');
    }
  });
  assert.equal(result.status, 'synced', result.error);
  assert.deepEqual(calls.filter(([command]) => command === 'clone').map((args) => args.at(-2)), [
    'https://github.com/owner/pack.git', 'git@github.com:owner/pack.git',
  ]);
  assert.match(formatCapabilityPackSyncError(new Error('HTTP/2 stream was not closed cleanly')), /\[network\]/);
});

test('a completed checkout remains reusable when writing fresh TTL metadata fails', async (t) => {
  const { baseDir, git, packDir, commit, sync } = fixture(t);
  assert.equal((await sync(undefined, { nowMs: 100 })).status, 'synced');
  const write = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (target, ...args) => {
    if (target === path.join(baseDir, 'pack.hub-sync-meta.json')) {
      throw Object.assign(new Error('fixture private path'), { code: 'EPERM', errno: -1 });
    }
    return write(target, ...args);
  });
  const warn = t.mock.method(console, 'warn', () => {});
  const synced = await sync(([command]) => {
    if (command === 'fetch') {
      git(['fetch', '--depth', '1', '.', 'HEAD'], packDir);
      return '';
    }
  }, { nowMs: 101, ttlMs: 0 });
  assert.equal(synced.status, 'synced', synced.error);
  assert.equal(synced.commit, commit);
  assert.equal(warn.mock.callCount(), 1);
  assert.doesNotMatch(warn.mock.calls[0].arguments.join(' '), /fixture private path/);
  const offline = await sync(([command]) => {
    if (command === 'fetch') throw new Error('Connection refused');
  }, { nowMs: 102 });
  assert.equal(offline.status, 'degraded', 'previous TTL metadata must not match the new checkout');
  assert.equal(offline.staleCache, true);
  assert.equal(offline.commit, commit);
});

test('HTTPS subprocess timeout tries SSH, but a local Git timeout does not', async (t) => {
  const { calls, sync } = fixture(t);
  const timeout = () => Object.assign(new Error('deadline exceeded'), { killed: true });
  const result = await sync((args) => {
    if (args[0] === 'clone' && args.at(-2).startsWith('https:')) throw timeout();
  });
  assert.equal(result.status, 'synced', result.error);
  assert.equal(calls.filter(([command]) => command === 'clone').length, 2);
  calls.length = 0;
  const localFailure = await sync(([command]) => {
    if (command === 'remote') throw timeout();
  }, { ttlMs: 0 });
  assert.equal(localFailure.errorCode, 'timeout');
  assert.equal(localFailure.staleCache, true);
  assert.equal(calls.filter(([command]) => command === 'remote').length, 1);
});

test('HTTPS TLS failure falls back to strict SSH without using an unrelated gh profile', async (t) => {
  const { workspaceDir, calls, sync } = fixture(t);
  fs.mkdirSync(path.join(workspaceDir, '.web-agent-hub', 'gh-profiles', 'unrelated'), { recursive: true });
  const inheritedSshCommand = process.env.GIT_SSH_COMMAND;
  process.env.GIT_SSH_COMMAND = 'ssh -o BatchMode=no -o StrictHostKeyChecking=no';
  t.after(() => {
    if (inheritedSshCommand === undefined) delete process.env.GIT_SSH_COMMAND;
    else process.env.GIT_SSH_COMMAND = inheritedSshCommand;
  });
  const result = await sync((args, env) => {
    if (args[0] !== 'clone') return;
    assert.equal(env.GIT_TERMINAL_PROMPT, '0');
    if (args.at(-2).startsWith('https:')) {
      const config = Array.from({ length: Number(env.GIT_CONFIG_COUNT) }, (_, i) =>
        [env[`GIT_CONFIG_KEY_${i}`], env[`GIT_CONFIG_VALUE_${i}`]]);
      assert.deepEqual(config.filter(([key]) => key.toLowerCase() === 'credential.helper').at(-1), ['credential.helper', '']);
      throw new Error('schannel: TLS handshake failed');
    }
    assert.equal(args.at(-2), 'git@github.com:owner/pack.git');
    assert.equal(env.GIT_SSH_COMMAND, 'ssh -o BatchMode=yes -o StrictHostKeyChecking=yes');
  });
  assert.equal(result.status, 'synced', result.error);
  assert.equal(calls.filter(([command]) => command === 'clone').length, 2);
});

test('a dot-only pack id cannot make cleanup target the cache root or workspace', async (t) => {
  const { workspaceDir, packDir, sync } = fixture(t);
  const marker = path.join(workspaceDir, 'keep');
  fs.writeFileSync(marker, 'keep');
  const result = await sync(undefined, { pack: { id: '..', repo: 'owner/pack' } });
  assert.equal(result.status, 'synced', result.error);
  assert.ok(fs.existsSync(path.join(packDir, 'AGENTS.md')));
  assert.equal(fs.readFileSync(marker, 'utf8'), 'keep');
});

test('a valid pack id cannot collide with another pack completion marker', async (t) => {
  const { workspaceDir, baseDir, git, sync } = fixture(t);
  assert.equal((await sync()).status, 'synced');
  const anotherPack = await syncSingleCapabilityPack({
    workspaceDir, homeDir: workspaceDir, pack: { id: 'pack.hub-sync-complete', repo: 'owner/pack' },
    execGit: async (args, { cwd }) => {
      if (args[0] === 'clone') return git([...args.slice(0, -2), pathToFileURL(path.join(workspaceDir, 'source')).href, args.at(-1)], cwd);
      return git(args, cwd);
    },
  });
  assert.equal(anotherPack.status, 'synced', anotherPack.error);
  assert.ok(fs.existsSync(path.join(baseDir, 'pack.hub-sync-complete', 'AGENTS.md')));
  assert.equal((await sync()).status, 'cached');
});

test('network outages preserve a valid cache and Git errors disclose only fixed categories', async (t) => {
  const { commit, sync } = fixture(t);
  assert.equal((await sync()).status, 'synced');
  const result = await sync(([command]) => {
    if (command === 'fetch') throw new Error('Connection timed out');
  }, { ttlMs: 0 });
  assert.equal(result.status, 'degraded');
  assert.equal(result.errorCode, 'network');
  assert.equal(result.staleCache, true);
  assert.equal(result.commit, commit);

  for (const [code, messages] of [
    ['network', ['schannel error', 'TLS handshake failed', 'SSL error', 'OpenSSL error', 'LibreSSL error', 'Could not connect', 'Failed to connect', 'Connection timed out', 'Recv failure']],
    ['cache_corrupt', ['detected dubious ownership', 'object file is corrupt', 'not a git repository', 'invalid reference', 'bad object', 'Unable to create .git/index.lock']],
    ['ssh_host_key', ['Host key verification failed']],
    ['timeout', ['Operation timed out']],
  ]) {
    for (const message of messages) {
      const error = formatCapabilityPackSyncError(new Error(`${message}: /private/fixture-path`));
      assert.ok(error.includes(`[${code}]`), message);
      assert.doesNotMatch(error, /fixture-path/);
    }
  }
});

test('truncated or bad-signature .git/index is classified as corrupt and rebuilt under sync lock', async (t) => {
  const { workspaceDir, packDir, commit, git } = fixture(t);
  const remoteRoot = path.join(workspaceDir, 'remote');
  const remoteRepo = path.join(remoteRoot, 'owner', 'pack.git');
  fs.mkdirSync(path.dirname(remoteRepo), { recursive: true });
  git(['clone', '--bare', path.join(workspaceDir, 'source'), remoteRepo]);
  setTestEnv(t, {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `url.${pathToFileURL(remoteRoot).href}/.insteadOf`,
    GIT_CONFIG_VALUE_0: 'https://github.com/',
    GIT_CONFIG_GLOBAL: path.join(workspaceDir, 'no-global-config'),
    GIT_CONFIG_NOSYSTEM: '1',
  });
  const syncReal = (options = {}) => syncSingleCapabilityPack({
    workspaceDir, homeDir: workspaceDir, pack: { id: 'pack', repo: 'owner/pack' },
    execGh: async () => assert.fail('unexpected gh probe'),
    ...options,
  });

  const initial = await syncReal({ nowMs: 100 });
  assert.equal(initial.status, 'synced', initial.error);
  assert.equal(initial.commit, commit);

  const indexPath = path.join(packDir, '.git', 'index');
  fs.writeFileSync(indexPath, Buffer.from('DIRC'));
  assert.equal((await inspectCapabilityPackDir(packDir)).commit, '');
  const rebuiltTruncated = await syncReal({ nowMs: 101 });
  assert.equal(rebuiltTruncated.status, 'synced', rebuiltTruncated.error);
  assert.equal(rebuiltTruncated.staleCache, false);
  assert.equal(rebuiltTruncated.commit, commit);
  assert.deepEqual(rebuiltTruncated.instructionFiles, ['AGENTS.md']);
  assert.ok(fs.statSync(indexPath).size > 4);

  fs.writeFileSync(indexPath, Buffer.alloc(32, 0));
  assert.equal((await inspectCapabilityPackDir(packDir)).commit, '');
  const rebuiltBadSig = await syncReal({ nowMs: 102 });
  assert.equal(rebuiltBadSig.status, 'synced', rebuiltBadSig.error);
  assert.equal(rebuiltBadSig.commit, commit);

  for (const msg of ['fatal: .git/index: index file smaller than expected', 'error: bad signature 0x00000000', 'fatal: index file corrupt']) {
    assert.match(formatCapabilityPackSyncError(new Error(msg)), /\[cache_corrupt\]/, msg);
  }
});

test('skip-worktree or assume-unchanged cannot mask a deleted tracked file as cached or stale', async (t) => {
  const { workspaceDir, packDir, commit, git } = fixture(t);
  const remoteRoot = path.join(workspaceDir, 'remote');
  const remoteRepo = path.join(remoteRoot, 'owner', 'pack.git');
  fs.mkdirSync(path.dirname(remoteRepo), { recursive: true });
  git(['clone', '--bare', path.join(workspaceDir, 'source'), remoteRepo]);
  setTestEnv(t, {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `url.${pathToFileURL(remoteRoot).href}/.insteadOf`,
    GIT_CONFIG_VALUE_0: 'https://github.com/',
    GIT_CONFIG_GLOBAL: path.join(workspaceDir, 'no-global-config'),
    GIT_CONFIG_NOSYSTEM: '1',
  });
  const syncReal = (options = {}) => syncSingleCapabilityPack({
    workspaceDir, homeDir: workspaceDir, pack: { id: 'pack', repo: 'owner/pack' },
    execGh: async () => assert.fail('unexpected gh probe'),
    ...options,
  });

  assert.equal((await syncReal({ nowMs: 100 })).status, 'synced');
  git(['update-index', '--skip-worktree', 'AGENTS.md'], packDir);
  fs.unlinkSync(path.join(packDir, 'AGENTS.md'));
  assert.equal(git(['status', '--porcelain'], packDir).trim(), '', 'git status alone is blind to skip-worktree');
  assert.equal((await inspectCapabilityPackDir(packDir)).commit, '');

  const rebuilt = await syncReal({ nowMs: 101 });
  assert.equal(rebuilt.status, 'synced', rebuilt.error);
  assert.equal(rebuilt.staleCache, false);
  assert.deepEqual(rebuilt.instructionFiles, ['AGENTS.md']);
  assert.ok(fs.existsSync(path.join(packDir, 'AGENTS.md')));

  git(['update-index', '--assume-unchanged', 'AGENTS.md'], packDir);
  fs.unlinkSync(path.join(packDir, 'AGENTS.md'));
  assert.equal((await inspectCapabilityPackDir(packDir)).commit, '');

  const server = createServer((_req, res) => res.writeHead(503).end());
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  setTestEnv(t, {
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: `url.http://127.0.0.1:${server.address().port}/.insteadOf`,
    GIT_CONFIG_VALUE_0: 'https://github.com/',
    GIT_CONFIG_KEY_1: `url.http://127.0.0.1:${server.address().port}/ssh/.insteadOf`,
    GIT_CONFIG_VALUE_1: 'git@github.com:',
  });
  const degraded = await syncReal({ nowMs: 102, timeoutMs: 3000 });
  assert.equal(degraded.status, 'degraded');
  assert.equal(degraded.staleCache, false);
  assert.equal(degraded.commit, '');
  assert.deepEqual(degraded.instructionFiles, []);
});

test('HTTP status classification ignores URL host ports such as :503 when response is 403', () => {
  for (const [expected, message] of [
    ['authentication_or_not_found', "fatal: unable to access 'http://127.0.0.1:503/owner/pack.git/': The requested URL returned error: 403"],
    ['authentication_or_not_found', "fatal: unable to access 'https://proxy.example.test:503/owner/pack.git/': HTTP/1.1 403 Forbidden"],
    ['authentication_or_not_found', "fatal: unable to access 'http://127.0.0.1:503/owner/pack.git/': status code 401"],
    ['network', "fatal: unable to access 'http://127.0.0.1:403/owner/pack.git/': The requested URL returned error: 503"],
    ['network', 'error: RPC failed; HTTP 502 curl 22 The requested URL returned error: 502'],
  ]) {
    assert.match(formatCapabilityPackSyncError(new Error(message)), new RegExp(`\\[${expected}\\]`), message);
  }
});

test('isSameCanonicalPath normalizes Windows 8.3 short paths, drive casing, and slash styles', () => {
  const shortToLong = (p) => (p.includes('SHORT~1') ? p.replace('SHORT~1', 'longfolder') : p);
  const shortWinPath = path.win32.join('X:', 'Work', 'SHORT~1', 'Temp', 'pack');
  const longSlashPath = ['x:', 'Work', 'longfolder', 'Temp', 'pack'].join('/');
  const otherWinPath = path.win32.join('X:', 'Work', 'longfolder', 'Temp', 'other');
  assert.equal(
    isSameCanonicalPath(shortWinPath, longSlashPath, { platform: 'win32', realpath: shortToLong }),
    true,
  );
  assert.equal(
    isSameCanonicalPath(shortWinPath, otherWinPath, { platform: 'win32', realpath: shortToLong }),
    false,
  );
  assert.equal(
    isSameCanonicalPath('/tmp/Pack', '/tmp/pack', { platform: 'linux', realpath: (p) => p }),
    false,
  );
});

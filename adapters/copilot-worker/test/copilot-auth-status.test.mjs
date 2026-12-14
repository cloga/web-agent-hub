import assert from 'node:assert/strict';
import test from 'node:test';
import { probeCopilotAuth } from '../src/copilotAuthStatus.mjs';
import { isCopilotAuthError } from '../src/runner.mjs';

test('known Copilot session authentication failures do not look like transport failures', () => {
  assert.equal(isCopilotAuthError('This session is not signed in.'), true);
  assert.equal(isCopilotAuthError('No Copilot subscription found'), false);
});

test('authentication RPC requires a connected client and the probe stops it afterward', async () => {
  const calls = [];
  const status = await probeCopilotAuth(() => ({
    async start() { calls.push('start'); },
    async getAuthStatus() {
      if (calls.at(-1) !== 'start') throw new Error('Client not connected');
      calls.push('auth.getStatus');
      return { isAuthenticated: false };
    },
    async stop() { calls.push('stop'); },
  }));
  assert.equal(status, 'not_authenticated');
  assert.deepEqual(calls, ['start', 'auth.getStatus', 'stop']);
});

test('status uses only the fresh auth RPC and strips private response fields', async () => {
  const calls = [];
  const check = (status) => probeCopilotAuth(() => ({
    async start() { calls.push('start'); },
    async getAuthStatus() { calls.push('auth.getStatus'); return status; },
    async stop() { calls.push('stop'); },
  }));
  assert.equal(await check({ isAuthenticated: false, statusMessage: 'private detail' }), 'not_authenticated');
  assert.equal(await check({ isAuthenticated: true, authType: 'user', login: 'private login' }), 'reported_authenticated');
  assert.equal(await check({ isAuthenticated: true, authType: 'env' }), 'alternate_auth');
  assert.equal(await check({ isAuthenticated: 'true' }), 'indeterminate');
  assert.deepEqual(calls, Array.from({ length: 4 }, () => ['start', 'auth.getStatus', 'stop']).flat());
});

test('missing RPC, network failure and an aborted probe do not report recovery', async () => {
  assert.equal(await probeCopilotAuth(() => ({ stop() {} })), 'unsupported');
  assert.equal(await probeCopilotAuth(() => ({
    start() {},
    getAuthStatus() { throw new Error('private network error'); }, stop() {},
  })), 'indeterminate');
  let stopped = 0;
  const controller = new AbortController();
  const probe = probeCopilotAuth(() => ({
    start() { return new Promise(() => {}); },
    getAuthStatus() { assert.fail('RPC must not run when startup is cancelled'); },
    stop() { stopped++; },
  }), controller.signal);
  await Promise.resolve();
  controller.abort();
  assert.equal(await probe, 'indeterminate');
  assert.equal(stopped, 1);
});

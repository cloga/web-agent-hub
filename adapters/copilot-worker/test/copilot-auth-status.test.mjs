import assert from 'node:assert/strict';
import test from 'node:test';
import { probeCopilotAuth } from '../src/copilotAuthStatus.mjs';
import { isCopilotAuthError } from '../src/runner.mjs';

test('known Copilot session authentication failures do not look like transport failures', () => {
  assert.equal(isCopilotAuthError('This session is not signed in.'), true);
  assert.equal(isCopilotAuthError('No Copilot subscription found'), false);
});

test('status uses only the fresh auth RPC and strips private response fields', async () => {
  const calls = [];
  const check = (status) => probeCopilotAuth(() => ({
    async getAuthStatus() { calls.push('auth.getStatus'); return status; },
    async stop() { calls.push('stop'); },
  }));
  assert.equal(await check({ isAuthenticated: false, statusMessage: 'private detail' }), 'not_authenticated');
  assert.equal(await check({ isAuthenticated: true, authType: 'user', login: 'private login' }), 'reported_authenticated');
  assert.equal(await check({ isAuthenticated: true, authType: 'env' }), 'alternate_auth');
  assert.equal(await check({ isAuthenticated: 'true' }), 'indeterminate');
  assert.deepEqual(calls, ['auth.getStatus', 'stop', 'auth.getStatus', 'stop', 'auth.getStatus', 'stop', 'auth.getStatus', 'stop']);
});

test('missing RPC, network failure and an aborted probe do not report recovery', async () => {
  assert.equal(await probeCopilotAuth(() => ({ stop() {} })), 'unsupported');
  assert.equal(await probeCopilotAuth(() => ({
    getAuthStatus() { throw new Error('private network error'); }, stop() {},
  })), 'indeterminate');
  let stopped = 0;
  const controller = new AbortController();
  const probe = probeCopilotAuth(() => ({
    getAuthStatus() { return new Promise(() => {}); },
    stop() { stopped++; },
  }), controller.signal);
  controller.abort();
  assert.equal(await probe, 'indeterminate');
  assert.equal(stopped, 1);
});

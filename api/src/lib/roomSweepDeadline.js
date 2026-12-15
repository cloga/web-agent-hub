'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');

const sweepScope = new AsyncLocalStorage();

async function withRoomSweepDeadline(deadlineAtMs, action) {
  if (!Number.isFinite(deadlineAtMs)) return action();
  const controller = new AbortController();
  const abort = () => controller.abort(new DOMException('Room sweep deadline reached', 'TimeoutError'));
  const remainingMs = deadlineAtMs - Date.now();
  if (remainingMs <= 0) abort();
  const timer = remainingMs > 0 ? setTimeout(abort, remainingMs) : null;
  const scope = { signal: controller.signal, requests: new Set() };
  try {
    return await sweepScope.run(scope, action, scope.signal);
  } finally {
    // A fan-out may reject before its sibling requests finish aborting.
    await Promise.allSettled(scope.requests);
    if (timer !== null) clearTimeout(timer);
  }
}

function roomSweepSignal(signal) {
  const current = sweepScope.getStore()?.signal;
  return current && signal && signal !== current ? AbortSignal.any([current, signal]) : current || signal;
}

// Scope cancellation to SDK requests made by this sweep, including retries and nested store operations.
const roomSweepStorageOptions = {
  additionalPolicies: [{
    position: 'perCall',
    policy: {
      name: 'roomSweepDeadline',
      async sendRequest(request, next) {
        const scope = sweepScope.getStore();
        if (!scope) return next(request);
        const signal = roomSweepSignal(request.abortSignal);
        signal.throwIfAborted();
        request.abortSignal = signal;
        const pending = next(request);
        scope.requests.add(pending);
        try {
          return await pending;
        } finally {
          scope.requests.delete(pending);
        }
      },
    },
  }],
};

module.exports = { roomSweepSignal, withRoomSweepDeadline, roomSweepStorageOptions };

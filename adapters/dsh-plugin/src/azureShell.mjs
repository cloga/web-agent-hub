import { AsyncLocalStorage } from 'node:async_hooks';
import { azureChildEnvironment } from '../../shared/azureProcess.mjs';

const hookKey = Symbol.for('dsh-web-agent-hub.azure-shell');

export function installAzureShellScope(ctx) {
  const shell = ctx.get?.('shell') ?? ctx.shell;
  if (typeof shell?.resolve !== 'function') return null;
  let hook = shell[hookKey];
  if (!hook) {
    const original = shell.resolve;
    const previous = Object.getOwnPropertyDescriptor(shell, 'resolve');
    const scope = new AsyncLocalStorage();
    // Resolve runs inside the admitted tool call, before DSH hands the spec to any background job.
    function resolve(request) {
      const current = scope.getStore();
      const env = current ? azureChildEnvironment(current.configDir, request.env ?? {}, current) : null;
      return Reflect.apply(original, this, [env ? { ...request, env } : request]);
    }
    Object.defineProperty(shell, 'resolve', { configurable: true, writable: true, value: resolve });
    hook = { scope, users: 0 };
    Object.defineProperty(shell, hookKey, { configurable: true, value: hook });
    hook.restore = () => {
      if (Object.getOwnPropertyDescriptor(shell, 'resolve')?.value === resolve) {
        if (previous) Object.defineProperty(shell, 'resolve', previous);
        else delete shell.resolve;
      }
      delete shell[hookKey];
    };
  }
  hook.users++;
  let released = false;
  return {
    run(configDir, subscriptionId, next) { return hook.scope.run({ configDir, subscriptionId }, next); },
    dispose() {
      if (released) return;
      released = true;
      if (--hook.users === 0) hook.restore();
    },
  };
}

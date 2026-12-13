export function withAbortSignal(operation, signal) {
  if (!signal) return Promise.resolve().then(operation);
  signal.throwIfAborted();
  let onAbort;
  const cancelled = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  return Promise.race([
    Promise.resolve().then(() => {
      signal.throwIfAborted();
      return operation();
    }),
    cancelled,
  ]).finally(() => signal.removeEventListener('abort', onAbort));
}

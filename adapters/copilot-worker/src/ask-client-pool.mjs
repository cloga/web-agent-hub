import { withAbortSignal } from '../../shared/abortable.mjs';

export function createAskClientPool({ destroy, idleMs = 300_000, max = 3 }) {
  const entries = new Set();
  const waiters = new Set();
  let stopped = false;
  const notify = () => {
    for (const wake of waiters) wake();
    waiters.clear();
  };
  const retire = (entry) => {
    clearTimeout(entry.timer);
    entry.closing ??= Promise.resolve().then(() => destroy(entry.client)).finally(() => {
      entries.delete(entry);
      notify();
    });
    return entry.closing;
  };

  return {
    async acquire(key, create, signal) {
      while (true) {
        signal?.throwIfAborted();
        if (stopped) throw new Error('Super Master ask pool has stopped');
        const idle = [...entries].filter((entry) => !entry.busy && !entry.closing);
        const matching = idle.find((entry) => entry.key === key);
        let entry = matching;
        if (!entry && entries.size < max) {
          entry = { key, client: create() };
          entries.add(entry);
        }
        if (entry) {
          clearTimeout(entry.timer);
          entry.busy = true;
          return {
            client: entry.client,
            reused: Boolean(matching),
            async release(healthy) {
              if (!healthy || stopped || entry.invalidateOnRelease) return retire(entry);
              entry.busy = false;
              entry.timer = setTimeout(() => { void retire(entry); }, idleMs);
              entry.timer.unref();
              notify();
            },
          };
        }
        if (idle.length) {
          const retirement = retire(idle[0]);
          await withAbortSignal(() => retirement, signal);
        } else {
          let wake;
          const change = new Promise((resolve) => { wake = resolve; });
          waiters.add(wake);
          try {
            await withAbortSignal(() => change, signal);
          } finally {
            waiters.delete(wake);
          }
        }
      }
    },
    async invalidateIdle() {
      const idle = [];
      for (const entry of entries) {
        if (entry.closing) continue;
        if (entry.busy) entry.invalidateOnRelease = true;
        else idle.push(entry);
      }
      await Promise.all(idle.map(retire));
    },
    async stop() {
      stopped = true;
      notify();
      await Promise.all([...entries].map(retire));
    },
  };
}

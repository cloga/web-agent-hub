import { acquireLocalCiLock } from '../../lib/local-ci-lock.mjs';

const controller = new AbortController();
let finish;
const finished = new Promise((resolve) => { finish = resolve; });
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => { controller.abort(); finish(); });
}
process.on('message', (message) => {
  if (message === 'exit') process.exit(0);
  if (message === 'release') finish();
});
let lock;
try {
  lock = await acquireLocalCiLock({
    lockDir: process.argv[2] || undefined, pool: process.env.TEST_CI_POOL || undefined,
    pollMs: 20, logIntervalMs: 10000,
    staleMs: Number(process.env.TEST_STALE_MS) || undefined,
    signal: controller.signal,
    log: (text) => process.send({ type: 'log', text }),
  });
  process.send({ type: 'acquired' });
  await finished;
} catch (error) {
  if (!controller.signal.aborted) throw error;
} finally {
  lock?.release();
  process.disconnect();
}

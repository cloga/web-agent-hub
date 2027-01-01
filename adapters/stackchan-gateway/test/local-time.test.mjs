import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { renderStageJs } from '../src/stagePage.mjs';

for (const fallback of [false, true]) {
  test(`Stage clock rolls over at Shanghai midnight with ${fallback ? 'unavailable' : 'working'} Intl`, () => {
    let instant = Date.parse('2026-12-31T15:59:59Z');
    class Clock extends Date {
      constructor(value = instant) { super(value); }
      getHours() { return this.getUTCHours(); }
      toLocaleDateString(locale, options) { return super.toLocaleDateString(locale, { timeZone: 'UTC', ...options }); }
    }
    let tick;
    const nodes = [];
    const element = () => ({
      dataset: {}, classList: { add() {}, remove() {}, toggle() {} },
      addEventListener() {}, append() {}, appendChild() {},
    });
    runInNewContext(renderStageJs(), {
      Date: Clock, Intl: fallback ? { DateTimeFormat: class { constructor() { throw new RangeError('unsupported'); } } } : Intl,
      URLSearchParams, WebSocket: class { addEventListener() {} },
      window: { location: {}, addEventListener() {}, setInterval(fn, ms) { if (ms === 1000) tick = fn; } },
      document: { getElementById: element, createElement() { const node = element(); nodes.push(node); return node; } },
    });
    const clock = nodes.find(node => node.className === 'idle-clock');
    const date = nodes.find(node => node.className === 'idle-date');
    assert.equal(clock.textContent, '23:59:59');
    instant += 1000;
    tick();
    assert.equal(clock.textContent, '00:00:00');
    assert.equal(date.textContent, '2027年1月1日星期五');
  });
}

test('Ubuntu installer writes Shanghai defaults and preserves explicit and saved timezone overrides', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'stage-install-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const bash = process.platform === 'win32'
    ? join(process.env.ProgramW6432 || process.env.ProgramFiles, 'Git', 'bin', 'bash.exe') : 'bash';
  const script = fileURLToPath(new URL('../scripts/install-ubuntu-systemd.sh', import.meta.url));
  assert.doesNotMatch(readFileSync(script, 'utf8'), /\r/);
  const install = (TZ = '', STACKCHAN_TIMEZONE = '') => {
    execFileSync(bash, ['-c', 'HOME="$PWD"; systemctl() { :; }; source "$1" --lan-ip stage.example.test --device-id test', 'bash', script], {
      cwd, env: { ...process.env, TZ, STACKCHAN_TIMEZONE, USER: 'test' }, timeout: 15_000,
    });
    const content = readFileSync(join(cwd, '.web-agent-hub', 'stackchan-gateway.env'), 'utf8');
    return content.split(/\r?\n/).filter(line => /^(TZ|STACKCHAN_TIMEZONE)=/.test(line)).sort();
  };
  assert.deepEqual(install(), ['STACKCHAN_TIMEZONE=Asia/Shanghai', 'TZ=Asia/Shanghai']);
  const overrides = ['STACKCHAN_TIMEZONE=Asia/Tokyo', 'TZ=Europe/Paris'];
  assert.deepEqual(install('Europe/Paris', 'Asia/Tokyo'), overrides);
  assert.deepEqual(install(), overrides);
});

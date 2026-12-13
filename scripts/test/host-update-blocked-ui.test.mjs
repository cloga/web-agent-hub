import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const app = fs.readFileSync(new URL('../../web/app.js', import.meta.url), 'utf8');

function exerciseHostUpdates() {
  const element = () => {
    const classes = new Set();
    return {
      dataset: {},
      classList: {
        add: (name) => classes.add(name),
        remove: (name) => classes.delete(name),
        contains: (name) => classes.has(name),
        toggle: (name, value) => (value ? classes.add(name) : classes.delete(name)),
      },
    };
  };
  const els = { hostUpdateBanner: element(), hostUpdateText: element(), devicesBtn: element() };
  const state = { hosts: [], dismissedHostUpdates: new Set() };
  const context = vm.createContext({ els, state, toggleSidebar() {} });
  const start = app.indexOf('  function renderDevicesUpdateBadge()');
  const banner = app.indexOf('  function renderHostUpdateBanner(host)');
  const end = app.indexOf('\n  }', banner);
  assert.ok(start >= 0 && banner > start && end > banner);
  vm.runInContext(app.slice(start, end + 4), context);
  return { ...context, els, state };
}

test('same-version update blockers are visible, dismissible, and counted separately from upgrades', () => {
  const { renderHostUpdateBanner, renderDevicesUpdateBadge, hostUpdateMenuItem, els, state } = exerciseHostUpdates();
  const host = { hostId: 'worker', updateAvailable: false, controlPlane: { autoUpdateEnabled: true },
    updateStatus: { lastResult: 'skipped', lastError: 'dirty-worktree' } };
  const banner = els.hostUpdateBanner;
  renderHostUpdateBanner(host);
  assert.equal(banner.classList.contains('hidden'), false);
  assert.equal(banner.classList.contains('is-auto-update'), false);
  assert.equal(banner.classList.contains('is-update-blocked'), true);
  assert.match(els.hostUpdateText.textContent, /自动更新受阻.*未提交改动/);
  assert.equal(banner.dataset.dismissKey, 'blocked:worker:dirty-worktree');
  state.dismissedHostUpdates.add(banner.dataset.dismissKey);
  renderHostUpdateBanner(host);
  assert.equal(banner.classList.contains('hidden'), true);
  assert.equal(hostUpdateMenuItem(host).label, '查看自动更新受阻原因');
  hostUpdateMenuItem(host).onSelect();
  assert.equal(banner.classList.contains('hidden'), false);

  renderHostUpdateBanner({ ...host,
    updateStatus: { lastResult: 'up-to-date', lastCheckedAt: '2026-01-02T03:04:04Z' },
    controlPlane: { autoUpdateEnabled: true, updateLastResult: 'rolled-back', updateLastCheckedAt: '2026-01-02T03:04:05Z' } });
  assert.equal(banner.classList.contains('is-auto-update'), false);
  assert.match(els.hostUpdateText.textContent, /新版本已回滚/);
  renderHostUpdateBanner({ ...host,
    updateStatus: { lastResult: 'invalid-newer', lastCheckedAt: '2026-01-02T03:04:06Z' },
    controlPlane: { updateLastResult: 'error', updateLastCheckedAt: '2026-01-02T03:04:05Z' } });
  assert.match(els.hostUpdateText.textContent, /更新检查或安装出错/);

  const busy = { ...host, updateStatus: null,
    controlPlane: { autoUpdateBlocked: true, updateLastResult: 'skipped', updateLastError: 'active-turns' } };
  renderHostUpdateBanner(busy);
  assert.equal(banner.classList.contains('hidden'), true);
  for (const reason of ['active-turns', 'busy-or-stopped']) {
    renderHostUpdateBanner({ ...busy, controlPlane: { autoUpdateBlocked: true, updateLastError: reason } });
    assert.equal(banner.classList.contains('hidden'), true);
  }
  state.hosts = [busy, host, { ...busy, hostId: 'upgrade', updateAvailable: true }];
  renderDevicesUpdateBadge();
  assert.match(els.devicesBtn.title, /1 个宿主机节点可更新.*1 个宿主机节点自动更新受阻/);
  assert.equal(els.devicesBtn.classList.contains('has-update-blocked'), true);
  state.hosts = [{ ...host, updateAvailable: true }];
  renderDevicesUpdateBadge();
  assert.match(els.devicesBtn.title, /1 个宿主机节点自动更新受阻/);
  assert.equal(els.devicesBtn.classList.contains('has-update-blocked'), true);
  state.hosts = [busy];
  renderDevicesUpdateBadge();
  assert.equal(els.devicesBtn.classList.contains('has-update'), false);
});

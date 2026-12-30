import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  UPGRADE_STAGES,
  UPGRADE_OUTCOMES,
  classifyUpgradeError,
  createUpgradeHealthTracker,
} from '../src/upgradeHealth.mjs';
import { buildUpdateStatusSnapshot } from '../src/hubDeviceSync.mjs';

test('stackchan standalone upgradeHealth tracker supports full staged lifecycle, EACCES blocked, rollback restored, and restart handoff', (t) => {
  assert.ok(UPGRADE_STAGES.includes('stage'));
  assert.ok(UPGRADE_STAGES.includes('drain'));
  assert.ok(UPGRADE_STAGES.includes('apply'));
  assert.ok(UPGRADE_STAGES.includes('handoff'));
  assert.ok(UPGRADE_STAGES.includes('activate'));
  assert.ok(UPGRADE_STAGES.includes('health'));
  assert.ok(UPGRADE_STAGES.includes('register'));
  assert.ok(UPGRADE_STAGES.includes('commit'));
  assert.ok(UPGRADE_OUTCOMES.includes('blocked'));
  assert.ok(UPGRADE_OUTCOMES.includes('restored'));
  assert.ok(UPGRADE_OUTCOMES.includes('committed'));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wah-sc-upgrade-health-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const statePath = path.join(tmpDir, 'upgrade-health.json');

  const tracker = createUpgradeHealthTracker({ statePath });
  const attemptId = tracker.beginAttempt({ fromVersion: '0.3.1', toVersion: '0.3.2', trigger: 'automatic' });
  tracker.recordStage('download', 'succeeded');
  tracker.recordStage('verify', 'succeeded');
  tracker.recordStage('stage', 'succeeded');
  tracker.recordStage('health', 'succeeded');
  tracker.recordStage('drain', 'succeeded');
  tracker.recordStage('activate', 'succeeded');
  tracker.recordStage('handoff', 'in_progress');
  assert.equal(tracker.getSnapshot().committedAt, null);

  // Reload across restart
  const resumed = createUpgradeHealthTracker({ statePath });
  assert.equal(resumed.getSnapshot().attemptId, attemptId);
  resumed.recordStage('register', 'succeeded');
  resumed.recordStage('commit', 'committed');
  assert.equal(resumed.getSnapshot().outcome, 'committed');
  assert.ok(resumed.getSnapshot().committedAt);

  // Permission & HTTP manifest error classification
  assert.deepEqual(classifyUpgradeError({ code: 'EACCES' }), { outcome: 'blocked', errorCode: 'EACCES' });
  assert.deepEqual(classifyUpgradeError({ code: 'EPERM' }), { outcome: 'blocked', errorCode: 'EPERM' });
  assert.deepEqual(classifyUpgradeError(new Error('Manifest fetch failed with HTTP 503')), { outcome: 'failed', errorCode: 'HTTP_ERROR' });

  // Rollback restored preserves attemptId and prior history (P1 #2)
  const rb = createUpgradeHealthTracker({ statePath: path.join(tmpDir, 'rb.json') });
  const rbAttemptId = rb.beginAttempt({ fromVersion: '0.3.1', toVersion: '0.3.2', toSha: 'b'.repeat(64) });
  rb.recordError('apply', Object.assign(new Error('EACCES'), { code: 'EACCES' }));
  rb.recordRollback({ stage: 'apply', errorCode: 'EACCES', restoredVersion: '0.3.1' });
  const rbSnap = rb.getSnapshot();
  assert.equal(rbSnap.attemptId, rbAttemptId, 'rollback must keep same attemptId');
  assert.equal(rbSnap.toVersion, '0.3.2');
  assert.equal(rbSnap.outcome, 'restored');
  assert.equal(rbSnap.errorCode, 'EACCES');
  assert.equal(rbSnap.committedAt, null);
  assert.ok(rbSnap.restoredAt);

  // hubDeviceSync.buildUpdateStatusSnapshot preserves sanitized upgradeHealth (P1 #3)
  const synced = buildUpdateStatusSnapshot({
    state: 'updated',
    currentSha: 'c'.repeat(64),
    upgradeHealth: { ...resumed.getSnapshot(), secretField: 'drop-me' },
  });
  assert.equal(synced.upgradeHealth.stage, 'commit');
  assert.equal(synced.upgradeHealth.outcome, 'committed');
  assert.equal(synced.upgradeHealth.secretField, undefined);
});

import handover from '../api/src/lib/workOrderHandover.js';

const [checkoutPath, worktreePath, roomId, workOrderId, reviewedHeadSha, baselineRef, ...extra] = process.argv.slice(2);
if (!reviewedHeadSha || extra.length) {
  console.error('Usage: node scripts/push-work-order-checkpoint.mjs <locked-checkout> <worktree> <roomId> <workOrderId> <reviewedHeadSha> [baselineRef]');
  process.exitCode = 2;
} else {
  const result = handover.pushMilestoneWipCheckpoint({ checkoutPath, worktreePath, roomId, workOrderId, reviewedHeadSha, baselineRef });
  console.log(JSON.stringify(result));
  if (!result.ok) process.exitCode = 1;
}

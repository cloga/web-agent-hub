# Member delivery goals (Refs #31, #124)

- verified_at: 2026-12-14
- recheck_trigger: A second consumer needs dispatch authority, an acceptance source other than the isolated verifier is proposed, or partition scans stop meeting cadence needs.
- related_assets: `api/src/lib/deliveryPlans.js`, `api/test/super-master-delivery-plans.test.js`

## Verified references

- [Kubernetes controllers](https://kubernetes.io/docs/concepts/architecture/controller/) distinguish desired state from observed state; reconciliation does not prove execution. Reuses the model in [missed handoffs](2026-12-14-missed-handoffs.md).
- [Azure Scheduler-Agent-Supervisor](https://learn.microsoft.com/en-us/azure/architecture/patterns/scheduler-agent-supervisor) reconciles persisted progress and requires idempotence when recovery overlaps. Here recovery is metadata-only, not a compensating execution.
- [Azure Table Update Entity](https://learn.microsoft.com/en-us/rest/api/storageservices/update-entity2) uses `If-Match` to make replacements conditional; [same-partition transactions](https://learn.microsoft.com/en-us/rest/api/storageservices/performing-entity-group-transactions) atomically create an ownership row and update the goal. The existing Sessions table suffices.

## API and executable guardrails

- `PUT /api/super-master/delivery-plans/{planId}` registers a goal for the signed-in member, who remains responsible. Supply `title` and one to 12 `steps` with `stepId`, `dependsOn` (step IDs), and UTC ISO `nextCheckAt`. Duplicate definitions replay; conflicting definitions or invalid graphs are rejected. `GET` reads by the same member and ID.
- `PUT .../{planId}/steps/{stepId}/binding` takes `roomId`, `workOrderId`, `deliveryKey` (`batchAttempt:deliveryAppendCount` in the existing verifier), and `expectedRevision`. One goal step owns an original order's lineage across the member's goals. Reserving it and binding the step are atomic; a conflict leaves the losing step unchanged. Exact retries replay, and the same step can bind a persisted continuation. The ledger records pointers, not private text or auth/budget copies. Source permissions are rechecked, including for archived sessions.
- The isolated verifier's claim freezes the execution/turn generation, including across claim retries. It stores the verdict and receipt atomically. Once the dependencies are durably accepted, a work-order CAS consumes the bound receipt for one goal step, ordered against stop or replacement. The goal CAS can replay that claim after an interrupted write. Ordinary completion, historical rows without a receipt, and CI/PR/deploy metadata do not authorize advancement.
- The [existing authenticated heartbeat cadence](../../api/README-proactive.md) (or the timer on runtimes that support it) checks at most eight due goals per member per sweep. An authorized host can drive this scan even with no visible Super Master session; the existing session gate for proactive actions remains. The durable cursor rotates across due rows. Overdue steps record `attentionSince` only; no model, dispatch, or budget reset is needed.

## Deferred

Serial/manual verdicts without the isolated binding remain visible on their original work orders but do not advance this ledger. #49 cross-source recovery and its shared retry/cooldown policy, #98 phase two and GitHub writeback, and #122/#123 append/ACK are untouched. The ledger makes no merge or deployment claim.

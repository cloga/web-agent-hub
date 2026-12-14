# Work-order Lead Triage

- verified_at: 2026-12-13
- recheck_trigger: changing the work-order store, pending-turn durability, or human escalation policy
- related_assets: `api/src/lib/humanBoundaryGate.js`, `api/src/lib/leadTriage.js`, Decision Inbox

[Azure Table design patterns](https://docs.azure.cn/en-us/storage/tables/table-storage-design-patterns)
describe the limits of partition-scoped writes. Reuse the work-order conditional
mutation to claim each round and the existing pending-turn queue with a stable
turn ID. An uncertain dispatch must never create a new round. Queue delivery
does not count as an investigation: both exhaustion aliases require structured
results bound to the completed lead turns, not verifier-supplied claims.
An online original host vetoes an all-offline verdict even when its heartbeat
omits the repository workspace. Previously recorded legacy human decisions,
including escalated `reworkFailed` records without a tier, remain readable. A
missing result closes without an actionable card or active badge. When the
original owner still has access, the current main session receives one hidden,
durably queued handback per triage attempt. Its tool scope is the bound order
and validated continuations only; it grants no human approval. Ownerless or
revoked orders do not dispatch. The existing sweep retries newly recorded
handbacks after a busy runner or expired lease; legacy incomplete orders
remain scan-only. The proactive scan reports overdue, unsent handbacks
read-only, not as human decisions.

[AutoGen termination conditions](https://microsoft.github.io/autogen/stable/user-guide/agentchat-user-guide/tutorial/termination.html)
separate failure events from termination policy. Here the ledger owns a two-round
budget across turns; failing verification or trying a different host does not
reset that budget. A recovery request can reassign only the current order,
using the existing same-repository continuation, dispatch, and ACL gates, with
one atomic reservation on the source order for both manual and automatic
continuations, including cross-room dispatch. The destination row is create-only.
Retries reuse its frozen session and turn IDs; a stored acknowledgement prevents
redelivery. Timeout recovery follows the reserved child across rooms after
durable delivery instead of generating another continuation.
Before delivery and host queue claim, recheck the caller's and original
creator's access to the frozen source and replacement nodes and workspaces.
Keep the internal queue and human decision projection separate.

The regression tests enforce the allowlist, directory proof, replay/concurrency
ownership and the absence of an action card for internal triage. An external
orchestrator, new table, and generic failure-to-alert fallback are out of scope.

## Appends after acceptance

An append binds to its target execution session and has its own turn, receipt and result; it does not
replace the original node outcome. The prior `acceptedDelivery` retains the
verifier's evidence, head and precheck while a new delivery is pending. A
successful append requires fresh acceptance, covering every pending append in
the delivery. A failed append after acceptance
remains visible and can be retried with a new append request; it does not
redispatch the accepted work. Failures before acceptance still follow existing
triage and recovery rules. A verifier verdict is not a PR or deployment
receipt: report open, merged and deployed separately only when independently
confirmed. Previous approval is not carried forward to a new delivery.

Following the [Azure Retry pattern](https://learn.microsoft.com/en-us/azure/architecture/patterns/retry),
the first terminal receipt is insert-only. The existing sweep can apply it
after a process interruption without starting the turn again, including legacy
receipts committed before the queue was cleared. An unreadable receipt defers
only its work order. A serial turn is not pollable until its binding is durable,
and pending rework still requires access to the frozen target workspace. A serial verdict
must match the current delivery and issuing session and arrive before its
deadline; a late or repeated verdict cannot spend the rejection budget. Only
the still-bound rejection can start one serial rework append.

### 2026-12-14: Receipt tails and same-order recovery

Recheck if receipt storage or the bounded handback protocol changes. The
[Google SRE alerting guidance](https://sre.google/sre-book/monitoring-distributed-systems/)
reserves alerts for actionable human problems; [Azure Retry](https://learn.microsoft.com/en-us/azure/architecture/patterns/retry)
requires bounded, idempotent recovery. The 2400-character ledger preview is
not proof. The current verifier may read the redacted tail of a matching
receipt through non-compact `get_task_status`; list, packet and alert payloads
do not carry the tail. Display compaction does not change receipt identity.
Missing or unsafe-to-redact evidence remains in flight without spending a
triage or rework attempt. It does not suppress an established human boundary.
Restored evidence can start one fresh isolated run for that delivery. Two
unsuccessful triage rounds do not establish human exhaustion while the ledger
still supports a live, authorized same-order append in the frozen workspace.
Reuse one readonly handback, fenced by its live turn, and independently verify
the resulting delivery even if a follow-up append was already queued.
If recovery stops between reserving and queuing the append, the existing
sweep resumes the same turn after rechecking authorization or settles it
under the normal offline grace policy.
The synthetic `114:` regressions exercise binding, privacy and replay; no new
retry service or automatic authorization is added.

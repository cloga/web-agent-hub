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

### Sweep and lease recovery (2026-12-14)

Following [Azure Retry](https://learn.microsoft.com/en-us/azure/architecture/patterns/retry),
the sweep attempts each order or expired room once per pass: a failed item is
logged with redaction, and the next scheduled pass can retry against durable
state. Do not retry potentially side-effecting callbacks in the current pass.
Use the existing
[Azure Table `If-Match` mutation](https://learn.microsoft.com/en-us/rest/api/storageservices/update-entity2)
to fence the triage attempt and lease expiry. Verify live ownership again after
ACL checks and before dispatch, and require it in the delivery/close mutation.
Replacement workers reuse the same child and turn IDs. `group-chat.test.js`
injects a fixed write failure before two expired rooms; `lead-triage.test.js`
checks takeover without stale authorization or receipt writes. Pending records
also use conditional writes ordered by lease expiry, and polling exposes a
fenced record only once its generation is adopted by a durable delivery receipt.
`session-outbox.test.js` delays an Azure ETag write across takeover and checks
that neither the winner's pending record nor its overflow Blob can be replaced.

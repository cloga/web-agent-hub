# Work-Order Structured Handover Snapshot (Phase 1)

Refs #167, #133.

## Purpose

When a long-running work order is interrupted by a host restart or reassigned across hosts via `continuationOf`, relying only on raw conversation transcripts causes context rot and cold-start rework. Phase 1 introduces a bounded, strictly whitelisted `handoverSnapshot` ledger contract, an authenticated HTTP checkpoint endpoint, fail-closed milestone WIP push safety checks, and automatic `<untrusted_handover_snapshot>` prompt injection.

## Ledger Contract (`workOrder.handoverSnapshot`)

- **Optional & backward-compatible**: Legacy work orders without `handoverSnapshot` remain valid across `MemoryStore` and `AzureStorageStore` (including `fitWorkOrderRecordToBudget` and Blob-overflow `buildWorkOrderListSummary` projections).
- **Hard size limit**: Serialized JSON MUST be `<= 4,096` UTF-8 bytes (`Buffer.byteLength(JSON.stringify(snapshot), 'utf8') <= 4096`). Payloads at `4,097` bytes (including multi-byte CJK/emoji characters where UTF-16 `.length < 4096`) are rejected.
- **Strict field whitelist**:
  - Content fields: `branch`, `headSha`, `touchedFiles`, `completedCriteria`, `remainingCriteria`, `failedApproaches` (string or `{ approach, reason }`), `nextStep`.
  - Controlled metadata fields: `revision`, `updatedAt`, `milestone`, `verifiedRemoteSha`, `verifiedRemoteAt`, `updatedByHostId`, `updatedByMemberId`, `eventId`.
  - Unknown fields are rejected (`unknown_handover_field`).
- **Fail-closed sensitive data & raw log rejection**:
  - Rejects absolute/UNC/home paths, system usernames/domain accounts/emails, internal hostnames (`.corp`/`.internal`/`.local`/`.lan`/etc.) and private RFC1918 IPs, credentials/tokens/PEM keys/signed URLs, sensitive file paths (`.env`, `local.settings.json`, `*.key`/`*.pem`, etc.), stack traces, raw multi-line logs, unified diffs, and multi-turn conversation transcripts.
  - Any rejected update is NOT persisted and NOT injected; the last valid `handoverSnapshot` is preserved, and a non-sensitive diagnostic summary is recorded in `handoverSnapshotLastRejection` (`at`, `code`, `reason`, optional `field`/`bytes`).
- **Monotonic & idempotent checkpoints**:
  - Duplicate deliveries (matching `eventId` with identical content & revision, or identical revision + content) return `200` with `idempotent: true, unchanged: true` without advancing `revision`. Reusing an `eventId` with different content or oversized payload fails closed (`409 duplicate_event_conflict` / `400 snapshot_exceeds_byte_budget`).
  - A bounded ring buffer (`handoverSnapshotSeenEventIds`, last 32 IDs) rejects delayed retries of superseded `eventId`s (`409 stale_snapshot_event`) so late retries cannot roll back `headSha`.
  - Stale `revision`, conflicting same-revision updates, older `updatedAt`, `expectedRevision` mismatches, failed pushes, cross-branch switches on the same work order, or unconfirmed `verifiedRemoteSha` return `409` and preserve the newer valid checkpoint.
  - Authenticated write paths strictly enforce actor attribution (`updatedByHostId` / `updatedByMemberId` cannot be spoofed) and revoke disabled `AgentNode` hosts regardless of whether the token came from `HUB_HOST_TOKENS_JSON` or storage.

## Authenticated HTTP Endpoint

- `GET /api/sessions/{sessionId}/work-orders/{workOrderId}/handover`
  - Accessible to authorized members, assigned execution hosts, and the Super Master host for that room. A different host can read the immediate predecessor via `?forWorkOrderId=<childId>` only with a bound, dispatched child turn and current creator, lineage and workspace access. Queued or pending-dispatch replacements cannot authorize reads.
  - Returns `hasSnapshot`, `handoverSnapshot`, `lastRejection`, `latestVerification`, and the bounded `injectionBlock` (`<= 4,096` UTF-8 bytes).
- `PUT` / `POST /api/sessions/{sessionId}/work-orders/{workOrderId}/handover`
  - Writable only by authorized members or hosts assigned to the target work order.
  - Rejects writes on stopped, cancelled, or superseded work orders (`409 work_order_closed`).
  - Rejects Git branch/commit checkpoints on read-only work orders (`400 readonly_order_cannot_publish_git_checkpoint`).
  - Verifies Git checkpoints against the exact branch tip in the bound GitHub repository, using the existing scoped read credential when configured. Caller-supplied `verifiedRemoteSha` or `pushStatus` is not proof. Ref lookup failure leaves the prior checkpoint intact. Older non-reserved branch receipts remain readable but cannot advance on that branch.

## Explicit continuation after `stop_task` (2026-12-16)

An authorized `dispatch_task` with `continuationOf` can replace a stopped work order without restarting it. The caller and original creator must still have access to the source and replacement routes. The replacement retains the original repository, acceptance criteria, delivery contract, execution-mode ceiling, and pivot lineage, including when it queues behind dependencies. Host delivery rechecks the route, and stopping the replacement fences its own pending delivery.

Each continuation may add rework criteria, but must retain every inherited criterion after whitespace normalization. The verdict binds the complete continuation DoD, while budget and pivot accounting still belong to the root. Ledger tampering continues to suspend side effects pending audit.

Automatic host-restart, lead-triage, and timeout continuation still reject a stopped source with `409 CONTINUATION_SOURCE_STOPPED`. A competing replacement returns `409 CONTINUATION_IN_PROGRESS` or `CONTINUATION_SUPERSEDED`; revoked route access returns `403 FORBIDDEN`.

An isolated verifier exit or timeout without a verdict can lower that host's routing priority for ten minutes. A healthy restart or a newer recorded verdict clears the cooldown; a Hub rejection does not trigger it. If every eligible host is cooling down, the Hub can still route to an isolated verifier. Offline, unhealthy, unauthenticated, or otherwise ineligible hosts remain excluded; failed routing records host IDs and fixed reason codes rather than raw errors.

## Milestone WIP Push

At `implementation_complete`, `local_tests_passed`, or `critic_returned`, use this only for commits already reviewed and explicitly allowed to publish under the work order's existing permissions. It works the same from DSH and Copilot on the execution host:

1. Use the reserved branch `wip/<first 32 hex characters of SHA-256(roomId + "/" + workOrderId)>` in a linked worktree of the locked checkout. Fetch the authorized baseline first. Review the entire range, including changes in earlier commits; leave unrelated files, staged changes and merge commits out of the WIP.
2. From a Hub source checkout run `node scripts/push-work-order-checkpoint.mjs <locked-checkout> <worktree> <roomId> <workOrderId> <reviewedHeadSha> [baselineRef]` (`baselineRef` defaults to `main`). This checks worktree identity, branch ownership, reviewed SHA, changed paths, and high-confidence credentials. It pushes only the pinned SHA to the reserved ref on `origin`, without force, tags or submodule pushes. It verifies the destination ref before returning a receipt and does not change checkout branches, indexes or files.
3. Only on `ok: true`, send the receipt's `branch`, `headSha`, `verifiedRemoteSha` and `verifiedRemoteAt` with the milestone and sanitized progress fields to the handover endpoint. Send a stable `eventId` and the `checkpoint.expectedRevision` read from the ledger (zero for a new snapshot). On a conflict, reread the ledger before sending any new update. WIP checkpoints are recovery state only, not delivery, verification, or merge approval.

## Automatic Prompt Injection

- **Wrapper & escaping**: Injected content is wrapped in `<untrusted_handover_snapshot trust="untrusted_data" ...>...</untrusted_handover_snapshot>`. Every dynamic field (both `handoverSnapshot` and bounded latest `verificationHistory`) is XML-escaped (`<` → `\u003c`, `>` → `\u003e`) so embedded closing tags cannot break out or forge instructions.
- **Hard context budget**: The entire rendered block including opening and closing tags is strictly `<= 4,096` UTF-8 bytes, sliced cleanly at Unicode code-point boundaries.
- **Missing or unsafe snapshots**: When no snapshot exists, the block explicitly reports `snapshotStatus: missing` and supplies only the bounded latest `verificationHistory` summary. If a stored snapshot fails safety validation on read, injection fails closed (`snapshotStatus: omitted`).
- **Entry points wired in Phase 1**:
  - Same-host restart gates the resume instruction alone. The shared append builder adds the order's handover as untrusted evidence only after the execution route is authorized.
  - `api/src/functions/workOrders.js` passes the immediate, ACL-checked predecessor to the shared dispatch prompt for manual, dependency-queued and automatic `continuationOf` orders, including room retries and cross-host restart recovery. The block is generated at dispatch, not copied into the replacement ledger prompt. Handover tags in task prose are escaped and cannot substitute for the real block. Unsafe verification evidence is withheld while safe fields such as the verdict are retained.
- Phase 2 shutdown and crash-time extraction is not part of milestone publication.

## Running append recovery

The room sweep replays a stored append receipt before resending anything. Without a receipt, it can resume the same append in its original execution session after 90 seconds if a complete, fresh heartbeat confirms the host restarted after dispatch or still does not list the turn. Host-reported activity, a live session queue entry or pending delivery, and a draining or incompletely reported host prevent replay. Heartbeat queue reconciliation can retire a stale queue entry without marking the append failed.

An append checks the requester's access to the owner room and the bound execution workspace before recording dispatch intent. If dispatch rejects the new, undelivered append after an authorization change, the Hub removes that append and restores its previous delivery and verification state without overwriting newer work. When rollback vacates an idle execution slot, it promotes the first queued successor in the same mutation and resumes dispatch under the successor's own authorization. A later append cannot overtake one whose dispatch is still pending. A promoted append with incomplete dispatch is retried using its original append and turn IDs; a room sweep can retry if the pending write was interrupted. If a previously accepted append loses authorization, settlement records the failure and advances the queue.

An authorized host poll or ACK that wins before withdrawal keeps the append in the delivery ledger. Heartbeat recovery can inspect the pending turn without marking it delivered, and a poll with a stale binding neither delivers nor acknowledges it. The Hub retires withdrawn reservations as unsent; a retry of the same verifier rework turn uses a newer fence without replaying a genuinely acknowledged turn.

Orphan recovery after confirmed dispatch preserves the append ID and requester but uses a new turn ID per attempt. It rechecks the requester's access to both the owner room and the execution workspace before sending or returning a pending turn; a read-only watch cannot authorize delivery. Concurrent sweeps share one dispatch registration, and an interrupted ledger write does not cause an active or already-enqueued attempt to be resent. The resume prompt asks the runner to check for existing commits, PRs and test evidence before making changes. After two unsuccessful recoveries, the append is marked failed and the next queued append is promoted.

Hot resume and receipt settlement (including promotion of the next queued append) advance the sweep generation. Inconclusive and SLA recovery records from the previous generation no longer apply, and the same sweep tick does not probe or compensate against the old append state.

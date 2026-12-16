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
  - Accessible to authorized members (passing `canMemberAccessSession` + `canAccessWorkOrderTargets`), assigned execution hosts, the Super Master host for that room, or an execution host assigned to a non-stopped direct `continuationOf` child work order (`?forWorkOrderId=<childId>`).
  - Returns `hasSnapshot`, `handoverSnapshot`, `lastRejection`, `latestVerification`, and the bounded `injectionBlock` (`<= 4,096` UTF-8 bytes).
- `PUT` / `POST /api/sessions/{sessionId}/work-orders/{workOrderId}/handover`
  - Writable only by authorized members or hosts assigned to the target work order.
  - Rejects writes on stopped, cancelled, or superseded work orders (`409 work_order_closed`).
  - Rejects Git branch/commit checkpoints on read-only work orders (`400 readonly_order_cannot_publish_git_checkpoint`).
  - Supports optional remote GitHub ref verification (`verifyGitHubRemoteBranchSha` when `HUB_HANDOVER_VERIFY_GITHUB_REMOTE=1` or an injected `verifyRemoteCommit` verifier).

## Explicit continuation after `stop_task` (2026-12-16)

An authorized `dispatch_task` with `continuationOf` can replace a stopped work order without restarting it. The caller and original creator must still have access to the source and replacement routes. The replacement retains the original repository, acceptance criteria, delivery contract, execution-mode ceiling, and pivot lineage, including when it queues behind dependencies. Host delivery rechecks the route, and stopping the replacement fences its own pending delivery.

Automatic host-restart, lead-triage, and timeout continuation still reject a stopped source with `409 CONTINUATION_SOURCE_STOPPED`. A competing replacement returns `409 CONTINUATION_IN_PROGRESS` or `CONTINUATION_SUPERSEDED`; revoked route access returns `403 FORBIDDEN`.

## Milestone WIP Push Gate (`pushMilestoneWipCheckpoint`)

Before advancing `branch` / `headSha` at milestones (`implementation_complete`, `local_tests_passed`, `critic_returned`, `wip_checkpoint`):

1. Blocks force-push (`forcePush: true`) and protected/baseline branches (`main`, `master`, `HEAD`, `baselineRef`).
2. Requires the isolated worktree `HEAD` branch to match the declared isolated work-order branch.
3. Validates all committed changed file paths are safe repository-relative paths (blocking sensitive files) and scans added diff lines for high-confidence credentials.
4. Pushes only `HEAD:refs/heads/<branch>` without `--force`, then confirms via `git ls-remote <remote> refs/heads/<branch>` that the remote SHA equals local `HEAD` before returning `verifiedRemoteSha`.
5. Never modifies the primary target checkout or `main`. WIP checkpoints are recovery state only and never satisfy delivery or merge gates.

## Automatic Prompt Injection

- **Wrapper & escaping**: Injected content is wrapped in `<untrusted_handover_snapshot trust="untrusted_data" ...>...</untrusted_handover_snapshot>`. Every dynamic field (both `handoverSnapshot` and bounded latest `verificationHistory`) is XML-escaped (`<` → `\u003c`, `>` → `\u003e`) so embedded closing tags cannot break out or forge instructions.
- **Hard context budget**: The entire rendered block including opening and closing tags is strictly `<= 4,096` UTF-8 bytes, sliced cleanly at Unicode code-point boundaries.
- **Missing or unsafe snapshots**: When no snapshot exists, the block explicitly reports `snapshotStatus: missing` and supplies only the bounded latest `verificationHistory` summary. If a stored snapshot fails safety validation on read, injection fails closed (`snapshotStatus: omitted`).
- **Entry points wired in Phase 1**:
  - `api/src/lib/hostRestartRecovery.js`: both `buildHostRestartResumePrompt` (same-host hot resume) and `buildHostRestartReassignPrompt` (cross-host deterministic reassignment).
  - `api/src/lib/workOrders.js`: `buildWorkOrderPrompt` automatically injects `<untrusted_handover_snapshot>` for `continuationOf` work orders (accepting `continuationSource`, `workOrder.priorHandoverSnapshot`, or `workOrder.handoverSnapshot`, and deduplicating if the prompt already embeds `<untrusted_handover_snapshot>`).
- **Known follow-up seam**: Manual `POST /api/sessions/{sessionId}/work-orders` continuation creation in `api/src/functions/sessions.js` already copies `verificationHistory` from `continuationSource`; forwarding `priorHandoverSnapshot: continuationSource.handoverSnapshot` in `sessions.js` (or calling `resolveContinuationHandoverContext`) was intentionally deferred from this PR to keep parallel orchestration PRs conflict-free. Phase 2 will add zero-LLM graceful-shutdown / crash-restart extraction in host adapters.

## Running append recovery

The room sweep replays a stored append receipt before resending anything. Without a receipt, it can resume the same append in its original execution session after 90 seconds if a complete, fresh heartbeat confirms the host restarted after dispatch or still does not list the turn. Host-reported activity, a live session queue entry or pending delivery, and a draining or incompletely reported host prevent replay. Heartbeat queue reconciliation can retire a stale queue entry without marking the append failed.

An append records dispatch intent before delivery. A later append cannot overtake one whose dispatch is still pending. On predecessor completion, a promoted append with incomplete dispatch is retried using its original append and turn IDs; a room sweep can retry if the pending write was interrupted. If the original requester or execution route is no longer authorized, settlement records the failure and advances the queue.

Orphan recovery after confirmed dispatch preserves the append ID and requester but uses a new turn ID per attempt. It rechecks the requester's access to both the owner room and the execution workspace before sending or returning a pending turn; a read-only watch cannot authorize delivery. Concurrent sweeps share one dispatch registration, and an interrupted ledger write does not cause an active or already-enqueued attempt to be resent. The resume prompt asks the runner to check for existing commits, PRs and test evidence before making changes. After two unsuccessful recoveries, the append is marked failed and the next queued append is promoted.

Hot resume and receipt settlement (including promotion of the next queued append) advance the sweep generation. Inconclusive and SLA recovery records from the previous generation no longer apply, and the same sweep tick does not probe or compensate against the old append state.

# Due-First Sweep, Persistent Inconclusive Convergence, and Idempotent SLA Recovery (#129, Refs #133, #31, #122, #124)

## Motivation and Problem

The minute-level room sweep (`api/src/lib/roomBatchReconciler.js`) and quarter-hour missed-handoff sweep
(`api/src/lib/missedHandoffs.js`) historically scanned work orders strictly in ascending keyset order
(`workOrderId`), interleaved with reconciliation work, and relied on a 32-item / 15-minute page budget for
missed-handoff inspection. Under a >2-page backlog (32 items per page) with continuous front-of-list inserts
or a single unreadable item on page 1, a due P0 work order at the tail page could be starved past the
5-minute discovery and 15-minute first-disposition ceilings.

In addition, uncertain states (DSH or Copilot CLI host disconnect without a terminal callback, unreadable or
permission-denied evidence sources, and late/out-of-order/wrong-generation receipts) needed a durable,
general-purpose `Inconclusive` state machine and actionable SLA recovery beyond passive `attentionSince`
metadata (#31).

## Design

### 1. Two-Phase Due-First Sweep with Reserved Capacity

`api/src/lib/dueWorkOrderSweep.js` remains the entry point. Under `api/src/lib/dueWorkOrderSweep/`,
`classify.js` handles classification and SLA rules, `evidenceProbe.js` handles evidence and receipt
settlement, and `reconcile.js` handles reconciliation and sweep persistence.

Each room sweep now runs in two ordered phases while preserving single-pass storage efficiency:

- **Phase 1 — Due-First Priority Pass (Reserved Capacity):**
  - Individually re-reads previously tracked due IDs (`room.dueSweep.trackedDueIds`) with per-item fault
    isolation so a page-1 list failure cannot hide known P0s.
  - Performs a single lightweight keyset scan (`32` items/page) using `listWorkOrdersPageIsolated`: when a
    full-projection page read throws (e.g., a single corrupt blob), it falls back to `projection: 'summary'`
    plus per-item isolated `getWorkOrder` reads so one unreadable item never aborts or starves later pages.
  - Explicitly classifies every active record into `running`, `queued`, `retrying`, or `blocked`, surfaces
    counts in `stateCounts`, and sorts due priority candidates (`P0` / `P1`, SLA-breached, active
    `inconclusiveState`, host-disconnected, or missing-callback) deterministically before reconciling up to
    the reserved due capacity (`DEFAULT_RESERVED_DUE_CAPACITY = 8`, `DEFAULT_MAX_DUE_PER_TICK = 16`).
  - Priority due orders with a missed verifier exit or settled handback bypass the 15-minute ordinary page
    crawl, while non-priority ordinary orders retain the exact 15-minute / 32-item page boundary.
- **Phase 2 — Resumable Regular Pass:**
  - Consumes buffered regular records from the single-pass scan (avoiding redundant `listWorkOrders` I/O on
    small/medium rooms) and enforces a bounded active regular budget (`DEFAULT_REGULAR_ACTIVE_BUDGET = 32`).
  - Persists `room.dueSweep.regularAfterOrderId` via `mutateSession(..., { preserveUpdatedAt: true })` so
    continuous front insertions cannot reset or starve ordinary items across ticks or cold restarts.

### 2. Persistent `Inconclusive` and Zero-LLM Read-Only Evidence Convergence

- On DSH or Copilot CLI host disconnect without a terminal callback, missing callback past deadline,
  source/permission read failure, or out-of-order / wrong-generation receipt, the order enters persisted
  `inconclusiveState` bound to its exact `generationKey` (`roomId`, `workOrderId`, `batchAttempt`,
  `appendCount:latestAppendId`, `verificationRunAttempt:verificationRunId`, `triageOrdinal`).
- Records `evidenceGaps`, `ownerSessionId`, `ownerMemberId`, `nextCheckAt`, `deadlineAt`, `attempts`,
  `checkedSources`, and bounded `rejectedReceipts`.
- Within the authorized window (`15 min`, max `3` read attempts, exponential backoff starting at `1 min`,
  never reopened after `deadlineAt` or cold restart), deterministic code probes read-only evidence sources:
  dispatch queue / stored receipts, host status (`dsh` and `copilot-cli`), CI status, and deployment status.
- **Strict side-effect pause:** While `inconclusive` or `exhausted_unconfirmed` for the current generation,
  side-effecting liveness failure and compensation paths are paused (`0` side effects, `0` LLM calls).
- **Strict generation/order fencing:** `validateReceiptGeneration` rejects mismatched `workOrderId`,
  `roomId`, `generationKey`, `batchAttempt`, `verificationRunId`, `appendId`, `turnId`, `hostId`, `headSha`,
  earlier `observedAt` / lower `seq` out-of-order receipts, and receipts missing binding provenance.
- **Bounded exhaustion:** If attempts or `deadlineAt` expire while still unknown, the record transitions to
  `exhausted_unconfirmed` (`disposition: 'unconfirmed_bounded_handoff'`, `nextAction: 'inspect_unconfirmed_evidence'`,
  retaining `ownerSessionId`) — never guessing success or failure.

### 3. Idempotent SLA Recovery Action Inheriting Identity, Generation, and Budget

- When SLA is breached (`slaDueAt` / `dueAt` / `attentionSince` / P0 SLA window), `reconcileSlaOverdueWorkOrder`
  preserves/sets `attentionSince` + `slaBreachedAt` and idempotently creates one owned `slaRecovery` action
  keyed by `sha256(roomId, workOrderId, generationKey)`.
- Inherits original `roomId`, `workOrderId`, `generationKey`, `ownerSessionId`, `deadlineAt`, and persistent
  `budget` (`maxAttempts`, `usedAttempts`, `remainingAttempts`) across restarts and generations.
- While unknown or in-flight, the action executes strictly in `mode: 'readonly_probe'` (`0` side effects).
- Only after read-only evidence affirmatively confirms `not_executed` AND all safety gates pass (not
  stopped/superseded/human-resolved, no L3 human boundary/approval gate, authorized owner ACL, remaining
  budget > 0, within `deadlineAt`), an atomic CAS claim on `compensationKey` permits **at most one**
  effective safe compensation across concurrent sweeps.

## Non-Goals

- Does not re-implement #122 queue-level race fixes or #124 deployment trigger reconciliation.
- Does not replay production side effects on timeout, add cloud resources/paid dependencies, or invoke LLMs
  during normal patrol.

## Managed SWA base-review retries (2026-12-18)

The heartbeat's ordinary 4.5-second scan cannot satisfy the verifier's minimum 8 seconds of remaining
time (half for GitHub reads, half for persistence and dispatch). The scan records bounded due base-review
references in its existing durable cursor and advertises a boolean hint only after saving. Both
adapters use the same host-authenticated `POST /api/hosts/verification-base-retry` for the hint, with
a 30-second client timeout and a 25-second API cutoff. One retry consumes the same cross-instance
sweep lease without advancing the scan throttle. The endpoint accepts no work-order or destination
selection, rereads the order, and fences the claim by generation and retry marker. Stale references
are discarded; a real human decision or approval still prevents dispatch. The heartbeat never waits
for this request. Older adapters ignore the hint until the shared bridge update lands; timer-capable
deployments continue to run inline retries on the normal timer.

The [Kubernetes controller loop](https://kubernetes.io/docs/concepts/architecture/controller/) and
[Azure Scheduler Agent Supervisor](https://learn.microsoft.com/en-us/azure/architecture/patterns/scheduler-agent-supervisor)
were rechecked on 2026-12-18. [Managed SWA](https://learn.microsoft.com/en-us/azure/static-web-apps/apis-overview)
allows HTTP requests of up to 45 seconds; [Functions reliability guidance](https://learn.microsoft.com/en-us/azure/azure-functions/performance-reliability#make-sure-background-tasks-complete)
rules out dispatch relying on post-response background work. Recheck if any request cutoff, verifier
read floor, or shared lease changes.

## Verification

```bash
node --test api/test/due-work-order-sweep*.test.js
npm run verify:fast
node scripts/agent-risk-tier.mjs --base origin/main --json
```

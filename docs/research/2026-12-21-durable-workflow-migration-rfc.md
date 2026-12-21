# Architecture & Migration Design: Azure Durable Functions Control Plane

- **Tracks**: `#640` (`cloga/web-agent-hub#640`)
- **Date**: 2026-12-21
- **Status**: Proposed (Design RFC — ready for Phase 1 implementation slicing)
- **Budget Envelope**: Within the $150/month Visual Studio Enterprise Azure credit (target incremental cost: **$2–$15/month**; keep Web PubSub on `Free_F1`)

---

## 1. Problem Statement & Current Control-Plane Inventory

Over 302 commits on `cloga/web-agent-hub`, 35.1% (106) were `fix` commits, heavily concentrated in control-plane wake/recovery/queue/reconciliation (35 fixes) and verifier/Critic/merge/L3 patrol loops (45 fixes). The root cause is not business-logic complexity alone — it is **hand-rolling a durable workflow engine on top of stateless Azure Static Web Apps (SWA) Managed Functions + Azure Table Storage + heartbeat-piggybacked HTTP sweeps**.

### 1.1 Platform Constraints Driving Current Complexity

Because the current API runs inside SWA Managed Functions (`Free` SKU):
1. **No reliable background timers**: Managed SWA API lacks standalone timer-trigger guarantees, forcing `POST /api/hosts/heartbeat` (`api/src/functions/hosts.js`) to drive room and work-order sweeps cooperatively.
2. **Tight HTTP execution budgets**: Both adapters (`dsh-plugin`, `copilot-worker`) abort heartbeat HTTP requests at **10 seconds**, leaving the sweep at most **4.5 seconds** per tick, **500 ms** per follow-up reread, and **1 second** to flush checkpoints. Even SWA's 45-second HTTP ceiling required a dedicated `POST /api/hosts/verification-base-retry` escape hatch (25s API cutoff) because the 4.5s heartbeat scan could not satisfy the verifier's 8s GitHub-read floor.
3. **Manual single-writer leases & cursors**: Every long-running state transition (60s follow-up coalescing, 15m missed-handoff checks, 15m merge-receipt retries, 30m Tier-1 sync CI waits, post-merge deploy batching) must manually implement ETag CAS loops, lease TTLs, slow-room deferral lists, and keyset cursors in Table Storage.
4. **No Managed Identity on SWA Free**: SWA `Free` Managed Functions cannot use Managed Identity (`infra/resources.bicep`), forcing connection-string wiring for Storage and Web PubSub.

### 1.2 Current Control-Plane Footprint (11,190 LOC)

| Module | LOC | Current Responsibility | Durable Migration Disposition |
|---|---:|---|---|
| `api/src/lib/workOrderFollowup.js` | 1,776 | Follow-up state machine, wake leases, stale turn retirement, missed-check recovery | **Split**: keep validation/evidence predicates; retire lease/retry/recovery plumbing |
| `api/src/lib/workOrderFollowupBatch.js` | 825 | 60s coalescing bucket, risk-based auto-wake model routing, 30m redelivery cooldown | **Split**: keep model routing & risk classification; replace 60s flush & redelivery with Durable timers |
| `api/src/lib/roomBatchReconciler.js` | 1,995 | Cooperative 1m room sweep, shared sweep lease, slow-room backoff, summary failover | **Retire** work-order sweep & cursor boilerplate; keep group-chat room summary helpers |
| `api/src/lib/workOrderMergeReconciliation.js` | 283 | Minute-sweep merge receipt polling (3 reads / 15m), Tier-1 `waiting_sync_ci` reconciliation | **Retire** sweep scheduler; keep GitHub merge-receipt reader as Activity |
| `api/src/lib/dueWorkOrderSweep/classify.js` | 963 | Priority/SLA classification, generation keys, host-disconnect/missing-callback rules | **Retain** pure classification & generation-fencing functions |
| `api/src/lib/dueWorkOrderSweep/evidenceProbe.js` | 937 | Zero-LLM read-only evidence probing (queue, host, CI, deploy) & settlement patch builder | **Retain** as stateless Activity module |
| `api/src/lib/dueWorkOrderSweep/reconcile.js` | 1,109 | Two-phase due-first pagination, `trackedDueIds`, `regularAfterOrderId`, inconclusive CAS claims | **Retire** pagination/cursor/claim loop; move bounded inconclusive retries to orchestrator timers |
| `api/src/lib/postMergeDeployCoordinator.js` | 392 | 120s/300s deploy batch collector, stall alerts, rollout convergence | **Replace** batch timer & polling with Durable orchestrator; keep convergence predicates |
| `api/src/lib/postMergeDeployEvidence.js` | 280 | Private deploy workflow check, `/releases/copilot-worker/manifest.json` ancestry, bundle digest | **Retain** as stateless Activity module |
| `api/src/lib/superMasterVerifier.js` | 2,461 | PR/CI precheck, Critic dispatch/verdict rules, L3 gate, zero-LLM host merge dispatch | **Retain** domain rules & Activity executors; remove base-retry queue & lease workarounds |
| `api/src/lib/missedHandoffs.js` | 169 | 15m / 32-item page crawl for missed verifier/handback exits | **Retire** completely (event-driven orchestration eliminates silent missed exits) |
| **Total** | **11,190** | | **~55–65% of plumbing retired; pure domain rules preserved** |

---

## 2. Target Architecture: Two-Plane Separation

We explicitly separate the **Interactive Plane** from the **Factory Workflow Plane** so that ordinary 1:1 chat never pays orchestration replay latency or cold-start overhead:

1. **Interactive Plane (Unchanged — SWA Managed API + Web PubSub `Free_F1`)**:
   - Ordinary 1:1 direct chat, live WebSocket stream deltas, session queue UI, passkey/GitHub auth, attachment upload, host heartbeats (stripped of sweep work), and read-only Web UI queries.
   - Continues reading from the existing Azure Table Storage tables (`WebAgentHubHosts`, `WebAgentHubSessions`, `WebAgentHubMessages`, `WebAgentHubAuth`).
2. **Factory Workflow Plane (New — Standalone Azure Functions Flex Consumption + Durable Functions)**:
   - Runs as a separate Node.js 22 Function App (`@azure/functions` v4 + `durable-functions` v3+) alongside SWA.
   - Owns all multi-step, long-lived, timer-driven, and signal-driven work-order lifecycles.
   - Uses **System-Assigned Managed Identity** (supported on standalone Flex Consumption) for Durable Task Scheduler RBAC (`Durable Task Data Contributor`) and Azure Storage Table/Blob access.
   - Writes canonical state projections back to Table Storage and triggers existing Web PubSub notifications, so **`web/`, `adapters/dsh-plugin`, and `adapters/copilot-worker` require zero breaking protocol changes in Phase 1**.

---

## 3. Target Orchestration State Machine

### 3.1 `WorkOrderLifecycleOrchestrator`

Each work order runs as a single deterministic orchestration instance with canonical ID:
`wo:{roomId}:{workOrderId}` (preventing duplicate concurrent orchestrations per work order).

```mermaid
stateDiagram-v2
    [*] --> Dispatched: Start(workOrderRef)

    Dispatched --> AwaitingExecution: Activity DispatchWorkerTurn
    AwaitingExecution --> ExecutionInconclusive: DurableTimer(livenessDeadline)
    AwaitingExecution --> VerifyPrecheck: Event ExecutionReceipt
    AwaitingExecution --> Cancelled: Event StopOrSupersede

    ExecutionInconclusive --> VerifyPrecheck: Activity ProbeEvidence -> confirmed_completed
    ExecutionInconclusive --> BlockedHandoff: Attempts >= 3 or Window 15m expired
    ExecutionInconclusive --> AwaitingExecution: Activity SafeCompensation(not_executed)

    VerifyPrecheck --> AwaitingCI: UnifiedPremerge + CI in_flight
    VerifyPrecheck --> CriticReview: UnifiedPremerge + CI passed
    VerifyPrecheck --> Completed: ReadOnly / Review / DeterministicReceiptVerified
    VerifyPrecheck --> ReworkLoop: PrecheckFailed(missing PR/headSha/checks)

    AwaitingCI --> CriticReview: Event CiCompleted(passed) or TimerPoll -> passed
    AwaitingCI --> ReworkLoop: CI failed or 30m window expired

    CriticReview --> ReworkLoop: Event CriticVerdict(BLOCK, P0/P1)
    CriticReview --> L3ApprovalGate: Event CriticVerdict(PASS) + riskTier == L3
    CriticReview --> ZeroLlmMerge: Event CriticVerdict(PASS) + riskTier in L1/L2
    CriticReview --> BlockedHandoff: Critic missing inputs / exhausted

    ReworkLoop --> AwaitingExecution: attempts < MAX_VERIFICATION_REJECTIONS
    ReworkLoop --> BlockedHandoff: attempts >= MAX_VERIFICATION_REJECTIONS

    L3ApprovalGate --> ZeroLlmMerge: Event HumanDecision(approve, exact headSha)
    L3ApprovalGate --> ReworkLoop: Event HumanDecision(request_changes)
    L3ApprovalGate --> Cancelled: Event HumanDecision(reject/stop)

    ZeroLlmMerge --> Tier1BranchSync: PR BEHIND (<= 1 auto-sync)
    Tier1BranchSync --> ZeroLlmMerge: TimerPoll -> sync_ready
    Tier1BranchSync --> BlockedHandoff: Sync conflict / 30m expired
    ZeroLlmMerge --> MergeReconciling: MergeResult unconfirmed or Lease 120s timeout
    ZeroLlmMerge --> PostMergeDeployProof: Event MergeResult(merged, mergeCommitSha)

    MergeReconciling --> PostMergeDeployProof: Activity ReadGitHubMerge -> confirmed
    MergeReconciling --> BlockedHandoff: 3 reads / 15m exhausted (never re-merge)

    PostMergeDeployProof --> FollowupSignal: Activity VerifyDeployAndHostRollout -> confirmed or N/A
    PostMergeDeployProof --> BlockedHandoff: Deploy/live probe failed or stalled

    FollowupSignal --> Completed: Activity SignalFollowupBucket
    BlockedHandoff --> FollowupSignal: Urgent bypass wake
    Completed --> [*]
    Cancelled --> [*]
```

### 3.2 External Events & Determinism Rules

| External Event | Producer | Fencing / Idempotency Key |
|---|---|---|
| `ExecutionReceipt` | SWA API (`POST /api/sessions/{id}/messages` terminal receipt) | `(workOrderId, generationKey, turnId, seq)` |
| `AppendWorkOrder` | SWA API (`POST .../work-orders/{id}/append`) | `(appendId, deliveryKey)` |
| `CiStatusUpdated` | Optional GitHub webhook / fallback Activity timer poll | `(repo, prNumber, headSha, runId)` |
| `CriticVerdict` | SWA API (Critic turn terminal receipt) | `(verificationRunId, reviewedHeadSha)` |
| `HumanDecision` | SWA API (`POST /api/super-master/work-orders/{id}/decision`) | `(decisionId, approvedHeadSha)` — rejects stale SHA |
| `MergeResult` | SWA API (`POST .../work-orders/{id}/merge-result`) | `(mergeAttemptId, headSha, mergeCommitSha)` |
| `StopOrSupersede` | SWA API (`POST .../stop` or supersede mutation) | `(workOrderId, stoppedAt)` |

**Determinism & Replay Invariants** (enforced by unit tests):
- Orchestrator functions perform **zero direct I/O**, never call `Date.now()` or `Math.random()`, and use `context.df.currentUtcDateTime` + `context.df.createTimer(fireAt)` exclusively.
- Every side-effecting Activity (`DispatchWorkerTurn`, `DispatchCriticTurn`, `DispatchHostPrMerge`, `SignalFollowupBucket`) receives a deterministic idempotency key derived from `(workOrderId, generationKey, stage, attempt)` so Activity retries never double-dispatch or double-merge.
- `ZeroLlmMerge` preserves the existing invariant: on `MERGE_UNCONFIRMED` / timeout, **never re-invoke `gh pr merge`**; transition to `MergeReconciling` and perform at most 3 read-only GitHub PR checks over 15 minutes (`1m -> 2m -> 4m` durable timers).
- `CriticReview` preserves `hub_unified_premerge` semantics: `P0`/`P1` block and enter `ReworkLoop`; advisory-only `P2` neither blocks alone nor auto-approves.

### 3.3 Follow-Up Coalescing Without Heartbeat Polling (Phase 2)

Instead of `workOrderFollowupBatch.js` scanning rooms every 60s on heartbeats, each coalescing scope `(ownerMemberId, ownerSuperMasterSessionId, projectRepo, toolScope)` maps to a singleton orchestrator instance:
- **Instance ID**: `followup-bucket:{sha256(scopeKey).slice(0, 24)}`
- **Lifecycle**:
  1. Started on first normal follow-up arrival (or signaled via `raiseEvent('FollowupArrived', item)` if already running).
  2. Anchors a single 60-second durable timer (`firstArrivedAt + 60s`) to prevent starvation while accumulating up to 16 references (`ROOM_SWEEP_MAX_FOLLOWUPS`).
  3. On timer fire (or immediately if `urgent === true`, e.g., real L3 boundary or `#31` ledger wave), invokes Activity `DispatchCoalescedFollowupWake` (reusing `resolveAutoWakeModelRouting` and `withSuperMasterLease`).
  4. Awaits `FollowupTurnDisposed` or a 15-minute durable missed-check timer (max 3 bounded attempts with 30-minute cooldown), then terminates cleanly (or `continueAsNew` if new items arrived mid-flush).

> **Why singleton orchestrator over Durable Entities?** In Node.js `durable-functions` v3+, orchestrator `waitForExternalEvent` + `createTimer` has universal GA parity across both Durable Task Scheduler (DTS) and the Azure Storage backend, whereas Durable Entities support and throughput semantics vary across backend SKUs. A short-lived singleton bucket orchestrator gives single-writer ordering, bounded history, and backend portability.

### 3.4 What Hand-Rolled Glue Gets Retired vs. Retained

| Category | Retired Glue | Retained Pure Domain / Activity Code |
|---|---|---|
| **Scheduling & Sweeps** | Heartbeat sweep piggybacking in `hosts.js`; `ROOM_SWEEP_INTERVAL_MS` lease & slow-room deferral in `roomBatchReconciler.js`; `POST /api/hosts/verification-base-retry` | Host heartbeat liveness & pending-turn queue poll (`GET /api/hosts/pending-turns`) |
| **Pagination & Cursors** | `trackedDueIds`, `regularAfterOrderId`, 32-item `listWorkOrdersPageIsolated` scan in `dueWorkOrderSweep/reconcile.js`; `missedHandoffs.js` 15m page crawl | `dueWorkOrderSweep/classify.js` predicates & generation-key fencing; `evidenceProbe.js` read-only probes |
| **Merge & Sync Timers** | Minute-sweep `reconcileMergeReceipt` & `reconcileTier1Sync` polling loops in `workOrderMergeReconciliation.js` | `superMasterVerifier.js` PR/CI/Critic/merge validation & `dispatchHostPrMerge` |
| **Follow-Up & Deploy Batches** | `flushCoalescedFollowupBatches` & `detectAndRedeliverMissedFollowups` sweep loops; `postMergeDeployCoordinator.js` Table-based `collecting -> sealed -> published` timer loop | `resolveAutoWakeModelRouting`, `hasTrustedPrMergedEvidence`, `postMergeDeployEvidence.js` manifest/commit ancestry proof |

---

## 4. Storage Backend Choice, Cost Breakdown & Cold-Start Mitigation

### 4.1 Backend Comparison: DTS Consumption vs. Azure Storage Provider

| Criterion | Durable Task Scheduler (Consumption) — **Recommended** | Azure Storage Provider — **Fallback** |
|---|---|---|
| **Billing model** | Pay per action dispatched (no fixed CU cost) | Storage account Queue/Table/Blob transactions (reuses existing `Standard_LRS` account) |
| **Throughput & Retention** | Up to 500 actions/sec; 30-day orchestration state retention; 5 task hubs / scheduler | Partition-limited (~100s actions/sec); unlimited retention (manual purge required) |
| **Observability** | Built-in **Durable Task Dashboard** (inspect stuck work orders, timelines, external events, terminate/rewind with zero custom UI) | Raw Table Storage (`Instances` / `History`) inspection only |
| **Idle Polling Cost** | Zero queue-polling tax when idle | Control-queue polling incurs baseline Storage transactions unless `maxQueuePollingInterval` is tuned to `00:00:30` |
| **Regional / SKU Risk** | Consumption SKU availability varies by region (verify `eastasia` / fallback region at provision time); no multi-zone HA | GA in all Azure regions |
| **Audit History** | 30-day DTS retention is sufficient for execution state; permanent audit trail stays in existing `WebAgentHubSessions`/`WebAgentHubMessages` | Same |

**Decision**: Target **Durable Task Scheduler (Consumption)** as the primary backend in Bicep (`durableBackend: 'dts_consumption' | 'azure_storage'`), with **Azure Storage Provider** retained as a config-level fallback (`host.json` extension block) if `eastasia` lacks DTS Consumption capacity or encounters preview quota limits.

### 4.2 Monthly Cost Breakdown (Target: $2–$15/mo inside $150/mo Credit)

Workload sizing assumptions for `cloga/web-agent-hub` personal/small-team factory:
- **Work orders/month**: 500 – 1,500
- **Actions & replays per work order** (dispatch, receipt, 1–3 CI checks, Critic, optional rework, merge, deploy proof, follow-up): ~40 – 80 actions
- **Total monthly orchestration actions**: **50,000 – 150,000 actions/month**

| Azure Resource | SKU / Configuration | Estimated Monthly Cost | Notes |
|---|---|---:|---|
| Azure Static Web Apps | `Free` (existing) | **$0.00** | Hosts `web/` and Interactive Plane API |
| Azure Web PubSub | `Free_F1` (existing, 20 conn / 20K msgs/day) | **$0.00** | **Keep on `Free_F1`**; only upgrade to `Standard_S1` (~$49/mo) if measured daily traffic breaches quota |
| Azure Storage (`Standard_LRS`) | Existing `StorageV2` (Tables + Blobs) | **$0.20 – $1.00** | Existing read model & attachments |
| Azure Functions (**Flex Consumption**) | 512 MB or 2,048 MB instance, **0 Always Ready** (scale-to-zero) | **$0.00 – $5.00** | Subscription free grant: 250,000 executions + 100,000 GB-s/mo; 50K–150K short invocations stay mostly inside or just above free grant |
| **Durable Task Scheduler** | **Consumption** (pay-per-action) | **$1.00 – $5.00** | At 50K–150K actions/mo (never use Dedicated CU) |
| Application Insights / Log Analytics | Pay-as-you-go with sampling + 0.5 GB/day cap | **$0.00 – $4.00** | First 5 GB/month ingestion is free |
| **Total Incremental Durable Cost** | | **$2.00 – $15.00 / mo** | Leaves **>$130/mo headroom** in the $150/mo Visual Studio Enterprise credit |

**Explicit Cost Guardrails (Non-Goals)**:
- **Do NOT use Functions Premium (`EP1`)** (~$158/month fixed cost — exceeds the entire $150 credit alone).
- **Do NOT enable Always Ready instances** on Flex Consumption (even a single 2 GB Always Ready baseline costs ~$30–$50+/month idle and is unnecessary for asynchronous factory workflows).
- **Do NOT use DTS Dedicated CUs** (fixed monthly capacity meant for 2,000+ actions/sec enterprise workloads).
- **Do NOT upgrade Web PubSub to `Standard_S1`** (~$49/month) unless actual `MessageCount` / connection telemetry proves `Free_F1` saturation.

### 4.3 Cold-Start Mitigation (Without Always-Ready Cost)

1. **Decouple user-facing latency**: SWA Managed API writes the canonical work-order row to Table Storage and returns `201 Created` immediately after enqueuing a lightweight trigger message onto an Azure Storage Queue (`durable-wo-ingress`) — or firing an async start call with a 3s timeout and queue fallback. Neither the user nor Super Master ever waits on a Flex Consumption cold start.
2. **Async tolerance on factory transitions**: A 1–3 second Flex Consumption cold start before polling GitHub CI, dispatching a 3-minute Critic turn, or flushing a 60-second follow-up batch is operationally invisible.
3. **Slim deployment bundle**: Package only the workflow orchestrators, activities, and shared `api/src/lib/` pure modules (no frontend assets, no Playwright/UX probe deps, no `devDependencies`) to keep cold-start module load under ~1–1.5s.
4. **Right-size instance memory**: Start with `512 MB` Flex Consumption instances in Phase 1; benchmark cold-start latency and peak RSS under concurrent work orders, upgrading to `2048 MB` only if needed (on-demand execution is billed per GB-s of active work, not idle time).

---

## 5. Phased Strangler-Fig Migration Plan

### 5.1 Coexistence & Anti-Split-Brain Contract

During migration, both engines read and write the same canonical Table Storage work-order row, fenced by an immutable ownership field stamped at creation time:

```json
{
  "orchestrationEngine": "durable_v1",
  "durableInstanceId": "wo:<roomId>:<workOrderId>",
  "durableShadowMode": false
}
```

- **Legacy sweep guard**: `roomBatchReconciler.js`, `dueWorkOrderSweep/reconcile.js`, `workOrderMergeReconciliation.js`, and `workOrderFollowupBatch.js` immediately skip any work order where `orchestrationEngine === 'durable_v1'` and `durableShadowMode !== true`.
- **Durable guard**: `WorkOrderLifecycleOrchestrator` only mutates state or dispatches side effects when `durableShadowMode === false` and the Table Storage row still shows `orchestrationEngine === 'durable_v1'`.
- **Auth boundary between SWA API and Durable App**: Because SWA `Free` cannot obtain a Managed Identity token, SWA -> Durable HTTP/queue ingress uses a dedicated shared HMAC-SHA256 signing secret (`HUB_DURABLE_BRIDGE_SECRET`, separate from `HUB_SESSION_SECRET`) plus timestamp replay window (<= 5 min), or Storage Queue messages authenticated via the shared Storage account. Durable -> SWA callbacks are not needed because Durable Activities write directly to Table Storage (via Managed Identity) and publish Web PubSub frames directly.

### 5.2 Feature Flags

| Environment Variable | Values | Purpose |
|---|---|---|
| `HUB_DURABLE_WORKFLOW_MODE` | `off` (default) \| `shadow` \| `canary` \| `on` | Global kill-switch and rollout stage |
| `HUB_DURABLE_CANARY_REPOS` | Comma-separated `owner/repo` list | Scopes `canary` mode to specific repositories (e.g., `cloga/web-agent-hub`) |
| `HUB_DURABLE_CANARY_ROOMS` | Comma-separated `roomId` list | Optional room-level scoping for controlled live tests |
| `HUB_DURABLE_INGRESS_QUEUE` | Default `durable-wo-ingress` | Storage queue decoupling SWA API from Durable cold starts |

### 5.3 Rollout Phases & Exit Gates

#### Phase 1 — Infrastructure, Shadow Parity & Single Work-Order Cutover
1. **1A — Infra & Skeleton**: Provision standalone Flex Consumption Function App + DTS Consumption (opt-in via `enableDurableWorkflows` Bicep parameter, defaulting to `false` so generic open-source SWA Free deployments stay $0).
2. **1B — Shadow Verification (`HUB_DURABLE_WORKFLOW_MODE=shadow`)**:
   - SWA API emits lifecycle events (`WorkOrderCreated`, `ExecutionReceipt`, `CriticVerdict`, `HumanDecision`, `MergeResult`, `StopOrSupersede`) to the ingress queue.
   - `WorkOrderLifecycleOrchestrator` runs in `shadowMode: true`: executes read-only state transitions and logs structured parity diffs (`durableShadowParity`) against the legacy sweep without dispatching turns, merges, or wakes.
   - **Exit gate**: >= 50 real work orders (including happy path, rework loop, L3 human approval, host disconnect inconclusive recovery, and merge reconciliation) with **0 unexpected state divergences** and **0 duplicate dispatch intents**.
3. **1C — Canary & Full Single-Order Cutover (`canary` -> `on`)**:
   - Route new work orders in canary repo/rooms to `orchestrationEngine: 'durable_v1'`.
   - Verify live E2E on both `dsh-plugin` and `copilot-worker` hosts (confirming zero adapter protocol regressions).
   - Enable `HUB_DURABLE_WORKFLOW_MODE=on` for all new work orders; let pre-existing `legacy_sweep` orders drain naturally.

#### Phase 2 — Follow-Up Batching, Post-Merge Deploy Proof & Heartbeat Decoupling
1. Migrate 60s follow-up coalescing (`workOrderFollowupBatch.js`) to singleton `FollowupBatchOrchestrator` instances and retire `detectAndRedeliverMissedFollowups` timer crawls.
2. Migrate `postMergeDeployCoordinator.js` batch collection (`120s quiet / 300s max`) into a singleton `PostMergeDeployBatchOrchestrator` signaled by `WorkOrderLifecycleOrchestrator` after confirmed merge.
3. Remove room/work-order sweep piggybacking from `POST /api/hosts/heartbeat` (`hosts.js`) and retire `POST /api/hosts/verification-base-retry`. Heartbeat latency drops to pure host liveness + pending-turn metadata (<200 ms).

#### Phase 3 — Decommission Legacy Control-Plane Glue
1. Confirm 14 consecutive days with 0 active `legacy_sweep` work orders and 0 fallback invocations.
2. Remove `missedHandoffs.js`, `dueWorkOrderSweep/reconcile.js` pagination/cursor machinery, `workOrderMergeReconciliation.js` sweep runner, and legacy sweep lease rows in Table Storage.
3. Update `docs/research/2026-12-14-work-order-followup-hook.md`, `docs/research/2026-12-15-due-reconciliation.md`, and `docs/deployment.md` to reflect the Durable Functions control plane.

### 5.4 Rollback Strategy

- **Instant global stop**: Set `HUB_DURABLE_WORKFLOW_MODE=off` in SWA app settings. All newly created work orders immediately use `legacy_sweep`.
- **In-flight work-order handback**: Because Durable Activities project every state change onto the canonical Table Storage work-order row, an operator or admin endpoint (`POST /api/super-master/work-orders/{roomId}/{workOrderId}/fallback-legacy`) can:
  1. Terminate the Durable instance (`client.terminate(instanceId, 'operator_fallback')`).
  2. CAS-update `orchestrationEngine` from `durable_v1` to `legacy_sweep` on the Table Storage row.
  3. On the very next heartbeat tick, the legacy reconciler resumes ownership seamlessly with zero lost receipts or duplicate merges.

---

## 6. Concrete First Implementation Slice (Ready for Follow-Up Issues)

To keep PRs small, testable, and safe under the repository's risk-tier gates, Phase 1 splits into **three concrete implementation issues**:

### Slice 1A — Standalone Flex Consumption + DTS Bicep & Skeleton App
- **Scope**: `infra/durable-workflows.bicep` (wired into `infra/resources.bicep` behind `param enableDurableWorkflows bool = false`), new `workflows/` Node.js 22 Function App (`package.json`, `host.json`, `src/functions/health.js`, `src/orchestrators/smoke.js`), Managed Identity RBAC (`Durable Task Data Contributor`, `Storage Table Data Contributor`, `Storage Queue Data Contributor`), and deployment workflow job (gated to private deploy repo).
- **Risk Tier**: L2 (infra + new isolated app; zero production traffic impact while `enableDurableWorkflows=false`).
- **Acceptance Checks**:
  - `az bicep build --file infra/main.bicep` succeeds for both `enableDurableWorkflows=false` and `enableDurableWorkflows=true`.
  - Deployed smoke orchestrator completes `Start -> Activity -> Timer(2s) -> Complete` in Azure and appears in Durable Task Dashboard.
  - Verified monthly cost projection stays within budget (0 Always Ready instances, DTS Consumption).

### Slice 1B — Event Bridge & `WorkOrderLifecycleOrchestrator` in Shadow Mode
- **Scope**:
  - `api/src/lib/durableWorkflowBridge.js`: non-blocking queue emitter (`HUB_DURABLE_WORKFLOW_MODE=shadow`), HMAC-signed event envelope, zero impact on SWA API response latency.
  - `workflows/src/orchestrators/workOrderLifecycle.js`: full deterministic state machine (`Dispatched -> AwaitingExecution -> VerifyPrecheck -> AwaitingCI -> CriticReview -> ReworkLoop -> L3ApprovalGate -> ZeroLlmMerge -> PostMergeDeployProof -> FollowupSignal`) running in read-only `shadowMode: true`.
  - Deterministic unit test suite (`workflows/test/work-order-lifecycle.test.mjs`) covering replay determinism, stale-SHA L3 rejection, unconfirmed-merge no-remerge invariant, and bounded rework exhaustion.
- **Risk Tier**: L2 (additive event emission behind `off` default; no protected `api/src/lib/superMaster*.js` or `humanBoundaryGate.js` edits required if hooked cleanly from `workOrders.js` / `superMaster.js` endpoints).
- **Acceptance Checks**:
  - `npm run verify:fast` + `workflows` unit tests pass.
  - Shadow parity report logs >= 50 real work orders with 0 state divergences before advancing to Slice 1C.

### Slice 1C — Canary Cutover & Legacy Sweep Guard
- **Scope**:
  - Stamp `orchestrationEngine: 'durable_v1'` for canary repos/rooms when `HUB_DURABLE_WORKFLOW_MODE=canary`.
  - Add single-line `orchestrationEngine === 'durable_v1'` skip guard in `roomBatchReconciler.js` / `dueWorkOrderSweep/reconcile.js` / `workOrderMergeReconciliation.js`.
  - Wire live Activity wrappers around existing pure `api/src/lib/` executors + operator `fallback-legacy` rollback endpoint.
- **Risk Tier**: L2 (or L3 if touching `superMasterVerifier.js` / `humanBoundaryGate.js` — run `node scripts/agent-risk-tier.mjs --base origin/main --json` and obtain explicit SHA-bound owner approval if L3).
- **Acceptance Checks**:
  - End-to-end canary work order completes full lifecycle on both `dsh-plugin` and `copilot-worker` hosts with zero adapter changes.
  - Verified rollback drill (`fallback-legacy`) cleanly hands an in-flight work order back to `legacy_sweep` without duplicate turn dispatch or double merge.

---

## 7. References

- Azure Durable Functions Billing & Cost Options: https://learn.microsoft.com/en-us/azure/durable-task/durable-functions/durable-functions-billing
- Durable Task Scheduler Billing (Dedicated vs. Consumption): https://learn.microsoft.com/en-us/azure/durable-task/scheduler/durable-task-scheduler-billing
- Azure Functions Flex Consumption Pricing & Free Grant: https://azure.microsoft.com/en-us/pricing/details/functions/
- Existing Repo Baseline Docs:
  - `docs/research/2026-12-14-work-order-followup-hook.md`
  - `docs/research/2026-12-15-due-reconciliation.md`
  - `docs/research/2026-12-17-pubsub-traffic.md`
  - `docs/deployment.md`


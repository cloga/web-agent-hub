# Wave 2: Prevent Premature Acceptance, Severity-Based & Progress-Aware Critic Feedback

- **verified_at**: 2026-12-14
- **related_assets**: `api/src/lib/criticAcceptance.js`, `api/src/lib/workOrderAppendLifecycle.js`, `api/src/functions/sessions.js`, `api/src/lib/superMasterVerificationHandlers.js`, `api/src/lib/superMasterVerifier.js`, `api/test/critic-severity-progress.test.js`

## 1. Verified Official Contracts

1. **[GitHub REST API — Check Runs](https://docs.github.com/en/rest/checks/runs)**: Separates execution lifecycle `status` (`queued` | `in_progress` | `completed`) from terminal `conclusion` (`success`, `failure`, `timed_out`, `cancelled`) and binds outcomes to a specific `head_sha`.
2. **[GitHub Pull Request Reviews](https://docs.github.com/en/pull-requests/reference/pull-request-reviews)**: Distinguishes non-blocking `Comment` (advisory suggestions) from blocking `Request changes` and `Approve`; advisory feedback never blocks merge and never auto-approves.
3. **[Temporal Activity Failure Detection](https://docs.temporal.io/encyclopedia/detecting-activity-failures)**: Separates liveness heartbeats (`Activity Heartbeat` + `Heartbeat Timeout`) from total execution caps (`Schedule-To-Close Timeout`), preventing both premature failure on healthy waits and infinite stalling via unlimited heartbeats.

## 2. Adopted Executable Guardrails

1. **Trusted delivery state (`in_flight` / `has_result` / `failed_or_timed_out`)**:
   - Only authenticated host structured payloads (`deliveryState: 'in_flight'` + `backgroundWait: { kind, ref, status }`) keep a node/append in `running` without triggering premature verification; prose-only "waiting for CI/Critic" claims are ignored and treated as terminal `has_result`.
   - `persistExecutionReceipt` records `in_flight` append wait heartbeats as non-terminal messages. Legacy append reconciliation skips those marked messages; only a terminal result can become the canonical receipt.
   - `backgroundWait.deadlineAt` is anchored at the first `in_flight` event (default 30 min, configurable via `HUB_WORK_ORDER_WAIT_MAX_MS`) and never extended by subsequent heartbeats; `reconcileWorkOrderLiveness` recovers both absolute deadline expiry (`timed_out`) and host disconnect beyond offline grace (`offline`).
   - Duplicate `eventId` payloads are idempotent no-ops; `verify_task` while `in_flight` fails closed (`409 DELIVERY_IN_FLIGHT`) without deducting `verificationAttempts`.
2. **Critic severity grading (`P0` / `P1` / `P2`)**:
   - `P0` and `P1` substantive/gate defects always block `verified` (`409 CRITIC_BLOCKING_SEVERITY`) and consume rejection budget on `rejected`.
   - Pure advisory `P2` findings never hard-block (`409 ADVISORY_P2_NON_BLOCKING` on `rejected`, zero rejection budget spent, never auto-approved) and are preserved as `verificationAdvisoryFindings` alongside `verified`.
   - Explicit acceptance criteria (`explicitRequirement: true`) and gate/CI/test/security/ACL failures are mechanically upgraded and **never** downgraded to `P2`.
3. **Progress-aware budget (cap 5) vs strict rejection & single pivot**:
   - `MAX_VERIFICATION_REJECTIONS = 2` and the single `boundedPivot` contract remain untouched.
   - Non-rejection `in_progress` checkpoints (`MAX_PROGRESS_CHECKPOINTS = 5`) require a new objective evidence fingerprint (`headSha` / `runId` / `prNumber` / `artifactDigest`), deduplicate `eventId`, reject no-progress (`409 NO_OBJECTIVE_PROGRESS`) and exhaustion (`409 PROGRESS_BUDGET_EXHAUSTED`), and never trigger rework.
   - Checkpoint writes recheck the active run and its ownership inside the work-order mutation. Stopped, superseded, verified, and escalated verification states cannot record checkpoints.
   - A blocked delivery can enter isolated review for the existing single pivot only with a matching persisted isolated rejection. A failed latest delivery append still goes to triage, even if the original node was blocked. Historical orders without the required bound record remain on the existing triage path; no retroactive rejection or pivot claim is created.
4. **Trusted Critic evidence reuse**:
   - `evaluateTrustedCriticEvidenceReuse` requires trusted isolated readonly `PASS`, exact `headSha`, matching `criteriaDigest`, full `changedFiles` scope coverage, zero conflicting findings/blockers, and non-L3/non-protected paths. Even when reusable, `autoApprove` is always `false` and `requiresIndependentAcceptance` is always `true`.
5. **Blocked internal-design bottleneck routing & stock-order safe recovery**:
   - Previously, `wakeLeadOnTerminal` short-circuited all `blocked` deliveries to `routeTriage`, preventing a second isolated verification from ever running even after a persisted prior isolated-verifier `internal_design_bottleneck` rejection.
   - `isEligibleIsolatedBottleneckBlockedDelivery` routes a `blocked` delivery to `startIsolatedVerification` **only** when `parallelVerification === true`, `verificationAttempts === 1`, `!boundedPivot.count`, the latest persisted `verificationHistory` entry is an `isolatedVerifier: true` rejection for the same `internal_design_bottleneck` design key, and the blocked delivery carries matching structured markers.
   - Prose-only self-claims, ordinary `blocked`/`failed`/`offline` deliveries, and stock orders without persisted prior isolated-verifier evidence remain on `routeTriage` (`needs_lead_triage` → `lead_triage_incomplete` handback receipt preserved; never silently closed, never delegated to the parent main session to sign or forge a bounded pivot).
   - **Safe recovery entry for stock blocked orders without real prior isolated-verifier proof**: inspect the preserved `lead_triage_incomplete` handback receipt and either dispatch an authorized same-repo continuation or submit a fresh verifiable delivery through normal isolated verification; hard gates (`canUseBoundedPivot`, root ledger CAS, 5 lossless invariants, ACL) remain unchanged.

## 3. Production Integration & Fail-Closed Contract

- **Shared transport (`adapters/shared/deliveryLifecycle.mjs` + `adapters/shared/bridge.mjs`)**: `verify_task` now declares and forwards `verdict: 'in_progress'`, `severity`, `findings`, `eventId`, `objectiveEvidence`, `headSha`, `prNumber`, `repo`, `criteriaDigest`, and `expectedCursor` while omitting undefined fields for legacy callers.
- **Dual-adapter delivery-bound lifecycle (`adapters/copilot-worker/src/runner.mjs` & `adapters/dsh-plugin/src/runtime.mjs`)**: Both adapters wire `onDeliveryLifecycle` into `createDeliveryLifecycleTracker`. Authoritative delivery-bound `start` / `result` / `failure` transitions (requiring `authoritative: true`, `deliveryBound: true`, matching `workOrderId`/`turnId`/`repo`/`prNumber`/`headSha`, `readOnlyScopeVerified: true` for `critic`, and `authoritativeCiSource: true` for `ci`) persist authenticated `in_flight` waits and terminal `has_result` / `failed_or_timed_out` receipts.
- **Fail-closed fallback for unsupported sources**: Copilot native display-only `subagent.*` events (`copilot_subagent_display_only`) and generic DSH `tool/call` activity (`dsh_tool_activity_not_delivery_bound`) are explicitly rejected by `validateDeliveryLifecycleEvent` and never promoted to trusted `in_flight` waits or Critic/CI proof.
- **Closed Round-2 API acceptance defects**: Delivery-to-PR/head/repo/criteria binding, inside-mutation current-authority re-verification (`403 AUTHORITY_REVOKED`), crash-safe root/append wait markers (`workOrderWait: true`) + durable replay fencing (`verificationReplayKeys`), monotonic progress cursors without caching rejected no-progress `eventId`s, and superseding diagnostic-only Stage-1 blockers on new objective evidence.

## 4. Executable Regression Command

```bash
node api/test/critic-severity-progress.test.js
npm run verify:fast
```

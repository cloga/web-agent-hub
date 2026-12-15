# Blocked-as-Work State Machine (#130)

**`blocked` is an actionable working state, never passive waiting on a user follow-up.**

The Blocked-as-Work engine (`api/src/lib/blockedAsWork.js`, exposed via `api/src/functions/blockedAsWork.js` and integrated into `api/src/lib/superMasterVerificationHandlers.js` / `api/src/lib/criticAcceptance.js`) implements two deterministic contracts on top of the existing work-order ledger (`store.mutateWorkOrder`) without introducing a parallel scheduler or shadow quota table:

1. **Cross-blocker automatic takeover contract**: Every blocked target durably registers an explicit `owner`, `deadlineAt`, `nextCheckAt`, `dependencies`, `authorizationScope`, and bounded `unblockAction`.
2. **Independent Critic evidence to persistent budget ledger**: Authorized, terminal, isolated Critic verdicts are hash-chained into the canonical root work-order ledger and atomically govern rework counts and the unique lossless Bounded Pivot quota (`1/1`).

Related issues: [#130](https://github.com/cloga/web-agent-hub/issues/130), [#49](https://github.com/cloga/web-agent-hub/issues/49), [#73](https://github.com/cloga/web-agent-hub/issues/73), [#114](https://github.com/cloga/web-agent-hub/issues/114), [#124](https://github.com/cloga/web-agent-hub/issues/124), [#133](https://github.com/cloga/web-agent-hub/issues/133).

## Blocker Types & Deterministic Routing

| `blockerType` | Target `state` | Key Invariants |
| --- | --- | --- |
| `ordinary_blocked` / `internal_design_bottleneck` | `auto_claimed` | Auto-claimed without user messages; registers `owner`, `deadlineAt`, `nextCheckAt`, `dependencies`, `authorizationScope`, and bounded `unblockAction`. Deduplicates within active deadline. |
| `missing_evidence` | `awaiting_readonly_evidence` | Creates at most **one** time-bounded read-only evidence task (`readonly: true`, `executionMode: 'readonly'`, `consumesReworkBudget: false`) per `(generationKey, boundHeadSha)`. Never consumes rework/pivot budget; refuses to mask P0/P1 defects or CI failures; caps redacted preview at `2400` chars (#114). |
| `internal_conflict` | `internal_conflict_recovering` | Reproducible recoverable internal append/CAS conflicts never escalate to `needs_human_decision` (even if misclassified by caller); zero human alerts, zero pending approval, at most one active takeover. |
| `l3_human_decision` | `awaiting_human_decision` | Restricted strictly to genuine L3 boundaries validated by `evaluateHumanBoundaryGate` (`l3_human_approval`, `cost_or_cloud_resource`, `product_or_safety_policy`, `interactive_auth`, `new_secret_or_credential`). Retains `owner`, `deadlineAt`, and `nextCheckAt`; out-of-scope actions fail closed (`403 L3_APPROVAL_REQUIRED`) until explicit Owner approval bound to the exact `headSha` is recorded. |
| `untrusted_ledger_hold` | `pending_ledger_audit` | Triggered when continuation root is missing/cyclic, `ledgerDigest` / hash chain fails verification, or repo/DoD/counters regressed. Holds with explicit `owner`, `deadlineAt`, `nextCheckAt`, and `sideEffectsSuspended: true` — never opens fresh budget or replays side effects. |

## Independent Critic Ledger & Atomic Bounded Pivot

- **Structured entry fields**: `evidenceId`, terminal `verdict`, `designId`, exact 40-char `reviewedSha`, DoD `criteriaDigest`, `repo`, `generation` (`batchAttempt`, `appendCount`, `deliveryKey`, `verificationRunId`, `generationKey`), structured `evidenceRefs`, verified `actor` (including registered `adapterType`: `dsh` or `copilot-cli`), and chained SHA-256 `entryDigest` / `prevDigest`.
- **Single atomic Bounded Pivot (`1/1`)**: Claimed via CAS on the canonical root work order (`store.mutateWorkOrder(rootRoomId, rootWorkOrderId, ...)`) only when **two ordered matching independent isolated rejections** target the **same `designId`**, `root.boundedPivot.count === 0`, the review satisfies `internal_design_bottleneck` + concrete `alternativeArchitecture` + all five lossless boundary invariants (`no_new_cost`, `external_contracts_preserved`, `durable_history_preserved`, `security_privacy_science_preserved`, `full_tests_and_critic_required`), and no L3 restriction applies. A third rejection never receives new pivot budget.
- **Zero-count / zero-claim gates**: Non-terminal (`in_progress` / `pending` / `in_flight`), missing evidence, late/expired runs, duplicate/replayed receipts, forged or non-independent callers, prose-only verdicts without `evidenceRefs`, wrong generation, stale `reviewedSha`, revoked host/session authority, or changed repo/DoD are rejected without counting or claiming.
- **Denied pivot durability**: Whenever an alternative design cannot start (`PIVOT_BUDGET_EXHAUSTED`, `DESIGN_ID_MISMATCH`, `LOSSLESS_ALTERNATIVE_UNAVAILABLE`, `L3_APPROVAL_REQUIRED`, `UNTRUSTED_LEDGER`, etc.), `blockedAsWork.pivotDecision` durably persists the exact `reasonCode`, `reasonDetail`, and owned time-bounded `nextAction`.

## Continuation Inheritance, Dual-Adapter Convergence & #49 Safeguards

- **Strict inheritance**: `inheritBlockedAsWorkContinuation` enforces `canAccessContinuation` ACL checks plus exact goal root, repo, DoD `criteriaDigest`, `boundHeadSha`, non-escalated `executionMode`, and monotonic cumulative `verificationAttempts` / `designRejectionCounts` / `boundedPivot`.
- **DSH + Copilot single ledger**: Both `dsh` and `copilot-cli` host receipts verify `adapterType` against the host/node registry (rejecting spoofed declarations) and write into the same canonical root ledger.
- **First handling vs. actual compensation**: `firstHandling` records the initial durable triage (`detectedAt`, `handledAt`, `handlingLatencyMs`, `resolved: false`) immutably per episode; `actualCompensations` separately records actual recovery actions while enforcing `#49` idempotency dedup, 30-minute cooldown (`HANDOFF_COOLDOWN_MS`), and 3-retry cap (`MAX_HANDOFF_COMPENSATIONS`).

## HTTP Endpoints (`api/src/functions/blockedAsWork.js`)

| Method & Route | Auth | Purpose |
| --- | --- | --- |
| `GET /api/blocked-as-work/{roomId}/{workOrderId}` | Hub Owner | Read deterministic evaluation, budget ledger, and lineage status |
| `POST /api/blocked-as-work/{roomId}/{workOrderId}/takeover` | Owner or bound enabled DSH/Copilot host | Auto-claim blocker, create read-only evidence task, track internal conflict, or register genuine L3 wait |
| `POST /api/blocked-as-work/{roomId}/{workOrderId}/evidence-task` | Owner or bound enabled DSH/Copilot host | Complete active read-only evidence task without consuming rework budget |
| `POST /api/blocked-as-work/{roomId}/{workOrderId}/critic-verdicts` | Bound enabled verifier host, `HUB_BLOCKED_AS_WORK_VERIFIER_TOKEN`, or Owner with active bound `super_master_verifier` session | Record structured Critic verdict into root ledger and atomically evaluate/claim Bounded Pivot |
| `POST /api/blocked-as-work/{roomId}/{workOrderId}/compensate` | Owner or bound enabled DSH/Copilot host | Execute bounded compensation honoring L3 approval, scope, #49 dedup, 30-min cooldown, and 3-retry cap |
| `POST /api/blocked-as-work/{roomId}/{workOrderId}/handoff` | Hub Owner | Inherit goal, repo, ACL, DoD, SHA, and cumulative budget across continuation / cross-adapter handoff |
| `POST /api/blocked-as-work/{roomId}/{workOrderId}/l3-approval` | Hub Owner | Record explicit SHA-bound Owner L3 approval |

## Synthetic Verification vs. Production Evidence Boundary

Automated tests in `api/test/blocked-as-work.test.js` verify deterministic routing, adversarial Critic gates, concurrency races, continuation inheritance, #49 dedup/cooldown, and `MemoryStore` / `AzureStorageStore` CAS parity using synthetic fixtures. Passing synthetic tests does **not** confirm live SWA deployment or real host runtime rollout (`部署` / `线上验证` remain unconfirmed until private SWA release and live verification).

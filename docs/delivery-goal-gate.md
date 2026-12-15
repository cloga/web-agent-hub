# Delivery Goal Gate (#131)

**PR merged != deployment triggered != host effective != user scenario satisfied.**

The Delivery Goal Gate provides deterministic, zero-LLM backend completion evaluation and authenticated evidence write-back across the full delivery chain. It reuses the existing work-order ledger (`store.mutateWorkOrder`), pre-merge verification & merge receipts (`superMasterVerifier`, `workOrderMergeReconciliation`), and post-deployment live E2E contracts (`api/src/lib/liveE2e.js`, `releaseStatus`) introduced in [#247](https://github.com/cloga/web-agent-hub/pull/247).

Related tracking: [#131](https://github.com/cloga/web-agent-hub/issues/131), [#133](https://github.com/cloga/web-agent-hub/issues/133), [#234](https://github.com/cloga/web-agent-hub/issues/234), [#31](https://github.com/cloga/web-agent-hub/issues/31), [#85](https://github.com/cloga/web-agent-hub/issues/85), [#98](https://github.com/cloga/web-agent-hub/issues/98), [#124](https://github.com/cloga/web-agent-hub/issues/124).

## Deterministic 8-Node State Machine

Every tracked work order evaluates eight explicit nodes in sequence:

| Node | Requirement | Never counts as evidence |
| --- | --- | --- |
| `registration` | DoD profile (`merge_only`, `cloud_deploy`, `host_rollout`) with auditable `not_applicable` reasons; active (not stopped/superseded) work order | Downgrading a declared non-exempt `live_e2e` track to `merge_only` |
| `ci_and_review` | Bound repo/PR/40-char `prHeadSha`, all 5 required GitHub CI checks green on `prHeadSha`, independent isolated Critic PASS on `prHeadSha`, explicit `approvedHeadSha === prHeadSha` for L3 | Stale CI from another commit, short-circuited Stage-1 review, unapproved L3 |
| `merge` | Confirmed server-ledger merge (`mergeState.status === 'merged'` and `releaseStatus.merged.status === 'confirmed'`) with matching `mergeCommitSha` | Worker prose / text receipts, in-flight or inconclusive merge |
| `deployment` | Authorized live deployment manifest (`status: 'confirmed'`, target & digest/version, observation after merge). Submitted receipts bind to `mergeCommitSha`; the server's production reconciler may prove that the deployed commit contains it. | Workflow dispatch/triggered status, a successful upload of an older or unrelated SHA, synthetic runs |
| `host_rollout` | For every applicable adapter (`dsh`, `copilot-cli` by default): published manifest for the verified adapter artifact (`mergeCommitSha` for legacy exact-merge evidence) and required/recommended version, an authenticated receipt per in-scope host for the deployed SHA and exact artifact version/digest, minimum shell version, active-turn deferral, and explicit prior Owner authorization when restart/shell bump is required | Single-adapter convergence, unregistered or out-of-scope host receipts, synthetic receipts, interrupting active turns, unauthorized/retroactive host restart |
| `deployment_probe` | Authorized live probe (`live_verified`, bound to the actual deployed SHA, `checkedAt >= deployedAt`, non-exempt `probeTrack` matching PR declaration; `protocol_live` requires a post-deploy server-verified probe snapshot bound by canonical digest) | Synthetic probe, pre-deploy probe, `exempt` track on live target, unreferenced `protocol_live` self-report |
| `independent_scenario` | Versioned Scenario registered by an independent acceptor (not an implementer) with verified canonical SHA-256 `digest`, executed on the actual deployed SHA (`mergeCommitSha` for `merge_only`), with converged required host versions and all required expectations passed | Implementer self-registration/self-report, tampered or weakened Scenario, replayed prior Scenario version, synthetic pass |
| `settlement` | Once-only atomic CAS settlement writing `settlementId`, `settlementDigest`, and immutable `auditChainSnapshot` | Partial node pass, duplicate settlement with a new key |

For a Critic re-review, the Hub pins the head at dispatch and uses read-only GitHub comparisons to verify ancestry and the effective PR merge base. Incremental review requires the same PR, target ref/SHA, and merge base, plus a complete linear chain of up to 25 rework commits. A verified merge in that chain requires full review. With an unchanged base, a diverged or unavailable ancestry check requires independent repair-patch verification. The Hub rechecks the verified PR target at acceptance and before dispatching a merge. A temporary read failure retries without charging a rejection or host cooldown. Isolated routing accounts for preparing and verifying orders across members alongside host heartbeats, and ranks the Super Master chat host after equally loaded eligible peers. If a room ledger is temporarily unavailable, routing uses the counts it could read and the host heartbeats.

2026-12-16 — A base SHA or merge-base SHA change requires fresh Stage-1 checks and a full independent review, but does not require owner approval on its own if the PR and target ref are unchanged. Retargeting to a different PR or ref, or retrying after drift without enough recorded evidence to rule out retargeting, still requires fresh owner approval for unified pre-merge. Once a scope change requires approval, a later same-branch retry does not remove that requirement. Other L3 gates still apply.

New Hub merge commands require a contract v2 host (DSH 0.2.106 or Copilot worker 0.2.109). The host checks the target ref and SHA immediately before squash merging, in addition to the existing GitHub head guard. GitHub does not expose an atomic target-base condition, so target changes after that final read cannot be excluded. Version 1 hosts can still provide PR-ready evidence; older receipts remain eligible for reconciliation under their original contract.

## DoD Profiles & Auditable `not_applicable`

- `merge_only`: Skips `deployment`, `host_rollout`, `deployment_probe`, and optional `independent_scenario` **only** with explicit auditable `notApplicableReasons` and **never** when the PR declares a non-exempt live E2E track (`web_live`, `api_live`, `protocol_live`, `canary_observation`). Declared `exempt` tracks still require independent GitHub docs/tests-only verification.
- `cloud_deploy`: Requires `deployment`, `deployment_probe`, and `independent_scenario` on an `authorized_live` target; marks `host_rollout` `not_applicable` with an explicit auditable reason.
- `host_rollout`: Requires `deployment`, `host_rollout` (both `dsh` and `copilot-cli` unless an adapter is explicitly marked `not_applicable` with a reason), `deployment_probe`, and `independent_scenario`.

## Safeguards, Anti-Tamper & Anti-Replay

- **Separation of duties**: Host credentials (`x-hub-host-token`) and implementer identities (`targetHostIds`, `nodes.*.hostId`, `nodes.*.execSessionId`, `mergeState.hostId`, `dod.implementerIds`) cannot register, replace, weaken, or report `independent_scenario` executions.
- **Canonical digest integrity**: Every Scenario carries a server-computed SHA-256 `digest` over its sorted-key canonical payload. Any storage mutation or inline expectation override fails closed with `SCENARIO_TAMPERED` or `SCENARIO_INLINE_OVERRIDE_REJECTED`.
- **Anti-weakening**: Scenario versions strictly increment (`1, 2, ...`), cannot swap `scenarioId`, cannot drop required expectations without an explicit independent acceptor `supersedeReason`, and invalidate prior-version execution receipts.
- **Anti-replay**: Every evidence submission requires a unique `receiptId` tracked in per-scope replay indexes (preventing one host or evidence kind from evicting another's receipts; duplicate IDs with altered payloads return `409 REPLAYED_EVIDENCE_ID`; identical retries are idempotent), an exact SHA binding for its stage, and monotonic timestamps (`deployedAt >= mergedAt`, `checkedAt >= deployedAt`, `executedAt >= deployedAt`). Host-token receipt responses return minimal acknowledgments and never expose Owner-only `evaluation` or `auditChain`.
- **Active-turn & L3 host gates**: Goal Gate never dispatches host installs or restarts. Hosts with active turns (`activeTurnsCount > 0`, `busy`, or `draining`) cannot record new effective receipts and stay in `HOST_ACTIVE_TURN_DEFERRED_*`. Restarts or `minShellVersion` bumps require an explicit Owner `host_rollout_authorization` bound to `(mergeCommitSha, targetVersion)` issued before `effectiveAt`, plus verified `shellVersion >= minShellVersion`.
- **Persistent tracking**: Every failed evaluation, rejected tamper/replay attempt, or incomplete settlement durably records `missingItems`, responsible `owner`, `nextAction`, and `nextCheckAt` on `workOrder.goalGate` via optimistic-concurrency `store.mutateWorkOrder`.

## HTTP Endpoints (`api/src/functions/deliveryGoalGate.js`)

| Method & Route | Auth | Purpose |
| --- | --- | --- |
| `PUT /api/delivery-goal-gates/{roomId}/{workOrderId}` | Hub Owner | Register or update Goal Gate DoD profile (before settlement) |
| `GET /api/delivery-goal-gates/{roomId}/{workOrderId}` | Hub Owner | Read live deterministic Goal Gate evaluation and distinguishable `auditChain` |
| `POST /api/delivery-goal-gates/{roomId}/{workOrderId}/scenarios` | Hub Owner or `HUB_GOAL_GATE_ACCEPTOR_TOKEN` (non-implementer) | Register versioned independent user Scenario with canonical SHA-256 digest |
| `POST /api/delivery-goal-gates/{roomId}/{workOrderId}/evidence` | Kind-scoped: Release/Owner (`deployment`, `host_manifest`, `deployment_probe`), Owner-only (`host_rollout_authorization`), matching enabled Host (`host_effective_receipt`), Independent Acceptor (`independent_scenario`) | Authenticated write-back updating `workOrder.goalGate` and synchronized `workOrder.releaseStatus` |
| `POST /api/delivery-goal-gates/{roomId}/{workOrderId}/settle` | Hub Owner | Execute once-only deterministic handover settlement |

## Synthetic Verification vs. Production Evidence Boundary

Automated unit and store-parity tests (`api/test/delivery-goal-gate.test.js`) verify the state machine, authentication, anti-tamper/anti-replay rules, and `MemoryStore` / `AzureStorageStore` parity using synthetic fixtures. Passing synthetic tests **never** substitutes for real production deployment manifests, live host effective receipts, authorized live probes, or independent live user scenario acceptance on a real environment.

## Automatic production reconciliation

The existing minute room sweep (also driven by authenticated host heartbeats on managed SWA) collects confirmed engine PRs merged into `main`. Orders registered as `merge_only`, or with deployment explicitly not applicable, are excluded at collection, publication, and write-back. A batch seals after 120 seconds without a new candidate, with a five-minute collection ceiling and a 24-order limit. Its durable claim in the existing Sessions table records the work-order membership and newest verified merge SHA; each order records the batch ID and target. ETag checks and idempotent work-order writes make interrupted or overlapping sweeps safe.

The batch is a reconciliation target, **not** a workflow dispatch. The private deploy repository's existing 15-minute schedule, CI/path/cooldown gates, and `deploy-swa-production` concurrency remain the only automatic upload path. The reconciler reads the cache-busted live Worker manifest at the instance's configured HTTPS `HUB_PUBLIC_URL`, resolves its abbreviated source commit in the engine repo, and only confirms a deployed SHA equal to or containing the specific PR merge. It records the first successful observation, not a guarantee against later rollbacks. An existing read credential scoped to `cloga/web-agent-hub-deploy` can add Actions diagnostics for `ai.cloga.cc`. The reader checks recent attempts, not just the newest schedule run. A confirmed upload failure bound to a covering public SHA survives skips, unreadable or in-flight runs, and is superseded by verified live deployment evidence. Missing or ambiguous evidence is inconclusive; an older or unrelated live version is unconfirmed. No new credentials or resources are required.

`releaseStatus.hostUpdated` compares fresh authenticated heartbeats to the exact adapter versions in the verified deployment covering the PR. A later PR in the same deployment can supersede the original package version; an arbitrary higher heartbeat version does not count. If DSH assets were reused, their manifest commit may precede the deployed SHA: the verifier checks ancestry, version, digest, and minimum shell version before binding that artifact. Offline, stale, or mismatched hosts cannot count as updated; some matching hosts yields `partial`. A verified diff with no adapter changes and no explicitly declared rollout yields `not_applicable`. Heartbeat checks do not replace Goal Gate's explicit artifact evidence, exact deployment-bound host receipts, shell requirements, or restart authorization.

# Super Master Fire-and-Forget benchmarks

**2026-12-12 | P1 backend and P2 Decision Inbox.** Reuse the existing Functions, ledger and pending-turn transport; no infrastructure, dependencies or adapter rollout.

## Verified references

- [Claude Code subagents](https://code.claude.com/docs/en/sub-agents): separate context windows and configurable tool access. Context isolation does not itself enforce authorization.
- [Azure Durable Functions](https://learn.microsoft.com/en-us/azure/azure-functions/durable/durable-functions-overview): persisted state, checkpoints, retries and recovery. This is a design reference, not a new dependency or an exactly-once side-effect guarantee.
- [Stripe Minions](https://stripe.dev/blog/minions-stripes-one-shot-end-to-end-coding-agents): deterministic steps interleave with agent reasoning and bounded CI feedback. Its two-CI-round bound is not the source of our existing two-rejection policy.

## Gap Analysis and executable guardrails

| Gap | Scope / executable guardrail |
|---|---|
| Main-chat head-of-line blocking and context pollution | P1: default `parallelVerification=true`; bounded Verification Packet only, no parent history. Explicit `false` retains serial behavior. |
| Replay, concurrent callbacks and interrupted dispatch | P1: ledger CAS claims delivery/run IDs; stable `sm_verify_{woId}_r{n}`, packet and turn IDs; durable enqueue before broadcast; expired preparation leases and persisted rework intents recover with the same IDs. Test concurrent claim and injected enqueue failures. |
| Self-reported completion mistaken for acceptance | P1: zero-model Stage-1 checks status, errors, Commit/PR/Run/URL/path anchors and heartbeat; independent Stage-2 inspects every DoD. Strict evidence/status gates cannot be weakened by owner policy. Never automatically approve a precheck. |
| Busy or unavailable verifier nodes | P1: ACL-filtered, healthy online idle independent node first, then least-loaded healthy alternatives / preferred fallback. No online eligible verifier or offline execution host persists escalation and a high-priority parent alert. |
| Unbounded permissions or directory growth | P1: readonly + `orchestrate_only`; backend binds ledger tools to the exact order/run and denies dispatch/stop/policy writes. Existing shared bridge and Copilot runner enforce readonly for both adapters; no adapter edits. Hide verifier sessions from default lists and the 25KB directory; archive audit records and clear queued turns on completion. |
| Routine updates bury decisions | P1: verified and automatic rework stay silent; two rejections, explicit escalation, offline or verdict-less completion alert the parent without starting a parent turn. Test both adapter envelopes and the legacy fallback. |
| Human triage and stale approval races | P2: three exclusive buckets from `workOrderInbox.js`, Ack distinct from Resolved, atomic expected timestamp/decision-version checks and optional exact delivery HEAD comparison. Four audited decision actions; not four buckets. |

## P2 Decision Inbox contract

`GET /api/super-master/work-orders` retains its existing `status`, `limit`, `offset`, summaries, `total` and `hasMore` contract. Optional `bucket=all|needs_decision|in_flight|completed_digest` intersects with `status`. `counts: { needsDecision, inFlight, completedDigest, total }` counts all ACL-visible orders **before** either filter or paging. Unresolved escalations/approval requests and failed or blocked deliveries need a decision; active verification or durable automatic rework does not. A stale `pending_delivery`/`reworking` label alone cannot hide a failed delivery. Historical terminal deliveries without independent verification remain explicitly labeled unverified, never implicitly accepted.

`POST /api/super-master/work-orders/{workOrderId}/decision` accepts Member authentication only. Required JSON: `roomId`, `action`, `idempotencyKey` (8–80 letters/digits/underscores/hyphens), `expectedUpdatedAt`, and `expectedDecisionVersion` (initially `0`). `note` is optional, at most 2,000 characters; `reject_rework` requires it. `approve` optionally accepts `approvedHeadSha`, which must exactly match the persisted delivery HEAD. Session ownership/Owner and every execution-node ACL are checked before reading or mutating decisions.

| Action | Durable effect |
|---|---|
| `ack` | `humanAckAt` / `humanAckNote`; stays in Needs Decision and sorts after unread cards. |
| `resolve` | `humanResolvedAt` / `resolutionNote`; archives an inactive terminal delivery without claiming `verified`. |
| `approve` | `humanApprovedAt` / `approvalNote` / reviewed `approvedHeadSha`; clears `pendingHumanApproval` and records an audit, but never overrides execution, security or scientific gates. An unresolved escalation stays visible until explicitly resolved. |
| `reject_rework` | Audited pending intent, then the existing safe append path with a stable append key and durable enqueue. Frozen execution mode, node ACL, room-stop and explicit risk-approval gates still apply. Success moves to In Flight. A nonappendable state returns a structured `continuation.required` reason and retained feedback; Super Master may create a safe continuation, not silently report success. |

`humanDecisions` retains the actor, action, original review fingerprint, delivery HEAD/run, timestamp and applied/failed/pending result. CAS increments `humanDecisionVersion`, preventing same-millisecond competing human decisions. Identical retries return the original audit result; key reuse for another body/member is `409`. Transient dispatch/storage failures are `503` with `retryWithSameKey`; the same request resumes its durable append rather than creating another. Any delivery change before rework CAS rejects stale feedback. Active execution/verification cannot be resolved, approved or reworked through this endpoint.

The ledger and realtime events also expose `pendingHumanDecision` with the original pending review payload and requesting member. A fresh browser owned by that member can restore the exact idempotency key, note, timestamp and revision, with an explicit **Retry original decision** control in every bucket (including In Flight after an interrupted enqueue). Other members cannot replay another member's key. Fresh append/retry executions reset current-delivery human fields for ordinary room orders as well as Super Master orders, retaining the audit so a new failure cannot inherit an old resolution.

Decisions broadcast `room.work_order` to owning/dispatching session groups and ACL-filtered member groups for multiple windows. Every outgoing work-order event includes the same server-derived `bucket`; the standalone Web view consumes it without a second classification policy. An unconfirmed broadcast returns `syncPending` and logs the failure; persisted decisions remain retryable and ordinary ledger refresh/reconnect repairs realtime gaps.

### Lossless Internal Refactor Boundary and Bounded Pivot

Internal storage, implementation and code-organization changes are L1/L2 implementation freedom, not a reason to stop or escalate, only while **all five** invariants hold:

1. No new cloud resources, paid dependencies or operating costs.
2. No break to an existing external API contract or user-visible interaction.
3. No loss or corruption of persisted historical data.
4. No weaker security, ACL, privacy or scientific gates.
5. Full local **and** cloud tests and an independent readonly Critic re-review pass (`VERDICT: PASS`) before final acceptance. Permission to start refactoring is not evidence that future tests passed.

After two consecutive Critic-rejected repairs to the **same internal design** because of architecture/budget bottlenecks (such as a storage-row capacity limit or lock contention), rather than requirements/policy disagreement, allow **at most one** replacement internal architecture. The verifier must propose a concrete alternative and automatically return internal-design-only `[WORK_ORDER_BLOCKED]` deliveries for rework, not push them straight to Needs Decision.

The existing `verify_task` evidence string supports adapter-independent multiline classification:

```text
reviewFinding: internal_design_bottleneck
internalDesign: single-table-row-v1
alternativeArchitecture: Move immutable history into existing blob storage and CAS a bounded index pointer.
losslessBoundary: no_new_cost, external_contracts_preserved, durable_history_preserved, security_privacy_science_preserved, full_tests_and_critic_required
```

Only the bound isolated verifier's second consecutive rejection with a matching persisted design, complete boundary markers, no pending human approval, and no prior pivot may bypass the ordinary two-rejection circuit breaker **once**. CAS persists `boundedPivot.count=1`, the alternative, originating run and time. The existing durable automatic append carries the new direction and all validation gates. A subsequent rejection escalates; normal, malformed, missing-invariant, different-design or non-isolated rejections retain the existing circuit breaker. An explicitly classified untried internal redesign cannot masquerade as `self_heal_exhausted`.

The bounded verification packet carries pivot state and prior design classification. Appends/retries retain the budget. Every continuation must supply `continuationOf: { roomId, workOrderId }` in the API, or a separate `continuationOf: <roomId>/<workOrderId>` prompt line supported by both existing adapters. A claimed count in prose is not inherited authority. The server verifies source session/node ACL, unchanged repository, no execution-mode escalation, and retained acceptance criteria before persisting `continuationOf` and the canonical `pivotRoot`. Missing/unreadable lineage fails closed, not to a zero-count budget. Verification refreshes the root budget for its packet and each pivot decision; sibling continuations atomically claim the **same root** slot with an originating work-order/run key, so concurrent dispatch cannot consume two pivots. Nonappendable continuation remains governed by the existing safe dispatch/risk gates. Genuine new resource/cost or paid dependency decisions, weakening safety/privacy/science (never silently authorized), product-direction choices, OAuth/2FA/new credentials, L3 production/scientific approval, unreachable hosts, or failed/exhausted authorized recovery are the human boundaries.

The existing ledger entry opens `web/decision-inbox.js`: three counted tabs, red decision-only topbar badge, inline feedback, folded evidence/history, safe GitHub anchors, stop and session/group navigation. Drafts and evidence disclosure survive realtime updates. Mobile layouts are single-column with 16px feedback inputs and 36px+ actions; all three themes inherit existing semantic tokens. No host adapter rollout is required.

**Limits:** archival retains evidence, not deletion. Readonly inspection cannot run shell-based CI; inspect persisted CI/PR/file evidence, reject missing evidence or escalate genuine blockers. The 30-minute verifier lifetime is separate from execution-turn liveness.

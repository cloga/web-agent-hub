# PR Governance Patrol

Implements the P0 first slice of Issue #124 (part of roadmap #133; Refs #98, #31, #49): a zero-model, 15-minute backend patrol that reverse-scans all open Pull Requests (including Draft PRs and ledger-unlinked PRs) across every member-authorized visible GitHub repository.

## Policy & Non-Destructive Boundaries

- **Zero model calls during monitoring**: The scan is deterministic GitHub `GET` readback and storage reconciliation. Scheduled runs can enqueue a separate, read-only owner Super Master turn only for a persistent exception.
- **Read-only on GitHub**: Never comments, labels, approves, merges, or closes PRs.
- **Unlinked PRs stay `pending_review`**: Open PRs without a matching same-repo work order in the delivery ledger are marked `ledgerState: "unlinked"` and `governanceStatus: "pending_review"`. They are never auto-claimed, written back to GitHub, closed by age, or redispatched.
- **No age-based closure and no hard PR count cap**: Pagination follows GitHub `Link: rel="next"` across all pages (accepting both `/repos/<owner>/<repo>/...` and GitHub's numeric `/repositories/<repoId>/...` links bound to the exact repository ID, with cycle protection and `redirect: "manual"`). Every open PR is persisted in its own Azure Table row so PR counts are not bounded by a single-row payload limit.
- **Workspace-derived repository ACL**: Authorized visible GitHub repositories are discovered strictly from non-hidden `workspaceTree` entries on accessible, enabled hosts (never from user-writable `session.projectRepo` fields).

## Readback States

Every authorized visible repository records one of three explicit readback states (or `unpatrolled` before its first run):

| State | Meaning | Effect on Tracked PRs & Timers |
| --- | --- | --- |
| `complete` | All open-PR pages fetched and validated without truncation or error (including an actual empty `[]` list). | Updates open PR rows, removes PRs confirmed closed/merged, advances evidenced timers for PRs whose check-runs are also `complete`. |
| `unreadable` | HTTP `429`, rate-limited `403`, `5xx`, `3xx` redirect, timeout (including mid-body stream timeout), network error, invalid JSON/payload, cyclic/invalid `Link`, or truncated pagination. | Preserves existing tracked PR rows, saves a diagnostic `pageCheckpoint` when mid-pagination, and **pauses timing**. |
| `permission_denied` | HTTP `401`, non-rate-limit `403`, or `404` (private or inaccessible repository under current credentials). | Preserves existing tracked PR rows and **pauses timing**. |

At the PR level, if check-runs are incomplete (`runs.length < total_count`, truncated, timed out, or permission-denied), `observationState` is set to `incomplete_checks`, `unreadable`, or `permission_denied` and that PR's timers are likewise **paused**.

## Evidenced Timing & Deduplicated Alerts

Timers advance **only** across consecutive `complete` observations (`[t_complete_prev, t_complete_now]`). Any unknown window (`unreadable`, `permission_denied`, or `incomplete_checks`) clears `lastTickAt`, adds `0 ms` during the unknown gap and on the first recovery tick, and never counts as continuous unmanaged duration.

- **Unmanaged follow-up milestones**: `2h`, `24h`, and `48h` of evidenced unmanaged duration for open PRs without an active managing work order (`unlinked` or linked only to non-live work orders). Deduplicated per `(repo, prNumber, unmanagedStreakId, milestone)` in persisted per-PR storage rows so restarts never emit duplicate alerts.
- **Ready + gate-satisfied unhandled reminder (`ready_gate_30m`)**: Tracked separately in `readyUnhandled` for non-draft open PRs whose complete check-runs all passed (`total > 0 && passed === total`), are not marked dirty/blocked, and remain unhandled for `>= 30 minutes` of evidenced duration. Strictly bound to `headSha` (a new commit resets the 30-minute timer for the new SHA).

## Wave 2: Triage and Blocked-as-Work (#124, #130, #129)

- `triageActions` projects the four milestones as pending-review items. Their IDs bind repository, PR number, full head SHA, and milestone, independently of P0's alert dedupe. An unmanaged milestone must be confirmed again on the current head; it still uses P0's evidenced PR-level duration. Only linked PRs can expose a `wakeSignal`. Consumers deduplicate by `id` and ignore signals after `expiresAt` (one patrol interval); reads do not renew them. Unlinked PRs get `review_unlinked_pr` only, with no owner claim or wake signal.
- `blockedWork` distinguishes `in_progress` (for example CI pending), `needs_rework` (confirmed CI failure or conflict), `inconclusive` (missing or unreadable evidence), and `human_decision` (an explicit current-head ledger boundary). Each item publishes responsibility, a next action and review timing. Exact work-order evidence identifies the responsible order; absent or ambiguous attribution routes to governance review. Repository visibility, work-order ACLs, and exact head/generation bindings are rechecked on projection. Recommendations cannot create turns, consume rework or pivot budgets, declare a Critic verdict, or bypass CI/approval.
- Each PR-specific probe budget allows at most three reservations, no more often than every 15 minutes, within a fixed 45-minute window for an unresolved gap. Missing/unreadable evidence and missing mergeability have separate budgets. The open-list and check-run reconciliation continues on its normal schedule. Only after checks pass, if the list lacks mergeability evidence, a reserved GitHub PR detail `GET` verifies the same repo, open PR, base and head before using the result. Unresolved probes become `exhausted_unconfirmed` with no next probe; a conclusive observation may end the episode. A complete inventory with zero check runs is evidence that checks are missing, not green CI. It prevents Ready timing but does not stop the unmanaged timer. For linked work orders, the patrol projects existing generation-bound sweep/merge-reconciliation state; it never restarts those probes or allocates new work-order budget.
- The patrol rotates through up to four owner-visible running orders per repo per run. A PR can be bound by the current turn's delivery (including rework or follow-up appends), its persisted wait binding or execution receipt, or, for an initial delivery, a same-order Issue link with exactly one PR. Conflicting evidence is rejected. Absence from the complete open inventory is not proof of merge: a separate GitHub receipt must confirm the same PR and any recorded head/base, after dispatch and at least five minutes before reconciliation. A recent terminal receipt must also age five minutes; a live turn, pending dispatch, or unexpired wait protects execution from stale inference.
- Reconciliation closes that delivery generation, records the merge SHA and timestamp, and retires its obsolete verification and rework intents. The normal queue sweep can release path locks and honor terminal or PR-merged dependencies. `merged_externally` is not a Critic verdict, does not satisfy `verified` dependencies, and does not clear a human decision or approval boundary.
- Scheduled runs wake the owner Super Master only on evidenced stalls (Ready unhandled for 30 minutes, persistent rework or exhausted evidence, two hours unmanaged, or an unresolved merged execution). The existing storage CAS allows at most one wake per owner and source per hour. Alerts do not authorize a merge, redispatch, or human-boundary override.

## Storage, Cursor & Restart Safety

Reuses existing `WebAgentHubSessions` (`store.sessionsTable` on `AzureStorageStore`, with an identical CAS `WeakMap` table emulator on `MemoryStore`) with zero new cloud resources or dependencies:

- `pr_gov_cursor` / `<scopeHash>`: patrol lease (`4m` TTL on native/manual runs, `30s` on bounded host heartbeats), 15-minute schedule (`nextDueAt`), `inProgressRunId`, `completedReposInRun` mid-run checkpoint, `repoCursor`, and diagnostic `pageCheckpoint`. The lease is extended per completed repository and checked before writes. Runs always fetch from page 1; cursor fields are filtered against currently authorized repositories on read.
- `pr_gov_repo_<scopeHash>` / `<repoHash>`: per-repo readback state and pagination metadata.
- `pr_gov_pr_<scopeHash>_<repoHash24>` / `pr_<10-digit-number>`: per-PR evidenced timing state and deduplicated alert watermarks (partition-isolated per member and per repo).
- `pr_gov_head_<scopeHash>_<repoHash24>` / `pr_<10-digit-number>_<headSha>`: CAS-reserved probe state and up to four triage watermarks for a PR head. Closed PRs leave the open projection, but the per-head watermarks prevent replay if the same PR and head return.

## Endpoints & Schedule

- **Timer trigger**: `prGovernancePatrolSweep` (`0 */15 * * * *`) runs `runPrGovernancePatrolTick` across configured members with visible GitHub workspaces, respecting each member's 15-minute schedule and ETag lease.
- **Managed SWA fallback**: Authenticated host heartbeats run the same tick in parallel with existing maintenance inside its unchanged deadline. The persisted member schedule and leases apply to both triggers.
- **`GET /api/super-master/pr-governance[?repo=owner/repo]`**: Authenticated read-only snapshot (`Cache-Control: no-store`). Supports member session auth and main Super Master host auth (rejects verifier/lead-triage roles and hidden/restricted repos with `403`). Makes zero GitHub requests and zero storage mutations.
- **`POST /api/super-master/pr-governance`**: Controlled zero-model patrol run for the caller's authorized visible repositories (optional `{ "repo": "owner/repo", "respectSchedule": false }`). Returns `409` if a patrol lease is already active.

## Verification Boundary

Unit and parity tests (`api/test/pr-governance-patrol.test.js`) provide **synthetic verification** using injectable clocks, mocked GitHub pagination/error responses, and both `MemoryStore` and `AzureStorageStore` (including cold-restart storage persistence). Synthetic verification does **not** prove live production deployment or scheduled Azure timer execution until independently observed in production.

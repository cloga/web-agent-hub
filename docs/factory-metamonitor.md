# Factory Metamonitor & Isolated Fault-Injection Drill

Tracks **#132** (Refs **#133**, **#124**).

## Purpose

When a control plane stops heartbeating, the failed process cannot vouch for its own health. The factory metamonitor independently audits the Hub's four core control planes, records deduplicated alerts with unique ownership and bounded next actions, and ships a repeatable isolated fault-injection drill suite.

### Non-Goals

- Never injects faults into production or bypasses L3 human approvals.
- Adds zero new Azure resources, storage tables, or paid dependencies.
- Uses zero LLM/model calls during supervision and never triggers deployments or replays side effects. A scheduled check may separately enqueue a Super Master turn for bounded, reversible L1/L2 orchestration on a persistent P0. The turn cannot edit local files, self-merge, deploy directly, or bypass L3 or the existing delivery gates.

## Monitored Control Planes & Explicit States

`api/src/lib/factoryMetamonitor.js` evaluates four planes independently:

1. **`roomBatchSweep`** — Reads the persisted sweep maintenance row (`room-batch-sweep`) directly without claiming or extending its lease; detects missing receipts, missed 60s cadence windows, repeated `slowRooms` failures, and sweep execution anomalies.
2. **`schedulerFollowup`** — Audits blocked dependencies, follow-up hooks, merge receipt reconciliation, and triage or host-restart handbacks. It flags orders verified for more than 15 minutes when the latest accepted delivery's PR is still open at the known head and has no in-flight merge receipt or active merge order. The monitor first excludes matching merge confirmations, pending human approvals, and read-only reports, then checks up to eight distinct PRs per tick using read-only GitHub lookups. Excess candidates rotate across ticks; a skipped or unavailable lookup does not clear an existing verified-merge stall. `verifiedMergeChecks` distinguishes unavailable or deferred lookups from confirmed open PRs. If the bounded stall ledger overflows, the alert stays open until a full clean rotation. No alert authorizes a merge.
3. **`verification`** — Audits verification stalls, expired leases, unflushed rework/escalation flags, and runtime failures. It also flags recent Super Master write orders with `premerge_repo_unconfigured`: their targets passed the unified pre-merge capability check, but no valid repo allowlist was configured when the order was negotiated.
4. **`cadence`** — Audits `daily_proactive` (24h) and `weekly_dreaming` (7d) tasks on each member's authoritative Super Master session for missed trigger windows, expired claim leases, stale action reservations, and explicit disable switches.

Each plane reports exactly one explicit state:

| State | Meaning | Reported as `ok: true`? |
| --- | --- | --- |
| `healthy` | Within expected cadence and zero unhandled stalls/failures | Yes (only when all 4 planes are `healthy`) |
| `missed_trigger` | Heartbeat missing/stale or overdue item not advanced within SLA | No (`P0`) |
| `failed` | Exhausted recovery/reconciliation, crashed lease, or runtime failure | No (`P0`) |
| `unreadable` | Independent storage or GitHub read failed or returned malformed state | No (`P0`) |
| `paused` | Explicitly paused via `HUB_FACTORY_PAUSED_PLANES` or disabled cadence switches | No (`P2`, auto-action suppressed) |

Paused and unreadable states are never collapsed into `healthy`, and never trigger duplicate recovery actions.

The room sweep checkpoints discovered priority IDs before reconciling orders, even when discovery finishes without moving the cursor. Known due PR-base retries can run during a slow room's regular-scan cooldown, including for orders in rolled Super Master phases that still resolve to an authorized successor. If a sweep cannot reserve at least one second for GitHub reads and another second to persist the result, the retry remains due without spending a read attempt. Follow-up flush failures cool down only their routing bucket, not the room scan.

Cross-host follow-up wakes use the Super Master host health checks and require a current heartbeat, confirmed Copilot SDK and read-only capability, authorization, and live model entitlement. The Hub rechecks these before delivery, including on host polls. If no host qualifies, a low-risk wake without a live owner catalog can use the owner session default; high-risk wakes and explicit model locks never use that fallback.

The incomplete-goal audit excludes a current-generation external merge only when no approval, execution, follow-up, or Goal Gate settlement remains pending. Outstanding work stays visible with an owner and next action; the merge receipt never counts as independent verification.

### Queued prerequisite recovery (2026-12-16, #325)

The queue follows `supersededBy`, `continuationOf`, `pivotRoot`, and current PR bindings within the same room, repository, and owner. It preserves `dependsOn` and shows the actual successor in `dependencyState.blockers`. Unreachable branches propagate to all affected descendants from the same snapshot. A merged work order no longer reserves write conflicts during closeout, but a queued or running append keeps those locks and prevents earlier merge evidence from satisfying a work-order dependency. An explicit `pr_merged` dependency still means that the named PR was merged.

After 15 minutes without execution or a live verification, rework, or triage lease, the persisted monitor tick can CAS-reanchor a queued dependency or mark it ready. The alert window follows the causal failure through queued intermediaries and successors; a recent completion, lease expiry, or restart delays the alert for its descendants. If a replacement satisfies the dependency, the promotion alert waits at least 15 minutes from that replacement's transition. A rejected predecessor cannot satisfy or keep a successor's dependency alive. PR lookups are scoped to a quiet lineage, not to other dependencies on the same queued order. The order retains `dependencyRecovery` with the timestamp and resolved anchors. The room scheduler selects an eligible host and rechecks dependencies under its dequeue lease before dispatch. Only confirmed broken lineages are grouped under `queued_blocked_dead_prereq`; successful recovery needs no model wake. The monitor limits each tick to eight repair writes and eight distinct stale-prerequisite PR lookups.

The scheduler owns the "waiting for a healthy host" state. Until routing changes, repeated checks preserve the wait reason and timestamps without writing the order, consuming repair budget, or reporting a stalled promotion. The monitor can record newly confirmed quiet-lineage evidence without replacing that wait state or dropping still-valid sibling receipts.

Verified references: [Argo DAG dependencies](https://argo-workflows.readthedocs.io/en/latest/walk-through/dag/) and [Kubernetes controller reconciliation](https://kubernetes.io/docs/concepts/architecture/controller/) (2026-12-16). The dependency and metamonitor tests enforce bounded traversal, same-pass propagation, idempotent CAS, and fail-closed GitHub reads. Revisit if work-order identity, PR evidence, or lease ownership changes. An external workflow engine or a model-driven repair would duplicate the existing queue and lease authority.

## Alert Deduplication, Ownership & Storage Reuse

**Lead-triage closure (2026-12-17):** Owner chat notices show the order title, any bound repo/PR, redacted failure details, and a Decision Inbox action. The existing per-order ledger deduplicates notices; a reserved continuation, linked follow-up, or superseding order suppresses them. Lead reassignment reports the one-per-lineage cap separately from timeout continuation, and explicit single-host GitHub push/profile auth blockers use the host recovery budget before generic triage.

- **Storage reuse**: Persists metamonitor heartbeats and deduplicated alerts under row key `!factory-metamonitor:state` in the existing `WebAgentHubSessions` table (via CAS-protected `getProtocolProbe` / `saveProtocolProbe`). Because `sanitizeId` strips `!`, this key cannot collide with any host probe.
- **Deduplication**: Keyed per plane and state (`plane:<plane>:<state>`). Repeated checks increment `occurrences` and refresh `lastSeenAt` while preserving the original `alertId`, `firstSeenAt`, unique `owner`, `deadlineAt` (`firstSeenAt + 15m` for P0), and bounded read-only `nextAction`.
- **SLA targets**: P0 detection `<= 5 min` with the 1-minute native timer; the best-effort 5-minute Managed SWA fallback adds heartbeat jitter and depends on a host being online. P0 first persistent disposition targets `<= 15 min`. `cadence` uses a `5m` grace window aligned with `HEARTBEAT_CADENCE_INTERVAL_MS` (`api/src/functions/hosts.js`).
- **Exception wake (2026-12-19)**: A P0 still present at least five minutes after first observation routes its causes to each active Project Lead. Chief receives alerts with no project causes or with `hasGlobalCause: true`, including mixed project/platform alerts. An archived or unavailable Lead is not a reason to wake Chief. A single-project report still carries `projectId`; persisted cause samples stay bounded independently of live routing.
- **Repeat suppression (2026-12-19)**: Per recipient and source, the existing lease and CAS reservation apply a 60-minute minimum between changed findings and a 4h → 12h → 24h cadence for unchanged findings. The SHA-256 covers the complete, sorted, deduplicated cause IDs before prompt or persisted-report sampling. Lead uses its own project causes; Chief uses distinct platform and unattributed causes. Clock, lag, and occurrence counts do not enter the fingerprint. Accepted or uncertain dispatches retain backoff; a confirmed rejection or withdrawal restores the prior slot by ownership-checked CAS without touching other sources or losing legacy deadlines. Revisit this invariant when finding schemas or queue outcomes change.
- **Reasoning**: Project Lead patrols and Chief's PR-governance advisory request `low`; the Chief factory orchestration turn requests `medium`. A zero-side-effect queue retry retains the explicit turn override. Manual checks do not enqueue patrol turns.
- **Wake authority**: `factory_metamonitor` requests `autopilot` for Hub orchestration while the host stays read-only for local tools. Retries and queue carry-over on reset keep that restriction. A queued wake runs on its own turn, never by steering a running turn or as a handover instruction. It checks live GitHub and Hub ledger evidence before disposing verified-satisfied or obsolete `wake_pending` hooks, stopping verified superseded orders where safe, or dispatching, appending, or rerouting bounded remediation. The [L1/L2/L3 matrix](research/2026-12-17-risk-tier-autonomy-formula.md) sets the limit: protected agent-policy changes and other L3 actions stop for the owner, with approval bound to the exact head SHA for a PR. The metamonitor cannot grant that approval or replace CI, Critic, or the Hub merge executor.

**Post-deploy canary (`canary_observation`)**: Confirm the serving manifest, then observe naturally occurring factory and PR patrols in the owner scope for up to 30 hours. Correlate health alerts, wake-probe reservations, and DSH/Copilot turn receipts: project-only findings must reach only their matching active Leads, mixed findings must also reach Chief, repeat fingerprints must not dispatch before the applicable deadline, and the requested effort must match the source. Do not induce alerts or queue synthetic model turns. Missing eligible observations are not a pass.

## Independent HTTP & Timer Surface

Registered automatically by Azure Functions v4 in `api/src/functions/factoryMetamonitor.js`:

- `GET /api/super-master/factory-health` — Owner-authenticated, strictly read-only live audit across all four control planes (optional `?plane=<id>&includeResolved=1`). Performs zero storage writes, zero model calls, and zero side effects.
- `GET /api/super-master/factory-health/heartbeat` — Owner-authenticated read of the metamonitor's own persisted heartbeat so an external probe can detect metamonitor silence itself.
- `POST /api/super-master/factory-health/check` — Owner-authenticated manual metamonitor tick. Persists the heartbeat, deduplicated alert ledger, and any bounded dependency-state repairs (`readOnly: false` when a queued order was updated). It does not dispatch work.
- Timer `factoryMetamonitorSweep` (`30 */1 * * * *`) — Independent 1-minute timer offset 30s from `roomBatchTimeoutSweep` (`0 */1 * * * *`).

> **Managed SWA Hosting Note:** Azure Static Web Apps Free SKU Managed Functions do not execute `app.timer`. Authenticated host heartbeats run the same check about every five minutes within the existing heartbeat maintenance budget and share a 30-second Azure Table lease with the native timer. Only a persisted check advances the schedule. A timeout or lost claim can retry after the short lease instead of skipping a full check interval. A wake failure does not invalidate a persisted health check. No additional service is needed. An independent probe can still read `GET /api/super-master/factory-health/heartbeat` to detect silence when no hosts are heartbeating.

## Repeatable Isolated Fault-Injection Drill

`scripts/run-factory-fault-drill.mjs` runs an end-to-end isolated drill with zero browser sessions, zero user messages, and zero manual follow-up, using controlled substitutes for deployment, GitHub PR reads, host transport, and Critic evaluation.

### Scenarios Covered

1. Independent heartbeat stop on each of the four control planes (`roomBatchSweep`, `schedulerFollowup`, `verification`, `cadence`), plus `paused` and `unreadable` truthfulness checks.
2. DSH (`adapterType: 'dsh'`) and Copilot CLI (`adapterType: 'copilot-cli'`) host restart interruptions and alternate-host failover.
3. CI failure with bounded rework and green recovery.
4. Independent Critic `P1` rejection with bounded rework and advisory-`P2` pass.
5. Stale/out-of-order and duplicate merge receipts, missing merge receipt reconciliation via read-only GitHub PR reads (zero host merge replay), and controlled deployment probe verifying duplicate release submissions execute at most once (`duplicateProductionDeploys: 0`).
6. Cold-start control-plane process restart verifying durable alert deduplication and 100% incomplete-goal ownership coverage.
7. True L3 human-approval gate sample verifying merge/deploy stops at the authorization gate (`l3Bypassed: 0`, `falseCompletions: 0`).

### Running the Drill

Accelerated synthetic 24h regression (fast, deterministic; explicitly marked `clockMode: "accelerated_synthetic"`, `isReal24hWallClockRun: false` — **does not substitute for a real continuous 24h wall-clock acceptance run**):

```bash
node scripts/run-factory-fault-drill.mjs --json
```

Real continuous 24h wall-clock run in an authorized isolated environment:

```bash
node scripts/run-factory-fault-drill.mjs --mode=realtime --hours=24 --output factory-drill-24h-report.json
```

# Kubernetes-inspired Agent Cluster control plane

- verified_at: 2026-12-17
- recheck_trigger: Changes to heartbeat freshness, machine identity, repo-bound authentication, or dispatch ownership.
- tracking_issues: #448, #456
- related_assets: `api/src/lib/hostCapacity.js`, `api/src/lib/clusterModel.js`, `api/src/lib/workOrderDequeueRouting.js`, `api/src/lib/workOrderClaim.js`, `api/src/functions/clusterTopology.js`

## Problem and decision

Web Agent Hub is evolving from individually managed "pet hosts" into an Agent Cluster Orchestrator. `hostId` is still the stable routing and ACL key, but it conflates three things that change independently:

| Layer | Key | Owns |
| --- | --- | --- |
| Machine / Node | `machineGroupId` | CPU, RAM, disk, network boundary (corpnet, home, cloud VM), and local toolchains (`node`, `git`, `python`, `playwright`, `az`). |
| Runtime / RuntimeClass | `hostId` and `adapterType` | Copilot CLI or DSH, SDK capabilities, active and queued turns. Multiple runtimes can share a machine. |
| Identity & Quota / Secrets & Quotas | Profile and binding, independent of `hostId` | GitHub accounts (`cloga`, `lochen_microsoft`), Copilot Premium Quota, and WorkIQ/Azure credentials. Topology reads report status, never credentials. |

Keep the existing Azure Functions, storage, and dispatch path. These are control-plane concepts, not a proposal to run Kubernetes or provision any new cloud resources.

## Patterns, ranked by performance > cost-efficiency > UX

1. **[Node](https://kubernetes.io/docs/concepts/architecture/nodes/) / [RuntimeClass](https://kubernetes.io/docs/concepts/containers/runtime-class/) / [Secret](https://kubernetes.io/docs/concepts/configuration/secret/)**: group by machine to avoid counting the same CPU/RAM twice; account for runtime demand separately. Reuse machine-group auth and converge toward atomic per-machine auth operations without conflating repo-scoped identity or quota.
2. **NodeConditions & [Taints / Tolerations](https://kubernetes.io/docs/concepts/scheduling-eviction/taint-and-toleration/)**: explain `Ready`, `MemoryPressure`, `AuthDegraded`, and tooling failures (`ToolingLimited` now; `ToolchainMissing` and `DiskPressure` when explicit probes exist). Separate hard `NoSchedule` constraints from `PreferNoSchedule` ranking. A repo push still requires its authorized profile.
3. **[Controller / Reconciliation Loop](https://kubernetes.io/docs/concepts/architecture/controller/)**: extend deterministic failover, stalled verification retry, and merge reconciliation as idempotent, zero-LLM convergence loops. Fence retries so they cannot duplicate already-committed effects.
4. **Work-Queue / Pull-Claim**: let newly recovered nodes claim compatible work from the existing ledger through Hub events rather than worker polling. Reuse ACLs and dispatch leases; a claim must not bypass dependencies or conflict fences.
5. **Cordon / [Drain](https://kubernetes.io/docs/tasks/administer-cluster/safely-drain-node/) / [PodDisruptionBudget](https://kubernetes.io/docs/concepts/workloads/pods/disruptions/)**: cordon before maintenance to reject new automatic work; later, wait for active work to finish or checkpoint and limit simultaneous disruptions before rebooting or upgrading. Cordon itself does not cancel or migrate work.

## Lossless rollout

1. **Phase 1 — observe and filter (this change).** Derive topology from `machineGroupId`, fresh `loadSummary`, heartbeat capacity, and existing probe metadata; older hosts without a group remain standalone and missing/stale samples stay unknown. Machine CPU and RAM are the maximum fresh reported readings, not sums. At 90% memory an eligible sibling sample also blocks automatic routing on that machine. Cordon is per runtime (cordon each member for machine maintenance). The owner-only `GET /api/cluster/topology` returns machine and runtime conditions without profile identifiers, paths, or free-text diagnostics. `lastTransitionTime` is the persisted cordon toggle time, an observation/expiry time for heartbeat-derived conditions, or `null` when unknown; Phase 1 keeps no condition history. `POST /api/cluster/hosts/{hostId}/cordon` accepts `{ cordoned: boolean, reason?: string }` and leaves heartbeat freshness untouched. Existing explicit targets remain a maintenance/recovery override without relaxing ACLs or write-readiness checks. The global directory adds only an optional `cordoned: true` when it fits its existing budget.
2. **Phase 2 — claim and reconcile.** Retain immediate push when an eligible candidate is available. If otherwise matching candidates are temporarily unavailable, keep the same dispatch identity, candidate shortlist and repository requirements in `queued_blocked` with `dependencyState.waitingOn: 'host'` once dependencies are satisfied. Do not write a target or create an execution session until a claim wins. A reported bridge backlog is saturation; Hub does not infer a runtime's configurable slot count from the number of active turns. Explicit push/maintenance routing remains unchanged; automatic claims cannot steal a pinned order or tolerate its taints.
3. **Phase 3 — drain and bound disruptions.** Introduce machine-level maintenance intent that cordons the member runtimes, respects active-turn and checkpoint signals, and sequences disruption by remaining ready capacity. Reconcile restart/upgrade receipts deterministically. Roll back to Phase 1 cordon and existing push dispatch without rewriting host IDs, credentials, sessions, or queued work.

## Phase 2 capacity events and fences

| Trigger | Hub observation |
| --- | --- |
| `turn.done` / `turn.error` | An assigned host's durable terminal receipt settles the turn. Display-only PubSub frames, background waits and synthetic orphan recovery do not release capacity. Both adapters already use the same receipt path. |
| `host_online` | A committed heartbeat brings an offline runtime back online, or reports a new healthy runtime epoch. |
| `uncordon` | The owner-only cordon endpoint commits a `true -> false` transition, not a repeated `false` write. |
| `heartbeat_recovery` | A fresh heartbeat clears observed memory pressure (below 90%), execution/auth degradation or a backlog/drain. Memory recovery also notifies sibling runtimes; current machine-group pressure is rechecked on claim. Steady-state heartbeats do not start a claim scan. |

The Hub coalesces overlapping notifications per host and deduplicates replayed events in process. It drains pending transitions in bounded batches, including transitions that arrive during a follow-up pass. Each pass inspects up to 12 queued references and stops at one committed assignment, even if subsequent turn delivery fails. Work-order row projections use the existing Sessions table, not a separate queue or index table. A claim authenticates the current member/room and host/workspace scope, rechecks verified toolchain/push readiness, taints, dependencies and pending human approval, then acquires the existing `dequeueLease` by CAS. The winner must still own the unexpired lease and the same queued snapshot to publish the route and submit the durable `turn.start`. Conflict checks include active writers and other live dequeue leases across rooms in the same repository; incomplete bounded reads fail closed. L3 merge approval remains a separate, SHA-bound gate.

There are no new recurring timers, worker polls, LLM calls, Azure resources or tables. The event read budget is a deadline, not a row cutoff: Azure follows sparse continuation pages, skips projected non-conflicting history and checks unprojected rows. Dependency evaluation sees the room's full lineage, independent of historical row count. A failed or interrupted proof does not authorize dispatch or replace conflict blockers with a host wait. The existing deterministic sweep and durable delivery recovery remain in place; older queued rows become event-addressable after a normal ledger write. Diagnostics contain trigger, host ID, counts and blocker codes only (not credentials, repository paths or order content).

An unassigned order remains accessible to its creator or an owner with room access after stop or retirement; this does not change lifecycle restrictions or make it claimable. A queued single-delivery order owns its existing executor reservation from publication through assignment. Super Master policy confirmation is stored separately from human high-risk approval and does not satisfy it.

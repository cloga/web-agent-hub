# Kubernetes-inspired Agent Cluster control plane

- verified_at: 2026-12-17
- recheck_trigger: Changes to heartbeat freshness, machine identity, repo-bound authentication, or dispatch ownership.
- tracking_issue: #448
- related_assets: `api/src/lib/hostCapacity.js`, `api/src/lib/clusterModel.js`, `api/src/lib/workOrderDequeueRouting.js`, `api/src/functions/clusterTopology.js`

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
4. **Work-Queue / Pull-Claim**: in the next phase, let idle or newly recovered nodes claim compatible work from the existing ledger rather than relying exclusively on push. Reuse ACLs and dispatch leases; a claim must not bypass dependencies or conflict fences.
5. **Cordon / [Drain](https://kubernetes.io/docs/tasks/administer-cluster/safely-drain-node/) / [PodDisruptionBudget](https://kubernetes.io/docs/concepts/workloads/pods/disruptions/)**: cordon before maintenance to reject new automatic work; later, wait for active work to finish or checkpoint and limit simultaneous disruptions before rebooting or upgrading. Cordon itself does not cancel or migrate work.

## Lossless rollout

1. **Phase 1 — observe and filter (this change).** Derive topology from `machineGroupId`, fresh `loadSummary`, heartbeat capacity, and existing probe metadata; older hosts without a group remain standalone and missing/stale samples stay unknown. Machine CPU and RAM are the maximum fresh reported readings, not sums. At 90% memory an eligible sibling sample also blocks automatic routing on that machine. Cordon is per runtime (cordon each member for machine maintenance). The owner-only `GET /api/cluster/topology` returns machine and runtime conditions without profile identifiers, paths, or free-text diagnostics. `lastTransitionTime` is the persisted cordon toggle time, an observation/expiry time for heartbeat-derived conditions, or `null` when unknown; Phase 1 keeps no condition history. `POST /api/cluster/hosts/{hostId}/cordon` accepts `{ cordoned: boolean, reason?: string }` and leaves heartbeat freshness untouched. Existing explicit targets remain a maintenance/recovery override without relaxing ACLs or write-readiness checks. The global directory adds only an optional `cordoned: true` when it fits its existing budget.
2. **Phase 2 — claim and reconcile.** Feed the same eligibility model into a fenced pull-claim loop and existing deterministic failover/retries. Shadow claim decisions before enabling writes, retain push as fallback, and preserve the existing work-order identity, pending events, and dispatch leases. Consume machine-group GitHub auth and OAuth `refresh_token` outcomes as status only, and layer Copilot Quota reporting into identity-aware selection without exposing tokens or rerouting under a different account.
3. **Phase 3 — drain and bound disruptions.** Introduce machine-level maintenance intent that cordons the member runtimes, respects active-turn and checkpoint signals, and sequences disruption by remaining ready capacity. Reconcile restart/upgrade receipts deterministically. Roll back to Phase 1 cordon and existing push dispatch without rewriting host IDs, credentials, sessions, or queued work.

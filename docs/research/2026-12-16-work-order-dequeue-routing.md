# Healthy-host selection for blocked work orders

- verified_at: 2026-12-16
- recheck_trigger: Changes to heartbeat capability semantics, work-order room/host ACLs, or queue lease ownership.
- related_assets: `api/src/lib/workOrderDequeueRouting.js`, `api/test/work-order-dequeue-routing.test.js`, `api/test/work-order-dependencies.test.js`

## References and decision

- [Kubernetes Scheduling Framework](https://kubernetes.io/docs/concepts/scheduling-eviction/scheduling-framework/) separates filtering, scoring, and binding; unschedulable work returns to the queue.
- [Nomad scheduling](https://developer.hashicorp.com/nomad/docs/concepts/scheduling/how-scheduling-works) treats health and constraints as feasibility checks before ranking by affinity and resource use.

Adopt that separation inside the existing atomic dequeue lease; do not introduce new scheduling infrastructure, rebalance an eligible explicit target, or retry by relaxing ACLs or readiness gates.

## Executable guardrails

- Group room membership and current member/node/workspace ACLs constrain both the preferred host and every fallback. Super Master can consider the host directory, still subject to the member's ACLs.
- Fresh heartbeats, execution health, non-draining state and an unfailed spawn probe are required. Repository writes also reject failed GitHub probes, warning/blocked push health, or explicitly false push/PR capability. Absent capability data remains eligible but does not count as verified.
- Resolve the dispatching owner's GitHub bindings once per repository-write attempt. Use the same profile-specific readiness as the host directory, preserving both verified capability and explicit negative evidence; never load another member's bindings.
- Only the originating host may use its queued workspace ID. Choose among a fallback's eligible repo workspaces by verified readiness, then managed workspace, then workspace ID. Rank fallback hosts by verified readiness, adapter affinity (Copilot if the original adapter is unknown), capacity, and host ID.
- If no host qualifies, keep the order queued and release the lease with the preferred host's rejection reason. On promotion, persist `configSnapshot.dequeueRouting` in the same mutation as the chosen host and workspace. Carry an explicit model to a fallback only for the same adapter when the fallback lists it.
- If dependency, conflict, or saved routing inputs change during a readiness check, discard the stale result. Only the matching lease may commit a route or release the reservation.

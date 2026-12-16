# Turn liveness and worker drain, Phase 1

- verified_at: 2026-12-16
- recheck_trigger: SDK tool hooks/completion timers, ACP tool states, drain IPC, or queue receipt changes.
- related_assets: `turnLease.mjs`, `runner.mjs`, `supervisor.mjs`, shared `bridge.mjs`, `sessionQueue.js`.

**Benchmarks.** [Temporal Activity Timeouts](https://docs.temporal.io/develop/typescript/activities/timeouts) separates heartbeat expiry from total-time budgets and carries checkpoint evidence across retries. [Kubernetes pod termination](https://kubernetes.io/docs/concepts/workloads/pods/pod-termination/) removes readiness before completing open work, then separates graceful termination from forced reclamation. GitHub's [SDK pre-tool hook](https://docs.github.com/en/copilot/how-tos/copilot-sdk/hooks/pre-tool-use) can deny a tool before invocation; the installed SDK 1.0.34 chunks long completion timers. This note supersedes the interactive cap in [runner activity lease](2026-12-runner-activity-lease.md).

**Adopted guardrails.**

1. Interactive turns have no default wall-clock deadline; a positive explicit budget retains its prior clamp. Automated work orders/room work and bounded asks keep their existing finite default. Silence without a tool or approval remains reapable; an operator may opt into a separate silent-tool ceiling.
2. The replacement accepts new work. The old Copilot worker keeps its work and is polled until drained, repeatedly unreachable, all turns stalled, or subject to an explicit hard cap or supervisor shutdown. A live sibling, tool, or approval prevents stall-based reclamation. Legacy IPC without liveness evidence cannot prove stall.
3. Graceful shutdown fences further admission before sending an interruption receipt. The Hub checks the registered input and conditionally requeues one plain direct chat through the existing queue CAS. Queue settlement annotates the existing receipt without rewriting its payload or counting it again. Raw prompt text, tool arguments, and permission payloads never enter interruption metadata.
4. An observed or attempted tool call invalidates replay evidence. Abrupt crashes with no receipt, cancelled/steered turns, and unobservable tools are not replayed. ACP/CLI and DSH report available liveness and positive tool evidence, but lack a verified synchronous admission fence for started turns. DSH's separate updater is unchanged.

**Rejected/deferred.** No new service, storage layer, retry for unknown side effects, native-session rewind, or blanket deadline increase. Synthetic-clock regressions cover 12-hour drain/lease, IPC miss reset, tool/approval and stall transitions, and one-shot queue settlement.

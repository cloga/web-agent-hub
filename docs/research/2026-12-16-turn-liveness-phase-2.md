# Turn liveness, Phase 2

- verified_at: 2026-12-16
- recheck_trigger: SDK event schema, DSH stream contract, or the host heartbeat protocol changes.
- related_assets: `turnLease.mjs`, `runner.mjs`, shared `bridge.mjs`, `turnLiveness.js`, `sessionQueue.js`, `dueWorkOrderSweep.js`.

[Temporal activity timeouts](https://docs.temporal.io/develop/typescript/activities/timeouts) separate a progress heartbeat from an execution deadline. [Kubernetes leases](https://kubernetes.io/docs/concepts/architecture/leases/) give heartbeat membership its own freshness window. [ACP tool calls](https://agentclientprotocol.com/protocol/v1/tool-calls) distinguish status, content and output. Copilot SDK fields were verified against the installed SDK's generated `session-events.d.ts`.

- Interactive, automated work-order and room turns have no default wall deadline. A positive Copilot override (`maxTurnTimeoutMs` or `COPILOT_WORKER_MAX_TURN_TIMEOUT_MS`) still caps execution. Read-only bounded asks retain the Hub's request deadline and a maximum 120-second runner backstop. Explicit Critic/CI background-wait and serial verification deadlines are separate.
- Copilot reaps a silent in-flight tool after 20 minutes by default (`TURN_TOOL_STALL_TIMEOUT`); `COPILOT_WORKER_TOOL_STALL_TIMEOUT_MS=0` disables the local tool watchdog. Nonempty shell output, partial results and hosted-tool progress refresh it. ACP also observes tool updates and stderr; CLI observes JSONL progress, plain text and stderr. An ordinary turn without a tool idles out after 10 minutes; human approval and interactive questions suspend the local silence limits.
- DSH had no wall deadline. Its shared watchdog now distinguishes silent tools from ordinary idle, using the existing ownership-scoped `tool/call`, `tool/result` and assistant stream events. The DSH contract does not expose a verified per-tool stdout/stderr stream to this adapter; a DSH tool with no observable events for 20 minutes is therefore classified as silent.
- The authenticated heartbeat carries only turn IDs, last activity, and a human-wait flag. A listed turn with recent progress can outlive any batch deadline. A listed, observed turn with 90 minutes of no progress is a Hub backstop, not a 90-minute wall cap; a human wait is exempt. Legacy listed IDs, incomplete snapshots, pending delivery, and draining sessions are handled conservatively. Confirmed absence or expired host grace follows the existing orphan/terminal path without claiming zero side effects or making an unknown execution safe to replay.

No new storage resource, blanket timeout increase, or replay policy. Synthetic clocks cover active turns beyond two hours, tool output vs. silence, continuous heartbeats from a stalled runner, room siblings and disconnect recovery.

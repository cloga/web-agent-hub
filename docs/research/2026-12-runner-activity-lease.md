# Runner activity lease and timeout recovery

verified_at: 2026-12-12
recheck_trigger: Copilot SDK wait/steer contract changes, or adapter timeout policy changes.
related_assets: `runner.mjs`, `turnLease.mjs`, shared `bridge.mjs`, `turn-lease.test.mjs`.

## Verified references

- [Temporal activity failure detection](https://docs.temporal.io/encyclopedia/detecting-activity-failures): heartbeat failure detection is separate from total execution budgets; heartbeat details support recovery.
- [Amazon SQS timely processing](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/best-practices-processing-messages-timely-manner.html): renew a working consumer's lease without resetting the absolute maximum.
- Installed Copilot SDK 1.0.119-3, `copilot-sdk/session.d.ts` and `types.d.ts`: `sendAndWait(options, timeout)` has an independent millisecond wait (default 60000); `MessageOptions.mode` accepts `immediate`. Public SDK source retrieval was unavailable; the installed authoritative declarations were verified read-only.

## Gap and adopted executable guardrails

The adapter previously killed productive work at 2400s, including through the SDK's own wait, then rewrapped errors and discarded progress at the bridge.

1. SDK/ACP/CLI use one lease controller: 2400s base, 900s renewal on activity within 180s or approval waiting, 5400s absolute cap.
2. Idle timeout stays 600s, suspended only during approval; approvals cannot bypass the absolute cap.
3. SDK receives the absolute cap as its wait parameter. SDK soft steer was originally one best-effort immediate message at 1800s; see the default change below.
4. `COPILOT_WORKER_MAX_TURN_TIMEOUT_MS` controls the cap, clamped to at least the base. Constructor options also accept `softWrapUpMs`, `maxTurnTimeoutMs`, `leaseExtendMs`, `activeGraceMs`; invalid timer values fail explicitly.
5. Timeout/cancellation/execution errors retain partial text and external session ID. Shared failure receipts retain the final progress within 1800 UTF-16 units, duration and session ID; timeout metadata accompanies `turn.error`.
6. Mock-clock regressions cover renewal, approval, hard cap, single steer, failure/cancellation and both adapter receipt paths. Release inclusion checks cover the controller.

## Rejected / deferred

- Merely raising the fixed timeout: masks idle hangs and leaves the SDK's shorter wait.
- Unlimited heartbeats or approval extensions: no absolute recovery bound.
- ACP/CLI soft steering: no verified immediate-send seam in these paths; lease/cap and progress recovery have parity. DSH uses its own runner lifecycle, not Copilot timers; shared failure persistence applies to both adapters.
- Frontend changes and automatic task resumption: outside Part 1.

## Interactive Super Master soft wrap-up (issue #88, first slice)

Verified 2026-12-14. Recheck when the SDK, ACP prompt or pinned DSH tool contracts change.

| Runtime | Verified contract and implementation |
| --- | --- |
| Copilot SDK | [Steering and queueing](https://docs.github.com/en/copilot/how-tos/copilot-sdk/features/steering-and-queueing) confirms `immediate` can become a **new turn** if not consumed before completion. Do not send it for this profile. Use the existing [pre-tool admission hook](https://docs.github.com/en/copilot/how-tos/copilot-sdk/hooks/pre-tool-use) and [post-tool success/failure context](https://docs.github.com/en/copilot/how-tos/copilot-sdk/hooks/post-tool-use), confirmed in installed `@github/copilot-sdk` 1.0.34 `dist/types.d.ts`. |
| DSH | The pinned [`dsh-v0.3.0-rc.1` tool pipeline](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/docs/tool-execution-pipeline.md) verifies scoped guards. Correlate the Hub prompt ID with [`user/message` and its open native turn](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/core/session/src/types.ts), then accept chunks only from that turn's [assistant attempt](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/core/agent-loop/src/assistant-stream.ts). `followup` / `next-turn` sends only the original prompt. The [inbox](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/core/agent-loop/src/inbox.ts) and [driver](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/core/agent-loop/src/agent.ts) expose the claim identity and return unopened claims before `turn/end`; remove only that failed prompt before the next wake. Explicit cancellation preserves unrelated inbox items. |
| Copilot ACP / CLI | [ACP prompt lifecycle](https://agentclientprotocol.com/protocol/v1/prompt-turn) exposes a prompt, updates and permission requests, not a verified same-turn control message in this adapter. Use initial instructions without changing permission handling at the advisory threshold. CLI JSONL is observational and stdin is closed; the initial instruction is its only model-facing control. Neither path advertises Hub handoff tools. |

Only authenticated direct and dequeued human turns in the ordinary Super Master session get `super_master_interactive`. These steer requests use the server's durable FIFO, never an active parent's steer record; steering an already queued item leaves its position unchanged. Older adapters ignore the optional profile. The `turnId`-bound timers start at runtime prompt submission (confirmed native admission for DSH). A backlog after the default 75-second grace (in DSH and Copilot SDK) and the 150-second mark (even without a backlog) each send a one-time advisory status. Model notices wait for a safe tool boundary where supported; a cleared backlog does not produce stale model context. Neither timer rejects calls, aborts work, or releases the lock. For Copilot SDK native autopilot, queue pressure takes effect immediately at the continuation boundary, without waiting for the advisory grace period, and the 150-second mark also prevents another continuation.

The notices recommend avoiding unnecessary synchronous polling and preferring authorized background handoffs. Only repetitions of the same confirmed-unavailable read-only probe are blocked by the probe circuit. Advisories do not count as runner activity or renew the idle timer. The API remains responsible for authorization, evidence, and idempotency: the adapter forwards caller keys unchanged and leaves default keys to the API's canonical request identity. The adapter sequences potentially duplicate dispatches and follow-up mutations for the same normalized work order, including receipt processing. A persisted `followupHook` from dispatch or a verified registration receipt is required to confirm follow-up. Pending or failed writes are not retried automatically, and terminal receipts, including blocked receipts, are not reported as active. The ordinary terminal path releases the queue. No runner promises to interrupt pure reasoning or time an unobservable native tool.

If a steer response is lost, the restored draft keeps the original request identity for a retry via either composer action, even after the active turn ends. A successor dispatch reconciles its predecessor only when the API confirms the disposition of that specific persisted follow-up.

The fake-clock bridge and queue tests establish request timing, ordering and uniqueness with synthetic runtimes, not a production latency improvement.

## Interactive backlog, unavailable probes and latency (issue #88, second slice)

- **Backlog:** The Hub sends `{ queuedTurns, queueVersion }` to the bound host/session/turn after queue depth changes, and seeds it in `turn.start`. These live messages use Azure Web PubSub's [server-to-user channel](https://learn.microsoft.com/en-us/azure/azure-web-pubsub/reference-json-webpubsub-subprotocol#message-response); the host trusts server frames or the existing authenticated HTTP pending-turn response, not group senders. This adds no polling, queued content, or FIFO changes. The host retains only newer snapshots, including a bounded 30-second pre-start buffer. It requests one nudge at a safe boundary when a backlog remains 75 seconds after prompt admission (`WEB_AGENT_HUB_INTERACTIVE_QUEUE_GRACE_MS`, 1–149999). Clearing the backlog before that boundary cancels the nudge. In-flight Hub tools finish first; the independent 150-second soft wrap remains. Live pressure is best effort when disconnected; old hosts ignore the signal.
- **Runner boundary:** SDK pre/post-tool hooks deliver guidance without `immediate`. DSH's pinned [post-execute and result events](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/core/tools/src/events.ts) scope by the active agent; post-execute attaches call-attributed context alongside that batch without submitting another prompt. Neither runtime can inject guidance into pure reasoning before a boundary. ACP/CLI retain the initial instructions and existing soft-wrap behavior; they cannot inject the live nudge or observe a reliable native probe-result/admission pair.
- **Probe circuit:** Both adapters share the in-memory Hub-tool circuit. Bounded asks use the API-normalized repository, scope and first eight distinct valid targets; all targets must have a confirmed capability mismatch. Missing runtime, workspace/MCP inventory, legacy ambiguous preflight failures, timeouts and empty results are not evidence. DSH uses structured native unavailable-tool/context codes, but an unscoped `HOST_UNSUPPORTED` rejection does not establish that the same read fails locally. SDK failure hooks can contain tool text rather than a transport code, so native SDK failures do not open the circuit. Changing pagination does not bypass the circuit; a changed target remains eligible. Report verified findings and unknowns, with at most one final authorized read-only research dispatch or follow-up registration; only a persistent receipt confirms the handoff. No new permissions or wake/retry loop.
- **Metrics:** `reasoningMeta` allowlists the interactive profile, bridge start-to-runner-result `durationMs`, `queueWaitMs` (queued timestamp to bridge start; omitted for direct sends), `softWrap`, `queuePressure` (count when requested at a safe boundary, not a model acknowledgment), `handoff`, and `probeCircuitBroken`. The interactive summary counts outcomes and computes nearest-rank p95 for both durations. No prompt, tool payload, signature or receipt ID enters these fields. The slow fixture drives real queue, work-order and follow-up APIs with a synthetic runtime and explicitly deferred worker completion.

Hard timeout/abort, settlement/recovery, lead triage and background leases are unchanged. Hard timeout remains deferred until #64 is merged and runner termination can be verified.

## Ordinary Copilot SDK reminder default (2026-12-14, issue #147)

The former 30-minute default could appear as a user message in an active turn. `COPILOT_WORKER_SOFT_WRAP_UP_MS` now defaults to `0`; a positive override retains the best-effort SDK-only reminder. The fake-clock runner test crosses the former deadline with ongoing activity and asserts there is no SDK `send`. Idle detection, lease renewal, the hard cap and manual stop are unchanged. DSH, ACP and CLI had no equivalent 30-minute message. The separate interactive Super Master guidance still uses tool boundaries rather than a synthetic user message.

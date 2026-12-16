# Execution trace telemetry — comparison and guardrails

| Reference | Adopted here | Not adopted |
| --- | --- | --- |
| [OpenTelemetry GenAI `execute_tool`](https://github.com/open-telemetry/semantic-conventions-genai/blob/main/docs/gen-ai/execute-tool.md) | A named logical tool call, elapsed time when observed, and a bounded error type | Exporters, propagated trace IDs, argument/result or exception capture |
| [Langfuse observations](https://langfuse.com/docs/observability/features/observation-types) | Tool-level grouping and latency/failure rankings | External storage, prompt/response tracing, and observation hierarchies |
| [LangSmith trace masking](https://docs.langchain.com/langsmith/mask-inputs-outputs) | Keep sensitive fields out of traces | Capture-then-mask: this feature never stores arguments, raw outputs/errors, identities or paths as telemetry labels |

## Benchmark and interpretation

- Reproduce with `node --test api/test/tool-telemetry.test.js`. The Azure Table double checked a 41-row projected tail in about 2 ms with a Blob-backed message in the partition: one range query, no point reads, zero Blob downloads. This is a storage-contract benchmark, not a production latency claim.
- Per turn: at most 16 tool names and 2 KiB of breakdown JSON. Stable taxonomy only; a 404-like `not_found` remains a failed call but is excluded from actionable failures and the actionable leaderboard. A successful `report_intent` is ignored.
- The default 24h (maximum 168h) read inspects at most 129 session candidates and 20 × 41 message projections (or 401 with `sessionId`), using one extra row to detect truncation. Output is bounded to 32 KiB. No backfill, Blob/GitHub/LLM calls, or new cloud resources.
- The endpoint only aggregates visible assistant telemetry from ACL-authorized sessions and their current hosts. Wider host handoff history and unsampled rows are not silently extrapolated. `truncated` and `partialTurns` disclose those sample limits where observed.
- P95 uses mergeable histogram bucket ceilings capped at the observed maximum; average and max use only timed observations. Missing timestamps, unknown outcomes, ACP cancellations, and subagent-only progress are not interpreted as successful calls. ACP uses observed start/finish times and a tool kind when a stable name is unavailable.

# Agent dashboard: benchmark and budget

`verified_at: 2026-12-16` · `recheck_trigger:` host telemetry sampling changes or the fleet regularly exceeds one snapshot.
`related_assets:` `api/src/lib/agentDashboard.js`, `api/test/agent-dashboard.test.js`, `web/agent-dashboard.js`, `scripts/test/agent-dashboard-browser.test.mjs`.

| Official reference | Takeaway |
| --- | --- |
| [GitHub Copilot Mission Control: Managing agent sessions](https://docs.github.com/en/copilot/how-tos/copilot-on-github/use-copilot-agents/manage-and-track-agents) | Cross-repository session monitoring with progress, duration and a jump into the session log. Show elapsed time for the current attempt, not the age of the order. |
| [Linear: Developing the Agent Interaction](https://linear.app/developers/agent-interaction) | Explicit pending, active, attention and completion states; link to the originating session/PR rather than duplicating its details. |
| [OpenAI Codex Cloud](https://openai.com/codex/) | Monitor parallel tasks and review results together, including on mobile. Show current work first, with queue and recent results collapsed. |

**Adopted.** The Agent Dashboard answers “which node is doing what?”; Decision Inbox remains the decision surface, and the #202 goal board remains the repo-level delivery view.

1. One authenticated, `no-store` GET per refresh; at most 48 KiB of serialized UTF-8. Fleet totals precede bounded card lists; explicit overflow counts report truncation.
2. Read heartbeat and inline ledger summaries only: zero Blob downloads, live GitHub requests or LLM calls. A legacy Blob-only row without an inline summary is omitted until it acquires a projection.
3. Filter metadata, joins, counts and session jumps by member, node and session permissions before rendering. Return only display fields, not heartbeat machine names, repository paths, raw errors or credentials. Use only a consistent stored PR identity.
4. Reuse #162's shared `projectHostTelemetry` for freshness, measured queue depth, and opaque groups. The dashboard maps missing/invalid/stale CPU and memory samples to `null`; only a reported numeric zero is `0%`. Both adapters use the same path.
5. Poll every 15 seconds only while visible and open; retain a snapshot for transient errors, never after 401/403. Check desktop, 390/360 px and all three themes.

**Deferred.** No new event stream, vendor integration, or action queue: each would add cost or duplicate existing surfaces. No live PR enrichment, Blob backfill, or invented host-load estimate.

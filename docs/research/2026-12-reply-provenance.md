# Reply execution provenance

Single-chat and Super Master footers use the authenticated completion record, not the current session settings or the host's runtime model hints. The API snapshots the registered node display alias (or a session-scoped pseudonym) and keeps the existing message ACL. The host relays the saved metadata after completion; the browser reads the same record on reconnect and reload. Group/room metadata and routing are unchanged.

The visible footer reads in order: model, reasoning effort, duration (or labeled estimate), and node alias. Expand it to see which values were requested, configured, or reported by the response.

The [Copilot SDK event schema](https://unpkg.com/@github/copilot-sdk@1.0.34/dist/generated/session-events.d.ts) exposes a producing model on `assistant.message.data.model`. Copilot SDK/structured CLI only attach it when a primary message accounts for the retained reply text; ambiguous, delegated and synthesized replies are unconfirmed. ACP session model selection is not a response signal. The DSH runner only exposes model and effort settings, not producing-model or response-effort evidence. Copilot SDK option acceptance is configuration too: neither adapter currently reports an observed reasoning tier.

The API keeps the request/selection, runtime configuration, and primary-response evidence separate. Routing with no explicit tier does not assert an actual level. Legacy `effectiveEffort`, `effortReported`, `effectiveModel` and `modelConfirmed` are not response evidence; old rows are not rewritten. Existing timestamp-based durations for linked turns are labeled estimates, not execution measurements.

2026-12-17: `max` follows the same provenance rules as every concrete tier. The SDK and DSH regression fixtures record it as requested/configured, not observed. The API counts `max` (including in the over-provisioning heuristic) only when supported by primary response evidence. The Chromium probe checks requested, configured-only, and synthetic observed `max` footers alongside the five original fixtures.

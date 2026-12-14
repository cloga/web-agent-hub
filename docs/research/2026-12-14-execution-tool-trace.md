# Count tool calls, not progress notifications

- verified_at: 2026-12-14
- recheck_trigger: DSH event schema, Copilot SDK/ACP lifecycle, or Hub stream replay format changes.
- related_assets: `adapters/shared/tool-trace.mjs`, `adapters/dsh-plugin/test/tool-trace.test.mjs`, `scripts/test/web-experience.test.mjs`

[OpenTelemetry's execute-tool span](https://github.com/open-telemetry/semantic-conventions-genai/blob/main/docs/gen-ai/execute-tool.md) models one logical call through outcome, with identity when available. [Vercel AI SDK's stream protocol](https://ai-sdk.dev/docs/ai-sdk-ui/stream-protocol#tool-input-start-part) uses the same `toolCallId` across stages, but input streaming is not execution start. Neither contract promises exactly-once delivery. Hub previously counted every progress notice, including heartbeats and both ends of a call.

- Copilot SDK and JSONL share the execution event parser. DSH uses the tagged [session schema](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/core/session/src/types.ts) (`tool/call.data.callId`, `tool/result.data.message.callId`, envelope `time`). DSH timestamps describe the observed call/result interval, not tool CPU time. ACP reports identity/status but does not supply timestamps on the tool updates used here.
- Bridge owns identity per session, participant, and Hub turn. Only bounded tool names, ordinals, revisions, outcomes and available timing leave the ledger; no raw call IDs, arguments, results or new external telemetry. Status notices still drive liveness, including `report_intent`.
- Retain 80 visible rows and up to 4,096 distinct identities per turn. Replays and settlements do not advance the count. Missing or overflowed identities make the exact total unknown; omit it from persisted UI-facing turn telemetry. Keep runner diagnostics separate.
- Direct chats and room participants merge reconnect snapshots by ordinal and revision. Closed turns reject replay. Completion includes the authoritative summary even if a progress update was missed; a row with no observed settlement shows an unknown outcome. Legacy snapshots may still be shown, but their notifications are not call counts. Completed rows retain their page-local lifetime; a history reload can show the persisted exact aggregate (`toolCallCount`) without inventing missing rows.

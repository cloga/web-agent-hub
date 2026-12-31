# A2A Large Payload Protocol (`a2a-payload-v1`)

Protocol ID: `a2a-payload-v1`

This document defines the mandatory contract for transferring large text results across Agent-to-Agent (A2A), Host-to-Host, and Chief-to-Host boundaries in `web-agent-hub`.

## Core Rules

1. **Zero silent truncation**: No A2A / Host-to-Host / Chief-to-Host result transfer path may silently `.slice()` an answer or omit truncation metadata.
2. **Inline threshold & Blob spill**:
   - Default inline threshold: `A2A_INLINE_MAX_CHARS = 12000` (Chief handoff uses `MAX_REPLY_CHARS = 16000`).
   - Any result exceeding the threshold MUST spill the full UTF-8 content into an `a2a_`-prefixed room Blob artifact via `spillA2aTextPayload` in `api/src/lib/a2aPayload.js` and return explicit metadata via `buildA2aPayloadMeta`:
     `{ truncated: true, totalChars, totalBytes, payloadRef }`.
   - `payloadRef` carries `{ protocol: 'a2a-payload-v1', sessionId, artifactId, totalChars, totalBytes, mime, pagePath }`.
3. **Unified UTF-8 boundary-safe paging endpoint**:
   - `GET /api/a2a/payloads/{sessionId}/{artifactId}/page?offset=0&limit=8192&sourceSessionId=...` implemented in `api/src/functions/a2aPayloads.js` using `readA2aPayloadPage` from `api/src/lib/a2aPayload.js`.
   - Page size is clamped to `256..32768` bytes (`A2A_DEFAULT_PAGE_BYTES = 8192`, `A2A_MAX_PAGE_BYTES = 32768`), never splits multi-byte UTF-8 characters, and enforces same-member ACL checks for host and member requests.
4. **Shared adapter tool (`read_a2a_payload`)**:
   - Built by `buildReadA2aPayloadTool` in `adapters/shared/bridge/a2a-payload.mjs` and automatically inherited by both `copilot-worker` and `dsh-plugin` across ordinary, Super Master, and Project Coordinator toolsets.
   - Allowlisted in `adapters/shared/policy.mjs` and `adapters/shared/interactive-wrap.mjs`, and packaged in `adapters/copilot-worker/src/releaseBundle.mjs`.
   - Enforced statically by `scripts/lib/verify-a2a-payload-protocol.mjs` via `scripts/verify-repo-guardrails.mjs`.

## Coverage Matrix

| A2A / Transfer Path | API Implementation | Shared Adapter Seam | Inline Limit | Overflow / Paging Mechanism |
| --- | --- | --- | --- | --- |
| `ask_host_readonly` | `api/src/functions/hostReadonlyAsk.js`, `api/src/functions/superMaster.js`, `api/src/lib/superMaster.js` | `adapters/shared/bridge/host-readonly-ask.mjs` | `12000` chars (`A2A_INLINE_MAX_CHARS`) | Spills to `a2a_` Blob artifact; paged via `read_a2a_payload` |
| `run_host_action` / `read_host_action_result` | `api/src/functions/hostAction.js` | `adapters/shared/bridge/host-action.mjs` | `12000` chars (`A2A_INLINE_MAX_CHARS`) | Spills to `a2a_` Blob artifact; paged via `read_a2a_payload` |
| `handoff_to_chief` / `read_chief_handoff_result` | `api/src/functions/chiefHandoff.js` | `adapters/shared/bridge/chief-handoff.mjs` | `16000` chars (`MAX_REPLY_CHARS`) | Spills to `a2a_` Blob artifact; paged via `read_a2a_payload` |
| `ask_agents` / `super_master.ask` | `api/src/functions/superMaster.js`, `api/src/lib/superMaster.js` | `adapters/shared/bridge/super-master.mjs` | `12000` chars (`A2A_INLINE_MAX_CHARS`) | Spills to `a2a_` Blob artifact; paged via `read_a2a_payload` |
| `workOrders` result preview | `api/src/functions/workOrders.js`, `api/src/lib/workOrderResultArtifact.js` | `adapters/shared/bridge/super-master.mjs` | `2400` preview / `12000` delivery | Explicit `resultArtifact` ref (`truncated`, `chars`, `bytes`, `sha256`); native paging |
| `read_session_reference` | `api/src/functions/sessions.js` | `adapters/shared/bridge/chief-handoff.mjs`, `adapters/shared/bridge/peer-and-master.mjs` | `32768` bytes/page | Native message/artifact byte paging by `refSessionId` + `messageId` |

Chief dispatch receipts carry optional `dispatchedSessions` metadata separately from reply text. Member-facing chat and decision reads resolve it against the current work-order lineage and session ACLs. The host-authenticated handoff readback only includes targets on the calling host that the source member can access. Shared session broadcasts and spoken callback text do not carry the links.

Production verification after deployment: within 24 hours, use an authorized test scope or observe the first eligible real receipt. Verify the serving revision, member-visible links on Chief replies, callback cards, work-order and verification notices, and decision cards and receipts. Check readback with the source host, and open a target at 360px and desktop without a full reload or a console error. If no eligible receipt appears, leave production verification pending.

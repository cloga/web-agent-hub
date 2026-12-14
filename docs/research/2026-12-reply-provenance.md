# Reply provenance

- verified_at: 2026-12-14
- recheck_trigger: Copilot event schema, DSH response metadata, or message ACL changes
- related_assets: session message API, both runners, Web reply footer and viewport probe

[AI SDK message metadata](https://ai-sdk.dev/docs/ai-sdk-ui/message-metadata) attaches metadata to the message returned at completion, not the session. [OpenTelemetry GenAI conventions](https://opentelemetry.io/docs/specs/semconv/registry/attributes/gen-ai/) distinguish request and response models. The [Copilot SDK 1.0.34 event types](https://unpkg.com/@github/copilot-sdk@1.0.34/dist/generated/session-events.d.ts) describe `assistant.message.data.model` as the model that produced that message, if known.

The hub persists a session-scoped node alias derived from the authenticated, assigned host. Final live rendering reloads the same stored message after `turn.done`; history reads use the existing session ACL. The node alias intentionally exposes neither a raw host identifier nor heartbeat or OS metadata.

Only a response model accepted through the new adapter field is shown as actual. Session/model-change announcements, saved session selections, and ACP configuration are not response evidence. DSH does not expose a verified producing-model or reasoning-effort event through its runner seam; its reply shows the requested value as unconfirmed, if present. An explicit SDK reasoning setting describes the accepted turn configuration, not a provider-measured reasoning level; a rejected setting shows the downgrade without guessing the resulting level. Historical gaps and unrecorded durations are not reconstructed from current session settings or adjacent message timestamps.

The footer uses a native disclosure to expose these same per-reply fields without copying the reply text. First-text timing is measured within the turn. Tool counts use the SDK's tool-start events or DSH's session-scoped `tool/call` events (including a measured zero), never progress labels or a default zero from an older bridge. The API derives immutable reply IDs from the turn, including for older adapters. Azure retries return the original message and reconcile session counters via an atomic session-and-receipt transaction.

Copilot reports a reply model only when every retained segment confirms the same model. Bounded native IDs from Copilot and DSH let the browser reconcile those segments without matching unrelated replies by text. Copilot ACP and CLI count distinct tool starts, never status updates. An uncertain save is reconciled against authorized history, not recorded as a second, failed execution. Heartbeat replay and new append receipts use the same accounting transaction; legacy append receipts are not recounted.

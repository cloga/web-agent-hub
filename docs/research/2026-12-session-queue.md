# Persistent session queues

verified_at: 2026-12-14
recheck_trigger: Changes to Table session storage, host turn acknowledgement/deduplication, WebPubSub transport, or the Copilot SDK model RPC.
related_assets: api/src/lib/sessionQueue.js; api/src/lib/store.js; api/test/session-outbox.test.js; api/test/session-queue-api.test.js; web/queue-manager.js.

## Verified benchmarks

- [Azure Table Update Entity](https://learn.microsoft.com/en-us/rest/api/storageservices/update-entity2):
  ETag / If-Match conditional replacement rejects concurrent stale writes. Reuse
  `mutateSession`; an in-process mutex cannot protect multiple Functions workers.
- [Azure WebPubSub JSON protocol](https://learn.microsoft.com/en-us/azure/azure-web-pubsub/reference-json-webpubsub-subprotocol):
  group subscriptions deliver live updates, not durable state or replay. Snapshots
  need monotonic revisions and REST reconciliation after reconnect.
- [Azure transactional outbox](https://learn.microsoft.com/en-us/azure/architecture/databases/guide/transactional-out-box-cosmos):
  state changes and dispatch intent must commit together before transport I/O.
  Adopt the pattern, not its Cosmos DB / Service Bus infrastructure.
- [Azure Table data model](https://learn.microsoft.com/en-us/rest/api/storageservices/understanding-the-table-service-data-model):
  a string property is limited to 64 KiB and an entity to 1 MiB. Full room
  dispatch envelopes cannot share the session's single JSON property.

## Gap analysis and executable guardrails

The old queue and drain belonged to each browser tab. Cloud-only ownership now
uses the existing Table session record and adapter turn-start/pending-turn contract.

1. CAS serializes append/edit/reorder/remove, claims, and dequeue + active-turn +
   outbox-reference commit. Immutable payloads are persisted first in the existing
   messages table; a reservation ID makes pre-CAS interruption recoverable.
   Normal submissions also persist input before reserving; they never create an
   active turn without recoverable input or a committed dispatch intent.
2. The count cap is 20; serialized session mutations also enforce a 30,000 UTF-16
   character budget below the Table string-property limit.
   Session outbox entries contain only IDs, host, timestamps, attempts and a lease.
   `session-outbox.test.js` checks 16KB/40KB/350KB payloads against property/entity
   limits and Blob cleanup, plus racing Azure ETag dequeue recovery.
3. Editing leases expire after 45 seconds and carry both member and window identity.
   Existing host heartbeats recover expired locks and interrupted preparations.
4. Preparation failures retain the item; transport failures retain the outbox.
   Stable turn IDs and message timestamps survive retry. Both adapters share the
   existing WS/pending-turn deduplication bridge; no adapter rollout is required.
   Pending handoff/ACK state prevents server replay after reference-cleanup
   interruption. Orphan preparations expire after two minutes, never live references.
   Aged Blob enumeration also covers uploads whose Table insert failed; tests
   protect young uploads, active reservations and durably referenced payloads.
5. Broadcasts include full queue snapshots and revisions. Browser polling/load/
   reconnect reconcile authoritative state without overwriting an active editor.
6. Only existing send-authorized session members may mutate queues; queued sends
   revalidate the author's current membership and session ACL before dispatch.
   Verifier audit sessions reject queue writes and shared submission/recovery.
   Committed outbox retries revalidate the saved author and target permissions.
7. An explicit model recovery is keyed to the current interrupted turn and its
   original interactive dispatch. Only a proven pre-send failure can replay the
   prepared prompt, quote, attachments and Super Master handover with another
   model. Retain the original outbox only for capable hosts and while referenced
   by an active turn or pause. Revalidate runner, author, session and the
   original GitHub and Azure bindings before delivery. Newer user input or
   missing attachments prevents replay. Stop before dispatch restores
   the original pause. The pause fences later input until a confirmed completion
   or explicit skip; an unknown outcome is not replayable. Recovery neither
   updates chat preferences nor participates in automatic routing.
   The latest message page projects the current failure receipt for reloads
   without a queue snapshot. It is not a second recovery authority: a newer
   queue snapshot replaces it, and every action still checks the exact turn.
8. The recovery picker uses a separate SDK catalog snapshot, not the static
   Copilot picker or the auto-wake routing catalog. Empty live lists stay empty;
   policy-disabled and ambiguous IDs cannot be sent. The same runtime rechecks
   the exact model and provider in the actual session. SDK 1.0.34 has no per-send
   model field: use the session model RPC without settings persistence, remove
   deferred switches by their queue ID, and verify restoration of the previous
   model, provider, effort and tier. An unconfirmed switch or restoration blocks
   replay. Only the bound runtime can execute or acknowledge the registered
   envelope. Legacy workers, CLI/ACP, and DSH (whose existing
   selector mutates the live agent without a scoped override) do not consume
   model-recovery envelopes.
9. [Copilot's release note](https://github.blog/changelog/2026-11-10-gemini-4-carbon-in-github-copilot/)
   lists CLI support but also plan, rollout and organization policy conditions.
   Neither product support nor a successful catalog read verifies a specific
   account's execution entitlement. No model request is used to probe it.

## Rejected / deferred

- Browser leader election / BroadcastChannel: neither persists across closed pages
  nor synchronizes phones with computers.
- New Redis / Service Bus / timer infrastructure: unnecessary deployment and cost;
  existing host heartbeats supply browser-independent recovery.
- Inline envelope storage: rejected by the two-host >=16KB-history regression;
  increasing session limits would exceed Table's actual property limit.
- Exactly-once external execution across host process crashes: not claimed. The
  existing bridge deduplicates stable IDs in-process; outbox transport remains
  at-least-once across an ambiguous delivery plus host restart. Durable host-side
  execution receipts would require the explicitly excluded adapter rollout.

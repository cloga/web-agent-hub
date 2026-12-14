# Persistent session queues

verified_at: 2026-12-12
recheck_trigger: Changes to Table session storage, host turn acknowledgement/deduplication, or WebPubSub transport.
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

## Terminal failure recovery (2026-12-14)

[Azure Retry](https://learn.microsoft.com/en-us/azure/architecture/patterns/retry)
distinguishes a rejected write from a lost response after a successful write.
With Azure Table `If-Match`, settle the active turn and persist the pause or
bounded zero-side-effect retry in the **same** session mutation. A rejected
settlement leaves the active turn for heartbeat to reconcile from its persisted
receipt; an unconfirmed settlement cannot trigger continuation in that request.
The consumed active/outbox record fences repeated terminal reports even after
the bounded recovery history rotates. Existing persisted pauses remain readable.
Unrelated active turns, including legacy orphans, are reconciled via heartbeat
against their own receipts. Resume and skip identify the interrupted turn, so a
replay cannot clear another pause or race a different decision for the same turn.
`session-queue-api.test.js` injects both write failures with concurrent heartbeat
recovery; `session-queue-recovery.test.js` covers delayed retries and resume/skip.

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

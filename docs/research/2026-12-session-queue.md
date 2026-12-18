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
   Queued replies retain a plain-text excerpt of up to 200 UTF-16 code units.

**2026-12-18 — human input versus callbacks.** Follow-up (including batches) and
triage handback wakes respect the existing busy/recovery rules plus a
45-second quiet window after a human submission or completion.
`HUB_BACKGROUND_WAKE_HUMAN_COOLDOWN_MS` sets a non-negative integer duration
in milliseconds (`0` disables only the time window). Urgent follow-ups and
real L3 boundaries bypass that window, not the existing guards.

An unexposed, hidden follow-up or triage handback yields on the same session
CAS that reserves the human queue head. A durable withdrawal intent rearms
the exact work-order receipts without charging a retry; heartbeat drain
reconciles interruptions. After poll exposure (even before ACK), human input
stays queued and gets a message sequence only on dequeue. Explicit native
Steer and Native Replay keep their existing paths. A normal send or composer
Steer returns the saved turn when its own input was dequeued during the
request, or a fresh queue snapshot if the input is still waiting. Draining
an older item does not acknowledge the new input as dispatched. Explicit
Queue still acknowledges enqueue with the latest snapshot. Regression coverage:
`session-queue-api.test.js`, `work-order-followup.test.js`, and
`chat-rendering.test.js`.

   Legacy replies can preview the source when it is loaded in the current timeline.
   Carried items keep their excerpt, but do not fetch or quote another phase's transcript.
6. Only existing send-authorized session members may mutate queues; queued sends
   revalidate the author's current membership and session ACL before dispatch.
   Verifier audit sessions reject queue writes and shared submission/recovery.
   Committed outbox retries revalidate the saved author and target permissions.
7. A Super Master receipt settles its own turn, not older siblings that have
   already been acknowledged. Heartbeats check handbacks and follow-ups
   in both activity records, including legacy wakes missing from the queue.
   Visible urgent batches are still system turns, not user prompts. Pending
   delivery repairs require the original command, source, epoch and current ACL.
   ACKs also mark the Super Master record, so a concurrent poll cannot restore
   an acknowledged command. After an interrupted delete, heartbeat may only
   remove the exact acknowledged row (matching digest and storage ETag). A
   stored receipt suppresses polling even before its completion is indexed.
   A native wake replay keeps its original follow-up
   binding and spent retry even if the queue index is lost. Its failures,
   including startup failures, never become user recovery actions.
   Only after the idle grace period and two confirmed idle observations may
   a matching, unclaimed wake be retired. Retirement is not a successful
   receipt and never replays a hidden instruction. An existing user pause
   stays explicit: follow-up retries wait while the user is paused or the
   protected replay is in progress. Continue rebuilds a lost context and
   retries the interrupted instruction before the waiting FIFO. Recovery
   errors remain visible until retry or a change of pause.

Work-order starts carry the order ID, room ID, frozen project repository and, for
a ledger-assigned append, its append ID. Queue recovery and pending-turn polling
restore missing legacy fields from the execution session and ledger, not the
prompt. Only the current running primary turn or an active append may be
dispatched; stopping the order retires its pending deliveries. Transport replay
retains the assigned turn ID; use work-order retry or append after a settled
interruption instead of creating a new chat recovery turn.

Both adapters report explicit terminal state and turn binding on completion or
failure. Each primary turn has an insert-only terminal receipt, so retries and
heartbeat replay use the original outcome and resolved PR candidate. A runner
that returns while background work is pending ends local streaming, not the
work-order turn; idle recovery honors the ledger's wait deadline. Legacy
assistant completions remain supported; neither a receipt nor a wait replaces
independent GitHub verification of the exact PR head.

**2026-12-18 — Chief and Project Lead Steer.** Both roles require one
uncancelled parent and a known, matching local-edit policy. Project Lead's
one-turn grant counts toward the item's effective policy; it cannot change the
running turn's tools. Steer sends text into the parent and cannot change its
reasoning, model, or tools; attachments, page context, and explicit non-Autopilot
modes need a separate start. A `202` with `queued: true` from
`POST /api/sessions/{sessionId}/queue/{itemId}/steer` includes
`steerDeclinedReason` and `steerDeclinedMessage` without reordering the item.
Chief's native lane requires a compatible Copilot SDK parent. If a Project Lead
runner lacks or declines native Steer, the shared bridge runs the accepted
message separately without cancelling the parent.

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

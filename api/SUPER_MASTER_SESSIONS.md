# Permanent Super Master sessions

In-place compaction keeps the primary Super Master's outer session ID, history,
work-order room, subscription and client outbox. A normal unquoted send at or
above the 200-message threshold can archive an idle phase and open a successor.
Writes to archived phases return `SUPER_MASTER_ARCHIVED` with the existing
successor reference.

## Context lifecycle

`runnerEpoch` defaults to 1 and advances at an idle compaction boundary or on a
host/Agent switch or failover. `activeRunner` records its host and epoch. Automatic
compaction is due after 40 new conversation messages or 80 KiB of effective text.
Work-order system cards count as short ledger pointers, not repeated tool logs.
Active turns and durable queued turns defer compaction.
Committed completions also defer compaction until their queue records settle, so
terminal retries and idle-host recovery retain the epoch needed for settlement.
After Stop, a retired turn's terminal receipt settles its cancellation without
retaining obsolete runner output or advancing the current epoch's watermark.
Idle-host recovery uses the same settlement path so cancelled turns cannot block
the persistent queue after compaction.

`POST /api/super-master/session/compact` accepts `{ "sessionId": "..." }` using the
existing owner/session ACL. The `/session/rollover` endpoint opens a new phase
unless called with `compact: true`, which uses in-place compaction.
The response includes the unchanged `session`, `runnerEpoch`, and persisted system
`message`. Checkpoints include goals/preferences, unanswered instruction excerpts,
decisions and active ledger references, bounded to 4,000 serialized characters
and UTF-8 bytes. Excerpts are historical data, not new authorization; retrieve the
original instruction and attachment when acting.

Both existing adapters support participant-isolated runner session IDs. Dispatch
sets `participantId=sm_epoch_N` and `sessionEpoch=N`, omitting any old native
session binding. The shared bridge uses that participant ID only for the runner;
delta, completion, approval, tool calls and message persistence retain the outer
session ID. Participant-capable older bridges still isolate contexts even without
`sessionEpoch`. Pre-participant bridges can ignore these optional fields and
continue returning messages to the same outer session, but cannot guarantee a
fresh native context; upgrading such obsolete bridges is necessary for isolation.
In-place compaction does not require an adapter update on supported versions.

Delivery watermarks retain at most 16 recently active hosts with message ID,
sequence, timestamp and epoch. Same-epoch gaps of at most 20 messages / 24 KiB use
exact incremental context (including attachment references). Cold, expired,
cross-epoch and larger gaps use a bounded checkpoint/recent-history/ledger package.
Cloud L2 memory is independently included in the existing system prompt on every
turn. Switching away from an unfinished delivery invalidates that host's watermark.

## Reset and previous-phase handover

`POST /api/super-master/session/reset` explicitly archives the old phase and
returns its successor without waiting for a model. The successor keeps a
bounded snapshot of live work orders, unresolved instructions and up to 16 recent
messages. Queued orders have counts and a few examples; the ledger remains the
source of truth. Messages and attachment records remain in the original phase.

The assigned Copilot SDK host may claim one short, no-tools run to produce a
four-section semantic Brief. On the first user turn a ready Brief replaces the
recent-message excerpt; a late Brief is attached once to the next user turn.
The durable turn commit records which turn carries it. A failed or unsupported
host run leaves normal chat on the zero-model snapshot. In-place compaction
does not open a new phase or start a Brief.

Use `read_session_reference` with `roomId` set to the current Super Master phase:
`listPhases: true` lists the active phase first, then accessible archives
newest-first (by archive or creation time), with links only to visible phases.
`query` searches in the same order and matches all whitespace-separated
keywords case-insensitively, with optional `role` and
`includeCurrent: false`. Search returns compact excerpts and exact reference
IDs. It inspects at most 12 phases, 220 messages per phase and 600 total, and
returns up to 25 hits. `truncated` means the scan or results were capped; use
`refSessionId` to search an individual phase outside the cross-phase window.

Retrieve a hit with `refSessionId` and `messageId`, then pass successive
`nextOffset` values as `offset` for full text. With no message ID, follow
`nextBeforeCursor` using `before` for older messages; omitting `refSessionId`
in this mode still reads the immediate predecessor. Accessible archived phases
of the same member are readable even outside the predecessor chain. For a
same-member chat link
`/?session=...&msg=...`, use its `session` as `refSessionId` and `msg` as
`messageId`, keeping `roomId` set to the current Super Master phase. This
read-only lookup still enforces the reference session ACL. Host requests must
match the current turn and assigned host; Group tools keep their separate ACL.

For `ask_agents`, a bounded source without a workspace claim reports receipt
when the adapter accepts the request and start when the native runner confirms
the turn. Only a confirmed start on a pending source counts as a foreground
handoff. Use the same receipt to retrieve an answer stored later; the foreground
wait does not cancel the source or extend its execution deadline. Older
adapters can still return answers but do not supply these workspace-free ACKs.

## History windows

`GET /api/sessions/{id}/messages?limit=60&before=<messageId>` returns messages in
ascending order plus `hasMore`, `oldestMessageId`, `nextBeforeCursor`,
`nextAfterCursor` and `totalCount`. Limits are 1–200 and cursors are exclusive;
unknown cursors return 404. `after=<messageId>` traverses forward for catch-up;
`hasMore` then indicates more newer messages. Supplying both cursors is invalid.
Omitting the limit preserves the legacy latest 150 messages and adds pagination
metadata, using the same projected query rather than loading all payloads.
Follow `nextBeforeCursor` until `hasMore=false` to retrieve older instructions.

Azure pages query bounded sequence ranges with metadata projection, hydrating only
the selected payloads/Blobs. Old sessions require a one-time projected count;
pre-sequence legacy rows retain a projected timestamp-order fallback. Session
payloads use bounded Table string chunks to avoid the 64 KiB single-property limit
and reject oversized metadata before the 1 MiB entity limit.

The browser opens the latest 60 messages. Earlier-page prepends preserve the
visible message anchor. At most 180 messages are retained/rendered; browsing older
history offers a return-to-latest control when the newer tail is evicted. New
messages append in live-tail mode; while reading a bounded older window, the
return-to-latest control reveals the current tail. Images load lazily. Compaction
updates the current timeline without selecting a session or reconnecting realtime.
Reconnect fills gaps across up to three pages; longer gaps reopen a contiguous
latest 180-message window with earlier history still available on demand.
Native history and polling cannot splice a disconnected tail into an older
window. Prior-epoch realtime frames are fenced using the existing participant ID.
Delayed queue refreshes from a previous session cannot invalidate the active
session's paged history request.

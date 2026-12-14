# Ledger first-screen pagination

- verified_at: 2026-12-14
- recheck_trigger: changes to the ledger bucket/ACL projection, Azure Table keys, or message ordering
- related_assets: `api/src/lib/workOrderLedger.js`, `scripts/test/super-master-ledger.test.mjs`, `scripts/ux-probe/measure-ledger.mjs`

The Web panel requests `view=panel` once for its first bucket page. It receives exact counts from the already-authorized projection, up to 50 in-flight summaries, and no other history unless selected. Older callers can still use `status`, `bucket`, `limit`, and `offset` without `view=panel`. Load More is explicit; if membership, order, or revision changed, the client replaces the stale page chain with a fresh first page rather than combining incompatible sets.

## Repeatable measurement

Run `node scripts\ux-probe\measure-ledger.mjs [baseline-worktree]` with the repository's pinned browser tooling. The fixed fixture has 10,000 historical and 100 current orders across five rooms, of which 9,095 are visible and 45 require a decision. The benchmark opens the actual panel in a fresh 390-pixel browser context, sends real loopback HTTP to the application handler, and waits for two animation frames after rendering. The browser process and backend are warm after three discarded runs; there are 30 measured runs. Nearest-rank P95 is the 29th sample. A run without a successful render after three seconds is right-censored, not a three-second successful load. Query counters are actual MemoryStore calls and rows visited, not Azure metrics; payload bytes are uncompressed UTF-8.

Windows 11 build 26300, Core Ultra 7 165H, Node 26.13.0 and Chromium 145.0.7632.6:

| Revision | First render P95 | Runs over 3s | HTTP requests P95 | Store list calls / rows P95 | Response bytes P95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| `d84a948` | >3s | 30/30 | 2 (at cutoff) | 10 / 20,200 (at cutoff) | 296,484 (at cutoff) |
| `9a03b4d` | >3s | 6/30 censored, one additional measured at 3.324s | 1 | 5 / 10,100 | 118,009 |
| `0e1133a` | 1.352s | 0/30 | 1 | 5 / 10,100 | 118,009 |
| `ebd64f4` | 0.372s | 0/30 | 1 | 5 / 10,100 | 118,009 |

## Azure storage acceptance not yet covered

1. [Design for query](https://learn.microsoft.com/en-us/azure/storage/tables/table-storage-design-for-query): `PartitionKey` equality with a `RowKey` interval is a range query; filtering an unindexed `seq` or OR-ing row keys is still a partition scan. The API-only change still reads every owned room's work orders to preserve exact ACL-aware supersession and counts. It is not a storage optimization.
2. [Query timeout and pagination](https://learn.microsoft.com/en-us/rest/api/storageservices/query-timeout-and-pagination): an empty service page can carry a continuation token. The installed Azure SDK follows tokens rather than page length. Storage tests must exercise an empty intermediate page, exclusive composite ordering through ties, and writes between pages.
3. [Entity group transactions](https://learn.microsoft.com/en-us/rest/api/storageservices/performing-entity-group-transactions): atomic updates to canonical and index rows must stay in the same table and partition. Do not trust an index without an explicit completeness boundary; test missing, stale, and interrupted index writes before using it to serve counts or history.

Do not substitute per-viewer cached totals for current ACLs or allow a hidden successor to archive a visible predecessor. Do not backfill an entire partition on an interactive request.

Message-page hydration now uses one primary-key interval (plus Table service continuations) and zero Table entity point reads, as enforced by `api/test/message-pagination.test.js`. This is a request-shape check through a Table double, not a live service measurement. Selecting message metadata by `seq` or cursor ID still needs a legacy scan; the hydration interval can be wide when explicit sequence order diverges from creation order. Work-order paging and legacy `listMessages` still need storage changes. An unchanged authorized ledger snapshot retains previously loaded pages and their cursor while applying fresh server counts.

Per-room ordered summaries alone cannot maintain exact decision counts: an ACL change or newly visible successor in a different room can reclassify existing failures. Persisting such projections would need a bounded migration, a completeness fence, and an explicit invalidation/write budget. Message keys currently sort by creation time, not explicit sequence; cursor and order-key lookups must be migrated together instead of assuming they are interchangeable.

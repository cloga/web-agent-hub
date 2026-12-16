# WatchBatch: persistent fan-in under managed SWA

- verified_at: 2026-12-16
- recheck_trigger: Managed SWA supports durable orchestrators or heartbeat latency no longer fits the bounded scan.
- related_assets: `api/src/lib/watchBatch.js`, `api/test/watch-batch.test.js`, shared Super Master bridge.

## Verified benchmarks

- [Azure Durable Task fan-out/fan-in](https://learn.microsoft.com/en-us/azure/durable-task/common/durable-task-fan-in-fan-out) aggregates durable activity results after a barrier, rather than delegating progress checks to the workers.
- [Temporal message handling](https://docs.temporal.io/handling-messages) separates wait conditions from asynchronous handlers and documents handler concurrency, atomicity, and idempotency before workflow completion.
- [GitHub merge queues](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue) require checks on the actual merge candidate; a passing PR check isn't a merge receipt.

## Adopted guardrails

1. Reuse the sessions table and room heartbeat lease. Persist bounded, CAS-protected owner-session batch sets, item scan position, and wake intent before dispatch.
2. Resolve only bounded, bidirectional replacement links with live member, room, and target ACLs. The WatchBatch turn has no tools and cannot confer cross-order write authority.
3. Keep `verified`, `pr_merged`, and terminal accounting distinct; deduplicate blocker receipts and use a stable turn/receipt ID and bounded retry for interrupted delivery.
4. Quiet reconciliation never streams or raises unread. A final receipt remains in the transcript even when quiet mode suppresses the red dot. High-risk coalesced follow-ups reroute only to an authorized online host with live entitlement; the owner's interactive host and model stay unchanged.
5. Validate live ACLs again before exposing a WatchBatch receipt. Each report uses a separate no-tools runner identity. Routed follow-ups authenticate with the active hidden runner but save successors and follow-up ownership under the bound durable session, never the runner.

Executable regression gates: `node --test api/test/watch-batch.test.js api/test/work-order-followup*.test.js`, `npm run verify:fast`.

## Rejected or deferred

No separate orchestrator, Table, timer, or model-driven patrol: each would add infrastructure or calls outside the managed HTTP-only deployment contract. CI and Draft status are not substitutes for trusted PR settlement. Adapter realtime suppression and the shared tool require the corresponding runtime updates.

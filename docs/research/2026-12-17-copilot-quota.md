# Copilot composer quota

- verified_at: 2026-12-17
- recheck_trigger: Copilot SDK account/usage event schema changes or the compute catalog starts selecting accounts
- related_assets: Copilot worker collector, host heartbeat and stores, composer browser suite

- [Copilot SDK 1.0.34](https://registry.npmjs.org/@github/copilot-sdk/-/copilot-sdk-1.0.34.tgz): the installed generated RPC wrapper takes `{}` to read the current account, without an account ID or token. `session.usage_info` reports context occupancy and capacity; `assistant.usage` reports metrics for one model call, not the session total.
- [Azure Table storage model](https://learn.microsoft.com/en-us/rest/api/storageservices/understanding-the-table-service-data-model): store the fixed-size snapshot in the existing scalar JSON payload; omit it before displacing live state if a host row is at its size limit.
- The composer More menu displays quota in a labeled, read-only group. The decorative ring and details do not add a focus stop to the menu.

The default account is independent of task routing and compute catalogs. The worker starts an independent, single-flight probe after SDK warmup, polls every five minutes and coalesces post-turn probes within one minute. A probe has 25 seconds for SDK startup and the quota RPC together. Failed probes log the phase and a secret-safe reason without replacing the last valid snapshot; auth invalidation clears it before refreshing. When quota first becomes available, the worker requests a heartbeat without waiting for the periodic interval. Shutdown waits at most five seconds for pending cleanup without starting another client. Non-SDK engines, including the DSH adapter, do not report Copilot account quota. The latest root-agent SDK usage is relayed in the ephemeral `turn.done` event without another RPC. Completions without valid usage leave the last attested sample intact; the browser does not estimate tokens or persist them across reloads.

The host wire shape is `copilotQuota: { fetchedAt, quotaSnapshots }`, with only `premium_interactions`, `chat`, and `completions` buckets. `null` clears it; an omitted field is backward-compatible. Only owners can read it on `/api/hosts` and `/api/agents/manage`; it is not part of the global directory or repo-scoped embed config. The menu ring marks an offline host or a snapshot older than ten minutes without treating either as zero usage. The More button adds a status dot and accessible quota warning at 80% used (critical at 95%) when the snapshot is current.

An SDK turn authentication error clears any pending post-turn probe and does not schedule another one. Periodic polling continues, and successful sign-in refreshes immediately. The ring prefers the first measured limited bucket in Premium requests, Chat, Completions order, then falls back to an unlimited entitlement.

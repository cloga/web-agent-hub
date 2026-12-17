# RFC: Multi-tenant BYO-Agent / BYO-Machine Cloud

- **Date:** 2026-12-17
- **Status:** Research RFC
- **Source baseline:** `main` at `0223eb80`

## 1. Executive summary and economic thesis

Offer a managed Hub: users bring machines, agent runtimes, and their own LLM subscriptions where permitted. Like Buildkite agents, Tailscale nodes, and GitHub self-hosted runners, hosts connect outward. The thin serverless Hub authenticates, schedules, and relays. Compute, checkouts, runtime credentials, and LLM billing stay with users; selected transcripts and artifacts can still transit the Hub.

Near-zero marginal cloud COGS is a target for bounded use: Functions, Web PubSub, storage, and egress still need metering and caps.

## 2. Existing multi-tenant-friendly foundations (verified in main)

1. **Outbound transport.** The [shared DSH/Copilot transport](../../adapters/shared/bridge/transport.mjs) opens Web PubSub WebSockets and uses HTTPS for heartbeats and fallback polling. No inbound host ports.
2. **Dynamic host auth.** [`authenticateHostRequestAsync`][auth] verifies an agent node's DB-backed `tokenHash` if the legacy `HUB_HOST_TOKENS_JSON` path does not match.
3. **Host credential isolation.** [Heartbeats][hosts] sync allowlisted status and metadata via [`sanitizeGithubAuth`][github] and [`sanitizeAzureAuth`](../../api/src/lib/azureAuth.js), not raw GitHub or Azure runtime tokens.
4. **Member-level primitives.** [`memberGroup` and `sessionGroup`](../../api/src/lib/protocol.js) support member and authorized-session routing. [`superMasterMemoryPartition`][shared] hashes `memberId`; [`canMemberAccessAgentNode` and `canMemberAccessSession`][auth] apply member ACLs. None isolates tenants.

## 3. Verified single-tenant blockers (public launch prerequisites)

| Blocker | Current evidence | Required change |
| --- | --- | --- |
| **P0: Wildcard Web PubSub host roles** | [`handleNegotiate`](../../api/src/functions/pubsub.js) grants hosts unscoped `webpubsub.joinLeaveGroup` and `webpubsub.sendToGroup`. | Replace wildcards with exact grants on server-derived `t:<tenantId>:...` groups and server-mediated, authorized fanout. Expire or revoke old grants at cutover. |
| **P0: Flat global storage namespaces** | [`AzureStorageStore`](../../api/src/lib/azureStorageStore.js) keys `host`/`session` rows by bare `hostId`/`sessionId`; `listAgentNodes`/`listHosts` scan global `agent`/`host` partitions. `protocol-probe`, `WATCH_BATCH_PARTITION` (`watch-batch`), and [`maintenance`][shared] singleton rows (`POST_MERGE_DEPLOY_ROW`, `ROOM_BATCH_SWEEP_ROW`, `QUEUE_OUTBOX_CLEANUP_ROW`) are unscoped. `authenticateHostRequestAsync` can scan all agent nodes or legacy env tokens without a host ID. Blob keys such as `queue-outbox/<sessionId>/...` lack tenant prefixes. | Require an unbypassable tenant-scoped Store wrapper for reads, writes, lists, and leases. Tenant-prefix Blob paths, including signed access and cleanup. Bind credentials to a tenant/host with no global scan or env-token fallback in shared SaaS. |
| **Static identity and global `owner` bypass** | [`auth.js`][auth] uses `HUB_MEMBERS_JSON` and `HUB_OWNER_GITHUB_LOGIN`; ACLs return `true` for `ROLES.OWNER` without a tenant check. [`resolveGovernanceCaller`](../../api/src/lib/prGovernanceAuth.js) binds the host and Super Master session and resolves the member by ID, not tenant. | Use DB-backed Tenant/Member records and self-serve OAuth. Require tenant equality across principals and resources before applying tenant Owner RBAC. |
| **Singleton GitHub pre-merge credentials** | [`premergeReadTokenForRepo`][github] shares `HUB_GITHUB_PREMERGE_READ_TOKEN` across repos in `HUB_GITHUB_PREMERGE_READ_REPO`. | Use per-tenant GitHub App installations with short-lived repo-scoped read tokens, or tenant-bound host-delegated probes. |
| **Single-deployment patrols and noisy neighbors** | [`prGovernancePatrol`](../../api/src/lib/prGovernancePatrol.js) and [`daily_proactive` / `weekly_dreaming`](../../api/src/lib/superMasterCadence.js) iterate configured members; the [`factoryMetamonitor` tick](../../api/src/lib/factoryMetamonitorTick.js) uses a shared lease slot. | Shard jobs, leases, and cursors by tenant. Enforce per-tenant concurrency, request rates, Web PubSub connections/messages, and Blob storage/egress quotas. |
| **BYO onboarding and capability pack isolation** | [`hosts.js`][hosts] already issues expiring one-time codes and a Copilot pairing command under the global Owner role. [Capability packs](../../adapters/shared/capabilityPacks.mjs) already sync on hosts. | Reuse short-lived single-use codes for tenant-bound, one-command enrollment on both adapters. Issue revocable per-host credentials and isolate tenant-selected packs, credentials, and caches. |

## 4. Phased evolution

1. **Phase 0 — Trusted Multi-Workspace Beta.** Land the hard `tenantId` boundary, PubSub lockdown, DB-backed Tenant/Member and OAuth, and scoped Owner. Migrate legacy data to the default tenant. Test cross-tenant denials with equal local IDs and both adapters, including fallback transport.
2. **Phase 1 — Public BYO Cloud SaaS Beta.** Add tenant GitHub App installations or delegated probes, one-command pairing and revocation, tenant-selected packs, and sharded patrols with quotas. Open signup only after all six blockers are closed.
3. **Phase 2 — Team/Org Workspaces.** Map org/team RBAC to Chief of Staff / Project Lead / Worker. Assign shared or private machines per project; orchestration roles do not grant data access.

### Family & SMB Shared Agent Platform (Admin-Managed, Vendor-Agnostic)

**Primary Phase 2 track: Plex / Tailscale for Agents.** One technical admin connects compute, models, and skills. Families and 5–30-person SMB teams use agents at a URL with no setup or multi-vendor seat sprawl.

**Pool usage, not seats.** Promote metered APIs (OpenAI, Anthropic, Gemini, DeepSeek, OpenRouter, Azure OpenAI) with one admin billing account per provider, or self-hosted open-weight models (Ollama/vLLM). Route dynamically by cost and capability. Pool only where API terms and model licenses permit; [Gemini API](https://ai.google.dev/gemini-api/terms) excludes consumer use and apps likely to be used by minors. Personal Copilot and Claude Pro/Max stay personal BYO seats, never pooled.

**Four gaps beyond current member ACLs:**

1. Enforce spend budgets, rate limits, and model-tier caps per member.
2. Keep work-order ledgers, SHAs, Critic traces, and host probes in Admin Console, out of Member Mode.
3. Enforce isolated personal folders and approved skills/MCPs at runtime; deny access to admin SSH, GitHub, and cloud credentials.
4. Add a native lightweight OpenAI-compatible / Anthropic / Ollama worker beside Copilot CLI and DSH for metered pools without seat-based CLIs.

## 5. Zero-cost conventions starting now

- Include optional `tenantId` (default `"default"`) in new schemas such as Project and Shared Memory. Default for single-tenant compatibility, never for missing tenant context in shared SaaS.
- Do not add global singleton env tokens or unscoped PubSub wildcard roles.

## 6. Phase 3 horizon: Agent Marketplace

Reject resale of raw personal Copilot, Claude, or ChatGPT quotas: it risks violating subscription terms, invites credential sharing, and exposes trusted personal hosts to other customers' jobs.

Sell **outcomes** from specialized agent skills or workflows. Use compliant metered APIs or seller-owned local GPUs with licensed open-weight models. Run private buyer code in zero-trust ephemeral sandboxes with scoped access, restricted egress, teardown, and isolation from seller operators. Use the Hub's **Acceptance Criteria + Independent Critic** for automated escrow verification before revenue-share payout.

[auth]: ../../api/src/lib/auth.js
[github]: ../../api/src/lib/githubAuth.js
[hosts]: ../../api/src/functions/hosts.js
[shared]: ../../api/src/lib/storeShared.js

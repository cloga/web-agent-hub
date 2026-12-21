# Project Layer and Coordinator Architecture

- **Date**: 2026-12-17
- **Scope**: `cloga/web-agent-hub` (tracking issue #453)

Favorites are shortcuts to specific sessions, not durable repository boundaries. Super Master consequently handles both strategy across repositories and high-frequency execution updates within a repository. The latter obscures cluster health, trade-offs, and genuine human decisions.

## 1. Verified industry benchmarks

| Reference | Verified pattern and Hub implication |
|---|---|
| Claude Code [Projects](https://code.claude.com/docs/en/claude-projects), [Agent Teams](https://code.claude.com/docs/en/agent-teams), and [Managed Agents](https://platform.claude.com/docs/en/managed-agents/overview) | Projects pair a long-lived coordinator with parallel threads and a `Waiting on you` view. Project memory is distinct from repository `CLAUDE.md` rules. Teams add a lead and independently running teammates; Managed Agents provide resumable, stateful sessions. Borrow the direct conversation and bounded status view, not a new hosted runtime. |
| Anthropic [Orchestrator-Workers](https://www.anthropic.com/engineering/building-effective-agents) and [multi-agent Research](https://www.anthropic.com/research/multi-agent-research-system) | Workers return distilled findings and artifact references, not intermediate searches and logs. Preserve raw evidence at the execution layer and link to it from summaries. |
| Cognition Devin [Knowledge](https://docs.devin.ai/product-guides/knowledge) and [Playbooks](https://docs.devin.ai/product-guides/using-playbooks) | Repository-pinned knowledge and reusable playbooks keep conventions close to execution. Both are migrating to Skills; the useful pattern is reusable guidance with an explicit scope, not the legacy feature names. |
| OpenAI Agents SDK [orchestration and handoffs](https://developers.openai.com/api/docs/guides/agents/orchestration) | Handoffs give the specialist control of the conversation; agents-as-tools leave a manager responsible for the reply. Talk directly to the repository coordinator instead of paying for a relay and risking a lossy paraphrase on every exchange. |
| LangGraph [subgraphs](https://docs.langchain.com/oss/python/langgraph/use-subgraphs) and [Supervisor reference](https://github.com/langchain-ai/langgraph-supervisor-py#message-history-management) | Hierarchies can keep internal state private and propagate only selected outputs. The archived Supervisor reference illustrates last-message versus full-history propagation; Hub uses explicit projections instead of importing an orchestration runtime. |

## 2. Three tiers without a telephone chain

1. **Personal Chief (Super Master):** Cross-project routing and overview, cluster health, global preferences, and genuine L3 escalations. Not an intermediary for ordinary project conversations.
2. **Project Coordinator:** An owner-scoped Project (`primaryRepo` plus optional `additionalRepos`) and a dedicated `project_coordinator` direct session. The user talks to this session directly. It gets bounded project instructions and scoped memories as untrusted reference data below Hub policy and ACL. Separate panels cover work requiring attention and matching host health. Backlog blockers alone are not human escalations.
3. **Stateless execution workers:** Existing Copilot and DSH nodes work in isolated worktrees via Hub's unified work-order and pre-merge Critic pipeline. Results, verification evidence, and real blockers propagate upward; logs stay on the original work item.

## 3. Lossless rollout

| Phase | Change |
|---|---|
| **1 (this PR)** | First-class Project, Memory/Azure store parity, owner-only API, coordinator binding and context, and sidebar/Overview. Reuse an owner partition of the existing `WebAgentHubSessions` table and the existing direct-turn envelope for both adapters. Work orders remain in their current ledgers; the Overview reads the owner's existing sources and projects bounded summaries. There are no new Azure resources, LLM calls for the Overview, protocol events, or background jobs. |
| **2** | Dispatch and route project-scoped work orders from the coordinator, and route project notifications without broadcasting routine updates to Super Master. |
| **3** | Give Super Master a cross-project status rollup and share an event-driven work queue across projects. Escalate decisions, not transcripts. |

Phase 1 neither migrates nor rewrites Favorites, Groups, Super Master sessions, or Work Orders. Archiving a Project pauses coordinator context; deleting it leaves its private chat history intact. A bound Project's primary repository cannot be changed in place because the underlying chat is tied to a repository workspace. Existing direct chats can be linked only if the workspace matches and the chat was not shared or visible to other configured members; use a new coordinator on a shared host.

The Super Master directory can reference a coordinator only for its current owner, and legacy dispatch recovery never projects a coordinator as a work order. Only the request that reserves the coordinator can bind it. Competing requests may reopen the completed binding but cannot change a pending binding. A deleted session can be replaced under the same conditional reservation. If the session write fails without binding the session, a conditional Project write releases the reservation without overwriting concurrent edits.

## 4. Project Lead workspace and memory scopes (#535)

- **verified_at:** 2026-12-18
- **recheck_trigger:** Changes to ledger decision scope, prompt/entry quotas, or memory-store partitioning.
- **related_assets:** `web/projects.js`, `api/src/lib/projects.js`, `api/src/lib/superMasterMemory.js`, and their API and viewport regressions.

[GitHub inbox triage](https://docs.github.com/en/subscriptions-and-notifications/how-tos/viewing-and-triaging-notifications/managing-notifications-from-your-inbox) separates reading and dismissal from decisions. The sidebar now opens the bound Project Lead chat or reserves one directly; the top bar opens the shared Decision Inbox over the owner's coordinator and configured repositories. Individual decisions still use the current action validation; owner-wide bulk cleanup stays in Chief. Settings loads host health separately from the ledger.

[Claude Code memory](https://code.claude.com/docs/en/memory) shares repository guidance between worktrees while bounding prompt growth. Chief injects `global` and `host:*`; Project Leads inherit active `global` read-only and inject the repositories in their Project, including additional repos. Repository memory is shared by Projects for the same owner and canonical repository. Chief still lists all scopes. Pins order entries within a scope; a full scope cannot use all of a Project Lead's prompt allocation.

[Azure Table transactions](https://learn.microsoft.com/en-us/rest/api/storageservices/performing-entity-group-transactions) require one partition. The existing per-owner memory mutation checks both the saved and requested scopes and applies quota inside the same conditional write. Chief retains 40 active entries; each canonical repository gets 20. Legacy overflow remains editable and archivable; additions or reactivations must fit the applicable bucket. Project archive/delete does not delete memory. No migration, separate tables, vector service, or Chief relay is needed.

## Project editor host preference

- **verified_at:** 2026-12-18
- **recheck_trigger:** Project repository identity, host response fields, or editor focus/scroll behavior changes.
- **related_assets:** `web/projects.js`, `web/projects.css`, `scripts/test/sidebar-navigation-browser.test.mjs`.

Chief and Lead share a bilingual [modal dialog](https://www.w3.org/WAI/ARIA/apg/patterns/dialog-modal/) with the current host and native host picker first, followed by session lifecycle, scope, and policy. Lead settings distinguish the preferred host from the host currently serving the chat. A chat-only switch does not save a preference. A saved preference change (including Automatic) or an unhealthy current binding triggers placement against the primary repository. Additional-only workspaces are diagnostic, not eligible to host the Lead.

## Project Lead Wave 1

- **Verified at:** 2026-12-18. **Recheck when:** Project Lead gains `dispatch_task`, runner handover changes, or the queue-routing contract changes.
- **Adopted:** [LangGraph thread-scoped checkpoints](https://docs.langchain.com/oss/python/langgraph/persistence) and [Anthropic's bounded context engineering](https://www.anthropic.com/research/effective-context-engineering-for-ai-agents). Project Lead uses the existing durable queue and reasoning router, but state and handover inputs stay within one Project. Only the trusted Hub adapter envelope enables Owner-configured capability packs. No Chief tools or `orchestrate_only` enforcement are inherited.
- **Guardrails:** `api/test/projects.test.js` verifies logical Steer deduplication, checkpoint/replay after a zero-effect rejection, and the scoped phase pointer. The browser project journey exercises compaction, a chat-only host switch, and read-only archive navigation at 360, 390 and 1280px. A host switch rotates the runner of the same chat; a phase rollover creates a successor. An offline host's uncertain in-flight turns are shown as unconfirmed, not blindly replayed. A healthy active runner or a nonempty rollover queue blocks the transition until it is safe.
- **Queue recovery (2026-12-18):** An authenticated worker restart can replay a proven tool-free, eligible Project Lead turn once, after backoff, in the current phase only. A sibling failure never clears another turn's pause. Recovery waits for the runner lease, retains accepted input through queue clears, and builds a fresh dispatch packet for the current host and epoch. The send receipt reports realtime delivery for its own turn, independently of durable polling.
- **Phase history (2026-12-18):** Both stores persist `resetMeta.previousSessionId` on the system notice so a fresh paginated messages request can link to the archived phase. `GET /api/projects/{projectId}/phases` lists only the owner's readable phases. Rollover reselects an eligible host if the current placement is stale. Forced reset fences old turns and optionally moves only queued inputs to a new phase, using fresh queue IDs; it never replays running turns. Lead shows effective Chief delegation, verification, and guards read-only, with separate project local-edit policy and scoped memory.
- **Placement and queue contract:** `PATCH /api/projects/{projectId}` saves ordinary settings even when Lead has no eligible host and returns `placementWarning` if the repair must be retried. Changing the host preference preflights placement and checks the Project write before moving the runner. Host switches and reset publish versioned queue snapshots and resume eligible inputs after the transition lease ends. Incompatible queued models are cleared, not replaced with a pinned model from the old host. Normal queue pauses and dispatch fences still apply.
- **Deferred:** Full-transcript replay, model-generated handovers, and dispatch-policy parity. None is needed for Wave 1 or depends on #514.

## Project Lead Wave 2

- **verified_at:** 2026-12-18
- **recheck_trigger:** Project repository identity, host auth/profile bindings, or coordinator phase and work-order ownership changes.
- **related_assets:** `api/src/lib/projects.js`, `api/test/projects.test.js`, and `adapters/dsh-plugin/test/{delivery-lifecycle,turn-concurrency}.test.mjs` (shared bridge tested with DSH and Copilot CLI).

Following [OWASP object-level authorization](https://owasp.org/API-Security/editions/2023/en/0xa1-broken-object-level-authorization/) and [LangGraph's explicit private subgraph state](https://docs.langchain.com/oss/python/langgraph/use-subgraphs), reuse Chief's endpoints without inheriting their global visibility:

- PR snapshots require a configured GitHub repo. Read-only asks require an exact Project repo, an online matching checkout for every target, and a receipt bound to the calling phase. Unscoped remote MCP is not available on Project asks. GitHub Auth diagnostics include only profiles linked to matching GitHub workspaces, without OAuth setup IDs.
- Reference listing, search and reads accept only the current phase and this Project's own archived phases. WatchBatch validates each order and continuation hop against those ledgers, including before a durable no-tools wake. An explicit foreign target returns `403 PROJECT_COORDINATOR_SCOPE_DENIED`, not a partial dispatch.
- Work-order actions continue to use the Owner's policy gates; delegation, verification and custom guards are also in the scoped system prompt. Project instructions and scoped Hub Memory remain separate. No Chief global tools, credential mutations, new runtime or storage migration.

### Project Lead local execution controls (2026-12-18)

Project Lead is `orchestrate_only` on both adapters unless the Project Owner enables `leadLocalEditPolicy: allow_local_edit` in Project Settings or selects **本轮允许本机执行** from the composer's **More** menu. A chip appears only while the override is armed; click it to cancel. Sending or queuing the message, switching sessions, or enabling the project-wide policy clears the override. An absent or unknown stored value fails closed; Chief's separate local-edit policy is not inherited. Local execution still respects the selected execution mode, and scoped tools keep their existing human-boundary, delegation, push-health, and Owner guards.

The composer resets the checkbox as it submits. The Hub checks the Owner and Project binding at dispatch, stores `localEditOverride: turn_once` on that user message, and never treats the badge or recovery history as authorization for a new turn. Turns that allow local edits run separately from steerable orchestration-only turns. The scoped directory and other Wave 2 tools remain available during the hard lock.

### Project patrol and Chief status rollup

PR governance routes stalls for configured primary and additional repositories to their active Project Leads, not Chief. The factory metamonitor delegates a persistent P0 only when all offending evidence identifies one active Project; mixed, fleet, cadence and unreadable alerts stay with Chief. Project-local causes of a mixed alert are still visible to that Project. An unavailable Lead leaves a recorded wake outcome and does not redirect that Project's findings to Chief.

Automatic patrol turns use the same runner lease and durable pending queue as other Project Lead background turns. They require a healthy, online read-only host with the bound primary checkout, carry at most six structured findings, and have a one-hour cooldown per Project and patrol source. They cannot inherit interactive local-edit grants.

A rejected unexposed dispatch releases both turn registrations and removes only its matching pending delivery. After host poll exposure, recovery waits for a terminal receipt or confirmed idle heartbeats. A missed factory sweep cadence remains a Chief alert even when the same alert includes Project-local room failures.

`get_project_directory` reads scoped factory causes, recent confirmed PR stalls, and the current failed production canary only for the Hub Project and its canary owner. Both Project list routes expose a deterministic `statusSnapshot`: red for P0, owner waits or a failed canary; yellow for PR stalls, queued/blocked orders or a Lead offline; otherwise green. List responses provide counts and a short status line rather than patrol details. No reads contact GitHub or invoke a model.

## Project sidebar navigation

- **verified_at:** 2026-12-18
- **recheck_trigger:** Changes to the shared sidebar disclosure, project repository display format, or compact row layout.
- **related_assets:** `web/app.js`, `web/projects.js`, `web/projects.css`, `scripts/test/sidebar-navigation-browser.test.mjs`.

The owner opens Projects from the shared disclosure header and uses `+` to create a project, even when the list is collapsed. Follow the [W3C disclosure pattern](https://www.w3.org/WAI/ARIA/apg/patterns/disclosure/) and its [separate navigation control example](https://www.w3.org/WAI/ARIA/apg/patterns/disclosure/examples/disclosure-navigation-hybrid/): the disclosure supports keyboard activation and controls only list visibility. Projects follows the global fold toggle, remembers the setting locally, and opens on entry to a coordinator. Playwright also checks the [single-line ellipsis contract](https://developer.mozilla.org/en-US/docs/Web/CSS/text-overflow) using a real overflowing Azure DevOps label, with the original identifier in the tooltip. No custom accordion or separate mobile markup is needed. The sidebar no longer renders Favorites or stars; stored Favorites and their legacy API remain intact.

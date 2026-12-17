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
2. **Project Coordinator:** An owner-scoped Project (`primaryRepo` plus optional `additionalRepos`) and a dedicated `project_coordinator` direct session. The user talks to this session directly. It gets bounded project instructions and active `repo:<primaryRepo>` cloud memories as untrusted reference data below Hub policy and ACL. A zero-LLM Overview shows active work, pending verification, things waiting on the user, recent completions, and matching hosts with current health. Backlog blockers alone are not human escalations.
3. **Stateless execution workers:** Existing Copilot and DSH nodes work in isolated worktrees via Hub's unified work-order and pre-merge Critic pipeline. Results, verification evidence, and real blockers propagate upward; logs stay on the original work item.

## 3. Lossless rollout

| Phase | Change |
|---|---|
| **1 (this PR)** | First-class Project, Memory/Azure store parity, owner-only API, coordinator binding and context, and sidebar/Overview. Reuse an owner partition of the existing `WebAgentHubSessions` table and the existing direct-turn envelope for both adapters. Work orders remain in their current ledgers; the Overview reads the owner's existing sources and projects bounded summaries. There are no new Azure resources, LLM calls for the Overview, protocol events, or background jobs. |
| **2** | Dispatch and route project-scoped work orders from the coordinator, promote a Favorite in one click, and route project notifications without broadcasting routine updates to Super Master. |
| **3** | Give Super Master a cross-project status rollup and share an event-driven work queue across projects. Escalate decisions, not transcripts. |

Phase 1 neither migrates nor rewrites Favorites, Groups, Super Master sessions, or Work Orders. Archiving a Project pauses coordinator context; deleting it leaves its private chat history intact. A bound Project's primary repository cannot be changed in place because the underlying chat is tied to a repository workspace. Existing direct chats can be linked only if the workspace matches and the chat was not shared or visible to other configured members; use a new coordinator on a shared host.

The Super Master directory can reference a coordinator only for its current owner, and legacy dispatch recovery never projects a coordinator as a work order. Only the request that reserves the coordinator can bind it. Competing requests may reopen the completed binding but cannot change a pending binding. If a previously bound session is deleted, the owner can create a new coordinator from the Overview or link another eligible chat; the replacement uses the same conditional reservation. If the session write fails without binding the session, a conditional Project write releases the reservation without overwriting concurrent edits.

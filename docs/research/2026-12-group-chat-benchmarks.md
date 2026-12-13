# Group Chat (Multi-Agent) Benchmark & Architecture Note

- **Date**: 2026-12-09
- **Scope**: Web Agent Hub’s experimental group chat

## 1. Verified Industry Benchmarks

1. **Microsoft Agent Framework — Group Chat Orchestration & AutoGen Magentic-One**
   - Sources: [Microsoft Learn — Group Chat Orchestration (2026-10)](https://learn.microsoft.com/en-us/agent-framework/workflows/orchestrations/group-chat), [AutoGen Magentic-One](https://microsoft.github.io/autogen/stable/user-guide/agentchat-user-guide/magentic-one.html)
   - Pattern: Centralized `GroupChatManager` owns the shared transcript, selects the next speaker (`RoundRobin` / `Selector` / custom routing), disables repeated self-speaking (`allow_repeated_speaker=False`), and enforces **hard termination guardrails** (`MaximumIterationCount`, `termination_condition`).
2. **LangGraph 1.0 & CrewAI 1.0 (GA 2025–2026)**
   - Pattern: Deterministic routing + explicit Human-in-the-Loop (HITL) interruptibility outperform open-ended autonomous LLM chatter in production.
3. **IM-Style Multi-Agent Chatrooms (e.g. `GUTYL/agent-group-chat`)**
   - Pattern: Separates explicit `@mention` / `@all` IM routing from topic loops; routes deterministically (`@mention` → rules → fallback) and caps multi-hop relays.

## 2. Gap Analysis & Executable Guardrails for `web-agent-hub`

| Dimension | Industry Lesson | `web-agent-hub` Decision & Guardrail |
|---|---|---|
| **Infrastructure ($0 cap)** | Separate actor runtimes add servers & WS sockets | Reuse existing SWA Functions + single `session:<roomId>` Web PubSub group (0 extra WS connections; protects 20-conn / 20k-msg-day Free cap). |
| **Dual-Adapter Parity** | Heterogeneous agents need unified protocol | Cloud `api/src/lib/groupChat.js` + existing `WebAgentHubBridge` — both `dsh-plugin` and `copilot-worker` work with zero host-side protocol fork. |
| **Runaway Loop Prevention** | Unbounded agent-to-agent chatter burns quota | Phase 2 handoff enforces: `maxHops` hard ceiling (default `3`, range `0..5`), strict self-mention exclusion, `@all` disabled for agent-to-agent relays, and global `POST /api/sessions/{id}/stop` kill switch. |
| **Session & Identity Isolation** | Agents must know who spoke and which task is theirs | Each participant binds its own isolated local session keyed by `roomSessionId` (`hub-<sha256(roomId)>` on DSH; `sessionMap.get(roomId)` on Copilot); cloud injects `[Group Chat 协作群]` role header + last 16 attributed messages. |

## 3. Rejected / Deferred Options

- **Rejected**: Unbounded LLM-driven free-for-all chat (high token & Web PubSub quota burn risk).
- **Rejected**: Adding a dedicated Python AutoGen/LangGraph backend (breaks $0 Azure SWA Serverless architecture).
- **Deferred**: Smart relevance/selector routing when no `@mention` is provided (currently silent `no_mention` — persists human chat without waking any agent until explicitly `@mention`ed).
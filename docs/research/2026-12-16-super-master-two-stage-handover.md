# Super Master two-stage handover

**Verified:** 2026-12-16. **Recheck when:** reset stops creating a successor ID,
host tool isolation changes, or session metadata moves off Azure Table Storage.
**Related:** `superMasterHandover.js`, shared host bridge, queue outbox.

## References and decisions

- [Anthropic: Effective context engineering](https://www.anthropic.com/research/effective-context-engineering-for-ai-agents) separates structured notes from transcript compaction. Keep task state and unanswered pointers deterministic; use model summarization only for optional semantic context.
- [LangGraph persistence](https://docs.langchain.com/oss/python/langgraph/persistence) separates checkpoint state from cross-thread memory. Keep each successor's Brief state explicit and bind transcript reads to the owning member and archived predecessor chain.
- [Azure Table data model](https://learn.microsoft.com/en-us/rest/api/storageservices/understanding-the-table-service-data-model) caps entities at 1 MiB and UTF-16 string properties at 64 KiB. Use the existing 28,000-code-unit chunker, a 22 KiB snapshot budget and a 3,000-byte Brief ceiling.

## Executable guardrails

- `super-master-two-stage-handover.test.js`: register the authenticated callback at cold start, cap each of up to 16 recent messages after XML escaping, prioritize live/exception orders over queued examples, reject malformed Briefs and fence duplicate/late host events.
- `super-master-handover.test.js`: commit the delivery marker with the durable user-turn outbox; cover ready-first, fallback-then-late, and exact previous-phase message pagination and ACLs.
- `adapter-foundations.test.mjs`: only run after a successful host claim and disable all tools, skills and MCP in an isolated low-effort turn. Reset never waits on the model. Recovery reuses the existing heartbeat; one claimed run is allowed per successor. Older adapters ignore the new command and fall back to the snapshot. Semantic dispatch stays on the already assigned Copilot SDK host; DSH shares the lookup and baseline behavior.

**Rejected:** blocking turn 1 on a model (latency and failure coupling), replaying the entire transcript (budget and relevance), and applying the repository `session-handover` skill (it manages human/agent worktrees and automations, not orchestrator phase state). In-place compaction does not create a predecessor, so it uses the stage-one improvements without starting a new phase Brief.

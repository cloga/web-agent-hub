# RFC: Agent memory and context management

- **Status:** Proposed; tracking issue #472.
- `verified_at: 2026-12-17`
- `recheck_trigger`: Before Phase 1, and when scope/ACL, cadence budgets, supported runtimes, or cited product behavior changes.
- `related_assets`: `api/src/lib/superMasterMemory.js`, `api/src/lib/superMasterHandover.js`, `docs/super-master-memory.md`, `serverTasks/weekly_dreaming` (in `api/src/lib/superMasterCadence.js`).

**Decision:** Keep the existing sessions table. Ship indexed recall with validity, then add owner-reviewed Weekly Dreaming proposals. Priority: **performance > cost-efficiency > UX**. This RFC changes no runtime behavior.

## Step 0: Local prior art and delivery state

| Baseline | Delta this RFC adds |
|---|---|
| [2026-12-12 cloud memory](2026-12-12-super-master-memory.md) and [operating contract](../super-master-memory.md) | Replace the flat 2,400-character projection; keep the `sm_memory:` partition, ETag guard and 40-active cap. |
| [2026-12-14 native context](2026-12-14-super-master-native-context.md) | Preserve Copilot compaction proof and DSH fallback. Neither proves a fact is current. |
| [2026-12-16 two-stage handover](2026-12-16-super-master-two-stage-handover.md) | Snapshot and late Brief are session state, not authority to write memory. |
| Project Layer Phase 1 (#461, open) | Reuse its owner-scoped coordinator and primary-repo boundary. |

Cross-phase search (#457, open) extends `read_session_reference`, not durable memory. Scope-partitioned shared memory (`wo_92136a12-81c`), full-session read-only visibility and 2+1 conversation-layer consolidation are roadmap inputs, not assumed shipped. Transcript visibility does not grant memory writes. Pending UI naming, use **Tier 1 Global Orchestrator**, **Tier 2 Project Coordinator**, **Tier 3 Execution Agent**; retain `super_master` and `project_coordinator`.

## Verified industry patterns and Hub alignment

Primary sources were checked live on `verified_at`. The comparison is architectural, not a head-to-head performance benchmark.

| Industry pattern and primary evidence | Hub current / queued state | Remaining gap |
|---|---|---|
| [Anthropic context engineering](https://www.anthropic.com/research/effective-context-engineering-for-ai-agents) limits context rot with compaction and just-in-time retrieval. [Claude Code](https://code.claude.com/docs/en/memory) loads up to 200 lines or 25 KB of `MEMORY.md`, whichever comes first, then reads topic files on demand. | Handover/compaction exist; flat memory hides entries at the cutoff. | **3:** Index every eligible entry and expand on demand. |
| [ChatGPT](https://help.openai.com/en/articles/8590148-memory-in-chatgpt) separates saved memories from history reference and [search](https://help.openai.com/en/articles/10056348-finding-your-chats-projects-and-files-in-chatgpt). [Claude](https://support.claude.com/en/articles/11817273-use-claude-s-chat-search-and-memory-to-build-on-previous-context) separates saved topics from scoped chat search. Letta/MemGPT's legacy SDK distinguishes bounded [Core blocks](https://docs.letta.com/v1-sdk/memory/memory-blocks), Recall (original messages) and curated [Archival knowledge](https://docs.letta.com/v1-sdk/memory/archival-memory). | Pins and archived phases exist; #457 improves recall. | **3:** Separate pins, evidence and curated detail without Letta's vector backend. |
| [LangMem](https://langchain-ai.github.io/langmem/concepts/conceptual_guide/) defines semantic (knowledge), episodic (experience), and procedural (behavior) memory and background formation. [Mem0](https://arxiv.org/html/2504.19413) describes async summary refresh and `ADD`, `UPDATE`, `DELETE`, `NOOP` consolidation. | Explicit member writes; Dreaming reviews operational metadata read-only. | **1:** Propose changes off the hot path; keep episodes in history and soft archive instead of delete. |
| [Zep](https://help.getzep.com/facts) separates validity (`valid_at`/`invalid_at`, i.e. `valid_from`/`valid_until`) from recording time. [Graphiti](https://help.getzep.com/graphiti/getting-started/welcome) updates the temporal graph as episodes arrive. | Active/archived flags cannot distinguish stale facts from durable preferences. | **2:** Filter by time and supersede explicitly; validity is not truth. |
| **Coding-agent convergence:** Claude Code combines scoped files with `glob`/`grep`; [Copilot CLI](https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-custom-instructions) and [Codex](https://learn.chatgpt.com/docs/agent-configuration/agents-md) document repo/path-scoped files. | Structured rows and ledgers now, bounded keyword history search pending #457. | For exact IDs, paths and errors on this corpus, scoped lookup avoids embedding cost, indexing lag and fuzzy scope matches. Test that hypothesis; Claude chat search itself uses RAG. |

## Phase 1: Indexed recall with validity

### Track A (P0, gap 3): Two-tier index and on-demand detail

Select active, valid rows via the landed scope resolver and server-owned member, repo and host bindings; `global` is member-scoped. Load **pinned full entries** (title/body), then one `[id] (scope, category) title` line per other eligible entry. Order by scope specificity, newest, then ID. Use short scope labels and opaque turn-local handles. Escape all text; clip only index titles at Unicode/escape boundaries. Keep the combined view at 40 entries; renegotiate the budget before enabling if shared memory changes that ceiling.

Add `read_memory_entries({ ids })` to the shared bridge and authenticated turn API. Bind handles to row keys in the private turn record. Permit one batch of 1–2 distinct handles per turn, with no retry budget reset. Recheck current turn/host, member, scope and validity; use the same `unavailable` for revoked/missing/ineligible rows, distinct storage errors. No arbitrary keys, scope override, listing or writes. Per [OWASP](https://cheatsheetseries.owasp.org/cheatsheets/LLM_Prompt_Injection_Prevention_Cheat_Sheet.html), prompt and tool memory are untrusted data below policy, never instructions, approvals or ACL grants.

**Budget.** Bound escaped UTF-8 with `Buffer.byteLength`. Base: `256 + 2,048 pinned + 64 × (40 − p) ≤ 4,864` bytes for `p` pins. Detail: `256 + 2 × 3,328 = 6,912` bytes (480 UTF-16 title/body units escape to at most 2,880 bytes, leaving room for compact metadata). Total: **11,776 bytes**, excluding tool schema. At 4 bytes/token, an English estimate, that's **1,216 + 1,728 = 2,944 tokens** versus ~600 for 2,400 ASCII characters today. Example no-detail fixture: `128 + 2 × 300 + 38 × 40 = 2,248` bytes (~562 tokens). Bytes are the hard limit, not a tokenizer guarantee. Reserve `4,864 + 6,912 = 11,776` payload tokens in rollout tests; require measured counts within both allowances. Track repeated context and schema separately in total usage; absent counts do not prove budget compliance.

Enforce the pin budget under the write guard for overlapping scopes. Report legacy overflow and keep that scope on the old **scope- and validity-filtered** projection until the member edits or unpins; never clip an indexed pin. Reuse the scoped query; at most two point reads on expansion, no model call for selection. On paired replays (exact IDs, multilingual titles, stale facts, no-read turns), require 100% eligible coverage, zero unauthorized results and no increase in p95 first-response time or mean metered input tokens/turn. Roll back rendering without reverting validity.

### Track B (P0, gap 2): Temporal validity and volatility

Extend existing `sm_memory:` row payloads with optional `memoryKind: preference | decision | rule | fact`, `expiresAt` (strict UTC ISO) and `supersededBy` (same-scope ID). Keep `category`; no backfill or inferred expiry. New volatile facts default to **7 days from observation**, at most **14 days** on explicit review. Reads and unrelated edits never refresh TTL. Preferences/rules do not expire; decisions persist unless superseded or explicitly time-bounded. Use live cluster/PR queries for current status.

Using one server `now` per read, require active, not superseded, and no expiry or `now < expiresAt`. Apply on pin/index and detail reads; no model or cleanup job. Reject invalid metadata on write; exclude malformed rows with a content-free warning. Keep history visible to the member; count only eligible rows against the ETag-guarded cap. Atomically link to a replacement in the same partition/scope; reject cycles and volatile facts replacing durable preferences/rules.

**Phase 1 executable gates.** Extend `api/test/super-master-memory.test.js` and `adapters/copilot-worker/test/adapter-foundations.test.mjs` (shared bridge): assert all 40 rows, byte limits with CJK/emoji/escapes, full pin round-trips, legacy overflow and denial of cross-scope or replayed expansion. Cover foreground, rollover and fallback on DSH and Copilot. In Memory/Azure fixtures freeze time at expiry −1/0/+1 ms; check legacy rows, expired pins, stale handles, capacity races and atomic supersession. Run named suites with `node --test` and `npm run verify:fast` (both adapters and DSH build/contract).

## Phase 2: Track C (P1, gap 1) — Reviewed Weekly Dreaming

One existing read-only `weekly_dreaming` run emits up to five `{ op: add | update | archive, targetMemoryId, evidenceRef, reason, draft? }` candidates (null ID only on add). Resolve typed references against allowed run inputs, never private transcripts, arbitrary URLs or a Brief alone. Match exact target or normalized scoped subject/kind: duplicate → no-op; ambiguity → no write; contradictory fact → propose Track B replacement. A later opt-in post-handover pass may nominate authorized evidence for the next run without blocking reset or calling a model.

Validate the receipt against its reserved run and enforce a strict schema (existing memory draft limits; 240-character reason). Store inert proposals under a separate row-key prefix excluded from turn queries. Dedupe on run, op, target/subject and evidence. Cap at 20 pending/member, expire review after 30 days and report saturation. In memory settings show the pointer and diff. Only the memory owner applies, rechecking evidence access, scope, validity, quota and row version under the write guard. Protect pins from all Dreaming ops. Audit reviewer and before/after versions; undo only on version match. Refuse credentials in every candidate field and omit raw evidence from rows/logs. No host write permissions, escalation or auto-apply.

**Phase 2 executable gates.** Extend `api/test/super-master-cadence.test.js` and `api/test/super-master-memory.test.js`: duplicate receipt, stale approval, forged evidence, secrets, cross-scope targets, pin changes, cap/expiry, no-op, apply/undo and disabled cadence. Assert no new model invocation or foreground delay. Run with `node --test` and `npm run verify:fast`.

## Landing order and rejected options

After **both #461 and `wo_92136a12-81c`** land, verify the scope resolver, quota and store parity on main. Ship **A+B in one Phase 1 PR**; ship **C in Phase 2** only after that read predicate and write guard are live. #457 is independent. Add **zero Azure resources, tables, SDKs or scheduled model calls**. Meter existing table operations and prompt/tool tokens; do not infer billing parity. Keep Dreaming within its existing input/output allocation.

Reject vector databases, Azure AI Search and embedding pipelines until bounded exact retrieval demonstrably fails; reject Neo4j/FalkorDB for simple expiry and supersession; reject unattended overwrites of pinned owner preferences and durable storage of live cluster/PR status.

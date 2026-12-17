# Hub Memory: Chief and Project Leads

Open **Chief settings → 长期记忆（按作用域共享）** or **项目记忆** in a Project workspace. Both panels use the same member-owned Hub Memory. Existing IDs and rows stay in the Azure sessions table under the original `sm_memory:` partition; no migration or new resource is required.

| Scope | Chief | Project Lead |
| --- | --- | --- |
| `global` | Edit; inherited by default | Read-only; inherited by default |
| `host:<hostId>` | Edit and inherit for accessible hosts | Read-only for project hosts in the panel; not injected into project turns |
| `repo:<repository>` | Read via an explicit panel/API scope filter, not in the base prompt | Edit and inherit for the project's primary and additional repositories |

## API and validity

- `GET /api/memory` and `GET /api/memory/{memoryId}` accept `scope`, `category`, `includeArchived=1`, and an optional `projectId`. Project context is validated against the authenticated owner and the project's configured repos. The project list includes read-only `inherited` entries. Records report `memoryStatus`; counts exclude expired, superseded, archived, and malformed rows.
- `POST /api/memory`, `PATCH /api/memory/{memoryId}` and `DELETE /api/memory/{memoryId}` use the same `projectId` and scope rules. Delete only archives. Writes retain the existing 80/400 UTF-16 title/body limits, categories, credential rejection, optional ID/dedupe key, and up to six tags. The `/api/super-master/memory*` and project-memory routes remain aliases using the same rows. Legacy Chief clients retain their existing explicit repository-write behavior on the legacy routes only.
- Optional `memoryKind`: `preference`, `decision`, `rule`, or `fact`. Facts get 7 days by default and can be explicitly reviewed for up to 14 days; the editor offers 1, 7, and 14 day presets using the server clock. `expiresAt` must be a strict UTC ISO timestamp; expiry takes effect exactly at that instant. Decisions may expire explicitly. Preferences/rules never expire. Reads and unrelated edits never renew facts, and untyped legacy rows get no inferred expiration.
- PATCH `supersededBy` to link to an active same-scope replacement. POST a replacement with `supersedes: "<old id>"` to create it and mark the old row in one ETag-guarded transaction, even at capacity. Cycles, cross-scope links, and replacing durable preferences/rules with facts are rejected.

## Turn recall and rollout

References are untrusted data, never policy, approvals, or authority. The indexed view reserves at most **4,864 escaped UTF-8 bytes** for complete pins and one index line for each other active row (up to 40). Overlapping project views and the 2,048-byte pin allowance are checked on writes. Legacy overflow is reported in the panel and uses the scope- and validity-filtered flat reference until corrected.

Both adapters advertise `hubMemoryRecall` and expose `read_memory_entries({ids})` when indexed handles are present. The host-authenticated endpoint `POST /api/sessions/{sessionId}/turns/{turnId}/memory` accepts one batch of one or two distinct handles. Bindings are private to the active turn; a valid batch consumes the allowance before reading rows. Missing, expired, moved, revoked, and replayed handles return `unavailable`; storage failures are distinct. Tool reference text is bounded to **6,912 escaped UTF-8 bytes**.

**Default: indexed rendering is off.** A staging slot can set `HUB_MEMORY_INDEXED_RECALL=1` after both adapter digests are available. An unset flag (or `0`) restores flat rendering without changing validity or storage. Unsupported hosts and out-of-budget views always use flat rendering.

**Live gate** ([RFC #473](research/2026-12-17-agent-memory-context-benchmark-rfc.md), benchmark rechecked 2026-12-18 against [Claude Code](https://code.claude.com/docs/en/memory), [Zep](https://help.getzep.com/facts), and [OWASP](https://cheatsheetseries.owasp.org/cheatsheets/LLM_Prompt_Injection_Prevention_Cheat_Sheet.html)): within 24 hours of staging deployment, use an authorized disposable Project and the same model/settings/fixtures on DSH and Copilot. Pair flag-off and flag-on turns in randomized order, covering exact IDs, multilingual titles, stale facts, and no-read turns across Chief and Project Lead. Record turn IDs, first-response latency, actual metered input tokens (including schema and repeated context), separate base/detail payload tokens, and scope/coverage results. Require 100% eligible coverage for indexed views, zero unauthorized results, no increase in nearest-rank p95 latency or mean metered input tokens, and measured base/detail counts within 4,864/6,912 token reservations. Missing meter values are unverified, not zero. Verify both role panels at 360px and desktop; exercise creation, expiry, scoped filtering and inherited read-only state. Do not enable production recall until the paired gate passes; rerun when source benchmarks, structured limits, or adapter metering change.

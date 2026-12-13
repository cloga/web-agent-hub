# Super Master long-term memory

Open **Super Master settings → 长期记忆（跨会话继承）** to add, pin/unpin or archive preferences, decisions, cluster lessons and routing rules. Memory persists in the existing Azure sessions table under a member-specific `sm_memory:` partition. No host update or new cloud resource is needed.

Every Super Master turn (including a new session, rollover, host switch and automatic delivery verification) loads the session owner's active memories server-side. Both DSH and Copilot receive the same protocol prompt without adapter changes. Reads that fail produce a content-free warning and do not block the turn. Memory never enters the global directory. The reference block is at most 2400 characters, pinned first then newest; overflow is truncated, so 40 active entries does not mean every entry fits every prompt. Scope is descriptive metadata and never grants access.

Member-cookie authenticated endpoints (including Owner) access **only that member's** entries:

- `GET /api/super-master/memory?includeArchived=1&category=preference` returns `{ok, items, activeCount, maxItems, promptChars, maxPromptChars}`. `activeCount` and prompt budget describe all active memories, independently of filters.
- `POST /api/super-master/memory` accepts `category`, `title` (1–80 characters), `content` (1–400), optional `id` or `dedupeKey` (1–80 ASCII letters/digits/underscore/hyphen), `scope` (`global`, `repo:owner/name`, `host:hostId`), `tags` (up to 6 nonempty strings of at most 40 characters), `source` (`owner_explicit`, `super_master`, `dreaming`), `pinned`, `active`. The latter two must be booleans. Defaults: global, owner_explicit, false, true. Timestamps are server-owned. A dedupe key deterministically identifies one entry within the member's partition; an explicit conflicting ID is rejected.
- `PATCH /api/super-master/memory/{memoryId}` edits an existing entry; `DELETE` soft archives (`active:false`). Both return `{ok,item}`; another member's or unknown ID returns 404.

Validation and a full 40-active-entry partition return explicit 400 errors; archive old entries before creating/reactivating more. Concurrent updates use atomic Table transactions and an ETag guard. Storage failures return 503, never a success-shaped empty list. Known credential patterns are refused before writes; do not use memory to store secrets or sensitive personal records. Host-token access is intentionally unsupported; provenance labels do not authorize delegated writes.

Local verification uses Node >=22. DSH and Copilot tests use disposable homes; DSH managed-repository discovery is explicitly isolated too. This avoids scanning operator repositories, delayed startup and heartbeat cleanup races without force-exit, skipped tests or adapter changes.

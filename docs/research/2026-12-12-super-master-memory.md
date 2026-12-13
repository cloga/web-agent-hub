# Super Master cloud memory

verified_at: 2026-12-12
recheck_trigger: storage SDK upgrade, new memory writer, changed owner/ACL model
related_assets: api/src/lib/superMasterMemory.js, api/test/super-master-memory.test.js

## Verified benchmarks

- [Azure entity group transactions](https://learn.microsoft.com/en-us/rest/api/storageservices/performing-entity-group-transactions): same-partition changes are atomic.
- [TableClient](https://learn.microsoft.com/en-us/javascript/api/@azure/data-tables/tableclient?view=azure-node-latest) and [UpdateEntityAction](https://learn.microsoft.com/en-us/javascript/api/@azure/data-tables/updateentityaction?view=azure-node-latest): conditional update options are supported in transactional actions.
- [OWASP prompt injection prevention](https://cheatsheetseries.owasp.org/cheatsheets/LLM_Prompt_Injection_Prevention_Cheat_Sheet.html): persistent memory is untrusted reference data, not authorization.

## Gap and adopted executable guardrails

Session-local instructions lose preferences when switching hosts. Reuse the existing sessions table with a hashed member partition (`sm_memory:`), one entity per entry, and an ETag partition guard committed atomically with each mutation. This prevents concurrent creates/reactivation exceeding 40 active entries. No new resources, SDKs or indexes.

Tests enforce strict fields, credential refusal (also tags), member isolation even for Owner, deterministic dedupe IDs, soft archive, bounded 2400-character formatting, pinned/recent ordering, degraded reads and server-side turn inheritance for both adapter types. JSON-escaped memory data precedes the unchanged higher-priority Hub safety/ACL instructions. Scope is descriptive reference metadata, not an access grant.

## Rejected / deferred

Vector databases, embeddings and new storage tables: unnecessary resources/cost. Directory embedding: worsens the 25KB navigation budget. Host writes: deferred because Member management already meets the requirement without a new delegated ACL seam. Automated dreaming/extraction: not included; source labels describe provenance, not new permissions.

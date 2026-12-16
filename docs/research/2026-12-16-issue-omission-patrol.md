# Deterministic GitHub Issue omission patrol

- verified_at: 2026-12-16
- recheck_trigger: GitHub Issue/Deployments pagination changes, a new authoritative deployment source, or patrol scope expands beyond one repo.
- related_assets: `api/src/lib/issueOmissionPatrol.js`, `api/test/issue-omission-patrol.test.js`, [ledger guide](../delivery-ledger.md).

## Verified references

- [GitHub: List repository issues](https://docs.github.com/en/rest/issues/issues?apiVersion=2022-11-28#list-repository-issues): paginate per label and discard rows with a `pull_request` key; parse Issue identity from the exact repo and number.
- [GitHub: List deployments](https://docs.github.com/en/rest/deployments/deployments?apiVersion=2022-11-28#list-deployments) and [list deployment statuses](https://docs.github.com/en/rest/deployments/statuses?apiVersion=2022-11-28#list-deployment-statuses): bind the evidence to the exact merge SHA and production environment; use current status, not any historical success.
- [Azure Table: Query timeout and pagination](https://learn.microsoft.com/en-us/rest/api/storageservices/query-timeout-and-pagination): a page can be empty and still have continuation; the page size does not bound the entire query.

## Adopted guardrails

- Independent label and linked-issue cursors, bounded scans, and no absence conclusion from failed or truncated reads.
- Match the frozen repo and source generation before using a link. Acceptance and deployment evidence must belong to the same linked delivery.
- Use only read requests against GitHub; owner preview performs no writes. Scheduled or authorized runs write only an optimistic checkpoint and idempotent inbox signals.
- Exercise the same rules against MemoryStore and an Azure Table fixture with one-row pages, empty continuations, concurrent checkpoints, and repeated delivery observations.

**Deferred:** webhook-only sync (missed events need reconciliation), merge/tag/workflow-name inference (not deployment proof), GraphQL relationship discovery and GitHub write-back (different permissions and separate scope).

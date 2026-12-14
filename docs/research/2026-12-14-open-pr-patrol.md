# Open PR patrol: inventory is not ownership

- verified_at: 2026-12-14
- recheck_trigger: GitHub changes pagination, limit response headers or merge-gate visibility; the existing hub automation trigger or ledger ACL changes.
- related_assets: `api/src/lib/prGovernance*.js`, `api/test/pr-governance.test.js`, [delivery ledger](../delivery-ledger.md)

## Sources

- GitHub [list PRs](https://docs.github.com/en/rest/pulls/pulls#list-pull-requests), [pagination](https://docs.github.com/en/rest/using-the-rest-api/using-pagination-in-the-rest-api), and [REST limit responses](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api#exceeding-the-rate-limit): use `state=open`, including Drafts; follow the verified `rel="next"` page index, not a row count. The real public repository returned `Link` URLs containing `/repositories/{id}/pulls`; rebuild the request against the authorized slug.
- Microsoft [SWA API restrictions](https://learn.microsoft.com/en-us/azure/static-web-apps/apis-functions) and [Blob concurrency](https://learn.microsoft.com/en-us/azure/storage/blobs/concurrency-manage): managed SWA is HTTP-only; existing authenticated heartbeats wake the server tick. The existing private storage container provides conditional-create/ETag fencing; a process-local word is not a durable claim.

## Adopted guards

- Scope by explicit repository binding and current authorization, and use only
  published same-repository issue links. A coincident PR number elsewhere, an
  interrupted link intent, or a terminal summary is not a connection.
- Require two matching, bounded traversals before publishing the list. This
  detects ordinary offset drift but is not a transactional GitHub snapshot.
  A denial or partial failure retains the old record and does not publish an
  empty success. Respect `Retry-After` or the primary limit reset.
- Treat listing coverage, observed health, and full Ready proof as distinct
  evidence. Unknown samples and missed slots cannot accrue continuous SLA
  time. Reuse the read-only ledger panel; findings are rows, not repeated alerts.

## Rejected or deferred

Do not use age/last comment semantics from `actions/stale`, or merge queue as
a proxy for custody. Do not treat GitHub `mergeable` or observed green checks
as all-gates-ready. Full Ready proof and explicit freeze/release receipts need
authoritative source interfaces; neither changes the P0 discovery loop.

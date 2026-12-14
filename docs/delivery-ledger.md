# GitHub Issue links in the delivery ledger

**Decision (2026-12-14, #98 phase 1):** Linking is not automation. The Decision Inbox uses an explicit GitHub Issue association, with no GitHub writes, automatic dispatch, or acceptance changes. See [GitHub issue and PR linking](https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/linking-a-pull-request-to-an-issue) and [Linear's separate linking and sync capabilities](https://linear.app/docs/github).

Use **GitHub Issue** on a source work order to save `owner/repo#123` and optionally add up to four PR numbers from the same repository. A work order has one Issue; different work orders can link to the same Issue. The association survives reloads and identical retries. Use the search field or the link panel to find all accessible source work orders for that Issue. Opening a source reads its persisted record without contacting GitHub, reconciling liveness, requesting a recent room list, or dispatching work; the Issue link is checked separately. PR numbers are explicit associations, not a claim that GitHub links or automatically closes the Issue.

The work order needs a frozen GitHub repository binding. A project room must still be bound to that repository; an unbound Super Master can use the work order's frozen binding. Each read and write checks current membership and source access. Azure writes stage an invisible intent, recheck access against that exact version, and publish the association and reverse index together. A denied or interrupted intent never replaces a published association. Phase 1 verifies **publicly readable GitHub.com** references without credentials; private, moved, or inaccessible references are not exposed. Legacy orders without a repository binding remain visible in the ordinary ledger. No backfill or new storage resource is required.

| Status | Evidence |
| --- | --- |
| Priority | An unambiguous P0–P3 label on the exact GitHub Issue. PRs returned by the Issues API are rejected. |
| Execution / acceptance | Separate work-order and verification records; Issue closure and summary text are not acceptance. One work order's acceptance cannot resolve another one's blocker. |
| CI | Observed GitHub check runs for the PR head. This is not an assertion about the repository's required checks. |
| Merge | The exact PR's confirmed merge, timestamp, and merge commit. |
| Deployment | GitHub deployment records and their statuses for that exact merge commit. A successful staging deployment does not imply production deployment. |

Rate limits, missing, or incomplete evidence do not imply success. An empty, successful GitHub Deployments response means no deployment **recorded there**, not that a separate publisher never deployed. Phase 1 does not infer releases from tags, workflow names, or task text. Live evidence is paged at four PRs and up to four deployments per PR; incomplete evidence remains unknown and does not remove source links.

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

## Open PR patrol (P0 discovery, #98 / #124)

In the Decision Inbox, owners can select **PR 巡检** and a currently bound project
repository. The panel reads an existing snapshot; visiting or refreshing it does
not start a scan. It lists all observed open PRs, including Drafts, and separately
flags ledger links not in the open inventory. “No visible link” means **verify
the association**, never “unowned” or permission to claim, dispatch, or close.
Public repositories only; current member/project access and public GitHub
visibility are checked again on reads. Private or unreadable results are not shown.

The existing server automation tick (authenticated host heartbeats on managed
SWA, also the existing minute timer on compatible Functions hosts) claims one
15-minute window per repository. If no server trigger is running, the next
snapshot becomes unknown; the browser is not a fallback scheduler. The scan
persists coverage, the last attempt and last complete time separately. A short
page budget resumes long listings across windows without a PR count cap. Two
matching traversals compare open membership, not mutable head or Draft metadata.
Snapshot reads have independent deadlines so a stalled read does not block the
other repositories.
Observed CI (check runs and commit statuses) and conflict checks rotate through
the inventory and are unknown when not observed. Previously proven Ready
candidates are rechecked before ordinary rotation. No model, source ledger
mutation, GitHub write, alert fan-out, or business dispatch is involved.

An explicit source link plus the absence of valid takeover in the readable
ledger can start a loss clock at the first reliable observation. Comments,
heartbeats, unchanged delivery records and empty running labels are not new
takeover evidence. A successful partial inventory can recheck previously listed
PRs against the current custody ledger without inferring which PRs are missing.
A failed read or missed custody observation breaks continuity. The report calls out
handoff verification at 2h, continuation review at 24h, and an overdue
disposition at 48h. A durable reciprocal continuation linked to a different,
positively observed open PR can prove replacement; a cached listing alone cannot.
A validated same-repository follow-up can prove handoff without proving that the
original PR is resolved. Arbitrary notes, a generic resolution, and a PR missing
from the listing cannot prove a freeze or an authorized closure.

The Ready classifier requires an exact-head isolated verification and approval
receipt, conflict and CI observations, and affirmative branch-policy proof.
Isolated Critic verdicts use the head recorded in the bound verifier packet, so
clearing mutable delivery fields for rework does not hide a same-head rejection.
The first two receipt types can be read from the ledger. The public GitHub
reader does **not** establish all applicable branch rules, so production Ready
remains **unknown** even if those receipts exist and observed checks are green.
The remaining input is an exact-head branch-policy receipt from an authorized
read-only source; no new credential or infrastructure is introduced.

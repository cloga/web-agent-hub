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

## Issue omission patrol (Phase 2)

The owner-only `GET /api/super-master/work-orders/issue-patrol` previews the next patrol slice without changing its checkpoint or writing alerts. `POST` observes the same slice, records results in `GET /api/super-master/anomalies?category=delivery_ledger_omission`, and advances the checkpoint. Concurrent ticks may return `409` rather than overwrite a newer checkpoint. Findings are historical observations, deduplicated per issue (or PR for deploy findings), rule, and hour, with normal inbox retention. The preview shows current evidence for the slice, not a repository-wide snapshot. It uses no model, dispatches no work, and never modifies GitHub or changes ledger acceptance.

Each tick reads one page per open-issue label (`P0` or `delivery-tracked`, up to 10 each), then inspects one distinct linked Issue regardless of label or state. The independent cursors resume across ticks and wrap at the end. Patrol follows only explicit Phase 1 PR links and reads current Issue state/priority and PR CI, merge, and deployment evidence. Source read errors, conflicting priority, and scans over the eight-order or four-PR per-issue cap are surfaced as **unknown**, never as proof of absence. Imported issues are not automatically linked or dispatched.

Open tracked issues without live work, blocked issues without an active handler, and multiple active orders for the same issue produce advisory findings. A merged PR needs production deployment evidence for its merge SHA (or the Hub’s existing verified production receipt covering that SHA); staging does not count. A closed linked issue needs a verified work order with a linked, merged, production-proven PR on that same order. Closure, CI, merge, acceptance, and deployment remain separate.

The scope is one publicly readable GitHub.com repository (`ISSUE_PATROL_REPO`, default `cloga/web-agent-hub`), without a new secret. A timer runs hourly on timer-capable Azure Functions. Azure Static Web Apps Managed Functions are HTTP-only: an owner must run `POST` manually or configure an existing authorized scheduler to call it. Deploying the API alone does not enable scheduled sweeps on Managed SWA.

## Active work and historical repair

**2026-12-17 (#488).** The global directory and Super Master handover show current execution, acceptance, and human decisions, not a sample of completed work. Use the full ledger or `get_task_status(status="all")` for history. A follow-up wake is tracked separately: an undisposed wake does not reopen a terminal order, and rolling over a Super Master phase does not hide genuine work still running there.

The directory, handover, task status, and Decision Inbox use the same supersession rules with only records visible to the caller. A contextual replacement does not resolve a pending approval. Merge and release receipts stay readable for audit, but cannot resolve a new delivery after an append or retry. Azure rebuilds old ledger checkpoints from Table rows and hydrates older Blob summaries before caching them; there is no manual migration.

The existing paged room sweep (timer or host heartbeat) repairs closed human-decision flags as it encounters historical orders. It rechecks the order in the store's conditional mutation and leaves unchanged rows unwritten. It does not delete orders, alter decision receipts, touch follow-up audit trails, or grant approvals. A PR merged outside the Hub does not satisfy an outstanding Hub approval. Superseded roots still retain successor verdict receipts and verification budget counters without inheriting the successor's escalation state.

## Decision cards and evidence

Decision cards show the recorded PR, commit, CI counts, and latest review when available, followed by the blocker and the next human action. CI counts describe available check runs, not a declaration that all required checks ran. An approval authorizes the reviewed commit. GitHub pre-merge approval can request a merge; Azure DevOps completion remains manual. Neither approval confirms a merge. Closing or ignoring a card only archives the ledger entry. A chat retry opens a draft for review rather than sending or rerunning the task.

**2026-12-18 (#546).** Rework on an archived Super Master phase can still append to the original execution session if the same member owns both the archived primary phase and an accessible active phase. Promotion and recovery recheck the same authorization, execution, workspace, and continuation rules before dispatch; archived regular rooms and archived execution sessions remain blocked. Decision feedback appears next to the action buttons. If the server requires a continuation, the card can open a Super Master draft with the source work order and submitted rework note without sending it.

Open **View details** once to read the latest review, delivery summary, evidence links, and separate merge, deployment, and host-update states. Criteria, earlier reviews, and the copyable retained source stay collapsed. The ledger displays bounded, redacted previews; missing evidence is not inferred from task prose.

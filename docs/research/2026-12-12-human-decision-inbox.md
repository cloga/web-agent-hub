# Human-first Decision Inbox

verified_at: 2026-12-12
recheck_trigger: Changes to decision buckets, human approval semantics, bulk archive ACL, or modal scrolling.
related_assets: api/src/lib/workOrderInbox.js, api/src/functions/superMaster.js, web/decision-inbox.js, scripts/verify-decision-inbox-ui.mjs

## Verified benchmarks

- [GitHub notifications](https://docs.github.com/en/subscriptions-and-notifications/how-tos/viewing-and-triaging-notifications/managing-notifications-from-your-inbox): distinguish done from unsubscribe, with explicit bulk triage.
- [GOV.UK error messages](https://design-system.service.gov.uk/components/error-message/): explain what happened and how the person can act, rather than exposing implementation diagnostics.
- [W3C tabs pattern](https://www.w3.org/WAI/ARIA/apg/patterns/tabs/): named tabs, selected state, associated panel and keyboard navigation.

## Gap analysis and adopted guardrails

Previously every failed or escalated record created a red decision, including verifier threads and obsolete failures. Raw evidence previews obscured the human decision; the whole modal body scrolled the tabs away.

1. Filter internal verification threads and every record marked `recoveredFromSession: true` before ACL-visible totals, filtering and pagination, regardless of title.
2. Derive supersession only from visible successors and conservative lineage/topic matching; do not rewrite execution or verification outcomes.
3. Count only unresolved legal human blockers, explicit approvals, two-rejection circuit breakers and recent Super Master failures, including escalated Attempt-1 failures. Automatic rework that cannot start persists `escalationMeta.reworkFailed`, so delivery of its transient alert cannot archive the decision. Unresolved escalations with an alert pending also remain actionable. Preserve stale failures without a human boundary and legacy completed Attempt-1 escalations as historical digest entries; supersession and human closure still archive stopped work. Chat ownership labels and inbox navigation follow the authoritative bucket before legacy verification hints.
4. Human cards contain three complete, plain-language statements and contextual actions. Never infer absence of code changes from a timeout. Keep full machine evidence in folded, sectioned text.
5. Bulk cleanup requires explicit confirmation, strict Member/Owner and execution-node ACL, atomic per-record rechecks and idempotent audit. Requests require an `idempotencyKey`, retained across retries and stored with the audit so replay cannot close a later execution. Stale cleanup processes at most 100 records per confirmation and returns `remainingCount` for another batch. It never approves or verifies a delivery.
6. Only the card list scrolls. Measure tab positions after scrolling, header single-line containment and >=36px touch targets at 360/390/1280px across all themes.

Codified by Decision Inbox API/unit/browser regressions and the six-stage local CI runner.

An interrupted explicit-ID batch returns `BULK_RESOLVE_INCOMPLETE` on replay rather than silently treating unfinished records as archived. Refresh and explicitly confirm the remaining records with a new request key; stale-scope replay reports the current remaining count without selecting additional records.

Request-level reservations also retain empty selections and already-resolved no-ops, so replay cannot close a later execution. Azure Table create-only reservations bind concurrent Function instances to the same selection and reviewed state. Realtime transport preserves contextual supersession, but shared human-decision broadcasts omit caller-scoped projection hints to avoid exposing a hidden successor. Work-order events coalesce an ACL-scoped ledger refresh after any older in-flight snapshot to reconcile affected predecessors.

## Rejected / deferred

- Title-dependent filtering of recovered sessions: leaves recovered records in the ledger and badges despite the explicit exclusion requirement.
- Broad fuzzy-title matching: could suppress an unrelated blocker; prefer explicit lineage and conservative substantive topics.
- Raw log truncation or JSON evidence dumps: hides the decision and can cut an identifier mid-word.
- Host-side rollout, new notification SDKs or a parallel chat composer: unnecessary; reuse cloud projection and the existing draft composer.

## 2026-12-14 — Acceptance details (issue #111)

- Use the [GOV.UK summary list](https://design-system.service.gov.uk/components/summary-list/) for the current result, reason, and next step. Use [Details](https://design-system.service.gov.uk/components/details/) for secondary material and the [WAI-ARIA disclosure pattern](https://www.w3.org/WAI/ARIA/apg/patterns/disclosure/) for native keyboard operation and expanded state. Keep one card, its existing category and actions, and one summary; history is not the current verdict.
- The ledger returns an execution summary that may be a preview, a verifier note limited to 2,000 characters, and up to four stored verdicts with evidence previews of up to 600 characters. Show scope explicitly without deriving a verdict, root cause, or re-run promise from prose. Distinguish user decisions, system triage, acceptance, and release evidence.
- Scope: `web/decision-inbox.js`, scoped CSS, cache stamps, and read-only options on the existing `web/app.js` Markdown renderer. Render heavy material only on open. Allow explicit HTTP(S) links but no inline media or host-file actions; provide exact per-field text separately. Keep requests, authorization, actions, and buckets untouched.
- Red → green: `node --test web/markdown-table.test.mjs` and `node scripts/verify-web-mobile.mjs`, then `npm run verify:fast -- --browser=auto` on the final commit. Exercise long synthetic content, exact copy, spillover, focus, touch, and refresh at 360/390/1280px in all themes.

## 2026-12-17 — Recheck after phase rollover (issue #442)

- Use the source Super Master only while it is writable; otherwise prefer the selected writable Super Master, then the current phase. Never write into a historical or read-only composer.
- The authentication recheck sends a standalone turn through the server queue, which drains immediately if idle and otherwise preserves order. It does not consume any composer draft. A failed submission stays visible and retryable on the card. Chat retry closes the inbox before switching, then appends to and focuses the restored draft.
- Regression: `node --test --test-name-pattern "Decision Inbox recheck" scripts/test/decision-inbox-cleanup-ui.test.mjs`.

## 2026-12-18 — Superseded triage and stale decisions (issue #555)

- Once an explicit continuation starts, archive the inactive incomplete-triage source unless a human approval or decision is pending. For historical reservations, infer supersession only from a visible, started or completed replacement, not from a reservation alone.
- A stale or no-longer-required decision refreshes the inbox without retrying the mutation. If the card remains, review the refreshed snapshot before acting again. Approval and rework still require the current decision snapshot.

## 2026-12-18 — Shared Project and Global Inbox (#593)

- Use the same modal and tabs for both scopes. The [WAI-ARIA dialog pattern](https://www.w3.org/WAI/ARIA/apg/patterns/dialog-modal/) defines focus containment and restoration. Only the card list scrolls in the ledger view; keep the header actions and tabs visible at 360px. Scope changes reset Issue views and hide global PR metrics in projects.
- Project Issue lookup filters both source work orders and PR/deployment evidence to the owner's bound project. Project bulk requests explicitly confirm at most 100 displayed order IDs, bind the retry key to the project, and recheck project/order ownership and eligibility before each write. Unbound historical orders remain readable but are not eligible for project bulk operations. Unscoped requests retain their existing contract.
- `test:ci` covers Chromium layout and scope switching, exact bulk selection and replay, and denial of cross-project evidence and archive requests. Keep source asset URLs unstamped: SWA deployment generates content-hash query parameters for all shipped assets.
- Recheck when changing modal scroll ownership, project phase visibility, or bulk selection semantics.

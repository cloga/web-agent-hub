# Dispatch and collaboration activity in the timeline

- verified_at: 2026-12-15
- recheck_trigger: timeline grouping, receipt status contract, or disclosure redesign
- related_assets: `web/app.js`, `web/styles.css`, `scripts/verify-dispatch-ownership-ui.mjs`

- [W3C ARIA Disclosure Pattern](https://www.w3.org/WAI/ARIA/apg/patterns/disclosure/): one keyboard-operable disclosure and one visible expanded state.
- [GOV.UK Details](https://design-system.service.gov.uk/components/details/): hide optional details, not information readers need to act on.

The timeline uses one native disclosure for adjacent dispatches and collaboration batches. Non-activity rows and known turn changes are boundaries. A lone dispatch stays inline, and human decisions, blocked or failed dispatches, and collaboration warnings stay visible in the summary. The browser probe checks order, layout in three themes, realtime updates without losing focus, and quote jumps that open the group before highlighting the original dispatch.

A source transport status of `ok` means a reply was received, not necessarily that the source completed the lookup. The presentation shows an explicit incomplete conclusion as a warning without changing or discarding the original reply. Keep the text check conservative until a structured lookup outcome exists; do not infer failure from an incidental mention in a positive reply.

No nested accordion, forced expansion on alerts, or protocol changes. Failures are visible when folded; automatic expansion is reserved for navigating to a specific item or preserving a focused control.

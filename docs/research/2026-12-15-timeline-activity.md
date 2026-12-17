# Dispatch and collaboration activity in the timeline

- verified_at: 2026-12-15
- recheck_trigger: timeline grouping, receipt status contract, or disclosure redesign
- related_assets: `web/app.js`, `web/styles.css`, `scripts/verify-dispatch-ownership-ui.mjs`

- [W3C ARIA Disclosure Pattern](https://www.w3.org/WAI/ARIA/apg/patterns/disclosure/): one keyboard-operable disclosure and one visible expanded state.
- [GOV.UK Details](https://design-system.service.gov.uk/components/details/): hide optional details, not information readers need to act on.

The timeline uses one native disclosure for adjacent dispatches. Visible non-dispatch rows and known turn changes are boundaries. A lone dispatch stays inline, and human decisions and blocked or failed dispatches stay visible in the summary. The browser probe checks order, layout in three themes, realtime updates without losing focus, and quote jumps that open the group before highlighting the original dispatch.

Super Master collaboration receipts no longer occupy chat rows or appear inside dispatch disclosures. Explicit work-order, group, and execution-session links remain inline without a disclosure. This changes neither receipt storage nor the `ask_agents` lookup contract.

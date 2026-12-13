# Shared embed engine and execution-only page context

verified_at: 2026-12-12
recheck_trigger: Changes to SWA route headers, iframe messaging, native history normalization, or turn prompt dispatch.
related_assets: web/app.js, web/embed.js, web/staticwebapp.config.json, api/src/lib/pageContext.js, scripts/verify-embed-mode.mjs

## Verified benchmarks

- [Azure SWA configuration](https://learn.microsoft.com/en-us/azure/static-web-apps/configuration): first matching route owns its rewrite/headers; rewrites preserve the requested URL.
- [MDN postMessage](https://developer.mozilla.org/en-US/docs/Web/API/Window/postMessage): exact target origins and sender origin/source checks are required across iframe boundaries.
- [WAI disclosure navigation](https://www.w3.org/WAI/ARIA/apg/patterns/disclosure/examples/disclosure-navigation-hybrid/): reuse the existing independent navigation/disclosure controls, not another navigation tree.

## Gap analysis and adopted guardrails

The retired embed frontend duplicated streaming, attachments and chat state, excluded all rooms, and appended page data to visible user text. Embed now changes only main-engine bootstrap, repository-scoped data and chrome.

1. Both embed URLs rewrite to index; main remains unframeable, embed retains the full media CSP and explicit ancestor list.
2. No second embed HTML/CSS/chat engine; cache versions remain owned by index.
3. Parent messages require both the real parent Window and a configured exact origin; no wildcard target.
4. Project rooms require normalized repository equality plus the existing member ACL.
5. Context is primitive-only, bounded, untrusted execution reference, never canonical message text. Snapshot before queuing; SPA updates preserve opt-out.
6. Browser checks exercise real shared-engine login, models, themes, drafts, Markdown and 360/390/1280px idle/stream/watch/approval states.

Codified by embed/page-context API regressions and `verify-web-mobile.mjs` / `verify-embed-mode.mjs`.

Local six-stage runs isolate the worker test process's HOME/USERPROFILE in a disposable directory: default workspace discovery otherwise reads real managed repositories. Browser verification retains the actual Windows profile environment; no live profile is changed.

## Rejected / deferred

- Maintaining or restyling a second chat client: guarantees feature drift.
- Host-side DOM scraping or integration changes: violates the lightweight, zero-host-change contract.
- Adapter-specific context protocol: unnecessary host rollout; the existing shared turn prompt is sufficient.
- Treating sanitization as a prompt-injection security boundary: primitive values remain untrusted data, not instructions.

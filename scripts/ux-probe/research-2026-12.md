# Deterministic post-deploy UX sensor

verified_at: 2026-12-12

recheck_trigger: Playwright upgrade, bootstrap/UI state contract changes, or a
confirmed false positive/negative in the deployed sensor.

related_assets: `scripts/verify-post-deploy-ux.mjs`, this directory,
`scripts/test/post-deploy-ux-probe.test.mjs`, CI and SWA deployment workflows.

## Verified benchmarks

- https://playwright.dev/docs/api/class-page — isolated contexts, pre-navigation
  console/pageerror/response listeners and real browser evaluation.
- https://www.w3.org/WAI/WCAG22/Understanding/contrast-minimum.html — relative
  luminance, 4.5 normal / 3 large text, inactive/decorative exemptions, unrounded
  thresholds. The sensor's 3:1 control heuristic is not a full AA text audit.
- https://docs.github.com/en/actions/tutorials/store-and-share-data — retain named
  reports with upload-artifact and explicit retention on failed jobs too.

## Gap and executable guardrails adopted

Existing native-CDP mobile regression covers layout but not live deployment
health or a structured finding contract. Reuse its in-memory bootstrap approach;
do not invent a second app or weaken the production CSP.

Tests enforce both exact viewports, all injected error families, each technical
token (including punctuation), transparent-background contrast, disabled/hidden
exemptions, blank-page failure, and zero findings on the current real local UI.
Deployment inspection is read-only and unauthenticated; local fixtures cover the
authenticated shell for both adapter labels. Only readiness is retried, never
bad browser findings. Playwright is pinned to 1.58.2; isolate browser caches via
`PLAYWRIGHT_BROWSERS_PATH` rather than unsupported installer flags. The first
cloud install of 1.66.0 reported ETARGET despite public metadata existing locally;
validate the selected pin with cloud CI without changing registry policy.
GitHub's [context availability table](https://docs.github.com/en/actions/reference/workflows-and-actions/contexts#context-availability)
permits `runner` in step `env`, not job `env`. Keep browser paths step-scoped;
a regression checks that the post-deploy job's scheduling configuration has no
runner expression.

## Rejected / deferred

LLM screenshot judging requires external secrets and nondeterminism, so is not a
gate. Pixel-perfect screenshot baselines are platform/font-sensitive; retain
screenshots as evidence instead. A full WCAG certification engine and login
automation are outside this bounded, credential-free sensor.

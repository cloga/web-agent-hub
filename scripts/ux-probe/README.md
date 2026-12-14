# Post-deploy UX sensor

Requires Node >= 22. Install the pinned, script-local dependency and browser:

```powershell
npm --prefix scripts/ux-probe ci --no-audit --no-fund
$env:PLAYWRIGHT_BROWSERS_PATH = Join-Path $env:TEMP 'wah-ux-browsers-1.58.2'
node scripts/ux-probe/node_modules/playwright/cli.js install chromium --only-shell
node scripts/verify-post-deploy-ux.mjs --json-out ux-reports/report.json --md-out ux-reports/report.md --screenshot-dir ux-reports/screenshots
node scripts/verify-post-deploy-ux.mjs --url https://hub.example.com --json-out ux-reports/live.json --md-out ux-reports/live.md
node --test scripts/test/post-deploy-ux-probe.test.mjs
```

`BROWSER_PATH` optionally selects an existing Chromium executable.
`PLAYWRIGHT_BROWSERS_PATH` isolates browser downloads (CI uses runner temp).
No authentication, host action or external secret is required. Local mode serves
real `web/` assets on loopback with an in-memory bootstrap seam, following
`measure-sidebar-layout.mjs`; it renders login, chat, streaming/queue/steer/stop,
readonly, approval, sidebar and a working settings modal. It never authenticates
or calls a real host. Unexpected routes and external requests fail explicitly.
Live mode uses an empty browser context and never clicks login or submits forms.
Authenticated production states are intentionally not claimed as live coverage.

JSON `schemaVersion: 1` includes mode, target, status, per-viewport findings
(`category`, `code`, `severity`, `state`, `selector` when applicable, `message`,
`details`), snapshots/coverage metrics and limitations. Exit 1 means an error;
text-contrast warnings remain visible without failing the deployment probe.
Readiness retries (1–10, default 4) happen before browser inspection; browser
findings are never discarded by retrying until green. Both reports and
screenshots are retained for 14 days by the post-deploy job, including on failure.

Contrast is a WCAG-AA-inspired heuristic, not certification: normal text uses
4.5:1 (warning), large text 3:1 (warning), active controls 3:1 (error). Disabled,
hidden and tiny decorative elements are exempt. Transparent RGB layers and text
alpha are composited; images/gradients/group opacity/filters/blending are counted
as `contrastUnverified` rather than assigned a false numeric result. A modal or
mobile navigation backdrop intentionally excludes the underlying surface from
hit testing. Offscreen scroll content is not treated as clipped controls.
Completely offscreen actions are checked before visibility filtering when they
or an ancestor are fixed. An offscreen fixed scroller cannot make its actions
recoverable; an onscreen scroll container can. The app's translated, closed
mobile sidebar is an explicit intentional offscreen surface.
Scroll exemptions are axis-specific and require the available scroll range to
reveal the entire action within the viewport and clipping ancestors; merely
having `overflow: auto` is not sufficient.

Local six-stage CI includes the probe in stage 5 and synthetic tests in stage 6.

**2026-12-14 — Chat composer icons.** Use distinct silhouettes, not color or
emoji, to differentiate adjacent actions: lightning for Autopilot, horizontal
sliders for adaptive reasoning, and a right-turn arrow for steering a queued
item. Use `aria-hidden` on decorative SVGs; keep button names on the buttons.
`npm run test:web` stubs the queue API and clicks both collapsed and expanded
SVG paths. `node --test scripts/test/super-master-reasoning-ui.test.mjs` verifies
the composer at 360, 390, and 1280px in light and dark themes; set
`COMPOSER_SCREENSHOT_DIR` to retain the synthetic queue and open More menu
captures. The same test checks that plain actions and execution/reasoning
titles share 13px/1.25 site typography, an aligned text column, and unclipped
labels; subtitles and group headings stay at 12px.

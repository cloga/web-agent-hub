# Web domain stylesheets

- verified_at: 2026-12-16
- recheck_trigger: Reordering stylesheets, adding cross-domain overrides, or changing the base CSS line budget.
- related_assets: `web/index.html`, `scripts/verify-web-mobile.mjs`, `scripts/measure-sidebar-layout.mjs`, `scripts/verify-repo-guardrails.mjs`

[CSS Cascade §6.1](https://www.w3.org/TR/css-cascade-5/#cascade-sort) defines source order as the tiebreaker for otherwise equivalent declarations. [Playwright visual comparisons](https://playwright.dev/docs/test-snapshots) recommend comparing renders in the same environment.

- Keep theme tokens, reusable styles, and shared chat and embed rules in `styles.css`. Keep Game Room/Undercover/Werewolf/Sandbox RPG, MCP, and Super Master/Work Orders rules in their domain stylesheets. Preserve rule order within a domain, and check overlapping selectors when moving rules between sheets.
- Link domain sheets after the base and before later feature overrides. Use clean URLs; deployment stamps content hashes and the repository guard rejects missing links. No CSS layers or imports: layers would change existing precedence, and imports would hide dependencies from the HTML asset hash pass.
- The static gate scans linked sheets for token references and caps `styles.css` at 8,800 physical lines. The browser fixture loads the linked sheets in document order. For further extractions, compare CSS rules and rendered styles against the base at 360px, 390px, and 1280px in the business, playful, and tech themes.

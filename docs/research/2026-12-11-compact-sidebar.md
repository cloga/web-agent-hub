# Compact sidebar guardrails (2026-12-11)

## Benchmarks and gap

- [VS Code tree indent setting](https://github.com/microsoft/vscode/blob/ec5194d770648c6ca68ee2722bdad07932dea6e5/src/vs/platform/list/browser/listService.ts#L1417-L1422)
  defaults to 8px. Deep navigation needs compact steps, not repeated top-level label offsets.
- [VS Code debug row actions](https://github.com/microsoft/vscode/blob/ec5194d770648c6ca68ee2722bdad07932dea6e5/src/vs/workbench/contrib/debug/browser/media/debugViewlet.css#L163-L188)
  replace metadata on hover/focus. Merely making flex buttons transparent still consumes title width;
  use one fixed metadata slot and absolutely positioned actions instead.
- [WCAG 2.2 target size](https://www.w3.org/WAI/WCAG22/Understanding/target-size-minimum.html)
  establishes a 24px minimum (with exceptions); touch actions here use 30 x 32px.

## Executable local guardrails

`npm run test:web` renders the real sidebar with synthetic DSH and Copilot hosts
in a fresh Chromium/Edge profile, without bootstrapping authentication or APIs.
The installed browser is discovered at standard locations or via `BROWSER_PATH`.
CDP commands and parameter names are checked against the running browser's
`/json/protocol` ([official contract](https://learn.microsoft.com/microsoft-edge/devtools/protocol/)).

- Preserve the four top-level icon/text axes; first child guide center is
  `8 + 15/2 = 15.5px`, hence a 15px margin plus half its 1px border.
- Compact inner guides to 9px margin plus 4/5px padding; move nested disclosures
  after labels, omit empty disclosure placeholders.
- At 280px/default 288px desktop sidebar and 360/390px mobile viewports,
  require every five-level Session title to have at least 110px. Also exercise
  the narrower 260px desktop sidebar with a 90px floor.
- Require identical idle/hover/focus title widths, no horizontal overflow,
  complete title tooltips, and visible, reachable touch/keyboard actions.
- Include long-list scrollbars and idle, streaming (Queue/Steer/Stop),
  read-only watch, and approval layouts; do not lower width gates to hide
  overflow or metadata/action overlap.
- **2026-12-16:** Check selected and attention backdrops with actual one- and
  two-button groups in all three themes. Desktop actions and their fade match
  the row surface; at 360/390px touch and 768px with a mouse the groups are
  transparent, fit their buttons, and share a centered 42px row with the
  title. A workspace narrower than 224px retains the padded two-row fallback.

No adapter, protocol, authentication, or host rollout changes.

## Measured result

Same long-list fixture against `ea5d1bf`, with both rename/delete actions:
280px desktop title **6.1 -> 110px**, default 288px **14.1 -> 118px**,
360px viewport / 302.4px drawer **46.5 -> 136.4px**.
The extra 260px stress case improves **0 -> 90px**, removing its overflow.
All updated hover/focus widths equal idle widths; first-level guide-axis error
is **0px** (previously 15px), and all four top-level axes are unchanged.

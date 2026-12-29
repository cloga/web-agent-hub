# Sidebar hierarchy and responsive message actions

Date: 2026-12-11. Scope: web navigation and message action presentation only.

## Top-level sorting addendum

Verified 2026-12-29. Recheck if the reorder UI switches to dragging or the preference starts syncing across browsers. [WCAG 2.5.7](https://www.w3.org/WAI/WCAG22/Understanding/dragging-movements.html) requires a single-pointer alternative to dragging, and the [WAI rearrangeable list example](https://www.w3.org/WAI/ARIA/apg/patterns/listbox/examples/listbox-rearrangeable/) demonstrates directional actions and retaining focus on the moved item.

Chief, Projects, Favorites, Group Chat, Game Room, Compute, and Devices use the existing Reorder mode, drag grip, and More → Move up/down commands. The conditional Disconnected status list stays below the navigation. Stable section IDs stay in the current browser without changing nested sorting or syncing to a server. `web-experience.test.mjs` checks missing, stale, and unavailable sections; `sidebar-navigation-browser.test.mjs` checks mouse and touch dragging, menu moves, keyboard focus across a refresh, width, and reload.

## Verified references

- [Primer NavList](https://primer.style/product/components/nav-list/) and
  [accessibility](https://primer.style/product/components/nav-list/accessibility/):
  consistent leading visuals, nested navigation and trailing actions.
- [shadcn Sidebar](https://ui.shadcn.com/docs/components/base/sidebar):
  separate menu actions, submenus and stateful disclosure chevrons.
- [WAI disclosure navigation](https://www.w3.org/WAI/ARIA/apg/patterns/disclosure/examples/disclosure-navigation-hybrid/):
  adjacent navigation and disclosure controls must remain independent.

## Gap analysis and decisions

Leading disclosure glyphs displaced parent labels relative to child rows; the
pinned entry also added a second horizontal inset. Use one top-level 15px icon
axis, trailing 14px SVG chevrons and indented, lightly ruled child containers.
Retain separate game navigation, disclosure and creation buttons. Re-rendered
disclosures restore keyboard focus and animate between previous/current angles,
unless reduced motion is requested.

Desktop space permits secondary message actions inline. Generate their buttons
and the existing mobile sheet from the same action descriptors/callbacks. CSS,
not resize listeners, switches presentation at 768px or on non-hover devices.

## Executable guardrails

`scripts/verify-web-mobile.mjs` protects SVG disclosures and responsive secondary
actions. Browser acceptance checks compare all four icon/label axes, exercise
independent disclosure/create/navigation controls, and measure nested lists and
message toolbars at 360px, medium desktop and wide desktop widths. Mobile/touch
message actions stay on one row with 36px targets and secondary actions in the
existing sheet; desktop secondary buttons remain directly available.

# UI Shell & Sidebar Navigation Contract

`web-agent-hub` uses a single **Left-Right App Shell** on both desktop (`> 768px`) and mobile (`<= 768px`). Every new top-level feature module **MUST** conform to this contract instead of inventing bespoke popups or custom sidebar headers.

## 1. Left-Right Workspace Split (No Top-Level Modals)

- Top-level sidebar modules (**Chat**, **Game Room**, **Devices**, **Integrations**, and any future module) MUST mount inside `<main class="chat-main">` as `<section id="<module>-view" class="workspace-pane hidden" data-workspace-pane="<id>">`.
- Register every non-chat workspace pane with `window.HubWorkspaceShell.registerPane(id, { element, onDeactivate })` (`web/workspace-shell.js`) and activate it via `HubWorkspaceShell.activatePane(id)`.
- Activating any pane automatically deactivates all other panes, hides chat body/composer via `.chat-main.is-workspace-pane`, keeps `.topbar` visible (preserving the mobile `☰` sidebar toggle and global Decision Inbox badge), and maintains a single mutually exclusive `aria-current="true"` highlight in the sidebar.
- `.modal-backdrop` / `<dialog>` overlays are reserved strictly for contextual actions (Settings/Admin, Decision Inbox drawer, Create/Rename confirmations) — **never** for top-level sidebar destinations.

## 2. Unified Top-Level Sidebar Row Anatomy

All top-level sidebar entries (`Chief`, `Projects`, `Favorites`, `Compute`, `Devices`, `Game Room`, `Group Chat`, `Integrations`) share one visual grammar (`web/workspace-shell.css` & `web/styles-group-chat.css`):

- Row height `>= 36px`, `border-radius: var(--radius-sm)`, subtle hover `background: var(--surface-muted)`.
- Flush-left `15px` monochrome SVG icon + `8px` gap + `13px / 600` title — all top-level icons and labels align on the exact same vertical axis (`spread <= 2px`).
- Trailing metadata and controls on the right: status dot, collapsed count (when collapsed), trailing `14px` disclosure chevron (for collapsible sections), and optional `+` create button.
- Active selection uses a single consistent indicator: `12%` accent tint + `inset 2.5px 0 0 var(--accent)`.

## 3. Single-Expand Top-Level Accordion

- At most **1** top-level collapsible sidebar section (`projects`, `favorites`, `rooms`, `games`, `machines`, `devices`) may be expanded at any time.
- Expanding a collapsed top-level section automatically collapses all other collapsible top-level sections via `HubWorkspaceShell.expandOnlySection(...)`.
- Programmatic reveals (`revealActiveSession`, Project Lead auto-reveal) and `#sidebar-fold-all-btn` strictly preserve `expandedTopLevelSections <= 1`.

## 4. Automated Enforcement

This contract is enforced mechanically in CI via:

- `scripts/lib/ui-shell-guardrails.mjs` (invoked by `scripts/verify-repo-guardrails.mjs`)
- `scripts/verify-web-mobile.mjs` & `scripts/measure-sidebar-layout.mjs`
- `scripts/test/sidebar-navigation-browser.test.mjs` & `web/integrations-ui.test.mjs`

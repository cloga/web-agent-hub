---
applyTo: "web/**"
---

# Web Mobile-First UI Guidelines

- **360px–390px first**: Keep `<textarea id="prompt-input">` at 100% width on its own row above `.composer-toolbar`, with `font-size: 16px` under `@media (max-width: 768px)` to prevent iOS Safari auto-zoom. Bound flex children (`min-width: 0`, explicit `<select>` `max-width`, `flex-wrap: wrap` fallback) with zero horizontal overflow at `360px`.
- **Clean asset URLs**: Never add manual `?v=` query parameters in `web/index.html`. `scripts/configure-swa-deployment.mjs` stamps deterministic 12-hex SHA-256 hashes during SWA deployment.
- **Strict CSP & zero `innerHTML`**: Build DOM nodes via `document.createElement` and `textContent`; never use `innerHTML`, `outerHTML`, `insertAdjacentHTML`, inline `<script>`, or inline `style="..."`.
- **Restrained chrome & CSS tokens**: Prefer monochrome SVGs (`currentColor`), ghost controls, and circular icon buttons. Define every `var(--token)` referenced in `web/styles.css` inside `:root`.
- **Verification**: Run `npm run verify:fast -- --browser=auto` (or `npm run test:web` via `scripts/verify-web-mobile.mjs`) and inspect desktop + `<= 390px` mobile states (idle, streaming, read-only watch, approval banner).

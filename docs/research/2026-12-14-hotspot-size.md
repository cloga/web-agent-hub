# Hotspot size ratchet

verified_at: 2026-12-14
recheck_trigger: a change to the Git baseline policy, hotspot inventory, or browser script loading
related_assets: `scripts/lib/hotspot-size.mjs`, `scripts/verify-repo-guardrails.mjs`, `scripts/verify-fast.mjs`

- [ESLint max-lines](https://eslint.org/docs/latest/rules/max-lines) excludes
  the virtual empty line after the final newline. Adopt that counting convention,
  but count blank lines and comments, and also bound LF-normalized UTF-8 bytes
  so collapsing lines cannot hide growth. A fixed lint limit is not a ratchet.
- [Git merge-base](https://git-scm.com/docs/git-merge-base) identifies the
  common baseline. Reuse the existing guardrail base (PR base/push-before in CI,
  merge base with `origin/main` locally). Compare against six actual Git blobs,
  not a generated or editable threshold file. Equality and reductions pass;
  once a reduction lands, the next PR cannot restore the previous size.
- [MDN JavaScript modules](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Guide/Modules)
  separates responsibilities via explicit interfaces. Keep the existing
  deferred browser script entry point and CommonJS API loading; do not migrate
  `app.js` to ESM, introduce a bundler, or add a lint dependency for this change.

The Web parser owns pure Markdown table tokenization; `app.js` still owns DOM
rendering. The Table Storage codec owns field packing/unpacking; `store.js`
still owns persistence and re-exports existing helpers. The new browser asset
loads before `app.js` and needs its own `?v=` bump whenever it changes.

Both the existing cloud guardrails job and `npm run verify:fast` check the size
ratchet when applicable. Use the current `origin/main` when verifying a PR. In a
source archive the Git comparison is explicitly skipped; a Git checkout must
provide a comparable base. Rebase before merging so a concurrent reduction is
not accidentally restored. Do not activate the gate ahead of in-flight fixes
that increase any of the six files.

# Change-aware local CI pilot

verified_at: 2026-12-13
recheck_trigger: a change to the CI stage inventory, Git baseline policy, or browser-test layout
related_assets: `scripts/verify-fast.mjs`, `scripts/verify-ci-local.mjs`, `scripts/test/verify-fast.test.mjs`, `.github/workflows/ci.yml`

- [Nx affected](https://nx.dev/docs/features/ci-features/affected) uses Git and declared task inputs to skip unaffected work. Here the directory boundaries are small enough for explicit routing; unknown inputs select all non-browser checks.
- [Git diff](https://git-scm.com/docs/git-diff) defines three-dot comparison from the merge base and separate index/worktree comparisons. Use NUL-delimited paths, include untracked files, and route both ends of a rename. If the merge base cannot be established, run all non-browser checks rather than guessing from two tree tips.
- [GitHub Actions concurrency](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency) supports cancelling superseded runs by workflow and ref. CI cancels stale PR runs, not active `main` runs; the separate deploy workflow is unchanged.

The local runner shares the existing stage commands and lock. Tests exercise routing,
Git discovery, browser opt-in, child environment isolation, and fail-fast behavior.
No Nx dependency, remote cache, or cloud path filters: PR CI still runs all six stages.

# AGENTS.md — Engineering & Mobile-First UI Guardrails

`web-agent-hub` (`<hub-url>`) is a **mobile-first PWA** used primarily on phones (360px–430px viewports) as well as desktop browsers. Every UI change **MUST** preserve first-class mobile usability.

## Mandatory Mobile-First UI Rules (Non-Negotiable)

1. **Design for 360px–390px first, never desktop-only**:
   - `<textarea id="prompt-input">` must always occupy **100% width** on its own row above `.composer-toolbar`, with `font-size: 16px` on `@media (max-width: 768px)` (prevents iOS Safari auto-zoom).
   - Never place `<textarea>` and action buttons on the same horizontal flex row on mobile.
   - All horizontal toolbars (`.topbar`, `.composer-toolbar`, `.readonly-watch-banner`) must bound flex children (`min-width: 0`, explicit `max-width` on `<select>`, `flex-wrap: wrap` fallback when >3 controls appear simultaneously such as streaming + Steer + Queue + Stop). Zero horizontal overflow or overlapping controls at `360px`.
   - Touch targets for primary mobile actions should be at least `30–36px` tall with clear spacing.
2. **Cache-bust mobile browsers on every `web/` asset change**:
   - Mobile browsers aggressively cache CSS/JS. Whenever `web/styles.css`, `web/app.js`, or `web/qr.js` is modified, bump the `?v=` query parameter in `web/index.html`.
3. **Strict CSP & Zero `innerHTML`**:
   - Never use `innerHTML`, `outerHTML`, `insertAdjacentHTML`, inline `<script>`, or inline `style="..."` attributes in `web/`. Build DOM nodes via `document.createElement` / `textContent`.
4. **Modern restrained chrome (Copilot / DSH aesthetic)**:
   - Prefer crisp monochrome SVGs (`currentColor`), ghost borderless controls, and circular icon buttons over colorful emoji pills or heavy bordered boxes.
   - Every CSS `var(--token)` referenced in `web/styles.css` must be defined in `:root`.
5. **Mandatory verification before committing any `web/` change**:
   - Run `npm run test:web` (`node scripts/verify-web-mobile.mjs`), which is also enforced in GitHub Actions CI.
   - Inspect both desktop and mobile (`<= 390px`) states including idle, streaming (Queue + Steer + Stop), read-only watch banner, and approval banner.

## Dual-Adapter Parity (DSH + Copilot — Mandatory)

`web-agent-hub` serves **both** `adapters/dsh-plugin` (DSH Desktop) and `adapters/copilot-worker` (Copilot CLI / SDK). Every feature, protocol event, UX capability, or security guardrail **MUST** be designed and verified for **both** adapters—never implement for only one side by default:

1. **Prefer shared bridge/protocol implementation**: Place adapter-agnostic capabilities (attachments, deliverables, `file.fetch`, approval policy, turn queuing/steering, heartbeat, sleep inhibition) in `WebAgentHubBridge` (`adapters/shared/bridge.mjs`) or shared helper modules under `adapters/shared/` so both `dsh-plugin` and `copilot-worker` inherit them automatically.
2. **Audit runner-specific seams on both sides**: Whenever a feature touches runner execution, session history/tree sync, model discovery, approvals, interactive questions, or attachments, explicitly check and update both `adapters/dsh-plugin/src/index.mjs` and `adapters/copilot-worker/src/runner.mjs` / `index.mjs` (and run both `npm run test:dsh` and `npm run test:copilot`).
3. **Document intentional gaps explicitly**: If an upstream runtime genuinely lacks a seam on one side (e.g., an event not exposed by one SDK), record the exact limitation and fallback rather than silently omitting that adapter.

## Host Adapter Update & Delivery Protocol

Cloud `web/**` and `api/**` changes auto-deploy via `.github/workflows/deploy-swa.yml` when merged to `main`, but local host adapters (`adapters/dsh-plugin/**` and `adapters/copilot-worker/**`) run on user machines and require explicit rollout hygiene:

1. **Bump adapter versions when host-side rollout is needed**:
   - Update `version` in the affected adapter (`adapters/dsh-plugin/package.json` + `adapters/shared/bridge.mjs`, and/or `adapters/copilot-worker/package.json` + `adapters/copilot-worker/src/index.mjs`) and `RECOMMENDED_ADAPTER_VERSIONS` in `api/src/functions/hosts.js` so the Web admin panel flags outdated hosts with an update badge and instructions.
   - Mechanically enforced by `verifyAdapterVersionBumps` in `scripts/verify-repo-guardrails.mjs`: changes to shared runtime modules (`adapters/shared/*.mjs`) must bump **both** `dsh` and `copilot-cli`; single-adapter packaging changes must bump that adapter; downgrades and unchanged versions on changed packaging inputs fail closed, while docs/tests/version-metadata-only edits do not trigger false positives.
2. **Build & contract-check DSH plugin changes**:
   - Whenever `adapters/shared/**` or `adapters/dsh-plugin/src/**` changes, run `npm run build:dsh` and `node adapters/dsh-plugin/scripts/verify-dsh-contract.mjs` before merging.
3. **Delivery status first; host-action callout only after merge/release**:
   - Always distinguish **merged**, **deployed** (verified production manifest commit/version/digest), and **host updated** evidence separately; report `未确认` when evidence is absent instead of inferring deployment or host rollout from green CI.
   - Only include the **「宿主机操作提示」** section when a change touching `adapters/**` is **actually merged to `main` or released** (never spam host update steps for uncommitted/unmerged local WIP):
     - **`copilot-worker`**: Running under `adapters/copilot-worker/src/supervisor.mjs` auto-updates from `<hub-url>/releases/copilot-worker/manifest.json` using **By-Turn Drain** (new worker immediately handles new turns while old worker finishes in-flight turns and exits; zero GitHub dependency).
     - **`dsh-plugin` (DSH Desktop)**: Once the thin shell (`>= 0.2.24`) is installed, business updates auto-apply from `<hub-url>/releases/dsh-plugin/manifest.json` using **By-Turn Drain** without restarting DSH Desktop (zero GitHub dependency). Only when `minShellVersion` increases (or first-time thin-shell install) does a host need to download the shell tarball directly from `<hub-url>/releases/dsh-plugin/dsh-web-agent-hub-<version>.tgz` (never rely on GitHub Releases as the primary host download source) and install via bundled `dsh.cmd plugin --profile desktop add <tgz>`, verifying no active DSH turn is running before restarting DSH Desktop.
     - If a merged change only touched `web/**` or `api/**`, briefly note「无需宿主机操作，云端 CI 自动部署」.

## Git & Delivery Environment (Windows / Copilot CLI)

- On Windows hosts running under Copilot CLI / desktop shells where `git` is not on the default `PATH`, locate the bundled Git executable via:
  ```powershell
  $git = (Get-Command git -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source)
  if (-not $git) {
    $git = Get-ChildItem "$env:LOCALAPPDATA\github-copilot-git-*\cmd\git.exe" -ErrorAction SilentlyContinue |
      Sort-Object LastWriteTime -Descending | Select-Object -First 1 -ExpandProperty FullName
  }
  ```
- Do **not** stop at "git not found in PATH" before checking `$env:LOCALAPPDATA\github-copilot-git-*\cmd\git.exe` (and standard `Program Files\Git\cmd\git.exe` / `scoop` / `WinGet` locations).
## Local Fast Feedback & PR Merge Gates

- **Default local validation (Node >= 22.1):** `npm run verify:fast` selects checks from committed, staged, unstaged, and untracked changes, strips inherited `COPILOT_WORKER_*` from child processes, and targets feedback within 60 seconds. It skips all real-browser checks by default, including the Stage 5 Playwright probe. Unknown paths or an unreadable Git baseline run all non-browser core checks. Use `npm run verify:fast -- --dry-run` to see the plan.
- **Local CI vs. Cloud CI responsibility split (Mandatory):**

  | Change Type | Local Validation (Required) | Cloud PR CI (Parallel Backstop) |
  | --- | --- | --- |
  | Docs / config only | `npm run verify:fast` (or `node scripts/verify-repo-guardrails.mjs`) | Full 5-job PR CI |
  | Pure `api/` / `adapters/` / guardrail scripts | **Run `npm run verify:fast` only** — never run `--full`, `npm run test:ci`, or local Chromium | Full 5-job PR CI in parallel |
  | `web/` or browser probe changes | Run `npm run verify:fast -- --browser=auto` (affected browser shard only, typically `<15s`) | All 3 browser shards + full 5-job PR CI |
  | Critic rework (small 1–3 file fix) | Re-run affected unit tests + `npm run verify:fast` only — never re-run full 6/6 or full browser suites locally | Full 5-job PR CI |

- **Targeted browser shards & full CI on demand:** Pass `--browser=auto` to run only the affected browser shard (`browser-probes`, `browser-auth`, or `browser-suites`; skips Chromium for pure non-UI diffs), or target a shard explicitly with `--browser=probes|auth|suites|all`. `--with-browser` remains an alias for `--browser=all`. Reserve `npm run verify:fast -- --full`, `npm run test:ci`, and `node scripts/verify-ci-local.mjs` for explicit full-suite reproduction when debugging CI failures. Keep new real-browser suites in the runner's browser group so fast mode stays browser-free. These options do not replace the required visual review for UI changes.
- **Final merge gates:** Require all GitHub Actions PR CI jobs green (including all three parallel browser shards) and an independent read-only Critic `VERDICT: PASS`. Local results do not replace cloud PR CI, even during a GitHub Actions outage or quota block. Follow the Opt-In Merge Protection rules below.
- Cache checks use `REPO_GUARDRAILS_BASE` if set (CI supplies the PR base or push-before SHA). An unset value or Git's all-zero first-push OID uses the merge base with `origin/main`, falling back to `HEAD^`. Each changed `styles.css`, `app.js`, or `qr.js` needs its own updated `?v=` in `web/index.html`. Without a comparable commit, static validation reports that the diff check was skipped; an explicitly invalid baseline fails.

## Isolated Git Worktree & Delivery Hygiene

- Make code changes by default in a same-repository isolated Git worktree based on the latest `origin/main`; do not change files or switch branches in the shared main workspace. A locked workspace identifies the target repository, not a ban on its isolated worktree directories. Never switch to another project's repository or exceed existing host permissions.
- Never modify global `.gitconfig`. Use command-level identity options or authorized local configuration only; never change shared repository configuration to override another session's identity.
- Before pushing or merging, run `git fetch origin && git rebase origin/main`, then run `npm run verify:fast` (or `npm run verify:fast -- --browser=auto` when `web/` or browser probes changed; never run full 6/6 or local Chromium for non-UI diffs) against the final PR commit in the isolated worktree. If the commit changes after verification, repeat only the affected unit tests, `npm run verify:fast`, and Critic review against the new commit. Deliver through a tracked issue and PR, with verifiable commit/PR, test, cloud CI, Critic, and deployment evidence; explain inapplicable or unavailable evidence.
- After merging/pushing and verifying cloud CI and deployment, remove the task's clean temporary worktree and temporary local/remote branches. Do not remove another session's worktree or discard uncommitted changes.
- Work orders inject task-specific delivery defaults: implementation uses the discipline above; research/review is read-only, with no source writes or remote pushes and evidence distinguishing verified facts, third-party reports, and unknowns. Keep acceptance criteria focused on task-specific outcomes.
- Report `[WORK_ORDER_BLOCKED]` only for genuine human dependencies (OAuth/2FA, new secrets, explicit L3 approval, an unreachable target) or exhausted authorized local recovery. Include verified facts/root cause, attempted recovery and why it cannot resolve the issue locally, and the minimum unblock condition or alternatives.

## Opt-In Merge Protection

- `config/human-approval-paths.json` and `scripts/agent-risk-tier.mjs` are the sole machine-readable sources for L3 change classification. Run `node scripts/agent-risk-tier.mjs --base origin/main --json` from the repository root on the rebased PR before merging. This checks committed `HEAD` only. A classifier error blocks merge; use `--files a,b` for path-only checks, not for unprotected workflows without their diffs.
- **L3** requires explicit owner confirmation before merge. It covers the self-protected policy, classifier and critical workflows, owner opt-in exact paths and directory prefixes, and workflow additions containing the configured credential or permission keywords. Base protection still applies when a PR removes an owner rule. Separately honor owner instructions and non-file human boundaries.
- **L1** covers documentation and test paths. Treat edits to executable source conservatively as **L2** when comment-only intent cannot be established mechanically. L1/L2 need no further merge confirmation once the required CI and Critic gates pass.
- Policy rationale (2026-12-13): [CODEOWNERS](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/about-code-owners) demonstrates opt-in path ownership against the base; the classifier adds [Git diff](https://git-scm.com/docs/git-diff) checks for added lines and both ends of a rename. Path ownership alone cannot detect workflow privilege changes. Revisit when Git's diff contract or the approval schema changes.

# web-agent-hub — task and delivery contract

Preserve the mobile-first PWA (360–430px phones and desktop) and equivalent behavior on DSH Desktop and Copilot CLI/SDK. Start from the requested outcome and identify how to observe it. Apply all matching gates for a mixed change.

- **Research or review:** read only. Separate verified evidence, third-party reports and unknowns. Do not edit, push or open delivery work.
- **Implementation:** before editing code, search open issues and PRs for overlapping work, then create or claim a scoped tracking issue so concurrent sessions can see active ownership. Work in an isolated worktree from the latest `origin/main`, and open the pull request (`Closes #<id>`) only after required local checks pass so cloud CI is not wasted on unfinished commits. A workspace lock selects the repository; stay within host permissions. Never edit or switch branches in the shared checkout, change global Git config or override another session’s identity. Use command-level identity or authorized local config.
- **Route by impact:** for `web/`, check layout and assets before committing. For behavior or protocol changes, check both adapters. For packaging inputs, check versions and rollout. Then apply the verification and merge gates below.
- **If blocked:** continue independent authorized work. Use `[WORK_ORDER_BLOCKED]` only for a genuine dependency (OAuth/2FA, new secrets, L3 approval, unreachable target) or exhausted authorized recovery. State the evidence, cause or uncertainty, attempted recovery, why it failed, and minimum unblock condition or alternative.

## Web changes — before commit

1. **Design for 360px–390px first, never desktop-only**:
   - `<textarea id="prompt-input">` must always occupy **100% width** on its own row above `.composer-toolbar`, with `font-size: 16px` on `@media (max-width: 768px)` (prevents iOS Safari auto-zoom).
   - Keep action buttons off the textarea row on mobile.
   - All horizontal toolbars (`.topbar`, `.composer-toolbar`, `.readonly-watch-banner`) must bound flex children (`min-width: 0`, explicit `max-width` on `<select>`, `flex-wrap: wrap` fallback when >3 controls appear simultaneously such as streaming + Steer + Queue + Stop). Zero horizontal overflow or overlapping controls at `360px`.
   - Touch targets for primary mobile actions should be at least `30–36px` tall with clear spacing.
2. **Keep asset URLs clean in source**:
   - Do not add or bump `?v=` in `web/index.html`. The SWA deployment preflight runs `scripts/configure-swa-deployment.mjs` to add the first 12 lowercase hex digits of each local CSS/JS file's SHA-256.
3. **Strict CSP & Zero `innerHTML`**:
   - Never use `innerHTML`, `outerHTML`, `insertAdjacentHTML`, inline `<script>`, or inline `style="..."` attributes in `web/`. Build DOM nodes via `document.createElement` / `textContent`.
4. **Modern restrained chrome (Copilot / DSH aesthetic)**:
   - Prefer crisp monochrome SVGs (`currentColor`), ghost borderless controls, and circular icon buttons over colorful emoji pills or heavy bordered boxes.
   - Every CSS `var(--token)` referenced in `web/styles.css` must be defined in `:root`.
5. **Mandatory verification before committing any `web/` change**:
   - Run `npm run test:web` (`node scripts/verify-web-mobile.mjs`), which is also enforced in GitHub Actions CI.
   - Inspect both desktop and mobile (`<= 390px`) states including idle, streaming (Queue + Steer + Stop), read-only watch banner, and approval banner.

## Behavior changes — design and verify features, events, UX and safeguards on both adapters

1. **Prefer shared bridge/protocol implementation**: Place adapter-agnostic capabilities (attachments, deliverables, `file.fetch`, approval policy, turn queuing/steering, heartbeat, sleep inhibition) in `WebAgentHubBridge` (`adapters/shared/bridge.mjs`) or shared helper modules under `adapters/shared/` so both `dsh-plugin` and `copilot-worker` inherit them automatically.
2. **Audit runner-specific seams on both sides**: Whenever a feature touches runner execution, session history/tree sync, model discovery, approvals, interactive questions, or attachments, explicitly check and update both `adapters/dsh-plugin/src/index.mjs` and `adapters/copilot-worker/src/runner.mjs` / `index.mjs` (and run both `npm run test:dsh` and `npm run test:copilot`).
3. **Document intentional gaps explicitly**: If an upstream runtime genuinely lacks a seam on one side (e.g., an event not exposed by one SDK), record the exact limitation and fallback rather than silently omitting that adapter.

## Device Capability Contract (Mandatory)

Every new device kind or capability must ship all of the following together. Follow the [device checklist and exemption rules](docs/device-capability-contract.md).

1. Register each pair only in `DEVICE_KIND_CAPABILITIES` in `api/src/lib/deviceCapabilities.js`. Adapter heartbeats must advertise only implemented `supportedCommands`.
2. Enforce Hub parameter allowlists, safety limits and role ACLs. Persist each command's `commandId`, `deviceId`, `action`, redacted `payloadSummary`, pseudonymous `requestedBy`, timestamps, `pending` → `in_progress` → `completed`, `ok`, `errorCode`, `error` and `data`. Keep it queryable via `GET /api/devices/{deviceId}/commands/{commandId}`.
3. Expose `device_command` or a shared device tool through `adapters/shared/bridge/device-command.mjs` / `adapters/shared/bridge/device-tools.mjs` consistently on DSH Plugin and Copilot Worker, in voice and ordinary sessions, subject to ACLs. No Web-only or voice-only tools. Record any permitted exception with a reason.
4. Log receipt, execution outcome and failures as redacted structured events; return heartbeat `commandResults`. Web must look up the `commandId` and show actual success or a specific failure (offline, low battery, chassis unreachable, access denied, timeout), never just “sent”.
5. **Definition of done for additions and fixes:** offline tests and merge mean code ready only. Before claiming end-to-end availability, retain auditable post-deploy probe evidence and real-device evidence for each affected command, matching dispatch → adapter logs → receipt by the same `commandId`.

## A2A Large Payload Protocol (Zero Silent Truncation — Mandatory)

Follow `docs/architecture/a2a-payload-protocol.md` (`a2a-payload-v1`) on every Agent-to-Agent, Host-to-Host, and Chief-to-Host result-return path:

- Every new or modified A2A result-return path MUST spill over-threshold payloads into `a2a_`-prefixed Blob artifacts via `api/src/lib/a2aPayload.js` and return explicit `{ truncated, totalChars, totalBytes, payloadRef }` metadata; never silently `.slice()` answers.
- Receivers read spilled payloads via the shared `read_a2a_payload` tool in `adapters/shared/bridge/a2a-payload.mjs` (inherited by both `copilot-worker` and `dsh-plugin`).

## Host changes — version and build gates

Cloud `web/**` and `api/**` changes auto-deploy via `.github/workflows/deploy-swa.yml` when merged to `main`, but local host adapters (`adapters/dsh-plugin/**` and `adapters/copilot-worker/**`) run on user machines and require explicit rollout hygiene:

1. **Use digest-driven adapter rollout**:
   - Ordinary adapter PRs must not bump semver. The deterministic `bundle.bin` SHA-256 drives By-Turn Drain and the Web update badge for both adapters, including same-version updates. Reuse live DSH assets only if version, `minShellVersion`, and bundle SHA-256 match; verify the reused bytes before staging.
   - Reserve manual semver bumps for explicit releases and DSH thin-shell `minShellVersion` changes. Keep package, runtime/shell, and API fallback versions in sync. `verify-repo-guardrails.mjs` still rejects inconsistent versions, downgrades, and missing release inputs.
   - Confirm rollout from a deployed manifest covering the merge and matching bundle digests from online hosts. Legacy hosts without digest evidence can confirm only after a semver advance. Older same-version baselines without digest-aware updaters may need a one-time manual refresh.
2. **Build & contract-check DSH plugin changes**:
   - Whenever `adapters/shared/**` or `adapters/dsh-plugin/src/**` changes, run `npm run build:dsh` and `node adapters/dsh-plugin/scripts/verify-dsh-contract.mjs` before merging.

## Delivery report

Lead with the exact status (local only, PR, merged or released). Link the issue, PR and commit; give test, cloud CI, independent Critic and deployment evidence. Explain missing or inapplicable evidence.

1. **Report only observed stages**:
   - Always distinguish **merged**, **deployed** (verified production manifest commit/version/digest), and **host updated** evidence separately; report `未确认` when evidence is absent instead of inferring deployment or host rollout from green CI.
2. Only for merged or released adapter changes (`adapters/**`), include **「宿主机操作提示」**:
     - **`copilot-worker`**: Running under `adapters/copilot-worker/src/supervisor.mjs` auto-updates from `<hub-url>/releases/copilot-worker/manifest.json` using **By-Turn Drain** (new worker immediately handles new turns while old worker finishes in-flight turns and exits; zero GitHub dependency).
     - **`dsh-plugin` (DSH Desktop)**: Once the thin shell (`>= 0.2.24`) is installed, business updates auto-apply from `<hub-url>/releases/dsh-plugin/manifest.json` using **By-Turn Drain** without restarting DSH Desktop (zero GitHub dependency). Only when `minShellVersion` increases (or first-time thin-shell install) does a host need to download the shell tarball directly from `<hub-url>/releases/dsh-plugin/dsh-web-agent-hub-<version>.tgz` (never rely on GitHub Releases as the primary host download source) and install via bundled `dsh.cmd plugin --profile desktop add <tgz>`, verifying no active DSH turn is running before restarting DSH Desktop.
3. For merged `web/**` or `api/**` changes only, note「无需宿主机操作，云端 CI 自动部署」.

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
- **Choose local checks by diff.** Count equivalent stages once: the adapter stages cover the DSH build/contract and both test suites. Confirm they ran when required. Web pre-commit checks and visual inspection still apply.

  | Diff | Required local feedback |
  | --- | --- |
  | Docs / config only | `npm run verify:fast` or `node scripts/verify-repo-guardrails.mjs` |
  | Only API, adapters or guardrail scripts | `npm run verify:fast` only; no full suite or local Chromium |
  | Web or browser probes | `npm run verify:fast -- --browser=auto` for affected shards |
  | Small Critic repair (1–3 files) | Affected unit tests and fast verification only; no full or full-browser rerun |

- **Targeted browser shards & full CI on demand:** Pass `--browser=auto` to run only the affected browser shard (`browser-probes`, `browser-auth`, or `browser-suites`; skips Chromium for pure non-UI diffs), or target a shard explicitly with `--browser=probes|auth|suites|all`. `--with-browser` remains an alias for `--browser=all`. Reserve `npm run verify:fast -- --full`, `npm run test:ci`, and `node scripts/verify-ci-local.mjs` for explicit full-suite reproduction when debugging CI failures. Keep new real-browser suites in the runner's browser group so fast mode stays browser-free. These options do not replace the required visual review for UI changes.
- **Final merge gates:** Require all GitHub Actions PR CI jobs green (including all three parallel browser shards) and an independent read-only Critic `VERDICT: PASS`. Local results do not replace cloud PR CI, even during a GitHub Actions outage or quota block. Follow the Opt-In Merge Protection rules below.
- **Unified pre-merge single review (`hub_unified_premerge`):** For capable Super Master work-order hosts (both `dsh` and `copilot-cli`, contract v1), workers run `npm run verify:fast` and `node scripts/agent-risk-tier.mjs --base origin/main --json`, open the PR, wait for green cloud CI on the exact `headSha`, and deliver structured `pr_ready` evidence (`prNumber`, `prUrl`, `headSha`, `riskTier`, check runs) without running a duplicate local Critic or self-merging. The Hub performs one isolated read-only pre-merge review (`P0`/`P1` block; advisory-only `P2` neither blocks alone nor auto-approves), then dispatches an idempotent zero-LLM `work_order.merge_pr` command (`gh pr merge --squash --match-head-commit`, never `--admin`) for L1/L2 or after explicit `approvedHeadSha`-bound owner approval for L3. Older adapters keep `legacy_dual` and non-Super-Master single-chat behavior is unchanged.
- **Deterministic closeout (2026-12-15):** Read-only `review` work orders return a standalone `VERDICT: PASS` or `VERDICT: BLOCK` with a PR, full SHA or file:line anchor. Accepting the report is not PR approval. For a pure GitHub operation, set one separate dispatch `acceptanceCriteria` entry: `deliveryContract: issue_created <exact issue title>` or `deliveryContract: pr_merged #<number> <full reviewed head SHA>`. The worker returns top-level fenced JSON with `state`, `issueNumber`/`issueUrl` or `prNumber`/`prUrl`/`headSha`/`mergeSha`, respectively. The Hub freezes scope at dispatch and verifies the same-repo operation against the [Issues](https://docs.github.com/en/rest/issues/issues#get-an-issue) or [Pulls](https://docs.github.com/en/rest/pulls/pulls#get-a-pull-request) REST record. This is a receipt check, not merge authority. Do not infer the contract from worker prose or apply it to ordinary code orders.
- The Web and repository cache checks require existing local CSS/JS assets, reject manual `?v=` in `web/index.html`, and exercise the SWA deployment hash stamping in memory. They do not need a Git baseline.

## Final commit and cleanup

- Before pushing, run `git fetch origin` and compare the branch and `origin/main` deltas from their merge base for file or shared-contract overlap. Check for merge conflicts and whether an existing PR is `DIRTY` or `BEHIND`. Only if any of these conditions apply, run `git rebase origin/main` and rerun `npm run verify:fast` on the new final commit (add `-- --browser=auto` for Web or browser probes). Otherwise, push without rebasing once the final commit has passed the same verification; reuse an existing pass for that commit.
- Before merging, fetch `origin/main`, confirm GitHub's current `mergeStateStatus`, and compare the PR and main deltas from their merge base, including shared contracts. If the PR is `DIRTY`, is `BEHIND`, or overlaps main in a file or shared contract, run `git fetch origin && git rebase origin/main` and repeat affected unit tests, fast verification, risk classification, and all required cloud CI on the new `headSha`. Never merge a conflicted or blocked PR or bypass required gates.
- **Critic continuity and merge lock:** A `CLEAN` PR with no file or shared-contract overlap can retain its reviewed `headSha` without rebasing or re-reviewing for unrelated main commits. After a rebase, require a verifiable independent `VERDICT: PASS` for `oldBase..oldHead` and attach `git range-diff oldBase..oldHead newBase..newHead`. An unchanged range-diff matches every commit in order with `=` and has no changed, added, or removed entries; it need not have blank output. Require full independent Critic review if continuity is unproven (including omitted commits) or none of the cases below applies.
  - **No overlap and conflict-free, unchanged patches:** Reuse the `oldHead` PASS with the unchanged range-diff; no Critic rerun is needed if the authorized merge path can verify and bind that evidence to `newHead`.
  - **Overlap but conflict-free, unchanged patches:** Instead of a full Round 1, send the independent read-only Critic only the prior PASS, unchanged range-diff, overlapping `oldBase..newBase` diff, affected PR call sites or hunks, and new check results. Review whether main breaks the PR's semantic, concurrency, or shared-contract assumptions. Freeze the rest of the PR except for clearly evidenced, reachable P0 defects.
  - **Conflict resolution changes the patches:** Send the independent read-only Critic the prior PASS, range-diff, overlapping `oldBase..newBase` diff, and new check results. Review only the conflict resolutions and corresponding regression tests; require full review if the resolutions touch protected paths, security/privacy, ACLs, authentication, or cross-module public contracts.

  Recheck overlap if main advances. Merge only with all required cloud CI jobs green on the final `headSha` and independent PASS evidence valid for that SHA. If the merge path cannot validate reused evidence, follow its normal review requirement. Keep Opt-In L3 approval bound to the exact SHA; the authorized executor uses [`gh pr merge --squash --match-head-commit <headSha>`](https://cli.github.com/manual/gh_pr_merge).
- After merging/pushing and verifying cloud CI and deployment, remove the task's clean temporary worktree and temporary local/remote branches. Do not remove another session's worktree or discard uncommitted changes.

## Opt-In Merge Protection

- `config/human-approval-paths.json` and `scripts/agent-risk-tier.mjs` are the sole machine-readable sources for L3 change classification. Run `node scripts/agent-risk-tier.mjs --base origin/main --json` from the repository root on the final PR head with an up-to-date `origin/main` before merging. This checks committed `HEAD` only. A classifier error blocks merge; use `--files a,b` for path-only checks, not for unprotected workflows without their diffs.
- **Risk Tier = max(Reversibility, Blast Radius, Meta-Control-Plane Self-Modification)**. Follow the [unified risk-tier matrix](docs/research/2026-12-17-risk-tier-autonomy-formula.md); neither line count nor lower scores on other dimensions can reduce a higher tier.
- **L1 / Fast Validation** covers ordinary documentation and tests; at runtime it allows evidence-backed, idempotent cleanup. **L2 / Full Validation** covers unprotected implementation and configuration (including source edits not mechanically proven comment-only); at runtime it allows bounded, reversible remediation under existing Hub gates. The factory metamonitor's persistent P0 wake can autonomously orchestrate L1/L2 without local edits. Both PR tiers still require current cloud CI and Critic PASS.
- **L3 / Owner Approval + Full Validation** requires explicit owner confirmation bound to the exact PR head SHA. It covers policy self-protection, owner opt-in paths/prefixes, and workflow additions containing configured credential or permission keywords. Base protection still applies when a PR removes a rule. At runtime, stop for agent self-modification, irreversible/destructive actions, new cloud resources or cost, interactive auth/secrets, external communications, or attempts to bypass delivery gates.
- **`owner_protected`** covers `AGENTS.md` and the following exact paths under `api/src/lib/`: `humanBoundaryGate.js`, `superMaster.js`, `superMasterCadence.js`, `superMasterThroughputWake.js`, and `superMasterVerifier.js`.
- Policy rationale (2026-12-13): [CODEOWNERS](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/about-code-owners) demonstrates opt-in path ownership against the base; the classifier adds [Git diff](https://git-scm.com/docs/git-diff) checks for added lines and both ends of a rename. Path ownership alone cannot detect workflow privilege changes. Revisit when Git's diff contract or the approval schema changes.

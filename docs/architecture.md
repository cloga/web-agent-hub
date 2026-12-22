# web-agent-hub — Architecture Map

Compact orientation map for humans and agents. Detailed delivery rules live in `AGENTS.md`; path-scoped guidelines live in `.github/instructions/web-mobile-ui.instructions.md` and `.github/instructions/adapters-parity.instructions.md`.

## 1. Repository Layout

| Area | Path | Responsibility |
| --- | --- | --- |
| Mobile-first PWA | `web/` | Browser UI (`web/index.html`, `web/app.js`, `web/styles.css`, lazy feature modules). Zero `innerHTML`, strict CSP, deploy-time SHA-256 `?v=` stamping via `scripts/configure-swa-deployment.mjs`. |
| Cloud Control Plane | `api/src/` | Azure Functions HTTP/Web PubSub handlers (`api/src/functions/`) and domain/storage libraries (`api/src/lib/`). Persists sessions, queues, work orders, approvals, and host heartbeats. |
| Shared Host Harness | `adapters/shared/` | Adapter-agnostic bridge (`adapters/shared/bridge.mjs`), loop/budget guard (`adapters/shared/runawayGuard.mjs`), Pre/PostToolUse guards (`adapters/shared/toolGuards.mjs`), attachments, and transport. |
| Copilot Adapter | `adapters/copilot-worker/` | Copilot CLI/SDK runner (`adapters/copilot-worker/src/runner.mjs`), worker entrypoint (`adapters/copilot-worker/src/index.mjs`), By-Turn Drain supervisor (`adapters/copilot-worker/src/supervisor.mjs`), and release bundler (`adapters/copilot-worker/src/releaseBundle.mjs`). |
| DSH Desktop Adapter | `adapters/dsh-plugin/` | Thin shell (`adapters/dsh-plugin/src/index.mjs`), hot-updatable runtime (`adapters/dsh-plugin/src/runtime.mjs`), and contract verifier (`adapters/dsh-plugin/scripts/verify-dsh-contract.mjs`). |
| Guardrails & Tooling | `scripts/`, `config/` | Change-aware local CI (`scripts/verify-fast.mjs`), repo guardrails (`scripts/verify-repo-guardrails.mjs`), risk tiering (`scripts/agent-risk-tier.mjs`, `config/human-approval-paths.json`), line-count ratchet (`config/file-size-ratchet.json`), PR delivery (`scripts/deliver-pr.mjs`), entropy audit (`scripts/audit-entropy.mjs`), and worktree GC (`scripts/gc-worktrees.mjs`). |

## 2. Runtime Data Flow

1. **Browser (`web/`) ↔ Cloud (`api/src/`)**: HTTPS API calls + Azure Web PubSub real-time frames for streaming deltas, turn queues, interactive questions, and approvals.
2. **Cloud (`api/src/`) ↔ Host (`adapters/shared/bridge.mjs`)**: Authenticated Web PubSub + HTTP control plane; host adapters claim turns, stream output, and enforce local guardrails.
3. **Host Harness ↔ Agent SDK**:
   - `adapters/copilot-worker/src/runner.mjs`: attaches native `onPreToolUse` / `onPostToolUse` hooks (`runawayGuard` + `toolGuards`).
   - `adapters/dsh-plugin/src/runtime.mjs`: attaches `scopedTools.guard` (deny-only) and `tools/post-execute` (`runawayGuard` + `toolGuards`).

## 3. Adapter Version & Release Sync Points

Ordinary adapter PRs use digest-driven (`bundle.bin` SHA-256) rollout without bumping semver. When an explicit semver release is cut, keep these files in lockstep (enforced by `scripts/verify-repo-guardrails.mjs`):

- **`copilot-cli`**: `adapters/copilot-worker/package.json`, `adapters/copilot-worker/src/index.mjs` (`readWorkerPackageVersion` fallback), and `api/src/lib/hostUpdates.js` (`RECOMMENDED_ADAPTER_VERSIONS`). Any new runtime `.mjs` import must also be listed in `INCLUDE_FILES` inside `adapters/copilot-worker/src/releaseBundle.mjs`.
- **`dsh`**: `adapters/dsh-plugin/package.json`, `adapters/dsh-plugin/src/index.mjs` (`SHELL_VERSION`), `adapters/dsh-plugin/src/runtime.mjs` (`RUNTIME_VERSION`), `adapters/shared/bridge.mjs` (default `version`), and `api/src/lib/hostUpdates.js` (`RECOMMENDED_ADAPTER_VERSIONS`). Rebuild with `npm run build:dsh` and verify via `node adapters/dsh-plugin/scripts/verify-dsh-contract.mjs`.

## 4. Verification & Maintenance Entrypoints

- **Fast local verification**: `npm run verify:fast` (add `-- --browser=auto` when `web/` or browser probes change).
- **Deterministic PR delivery**: `npm run deliver:pr` (checks clean branch, runs `verify:fast`, enforces Fail-Closed risk tiering).
- **On-demand entropy audit (0 LLM tokens)**: `npm run audit:entropy` (reports residual worktrees, merged local branches, files at `>=95%` of their line-count ratchet, and drifted doc paths).
- **Worktree cleanup**: `npm run gc:worktrees` (dry-run; pass `-- --apply` to remove clean merged worktrees).

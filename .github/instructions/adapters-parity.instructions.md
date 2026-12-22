---
applyTo: "adapters/**"
---

# Dual-Adapter Parity & Rollout Guidelines

- **Prefer shared implementation**: Place adapter-agnostic capabilities (bridge protocol, attachments, deliverables, `runawayGuard`, `toolGuards`, approvals, turn queuing/steering) in `adapters/shared/bridge.mjs` or helper modules under `adapters/shared/` so both `copilot-worker` and `dsh-plugin` inherit them automatically.
- **Audit both runner seams**: When changing execution, session sync, approvals, interactive questions, or tool hooks, check both `adapters/copilot-worker/src/runner.mjs` (`adapters/copilot-worker/src/index.mjs`) and `adapters/dsh-plugin/src/runtime.mjs` (`adapters/dsh-plugin/src/index.mjs`). Document intentional upstream SDK gaps explicitly.
- **Release bundle sync**: Whenever a new `.mjs` module is imported by `adapters/copilot-worker/src/index.mjs` or `adapters/copilot-worker/src/supervisor.mjs`, register it in `INCLUDE_FILES` inside `adapters/copilot-worker/src/releaseBundle.mjs`.
- **Digest-driven rollout**: Do not bump semver for ordinary adapter PRs; `bundle.bin` SHA-256 drives By-Turn Drain updates. If an explicit semver release is required, keep `package.json`, runtime/shell/bridge constants, and `api/src/lib/hostUpdates.js` aligned.
- **Required local checks**: Run `npm run verify:fast` (and when `adapters/shared/` or `adapters/dsh-plugin/src/` changes, verify `npm run build:dsh` and `node adapters/dsh-plugin/scripts/verify-dsh-contract.mjs`).

---
applyTo: "api/src/lib/device*.js,api/src/functions/devices.js,adapters/shared/bridge/device*.mjs,adapters/*-device/**,adapters/stackchan-gateway/src/hub*.mjs,adapters/shared/policy.mjs,adapters/copilot-worker/src/releaseBundle.mjs,web/*-workspace.js"
---

# Device capability development and independent Critic review

Apply `AGENTS.md` and `docs/device-capability-contract.md`. For each changed kind/action, authors provide evidence and the Critic checks the actual paths:

- Compare `DEVICE_KIND_CAPABILITIES` with implemented heartbeat `supportedCommands`, Hub payload allowlists, safety limits and role/session ACLs.
- Verify `device_command` or a shared tool, DSH Plugin and Copilot Worker registration and packaging, voice and ordinary sessions. Reject silent gaps; verify exact `AGENT_EXEMPTIONS` reasons.
- Follow `commandId` through durable redacted trace, adapter receipt/completion logs, heartbeat `commandResults`, authorized GET and Web rendering. Test failure and timeout, not only acceptance.
- Check offline negative cases and repository guardrails. For additions and fixes require a deployment probe and command-level hardware verification plan before merge. After deployment, verify dated probes and matching real-device IDs, logs, receipts and physical results before accepting an end-to-end claim. Flag missing evidence; never infer it from green CI.

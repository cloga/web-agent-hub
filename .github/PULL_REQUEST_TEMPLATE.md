Closes #

## Change and verification

<!-- What changed? Include local checks, risks and any unverified stages. -->

## Device changes (mark N/A with a reason if unrelated)

Follow the [device contract](https://github.com/cloga/web-agent-hub/blob/main/docs/device-capability-contract.md). Link redacted evidence only.

- [ ] Register kind/action in `DEVICE_KIND_CAPABILITIES`; advertise only implemented `supportedCommands`.
- [ ] Verify Hub validation, safety limits, role ACLs and shared Agent tools on DSH/Copilot (voice and ordinary sessions), or cite a documented Agent exception.
- [ ] Trace a `commandId` from dispatch through sanitized adapter logs and heartbeat `commandResults` to persisted GET and Web success/failure, not just “sent”.

**Post-deploy DoD for additions and fixes** — leave pending until observed; merge alone is code ready.

- [ ] Attach timestamped deployment probes (commit, applicable digests, live heartbeat).
- [ ] Attach per-command real-device evidence: measured `commandId`, logs, receipt, Web and physical outcome.

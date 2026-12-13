# Stable Copilot supervisor upgrades

verified_at: 2026-12-12
recheck_trigger: Node process/IPC semantics change, launcher PID contract changes, or supervisor pointer format changes.
related_assets: adapters/copilot-worker/src/supervisor.mjs; supervisor-trampoline.test.mjs; supervisor-upgrade.test.mjs

## Verified benchmarks and gap

- [Node child processes](https://nodejs.org/api/child_process.html):
  shell-free spawn, inherited stdio, IPC, exit/error events and signals provide
  the required primitives without a process-manager dependency.
- [systemd service semantics](https://www.freedesktop.org/software/systemd/man/latest/systemd.service.html):
  the externally monitored main process must retain its lifecycle identity.
  Windows Task Scheduler/VBS has the same practical constraint here.
- [Electron autoUpdater](https://www.electronjs.org/docs/latest/api/auto-updater):
  staged update availability and application restart are separate operations.
  A downloaded worker bundle alone cannot replace already-loaded supervisor code.

## Adopted executable guardrails

1. Keep one outer PID; only delegated supervisors consume restart exit code 75.
   Re-read the atomic pointer on every handover; reject unsafe relative entries.
   Delegate only modules declaring `SUPERVISOR_DELEGATION_PROTOCOL_VERSION = 1`;
   use the local entry for legacy releases, including rollback targets. HTTP
   self-upgrade detection uses the same contract to avoid legacy restart loops.
2. Preserve the host checkout root across release-directory delegation so native
   SDK dependencies never resolve relative to the downloaded release.
3. Worker by-turn drain remains independent. Supervisor handover requires zero
   draining children and a fresh explicit idle response, never cached idle or
   missing counters. Recheck child identity and pointer after awaited queries.
   Use the existing drain IPC without a kill deadline for the final idle stop:
   a turn admitted after the status response must finish before exit 75.
4. Fingerprint the running module, not its mutable on-disk replacement; detect
   HTTP pointer changes even when the worker is already current, plus Git drift.
5. Three rapid release-supervisor failures roll back or skip that release;
   five handovers per minute back off. Shutdown waits for the delegated child.
   All pointer writers share exclusive `current.json.lock` from reread through
   atomic rename. Changed download baselines defer publication; rollback checks
   the failed child release while locked. Contention never steals a lock.
   Forward in-memory failed-release identity to delegated supervisors when
   rollback persistence fails, preventing same-release exit-75 loops.
6. Publish only bounded version/hash/boolean telemetry; absent legacy values
   remain unknown. Both adapter suites exercise the shared heartbeat allowlist.

These contracts are covered by the two supervisor test files, the Copilot
heartbeat regression, API directory regression and full local CI.

## Rejected / deferred

- Detached replacement processes: orphan the monitored PID and risk duplicates.
- Restarting busy/draining workers to refresh the supervisor: breaks live turns.
- Electron/Squirrel or an external service manager: unnecessary runtime and
  installation changes for a Node-only, existing-VBS-compatible update.
- DSH trampoline changes: DSH already has its own thin-shell runtime handover;
  Copilot-specific telemetry is optional and is not fabricated for DSH.

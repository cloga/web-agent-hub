# Capability-driven device commands and physical safety

verified_at: 2027-01-01

recheck_trigger: heartbeat cadence, drive limits, role policy, or runner registration changes

related_assets: `adapters/shared/bridge/device-command.mjs`, `api/src/lib/deviceCapabilities.js`, `adapters/rover-device/src/index.mjs`, `adapters/shared/test/deviceCommandParity.mjs`

## References and gap

- [MCP tools, 2025-11-25](https://modelcontextprotocol.io/specification/2025-11-25/server/tools): expose capabilities explicitly and allow a human to deny invocation. SDK custom tools can skip native permission prompts; classification alone does not request approval.
- [ROS 2 diff_drive_controller, rolling](https://control.ros.org/rolling/doc/ros2_controllers/diff_drive_controller/doc/userdoc.html): distinguish linear and angular velocity, bound commands and stop on timeout. The existing rover adapter reported the watchdog but previously scheduled a stop only after acknowledgement and for the requested duration.

## Adopted

1. DSH, Copilot, direct chat, voice and interactive Chief use `list_devices` and `device_command({action, deviceId?, kind?, payload?})`. No tools in `no_tools`. Discover by kind intersected with advertised actions. Never guess between online matches; ask for the ID. Camera stream/privacy and rover telemetry are compact summaries. Capture, phone, media and management remain separate.
2. The Hub verifies the calling session and device ACL. Only owners can drive, change rover lights or control camera streaming/privacy. No per-command Web prompt. Local readonly is not a cross-session `chiefReadonly` grant: the latter cannot mutate. Accessible members can stop, dock or request diagnostics. Rover `dock` means stop, not autonomous docking.
3. Prefer ≤0.25 m/s. Agent limits: ±0.5 m/s, ±2 rad/s, 50–5000 ms duration, 50–500 ms watchdog, fresh battery ≥15%. Voice/readonly rejects steps beyond ±0.25 m/s, ±1.2 rad/s or 1500 ms. StackChan rover drive/LED require a fresh (≤5 min) single-speaker Owner match on the same active turn and confirmed gateway profile, independent of automatic handoff. `ROVER_VOICEPRINT_REQUIRED` means do not retry; stop, dock and diagnostics need no voiceprint. A timer armed before acknowledgement requests stop after the shorter duration; `effectiveDurationMs` reports that window, not measured travel.
4. HTTP 202 only queues. Wait for a matching adapter result. Failure or timeout locks that rover for the turn: honor `doNotRetry`, issue `stop` and verify with `get_diagnostics`. Stop bypasses the runner queue, interrupts pending drive waits and removes queued motion. Hub drive TTL is 10 s. Polling and network delays mean remote stop is not an instantaneous mechanical interlock.

## Rejected / deferred

No automatic drive retries, keepalive movement, patrol tool, SDK-specific authorization, ROS dependency or firmware changes. A local software timer is not an independently verified MCU failsafe.

Offline gates: `node --test adapters/copilot-worker/test/device-command.test.mjs adapters/dsh-plugin/test/device-command.test.mjs adapters/rover-device/test/rover-device.test.mjs api/test/device-phone.test.js` and `npm run verify:fast`.

Post-deploy `live_e2e` (authorized stationary rig only, wheels raised, local power cutoff attended): verify IDs and battery, confirm stop, check a rejected over-limit request queues nothing. On each runner test one low-speed short pulse, observe watchdog stop, verify receipt duration and stationary telemetry. Cut power on uncertainty. Do not test on production hardware.

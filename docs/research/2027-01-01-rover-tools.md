# Capability-driven device commands and physical safety

verified_at: 2027-01-02

recheck_trigger: heartbeat cadence, drive limits, role policy, or runner registration changes

related_assets: `adapters/shared/bridge/device-command.mjs`, `api/src/lib/deviceCapabilities.js`, `adapters/rover-device/src/index.mjs`, `adapters/shared/test/deviceCommandParity.mjs`

## References and gap

- [MCP tools, 2025-11-25](https://modelcontextprotocol.io/specification/2025-11-25/server/tools): expose capabilities explicitly and allow a human to deny invocation. SDK custom tools can skip native permission prompts; classification alone does not request approval.
- [ROS 2 diff_drive_controller, rolling](https://control.ros.org/rolling/doc/ros2_controllers/diff_drive_controller/doc/userdoc.html): distinguish linear and angular velocity and stop on stale commands. A 500 ms freshness window is not the planned travel duration.
- [Node 22 timers](https://nodejs.org/docs/latest-v22.x/api/timers.html): callbacks have no precise timing or ordering guarantee. Check a monotonic deadline as well as timer identity; use abortable waits between steps.

## Adopted

1. DSH, Copilot, direct chat, voice and interactive Chief use `list_devices` and `device_command({action, deviceId?, kind?, payload?})`. No tools in `no_tools`. Discover by kind intersected with advertised actions. Never guess between online matches; ask for the ID. Camera stream/privacy and rover telemetry are compact summaries. Capture, phone, media and management remain separate.
2. Members with device node access can drive and update rover lights and display without voiceprint verification. Patrol and camera streaming/privacy remain owner-only. Host writes must match the calling session and its sole active, eligible user turn on every enqueue attempt. `ROVER_ACTIVE_TURN_REQUIRED` means do not retry. Local readonly permits bounded steps; `chiefReadonly`, `no_tools` and callback turns cannot issue writes. Stop, dock and diagnostics require node access but no active turn. Rover `dock` means stop, not autonomous docking.
3. Prefer ≤0.25 m/s. Agent limits: ±0.5 m/s, ±2 rad/s, 50–5000 ms duration, 50–500 ms watchdog, fresh battery ≥15%. Voice/StackChan/readonly rejects steps beyond ±0.25 m/s, ±1.2 rad/s or 1500 ms. Arm stop before each write for at most the remaining duration or watchdog, whichever is shorter. Only a timely ACK can schedule a renewal. `effectiveDurationMs` reports the planned total, not measured travel.
4. HTTP 202 only queues. Wait for a matching adapter result. Failure or timeout locks that rover for the turn: honor `doNotRetry`, issue `stop` and verify with `get_diagnostics`. Stop bypasses the runner queue, interrupts pending drive waits and removes queued motion. Hub drive TTL is 10 s. Polling and network delays mean remote stop is not an instantaneous mechanical interlock.
5. Validate the entire 1–4 step plan (≤6000 ms) before sending numeric commands. Bind all steps to one device. Web holds request only one 500 ms slice per pulse, so a lost browser cannot trigger local renewal.

## Rejected / deferred

No retries of unconfirmed motion, open-ended keepalives, patrol tool, SDK-specific authorization, ROS dependency or firmware changes. A local software timer is not an independently verified MCU failsafe.

Offline gates: `node --test adapters/copilot-worker/test/device-command.test.mjs adapters/dsh-plugin/test/device-command.test.mjs adapters/rover-device/test/rover-device.test.mjs api/test/device-phone.test.js api/test/device-command-trace.test.js web/rover-workspace.test.mjs` and `npm run verify:fast -- --browser=auto`.

Post-deploy `live_e2e` (authorized stationary rig only, wheels raised, local power cutoff attended): verify IDs and battery, confirm stop, check a rejected over-limit request queues nothing. On each runner test one low-speed short pulse, observe watchdog stop, verify receipt duration and stationary telemetry. Cut power on uncertainty. Do not test on production hardware.

# Rover tools: physical safety boundary

verified_at: 2027-01-01

recheck_trigger: device heartbeat cadence, drive limits, approval policy, or runner registration changes

related_assets: `adapters/shared/bridge/rover-tools.mjs`, `api/src/lib/deviceCapabilities.js`, `adapters/rover-device/src/index.mjs`, `adapters/shared/test/roverParity.mjs`

## References and gap

- [MCP tools, 2025-11-25](https://modelcontextprotocol.io/specification/2025-11-25/server/tools): expose capabilities explicitly and allow a human to deny invocation. SDK custom tools can skip native permission prompts; classification alone does not request approval.
- [ROS 2 diff_drive_controller, rolling](https://control.ros.org/rolling/doc/ros2_controllers/diff_drive_controller/doc/userdoc.html): distinguish linear and angular velocity, bound commands and stop on timeout. The existing rover adapter reported the watchdog but previously scheduled a stop only after acknowledgement and for the requested duration.

## Adopted

1. Both runners consume the same session-bound tools. Readonly, voice and non-owner sessions receive only `rover_status` and `rover_stop`. The separate StackChan LED tool cannot target a rover.
2. Read fresh `diagnostics.hardwareHealth`; do not return raw diagnostics or transport errors. Require a unique online `mobile_robot` or an explicit accessible ID. Fail closed on missing or insufficient battery.
3. Require explicit velocity, prefer ≤0.25 m/s, enforce ±0.5 m/s, ±2 rad/s, 50–5000 ms duration, 50–500 ms watchdog and ≥15% battery for agents. Owner `hitl` and `autopilot` motion require one Web approval each, followed by a fresh target and battery check.
4. Stop preempts the turn's approval and queued drives. A Hub 202 is not proof of execution. Unconfirmed motion locks that target against further drive attempts for the turn; stop and verify status. The Hub drops pending motion on stop and expires drive after 5 s (normal polling interval: 3 s).
5. The device requests a local stop after the shorter of duration and watchdog, even with a stalled acknowledgement. Polling and network latency mean a remote stop is not an instantaneous mechanical interlock.

## Rejected / deferred

No automatic drive retries, keepalive movement, patrol tool, SDK-specific authorization, ROS dependency or firmware changes. A local software timer is not an independently verified MCU failsafe.

Offline gates: `node --test adapters/copilot-worker/test/rover-tools.test.mjs adapters/dsh-plugin/test/rover-tools.test.mjs adapters/copilot-worker/test/l3-approval-hook.test.mjs adapters/rover-device/test/rover-device.test.mjs api/test/device-phone.test.js` and `npm run verify:fast`.

Post-deploy `live_e2e` (authorized stationary test rig only, 60 s per runner): compare heartbeat fields, verify voice tool isolation, reject a drive and observe no queued motion, then confirm a stop receipt. Do not move production hardware.

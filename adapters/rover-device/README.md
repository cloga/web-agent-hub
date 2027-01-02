# Waveshare WAVE ROVER Adapter (`rover-device`)

Bridges a LAN-connected Waveshare WAVE ROVER (ESP32 4WD chassis) to Web Agent Hub as a `kind: "mobile_robot"` edge device.

## Safety & Privacy Guarantees

- **LAN only**: set `ROVER_BASE_URL` explicitly to the chassis HTTP address (private IPv4 or loopback). No redirects, Wi-Fi credential reads or chassis addresses in command logs.
- **Motion**: `ROVER_DRIVE_PROTOCOL=t1` (default) mixes linear and angular input into left/right commands limited to ±0.5. `ROVER_INVERT_TURN=1` reverses steering (default `0`). `t13` is for legacy velocity control. The separate local vision loop retains its T:13 calibration. Stop always sends T:1 with both wheels zero.
- **Watchdog**: require fresh telemetry and at least 15% battery. A 50–5000 ms drive renews locally. Each slice arms stop **before** sending motion, for at most the remaining duration or the 50–500 ms watchdog, whichever is shorter. A slip, failure or shutdown requests stop. The first ACK reports planned `effectiveDurationMs`, not proof of physical completion. A network stop is not a physical interlock.
- **Headlights**: `set_led` accepts `brightness` or per-channel `io4`/`io5` (integer 0–255); legacy RGB maps to PWM. HTTP 200 confirms the T:132 request, **not** illumination. Check for a connected 12 V lamp; IO4 may be empty and IO5 may serve an optional gimbal light.
- **Mounted camera**: Optionally set `ROVER_MOUNTED_CAMERA_ID=<camera-device-id>` to report `mountedCameraId` in Hub heartbeats so StackChan casting and voice queries targeting the rover automatically resolve its mounted camera.
- **Delivery**: Node 22 native WebSocket wakeups default on (`ROVER_PUBSUB_WAKEUP=false` disables). Heartbeat polling continues every 1000 ms (`ROVER_POLL_INTERVAL_MS`, minimum 250), at most 300 ms apart for 5 s after work, excluding request time. Results flush immediately. Hub commands arrive only by authenticated heartbeat. Logs correlate receipt and outcome by command ID, not payload or transport details.

## Local StackChan control

The optional Bearer API listens only on `127.0.0.1:18794` (`ROVER_LOCAL_CONTROL_HOST` / `ROVER_LOCAL_CONTROL_PORT`). Ports 18792 and 18793 are reserved. Without a dedicated nonblank, whitespace-free `ROVER_LOCAL_CONTROL_TOKEN` distinct from `HUB_HOST_TOKEN`, no listener starts. Never forward the port. Hub active-turn checks remain unchanged.

- `GET /local/rover/health` gives cached reachability, motion, battery, yaw and calibration.
- `POST /local/rover/command` takes JSON up to 4096 bytes: `{action, payload}` for `stop`, `get_diagnostics`, `set_led` or `drive`. Drive requires `velocity` (±0.25 m/s), `angularVelocity` (±1.2 rad/s), `durationMs` (50–1500), `watchdogTimeoutMs` (50–500), `minBatteryPct` (15–100). Add `waitForCompletion: true` to wait at most duration + 700 ms. Stop and replacement interrupt the wait immediately, so end yaw may still be unavailable.
- For the [LAN console](../stackchan-gateway/README.md#lan-rover-console), `payload.stream: true` requires a non-waited drive. Only the first frame ramps up. Acknowledged, uninterrupted frames can change speed or direction without restarting the ramp. No frame extends itself beyond the shorter of its duration and watchdog (500 ms maximum). Release and expiry cut both wheels to zero immediately. `data.chassisRttMs` times the first drive write or explicit stop, not physical motion.
- Set `ROVER_LAN_URL=http://<private-gateway-ip>:18790` in the rover service, **not** the chassis URL. With local control configured, the adapter advertises this origin for the Hub launcher. Rerunning the rover installer after gateway pairing fills an unset URL from a matching loopback endpoint and dedicated token. Update it if the gateway address changes.
- Waited drives report `interrupted: true` on failure. `ROVER_CANCELLED` means preemption, not a failed write. Chassis errors retain `ROVER_HTTP_ERROR` or `ROVER_UNREACHABLE`; a write still unacknowledged at its deadline reports `ROVER_LATE_ACK`, and other expired waits report `ROVER_TIMEOUT`. Never retry motion automatically.
- Drives ≥240 ms ramp both axes over up to 180 ms at each edge. Emergency stop never ramps. `get_diagnostics.lastMotion` reports executed command time and interruption. For waited drives the signed shortest yaw change comes only from pre/post T:130 `y` (null when unavailable). **No wheel encoders**: distance estimates integrate commanded speed, not physical displacement. Tune `ROVER_LINEAR_CALIBRATION_SCALE` (1.0, range 0.2–3) against a measured run; `ROVER_YAW_DEG_PER_RAD_SEC` (57.3, range 15–180) plans turns only, never replaces the IMU.

## Quick Install (Ubuntu `systemd --user`)

```bash
bash adapters/rover-device/scripts/install-ubuntu-systemd.sh
```

The first run creates a private template. Fill the Hub and LAN settings before rerunning. Migration adds missing local settings, repairs unsafe bindings or tokens, and preserves existing calibration. Run the StackChan installer afterwards on the same machine; restart the services to apply changes. Remove an old `3000` poll override to use the new default.

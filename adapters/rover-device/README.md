# Waveshare WAVE ROVER Adapter (`rover-device`)

Bridges a LAN-connected Waveshare WAVE ROVER (ESP32 4WD chassis) to Web Agent Hub as a `kind: "mobile_robot"` edge device.

## Safety & Privacy Guarantees

- **LAN only**: set `ROVER_BASE_URL` explicitly to the chassis HTTP address (private IPv4 or loopback). No redirects, Wi-Fi credential reads or chassis addresses in command logs.
- **Motion**: `ROVER_DRIVE_PROTOCOL=t1` (default) mixes linear and angular input into left/right commands limited to ±0.5. `ROVER_INVERT_TURN=1` reverses steering (default `0`). `t13` is for legacy velocity control. The separate local vision loop retains its T:13 calibration. Stop always sends T:1 with both wheels zero.
- **Watchdog**: require fresh telemetry and at least 15% battery. A 50–5000 ms drive renews locally. Each slice arms stop **before** sending motion, for at most the remaining duration or the 50–500 ms watchdog, whichever is shorter. A slip, failure or shutdown requests stop. The first ACK reports planned `effectiveDurationMs`, not proof of physical completion. A network stop is not a physical interlock.
- **Headlights**: `set_led` accepts `brightness` or per-channel `io4`/`io5` (integer 0–255); legacy RGB maps to PWM. HTTP 200 confirms the T:132 request, **not** illumination. Check for a connected 12 V lamp; IO4 may be empty and IO5 may serve an optional gimbal light.
- **Mounted camera**: Optionally set `ROVER_MOUNTED_CAMERA_ID=<camera-device-id>` to report `mountedCameraId` in Hub heartbeats so StackChan casting and voice queries targeting the rover automatically resolve its mounted camera.
- **Delivery**: Node 22 native WebSocket wakeups default on (`ROVER_PUBSUB_WAKEUP=false` disables). Heartbeat polling continues every 1000 ms (`ROVER_POLL_INTERVAL_MS`, minimum 250), at most 300 ms apart for 5 s after work, excluding request time. Results flush immediately. Only authenticated heartbeats deliver commands. Logs correlate receipt and outcome by command ID, not payload or transport details.

## Quick Install (Ubuntu `systemd --user`)

```bash
bash adapters/rover-device/scripts/install-ubuntu-systemd.sh
```

The first run creates a private template. Fill the Hub and LAN settings before rerunning. Existing environment files are not overwritten; remove an old `3000` poll override to use the new default.

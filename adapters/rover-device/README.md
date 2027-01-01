# Waveshare WAVE ROVER Adapter (`rover-device`)

Bridges a LAN-connected Waveshare WAVE ROVER (ESP32 4WD chassis) to Web Agent Hub as a `kind: "mobile_robot"` edge device.

## Safety & Privacy Guarantees

- **Strict LAN SSRF Guard**: `ROVER_BASE_URL` only allows HTTP RFC1918 private IPv4 or loopback addresses.
- **No Wi-Fi Credential Reads**: Only invokes `T:130` (chassis/battery/IMU telemetry), `T:13` (velocity/angular drive), `T:1` (full stop), `T:132` (LED PWM), and `T:3` (OLED text). Never calls `T:405`.
- **Hard Motion Watchdog**: Every `drive` command enforces bounded velocity (`[-1, 1]`), angular velocity (`[-2, 2]`), low-battery floor (`minBatteryPct`), and an automatic local stop timer (`durationMs`, capped at `5000ms`) plus emergency stop on `SIGTERM`/`SIGINT`.

## Quick Install (Ubuntu `systemd --user`)

```bash
bash adapters/rover-device/scripts/install-ubuntu-systemd.sh
```

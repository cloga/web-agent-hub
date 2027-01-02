# Web Agent Hub Camera Device Adapter

Zero-dependency, privacy-first camera adapter for Web Agent Hub. Connects USB UVC cameras (such as SJCAM in **PC Camera** mode), built-in laptop webcams, or RTSP IP cameras to the Hub Device Control Plane.

## Privacy-First Design

- **Off by default**: No listener or background capture until an explicit stream start. Streaming never uploads frames to the Hub.
- **On-demand photos**: `capture_photo` is the only upload trigger. With streaming off, the adapter uses the original `ffmpeg` single-shot path (`execFile`, never a shell). `maxFrames` defaults to 1 and is clamped to 1–3; a burst has 500ms gaps and uploads all frames as `attachments` with `frameCount`. An optional prompt posts one turn with all uploaded frames.
- **Chat echo**: `device_take_photo` reuses the uploaded JPEG in the active assistant reply. A capture that already posted a separate image-bearing prompt is not echoed again. As of 2026-12-31, the camera agent sends command results in batches of at most eight per heartbeat, retrying unacknowledged results.

## Prerequisites

- **Node.js >= 22.1**
- **`ffmpeg`** installed and available on `PATH`
  - Ubuntu/Debian: `sudo apt-get update && sudo apt-get install -y ffmpeg`
  - macOS: `brew install ffmpeg`
  - Windows: `winget install Gyan.FFmpeg`

## Hardware Setup

### 1. SJCAM Action Camera (USB UVC / "PC Camera" Mode)

1. Connect the SJCAM to your Ubuntu or laptop host via USB cable.
2. On the camera screen, select **PC Camera** (UVC webcam mode) instead of Mass Storage.
3. Verify the Linux V4L2 device node:
   ```bash
   ls -l /dev/video*
   # Optional: list device names (install v4l-utils if needed)
   v4l2-ctl --list-devices
   ```
   If the laptop already has a built-in webcam on `/dev/video0`, the USB SJCAM typically appears as `/dev/video2`.
4. Ensure your Linux user belongs to the `video` group:
   ```bash
   sudo usermod -aG video "$USER"
   ```

### 2. Built-in Laptop Webcam

- **Linux (V4L2)**: Default `CAMERA_SOURCE=/dev/video0` (only `/dev/video<N>` paths are accepted).
- **Windows (DirectShow)**: List camera names with `ffmpeg -list_devices true -f dshow -i dummy`, then set e.g. `CAMERA_SOURCE="Integrated Camera"` or `CAMERA_SOURCE="SJCAM"`.
- **macOS (AVFoundation)**: List device indices with `ffmpeg -f avfoundation -list_devices true -i ""`, then set e.g. `CAMERA_SOURCE=0`.
- **RTSP IP Camera**: Set `CAMERA_SOURCE="rtsp://camera.local:554/stream1"` (only `rtsp://` and `rtsps://` schemes are allowed; standard multi-parameter query strings such as `?username=...&password=...` are supported, and credentials/queries are redacted from error messages).

## Quick Install on Ubuntu (`systemd --user`)

```bash
bash adapters/camera-device/scripts/install-ubuntu-systemd.sh
```

The installer is idempotent, auto-detects `HUB_URL` and `HUB_HOST_TOKEN` from `~/.web-agent-hub/` or an existing `copilot-worker` systemd unit (without printing tokens), writes `~/.web-agent-hub/camera-device.env` (`chmod 600`), and enables `camera-device.service`.

For another source such as [Hub Camera for Android](../../docs/android-camera-app.md), pass `--instance phone --stream-port 18793`. This selects `camera-device-phone.env`, `camera-device-phone.service`, a separate stream token and a default device ID ending in `-phone`. Use a unique port for each simultaneous MJPEG listener; this is **not** the phone's RTSP port. Reuse the same slug on reinstall.

It generates a dedicated stream token if missing or shared with the Hub, preserves `CAMERA_STREAM_*` on reinstall and leaves streaming off by default. For same-host casting, run this installer before the [StackChan gateway installer](../stackchan-gateway/README.md#ubuntu-systemd---user-deployment-foolproof-one-command-installer). Already running services need a restart when idle to load changed environment files.

Override defaults as needed:

```bash
bash adapters/camera-device/scripts/install-ubuntu-systemd.sh \
  --source /dev/video2 \
  --display-name "SJCAM Desk" \
  --resolution 1280x720
```

## Manual Run

```bash
HUB_URL="https://your-hub.example.com" \
HUB_HOST_TOKEN="<host-token>" \
CAMERA_SOURCE="/dev/video0" \
CAMERA_DISPLAY_NAME="Laptop Webcam" \
node adapters/camera-device/src/index.mjs
```

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `HUB_URL` | *(required)* | Web Agent Hub base URL |
| `HUB_HOST_TOKEN` | *(required)* | Host authentication token sent via `X-Hub-Host-Token` |
| `CAMERA_DEVICE_ID` | `camera-<hostname>` | Unique device ID registered in Hub |
| `CAMERA_DISPLAY_NAME` | `USB Camera` | Friendly name shown in Hub Devices UI |
| `CAMERA_SOURCE` | Platform default (`/dev/video0` on Linux, `0` on macOS) | V4L2 path, DirectShow name, AVFoundation index, or `rtsp://` URL |
| `CAMERA_RESOLUTION` | `1280x720` | Capture resolution (`<width>x<height>`) |
| `CAMERA_WARMUP_FRAMES` | `8` for local Linux V4L2, `0` otherwise | Discard 0–60 frames during an on-demand capture before uploading the single JPEG; set `0` to disable. |
| `CAMERA_DEFAULT_SESSION_ID` | *(empty)* | Optional initial Hub session ID (can be changed remotely via `bind_session`) |
| `CAMERA_POLL_INTERVAL_MS` | `5000` | Heartbeat & command poll interval in milliseconds (minimum `1000`) |
| `CAMERA_STREAM_ENABLED` | `false` | Start continuous capture at process startup (`true` or `1`). A Hub start command also works with this off. |
| `CAMERA_STREAM_HOST` | `127.0.0.1` | Loopback, `localhost` (pinned to IPv4 loopback), or one literal RFC1918 IPv4 interface. Wildcards, DNS names and public addresses are rejected. |
| `CAMERA_STREAM_PORT` | `18792` | TCP port, 1–65535. |
| `CAMERA_STREAM_FPS` | `5` | Integer, clamped to 1–15. |
| `CAMERA_STREAM_RESOLUTION` | `640x360` | Stream dimensions in pixels, each 10–4096. Use a size supported by your camera. |
| `CAMERA_STREAM_TOKEN` | Generated by Ubuntu installer | Manual runs fall back to `HUB_HOST_TOKEN` if unset. Use a dedicated Bearer token; never share the Hub host token with viewers. |
| `CAMERA_PTZ_URL` | *(empty — disabled)* | Optional local ONVIF PTZ SOAP endpoint (e.g. `http://192.168.31.210/onvif/Ptz`). Restricted to localhost/private IPv4 with no redirects or embedded credentials; enables `ptz_control` advertising. |
| `CAMERA_PTZ_PROFILE_TOKEN` | `profile_0` | Optional ONVIF Media/PTZ profile token. |
| `CAMERA_PTZ_USERNAME` / `CAMERA_PTZ_PASSWORD` | *(empty)* | Optional ONVIF WS-Security PasswordDigest credentials. |
| `CAMERA_PTZ_INVERT_PAN` / `CAMERA_PTZ_INVERT_TILT` | `false` | Optional axis inversion flags (`true` / `1`) for inverted mounts. |
| `CAMERA_PUBSUB_WAKEUP` | `true` | Listen for Hub `device.command.pending` hints over Web PubSub for low-latency PTZ/photo dispatch (falls back to polling automatically). |

## Local preview and privacy

Keep the loopback default whenever possible. HTTP **does not encrypt** video or credentials. For LAN use, set a separate high-entropy token in a protected environment file, select a trusted private interface and restrict access with a firewall. Do not forward this port to the Internet. There is no cloud proxy or automatic discovery.

Send these commands through the existing Hub device command endpoint for the camera:

```json
{"action":"stream_control","payload":{"action":"start","fps":5,"resolution":"640x360"}}
{"action":"stream_control","payload":{"action":"status"}}
{"action":"stream_control","payload":{"action":"stop"}}
{"action":"privacy_mode","payload":{"enabled":true}}
```

`start` explicitly keeps one FFmpeg process running even without viewers. The optional overrides apply to that process; stop before changing settings. `status` reports only stream state, not the source, address, token or session ID. `stop` releases the camera for on-demand photos. On receipt of `privacy_mode` with `enabled: true`, the adapter disconnects viewers, clears frame buffers, terminates FFmpeg and rejects photos and starts. `enabled: false` permits future commands but does not restart capture. Privacy is process-local: leave automatic startup off to avoid capture after a restart.

All three GET endpoints require a Bearer header. Query strings are rejected. If supplied, `X-Hub-Session-Id` must match the bound session. Changing the binding disconnects existing viewers. With the dedicated token already set in the caller's environment, replace `<lan-host>` with the selected address (use `127.0.0.1` locally):

```bash
base='http://<lan-host>:18792'
curl -fsS -H "Authorization: Bearer $CAMERA_STREAM_TOKEN" "$base/health"
curl -fsS -H "Authorization: Bearer $CAMERA_STREAM_TOKEN" "$base/frame.jpg" -o frame.jpg
curl -fsS -H "Authorization: Bearer $CAMERA_STREAM_TOKEN" "$base/stream.mjpeg" | ffplay -f mpjpeg -
```

The multipart stream admits four viewers; an extra viewer receives `503`. Slow viewers skip intermediate frames. The adapter keeps only the latest complete JPEG (8 MiB maximum) and a bounded assembly buffer. During streaming, snapshots and `capture_photo` share that frame at stream resolution instead of opening the camera twice. Bursts sample distinct frames at least 500ms apart. Missing or stale frames (older than three seconds) fail the photo or return `503` rather than falling back to a second camera process.

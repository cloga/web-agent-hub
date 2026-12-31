# Web Agent Hub Camera Device Adapter

Zero-dependency, privacy-first camera adapter for Web Agent Hub. Connects USB UVC cameras (such as SJCAM in **PC Camera** mode), built-in laptop webcams, or RTSP IP cameras to the Hub Device Control Plane.

## Privacy-First Design

- **Zero background capture or streaming**: The adapter never captures, buffers, or uploads frames on a timer.
- **On-demand only**: JPEG frames are captured via `ffmpeg` (`execFile`, never a shell) **only** when the Hub delivers an explicit `capture_photo` remote command. `maxFrames` defaults to 1 and is clamped to 1–3; a burst has 500ms gaps between captures and uploads all frames as `attachments` with `frameCount`. An optional prompt posts one turn with all uploaded frames. There is no background burst or streaming.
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
- **RTSP IP Camera**: Set `CAMERA_SOURCE="rtsp://camera.local:554/stream1"` (only `rtsp://` and `rtsps://` schemes are allowed).

## Quick Install on Ubuntu (`systemd --user`)

```bash
bash adapters/camera-device/scripts/install-ubuntu-systemd.sh
```

The installer is idempotent, auto-detects `HUB_URL` and `HUB_HOST_TOKEN` from `~/.web-agent-hub/` or an existing `copilot-worker` systemd unit (without printing tokens), writes `~/.web-agent-hub/camera-device.env` (`chmod 600`), and enables `camera-device.service`.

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

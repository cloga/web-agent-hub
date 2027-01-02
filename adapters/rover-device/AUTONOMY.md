# Local first-person autonomy (Phase 1)

This is a standalone Node.js 22.1+ loop, not a Hub command, background service or
replacement for the overhead [vision loop](VISION_LOOP.md). No images, telemetry
or commands go to the cloud. Do not run multiple chassis writers.

## Offline first

From `adapters/rover-device`, with no camera, credentials or chassis:

```sh
node --test test/autonomy*.test.mjs
node src/autonomyCli.mjs --simulate straight 1
node src/autonomyCli.mjs --simulate turn -90
node src/autonomyCli.mjs --simulate lane 1
node src/autonomyCli.mjs --simulate avoid 1.3
node src/autonomyCli.mjs --replay straight 1 "$PRIVATE_REPLAY"
```

`straight`, `lane` and `avoid` take metres of **commanded travel** (up to 5 m),
not displacement or a guaranteed stopping point. There are no wheel encoders.
`turn` takes a relative IMU angle in degrees (absolute value 2-180, positive
left). A turn requires working yaw feedback. The simulator uses radians for
pose yaw, metres for coordinates, x forward and y left. `runSimulation` accepts
`initialPose`, `obstacles: [{ x, y, radius }]` and drive drift; `minClearance`
is measured from the simulated centre to the obstacle surface, not body clearance.

Replay a private JSON array of frames with relative `timestamp` in milliseconds
starting at zero, base64 `rgb` (320x180 RGB24) and optional
`telemetry: { batteryPct, imu: { yaw } }`. Missing telemetry uses the simulated
chassis. `replayFrames` takes decoded bytes. Neither path uses the live transport.
`replay_end` means input ended before the goal. Do not commit frame files.

## Operator boundaries

`--dry-run` instead of `--simulate` consumes the authenticated local MJPEG stream
using system FFmpeg, prints decisions and simulates telemetry without contacting
the chassis. Preview and simulation wrap synthetic IMU readings at +/-180 degrees;
external yaw is checked before computing shortest-arc changes.
Supply `CAMERA_STREAM_TOKEN` privately; `CAMERA_STREAM_PORT` defaults
to 18792. The first cached frame is discarded. Age starts at local receipt,
not capture. The controller checks image quality and repeated content even
while a pulse is in flight.

Start with a stable forward-facing camera and **clear floor in the bottom
reference patch**. `sampleFloor` can instead supply a known clear `config.floorModel`.
Check the floor, light, tape polarity (`dark` by default, `light` via config),
yaw and steering signs in preview. The lower image bands are heuristics, not
metric depth. Lane tracking needs the near band and at least one of mid or far.
With two bands it slows down and still excludes the tracked tape from floor
calibration and obstacle detection. Similar colours, small or transparent objects, drops, motion and
occlusion can defeat monocular detection. Near blockage latches a stop; mid
blockage also stops except in `avoid`, which can pivot toward a clear sector,
pass diagonally at up to 0.08 m/s and restore heading. It does not return to
the original line or guarantee a safe path.

Only explicit `--run` enables the chassis. Never enable it without on-site
supervision, an isolated flat test area, independent physical power cut and
verified chassis-side loss-of-link braking within 500 ms. First validate with
wheels suspended. Keep `ROVER_BASE_URL` and a dedicated `ROVER_STOP_TOKEN`
distinct from camera credentials in the protected local environment.
Stop with SIGINT, SIGTERM or a bearer-authenticated `POST /stop` on IPv4
loopback (`ROVER_STOP_PORT`, default 18793). HTTP 202 means accepted only.

Each drive requires fresh T:130 telemetry (start at 25% or above, soft stop
below 20%, emergency below 15%). The CLI caps T:13 at 0.15 m/s and 0.8 rad/s,
arms an independent 100 ms stop before dispatch and reserves 40 ms of the
450 ms frame deadline for stopping. Runs end after at most 120 seconds.
Every terminal path sends redundant T:1 zeroes in live mode. `stopConfirmed`
is the final HTTP acknowledgement, **not proof of wheel stop**; it is `null`
in preview and simulated in replay. Host stalls, sleep or network failure
can prevent timely braking. Physically cut power if stopping is uncertain.
No reconnect or automatic restart: inspect the fault and repeat preview first.

# StackChan Gateway

Zero-dependency Node.js gateway bridging **StackChan** (xiaozhi-esp32 v2 JSON + StackChan binary frame protocol) to **Web Agent Hub**, with continuous camera ring-buffer sampling, zero-secret Hub Speech Broker (or local Azure Speech) STT/TTS, dynamic session switching, and a stdio MCP server.

## Architecture

```
StackChan Robot (Wi-Fi)
  ├── WS /ws or /stackChan/ws (RFC 6455, Bearer/?token auth)
  │     ├── JSON: hello, listen(start/stop), abort, session(bind), stt, tts, llm(emotion)
  │     └── Binary: 0x01 OPUS, 0x02 JPEG, 0x03 AVATAR, 0x04 MOTION, 0x05/0x06 CAMERA, 0x10/0x11 PING/PONG, 0x1A PHOTO
  ▼
stackchan-gateway (single http.Server)
  ├── Vision Ring Buffer (JPEG retention, L1 change detection, uniform keyframe sampling)
  ├── Session Router (dynamic active session, aliases, voice commands, atomic state file)
  ├── Speech Provider (Hub Speech Broker /api/speech/*, local Azure Speech REST, or mock)
  ├── Spoken Filter (strips Markdown/code/URLs into concise spoken sentences)
  ├── Hub Client (uploads keyframes, sends turns, polls replies, barge-in stop)
  └── HTTP Control API (/health, /control/*) ◄── CLI --mcp (stdio JSON-RPC 2.0 MCP server)
```

## Zero-Secret Edge Speech (`provider=hub`)

Instead of provisioning Azure or Volcengine API keys on edge hosts, set `STACKCHAN_SPEECH_PROVIDER=hub` (or omit `STACKCHAN_SPEECH_PROVIDER` and `AZURE_SPEECH_KEY` when `HUB_URL` is configured — the gateway automatically selects `hub`).

- Authenticates using existing Hub credentials (`HUB_HOST_TOKEN` via `X-Hub-Host-Token`, `HUB_AUTH_HEADER` via `Authorization`, or session cookie).
- Routes STT, TTS, and short-lived token issuance through Hub's centralized broker endpoints:
  - `POST /api/speech/stt` — Speech-to-text across Hub-configured providers (Azure + Volcengine).
  - `POST /api/speech/tts` — Text-to-speech returning audio bytes and `X-Speech-Provider`.
  - `POST /api/speech/token` — Short-lived provider token issuance.
- Select the upstream broker backend with `STACKCHAN_HUB_SPEECH_PROVIDER` (`auto`, `azure`, or `volcengine`).
- Direct local Azure Speech (`STACKCHAN_SPEECH_PROVIDER=azure` with `AZURE_SPEECH_KEY` and `AZURE_SPEECH_REGION`) remains supported as an optional fallback.

## Dynamic Session Switching

Switch the robot's target Hub session at any time without restarting the service:

1. **HTTP Control API**:
   ```bash
   curl -X POST http://127.0.0.1:18790/control/session \
     -H "Authorization: Bearer $STACKCHAN_CONTROL_TOKEN" \
     -H "Content-Type: application/json" \
     -d '{"sessionId":"s_abc123","alias":"work"}'
   ```
   Register aliases via `POST /control/aliases` with `{"alias":"chief","sessionId":"s_chief"}`.

2. **MCP Tool (`robot.bind_session`)**:
   ```json
   {"name":"robot.bind_session","arguments":{"sessionId":"s_abc123","alias":"work"}}
   ```

3. **Voice Commands** (intercepted locally, never forwarded to Hub):
   - Chinese: `切换到会话 s_abc123`, `切换到 chief`, `回到默认会话`
   - English: `switch session to s_abc123`, `switch to chief`, `switch to default`

4. **Device JSON Frame**:
   `{"type":"session","action":"bind","session_id":"s_abc123","alias":"work"}`

## Configuration (Environment Variables)

| Variable | Default | Description |
| --- | --- | --- |
| `STACKCHAN_HOST` | `127.0.0.1` | Bind address (`0.0.0.0` for LAN devices) |
| `STACKCHAN_PORT` | `18790` | HTTP + WebSocket port |
| `STACKCHAN_DEVICE_TOKEN` | `""` | Shared secret for WS `/ws` (`Bearer` or `?token=`) |
| `STACKCHAN_CONTROL_TOKEN` | `""` | Secret for `/control/*`; if unset, loopback-only (non-loopback returns `403`) |
| `STACKCHAN_CONTROL_URL` | `http://127.0.0.1:18790` | Control base URL used by `--mcp` mode |
| `STACKCHAN_DEFAULT_SESSION_ID` | `""` | Optional initial Hub session ID |
| `STACKCHAN_SESSION_ALIASES` | `{}` | JSON map of alias -> sessionId |
| `STACKCHAN_SESSION_STATE_FILE` | `~/.web-agent-hub/stackchan-session.json` | Persisted active session & aliases |
| `STACKCHAN_MEDIA_DIR` | `""` | Optional local directory served via authenticated `/stage/media/<filename>` |
| `STACKCHAN_SPEECH_PROVIDER` | `hub` (when `HUB_URL` set & no `AZURE_SPEECH_KEY`), else `azure` | `hub` (zero-secret edge), `azure` (local fallback), or `mock` |
| `STACKCHAN_HUB_SPEECH_PROVIDER` | `auto` | Upstream Hub Speech Broker provider (`auto`, `azure`, `volcengine`) |
| `AZURE_SPEECH_KEY` / `AZURE_SPEECH_REGION` | `""` | Optional local Azure Speech key & region (only for `provider=azure`) |
| `AZURE_SPEECH_VOICE` / `AZURE_SPEECH_LANGUAGE` | `zh-CN-XiaoxiaoNeural` / `zh-CN` | TTS voice & STT language |
| `HUB_URL` / `HUB_AUTH_HEADER` / `HUB_HOST_TOKEN` | `""` | Web Agent Hub API endpoint & credentials |

## Video Ring Buffer

- Incoming `0x02 JPEG` frames are stored in an in-memory ring buffer (default: 30s retention, max 60 frames, max 4 MB).
- On `listen:start`, the gateway sends `0x05 ON_CAMERA` to collect companion frames while the user speaks, and `0x06 OFF_CAMERA` on `listen:stop`.
- Up to 4 uniformly sampled keyframes are uploaded to the bound Hub session alongside each voice turn.
- `POST /control/photo` and `robot.capture_photo` sample recent frames (or trigger `0x1A AIMED_TAKE_PHOTO` if empty) and accept an optional per-call `sessionId` override.

## Werewolf Game Mode

Bind StackChan to an active Web Agent Hub Werewolf game so the robot acts as a physical tabletop narrator and voice interface:

- **Multi-voice TTS**: Narrates moderator announcements and per-seat speeches by reusing Hub `POST /api/games/{gameId}/tts` audio (with automatic fallback to local Azure Speech TTS when unavailable).
- **Seat pan-angle turning**: Sends `CONTROL_MOTION` `{ pan }` before each seat speaks so StackChan physically turns toward the speaking seat.
- **Anti-spoiler public-only narration**: Only public-channel timeline entries are spoken; private channels (e.g., `wolf_private`, `seer_private`) are never narrated aloud.
- **Voice-driven human player turns**: When `isHumanTurn` is true, voice transcripts are intercepted and routed directly to `POST /api/games/{gameId}/human-action` (`vote`, `speak`, `witch_action`, `hunter_shoot`) instead of the normal chat session. Say `退出狼人杀` at any time to unbind and return to normal chat mode.

**HTTP Control API**:
- `GET /control/werewolf` — Inspect current Werewolf binding state (`active`, `gameId`, `phase`, `round`, `isHumanTurn`, `mySeatId`, `spokenCount`).
- `POST /control/werewolf/bind` — Bind a game (`{"gameId":"game_xxx","autoStep":true,"seedExisting":true,"preferHubTts":true}`).
- `POST /control/werewolf/unbind` — Unbind and stop polling.
- `POST /control/werewolf/step` — Manually advance one AI turn.

**MCP Tools**: `robot.bind_werewolf`, `robot.unbind_werewolf`.

## Companion Stage (Secondary Display)

Open `http://<host>:18790/stage` on a tablet, phone, or monitor to pair StackChan with a live companion display synced over `WS /stage/ws` (authenticated via `Bearer` or `?token=` matching `STACKCHAN_CONTROL_TOKEN` or `STACKCHAN_DEVICE_TOKEN`, or loopback-only when unset).

- **4 Views**:
  1. **Werewolf Roundtable**: Live seat status, active speaker highlight, phase/round indicator, and optional tap-to-act buttons during human turns.
  2. **Video / Image / Text**: Push remote or local media (`STACKCHAN_MEDIA_DIR` served via authenticated `GET /stage/media/<filename>`) and captions to the screen.
  3. **Live Subtitle**: Automatically mirrors StackChan speech and Werewolf public narration.
  4. **Idle**: Clean standby screen showing connection and active session status.
- **HTTP Control API**:
  - `GET /control/stage` — Current companion stage state.
  - `POST /control/stage/show` — Display content (`{"kind":"video|image|markdown|subtitle|idle","url":"...","title":"...","text":"...","autoplay":true,"muted":false}`).
  - `POST /control/stage/control` — Control playback/state (`{"action":"pause|resume|mute|unmute|clear"}`).
- **MCP Tools**: `robot.stage_show`, `robot.stage_control`.
- **Voice Commands** (intercepted locally, never forwarded to Hub): `暂停视频`, `继续播放`, `关闭视频`.

## MCP Tools (`npm run mcp` / `node src/index.mjs --mcp`)

| Tool | Description |
| --- | --- |
| `robot.get_status` | Connected devices, active session, aliases, vision buffer stats, speech status, werewolf & stage state |
| `robot.bind_session` | Bind/switch target Hub session (`sessionId`, optional `alias`) |
| `robot.speak` | Proactively speak text on connected device(s) (`text`, `emotion`, `style`, `deviceId`) |
| `robot.capture_photo` | Sample/trigger camera frames and optionally upload/send turn (`seconds`, `maxFrames`, `sessionId`, `uploadToHub`, `prompt`) |
| `robot.emote_move` | Update avatar emotion and pan/tilt servos (`emotion`, `pan`, `tilt`, `deviceId`) |
| `robot.bind_werewolf` | Bind to a Hub Werewolf game (`gameId`, optional `autoStep`, `seedExisting`, `preferHubTts`) |
| `robot.unbind_werewolf` | Unbind from the active Werewolf game and stop polling |
| `robot.stage_show` | Show video, image, markdown, subtitle, or idle view on the companion stage (`kind`, optional `url`, `title`, `text`, `autoplay`, `muted`) |
| `robot.stage_control` | Control companion stage playback/state (`action`: `pause`, `resume`, `mute`, `unmute`, `clear`) |

## Ubuntu `systemd --user` Deployment (e.g. `dell-7400`)

```bash
bash adapters/stackchan-gateway/scripts/install-ubuntu-systemd.sh
```

Edit `~/.web-agent-hub/stackchan-gateway.env` (`chmod 600`), then restart:

```bash
systemctl --user restart stackchan-gateway.service
sudo loginctl enable-linger "$USER"
```

## Testing

```bash
npm run test:stackchan
```

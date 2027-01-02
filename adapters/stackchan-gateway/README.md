# StackChan Gateway

Zero-dependency Node.js gateway bridging **StackChan** (xiaozhi-esp32 v2 JSON + StackChan binary frame protocol) to **Web Agent Hub**, with continuous camera ring-buffer sampling, zero-secret Hub Speech Broker (or local Azure Speech) STT/TTS, dynamic session switching, and a stdio MCP server.

## Local rover voice control

Install [rover-device](../rover-device/README.md) first, then rerun the Ubuntu gateway installer. It imports only the dedicated `ROVER_LOCAL_CONTROL_TOKEN` and loopback endpoint (`STACKCHAN_ROVER_CONTROL_URL=http://127.0.0.1:18794` by default). Both env files are mode 600. Set the URL to `off` to opt out; unset or empty also disables the client at runtime. Never use `HUB_HOST_TOKEN` here.

Layer 1 handles explicit requests such as `小车停下`, `小车前进十厘米`, `小车右转三十度`, `小车慢一点`, `小车状态` and `小车开灯` without an LLM. Within 20 seconds on the same device, use `快一点`, `慢一点`, `后退` or `停一下`. Speed selects the next motion (slow/normal/fast); no movement is queued. Stop takes precedence over media. Each request sends at most one 1.5 s drive. Longer targets are capped and announced; distance is a calibrated estimate and angles are IMU measurements only. Unconfirmed motions are not retried.

## LAN rover console

With the same loopback client enabled, open `http://<private-gateway-ip>:18790/rover` directly or use the Hub rover card after setting [ROVER_LAN_URL](../rover-device/README.md#local-stackchan-control). Use only on a trusted private network: HTTP is unencrypted and any direct LAN peer can obtain its own one-use, peer-bound page credential. Do not expose or tunnel the service. The page uses only same-origin assets and `/rover/ws`. A new controller stops and replaces the previous one. Reload to obtain a fresh lease after 30 minutes.

Hold a direction or WASD/arrow key to send 350 ms slices every 120 ms; switch to step mode for a 180 ms move. Release, focus loss, disconnect and the independent 450 ms gateway deadman request immediate stop. Space or the red button always takes priority. On connection loss, check the chassis and use the Hub link; motion is never transferred or replayed. The launcher passes only the previous cloud RTT in the URL fragment for comparison. Command round trips include receipt delivery; the chassis time measures the hardware request alone.

## Voice tool latency

`fast` and `balanced` request `none` where supported (e.g. DeepSeek Flash) and the model minimum otherwise (e.g. `low` on Gemini 4 Neon). This mapping does not count as a retry or pin the turn. E2E telemetry prefers response evidence, then the applied configuration, over the preset. `auto` after a rejected setting means the adapter removed the override, not that thinking was disabled.

`STACKCHAN_VOICE_BG_HANDOFF_MS` defaults to 25000 ms from dispatch (5000–600000 ms). At that threshold, two tool calls or one still running qualify for background follow-up. A turn with no spoken reply started also qualifies after 45 seconds or 20 seconds past the threshold, whichever is later, even without tools. Setting `0` or `false`, requesting synchronous waiting, or starting reply playback prevents both early handoffs. A discarded draft does not count as speech. The gateway gives a short notice without stopping the Hub turn.

The gateway announces a brief result once when idle and out of passive/quiet mode. Preempted, deduplicated or disconnected attempts remain eligible until the ten-minute deadline; the Stage subtitle follows confirmed delivery. The full reply remains in web chat. Local E2E records mark `backgrounded` and `handoffReason` (`heavy_tools` for tool activity or `timeout` for silence and lease expiry). If a foreground turn fails with a runtime disposal, restart or reload message, the gateway asks the user to repeat the request instead of tracking a failed turn.

Prefer context over tools and batch independent reads in one step. Three calls is a soft target, not a permission grant. Both host adapters schedule overlapping Hub callbacks per turn (`HUB_READONLY_TOOL_CONCURRENCY`, default 4, range 1–8); they cannot parallelize callbacks withheld by an upstream SDK. Writes fence reads. Device lookup snapshots expire after 8 seconds or at turn end; Home Assistant state snapshots expire after 5 seconds. Writes invalidate both relevant snapshots.

Use `list_devices` for compact status (`includeDiagnostics: true` for details). Request just the relevant `device_get_diagnostics` sections, for example `["asr","e2e"]`; omitted sections return all, with 15 log lines and 8 recent turns by default. Narrow `smart_home_list` by `domain`, `query` and `limit`. `STACKCHAN_TOOL_CUE` opts into a single spoken transition on a tool start; handoffs and human decisions remain silent.

The Hub validates diagnostic sections and limits (60 logs, 30 recent samples maximum). RPC results exclude raw transcripts, speaker profiles and local paths. If the 24 KiB result budget is exceeded, `truncated` is set; request fewer sections or samples. Heartbeats and merged relay history retain per-tool timing metadata. A missing duration is distinct from a measured zero.

Set `STACKCHAN_TOOL_WAIT_CUE_MS=2500` for a delayed transition instead of an immediate cue. It defaults to off and does not require `STACKCHAN_TOOL_CUE`. Finishing the last non-silent tool cancels only this short transition. The `STACKCHAN_SLOW_PROGRESS_CUE_MS` fallback runs from the first non-silent tool start (30 seconds by default), even across fast calls and subsequent reply generation. With delayed transitions enabled, the first reply delta cancels both timers. At most one cue plays per turn. Set the Home Assistant client option `statesCacheTtlMs` to `0` to disable snapshot reuse.

Both hosts recognize `voiceTurn: true` even without a prompt prefix, or the StackChan voice prefix before host annotations. They redact secrets and retain the head and tail of long tool results within 12,000 characters (`WEB_AGENT_HUB_VOICE_TOOL_OUTPUT_MAX_CHARS`, `0` uses the regular host limit). A stricter host limit still applies. Non-voice turns retain the normal 64,000-character default.

Compare local metadata windows with `compareE2eTelemetryWindows(beforeEntries, afterEntries)` from `src/e2eTelemetry.mjs`. Deltas are after minus before. `failureRate` counts failed turns; `toolFailureRate` uses attributed calls. `toolWaitMs` falls back to summed tool durations, which may overlap; use TTFA percentiles for wall-clock impact.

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

### Static TTS audio cache

The gateway replays **final Opus packets**, not MP3/WAV input. A hit skips both synthesis and FFmpeg while retaining the usual device framing, pacing, subtitles and interruption checks. The [24 fixed phrases](src/staticPhrases.mjs) cover physical feedback, listen/standby, tool/thinking progress, network alerts and rover replies. Ordinary conversation keeps its live streaming path. Supplied audio is never cached. Only allowlisted text or a trusted internal `speakToDevice` call with `cacheable: true` can persist audio; HTTP callers cannot set that permission.

Activation, a negotiated device profile and successful voice/prosody changes schedule background warming. A cold profile can therefore incur up to 24 billable syntheses. MCP devices share the unscaled profile across hardware volume changes. Other clients use separate entries per software volume, including mute. Switching A → B → A reuses A until eviction or expiry. A corrupt pack is dropped and refilled on demand. During an outage the gateway only reads local alerts (otherwise LED/bubble); it never waits for cloud TTS to announce the outage.

| Environment | Default | Effect |
| --- | --- | --- |
| `STACKCHAN_TTS_CACHE` | `true` | **Rollback:** set `false`, `0` or `off` and restart the gateway. No reads, writes or warming; available online speech runs live. Existing packs are not deleted. |
| `STACKCHAN_TTS_CACHE_DIR` | `~/.web-agent-hub/stackchan-tts-cache` | Dedicated private directory only (POSIX `0700`, packs `0600`). Empty disables disk. Unavailable private storage falls back to memory. |
| `STACKCHAN_TTS_CACHE_MAX_MEM_ENTRIES` | `64` | LRU entry limit; also bounded to 4 MiB of framed audio. |
| `STACKCHAN_TTS_CACHE_MAX_DISK_ENTRIES` / `STACKCHAN_TTS_CACHE_MAX_DISK_BYTES` | `256` / `33554432` | Both disk limits apply; zero disables disk. |
| `STACKCHAN_TTS_CACHE_MAX_AGE_DAYS` | `30` | Age since creation, not last access; `0` disables expiry. |
| `STACKCHAN_TTS_PREWARM` / `STACKCHAN_TTS_PREWARM_CONCURRENCY` | `true` / `2` | Disable speculative synthesis without losing read-through caching, or tune the shared worker limit (1–4). |

`createTtsAudioCache()` exposes `getStats()` (counts only), `clear({ voice: '…' })` and `clear({ all: true })` on the cache instance. For an offline purge stop the gateway and clear the same directory with the cache enabled. Packs are private, **not encrypted**. They contain audible speech and hashed metadata, not transcripts or tokens. Legacy offline JSON files are neither read nor removed. See the [local benchmark](../../docs/research/2027-01-02-stackchan-tts-audio-cache.md).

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

## Voice Standby

Say `进入待机`, `先休息`, `保持安静`, or `standby`, with or without a wake-word prefix. The gateway briefly confirms, keeps the microphone and WebSocket open in continuous-listening modes, and skips background conversation. Say `你好小智` or `退出待机` to resume conversation. The homework break command `休息一下` remains separate.

Hardware sleep (`休眠`, `退下`, `晚安`, `息屏`) still closes the audio connection. `晚安` and `息屏` also turn off the screen. Gateway summary diagnostics report entries into active conversation, ambient listening, and passive listening, including a standby flag and the last 20 transitions.

## Feeding and playful voice interactions

Say `吃点东西`, `吃点饭`, `我饿了`, `饿了`, `吃饭`, `吃饭啦`, or `喂你吃饭` to open the five-food picker. For 20 seconds, say `辣条`, `面包`, `蛋糕`, `辣椒`, or `苦瓜` (also `给你吃苦瓜`), or tap a large on-device card. `取消`, `不吃了`, `算了`, timeout, or unrelated conversation clears the voice choice. Direct commands such as `喂你吃辣条`, `吃面包`, and `变小面包` skip the picker. The first three foods end in smiles/hearts/blush; chili and bitter melon end in a playful grimace/sweat, with matching short speech.

Other exact short commands: `喝点水 / 喝水 / 喝口水 / 我渴了 / 渴了`, `打个盹 / 假装睡觉 / 眯一会儿`, and `变个魔术 / 变魔术 / 变身 / 变魔法`. Pretend napping never sleeps or powers off hardware. `我们先吃饭` still enters passive listening; `晚安 / 去睡觉 / 休眠 / 退下 / 息屏` retain their power behavior. Normal questions such as `今天晚饭吃什么` go to the agent.

`miniGames.mjs` reuses the photo-pose playback generation and all its interruption/music/disconnect boundaries, including deferred firmware standby/listen rearm. Performances hold for about 5.6 seconds after the cue; expiry restores only the face, not LED or gaze. Canceling the picker restores idle/listening feedback and resumes continuous `auto`/`realtime` listening. Touch selection owns a fresh turn before aborting the guide, closes only the guide's audio epoch with `tts:stop`, and ignores stale continuous listen acknowledgments while the reaction is queued. The old guide's completion cannot drain the touch turn or close newer audio. The gateway release automatically includes both modules, with no semver bump. Layer-1 interactions are gateway-local and identical regardless of the bound DSH or Copilot compute adapter; neither runner needs a new seam.

Food-choice parsing is read-only. Choice state is cleared only by an accepted command/conversation after voiceprint and applicable passive/ambient filters, an explicit touch/interrupt, timeout, or disconnect. Voiceprint-rejected speech and ambient `DROP`/`DEFER`/passive filtering leave the choice available for the next authorized voice or touch.

The unified `patch-firmware-emotions.mjs` advertises the nine `game_*` emotions via MCP and uses only LVGL geometry/native decorators, with shared cleanup on transitions and destruction. Menu cards consume touch events instead of toggling chat. A `notifications/stackchan/mini_game` MCP notification accompanies immediate local selection/cancel so the gateway cancels its menu generation and speaks the selected reaction. Without a gateway, local touch animations still finish automatically. Known older firmware receives `happy`/`sad`/`curious`, a screen bubble, and companion subtitles instead of unsupported overlays; screen touch selection requires the new firmware. Unknown capability sets optimistically try the new emotions. Apply the V3 patch to pristine upstream sources (older applied patch versions fail explicitly); a second V3 run changes nothing. No firmware workflow or live host files are changed.

## Scenery postcards

Say `我现在来到了北京`, `我在上海外滩`, `带我去海边看风景` or `看看巴黎的风景`. `我在哪里` asks for a destination instead of locating you. Answer on the same robot within 20 seconds, or say `取消`, `不看了` or `算了`. Bare names outside that window, indoor status, weather queries and ordinary questions keep their usual routing.

`placeScenery.mjs` matches short commands locally for either compute adapter. No map, camera or image service is involved. The V6 native-emotions patch draws ten animated LVGL scenes in the bottom-right corner; unlisted destinations get a fairy-tale town and keep their spoken name. The postcard stays for seven seconds after speech unless another turn, music, an interruption or disconnection replaces it. Without the advertised emotion the gateway uses `happy`, a screen bubble and the stage subtitle.

## Birthday cake

Say `今天是妹妹的生日`, `小满今天过生日`, `祝小满生日快乐` or `开启生日模式`. Make a wish, then say `吹`, `呼` or `吹蜡烛`, or tap **吹** on the cake. The badge appears after 1.5 seconds. With no input the candles go out 12 seconds after the guide. The robot says a personalized wish, then holds the confetti for six seconds. Say `取消`, `退出生日模式` or `不玩了` while waiting to stop. A new command, conversation, music, interruption or disconnect ends the interaction.

This Layer 1 interaction runs locally for both compute adapters. The V8 native-emotions patch adds `birthday_cake_lit` and `birthday_cake_confetti`. A tap switches scenes locally and sends `notifications/stackchan/birthday_blow` over MCP for the spoken wish. Without the advertised scenes the gateway uses `happy`, a screen bubble and stage subtitles; voice and timeout still work. No microphone-based breath detection is involved.

## Configuration (Environment Variables)

| Variable | Default | Description |
| --- | --- | --- |
| `STACKCHAN_HOST` | `127.0.0.1` | Bind address (`0.0.0.0` for LAN devices) |
| `STACKCHAN_PORT` | `18790` | HTTP + WebSocket port |
| `STACKCHAN_DEVICE_TOKEN` | `""` | Shared secret for WS `/ws` (`Bearer` or `?token=`) |
| `STACKCHAN_CONTROL_TOKEN` | `""` | Secret for `/control/*`; if unset, loopback-only (non-loopback returns `403`) |
| `STACKCHAN_CONTROL_URL` | `http://127.0.0.1:18790` | Control base URL used by `--mcp` mode |
| `STACKCHAN_DEVICE_ID` | `stackchan-<hostname>` | Device identifier reported to Hub Device Control Plane |
| `STACKCHAN_DISPLAY_NAME` | `STACKCHAN_DEVICE_ID` | Human-friendly device display name in Hub |
| `STACKCHAN_LAN_URL` | `http://<bindHost>:<port>` | Advertised LAN base URL for Companion Stage & OTA |
| `STACKCHAN_DEFAULT_SESSION_ID` | `""` | Optional initial Hub session ID |
| `STACKCHAN_SESSION_ALIASES` | `{}` | JSON map of alias -> sessionId |
| `STACKCHAN_SESSION_STATE_FILE` | `~/.web-agent-hub/stackchan-session.json` | Persisted active session & aliases |
| `STACKCHAN_MEDIA_DIR` | `""` | Optional local directory served via authenticated `/stage/media/<filename>` |
| `STACKCHAN_PIPELINE_MODE` | `agent` | Voice pipeline mode for staged troubleshooting: `agent` (full Hub turn), `echo` (STT→TTS loopback, no Hub Agent), `stt_only` (STT only) |
| `STACKCHAN_VAD_SILENCE_MS` / `STACKCHAN_VAD_RMS_THRESHOLD` | `1100` / `180` | Server-side VAD base silence window (ms) and PCM16 RMS speech threshold for `mode: "auto"` (semantic endpointing dynamically adapts `700`ms short-complete / `2100`ms long or short-incomplete / `2700`ms monologue / `3300`ms long-incomplete, overridable via `STACKCHAN_VAD_*_SILENCE_MS`) |
| `STACKCHAN_PLAYBACK_TTS_RMS` / `STACKCHAN_PLAYBACK_MUSIC_RMS` | `760` / `580` | Playback-only PCM16 floors (`vad.playbackTtsRms` / `vad.playbackMusicRms`); clamped to 450–1600, never below twice the ordinary VAD threshold. |
| `STACKCHAN_VAD_MAX_UTTERANCE_MS` / `STACKCHAN_CONTINUATION_CAPTURE` | `60000` / `true` | Maximum single-utterance duration cap (ms) and pre-TTS continuation capture/merge when the user resumes speaking before StackChan starts replying |
| `STACKCHAN_PENDING_TURN_RECOVERY` / `STACKCHAN_PENDING_TURN_TTL_MS` | `true` / `120000` | Keep one gate-approved interrupted turn per device for 30000–300000 ms. At most one same-session attempt after reconnect, addressed or plain recall, or a dropped/silent thinking interruption. Resume complete unstarted sentences directly; if only a draft or tool commentary remains, retry once and filter previously sent sentences from the final answer. |
| `STACKCHAN_PENDING_TURN_RECONNECT_DELAY_MS` | `3000` | Delay before a single idle check after hello (`0` disables automatic reconnect delivery). Passive, quiet, active speech and busy playback block automatic delivery. |
| `STACKCHAN_PENDING_TURN_STATE_FILE` | `""` | Optional private JSON path (atomic replacement, mode `0600`); otherwise memory only. Contains metadata (including sentence fingerprints) and clipped request/remainder text, not audio, voiceprint evidence or delivered reply chunks. Keep outside shared directories. |
| `STACKCHAN_SPEECH_PROVIDER` | `hub` (when `HUB_URL` set & no `AZURE_SPEECH_KEY`), else `azure` | `hub` (zero-secret edge), `azure` (local fallback), or `mock` |
| `STACKCHAN_HUB_SPEECH_PROVIDER` | `auto` | Upstream Hub Speech Broker provider (`auto`, `azure`, `volcengine`) |
| `STACKCHAN_VOLCENGINE_ASR_MODEL` / `STACKCHAN_VOLCENGINE_ASR_NOISE_SUPPRESSION` | `seed-asr-realtime-2.5-261225` / automatic | On `2.5+`, cloud suppression defaults to `0` with local neural streaming denoise, otherwise `1`. Override with `1`, `0`/`false`/`off`, or `omit`. The prefixed setting takes precedence over `VOLCENGINE_ASR_NOISE_SUPPRESSION`. Rejected fields are omitted on retry. |
| `STACKCHAN_VOLCENGINE_ASR_TURN_DETECTION` / `STACKCHAN_VOLCENGINE_ASR_VAD_SILENCE_MS` | `server_vad` / `800` | Finalize transcript items after 200–3000 ms of silence, **not** the local turn. `manual` uses periodic commits; a rejected VAD handshake also selects manual for that model until token invalidation. |
| `STACKCHAN_VOLCENGINE_ASR_MAX_SEGMENT_MS` | `22000` | Unfinalized PCM limit (8000–45000 ms). Rotate the socket in VAD mode (up to eight sessions per turn) or commit on the same manual socket. Only failed, uncovered audio is eligible for configured Azure REST recovery. |
| `STACKCHAN_STREAMING_DENOISE` | `on` | Apply local GTCRN/DPDFNet to Azure and Volcengine streaming uplink when the model and addon are available. Accepts `true`/`on`/`1` or `false`/`off`/`0`; `off` leaves streaming high-pass, VAD and whole-utterance processing unchanged. |
| `AZURE_SPEECH_KEY` / `AZURE_SPEECH_REGION` | `""` | Optional local Azure Speech key & region (only for `provider=azure`) |
| `AZURE_SPEECH_VOICE` / `AZURE_SPEECH_LANGUAGE` | `zh-CN-XiaoxiaoNeural` / `zh-CN` | TTS voice & STT language |
| `HUB_URL` / `HUB_AUTH_HEADER` / `HUB_HOST_TOKEN` | `""` | Web Agent Hub API endpoint & credentials |
| `STACKCHAN_LOCATION_CITY` | `""` | Home city override, e.g. `北京`; otherwise use local HA config and approximate major-city matching |
| `STACKCHAN_LOCATION_LAT` / `STACKCHAN_LOCATION_LON` | `""` | Optional paired home coordinates; rounded to 0.1 degrees before any external weather request |

## Read-only city weather

The Hub tool `weather_get` is available to StackChan's readonly voice frontend and Chief on both DSH Desktop and Copilot CLI/SDK through shared connector tools. It accepts optional `city`, `days` (integer 1–5, default 3), and `deviceId`. The authenticated local endpoint is **GET `/control/weather?days=3`** (optional `city`); other methods are rejected.

Home queries use an environment city label and paired coordinate override first, then local HA `GET /api/config` coordinates. A city label alone never triggers external geocoding before checking HA weather. Complete local `weather.*` current weather and daily `weather.get_forecasts?return_response` (or legacy `attributes.forecast`) are served without any external request, even if location coordinates or HA config are unavailable. HA temperatures retain their original unit in `smart_home_list`; `temperatureC` is Celsius (20°F becomes -6.7°C), and weather is never described as a climate target temperature. Weather results normalize wind to km/h and include Chinese conditions and daily min/max temperatures.

Specified cities use Open-Meteo's Chinese geocoding and keyless forecast APIs. Missing HA current weather uses Open-Meteo; insufficient HA forecasts use Open-Meteo daily forecasts while retaining HA current weather (`source: home_assistant+open_meteo`). Home fallback reuses coarse environment/HA coordinates without geocoding; only when remote weather is needed and coordinates are missing is the configured city geocoded. A necessary fallback failure remains an explicit error, not a complete-weather success. Each external request uses HTTPS, a six-second timeout and no redirects. Successful results cache in memory for ten minutes, at most 32 city/home entries. Errors are explicit and are not cached.

Precise home coordinates remain local: **all outgoing weather coordinates are rounded to 0.1 degrees**, and results, connector projections and logs contain no coordinate fields or HA home name. The returned location contains a city label, optional region/country, source and `isHome`. Where no nearby major Chinese city is known, the label is `所在城市`; configure `STACKCHAN_LOCATION_CITY` for a specific label. No tracker discovery, location write, API key, UI change or runner-specific execution seam is added; gateway bundles discover the new module automatically. Unit tests use mocked HA/providers, not the live household HA or a rollout receipt.

## Video Ring Buffer

- Incoming `0x02 JPEG` frames are stored in an in-memory ring buffer (default: 30s retention, max 60 frames, max 4 MB).
- On `listen:start`, the gateway sends `0x05 ON_CAMERA` to collect companion frames while the user speaks, and `0x06 OFF_CAMERA` on `listen:stop`.
- Up to 4 uniformly sampled keyframes are uploaded to the bound Hub session alongside each voice turn.
- `POST /control/photo` and `robot.capture_photo` sample recent frames (or trigger `0x1A AIMED_TAKE_PHOTO` if empty) and accept an optional per-call `sessionId` override.

### On-demand vision in voice turns

`device_take_photo` accepts `maxFrames` (integer 1–3, default 1), `sourceMode` (`auto`, `single`, or `stream_sample`, default `auto`), and a visual `question`. Multi-frame/stream requests first reuse device-scoped frames from the last 3 seconds, then acquire a short `self.camera.set_stream` lease (firmware supporting that MCP tool, including 1.6.2.37). Explicit `single` bypasses stream sampling even with multiple frames, retaining the bounded photo/ring-buffer fallback and reporting `single`. Concurrent Hub photo commands coalesce only when their effective frame count and source mode match; defaulted/clamped equivalents still share a capture. It samples at most 3 frames within 5 seconds, preserves audio and screen state, and releases the lease even on timeout/cancellation. A Stage-owned stream remains running; otherwise release stops streaming. Legacy firmware falls back to the existing photo request and ring buffer. This does not create a resident camera-to-model loop.

DSH readonly sessions now retain `read_image`. Hub tools resolve the exact current provider/model once per execution and inject native images only when it declares `inputModalities: ['…', 'image']` and the attachment store is available. Only valid files in the active workspace's real `.hub-uploads/` are accepted; workspace symlink/junction aliases, canonical absolute paths and workspace-relative paths are supported, but redirected upload roots, traversal, prefix collisions and escaping image symlinks are rejected (at most 3 images, 2 MiB each / 6 MiB total, or stricter store limits). `imageInjected: true` means the model can answer directly, without another read tool or cloud LLM call. Text-only or missing-store routes stay plain text without a spurious `imageOutputError`; actual route-resolution, read and store errors remain explicit and fail closed.

Text-only DSH routes, missing attachment stores, and native save failures use the shared Hub Vision Broker fallback unless `analyzeIfNeeded: false`. It analyzes **only the newest sampled frame**, with the user's question, a 12-second timeout and 384-token output cap; `visualSummary` names that frame. Missing `vision_model` or failed analysis leaves the photo successful and returns `visionFallbackError` with a Chinese explanation. Copilot SDK uses exact model capability metadata when available; CLI/ACP and `auto` lack a reliable exact-route capability seam, so they keep `localPath` plus the existing `view` workflow without speculative cloud calls. Both adapters still echo authorized photo attachments into the active turn.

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

### Wi-Fi and audio connection badge

The robot's top-right badge is enabled by default (`enable_wifi_badge` in **Build StackChan Firmware**). Green means Wi-Fi and the audio channel are ready, amber means Wi-Fi is connected but the audio channel is not ready, and red means Wi-Fi is disconnected. Signal bars are 4/3/2/1 at −55/−65/−75/−85 dBm or better, and 0 below −85 dBm or without a signal. At idle the badge fits the active font and keeps the offline or reconnecting text visible even alongside the network alert bubble. Voice activity and ordinary online avatar bubbles reduce it to the dot and bars; sleep, photo preview, or the Werewolf HUD hide it entirely. The badge reads the local radio on state changes and otherwise at most every 15 seconds, with no network requests or audio protocol changes.

The `/stage` top bar uses the same RSSI scale and distinguishes gateway reconnects from robot reconnects. It uses existing OTA/idle health samples and the existing LAN presence result; it hides signal after five minutes, when the robot is offline, or when reachability during a reconnect is unconfirmed. A fresh signal category without dBm is shown as approximate bars.

**Live verification (authorized test robot only):** Build a non-publishing firmware artifact (`publish_release=false`), then record its firmware manifest and the gateway revision on the paired test robot and Stage. Within 10 minutes, disconnect Wi-Fi, restore Wi-Fi, then interrupt only the audio WebSocket on the test gateway. Verify red → amber → green as appropriate, readable idle RSSI and connection text (including with the default network alert), compact listening/thinking/speaking, and hide/restore for sleep, photo preview and Werewolf HUD. Compare a voice turn before/after on the same setup. On the real paired `/stage`, use desktop and a 360px viewport: within seven minutes, observe dBm from an existing health sample, keep the robot idle-sampler-ineligible (e.g. active listening) for just over five minutes to check expiry, then check reconnect/offline and recovery. Verify there is no horizontal overflow and that subtitles, Werewolf and Homework views still work. Record firmware/gateway revisions and observed outcomes; a build artifact or mocked Stage test is not a hardware or deployment receipt.

## MCP Tools (`npm run mcp` / `node src/index.mjs --mcp`)

| Tool | Description |
| --- | --- |
| `robot.get_status` | Connected devices, active session, aliases, vision buffer stats, speech status, werewolf & stage state |
| `robot.reboot_device` | Reboot one StackChan ESP32 only (`deviceId`, optional `announce` and `reason`). Never restarts the gateway or relay. |
| `robot.bind_session` | Bind/switch target Hub session (`sessionId`, optional `alias`) |
| `robot.speak` | Proactively speak text on connected device(s) (`text`, `emotion`, `style`, `deviceId`) |
| `robot.capture_photo` | Sample/trigger camera frames and optionally upload/send turn (`seconds`, `maxFrames`, `sessionId`, `uploadToHub`, `prompt`) |
| `robot.show_image` | `POST /control/show-image`: preview a public HTTP(S) image or an authorized active-session `/api/attachments/member/id`. `durationSec` 3–30 (default 10), or `{ "clear": true }`. |
| `robot.emote_move` | Update avatar emotion and pan/tilt servos (`emotion`, `pan`, `tilt`, `deviceId`) |
| `robot.bind_werewolf` | Bind to a Hub Werewolf game (`gameId`, optional `autoStep`, `seedExisting`, `preferHubTts`) |
| `robot.unbind_werewolf` | Unbind from the active Werewolf game and stop polling |
| `robot.stage_show` | Show video, image, markdown, subtitle, or idle view on the companion stage (`kind`, optional `url`, `title`, `text`, `autoplay`, `muted`) |
| `robot.stage_control` | Control companion stage playback/state (`action`: `pause`, `resume`, `mute`, `unmute`, `clear`) |
| `robot.homework_start` | Start Homework Companion Mode (`focusMinutes`, `breakMinutes`, `strictness`, `subject`) |
| `robot.homework_status` | Read live Homework Companion state (phase, timer, stars, posture trend, reminders) |
| `robot.homework_control` | Control active Homework Companion (`action`: `pause`, `resume`, `break`, `calibrate`, `stop`) |
| `robot.vision_watch_start` | Explicitly start a bounded silent Vision Watch |
| `robot.vision_watch_status` | Read progress, metrics, and the text timeline |
| `robot.vision_watch_control` | `pause`, `resume`, `stop`, `report`, or a one-frame `probe` |
| `tv_play_video` | Search Xiaomi native video by default or cast public URLs; returns remote-control guidance instead of switching apps |
| `music_control` | Play on StackChan or a Home Assistant TV; control playback and Xiaomi Home speaker mode |

Hub `device_show_image` waits for firmware confirmation. Keep the original Markdown image/link in the web reply; the preview is temporary. Requires a direct LAN gateway, ffmpeg and firmware with `self.screen.show_image` (built with the HUD patch). For devices connecting via mDNS behind the supervisor, configure the gateway LAN URL with its private IPv4 address and external port.

Small-screen previews return to the avatar on expiry, listening, wake or a new photo. Device-triggered photos preview for 6 seconds; sampling a stream does not start a preview. The gateway backs up the firmware timer after 500 ms and retries failed clears on the same connection. Legacy devices without `self.screen.show_image` rely on firmware expiry. Replacing a preview or disconnecting cancels its pending retries.

**Unified previews (`screen_push`).** DSH and Copilot can request `{"target":"stage","kind":"card","title":"Status","bullets":["Ready"]}`. Always choose one target explicitly; never redirect a failed request to `tv`. Use `kind: "image"` with `url` and optional `title` (1–120 characters, no controls; shared-TV privacy checks apply), `kind: "card"` with title, subtitle, `markdown` or `body`, bullets, footer and optional `light`/`dark` theme, or `kind: "clear"` / `clear: true`. `deviceId` selects the gateway. Only TV accepts `playerEntityId`.

Stage displays the image title as a caption and alt text. StackChan and TV show the image without a caption. For an owner-authorized capture or gateway binding in another member's session, the upload belongs to the session member, not the owner who requested it.

For StackChan, Stage or TV, pass `device_take_photo`'s `attachments[0].url` directly, even in the same turn. Use `/api/attachments/member/id` (1–120 characters per segment) or its exact same-origin Hub URL without credentials, query or fragment. Other images require a public HTTP(S) URL (max 2048 characters), never `localPath` or a LAN URL. A robot ID for `device_take_photo` resolves to its Hub-reported `mountedCameraId` only when the caller can access that camera. A camera binding does not select the screen gateway.

For a public summary use `{"target":"stage","kind":"webpage","url":"https://public.example/report"}` with optional `title` and `durationSec`. The gateway accepts only public HTTP(S) HTML or plain text (1 MiB, three redirects, ten seconds including the optional TV thumbnail). It extracts a title, final domain and up to 480 characters of description or lead text. Stage keeps the original public link as text. TV receives only a locally rendered JPEG; it never opens the page. A blocked or unusable thumbnail is omitted.

Use `tv` only on explicit request. Credential patterns and internal links in shared text, source URLs or fetched summaries are rejected before display (`SCREEN_SHARED_PRIVACY_BLOCKED`); nonpublic addresses are blocked at every hop. These checks do not interpret text in image pixels. Keep the original public link in web chat and speak only a short confirmation. To dismiss a preview, use the same target and `clear: true`.

Both adapters expose the tool on direct sensory turns (including readonly). For Super Master, the Hub sets `member.screenPushEnabled` on interactive turns only. Background and legacy Chief envelopes retain the previous tool list. Dispatch also requires the gateway to advertise `screen_push`.

| Target | Duration (seconds) | Delivery evidence |
| --- | --- | --- |
| `stackchan` | 3–30, default 10 | Firmware acknowledges the same single-use RGB565 frame or clear as `device_show_image`. |
| `tv` | 5–600, default 60 | Home Assistant accepts JPEG playback on a discovered DLNA renderer. Configure a direct HTTP gateway LAN URL with a numeric private IPv4 host and external port. LAN-only HEAD/GET expires after at most 60 seconds. Clear revokes the frame and requests media stop. |
| `stage` | 5–600, default 60 | A connected Stage client receives a state broadcast. Images use authenticated temporary media, not the source URL. Cards use the existing Markdown view and its theme. |

TV and Stage receipts do not verify physical display. Rendering uses local ffmpeg with `drawtext`; install a supported system font (Noto Sans CJK, WenQuanYi Zen Hei, Microsoft YaHei, SimHei or PingFang for CJK). No font download or cloud rendering. See [delivery constraints](../../docs/research/2027-01-screen-push.md).

**Sleeping TV renderer.** `TV_OFFLINE` means a matching renderer is off or unavailable, or HA discovery failed. `TV_DLNA_UNAVAILABLE` means HA is disabled or no matching renderer was found. A localized name need not contain “DLNA”. `playerEntityId` remains a strict selector.

When an explicit TV preview cannot find an online renderer, the gateway may open the wireless-display app on the single online, unprotected HA ADB TV. This can change the foreground app. Set `STACKCHAN_TV_DLNA_AUTO_WAKE=false` to disable it. `STACKCHAN_TV_DLNA_WAKE_PACKAGES` replaces the defaults with a comma-separated list of Android package names. The defaults, in order, are `com.xiaomi.mitv.milinkservice`, `com.milink.service`, `com.xiaomi.mibox.cast`, `com.hpplay.happycast`. Invalid entries are ignored; at most four valid packages are tried, advancing only on confirmed rejection. Launch and fresh discovery share 4.5 seconds, polling every 900 ms after acknowledgement. Clear never launches an app. ADB carries neither content nor power commands; playback still requires DLNA.

**Camera casting.** Request `{"target":"tv","kind":"camera","cameraDeviceId":"rover"}` only when the user explicitly selects the shared TV. `deviceId` still selects the gateway; `cameraDeviceId` selects a camera or a robot by ID or unambiguous name. Omit it only for a single online source. On `CAMERA_AMBIGUOUS`, ask which candidate to use. Never retry a private or unavailable source on another screen.

Connected StackChan cameras use per-device silent leases. For external sources, register the camera with the Hub and configure `STACKCHAN_CAMERA_SOURCES_JSON` on the gateway as an array of local mappings. A `camera` or camera-equipped `mobile_robot` mapping needs `deviceId`, `kind`, numeric private or loopback `host`, integer `streamPort`, and optionally `tokenEnv` (the name of the local environment variable holding its stream token; default `CAMERA_STREAM_TOKEN`), `aliases` or `snapshotOnly`. Do not put secrets in this JSON. A registered `mobile_robot` can instead specify `mountedCameraId` or `cameraDeviceId` in its heartbeat or mapping. Enable the camera-device stream locally for USB or RTSP; the gateway never enables it, bypasses privacy or follows a redirect. The Hub limits external discovery to the caller's permitted devices. Only local configuration supplies endpoints and credentials.

For `CAMERA_STREAM_UNAVAILABLE`, check the gateway journal for `cause=`: `unregistered_source` (no local mapping), `missing_or_invalid_token_or_endpoint` (check `tokenEnv`, host and port), `upstream_auth_failed` (check the dedicated token), `upstream_stream_not_ready` (check stream state and frame freshness), or `upstream_connect_or_timeout` (check the listener). The warning contains no endpoint or credentials.

| Camera target | Duration (seconds) | Actual delivery |
| --- | --- | --- |
| `stackchan` | 3–30 (10) | `snapshot`, or `snapshot_refresh` with integer `refreshSec` 3–15. The deadline includes first-frame latency and never resets on refresh. A new conversation, photo, disconnect or clear ends refresh. |
| `stage` | 5–1800 (300) | `live_mjpeg` through an authenticated temporary Stage URL. The last viewer leaving ends the stream. |
| `tv` | 15–1800 (300) | `live_hls` by default, or `live_mpegts` with `streamFormat: "mpegts"`. Requires local ffmpeg with libx264 and a reachable LAN DLNA renderer. |

A single-frame service can return `snapshot` on the requested display instead. Report the returned mode, not the requested one. TV `ok` denotes acceptance: `playbackVerified` requires matching media and `playing` or `buffering`; neither proves visible pixels. Clear using the original target. Switching, expiry, failure and shutdown revoke the feed; stop is sent only for matching media.

Before expiry, send `{"target":"stage","kind":"camera","cameraDeviceId":"rover","renew":true,"durationSec":300}` on the same target (`stage` or explicitly selected `tv`). `renewed: true` resets the deadline from now without replacing the stream or refreshing a snapshot. Omit `streamFormat` to keep the TV transport. An alias must match the same camera. Privacy or availability changes on that camera or a robot selected at start or renewal stop the cast. `CAMERA_CAST_NOT_ACTIVE` never starts a cast, and `TV_CAST_PREEMPTED` leaves other media alone. Without further renewals the preview still clears automatically.

**Live acceptance (`canary_observation`):** Within 24 hours of authorized API, adapter and gateway rollout, correlate deployed revisions and readonly receipts from both adapters with the paired test screens. Verify a public image, a session image, a card, replacement, timed clearing and explicit clearing on each; observe actual pixels, no cross-target fallback, and successful LAN fetch during a rolling handover. Do not count an unobserved case as a pass.

For camera casts, allow ten minutes per authorized canary session. From DSH and Copilot, select an approved test pattern and a mounted camera by voice, verify the first frame and motion or periodic refresh on each named target, compare TV state with the receipt, then clear and check that the old URL no longer serves media. Repeat with privacy enabled and confirm no feed opens.

For webpage previews, allow ten minutes per authorized canary session. From both hosts, request a public summary on each named target by voice, check the final domain and excerpt, original link in chat, concise speech and same-target clear. Confirm no TV browser opens and a synthetic credential marker is rejected without changing the display.

Public JPEG/PNG/WebP/GIF inputs are limited to 8 MiB, 10 seconds and three revalidated redirects. Animated images display their first frame. Local control and stdio can read attachments only from the active Hub-authorized session. Each single-use device-bound download contains a 12-byte `SCIM` header (little-endian uint16 version 1, width 320, height 240, flags 0) and exactly 153600 bytes of little-endian RGB565 pixels.

During a rolling update, the gateway holding the device WebSocket handles the image command and serves the one-use frame. Only internal forwarding retains the Hub-authorized attachment session. The edge proxy routes frame reads by device peer; an older supervisor must load the updated proxy on its next normal restart, not just update its child bundle.

### Home Assistant TV volume

`smart_home_list` and `smart_home_control` preserve Home Assistant entity IDs up to 255 characters, including long Xiaomi Home `button` IDs. The same bound applies to `tv_play_video` and TV music entity selectors and receipts.

`media_player` permits `volume_up`, `volume_down`, `volume_set`, and `volume_mute` alongside power and play/pause. `volume_set` reads the first non-null parameter in order: `volume_level`, `volumeLevel`, `volume`, `volumePct`, `volume_pct`. Values in `0..1` are levels; values above `1` through `100` are percentages, and the two explicit percentage aliases always use `0..100`. Levels are rounded to three decimals. Missing, nonnumeric or out-of-range values return `INVALID_PARAMS` without sending a Home Assistant service request. `volume_mute` reads `is_volume_muted`, `isVolumeMuted`, `muted`, then `mute`, accepting booleans or explicit `true`/`false` and `1`/`0` values.

`volume_up`/`volume_down` accept integer `steps` or `repeat` in `1..5` (default `1`). If the direct service fails for a TV media player, the gateway discovers at most 50 media players and requires exactly one online, unprotected entity with the HA `adb_response` capability. It sends only hardcoded `input keyevent 24` or `input keyevent 25` via `androidtv.adb_command`; user command text is never used. Successful direct steps are not replayed, and the first ADB failure stops execution. Other actions never trigger this fallback. Success reports `route: "adb_volume_fallback"`, the ADB `entityId`, `originalEntityId`, and `{ keyevent, steps }`. Multiple eligible ADB TVs are ambiguous and retain the original failure rather than controlling an arbitrary TV.

This gateway behavior is shared by DSH Desktop and Copilot CLI/SDK through the existing connector RPC; neither runner seam nor tool schema changes. Unit tests mock HA, so they do not confirm real TV execution or host rollout.

### Music on Xiaomi TV

`music_control` (Hub, local MCP, and `POST /control/music`) still plays on StackChan by default. To use the TV:

| Request | Result |
| --- | --- |
| `{"action":"play","source":"tv","query":"稻香"}` | Xiaomi global search over ADB; choose the result with the remote. `xiaomi` and `xiaomi_tv` are accepted aliases. |
| `{"action":"play","output":"tv","tvApp":"qqmusic"}` | Opens the selected installed app. The allowlist is `xiaomi` (global search), `qqmusic`, `netease_tv`, and `kugou`; package availability varies by firmware and region. |
| `{"action":"play","output":"tv","query":"稻香"}` | Prefers DLNA via NetEase or yt-dlp. A `songId` uses NetEase directly; `url` must be a public HTTP(S) audio stream. Only NetEase search supplies a queue for DLNA `next`/`prev`. |
| `{"action":"status","output":"tv","speakerMode":false}` | Switches off Xiaomi Home speaker mode without starting playback. Omit `speakerMode` to refresh it from Home Assistant. |

`tvApp`, `playerEntityId`, and `adbEntityId` require `output: "tv"` or a native TV source. `speakerMode` can be used on its own. Explicit `output: "stackchan"` cannot be combined with TV-only options or a native TV source.

Add [Android Debug Bridge](https://www.home-assistant.io/integrations/androidtv/) for native search and media keys, and [DLNA Digital Media Renderer](https://www.home-assistant.io/integrations/dlna_dmr/) for audio casting. Keep ADB on the trusted LAN and approve it on the TV. `adbEntityId` pins ADB; `playerEntityId` pins DLNA. Send at most one selector, and only with compatible playback inputs. On transport commands a supplied selector is checked even if another TV owns the saved session; a different renderer does not inherit its NetEase queue.

Without ADB, `source: "tv"` plus a song query can fall back to DLNA (`fallbackFrom: "adb"`). Without DLNA, only an automatic song query can fall back to ADB; explicit streaming providers, URLs, and song IDs require DLNA. Xiaomi Home alone can switch speaker mode and send play/pause (`resume`/`pause`), but cannot search, cast, or skip tracks.

Use `{"action":"play","output":"tv","speakerMode":true}` for speaker mode only, without `source` or media inputs. A native source with `speakerMode` still opens the TV app/search and returns `manualStepHint`, not a playback confirmation. Xiaomi Home alone also accepts a bare `play` as basic resume; media requests require ADB/DLNA and fail with setup guidance without changing speaker mode. Transport validates target, buttons and same-renderer queue eligibility before any speaker-mode, playback or output-handoff side effect.

StackChan NetEase searches retain their candidate order and cursor through repeated skips and automatic track completion. Successful new playback replaces the queue; failed preparation leaves the current queue intact, and `stop` clears it. Pending steps cannot restore a queue after another request or output handoff supersedes them.

Follow `manualStepHint` for ADB results: `awaiting_selection` is not playback. DLNA success means Home Assistant accepted the stream, not that it is audible. The router validates the public URL before handing it off; the renderer controls its own DNS, redirects, and codecs. Do not expose the renderer to untrusted media origins on a privileged network. A gateway-local filename is not a castable URL.

`GET /control/music`, `/health` (`music`), and MCP `robot.get_status` expose the same music state, keeping the existing StackChan fields and adding `tv` and `activeOutput`. This is cached command state, not live TV transport. The HTTP, Hub, MCP, Stage and Layer-1 voice music controls share one arbiter. Starting music on the TV clears an existing StackChan session, even when paused; starting on StackChan only stops the TV after the local device and playback input pass validation. Omitted-output transport controls follow the TV when StackChan is idle.

**Live acceptance (`canary_observation`).** Within 24 hours of verified rollout of the Hub API and the gateway/adapter bundles, observe authorized `music_control` calls on the paired test StackChan and Xiaomi TV. For both DSH and Copilot, capture the correlated receipt and actual TV behavior: ADB search/app opens with a manual selection hint, media keys control the selected app, DLNA plays a test stream and steps a two-song NetEase queue, and the Xiaomi Home switch agrees after on/off. Also check HTTP/MCP status and handoff in both directions without overlapping audio. On a test HA setup with only Xiaomi Home, verify the setup hint and basic controls. Record deployed commit and observed bundle digests; an unobserved path is not a live pass.

### Xiaomi TV and native video apps

`tv_play_video` (also `POST /control/tv/play`) uses Home Assistant's Android Debug Bridge integration to send remote-control intents. Xiaomi native video is the default; other apps require an explicit `app` or a named platform in the request (for example, `芒果TV`). The former `STACKCHAN_TV_DEFAULT_APP` override is no longer used. Existing memberships remain entirely in the TV apps.

On Xiaomi TV, enable Developer options under Settings → About, turn on ADB debugging (menu location varies by firmware), then add [Android Debug Bridge](https://www.home-assistant.io/integrations/androidtv/) in Home Assistant with the TV's LAN IP and approve the connection on the TV. Keep ADB on a trusted LAN; do not expose its port publicly. `adbEntityId` can select an existing Home Assistant ADB entity. Xiaomi Home/MiOT-only media players are not automatically used for casting, even if a generic feature flag suggests otherwise. In `auto`, a public `url` tries DLNA first; a title without a URL can use DLNA only when no ADB TV is available, not after an online ADB attempt fails. Explicit `adb` or `dlna` mode selects only that route.

Xiaomi uses `VoiceControlService` with a `搜索` query. Only a confirmed missing service permits Android's [legacy global search Intent](https://developer.android.com/reference/android/app/SearchManager#INTENT_ACTION_GLOBAL_SEARCH); rejected search opens the Xiaomi TV home, then tries the legacy Xiaomi launcher if needed. It never automatically opens another app. Mango, Tencent and YouTube attempt their own search only when requested; iQIYI, Youku and Bilibili open their app home. ADB acceptance does not confirm playback. On ADB failure or `searchSupported: false`, use `manualStepHint` and honor `doNotRetryOtherApps` rather than announcing playback or trying another app.

**Verification record (2026-12-31).** A controlled Android 9 / PatchWall 3.51 test reported Xiaomi search cards from `VoiceControlService` without opening another app. [HA service calls](https://developers.home-assistant.io/docs/api/rest/#post-apiservicesdomainservice) return changed states or a separate service response. The gateway caches explicit response-mode rejections per service and reads the entity if absent from a legacy changed-state response. A missing current exit receipt permits one retry after 400 ms with a fresh receipt; an unavailable entity or rejected command does not trigger that retry. Regression tests cover the routing and receipt bounds plus Hub result readback; the prior TV test is not evidence of rollout for this release.

**Live acceptance (`canary_observation`).** Within 24 hours of verified rollout, observe authorized requests on a paired StackChan and Xiaomi TV. Record the serving Hub commit and gateway/DSH/Copilot bundle revisions, correlated tool receipts and TV screen. On DSH, Copilot and gateway MCP, confirm a title opens Xiaomi search cards; when native search cannot be confirmed with online ADB, observe the manual hint and no other app or DLNA attempt. Also confirm an authorized public URL still casts and a MiOT-only setup still returns ADB setup guidance without dispatching playback. An unobserved case at the deadline is not a live pass.

### TV screen and remote (Hub chat and voice tools)

`tv_capture_screen` reads the last image published by Home Assistant's **Android Debug Bridge** integration. In the HA integration options, set a nonzero **Interval in minutes between screen capture for album art**. The frame can lag the TV; this tool does not trigger a new ADB screenshot. It fetches only a local HA picture proxy, uploads at most one 2 MiB image to the requesting Hub session, and stages it in `.hub-uploads` on the chat runner. A small/black frame is treated as unavailable, not as proof of DRM. On failure, `fallbackCameraHint` suggests a separate `device_take_photo` call with an authorized camera pointed at the TV; the camera never opens automatically. Set `analyzeIfNeeded: false` to keep the screenshot out of the optional Vision Broker.

`tv_remote_control` uses confirmed ADB key events for navigation, volume, playback and power. `power_on` sends one-way Android wakeup (224); `power_off` sends sleep (223), never a power toggle (26). Without an explicit ADB target or an online ADB entity, `power_on` exits Xiaomi Home speaker mode using the discovered exit button (or turns its speaker-mode switch off), or returns `already_on` when the media player is on and speaker mode is off. Receipts identify `wakeupMethod` as `adb_wakeup`, `exit_speaker_mode` or `already_on`. Deep standby without a usable wake route returns `TV_OFFLINE_DEEP_STANDBY` with a remote/Mi Home App Bluetooth hint; no local BLE wakeup is implemented or verified. Keep the TV network-connected by using speaker mode for daily screen-off. Multiple TVs and protected targets are never guessed or controlled.

Xiaomi Home is used directly for speaker mode, and for other keys only when no online ADB entity was selected. Only discovered Xiaomi TV button (or speaker switch) entities are used. Unsupported Xiaomi Home keys need ADB. Only direction and volume keys accept `repeat` above 1 (maximum 5); `power_on` requires 1. An unconfirmed press is not retried or rerouted. `smart_home_control` rejects `unavailable` entities (`ENTITY_UNAVAILABLE`) and media-player power services absent from an explicitly reported nonnegative integer `supported_features` (`UNSUPPORTED_ENTITY_FEATURE`), even if HA would return HTTP 200. Stateless online buttons/scenes with `unknown` or timestamp states remain callable. These tools and receipts share the same bridge on DSH Desktop and Copilot CLI/SDK; no runner-specific behavior is added.

**Live acceptance (`canary_observation`).** Within 24 hours of verified rollout, use an authorized test session with a paired Xiaomi TV. Record the deployed Hub commit and gateway/DSH/Copilot release digests. On each adapter, confirm a known TV menu frame matches the display and is echoed to the requesting chat, and that no ADB image or a suspected blank frame produces a camera hint without opening a camera. Confirm a single harmless directional press by observing the TV and ADB receipt; on a MiOT-only test setup verify one Xiaomi button and one speaker mode command. Do not persist real screenshots in the acceptance log. Missing hardware, routes or results are not a live pass.

## Scheduled Vision Watch

Vision Watch never starts on boot or when someone opens Stage. Start it with `开始定时观察`, `观察10分钟`, or `每10秒观察5分钟`, the MCP `robot.vision_watch_start` tool, or `POST /control/vision-watch/start`. Use `暂停观察`, `继续观察`, `停止观察`, or `汇报观察结果` without waiting for an Agent. `/stage` shows a persistent status bar with a Stop button; the robot lights its magenta LED and shows a notice while sampling is enabled. Get status with `GET /control/vision-watch` and control it with `POST /control/vision-watch/control` and `{"action":"pause|resume|stop|report|probe"}` (choose one action). All HTTP control routes require control authorization.

| Start option | Default and limit |
| --- | --- |
| `intervalSec`, `durationSec` | `10` (5–300 seconds), `600` (30–1800 seconds, including pauses) |
| `quality`, `maxFrames` | `45` (15–60), `60` (up to 120 capture attempts) |
| `maxVlmCalls`, `minChangeScore`, `vlmHeartbeatEvery` | `30` (0–60 attempts), `0.06` (0–1), `6` (1–120 frames) |
| `goal`, `speakSummary`, `postTextSummary` | Empty (up to 200 characters), `true`, `false` |

- `hybrid` (default) checks local JPEG fingerprints and can use the installed ONNX posture model. It sends the first frame, changed frames, and periodic confirmations to the configured Hub vision service, subject to the budget. `vlm` requests analysis of each sampled frame within the same bounds. `local_only` sends no frames to Hub and disallows posting a text report; voice output can still use the configured speech provider. Missing vision configuration or an exhausted Hub budget falls back to local recording.
- Before starting, make sure everyone in view knows about the watch and agrees to it. Vision Watch uses only the firmware's silent camera stream; if it is unsupported it refuses to start instead of taking an audible photo. Frames are sampled in memory, never saved by Vision Watch or uploaded as chat attachments. Stage's independently enabled live camera can still display its own stream. Pausing, stopping, or disconnecting cancels capture and analysis and releases Vision Watch's interest without stopping other consumers.
- The gateway keeps the latest text report in memory for 15 minutes. Opting in to `postTextSummary` writes only that text to the Hub session bound at start, where normal conversation retention applies. Use `speakSummary: false` to suppress the automatic spoken report. `/health` exposes counters and phase, not the timeline or goal.
- A 0.3 MP camera at 1–2 metres generally cannot read small phone text. The report flags limited readability when most frames show an unreadable screen, including unchanged frames assigned to that segment. Local-only or failed analysis is not evidence that a screen was unreadable, and unreadable screens reveal nothing about the app or video. Use `{"action":"probe","mode":"local_only"}` to get JPEG dimensions, byte count and a coarse sharpness score when FFmpeg is installed; omit `mode` only if a single-frame Hub readability check is appropriate. For device-use information prefer built-in screen-time tools or intentional screen mirroring. For a wider scene needing more optical detail, use a separately managed high-resolution RTSP camera with visible monitoring and consent; this gateway does not ingest RTSP for Vision Watch.

## Game companion

Say `我们来玩游戏`, `我们来打游戏`, or `一起玩游戏` to opt in. StackChan says `好的！`, shows a controller in the lower-right corner, and lights the camera indicator before sampling. Older camera-capable firmware uses a smile and `🎮 陪玩中` instead. Say `退出陪玩` or `关闭吐槽模式` on the robot that's watching to stop, even if the speaker isn't enrolled. The normal voiceprint gate still applies to starting. Vision Watch and homework cannot run at the same time as game companion.

The first frame establishes a local baseline. Only sufficiently changed frames go to the configured Hub vision service; the gateway does not save these frames or add them to chat or Stage. Keep the camera on the game display and make sure others in view agree. The gateway declines to sample without an acknowledged camera LED, during dialog, dictation, playback or music, or for 19 seconds after a reaction. It samples at most once per 6 seconds by default (`gameCompanion.intervalSec` is bounded to 5–15 seconds), stops sampling after 40 vision calls, and ends the session after 20 minutes. A clear cool move always gets a pink wolf clap; a clear mistake gets a sunglasses laugh half the time. Both effects return to the controller after roughly 4.5 seconds. Stop, expiry, or disconnect aborts Hub vision and releases the silent-camera lease; a separate Stage camera stream remains independent.

**Implementation note (2026-12-31).** The controller and both reactions are children of the existing avatar-owned [LVGL object tree](https://github.com/lvgl/lvgl/blob/c016f72d4c125098287be5e83c0f1abed4706ee5/src/core/lv_obj_tree.h#L40-L54), not a persistent [display top layer](https://lvgl.io/docs/open/9.4/details/main-modules/display/screen_layers). Remove modifiers before deleting that tree, and pass [AbortSignal](https://openjsf.org/blog/using-abortsignal-in-node-js) through capture and vision rather than only racing a timeout. Recheck these contracts if the firmware LVGL major version or silent-camera transport changes.

An active companion session defers normal relay handoff and counts as `game_companion` activity during a rolling update. The existing drain deadline and immediate shutdown still close the session and release its camera.

**Live acceptance:** Within 24 hours of an authorized test-device rollout, record the gateway bundle digest and firmware build. Use a synthetic game clip and confirm zero camera activity before opt-in, acknowledgement before the badge, visible LED during capture, wolf clap and sunglasses laugh at the corner/face respectively, badge restoration, silence over a concurrent turn, and LED/badge cleanup on stop or disconnect. Do not save the camera frames. A successful compile does not replace this device probe.

## Device-only reboot

- **Voice:** Say `重启自己`, `重启设备`, `重启机器人`, `重启小智`, `重启一下`, `重新启动机器人`, or `reboot`. After the prompt, say `确认重启` (or `确定`, `确认`, `确定重启`, `重启吧`, `好的`, `是的`, `yes`, `confirm`) within 20 seconds. Say `取消`, `算了`, `不用`, `不重启`, `别重启`, `cancel`, or `no` to cancel. An unrelated utterance or a disconnect also clears confirmation. An explicit confirmation or cancellation without a pending request does not go to the agent; the gateway applies the normal voiceprint filter and keeps continuous listening available.
- **Voiceprint:** With an enrolled profile and `tag` or `enrolled_only`, both the request and confirmation need a fresh positive match; a sticky match or missing biometric result is insufficient. With no profiles or policy `off`, confirmation is still required. The device must be able to play the prompt and the pre-reboot announcement.
- **HTTP/MCP:** Authenticated `POST /control/reboot` and `robot.reboot_device` accept optional `deviceId`, `announce` (default `true`), and `reason`. The control token is required when configured; without it only direct loopback is accepted. Omit `deviceId` only for a single connected device. The control route does not forward to a draining gateway; retry after handoff. An authorized caller can explicitly use `announce: false` to skip speech. On success, the response includes `scope: "device"`, `deviceId`, `previousWifi: { channel, rssi }`, and whether the command was acknowledged or the device disconnected while it was in flight. A timeout without either event is uncertain; check diagnostics before retrying.
- **Firmware:** StackChan's [dependency pin](https://github.com/m5stack/StackChan/blob/main/firmware/repos.json) uses [xiaozhi-esp32 v2.5.2](https://github.com/78/xiaozhi-esp32/blob/v2.5.2/main/mcp_server.cc), where `self.reboot` is user-only for listing, not calling. The gateway requests `tools/list` with `withUserTools: true` before calling it. This requires no new OTA patch for firmware exposing the tool. A firmware version string (including `1.6.2.25`) alone does not prove support; if the tool is absent, the gateway does not send the reboot.
- **Verify:** Read `hardwareHealth.lastDeviceReboot` in authenticated `/health` or gateway diagnostics. It records the request, `source`, `requestedBy`, delivery result, and before/after Wi-Fi channel and RSSI. `reconnectedAt` requires a fresh `hello` from the same device within 60 seconds; subsequent OTA/status telemetry supplies the after values and reset reason when available. On a spare device, compare voice, HTTP, and MCP requests against these fields and check that the gateway process stays up. An acknowledged request alone does not verify a reboot or a channel change.

## Homework Companion Mode (Plan A + Plan B Hybrid)

- **Voice Commands**: `开始写作业` / `开始写作业20分钟`, `休息一下`, `继续写作业`, `还有多久`, `写完了`.
- **HTTP Control**: `GET /control/homework`, `POST /control/homework/start`, `POST /control/homework/control`.
- **Companion Stage (`/stage`)**: Automatically switches to the kid-friendly Homework Companion view with live Pomodoro countdown, encouragement sticker, earned stars/red flowers, posture trend bar, and touch controls.
- **Quiet capture and privacy**: The gateway briefly uses the firmware's background `self.camera.set_stream` tool with no shutter sound or robot LCD preview. It shares the stream with active Camera Stage viewers and gaze tracking, and releases its lease after one frame, timeout or cancellation. Without an active Camera Stage stream, homework captures never appear in Stage snapshots or the chat camera buffer. Detection JPEGs are used transiently in memory for local ONNX or the Hub's stateless vision endpoint; the gateway does not save them to disk or to chat attachments. If vision is unavailable, local ONNX or the Pomodoro timer can continue.
- **Older firmware**: If the device lacks the stream tool, the gateway skips capture and reports `silent_capture_unsupported`. Upgrade the firmware to enable quiet posture checks. Set `STACKCHAN_HOMEWORK_ALLOW_AUDIBLE_FALLBACK=true` only if you accept the old shutter sound and robot LCD preview on known legacy firmware. Explicit user photos are unchanged.
- **Local ONNX Posture Pre-Screening (Optional Plan B)**: Install MoveNet Thunder (`256x256`, default) or Lightning (`192x192`, `--variant lightning`) ONNX into `~/.web-agent-hub/posture-models/` so frames stay local on the LAN host (with pre-alert VLM verification for slouching and low-frequency ~4 min VLM desk audit for phones/toys); auto-prefers Thunder when present, falls back to existing Lightning or Plan A periodic VLM / Pomodoro mode:
  ```bash
  bash adapters/stackchan-gateway/scripts/install-posture-onnx.sh
  ```

## Thinking continuation and voice interruption

After a VAD stop, sustained speech within six seconds can continue an incomplete utterance until the first real tool event or the merge budget (default three) is exhausted. Once the transcript is resolved, any speech that cannot merge goes through speculative ASR before cancelling the waiting turn as `thinking_barge_in`, even inside the merge window. Explicit controls and wake calls bypass a saved text prefix even inside the short window. A firmware `listen:start` reassertion does not reset an open microphone. Only an audible cue can arm the cue-tail control-message guard, for at most 120 ms; it does not discard audio frames. During VAD-ended thinking on half-duplex firmware, use visual feedback rather than a cue that would mute the input.

After the slow progress threshold (default 30 seconds), the existing elapsed-time display reminds users that they can interrupt. Silent tools such as `handoff_to_chief` do not add a spoken cue. The gateway keeps `thinking_barge_in` and `device_disconnected` in local traces, mapping both to the Hub's scoped `voice_barge_in` wire reason with the exact turn ID.

Between turns, an open realtime microphone leaves content playback (such as Werewolf narration) in the foreground. Once VAD confirms new speech, dialog takes audio focus until the utterance is handled.

Speech alone can interrupt playback only on firmware that both advertises `features.stackchan_barge_in` and opens `listen` in `realtime` or `auto` mode. **Build StackChan Firmware** now enables device-side AEC and interrupt queue flushing by default; dispatch with `enable_voice_barge_in=false` to build a rollback, or `publish_release=false` to build a test image. Older firmware without AEC keeps the wake-word/button or manual `listen:start` fallback. The gateway discards these playback frames instead of replaying echo and records `playbackSuppressedFrames`, `playbackSuppressedEvents` (one event per playback window), and the last suppression reason/time in diagnostics.

With device AEC, each window must clear the playback floor and agree with Silero when configured. Above 70% speaker volume the floor rises by 4 RMS per point. TTS adds another 24 RMS per point above 80% (default floor 1360 at 100%). Each window must also clear 1.5× the smoothed rejected-window RMS. This margin is capped at 900 for music and 960 for ordinary TTS. Above 80% TTS volume the cap rises to 1440 at full volume; the estimate rises faster than it falls to bridge short syllable gaps. During the first 240 ms of playback, re-anchored at the first audio packet, the minimum is 1100 for TTS or 950 for music.

Music with Silero uses two consecutive positive windows (240 ms at 60 ms/frame) after neural detection, keeping 360 ms of onset context for short commands. TTS and energy-only fallback require 360 ms. If no window reaches 1100 (TTS) or 950 (music), allow one extra window for confirmation. Failed decoding never falls back to packet sizes for interruption. Music still yields immediately. A continuous `listen:start` updates the negotiated mode without taking focus during playback, track changes or stream retries.

For all TTS, including announcements and Layer-1 replies, VAD starts an isolated ASR capture without stopping playback. Address the assistant by name, give a clear action request or explicitly change topic to interrupt. Generic mentions and everyday question starters alone do not interrupt. Unaddressed requests still need an ambient gate pass. Echo checks compare the current and two preceding spoken chunks, including the snapshot at capture onset. Except for explicit wakes and authorized preempting commands, a normalized substring (at least two characters) or at least 65% recognized character-bigram overlap is rejected as `tts_echo`.

An explicit wake or authorized control can interrupt on a partial when voiceprints are not in use. Short controls and enrolled speaker checks wait for final evidence. Overlapping speakers and residual audio are rejected. With enrolled profiles in `tag` mode, unaddressed requests, media, volume and pending recall require a fresh match; an addressed guest still cannot bypass command authorization. Emergency rover stops, vision pause/stop and game companion stops take priority. Ordinary listening and music playback policies are unchanged.

Empty, failed, timed-out and rejected probes record `barge_in_ignored` without transcript or speaker data; the next audio frame re-arms detection. The same audio and recognition result feed an accepted turn. After natural completion only verified speech is handed off, without an interrupt. A replacement playback discards the stale probe.

`voice_barge_in`, `listen_start` and `thinking_barge_in` preserve an unfinished request across filtered or silent turns. Busy timers retry within the original TTL. Only the first claim may redispatch the request; subsequent claims require generated unheard sentences (eight claims total). Explicit commands, a new topic or `device_abort` supersede pending work. A disconnect during recovery cannot cause another disconnect retry. This is local to the gateway; both host adapters keep the same scoped Hub cancellation contract.

Diagnostics retain aggregate counts and split `playbackRejectedWindowsByKind`, `bargeInRmsBucketsByKind` and `bargeInOutcomes` by `tts`/`music`. Compare `lastDiagnostics.lastBargeIn` with the interrupting turn's `audio.bargeIn` (trigger time, kind, RMS, effective threshold, echo floor, volume, carried frames and consecutive windows). `suspectedFalse` counts `empty_asr` and `noise_filtered` decisions, not proven echo; turns without a decision have no outcome.

Continuous listening requested during a music retry or track change defers the ordinary microphone until the owning stream ends, even if the next track fails before sending audio. The AEC-gated playback detector still accepts speech in that gap. A replacement stream inherits the request; `listen:stop` or `abort` cancels it.

`[PASSIVE]` only locks listening for an explicit request for quiet. Otherwise the tag is stripped and the trace records `passive_directive_ignored`. Local commands still work while passive; `小智` wakes the conversation. `暂停`, `停下来` and `闭嘴` keep content paused after dialog releases focus. `不要播了` stops music; fragmentary stops such as `先停下` require active content.

Turn traces distinguish `deviceMode` and `voiceBargeIn` from conversation `listenState`. Disconnects abort the in-flight Hub turn with `device_disconnected` and record the WebSocket `disconnectCode` when available. The stage shows reconnection without a spoken announcement.

Playback VAD refreshes neural state after 45 seconds of decoded audio at a non-speech boundary, replaying recent context. A decode backlog above 1.5 seconds retains the newest 960 ms for re-evaluation. Only classified idle frames count toward the pre-roll limit, so queued frames cannot evict a pending speech onset. The Hub device command `get_diagnostics` exposes `bargeIns`, `lastBargeInStopMs` (receipt of first qualifying frame to stop command, not acoustic silence), `bargeInRmsBuckets`, `playbackVadRotations`, `playbackBacklogRebuilds`, `playbackRejectedWindows` (by reason), `stopTurnRequests`, `stopTurnErrors`, `stopTurnFailureRate` and `postCueSuppressed` in telemetry, plus `lastPlaybackResetReason`, `lastPlaybackResetAt` and `lastBargeInRms` in the last diagnostics.

Pure Relay cancellation requires the updated DSH or Copilot host adapter. Older hosts ignore the scoped stop signal; local playback still stops, but the remote turn may finish until its host updates.

Before promoting this firmware, verify on an authorized test device: speak a continuation during thinking; interrupt a running DSH and Copilot response without a wake word; measure acoustic silence from speech onset (<1 s); confirm both exact-turn cancellations and preservation of the first word; run uninterrupted replies at typical and maximum volume to check for self-interrupts. Simulator evidence does not replace this test.

## Xiaozhi OTA Handshake (`GET`/`POST /xiaozhi/ota/`)

Point `xiaozhi-esp32` / `m5stack/StackChan` firmware OTA config URL at `http://<lan-ip>:18790/xiaozhi/ota/`:

- Returns `{ websocket: { url: "ws://<host>/ws", token }, server_time: { timestamp, timezone_offset }, firmware: { version, url: "" } }`.
- Uses `wss://` automatically when `STACKCHAN_PUBLIC_URL` (`https://...`) or `X-Forwarded-Proto: https` is present.
- By default restricted to loopback and RFC1918 private LAN clients (`127.*`, `::1`, `10.*`, `192.168.*`, `172.16-31.*`); non-LAN callers receive `403`.
- For **cloud-hosted public HTTPS deployments**, set `STACKCHAN_OTA_TOKEN` (validated via `Authorization: Bearer`, `X-Ota-Token`, or `?token=`) and optionally `STACKCHAN_ALLOWED_MACS` (comma-separated device MACs checked against the `Device-Id` header) plus `STACKCHAN_PUBLIC_URL`.

### Power telemetry and idle behavior

Gateway WebSocket protocol closes (`1002`) are warnings. Locally rejected frames include `diag=` with at most six actual header bytes in hex, opcode, FIN, mask flag, the seven-bit length marker, and the buffered byte count. Neither masked nor unmasked payload bytes are included.

OTA and MCP may report AXP2101 `pmic_pwron_status` and `pmic_pwroff_status` (or `pmicPowerOnStatus` and `pmicPowerOffStatus`) in `system` or `battery`. The gateway accepts integer bytes and hex strings, prefers valid `system` values per field, and exposes normalized bytes under `hardwareHealth`. Recognized flags supplement `poweron` and `power_reboot_loop` summaries; they do not prove a particular supply fault. A sparse sample can retain the last PMIC reading until a device, firmware, or boot change is observed. This gateway change does not add firmware telemetry.

**Gateway diagnostic canary (`live_e2e`):** Within 10 minutes of updating an isolated authorized test gateway, send a synthetic unmasked frame on a test connection and verify `1002` plus a warning containing only the frame header. Submit optional PMIC samples through OTA and the paired test client's MCP status response; verify normalized bytes and decoded flags in `/health`, then confirm a legacy sample from a new boot has no PMIC diagnosis. Record the gateway revision and sanitized outcomes only.

The device-health firmware patch adds `battery.vbus_good` (AXP2101 external 5 V status) and `battery.voltage_mv` (battery ADC, in millivolts) to the OTA request and MCP `self.get_device_status`. The fields are optional: old firmware, unsupported boards, and invalid reads do not report them. Gateway `/health` and Hub device diagnostics expose them as `hardwareHealth.battery.vbusGood` and `.voltageMv`. A health-only sample retains the last battery reading for the same device and firmware; a new battery sample can mark an optional reading unavailable. Valid VBUS transitions persist immediately, while small voltage changes follow the normal status sampling cadence. A high battery level with no VBUS is a supply-loss hint, not proof the charger cut its output.

The power-off firmware patch keeps the existing display sleep/wake callbacks and the five-minute screen-off delay when power saving is enabled. It disables idle hard shutdown, regardless of the configured shutdown delay. The physical power key and explicit MCP `self.system.power_off` still work. `counts24h.powerResetBurst10m` remains historical; active `power_reboot_loop` uses early boots for the current device and firmware in the last 60 minutes (`recentPowerResetBurst10m`).

**Live verification (`canary_observation`, authorized spare robot):** Record the candidate firmware manifest, gateway revision, and Hub deployment commit. Within 30 minutes, observe matching OTA/MCP, gateway, and Hub device diagnostics with 5 V connected and removed, including the high-charge hint if at least 95%. Leave it idle on battery for over 10 minutes: the screen can sleep, but the robot stays on and wakes normally. Verify MCP power-off, power it back on, then verify the physical key long press. Check the current-firmware recent burst counter alongside the historical counter without inducing repeated reboots on a live robot.

## Cloud Container Deployment (Azure Container Apps — Zero Local Host Needed)

Run `adapters/stackchan-gateway/` directly in the cloud (e.g., Azure Container Apps Consumption plan with `min-replicas 0`, `0.25 vCPU`, `0.5 GiB` RAM) so StackChan connects over public `wss://` from any Wi-Fi or mobile hotspot without requiring a local PC:

```bash
docker build -t stackchan-gateway:latest adapters/stackchan-gateway
```

Key container environment variables:
- `STACKCHAN_HOST=0.0.0.0`, `STACKCHAN_PORT=18790` (also honors standard cloud `PORT`)
- `STACKCHAN_PUBLIC_URL=https://<your-gateway-host>`
- `STACKCHAN_OTA_TOKEN=<strong-random-secret>` (and optional `STACKCHAN_ALLOWED_MACS=aa:bb:cc:dd:ee:ff`)
- `STACKCHAN_DEVICE_TOKEN=<strong-random-secret>`, `STACKCHAN_CONTROL_TOKEN=<strong-random-secret>`
- `HUB_URL=https://<your-hub-host>`, `HUB_HOST_TOKEN=<registered-host-token>`, `STACKCHAN_SPEECH_PROVIDER=hub`
- Liveness/readiness probe: `GET /healthz` (alias for `GET /health`). Unauthenticated public or reverse-proxied requests receive minimal `{ "ok": true }` without exposing session/STT diagnostics; pass `Authorization: Bearer $STACKCHAN_CONTROL_TOKEN` for full diagnostics.

### Local streaming ASR denoise

Azure and Volcengine apply local neural denoise while audio is being captured (normally four 60 ms frames per batch). The gateway detects Sherpa's native `OnlineSpeechDenoiser`, reuses one isolated native handle, and drains its buffered tail before closing the cloud stream. Older addons with only `OfflineSpeechDenoiser` use up to 120 ms of already high-passed history, pad offline model tails before cropping, and apply a 5 ms boundary correction without replaying samples. If the native handle is already in use, the next turn uses the offline path when available. DPDFNet's `attenuationLimitDb` is offline-only upstream.

A failed inference, incompatible rate/length, batch longer than 480 ms, single inference at or above 80 ms, or two consecutive batches above 0.5 real-time factor switches that turn to high-pass (or passthrough if high-pass is disabled). The budget is measured after each synchronous native call; it does not interrupt an inference already running. Without a model/addon, use high-pass only.

**Speech protection (2027-01-02):** For at least 1,600 bytes of PCM16 on each side and input RMS ≥400, both modes keep the high-pass signal if the input/output RMS ratio exceeds 15, or reaches 10 with output RMS below 60 (`over_attenuated`). [Offline DPDFNet](https://github.com/k2-fsa/sherpa-onnx/blob/d653c6fe18b9b7c5bb0c0a5759c61ce102030e20/sherpa-onnx/csrc/offline-speech-denoiser-dpdfnet-model-config.cc) treats zero as unlimited. `STACKCHAN_DENOISE_ATTENUATION_DB` therefore defaults to 12 dB for nonpositive or invalid values and caps positive values at 20 dB. The online model receives no such option.

`/health.audioFrontend` reports `streamingDenoiseEnabled` and the preferred `streamingDenoiseMode`. Turn telemetry describes the path that actually fed ASR; REST fallback also retains the streaming attempt under `streamingDenoise`. Preparing a separate voiceprint WAV does not replace streaming metrics. VAD remains high-pass only and waits longer for dangling request endings even if streaming ASR adds a provisional Chinese full stop.

**Maintenance (2026-12-30):** Recheck the [Sherpa JS contract](https://k2-fsa.github.io/sherpa/onnx/javascript-api/examples/api_speech_denoiser.html), [native buffering](https://github.com/k2-fsa/sherpa-onnx/blob/v2.0.4/sherpa-onnx/csrc/online-speech-denoiser-stft-impl.h), and [upstream GTCRN test](https://github.com/k2-fsa/sherpa-onnx/blob/master/nodejs-addon-examples/test_online_speech_enhancement_gtcrn.js) when upgrading Sherpa. `npm run test:stackchan` checks exact PCM sample counts, bounded fallback, and both cloud wire paths without credentials.

### Owner voiceprint and turn evidence

In **Devices → StackChan → Voiceprints**, the signed-in owner can bind one existing profile on the displayed gateway, replace or remove that binding, and opt in to read-only handoff (off by default). A spoken name is never a binding. Bound profiles cannot be updated by enrollment or self-learning; deleting, clearing or combining them removes the binding. Unbind before retraining. A different relay must be configured independently.

Only an owner-granted device turn can supply `voiceprintAttestation`. The Hub requires the registered gateway's latest heartbeat and turn to agree with the owner's configured profile ID and opt-in. It checks complete single-speaker coverage (up to 45 s per turn) without earlier audio or sticky matching, a 60-second window, and heartbeat-verified backend floors: `0.56` score / `0.10` margin for `sherpa-onnx` gateways, or `0.68` / `0.08` for legacy spectral/unconfirmed backends (or higher local thresholds). The session keeps the latest 30 decisions by server turn ID, not embeddings or audio. Pure Relay stays non-persistent and cannot supply this evidence. Use `readVerifiedOwnerTurn` with the exact source session and turn to recheck consent; never infer ownership from a prompt, display name or heartbeat alone. The authenticated gateway is trusted to measure audio; this is not a liveness test.

Answer lightweight local code/config questions directly with parallel reads. For deeper non-private local research, call `start_background_research` once and end the turn. Reserve readonly Chief handoffs for cross-host, multi-node or Chief ledger diagnostics.

For Chief-only diagnostics, `handoff_to_chief` takes `scope="readonly"` and one `readonlyCategory`: `log_inspection` (redacted logs), `host_service_diagnostics`, `device_asr_diagnostics`, `work_order_pr_status` or `code_config_readonly` (no secrets). Both adapters can return verified results inline; `waitForReply=false` requests a background result. Status questions are distinct from commands. The Hub accepts fresh evidence within 60 seconds and permits a single claim on that exact turn within 300 seconds of verification. Immediate, queued and manually approved diagnostics remain read-only.

During the callback watch (10 minutes by default), the gateway announces background research and explicitly non-private readonly Chief results once the device is idle. Only Hub-published callback cards qualify; host message posts cannot use callback IDs or supply callback metadata. Speech skips card headings, identifiers and request summaries. Approval does not make private results speakable. Action cards and Chief cards without privacy metadata remain silent. The watcher does not start a new agent turn.

Voice prompts use everyday names for the robot's own small screen, the TV and the computer's web view. If the target is unclear, ask which of the three the user means. Ask for approval on the web when required; only promise a spoken follow-up for background queries eligible for playback.

For low-risk, non-private research, requirements or isolated development, the Owner may independently enable `voiceprintAutoDevIntakeHandoff` in the device panel (`manage_voiceprints` with `{ "action": "set_auto_dev_intake", "enabled": true }`). This server-only setting defaults off and resets on unbinding. No additional heartbeat or gateway upgrade is required; the reported Owner binding must match. Use `scope="action"` with a redacted brief. The legacy `actionCategory="dev_requirement_intake"` hint is optional and grants no permissions. `voiceprint_owner_low_risk_auto` still requires an isolated worktree, PR, CI and independent Critic for code changes. L3, operations, destructive changes, external communications, privacy, trading or cost, agent self-modification and unsafe audio require **待你拍板**.

`HUB_AUTO_APPROVE_OWNER_LOW_RISK_HANDOFF=0` stops automatic action handoffs, not read-only diagnostics. Unset allows the separate device opt-in only. `1` also lets ordinary non-voice Owner actions try automatic approval before a Web prompt; it never substitutes for voice consent. Only `403 HANDOFF_APPROVAL_REQUIRED` triggers a confirmation and an approved resubmission. An ambiguous transport failure is not retried.

Explain `decisionExplanation` once. A failed check returns `pending_approval` with a decision ID. Within 15 minutes a repeated request may reuse the pending card (`deduplicated`) or identify work already running (`alreadySubmitted`); do not poll or retry. Review the audit on either session's input message or in the device panel. Switching off prevents subsequent automatic dispatch.

Read-only Chief handoffs cannot dispatch or modify work orders, create projects, schedule watches, request decisions, or control devices. This is separate from Chief's normal local-edit policy. Only a signed-in Owner can retrieve voiceprint evidence and handoff audits from session APIs; host and gateway requests do not inherit that visibility.

Within 15 minutes of deployment, use an authorized test device and consenting speaker to verify binding and opt-in across a restart, one clean read-only handoff, matching source/Chief audit IDs, mixed/continued speech fallback and immediate revocation from the Web panel. Reject a write request and confirm no Chief turn starts.

### Local ASR diagnostics

On a Volcengine transport timeout, socket error or disconnect with no final text, the gateway can replay up to 25 s of non-silent PCM once on a new socket (3.5 s total replay deadline, cancelled with the turn). Clean silence, authentication or parameter failures and an open Volcengine circuit skip replay. In `auto`, if no final is recovered, the gateway tries one full-turn Azure REST request unless Azure is disabled or its circuit is open. A fixed Volcengine selection does not opt into this automatic route; its existing segment recovery requires confirmed Azure support.

An error-free empty stream is suspicious if pre-denoise RMS exceeds the default speech floor (180 PCM16) for a turn of at least 1,500 ms, or if `over_attenuated` fired at any duration. In `auto` or `azure` mode, eligible turns get one Azure REST attempt using decoded high-pass audio without neural denoise, subject to the provider timeout. Never repeat an existing fallback. `suspectedEmptyCount` includes recovered turns; unresolved ones count as failures, not clean `emptyCount` silence.

ASR telemetry counts turns, not sockets: `failureRate` is failed turns / turns, `retries` counts replays, `retrySuccesses` counts replays producing final text, and `retrySuccessRate` divides those successes by replays (zero for an empty denominator). `fallbacks` counts turns attempting fallback, including failures. JSONL records `retryCount`, `retrySucceeded` and allowlisted `retryReason` / `fallbackReason` when applicable; usage accounting separately counts both WS attempts.

The CLI stores bounded ASR metadata in `~/.web-agent-hub/stackchan-asr-telemetry.jsonl` by default (up to 1 MiB, POSIX `0600`; no recorded audio, transcripts, or upstream error messages). Set `STACKCHAN_ASR_TELEMETRY_FILE` to another path or `off`, `none`, or `false`. The local turn trace includes ASR duration, before/after RMS in dBFS, attenuation, VAD reason, and playback drops since the previous turn. `suspectedTruncation` flags fewer than six nonempty transcript characters after at least 2.5 seconds of audio, or an empty ASR result after at least 2 seconds. It signals a possible problem, not a diagnosis. With multiple voiceprints, a winner just above the effective threshold with a margin below `STACKCHAN_VOICEPRINT_MIN_MARGIN` (default `0.05`) is `ambiguous_speaker`. Below-threshold follow-ups still use the existing sticky speaker rules.

**Raw capture is off by default.** Enable it on the diagnostic host with `STACKCHAN_ASR_DEBUG_CAPTURE=true` or authenticated `POST /control/asr-capture` with `{"enabled":true,"durationMinutes":15}` (`durationMinutes` is optional, 1–1440). Send `Content-Type: application/json` and use the standard control bearer token, or direct loopback when no token is configured. `GET /control/asr-capture` reports settings only. An enable request before expiry replaces the deadline without dropping in-flight captures. `{"enabled":false}` stops capture; `{"action":"purge"}` stops it and removes captures from disk. A CLI environment opt-in is evaluated again on restart. A retiring gateway stops capture even if its device connections remain active.

The gateway asynchronously writes pre-denoise `raw.wav`, post-processing `denoised.wav` (both 16 kHz PCM16), and `meta.json` with ASR partials and the final transcript. If a turn overlaps opt-in (including idle pre-roll or AEC barge-in), only eligible frames are processed again for the local WAVs; `audioSource: "post_opt_in_replay"` identifies this pair and no transcript or speaker attribution from the original mixed turn is saved in capture metadata. Use capture only with consent: audio and local metadata can contain private speech. Nothing from this capture store is uploaded to Hub or served over HTTP. Private POSIX modes (`0700` directories, `0600` files) are required; native Windows fails closed for raw capture. The gateway adds the sticky bit to an owned group-writable state directory (for example `0775` → `1775`) so other group members cannot replace its capture directory; symlinks and world-writable parents are rejected. The capture store is pruned at startup, after writes, and once a minute (24 hours, 50 entries, 50 MiB). Disk I/O, diagnostic replay and WAV packaging are not awaited by ASR or TTS.

On an authorized test host after deployment, enable capture for a short window and use synthetic speech: confirm both WAVs and matching trace metadata, verify a short pause after a dangling request is not cut at 700 ms, compare an AEC build to an older device during playback, and confirm expiry/purge leave no new files. Run this within 24 hours of test deployment; never use household recordings for a release check.

### Exposing a Home LAN Relay via Outbound Tunnel (e.g. Cloudflare Tunnel)

To use a full-featured home Linux host (GTCRN denoise + Silero ONNX VAD + voiceprints) both directly on LAN at home and over mobile hotspots away from home:

1. Configure all strong secrets on the home gateway (`STACKCHAN_DEVICE_TOKEN`, `STACKCHAN_CONTROL_TOKEN`, `STACKCHAN_OTA_TOKEN`, `STACKCHAN_ALLOWED_MACS`) while keeping `STACKCHAN_LAN_URL=http://<lan-ip>:18790` and `STACKCHAN_GATEWAY_ROLE=relay`.
2. Enforce a **default-deny path allowlist** in your `cloudflared` ingress config so `/control/*`, `/stage*`, and `/health*` are blocked at the edge:

```yaml
ingress:
  - hostname: sc.example.com
    path: ^/(ws|vision/explain)/?$
    service: http://127.0.0.1:18790
  - service: http_status:404
```

3. Point Hub's `HUB_STACKCHAN_CLOUD_WS_URL` to `wss://sc.example.com/ws` (with matching `HUB_STACKCHAN_CLOUD_DEVICE_TOKEN`). The gateway automatically resolves per-connection `/vision/explain` URLs from the sanitized WS `Host` + `X-Forwarded-Proto` / `CF-Visitor` headers (`http://<lan-ip>:18790/vision/explain` on LAN; `https://sc.example.com/vision/explain` over tunnel) and never honors loopback/LAN auth exemptions when reverse-proxy headers or public `Host` headers are present.

### Post-Deploy Cloud Smoke Test (Zero Impact on Live Devices)

Individual WebSocket connections can run in an isolated per-device `echo` or `stt_only` mode via `/ws?deviceId=<id>&pipelineMode=echo` (authenticated with `STACKCHAN_DEVICE_TOKEN` or `STACKCHAN_CONTROL_TOKEN`) or `POST /control/mode` with `{"deviceId":"<id>","mode":"echo"}`. The override is scoped strictly to that connection and automatically removed on disconnect, leaving live StackChan devices in global `agent` mode.

Run the post-deploy smoke test against a deployed gateway (tokens are read strictly from environment variables and never printed):

```bash
STACKCHAN_DEVICE_TOKEN="..." STACKCHAN_CONTROL_TOKEN="..." STACKCHAN_OTA_TOKEN="..." \
  node adapters/stackchan-gateway/scripts/smoke-cloud.mjs \
    --url https://<your-gateway-host> \
    --mode echo \
    --audio /path/to/short-speech.wav
```

Use `--mode stt_only --allow-empty-stt` to run without a speech fixture (verifies `/health`, per-device mode isolation, VAD RMS diagnostics, STT round-trip, and disconnect cleanup).

## Hub Device Control Plane Sync & Online Auto-Update

When both `HUB_URL` and `HUB_HOST_TOKEN` are configured, `src/hubDeviceSync.mjs` sends periodic heartbeats to `POST <HUB_URL>/api/devices/heartbeat` (authenticated with `X-Hub-Host-Token`) and executes queued remote commands (`bind_session`, `bind_werewolf`, `unbind_werewolf`, `speak`, `capture_photo`, `stage_show`, `stage_control`, `trigger_update`).

Run under the built-in digest-driven auto-update supervisor (`npm run start:supervised` / `node src/supervisor.mjs`):

- Polls `<HUB_URL>/releases/stackchan-gateway/manifest.json` (or `STACKCHAN_MANIFEST_URL`) and also responds immediately to remote `trigger_update` IPC commands.
- Verifies exact `bundle.bin` SHA-256 before unpacking into `~/.web-agent-hub/stackchan-gateway-runtime/releases/<sha12>`.
- Automatically rolls back to the previous release and skips the bad digest if the new child exits non-zero within the crash window (`10s`).
- Build deterministic release artifacts with `npm run build:release -- --out <dir>`.

### Blue-Green Connection Preservation

The WS keepalive sends a PING every 10 seconds (`STACKCHAN_WS_PING_INTERVAL_MS`) and closes after 3 consecutive misses (`STACKCHAN_WS_MAX_MISSED_PONGS`). Audio inactivity defaults to 2200 ms (`STACKCHAN_VAD_INACTIVITY_MS`). After an inactivity endpoint, a WS frame received in the last 1200 ms skips probing; otherwise the gateway probes in parallel with STT (`STACKCHAN_INACTIVITY_PROBE_ATTEMPTS=3`, `STACKCHAN_INACTIVITY_PROBE_TIMEOUT_MS=9000` total by default, configurable up to 30000 ms). A PONG or other valid inbound activity releases the probe immediately. An exhausted probe closes with `Liveness probe timeout`, distinct from the periodic `Ping timeout`.

The L7 edge proxy (`src/supervisorProxy.mjs`) permanently holds the external port. It routes **new** WebSocket upgrades and non-device HTTP traffic to the pre-warmed Green child. With the default `idle_migrate` (or `preserve`) policy and a free retirement slot, the active Blue child can continue an ongoing conversation during cutover; OTA transfers still defer activation. Blue receives `begin_retirement`, stops firmware refresh and Hub heartbeat ownership, and continues serving its existing WebSockets. Manual recording, detected speech, active ASR, TTS, foreground dialog/alert focus, the active conversation window, and pending background turn announcements (`background_turn`) count as busy. Silent `auto` and `realtime` standby does not block cutover.

- **Control routing during preservation**: The edge routes device-scoped requests, including music, vision watch, DOA, and TV playback, by device header or query. Green forwards those controls addressed to Blue in a JSON body. Hub `music_control` uses the same route for a device preserved on Blue, or for an untargeted command when only Blue has devices. `/control/mode` stays on Green for global updates and mirrors to Blue; device mode overrides go to the owning child. Green projects preserved devices in `/health` and Hub heartbeats.
- **Hub hardware commands**: A physical `payload.deviceId` selects a socket, not the Hub relay identifier. Speech, photos, head motion, LEDs, volume and images can reach preserved sockets without reconnecting. Targeted volume changes only that speaker. Global volume is saved by Green and applied to devices on both children through internal forwarding.
- **Bounded retirement & idle migration**: At most one draining Blue child is retained. `STACKCHAN_RETIRE_POLICY` defaults to `idle_migrate` (`STACKCHAN_RETIRE_IDLE_MIGRATE_MS` defaults to `30000` ms), with `preserve` and `restart` also supported. Under `idle_migrate`, Blue stays live across Green's crash window (`crashWindowMs`) and throughout any active conversation/playback/background-turn activity, then transitions to `migrating` and drains with `1001 Rolling update drain` once Green is committed and Blue has been continuously idle for `STACKCHAN_RETIRE_IDLE_MIGRATE_MS` so patched firmware silently reconnects to Green (~1s) without leaving devices stuck on stale releases. `STACKCHAN_RETIRE_TIMEOUT_MS` defaults to 30 minutes. Under `preserve` or `idle_migrate`, a busy expired Blue defers another upgrade when both generations have hardware; an empty active Green may still be replaced. Under `restart`, the deadline starts bounded retirement even when hardware remains connected. In final drain the child rejects new upgrades and listen starts, waits for in-flight work, and closes idle sockets with `1001 Rolling update drain`. `STACKCHAN_DRAIN_STOP_TIMEOUT_MS` defaults to 35 seconds, including 5 seconds reserved for process shutdown after the child drain budget.
- **Live crash-window rollback reclaim**: If Green crashes within `crashWindowMs` while the matching previous Blue child is still draining, the supervisor reclaims the live Blue child directly instead of spawning a duplicate Blue process — synchronizing `updateStatus` (`state="rolled_back"`, `failedSha`, `lastError`) via sequenced IPC before reactivating `deviceSync` so the very first `/health`, `deviceHealth` (`relay_unstable`), and Hub heartbeat anomaly reflect the rollback while preserving active robot WebSockets with zero disconnect.
- **Observability (gateway + Hub API parity)**: Authenticated `/health`, Hub `deviceSync`, and Hub API sanitizers preserve `updateStatus.rollingUpdate` and the `hardwareHealth` disconnect/reconnect timeline. The `rolling_update` bucket does not count toward `relay_unstable`; unexpected shutdowns and failed or rolled-back updates still do.
- **Firmware cache coordination (`src/firmwareCache.mjs`)**: Standby loads verified disk metadata without fetching; promotion defers initial refresh (`60s` retry when stale) and reuses fresh verified metadata; Blue stops and aborts any in-flight refresh on retirement without logging a spurious error; a shared `refresh.lock` prevents concurrent cross-child fetches; `STACKCHAN_FIRMWARE_TIMEOUT_MS` defaults to `60000` ms and covers both response headers and body; `getCachedFirmware()` uses O(1) `statSync` fingerprinting so heartbeats and `/health` never re-read/re-hash unchanged binaries.
- Note: An already-running pre-fix `supervisor.mjs` parent process does not reload its own JS when a child bundle updates; existing supervisors require one normal supervisor restart to adopt the new retirement policy.

### Online Music and Media Recovery

StackChan song requests prefer the requested singer. If NetEase has only a trial or cover, automatic lookup tries ranked Bilibili/YouTube results before the cover. Before the first audio packet, up to four streams can be tried. The gateway derives Bilibili playback headers from each DNS-validated destination, including redirects, without forwarding login cookies.

Online queues refill at two remaining songs using NetEase similar songs, related searches and Bilibili. `STACKCHAN_MUSIC_MAX_AUTO_TRACKS` limits the session including the seed (default 50, range 1–500; set 1 for a single song). Only tracks that send audio count toward this limit. When discovery runs out, completed tracks can repeat in shuffled order. Five consecutive failed songs stop the queue. `music_control` status exposes the queue counters, track source, estimated originality and recent failure categories. Pause or stop cancels pending searches.

Manual song requests and skips take priority over automatic advancement and source switching. A dialog or alert defers playback without discarding the pending selection. Discovery keywords describe a style or era, not a required artist and song title.

Completion or 45 seconds heard increases local preference scores; skipping with `next` before 20 seconds lowers them. Only normalized track and artist scores are stored in `~/.web-agent-hub/stackchan-music-prefs.json` (atomic, mode `0600`, up to 200 tracks and 100 artists). To reset preferences, remove this file while the gateway is stopped.

Optional `STACKCHAN_YTDLP_PROXY` (e.g. `socks5h://127.0.0.1:1080`) applies to yt-dlp audio/video extraction for non-Bilibili targets. Use a trusted, credential-free `http`, `https`, `socks5`, or `socks5h` proxy on `127.0.0.1`, `localhost`, or `[::1]`. Invalid settings are ignored with a warning that omits the configured value. Bilibili extraction instead uses a browser User-Agent and Referer. The setting does not proxy the gateway's subsequent stream fetch.

**Maintenance (2026-12-31):** NetEase retries the classic `/song/url` after an upstream failure of `/song/url/v1`; both paths still reject trial-only streams. If automatic yt-dlp fallback also fails, the music command reports both sources' errors. `npm run test:stackchan` covers the two URL routes, preserved Hub music routing, and yt-dlp argument handling without live providers.

The CDN connection/header deadline is 15 seconds; after headers, a separate 30-second read-idle timeout applies only while accepting input. Remote tracks with a declared size up to 20 MiB download ahead of real-time playback, sending the first chunk to ffmpeg immediately. Larger or unknown-length responses use normal pipe backpressure. When an opened stream fails, the player can resume the same track from the last sent packet with up to two retries (refreshing NetEase song URLs). After 30 seconds of playback the retry budget resets. A terminal error reports the upstream failure before any decoder diagnostics.

## Ubuntu `systemd --user` Deployment (Foolproof One-Command Installer)

```bash
bash adapters/stackchan-gateway/scripts/install-ubuntu-systemd.sh
```

The installer automatically:
- Sets `TZ` and `STACKCHAN_TIMEZONE` to `Asia/Shanghai` by default. Exported values take precedence over saved values on reinstall.
- Detects `HUB_URL` and `HUB_HOST_TOKEN` from existing `~/.web-agent-hub/` env files or `copilot-worker` systemd user units (or pass `--hub-url`, `--host-token`, `--lan-ip`). It does not import the camera's Hub token.
- Preserves existing camera mappings and tokens. The installer reads the same user's `camera-device.env` when no mapping is set, and adds missing `camera-device-<instance>.env` sources on rerun. Give each camera a distinct device ID, loopback/private IPv4 endpoint, port and dedicated stream token. Only `tokenEnv` names go in `STACKCHAN_CAMERA_SOURCES_JSON`; tokens are saved separately in the private gateway environment file. Set `STACKCHAN_CAMERA_SOURCES_JSON=[]` to opt out. Restart an already running gateway when idle to reload changes; start the camera streams separately before casting.
- Generates strong random `STACKCHAN_DEVICE_TOKEN` and `STACKCHAN_CONTROL_TOKEN` when missing (preserving existing tokens and `chmod 600` on `~/.web-agent-hub/stackchan-gateway.env`, never printing plaintext secrets).
- Configures `systemd --user` to run `src/supervisor.mjs` for online auto-updates and prints ready LAN `/stage` and `/xiaozhi/ota/` URLs.

The idle Stage always uses Shanghai time. On the DSH or Copilot host, StackChan voice and typed sessions use `HUB_TIMEZONE`, then `STACKCHAN_TIMEZONE`, then a non-UTC `TZ`, defaulting to `Asia/Shanghai` if unset or invalid. Configure overrides on the runner itself; gateway settings do not propagate to a separate host. Stored timestamps and telemetry remain UTC.

For 24/7 operation after logout:

```bash
sudo loginctl enable-linger "$USER"
```

## Firmware Patch Scripts & Native Emotion Negotiation

`scripts/` includes idempotent firmware source patchers for `m5stack/StackChan`:

- `scripts/patch-firmware-ota-retry.mjs` — Auto LAN OTA fallback/retry handling.
- `scripts/patch-firmware-ws-reconnect.mjs` — Standalone idempotent patcher for `xiaozhi-esp32` v2.5.2 (can be applied directly to a `m5stack/StackChan` firmware tree or wired into `.github/workflows/build-stackchan-firmware.yml`): schedules silent background WebSocket reconnects on the Application main task clock after unexpected remote disconnects (`1001`/`1012`/TCP loss), starting at `1s` with bounded exponential backoff (`2s -> 4s -> 8s -> 16s -> 30s`) and suppressing error chimes during background retries. Intentional local `CloseAudioChannel()` and gateway `{"type":"goodbye"}` (sent before `sleep` / `night_sleep`) disable auto-reconnect until the next wake. Upstream `WebsocketProtocol::Start()` opens only on demand and `OnDisconnected` otherwise drops to `kDeviceStateIdle` without automatic reconnect; changing gateway close codes alone cannot restore unpatched devices.
- `scripts/patch-firmware-idle-motion.mjs` — Disables random idle head swaying while preserving blinking, expressions, and explicit servo motion.
- `scripts/patch-firmware-werewolf-hud.mjs` — Adds on-screen LVGL Werewolf HUD via MCP `self.screen.set_werewolf_hud`.
- `scripts/patch-firmware-camera-stream.mjs` — Adds continuous camera streaming via MCP `self.camera.set_stream`.
- `scripts/patch-firmware-emotions.mjs` — Adds native `thinking`, `curious`, and six photo poses advertised in MCP `initialize` `result.capabilities.emotions`. Apply it to a clean upstream firmware tree, not a tree patched by the older script.

**Riddles**: Say `考考你` or `玩脑筋急转弯` to start a three-minute quiz on this device, and `不考了` or `退出脑筋急转弯` to finish early. The existing voice turn can signal a missed answer with `[STUMPED]`; the gateway removes the cue before speech and captions. `做个被难住的表情` demos the glasses, spinning eyes and wobbly mouth locally. The face holds for five seconds after speech, falling back to `doubtful` and a bubble on firmware without `stumped_dizzy`.

**Automatic Emotion Capability Negotiation**:
- During device handshake, the gateway reads `result.capabilities.emotions` (and `result.serverInfo.version`) from the device's MCP `initialize` response, or `features.emotions` from `hello` for non-MCP devices, and surfaces `firmwareVersion` and `supportedEmotions` in `getStatus().connectedDevices`.
- On patched firmware advertising `thinking`, thinking states and tool/thinking cues emit `{ type: "llm", emotion: "thinking" }` (and `curious` during listening).
- On legacy/unpatched firmware that does not advertise `thinking`, the gateway automatically falls back to `{ type: "llm", emotion: "doubtful" }` with zero breaking changes.

**Voice photo poses**: Say `一起拍照`, `摆个姿势`, `看镜头`, or `茄子` to pose without taking a picture. The robot picks a different pose each time, says a short cue, and holds the face for five seconds unless new speech or device activity replaces it. Firmware known to lack the requested pose shows a supported smile or curious face with a text cue. Camera requests such as `帮我拍张照` and `拍张照发给我` keep their existing routing.

Xiaozhi updates the display after processing `tts:stop`. The gateway reapplies the pose and any legacy bubble on the firmware's automatic `listen:start`, or after a short settling window when no acknowledgment is sent. Music replaces the pose when its first audio packet is ready. A late acknowledgment does not extend the hold, and expiry resets only the face and pose text, leaving listening lights and gaze unchanged.

The compatibility anchors are [StackChan's default avatar and Blink modifier](https://github.com/m5stack/StackChan/tree/5832c4816a51861735958ec8332057be32db6083/firmware/main/stackchan) and [Xiaozhi v2.5.2's TTS and MCP handlers](https://github.com/78/xiaozhi-esp32/tree/v2.5.2/main). Recheck the patch and listen rearm tests when either upstream changes. The gateway bundle discovers `src/photoPose.mjs` automatically.

## Testing

```bash
npm run test:stackchan
```

# Screen preview delivery

- verified_at: 2027-01-02
- recheck_trigger: HA changes DLNA metadata/transport, the gateway ffmpeg build changes, the Stage media contract changes, or webpage metadata or fetch rules change.
- related_assets: `screenTargets.mjs`, `tvScreenCast.mjs`, `tvPlaybackShared.mjs`, `homeAssistant.mjs`, `screenRenderer.mjs`, `screenWebpage.mjs`, `screen-webpage.test.mjs`, `screen-push.test.mjs`, `device-screen-image.test.js`, `cameraSourceRegistry.mjs`, `cameraScreenCast.mjs`, `tvCameraStream.mjs`, `camera-screen-cast.test.mjs`

## References

- [Home Assistant DLNA renderer](https://www.home-assistant.io/integrations/dlna_dmr/#playing-media): renderer-fetchable local HTTP by numeric address; transport support varies.
- [HA action schema](https://www.home-assistant.io/actions/media_player.play_media/) and [DMR implementation](https://github.com/home-assistant/core/blob/dev/homeassistant/components/dlna_dmr/media_player.py): content ID/type are separate; metadata construction and playback can access the same URL.
- [FFmpeg filters](https://ffmpeg.org/ffmpeg-filters.html#drawtext), checked against the local filter help and decoded output: use a text file per line, disable expansion and keep the filter graph independent of card text.
- [Node HTTP](https://nodejs.org/api/http.html) and [Open Graph](https://ogp.me/): consume response streams and extract passive title, description and image metadata. Metadata is not authority to navigate or replace the original link.
- [FFmpeg HLS](https://ffmpeg.org/ffmpeg-formats.html#hls-2) and [player states](https://www.home-assistant.io/integrations/media_player/#media-player-states): publish complete rotating segments and distinguish accepted playback, buffering and playing.

## Adopted

1. Never move content to another target. Confirm firmware success, HA acceptance or Stage publication separately; only the first is a device acknowledgement.
2. Fetch centrally with the existing per-hop pinned downloader and session checks. The TV reads only a bounded gateway JPEG, Stage reads authenticated transient bytes, and StackChan keeps its one-use peer-bound frame.
3. Permit LAN HEAD and repeated GET for TV only, revoke on replacement, failure, clear and expiry, and prevent old timers stopping a newer cast.
4. Decode only a single frame with pixel, allocation, pipe, output and time limits. Verify dimensions, deterministic rendering and RGB565 conversion offline.
5. Keep receipts free of selectors, URLs, content and session data. Require the same registered readonly tool on both hosts.
6. Require HTML or plain text, reject declared and streamed sizes above 1 MiB, and share one ten-second deadline across DNS, redirects and optional thumbnail. Check all answers and pin each hop. Omit unsafe thumbnails.
7. Extract bounded text, never execute the source, and check shared text before truncation. Preserve only the original public link on Stage and in chat. Keep clear and voice routing explicit.
8. For cameras, intersect permitted heartbeat identities with gateway-local dial settings. Reject private sources before I/O. Relay only JPEG bytes, not credentials, through a temporary Stage path or one TV encoder. Revoke on disconnect or expiry and verify ownership before stopping media. Receipts add only an opaque source ID, actual mode and bounded playback state.

## Sleeping DLNA renderers

An online Android TV does not imply its renderer is running. When no online renderer matches, classify an offline pinned player or a non-ADB, non-MiOT player with TV/casting metadata or play-media capability as `TV_OFFLINE`. A failed HA listing also retains `TV_OFFLINE`, without a launch. Reserve `TV_DLNA_UNAVAILABLE` for disabled HA or no matching renderer. Never broaden the online playback selector.

An explicit TV cast can try one recovery cycle, never on clear. Require a fresh, complete listing and one online, unprotected [HA ADB](https://www.home-assistant.io/integrations/androidtv/) entity with the ADB capability. `STACKCHAN_TV_DLNA_AUTO_WAKE=false` opts out; `STACKCHAN_TV_DLNA_WAKE_PACKAGES` replaces the default app list (comma-separated, at most four valid dotted package names). Use only the fixed launcher command and a per-command exit receipt. Advance only on confirmed rejection. After success, poll every 900 ms within the same 4.5-second budget. Bypass completed HA states cache entries: the default five-second TTL outlasts recovery. Replacement or shutdown cancels the wait. Recheck camera privacy before opening a feed.

Tests use synthetic HA responses and controlled timers. In a separately authorized post-rollout probe, verify the gateway digest, correlate the same `commandId` across dispatch, logs and receipt, and observe a preview on a sleeping renderer. Check rediscovery within 4.5 seconds, visible playback and owned-media cleanup at clear or expiry. Repeat opted out and verify no launch. A launch receipt alone is not proof of display.

## Rejected / deferred

Direct remote URLs expose credentials or delegate DNS and redirects to a renderer. Single-read frames can be consumed during metadata lookup. Do not use ADB for playback, power control or arbitrary commands. A browser renderer, paid image services and downloaded fonts are unnecessary.

Keep RTSP ingestion in camera-device rather than accepting arbitrary RTSP or HTTP URLs in the tool or passing credentials in encoder arguments. Do not infer TV playback from a successful service call or stop a different source after a manual switch.

The gateway ships only its own source modules. A full DOM parser such as [parse5](https://parse5.js.org/) would require a different bundle. Use a limited forward-only extractor for text previews, not a general-purpose HTML sanitizer; reject unusable input rather than rendering markup.

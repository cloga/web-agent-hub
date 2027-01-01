# Screen preview delivery

- verified_at: 2027-01-01
- recheck_trigger: HA changes DLNA metadata/transport, the gateway ffmpeg build changes, the Stage media contract changes, or webpage metadata or fetch rules change.
- related_assets: `screenTargets.mjs`, `tvScreenCast.mjs`, `screenRenderer.mjs`, `screenWebpage.mjs`, `screen-webpage.test.mjs`, `screen-push.test.mjs`, `device-screen-image.test.js`, `cameraSourceRegistry.mjs`, `cameraScreenCast.mjs`, `tvCameraStream.mjs`, `camera-screen-cast.test.mjs`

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

## Rejected / deferred

Direct remote URLs expose credentials or delegate DNS and redirects to a renderer. Single-read frames can be consumed during metadata lookup. ADB, a browser renderer, paid image services and downloaded fonts are unnecessary. Real device compatibility requires an authorized post-rollout observation.

Keep RTSP ingestion in camera-device rather than accepting arbitrary RTSP or HTTP URLs in the tool or passing credentials in encoder arguments. Do not infer TV playback from a successful service call or stop a different source after a manual switch.

The gateway ships only its own source modules. A full DOM parser such as [parse5](https://parse5.js.org/) would require a different bundle. Use a limited forward-only extractor for text previews, not a general-purpose HTML sanitizer; reject unusable input rather than rendering markup.

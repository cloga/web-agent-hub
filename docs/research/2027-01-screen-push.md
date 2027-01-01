# Screen preview delivery

- verified_at: 2027-01-01
- recheck_trigger: HA changes DLNA metadata/transport, the gateway ffmpeg build changes, or the Stage media contract changes.
- related_assets: `screenTargets.mjs`, `tvScreenCast.mjs`, `screenRenderer.mjs`, `screen-push.test.mjs`, `device-screen-image.test.js`

## References

- [Home Assistant DLNA renderer](https://www.home-assistant.io/integrations/dlna_dmr/#playing-media): renderer-fetchable local HTTP by numeric address; transport support varies.
- [HA action schema](https://www.home-assistant.io/actions/media_player.play_media/) and [DMR implementation](https://github.com/home-assistant/core/blob/dev/homeassistant/components/dlna_dmr/media_player.py): content ID/type are separate; metadata construction and playback can access the same URL.
- [FFmpeg filters](https://ffmpeg.org/ffmpeg-filters.html#drawtext), checked against the local filter help and decoded output: use a text file per line, disable expansion and keep the filter graph independent of card text.

## Adopted

1. Never move content to another target. Confirm firmware success, HA acceptance or Stage publication separately; only the first is a device acknowledgement.
2. Fetch centrally with the existing per-hop pinned downloader and session checks. The TV reads only a bounded gateway JPEG, Stage reads authenticated transient bytes, and StackChan keeps its one-use peer-bound frame.
3. Permit LAN HEAD and repeated GET for TV only, revoke on replacement, failure, clear and expiry, and prevent old timers stopping a newer cast.
4. Decode only a single frame with pixel, allocation, pipe, output and time limits. Verify dimensions, deterministic rendering and RGB565 conversion offline.
5. Keep receipts free of selectors, URLs, content and session data. Require the same registered readonly tool on both hosts.

## Rejected / deferred

Direct remote URLs expose credentials or delegate DNS and redirects to a renderer. Single-read frames can be consumed during metadata lookup. ADB, a browser renderer, paid image services and downloaded fonts are unnecessary. Real device compatibility requires an authorized post-rollout observation.

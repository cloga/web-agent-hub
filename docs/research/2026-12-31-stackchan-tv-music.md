# StackChan TV music transport

- `verified_at`: 2026-12-31
- `recheck_trigger`: Home Assistant changes its ADB response or DLNA transport contract, or an installed TV app changes its launcher.
- `related_assets`: `tvPlaybackShared.mjs`, `tvMusicRouter.mjs`, `tvMusicRouter.test.mjs`

## Verified contracts

- [Home Assistant Android Debug Bridge](https://www.home-assistant.io/integrations/androidtv/) targets a configured media player. [Home Assistant Core](https://github.com/home-assistant/core/blob/cd52891c1d391d0dcb625381e3a9462a06baab25/homeassistant/components/androidtv/media_player.py#L249-L273) can retain old `adb_response` output; HTTP acceptance alone is insufficient.
- [Home Assistant DLNA Digital Media Renderer](https://www.home-assistant.io/integrations/dlna_dmr/#actions) uses `media_player.play_media` and advertises media transport actions subject to renderer support. Use the `music` content type for a public audio URL. The renderer fetches the stream; gateway URL validation does not control renderer-side DNS or redirects.
- [Android `KeyEvent`](https://android.googlesource.com/platform/frameworks/base/+/refs/heads/main/core/java/android/view/KeyEvent.java#291) defines media stop/next/previous (86/87/88) and play/pause (126/127). These are requests; app handling and launcher availability depend on the installed firmware and app.

## Decisions and executable guardrails

- Reuse the TV video router's per-command ADB exit receipt. Test stale receipts, app allowlist and shell-character rejection. A search or app launch requires manual selection; don't infer streaming or add unverified music app deep links.
- Keep Xiaomi Home entities separate from the ADB/DLNA media-player routes. Test mode-only and basic transport with neither integration installed.
- Validate explicit and provider-resolved URLs before DLNA dispatch; test private addresses, mixed DNS results and non-HTTP(S) schemes. Do not pass gateway file paths or use the private LAN URL examples from DLNA docs.
- Exercise request and receipt through the shared adapter tool, Hub RPC sanitizer, and local gateway. Use the README's authorized post-rollout observation for actual audio and Android app compatibility.

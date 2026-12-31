# StackChan TV screen and remote

- `verified_at`: 2026-12-31
- `recheck_trigger`: Home Assistant changes its picture proxy or ADB capture cadence, Android changes key-event handling, or Xiaomi Home changes MIoT entity generation.
- `related_assets`: `tvScreenImage.mjs`, `tvScreenRemote.mjs`, `tvScreenRemote.test.mjs`, `device-connector-rpc.test.js`.

## Verified contracts

- [Home Assistant Android Debug Bridge](https://www.home-assistant.io/integrations/androidtv/#options) captures album art periodically and on app switches. The [Core media player entity](https://github.com/home-assistant/core/blob/dev/homeassistant/components/media_player/entity.py) exposes the relative `entity_picture` proxy with `token` and `cache`; the gateway must not expose either query value.
- [AOSP KeyEvent](https://android.googlesource.com/platform/frameworks/base/+/refs/heads/main/core/java/android/view/KeyEvent.java) distinguishes power toggle from one-way `KEYCODE_SLEEP`. ADB acknowledgement proves shell execution, not that the foreground app or TV firmware acted.
- [Xiaomi Home's MIoT entity generator](https://github.com/XiaoMi/ha_xiaomi_home/blob/75b3acb6325a3a8d295688b13904737d6738a6a5/custom_components/xiaomi_home/miot/miot_device.py#L384-L429) derives button IDs from action name and service/action IDs. The exact installed firmware mapping is unverified until the canary; probe only the matching entities actually present.

## Adopted guardrails

- Accept only fixed HA proxy paths; do not follow redirects. Test the stream cap independently of `Content-Length`, image magic, and the bounded Android PNG black-frame check.
- Send only fixed keycodes or discovered MiOT TV buttons. Test repeat bounds, explicit-target isolation and lack of fallback after an unconfirmed write. Use the previous [ADB receipt contract](2026-12-31-stackchan-tv-music.md).
- Keep TV images under the requesting session's grant and blob metadata, with no SAS. Test capture receipt isolation across sessions and download isolation across members and hosts. Reuse ordinary photo staging and turn echo, without changing legacy attachment ACLs.

## Rejected

No `screencap` shell upload, arbitrary HA URLs, automatic camera capture, or inference about a DRM-protected picture. None is needed to read configured HA album art, and live refresh is not guaranteed by the vendor contract.

# StackChan physical interactions

- verified_at: 2026-12-31
- recheck_trigger: CoreS3 mounting or BMI270 axes change; StackChan, LVGL, or Xiaozhi pin changes.
- related_assets: `scripts/patch-firmware-emotions.mjs`, `test/physical-firmware.test.mjs` and `test/physical-interaction.test.mjs` in `adapters/stackchan-gateway`.

**References.** [StackChan at 5832c481](https://github.com/m5stack/StackChan/tree/5832c4816a51861735958ec8332057be32db6083/firmware) provides the timestamped acceleration sample and existing shake detection, layout, and servo animation. [LVGL 9.5 events](https://github.com/lvgl/lvgl/blob/v9.5.0/src/misc/lv_event.h) distinguish short clicks from long presses; [object teardown](https://github.com/lvgl/lvgl/blob/v9.5.0/src/core/lv_obj.c) cancels animations on deleted children. [Xiaozhi v2.5.2](https://github.com/78/xiaozhi-esp32/tree/v2.5.2/main) owns the audio state machine and WebSocket; use the StackChan vendor patch on top, as the firmware build does.

**Adopted.** A short click gives local feedback in standby; a long press retains chat toggle. Menus and the Werewolf HUD retain touch ownership. The firmware runs just one shake reaction, suppresses head-pet animation only during physical reactions/hold, and removes visual children through the shared emotion teardown. Require fresh finite 5–18 m/s² samples; over 60° for at least 450 ms holds the neck until below roughly 35° for at least 500 ms. The initial upright axis is landscape +Y, to be verified on the mounted CoreS3. The tilt hold stops current angle animation and rejects new angle targets; it is not a safety-rated motor interlock.

The same WebSocket reports only four fixed event names after a gateway hello advertising `features.stackchan_device_events`. Local reactions do not wait for networking. The gateway drops busy/duplicate events and uses an audio-only TTS envelope that neither opens listening nor replaces the LVGL visual. No raw sensor samples leave the device.

Physical speech does not arm conversation playback. Accepted listening, explicit cancellation, and foreground alerts interrupt a cue without waiting for synthesis. The firmware accepts its envelope only in idle, processes it in wire order, and clears it on a state change, channel close, or ordinary TTS start/stop.

**Rejected.** No second socket, second shake detector, streaming of raw accelerometer readings, force/pressure inference from capacitive touch, or automatic re-zero at boot (which could adopt a tipped orientation).

**`live_e2e` (pending authorized rollout).** Within 5 minutes of an authorized canary start, verify the release revision at both the gateway and an isolated CoreS3. Tap once and rapidly twice, long-press for chat, then repeat with the food menu, HUD and conversation active. Slowly tip past 60°, wait, hold at about 45°, then upright below 35°. Shake once and again inside 6 seconds. Observe the four event names, matching stage subtitles and one short voice response per accepted idle event; confirm the tipped neck rejects angle changes and resumes after recovery. Clear any opened menu/game and leave the device upright/idle. A successful artifact-only build is pre-merge evidence, not this hardware receipt.

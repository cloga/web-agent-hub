# StackChan birthday interaction

- verified_at: 2026-12-31
- recheck_trigger: StackChan or LVGL upgrade, changes to Xiaozhi speech transitions, or a change in the advertised emotion count.
- related_assets: `adapters/stackchan-gateway` native emotion patch, `src/birthdayMode.mjs`, `test/birthday-mode.test.mjs`, `test/emotions-patch.test.mjs`.

**References and gap.** [StackChan display](https://github.com/m5stack/StackChan/blob/5832c4816a51861735958ec8332057be32db6083/firmware/main/hal/board/stackchan_display.cc) owns the panel click and active theme. [LVGL 9.5 events](https://github.com/lvgl/lvgl/blob/v9.5.0/src/misc/lv_event.h) distinguish event processing from bubbling. [Xiaozhi v2.5.2](https://github.com/78/xiaozhi-esp32/blob/v2.5.2/main/application.cc) resets the display to neutral on entering listening or standby. The previous gateway accepted only 32 distinct emotions, all already allocated.

**Adopted.** Keep the 128-entry scan and 32-character name limits, accepting up to 64 distinct names. Isolate both overlay and badge, leave the label non-clickable, switch locally before the MCP notification, and remove the modifier and decorators before deleting the overlay. Use the existing device/connection and audio generation for the prompt, TTS rearm and a single replaceable timer. Preserve the prompt through speech detection until the command is known. Test the two new emotions beyond slot 32, duplicate taps, the 12 s and 6 s deadlines, old firmware and cancellation.

**Rejected.** No separate socket, audio breath classifier, image assets or independent pending-state timer. These would add protocol, calibration, memory or stale callback risks without improving the requested voice/tap interaction.

**live_e2e (pending authorized hardware rollout).** Within five minutes on an isolated CoreS3 and matching gateway build, start a named birthday three times. Verify the badge appears after about 1.5 s, tap once without toggling chat, say `吹` on the second run, and wait on the third. Expect one spoken wish each, smoke, confetti and a normal face about six seconds after speech. Cancel one more run and wait past 12 s for no late wish. Repeat with legacy firmware for the happy face, bubble and stage caption. A branch build or simulated frame is not a hardware receipt.

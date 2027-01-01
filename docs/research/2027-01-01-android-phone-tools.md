# Android phone connector: authorization and privacy

verified_at: 2027-01-01

recheck_trigger: change to ADB targets, turn policy, voice bindings or session-scoped attachments

related_assets: `api/test/device-phone.test.js`, `adapters/stackchan-gateway/test/phone-connector.test.mjs`, `adapters/copilot-worker/test/phone-tools.test.mjs`

## Evidence

- [Android ADB](https://developer.android.com/tools/adb): workstation access includes a shell and device-wide commands. Pairing is not application authorization.
- [OWASP authorization](https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html): deny by default and check permissions on every request, including resource access.
- [OWASP logging](https://cheatsheetseries.owasp.org/cheatsheets/Logging_Cheat_Sheet.html): record the event and outcome without sensitive payloads.

## Gap and adopted checks

The local controller knows the foreground app, not who is speaking. Existing global connector tools include readonly sessions; a phone cannot use that default.

- Expose tools only on eligible owner turns. Re-evaluate membership, mode and StackChan binding at dispatch and receipt. Voice handoffs require a decision even for private observations.
- Reject unknown fields and nonliteral targets. Keep fixed actions, app scope and fresh control checks in the controller.
- Use the compact tree and action diff before screenshots. Keep private PNGs in the existing scoped attachment channel and verify the stored scope against the caller.
- Report counts in diagnostics, never targets or entered text. Preserve failure codes and whether an input may already have been sent.

## Rejected

No generic shell tool, automatic pairing, key injection fallback, or prompt-only authorization. No public screenshot URL or automatic third-party vision fallback. A blocked action requires a human, not a different gesture.
